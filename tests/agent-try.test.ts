// `A.try(prompt)`: a failed agent loop is Err(AgentError) instead of a panic.
// Scripted models drive every failure the loop knows; no network.

import { test } from 'node:test'
import assert from 'node:assert/strict'
import type { Chat, ChatRequest, ChatResponse } from '../src/models.ts'
import { lines, runTin } from './helpers.ts'

const reply = (r: Partial<ChatResponse>): ChatResponse => ({ content: [], stop: 'end', inputTokens: 1, outputTokens: 1, ...r })
const models = (chat: Chat) => () => ({ chat, model: 'scripted' })

const PROGRAM = `
/// Add two integers.
tool fn add(a: int, b: int): int => a + b
agent A { model: "x", tools: [add], maxTurns: 2 }
fn main() {
  print(A.try("go"))
}
`

async function outcome(chat: Chat): Promise<string> {
  return (await lines(PROGRAM, { models: models(chat) }))[0]
}

test('try: an answer is Ok(text)', async () => {
  assert.equal(await outcome(async () => reply({ content: [{ type: 'text', text: 'fine' }] })), 'Ok("fine")')
})

test('try: each failure of the agent loop has its own AgentError', async () => {
  const loop: Chat = async () => reply({ content: [{ type: 'tool_use', id: 'u', name: 'add', input: { a: 1, b: 2 } }], stop: 'tool_use' })
  assert.equal(await outcome(loop), 'Err(TurnLimit(2))')
  assert.equal(await outcome(async () => reply({ stop: 'refusal', detail: 'policy' })), 'Err(Refused("policy"))')
  assert.equal(await outcome(async () => reply({ content: [{ type: 'text', text: 'and th' }], stop: 'max_tokens' })), 'Err(Cut)')
  assert.equal(await outcome(async () => { throw new Error('model call failed: rate limited') }), 'Err(Failed("model call failed: rate limited"))')
  const r = await lines(PROGRAM.replace('model: "x"', 'model: "nobody-knows"'), {})
  assert.equal(r[0], `Err(Failed("no model provider for 'nobody-knows'"))`)
})

test('try: a typed reply that never comes is NoAnswer; a typed one is Ok(value)', async () => {
  const src = `
type Order = { item: string, quantity: int }
agent C { model: "x" }
fn main() {
  let r: Result<Order, AgentError> = C.try("order")
  print(r)
}
`
  const chatty: Chat = async () => reply({ content: [{ type: 'text', text: 'two teas' }] })
  assert.deepEqual(await lines(src, { models: models(chatty) }), ['Err(NoAnswer)'])
  const good: Chat = async (req) =>
    req.messages.length > 1
      ? reply({ content: [{ type: 'text', text: 'done' }] })
      : reply({ content: [{ type: 'tool_use', id: 'a', name: 'answer', input: { item: 'tea', quantity: 2 } }], stop: 'tool_use' })
  assert.deepEqual(await lines(src, { models: models(good) }), ['Ok(Order { item: "tea", quantity: 2 })'])
})

test('try: a failed call leaves the conversation as it was', async () => {
  const seen: ChatRequest[] = []
  let n = 0
  const chat: Chat = async (req) => {
    seen.push(structuredClone({ ...req, onText: undefined }))
    if (n++ === 0) return reply({ stop: 'refusal' })
    return reply({ content: [{ type: 'text', text: 'second' }] })
  }
  const out = await lines(`agent A { model: "x" }\nfn main() {\n  print(A.try("first"))\n  print(A("second"))\n}`, { models: models(chat) })
  assert.deepEqual(out, ['Err(Refused(""))', 'second'])
  // the refused prompt is gone: the model sees only the new question
  assert.deepEqual(seen[1].messages.map((m) => m.content.map((b) => (b.type === 'text' ? b.text : b.type))), [['second']])
})

test('try: without try the same failure still panics; a panicking tool is not an AgentError', async () => {
  const refuse: Chat = async () => reply({ stop: 'refusal' })
  const plain = await runTin(`agent A { model: "x" }\nfn main() { print(A("go")) }`, { models: models(refuse) })
  assert.equal(plain.kind, 'panic')
  assert.match(plain.error!, /declined/)
  // a tool that panics goes back to the model as a failed call, and the loop carries on
  let n = 0
  const chat: Chat = async () => (n++ === 0 ? reply({ content: [{ type: 'tool_use', id: 'u', name: 'boom', input: {} }], stop: 'tool_use' }) : reply({ content: [{ type: 'text', text: 'ok' }] }))
  const out = await lines(`/// x\ntool fn boom(): int { panic("kaboom") }\nagent A { model: "x", tools: [boom] }\nfn main() { print(A.try("go")) }`, { models: models(chat) })
  assert.deepEqual(out, ['Ok("ok")'])
})

test('try: the expected type must be Result<T, AgentError>', async () => {
  const wrong = await runTin(`agent A { model: "mock" }\nfn main() {\n  let r: Result<string, string> = A.try("go")\n}`)
  assert.equal(wrong.kind, 'compile')
  assert.match(wrong.error!, /gives Result<T, AgentError>, but Result<string, string> was expected/)
  const bare = await runTin(`agent A { model: "mock" }\nfn main() {\n  let r: string = A.try("go")\n}`)
  assert.match(bare.error!, /gives Result<T, AgentError>/)
  assert.deepEqual(await lines(`agent A { model: "mock" }\nfn main() { print(A.try("go").isOk()) }`), ['true'])
})

test('try: a stopped task is still stopped, not an Err', async () => {
  const slow: Chat = () => new Promise(() => {})
  const out = await lines(`agent A { model: "x" }\nfn ask(): string => match A.try("go") { Ok(t) => t, Err(e) => "err {e}" }\nfn main() {\n  print(spawn ask() |> within(20ms))\n}`, { models: models(slow) })
  assert.deepEqual(out, ['None'])
})

test('tokenBudget: no new model call once a question has used its budget; output is capped to what is left', async () => {
  const seen: number[] = []
  const chat: Chat = async (req) => {
    seen.push(req.maxTokens)
    return reply({ content: [{ type: 'tool_use', id: 'u' + seen.length, name: 'add', input: { a: 1, b: 2 } }], stop: 'tool_use', inputTokens: 60, outputTokens: 10 })
  }
  const src = `
/// Add two integers.
tool fn add(a: int, b: int): int => a + b
agent A { model: "x", tools: [add], tokenBudget: 100 }
fn main() {
  print(A.try("go"))
  print(A.tokens())
  print(A.try("again"))
}
`
  const out = await lines(src, { models: models(chat) })
  assert.deepEqual(out, ['Err(OverBudget(100))', '140', 'Err(OverBudget(100))'])
  // each question gets its own budget: 100 then 30 left, twice
  assert.deepEqual(seen, [100, 30, 100, 30])
  const plain = await runTin(src.replace('A.try("go")', 'A("go")'), { models: models(chat) })
  assert.equal(plain.kind, 'panic')
  assert.match(plain.error!, /A used 140 tokens, its budget is 100 \(set tokenBudget to allow more\)/)
})

test('tokenBudget: the mock model counts tokens (4 characters each), so budgets work offline', async () => {
  const src = `
/// Add two integers.
tool fn add(a: int, b: int): int => a + b
agent Cheap { model: "mock", tools: [add], tokenBudget: 50 }
agent Roomy { model: "mock", tools: [add], tokenBudget: 5000 }
fn main() {
  print(Cheap.try("add 2 and 3"))
  print(Roomy.try("add 2 and 3"))
  print(Roomy.tokens() > 0)
}
`
  assert.deepEqual(await lines(src), ['Err(OverBudget(50))', 'Ok("mock: 5")', 'true'])
  const bad = await runTin(`agent A { model: "mock", tokenBudget: "lots" }\nfn main() {}`)
  assert.equal(bad.kind, 'compile')
})

test('try: a model name the resolver refuses (bad tin: build, thinking, header) is Err(Failed), not a panic', async () => {
  const r = await lines(PROGRAM, { models: () => { throw new Error("tin:9b is not a Tin build (builds: 0.8b, 2b, 4b)") } })
  assert.equal(r[0], `Err(Failed("tin:9b is not a Tin build (builds: 0.8b, 2b, 4b)"))`)
})
