// A.save() / A.restore(state): an agent's conversation is plain data the program can keep.

import { test } from 'node:test'
import assert from 'node:assert/strict'
import type { Chat, ChatRequest } from '../src/models.ts'
import { lines, runTin } from './helpers.ts'

test('a restored agent carries on the same conversation; the model sees it all', async () => {
  const seen: ChatRequest[] = []
  const chat: Chat = async (req) => {
    seen.push(structuredClone({ ...req, onText: undefined }))
    return { content: [{ type: 'text', text: `reply ${seen.length}` }], stop: 'end', inputTokens: 3, outputTokens: 2 }
  }
  const src = `
agent A { model: "x" }
fn main() {
  print(A("first"))
  let state = A.save()
  let b = A.fresh()            // a new agent with an empty conversation: think "after a crash"
  print(b.restore(state))
  print(b("second"))
  print("{b.turns()} {b.tokens()}")
}
`
  assert.deepEqual(await lines(src, { models: () => ({ chat, model: 'x' }) }), ['reply 1', 'Ok(2)', 'reply 2', '2 10'])
  const texts = seen[1].messages.map((m) => `${m.role}:${m.content.map((b) => (b.type === 'text' ? b.text : b.type)).join()}`)
  assert.deepEqual(texts, ['user:first', 'assistant:reply 1', 'user:second'])
})

test('save is JSON; restore refuses anything else, and tool calls the agent cannot make', async () => {
  const out = await lines(`
/// Add.
tool fn add(a: int, b: int): int => a + b
agent Calc { model: "mock", tools: [add] }
agent Bare { model: "mock" }
fn main() {
  Calc("add 2 and 3")
  let state = Calc.save()
  print(state.startsWith("\\{"))
  print(Calc.fresh().restore("nope"))
  print(Calc.fresh().restore("[1, 2]"))
  print(Bare.restore(state))
  print(Calc.fresh().restore(state))
}
`)
  assert.deepEqual(out, [
    'true',
    'Err("not a saved agent: the text is not JSON")',
    'Err("not a saved agent: expected the text A.save() returns")',
    `Err("the saved conversation calls 'add', which this agent does not have")`,
    'Ok(4)',
  ])
  const bad = await runTin('agent A { model: "mock" }\nfn main() { A.restore(1) }')
  assert.equal(bad.kind, 'compile')
})
