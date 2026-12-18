// The agent loop, driven by scripted models so every branch is exercised
// without a network.

import { test } from 'node:test'
import assert from 'node:assert/strict'
import { compile } from '../src/compiler.ts'
import { instantiate } from '../src/runtime.ts'
import type { Block, Chat, ChatRequest, ChatResponse } from '../src/models.ts'
import { emptyTape } from '../src/tape.ts'
import { lines, runTin } from './helpers.ts'

/** A model that replies with the next scripted turn each time it is called. */
function scripted(turns: (Block[] | ((req: ChatRequest) => Block[]))[], seen: ChatRequest[] = []) {
  let i = 0
  const chat: Chat = async (req) => {
    seen.push(structuredClone({ ...req, onText: undefined }))
    const turn = turns[Math.min(i++, turns.length - 1)]
    const content = typeof turn === 'function' ? turn(req) : turn
    for (const b of content) if (b.type === 'text') req.onText?.(b.text)
    const stop: ChatResponse['stop'] = content.some((b) => b.type === 'tool_use') ? 'tool_use' : 'end'
    return { content, stop, inputTokens: 10, outputTokens: 5 }
  }
  return { models: () => ({ chat, model: 'scripted' }), seen }
}
const text = (t: string): Block => ({ type: 'text', text: t })
const use = (name: string, input: unknown, id = name): Block => ({ type: 'tool_use', id, name, input })
const resultsOf = (req: ChatRequest) => req.messages[req.messages.length - 1].content.filter((b) => b.type === 'tool_result') as Extract<Block, { type: 'tool_result' }>[]

const CALC = `
/// Add two integers.
tool fn add(a: int, b: int): int => a + b
/// Divide a by b.
tool fn divide(a: int, b: int): Result<int, string> {
  if b == 0 { return Err("cannot divide by zero") }
  Ok(a / b)
}
/// Always fails.
tool fn explode(): int { panic("kaboom") }
agent Calc { model: "x", system: "calc", tools: [add, divide, explode] }
`

test('the loop: model -> tool -> model -> text', async () => {
  const m = scripted([[use('add', { a: 2, b: 3 })], (req) => [text(`sum is ${resultsOf(req)[0].text}`)]])
  assert.deepEqual(await lines(CALC + 'fn main() { print(Calc("2+3?")) }', m), ['sum is 5'])
  assert.equal(m.seen.length, 2)
  assert.equal(m.seen[0].system, 'calc')
  assert.deepEqual(m.seen[0].tools.map((t) => t.name), ['add', 'divide', 'explode'])
  assert.deepEqual(m.seen[0].messages, [{ role: 'user', content: [text('2+3?')] }])
  // the second request carries the assistant turn and one user turn holding the tool result
  assert.deepEqual(m.seen[1].messages.map((x) => x.role), ['user', 'assistant', 'user'])
  assert.deepEqual(resultsOf(m.seen[1]), [{ type: 'tool_result', id: 'add', text: '5', isError: false }])
})

test('tool failures go back to the model as error results', async () => {
  const m = scripted([
    [use('divide', { a: 1, b: 0 }, 't1'), use('explode', {}, 't2'), use('nope', {}, 't3'), use('add', { a: 'x', b: 1 }, 't4'), use('add', { a: 1 }, 't5'), use('add', { a: '7', b: 1 }, 't6')],
    (req) => [text(resultsOf(req).map((r) => `${r.isError ? 'ERR' : 'OK'} ${r.text}`).join('\n'))],
  ])
  assert.deepEqual(await lines(CALC + 'fn main() { print(Calc("go")) }', m), [
    'ERR cannot divide by zero',
    'ERR Error: kaboom',
    'ERR Unknown tool: nope. Available tools: add, divide, explode',
    'ERR Error: a: expected an integer, got "x"',
    'ERR Error: b is missing (expected an integer)',
    'OK 8', // a quoted number is repaired, as models often send them
  ])
})

test('tool calls from one turn run concurrently and results keep their order', async () => {
  const src = `
/// Wait, then answer.
tool fn slow(name: string, ms: int): string {
  print("start {name}")
  sleep(ms * 1ms)
  print("done {name}")
  name
}
agent A { model: "x", tools: [slow] }
fn main() {
  print(A("go"))
}`
  const m = scripted([[use('slow', { name: 'a', ms: 300 }, '1'), use('slow', { name: 'b', ms: 10 }, '2'), use('slow', { name: 'c', ms: 150 }, '3')], (req) => [text(resultsOf(req).map((r) => r.text).join(','))]])
  // All three start before any finishes, which proves the calls overlapped (one by one, each "done"
  // would follow its own "start"). The order of the "done" lines depends on timers, so it isn't
  // asserted: under load a 300 ms and a 150 ms sleep can finish in either order.
  const out = await lines(src, m)
  assert.deepEqual(out.slice(0, 3), ['start a', 'start b', 'start c'])
  assert.deepEqual(out.slice(3, 6).sort(), ['done a', 'done b', 'done c'])
  assert.equal(out[6], 'a,b,c') // results keep the call order, whatever order they finished in
})

test('handlers see text, tool calls and results in order', async () => {
  const src = CALC.replace('tools: [add, divide, explode] }', `tools: [add, divide, explode]
  on text(chunk) => print("text:{chunk}")
  on toolCall(name, input) => print("call:{name}:{input}")
  on toolResult(name, output, ok) => print("result:{name}:{output}:{ok}")
}`) + 'fn main() { Calc("go") }'
  const m = scripted([[text('thinking'), use('add', { a: 1, b: 2 })], [use('divide', { a: 1, b: 0 })], [text('done')]])
  assert.deepEqual(await lines(src, m), ['text:thinking', 'call:add:{"a":1,"b":2}', 'result:add:3:true', 'call:divide:{"a":1,"b":0}', 'result:divide:cannot divide by zero:false', 'text:done'])
})

test('conversation memory, turns, tokens, reset and fresh', async () => {
  const m = scripted([(req) => [text(`${req.messages.length} messages`)]])
  const src = 'agent A { model: "x" }\nfn main() {\n  print(A("one"))\n  print(A("two"))\n  print(A.turns())\n  print(A.tokens())\n  let b = A.fresh()\n  print(b("b"))\n  print(b.turns())\n  A.reset()\n  print(A("three"))\n}'
  assert.deepEqual(await lines(src, m), ['1 messages', '3 messages', '2', '30', '1 messages', '1', '1 messages'])
})

test('maxTurns stops a loop that never ends', async () => {
  const m = scripted([[use('add', { a: 1, b: 1 })]])
  const r = await runTin(CALC.replace('system: "calc"', 'maxTurns: 3') + 'fn main() { print(Calc("loop")) }', m)
  assert.equal(r.kind, 'panic')
  assert.match(r.error!, /Calc did not finish within 3 turns/)
  assert.equal(m.seen.length, 3)
})

test('refusals and truncated replies are errors, not answers', async () => {
  const stop = (kind: 'refusal' | 'max_tokens'): Chat => async () => ({ content: [text('partial')], stop: kind, detail: 'policy', inputTokens: 0, outputTokens: 0 })
  const src = 'agent A { model: "x" }\nfn main() { print(A("hi")) }'
  assert.match((await runTin(src, { models: () => ({ chat: stop('refusal'), model: 'x' }) })).error!, /declined this request \(policy\)/)
  assert.match((await runTin(src, { models: () => ({ chat: stop('max_tokens'), model: 'x' }) })).error!, /ran out of output tokens/)
})

test('an unknown model name is a clear error', async () => {
  const r = await runTin('agent A { model: "gpt-9" }\nfn main() { print(A("hi")) }')
  assert.match(r.error!, /no model provider for 'gpt-9'/)
})

// ── typed replies ────────────────────────────────────────────────────────
const TYPES = `
type Size = | Small | Large
type Shape = | Circle { r: float } | Square(float) | Dot
type Order = {
  /// What to make
  item: string
  size: Size
  qty: int
  price: float
  rush: bool
  notes: Option<string>
  tags: string[]
  shape: Shape
  wait: Duration
}
agent A { model: "x" }
`
test('a typed reply becomes a real value, and the schema describes the type', async () => {
  const order = { item: 'kettle', size: 'Large', qty: 2, price: 19.5, rush: true, notes: null, tags: ['a', 'b'], shape: { type: 'Circle', r: 1.5 }, wait: 1500 }
  const m = scripted([[use('answer', order)]])
  const out = await lines(TYPES + 'fn main() {\n  let o: Order = A("order")\n  print(o)\n  print(o.qty * 2)\n  print(o.wait + 500ms)\n}', m)
  assert.deepEqual(out, ['Order { item: "kettle", size: Large, qty: 2, price: 19.5, rush: true, notes: None, tags: ["a", "b"], shape: Circle { r: 1.5 }, wait: 1.5s }', '4', '2s'])
  const answer = m.seen[0].tools.find((t) => t.name === 'answer')!
  assert.deepEqual(answer.schema.required, ['item', 'size', 'qty', 'price', 'rush', 'tags', 'shape', 'wait'])
  assert.deepEqual(answer.schema.properties.item, { type: 'string', description: 'What to make' })
  assert.deepEqual(answer.schema.properties.size, { type: 'string', enum: ['Small', 'Large'] })
  assert.deepEqual(answer.schema.properties.notes, { type: 'string' })
  assert.deepEqual(answer.schema.properties.tags, { type: 'array', items: { type: 'string' } })
  assert.equal(answer.schema.properties.shape.anyOf.length, 3)
  assert.deepEqual(answer.schema.properties.shape.anyOf[1].required, ['type', 'value'])
  assert.match(m.seen[0].system, /call(ing)? the `answer` tool/)
})

test('scalar, list and sum-type replies', async () => {
  const cases: [string, unknown, string][] = [
    ['int', { value: 42 }, '42'],
    ['bool', { value: true }, 'true'],
    ['string[]', { value: ['x', 'y'] }, '["x", "y"]'],
    ['Size', { value: 'Small' }, 'Small'],
    ['Shape', { value: { type: 'Square', value: 2 } }, 'Square(2.0)'],
    ['Option<int>', { value: null }, 'None'],
    ['Option<int>', { value: 7 }, 'Some(7)'],
    ['int[][]', { value: [[1], [2, 3]] }, '[[1], [2, 3]]'],
  ]
  for (const [type, input, shown] of cases) {
    const m = scripted([[use('answer', input)]])
    assert.deepEqual(await lines(TYPES + `fn main() {\n  let v: ${type} = A("q")\n  print(v)\n}`, m), [shown], type)
  }
})

test('a wrong-shaped answer is sent back to the model to correct', async () => {
  const m = scripted([[use('answer', { value: 'many' }, 'a1')], (req) => [use('answer', { value: resultsOf(req)[0].isError ? 3 : -1 }, 'a2')]])
  assert.deepEqual(await lines(TYPES + 'fn main() {\n  let n: int = A("how many?")\n  print(n)\n}', m), ['3'])
  assert.match(resultsOf(m.seen[1])[0].text, /answer: expected an integer, got "many"/)
})

test('a model that answers in prose is nudged to use the answer tool', async () => {
  const m = scripted([[text('It is seven.')], [use('answer', { value: 7 })]])
  assert.deepEqual(await lines(TYPES + 'fn main() {\n  let n: int = A("how many?")\n  print(n)\n}', m), ['7'])
  const nudge = m.seen[1].messages[m.seen[1].messages.length - 1]
  assert.equal(nudge.role, 'user')
  assert.match((nudge.content[0] as any).text, /calling the `answer` tool/)
})

test('typed replies can use tools first', async () => {
  const m = scripted([[use('add', { a: 20, b: 22 })], (req) => [use('answer', { value: Number(resultsOf(req)[0].text) })]])
  assert.deepEqual(await lines(CALC + 'fn main() {\n  let n: int = Calc("sum")\n  print(n + 1)\n}', m), ['43'])
})

// ── tools: marshalling in both directions ────────────────────────────────
test('tool arguments and results cross the boundary as typed values', async () => {
  const src = `
type Point = { x: float, y: float }
type Kind = | Hot | Cold
/// Describe everything received.
tool fn echo(n: int, f: float, b: bool, s: string, xs: int[], p: Point, k: Kind, o: Option<string>, d: Duration): string =>
  "{n} {f} {b} {s} {xs} {p} {k} {o} {d}"
/// Return a record.
tool fn make(): Point[] => [Point { x: 1.0, y: 2.0 }]
/// Return nothing.
tool fn quiet() {}
agent A { model: "x", tools: [echo, make, quiet] }
fn main() { print(A("go")) }`
  const input = { n: 1, f: 2.5, b: true, s: 'hi', xs: [1, 2], p: { x: 0.5, y: 1 }, k: 'Cold', d: 250 }
  const m = scripted([[use('echo', input, '1'), use('make', {}, '2'), use('quiet', {}, '3')], (req) => [text(resultsOf(req).map((r) => r.text).join(' | '))]])
  assert.deepEqual(await lines(src, m), ['1 2.5 true hi [1, 2] Point { x: 0.5, y: 1.0 } Cold None 250ms | [{"x":1,"y":2}] | ok'])
  const echo = m.seen[0].tools[0]
  assert.equal(echo.description, 'Describe everything received.')
  assert.deepEqual(echo.schema.required, ['n', 'f', 'b', 's', 'xs', 'p', 'k', 'd'])
})

// ── guarded tools ────────────────────────────────────────────────────────
const GUARDED = `
/// Delete a file.
guarded tool fn remove(path: string): string {
  print("removed {path}")
  "gone"
}
agent J { model: "x", tools: [remove] }
fn main() { print(J("clean")) }`
test('a guarded tool runs only when approved', async () => {
  const turns = [[use('remove', { path: 'a.txt' })], (req: ChatRequest) => [text(resultsOf(req)[0].text)]]
  const asked: unknown[] = []
  const yes = await lines(GUARDED, { ...scripted(turns), approve: async (tool, input) => (asked.push([tool, input]), true) })
  assert.deepEqual(yes, ['removed a.txt', 'gone'])
  assert.deepEqual(asked, [['remove', { path: 'a.txt' }]])
  const no = await lines(GUARDED, { ...scripted(turns), approve: async () => false })
  assert.deepEqual(no, ['Tool call not approved. Do not retry it; continue without it.'])
  const nobody = await lines(GUARDED, scripted(turns))
  assert.deepEqual(nobody, ['Tool call not approved. Do not retry it; continue without it.'])
})

test('a host may answer { ok, why }: only ok: true approves, and a denial\'s reason reaches the model', async () => {
  const turns = [[use('remove', { path: 'b.txt' })], (req: ChatRequest) => [text(resultsOf(req)[0].text)]]
  assert.deepEqual(await lines(GUARDED, { ...scripted(turns), approve: async () => ({ ok: true }) }), ['removed b.txt', 'gone'])
  const why = await lines(GUARDED, { ...scripted(turns), approve: async () => ({ ok: false, why: 'nobody is at this socket' }) })
  assert.deepEqual(why, ['Tool call not approved: nobody is at this socket. Do not retry it; continue without it.'])
  // anything else is a no, as before
  for (const odd of [{ ok: 'yes' }, 'true', 1] as unknown[]) {
    assert.deepEqual(await lines(GUARDED, { ...scripted(turns), approve: async () => odd as boolean }), ['Tool call not approved. Do not retry it; continue without it.'], JSON.stringify(odd))
  }
  // the mock model says what happened, with the reason
  const mock = await lines(GUARDED.replace('model: "x"', 'model: "mock"').replace('J("clean")', 'J("remove \'c.txt\'")'), { approve: async () => ({ ok: false, why: 'no one asked' }) })
  assert.deepEqual(mock, ['mock: not approved, nothing was done (no one asked)'])
})

// ── composition ──────────────────────────────────────────────────────────
test('sub-agents, agent values, spawn and pipes', async () => {
  const src = `
/// Knows numbers.
agent Worker { model: "x", system: "worker" }
agent Boss { model: "x", system: "boss", tools: [Worker] }
fn relay(a: Agent, q: string): string => a(q)
fn main() {
  print(Boss("delegate"))
  print(relay(Worker, "direct"))
  let local = agent { model: "x", system: "local {1 + 1}" }
  print(local("hi"))
  let t = spawn Worker.fresh().ask("spawned")
  print(await t)
  let other = Worker.fresh()
  print("piped" |> other)
}`
  const chat: Chat = async (req) => {
    const last = req.messages[req.messages.length - 1].content
    if (req.system === 'boss') {
      const r = last.find((b) => b.type === 'tool_result') as any
      if (r) return { content: [text(`boss got: ${r.text}`)], stop: 'end', inputTokens: 0, outputTokens: 0 }
      return { content: [use('Worker', { input: 'sub question' })], stop: 'tool_use', inputTokens: 0, outputTokens: 0 }
    }
    return { content: [text(`${req.system}<${(last[last.length - 1] as any).text}>`)], stop: 'end', inputTokens: 0, outputTokens: 0 }
  }
  const out = await lines(src, { models: () => ({ chat, model: 'x' }) })
  assert.deepEqual(out, ['boss got: worker<sub question>', 'worker<direct>', 'local 2<hi>', 'worker<spawned>', 'worker<piped>'])
})

test('one agent answers one question at a time', async () => {
  const chat: Chat = async (req) => {
    await new Promise((r) => setTimeout(r, 15))
    return { content: [text(String(req.messages.length))], stop: 'end', inputTokens: 0, outputTokens: 0 }
  }
  const src = 'agent A { model: "x" }\nfn main() {\n  let a = spawn A("1")\n  let b = spawn A("2")\n  print(await a)\n  print(await b)\n}'
  assert.deepEqual(await lines(src, { models: () => ({ chat, model: 'x' }) }), ['1', '3'])
})

// ── record and replay ────────────────────────────────────────────────────
test('a recorded run replays with no model and the same output', async () => {
  const src = CALC + 'fn main() {\n  print(Calc("2+3?"))\n  print(randomInt(0, 1000000))\n  let n: int = Calc("typed")\n  print(n)\n}'
  const tape = emptyTape()
  const live = await lines(src, { ...scripted([[use('add', { a: 2, b: 3 })], [text('five')], [use('answer', { value: 9 })]]), record: tape })
  assert.equal(tape.model.length, 3)
  assert.equal(tape.random.length, 1)
  const replayed = await lines(src, { replay: structuredClone(tape) })
  assert.deepEqual(replayed, live)
  // a changed prompt no longer matches the tape
  const changed = await runTin(src.replace('2+3?', '2+4?'), { replay: structuredClone(tape) })
  assert.match(changed.error!, /not on the tape/)
})

// ── schemas ──────────────────────────────────────────────────────────────
test('tool schemas come from signatures and doc comments', async () => {
  const src = `
type Unit = | Celsius | Fahrenheit
/// Look up the weather.
tool fn weather(
  /// City name
  city: string,
  unit: Unit,
  /// How many days ahead
  days: Option<int>,
): string => city
fn main() {}`
  const instance = await instantiate(compile(src).wasm)
  assert.deepEqual(instance.toolSpecs(), [
    {
      name: 'weather',
      description: 'Look up the weather.',
      schema: {
        type: 'object',
        properties: {
          city: { type: 'string', description: 'City name' },
          unit: { type: 'string', enum: ['Celsius', 'Fahrenheit'] },
          days: { type: 'integer', description: 'How many days ahead' },
        },
        required: ['city', 'unit'],
        additionalProperties: false,
      },
    },
  ])
})
