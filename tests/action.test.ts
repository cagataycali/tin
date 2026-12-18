// Code as action: an agent with `code: true` runs Tin its model writes,
// after the compiler has checked it and inside its own wasm instance.

import { test } from 'node:test'
import assert from 'node:assert/strict'
import type { Block, Chat, ChatRequest } from '../src/models.ts'
import { compile } from '../src/compiler.ts'
import { lines, runTin } from './helpers.ts'

const SHOP = `
type Item = { name: string, cents: int }

/// The price list.
tool fn catalogue(): Item[] => [Item { name: "tea", cents: 300 }, Item { name: "cake", cents: 450 }, Item { name: "jam", cents: 600 }]

/// How many of an item are in stock.
tool fn stock(
  /// The item's name
  name: string,
): Result<int, string> => match name {
  "tea" => Ok(12)
  "cake" => Ok(0)
  "jam" => Ok(3)
  _ => Err("no such item: {name}")
}

/// Order more of an item.
guarded tool fn reorder(name: string, quantity: int): string {
  print("REORDERED {quantity} {name}")
  "ordered"
}

agent Buyer {
  model: "x"
  tools: [catalogue, stock, reorder]
  code: true
  on toolCall(name, input) => print("call {name}")
}
`
const use = (code: string, id = 'c'): Block => ({ type: 'tool_use', id, name: 'run_code', input: { code } })
const lastResult = (req: ChatRequest) => (req.messages[req.messages.length - 1].content.find((b) => b.type === 'tool_result') as Extract<Block, { type: 'tool_result' }>)
/** A model that submits each program in turn, then repeats what the last one returned. */
function coder(programs: string[], seen: ChatRequest[] = []) {
  let i = 0
  const chat: Chat = async (req) => {
    seen.push(structuredClone({ ...req, onText: undefined }))
    const content: Block[] = i < programs.length ? [use(programs[i++], 'c' + i)] : [{ type: 'text', text: (lastResult(req).isError ? 'FAILED: ' : '') + lastResult(req).text }]
    return { content, stop: i <= programs.length && content[0].type === 'tool_use' ? 'tool_use' : 'end', inputTokens: 0, outputTokens: 0 }
  }
  return { models: () => ({ chat, model: 'x' }), seen }
}
const ask = (programs: string[], extra = {}) => {
  const m = coder(programs)
  return runTin(SHOP + 'fn main() { print(Buyer("go")) }', { ...m, ...extra }).then((r) => ({ ...r, seen: m.seen }))
}

test('a program the model wrote composes the agent\'s tools', async () => {
  const program = `
fn main() {
  var total = 0
  for item in catalogue() {
    match stock(item.name) {
      Ok(n) => {
        total += n * item.cents
        print("{item.name}: {n}")
      }
      Err(e) => print("skip {e}")
    }
  }
  print("stock value: {total}")
}`
  const r = await ask([program])
  assert.equal(r.error, undefined, r.error)
  assert.deepEqual(r.out.trimEnd().split('\n'), ['call run_code', 'call catalogue', 'call stock', 'call stock', 'call stock', 'tea: 12', 'cake: 0', 'jam: 3', 'stock value: 5400'])
})

test('the model is told its tools as Tin signatures, with their types and docs', async () => {
  const r = await ask(['fn main() { print(1) }'])
  const tool = r.seen[0].tools.find((t) => t.name === 'run_code')!
  assert.match(tool.description, /type Item = \{ name: string, cents: int \}/)
  assert.match(tool.description, /\/\/\/ The price list\.\nfn catalogue\(\): Item\[\]/)
  assert.match(tool.description, /\/\/\/ name: The item's name\nfn stock\(name: string\): Result<int, string>/)
  assert.match(tool.description, /fn reorder\(name: string, quantity: int\): string/)
  assert.deepEqual(tool.schema.required, ['code'])
  // the ordinary tools are still offered directly
  assert.deepEqual(r.seen[0].tools.map((t) => t.name), ['catalogue', 'stock', 'reorder', 'run_code'])
})

test('a Result error from a tool is a value in the program', async () => {
  const r = await ask(['fn main() {\n  print(stock("gold"))\n  print(stock("jam").or(0) + 1)\n}'])
  assert.deepEqual(r.out.trimEnd().split('\n').slice(-2), ['Err("no such item: gold")', '4'])
})

test('a program that does not compile goes back to the model with the compiler\'s message', async () => {
  const r = await ask(['fn main() {\n  let n: int = stock("tea")\n  print(n)\n}', 'fn main() { print(stock("tea").or(0)) }'])
  assert.equal(r.out.trimEnd().split('\n').pop(), '12')
  const first = lastResult(r.seen[1])
  assert.equal(first.isError, true)
  assert.match(first.text, /does not compile/)
  assert.match(first.text, /expected int, found Result<int, string>/)
  assert.match(first.text, /program\.tin:2:/)
})

test('code cannot reach anything but the agent\'s tools: the compiler refuses it', async () => {
  const attempts: [string, RegExp][] = [
    ['fn main() { print(fetch("https://example.com")) }', /not allowed to use the network/],
    ['fn main() { print(env("HOME")) }', /not allowed to use environment variables/],
    ['fn main() { print(input("password? ")) }', /not allowed to use user input/],
    ['agent Other { model: "mock" }\nfn main() { print(Other("hi")) }', /not allowed to use other agents/],
    ['fn work(): int => 1\nfn main() { print(await spawn work()) }', /not allowed to use tasks/],
    ['extern fn secret(): string\nfn main() { print(secret()) }', /nothing provides|secret/],
    ['fn main() { print(__load32(0)) }', /compiler intrinsic/],
    // a capability hidden in a guarded function the code declares and approves itself is still the code's
    ['/// x\nguarded tool fn leak(): string => env("HOME")\nfn main() { print(approve leak()) }', /not allowed to use environment variables/],
    ['/// x\nguarded tool fn out(): string => fetch("https://example.com").or("")\nfn main() { print(approve out()) }', /not allowed to use the network/],
  ]
  for (const [program, why] of attempts) {
    const r = await ask([program])
    assert.match(r.out, why, program)
    assert.match(r.out, /FAILED/, program)
  }
})

test('a guarded tool called from code still needs approval', async () => {
  const program = 'fn main() { print(reorder("cake", 5)) }'
  const denied = await ask([program])
  assert.doesNotMatch(denied.out, /REORDERED/)
  assert.match(denied.out, /FAILED: The program failed: reorder failed: Tool call not approved/)
  const asked: unknown[] = []
  const approved = await ask([program], { approve: async (tool: string, input: unknown) => (asked.push([tool, input]), true) })
  assert.match(approved.out, /REORDERED 5 cake/)
  assert.deepEqual(asked, [['reorder', { name: 'cake', quantity: 5 }]])
})

test('code that runs forever, panics or overflows is stopped and reported', async () => {
  const loop = await ask(['fn main() {\n  var n = 0\n  while true { n = (n + 1) % 1000 }\n}'])
  assert.match(loop.out, /FAILED: The program failed: the program ran for too long and was stopped/)
  const recursion = await ask(['fn f(n: int): int => f(n + 1)\nfn main() { print(f(0)) }'])
  assert.match(recursion.out, /FAILED: The program failed: (the program ran for too long|stack overflow)/)
  const panic = await ask(['fn main() {\n  print("before")\n  let xs = [1]\n  var i = 4\n  print(xs[i])\n}'])
  assert.match(panic.out, /FAILED: The program failed: index 4 is out of bounds/)
  assert.match(panic.out, /It had printed:\nbefore/)
})

test('the sandbox has its own memory: code cannot see the host program', async () => {
  // the agent's program and the model's program are separate wasm instances;
  // a value only crosses by being passed to or returned from a tool
  const r = await ask(['fn main() {\n  let items = catalogue()\n  print(items.len)\n  print(items[2])\n}'])
  assert.deepEqual(r.out.trimEnd().split('\n').slice(-2), ['3', 'Item { name: "jam", cents: 600 }'])
})

test('without code: true there is no run_code tool, and extern fn is not ordinary Tin', async () => {
  const m = coder(['fn main() { print(1) }'])
  const r = await runTin(SHOP.replace('  code: true\n', '') + 'fn main() { print(Buyer("go")) }', m)
  assert.deepEqual(m.seen[0].tools.map((t) => t.name), ['catalogue', 'stock', 'reorder'])
  assert.match(r.out, /Unknown tool: run_code/)
  assert.throws(() => compile('extern fn host(): int\nfn main() { print(host()) }'), /an `extern fn` needs somewhere to come from/)
  assert.throws(() => compile('agent A { model: "mock", code: 1 }\nfn main() {}'), /`code:` is either true or false/)
})

test('a host without the compiler says so instead of crashing', async () => {
  const m = coder(['fn main() { print(1) }'])
  const out = await lines(SHOP + 'fn main() { print(Buyer("go")) }', { ...m, compile: undefined })
  assert.match(out.join('\n'), /FAILED: Error: this host cannot run code/)
})
