// What agent-written code (`code: true`) may cost and call: only the listed tool fns (never a sub-agent or run_code
// by declaring it), and one step budget and token budget for the whole question, shared by every program it runs and
// by the questions those programs' tool calls ask.

import { test } from 'node:test'
import assert from 'node:assert/strict'
import type { Block, Chat, ChatRequest, ModelResolver } from '../src/models.ts'
import { runTin } from './helpers.ts'

const use = (name: string, input: unknown, id: string): Block => ({ type: 'tool_use', id, name, input })
const results = (req: ChatRequest) => req.messages[req.messages.length - 1].content.flatMap((b) => (b.type === 'tool_result' ? [b] : []))

/** One script per system prompt: each turn is a list of programs to run, or a final text. */
function models(script: Record<string, (string[] | string)[]>, tokens: Record<string, number> = {}) {
  const asked: Record<string, number> = {}
  const seen: Record<string, ChatRequest[]> = {}
  let id = 0
  const chat: Chat = (req) => {
    const who = Object.keys(script).find((k) => req.system.startsWith(k))!
    const n = (asked[who] = (asked[who] ?? 0) + 1)
    ;(seen[who] ??= []).push(structuredClone({ ...req, onText: undefined }))
    const turn = script[who][Math.min(n, script[who].length) - 1]
    const content: Block[] = typeof turn === 'string' ? [{ type: 'text', text: turn }] : turn.map((code) => use('run_code', { code }, `c${++id}`))
    // (a reply reports both sides: under a tokenBudget one without usage fails the question, tests/budget-usage.test.ts)
    return { content, stop: typeof turn === 'string' ? 'end' : 'tool_use', inputTokens: tokens[who] ?? 0, outputTokens: 1 }
  }
  const resolver: ModelResolver = () => ({ chat, model: 'x' })
  return { resolver, asked, seen }
}
const toolTexts = (m: ReturnType<typeof models>, who: string) => m.seen[who].slice(1).flatMap((r) => results(r).map((b) => `${b.isError ? 'error: ' : ''}${b.text}`))

const HELPERS = `
agent Helper { model: "x", system: "helper" }
/// A number.
tool fn one(): int {
  print("ran one")
  1
}
agent Boss { model: "x", system: "boss", tools: [one, Helper], code: true, maxTurns: 3 }
fn main() { print(Boss("go")) }`

test('code cannot call a sub-agent by declaring it: nothing runs, and the model is told why', async () => {
  const program = 'extern fn Helper(input: string)\nfn main() {\n  print(one())\n  for i in 0..300 { Helper("again") }\n}'
  const m = models({ boss: [[program], 'done'], helper: ['helped'] })
  const r = await runTin(HELPERS, { models: m.resolver })
  assert.equal(r.error, undefined, r.error)
  assert.equal(m.asked.helper, undefined)
  assert.doesNotMatch(r.out, /ran one/)
  assert.match(toolTexts(m, 'boss')[0], /^error: Refused before running: the program declares `extern fn Helper`/)
})

test('code cannot run code: declaring run_code, or any other name, is refused', async () => {
  for (const [decl, name] of [['extern fn run_code(code: string)', 'run_code'], ['extern fn run_code(code: string): string', 'run_code'], ['extern fn shell(cmd: string): string', 'shell']]) {
    const m = models({ boss: [[`${decl}\nfn main() { print(one()) }`], 'done'] })
    const r = await runTin(HELPERS, { models: m.resolver })
    assert.equal(r.error, undefined, r.error)
    assert.doesNotMatch(r.out, /ran one/)
    assert.match(toolTexts(m, 'boss')[0], new RegExp(`^error: Refused before running: the program declares \`extern fn ${name}\``))
  }
})

const spin = (passes: number, say: string) => `fn main() {\n  var n = 0\n  for i in 0..${passes} { n += 1 }\n  print("${say} {n}")\n}`

test('every program of one question spends from one step budget', async () => {
  const m = models({ boss: [[spin(12_000_000, 'first'), spin(12_000_000, 'second')], [spin(1, 'third')], 'done'] })
  const r = await runTin(HELPERS, { models: m.resolver })
  assert.equal(r.error, undefined, r.error)
  const texts = toolTexts(m, 'boss')
  assert.equal(texts[0], 'first 12000000')
  assert.match(texts[1], /^error: The program failed: the program ran for too long and was stopped/)
  assert.match(texts[2], /^error: .*ran for too long/)
})

test('a new question gets a new step budget', async () => {
  const m = models({ boss: [[spin(12_000_000, 'ran')], 'done', [spin(12_000_000, 'ran')], 'done'] })
  const r = await runTin(HELPERS.replace('print(Boss("go"))', 'print(Boss("go"))\n  print(Boss("again"))'), { models: m.resolver })
  assert.equal(r.error, undefined, r.error)
  assert.equal(r.out, 'done\ndone\n')
  const last = results(m.seen.boss[3])[0]
  assert.deepEqual([last.isError, last.text], [false, 'ran 12000000'])
})

test('a code agent asked from inside code spends from the same step budget', async () => {
  const src = `
agent Inner { model: "x", system: "inner", code: true, tools: [two] }
/// Two.
tool fn two(): int => 2
/// Ask the inner agent.
tool fn delegate(): string => Inner.fresh().ask("work")
agent Outer { model: "x", system: "outer", tools: [delegate], code: true }
fn main() { print(Outer("go")) }`
  const outer = 'fn main() {\n  var n = 0\n  for i in 0..12000000 { n += 1 }\n  print(delegate())\n}'
  const m = models({ outer: [[outer], 'done'], inner: [[spin(12_000_000, 'inner')], 'inner done'] })
  const r = await runTin(src, { models: m.resolver })
  assert.equal(r.error, undefined, r.error)
  assert.match(toolTexts(m, 'inner')[0], /^error: The program failed: the program ran for too long/)
})

const BUDGET = `
agent Helper { model: "x", system: "helper" }
/// Ask the helper.
tool fn think(q: string): string => Helper.fresh().ask(q)
agent Boss { model: "x", system: "boss", tools: [think], code: true, tokenBudget: 1000 }
fn main() { match Boss.try("go") { Ok(t) => print(t), Err(e) => print("{e}") } }`

test('questions asked from inside code count against the question\'s token budget, and stop it', async () => {
  const loop = 'fn main() {\n  for i in 0..300 { print(think("again {i}")) }\n}'
  const m = models({ boss: [[loop], 'done'], helper: ['helped'] }, { helper: 400, boss: 10 })
  const r = await runTin(BUDGET, { models: m.resolver })
  assert.equal(r.error, undefined, r.error)
  assert.equal(m.asked.helper, 3, 'the third answer passes 1000 tokens; no fourth question')
  assert.equal(m.asked.boss, 1, 'and no further model call of the question itself')
  assert.equal(r.out, 'OverBudget(1000)\n')
})

test('a tool called from code gets what is left of the budget: an agent it asks cannot start past it', async () => {
  const src = `
agent Helper { model: "x", system: "helper" }
/// Ask the helper twice.
tool fn twice(): string {
  let h = Helper.fresh()
  let a = h.ask("one")
  match h.try("two") { Ok(t) => "{a} {t}", Err(e) => "{a} then {e}" }
}
agent Boss { model: "x", system: "boss", tools: [twice], code: true, tokenBudget: 1000 }
fn main() { match Boss.try("go") { Ok(t) => print(t), Err(e) => print("{e}") } }`
  const m = models({ boss: [['fn main() { print(twice()) }'], 'done'], helper: ['helped'] }, { helper: 2000, boss: 10 })
  await runTin(src, { models: m.resolver })
  assert.equal(m.asked.helper, 1)
})

test('a reply that itself used up the budget still has its program\'s calls run, like any tool call; then no model call', async () => {
  const m = models({ boss: [['fn main() { print(one() + one()) }'], 'done'], helper: ['helped'] }, { boss: 50 })
  const r = await runTin(HELPERS.replace('maxTurns: 3', 'tokenBudget: 40').replace('print(Boss("go"))', 'match Boss.try("go") { Ok(t) => print(t), Err(e) => print("{e}") }'), { models: m.resolver })
  assert.equal(r.error, undefined, r.error)
  assert.equal(r.out, 'ran one\nran one\nOverBudget(40)\n')
  assert.equal(m.asked.boss, 1)
})
