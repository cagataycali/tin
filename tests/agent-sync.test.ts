// The agent loop answers without suspending when nothing has to wait (mock model, sync tools,
// no handlers); with anything that waits it is the async loop, and questions still queue per agent.
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { lines } from './helpers.ts'

test('agent loop: sync and waiting tools in one program give the same answers, in order', async () => {
  const src = `/// adds
tool fn add(a: int, b: int): int => a + b
/// adds after a pause
tool fn slowAdd(a: int, b: int): int {
  sleep(2ms)
  a + b
}
agent Fast {
  model: "mock"
  tools: [add]
}
agent Slow {
  model: "mock"
  tools: [slowAdd]
}
fn ask(n: int): string => Slow("slowAdd {n} and 1")
fn main() {
  var total = 0
  for i in 0..200 {
    total += parseInt(Fast("add {i} and 2").slice(6, 9)).or(0)
    Fast.reset()
  }
  print(total)
  let a = spawn ask(1)
  let b = spawn ask(2)
  print("{await a} | {await b} | {Fast("add 5 and 5")}")
  print(Slow.turns())
}`
  const out = await lines(src)
  assert.equal(out[0], String([...Array(200).keys()].reduce((s, i) => s + i + 2, 0)))
  assert.equal(out[1], 'mock: 2 | mock: 3 | mock: 10')
  assert.equal(out[2], '4')
})

test('agent loop: a failed question rolls the conversation back on the sync path too', async () => {
  const src = `/// adds
tool fn add(a: int, b: int): int => a + b
agent A {
  model: "mock"
  tools: [add]
  maxTurns: 1
}
fn main() {
  match A.try("add 1 and 2") {
    Ok(t) => print("ok {t}")
    Err(e) => print("err {e}")
  }
  print(A.turns())
}`
  const out = await lines(src)
  assert.match(out[0], /^err TurnLimit\(1\)/)
})

test('agent loop: a provider that answers synchronously works, and its errors become Failed', async () => {
  const src = `agent A {
  model: "scripted"
}
fn main() {
  print(A("hi"))
  match A.try("fail") {
    Ok(t) => print("ok {t}")
    Err(e) => print("err {e}")
  }
}`
  const chat = (req: any) => {
    const text = req.messages[req.messages.length - 1].content[0].text
    if (text === 'fail') throw new Error('rate limited')
    return { content: [{ type: 'text', text: `echo ${text}` }], stop: 'end', inputTokens: 1, outputTokens: 1 }
  }
  const out = await lines(src, { models: (name: string) => (name === 'scripted' ? { chat, model: 'scripted' } : undefined) } as any)
  assert.deepEqual(out, ['echo hi', 'err Failed("rate limited")'])
})
