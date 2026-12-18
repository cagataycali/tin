// `approve tool(args)`: plain code can call a guarded tool too, but only after a person
// approves that exact call. Without an approver the answer is no.

import { test } from 'node:test'
import assert from 'node:assert/strict'
import { lines, runTin } from './helpers.ts'

const TOOLS = '/// Permanently delete a file.\nguarded tool fn deleteFile(path: string): string => "deleted {path}"\n/// Power off.\nguarded tool fn halt() { print("halting") }\n'
const MAIN = `${TOOLS}fn main() {
  match approve deleteFile("old.zip") {
    Ok(msg) => print(msg)
    Err(why) => print("not done: {why}")
  }
  print(approve halt())
}`

test('approved, the call runs and its result comes back in Ok', async () => {
  const asked: unknown[] = []
  const out = await lines(MAIN, { approve: async (tool, input) => (asked.push([tool, input]), true) })
  assert.deepEqual(out, ['deleted old.zip', 'halting', 'true'])
  assert.deepEqual(asked, [['deleteFile', { call: 'deleteFile("old.zip")' }], ['halt', { call: 'halt()' }]])
})

test('denied (or no one to ask), the tool never runs', async () => {
  assert.deepEqual(await lines(MAIN, { approve: async () => false }), ['not done: denied: deleteFile', 'false'])
  assert.deepEqual(await lines(MAIN), ['not done: denied: deleteFile', 'false'])
})

test('approve is only for guarded tools, and the plain call is still rejected', async () => {
  const r1 = await runTin('fn f(): int => 1\nfn main() { print(approve f()) }')
  assert.match(r1.error!, /`approve` is for calling a `guarded tool fn` directly/)
  const r2 = await runTin(`${TOOLS}fn main() { print(deleteFile("x")) }`)
  assert.match(r2.error!, /'deleteFile' is a guarded tool, and this call skips approval/)
})

test('an unguarded tool may use approve: the person is asked before the guarded part runs', async () => {
  const src = `${TOOLS}/// Tidy up.\ntool fn tidy(): string => match approve deleteFile("tmp") { Ok(m) => m, Err(e) => e }\nagent A { model: "mock"\n tools: [tidy] }\nfn main() { print(A("tidy")) }`
  assert.deepEqual(await lines(src, { approve: async () => true }), ['mock: deleted tmp'])
})

test('approve: arguments run first; a non-call gets one clear message; approve(x) is still a normal call', async () => {
  const seen: string[] = []
  const out = await lines(`${TOOLS}fn pick(): string {\n  print("picking")\n  "a.txt"\n}\nfn main() {\n  print(approve deleteFile(pick()))\n}`, { approve: async (_t, input: any) => (seen.push(input.call), false) })
  assert.deepEqual(out, ['picking', 'Err("denied: deleteFile")'])
  assert.deepEqual(seen, ['deleteFile("a.txt")'])
  const r = await runTin(`${TOOLS}fn main() { print(approve deleteFile) }`)
  assert.match(r.error!, /`approve` takes a call to a guarded tool by name/)
  assert.deepEqual(await lines('fn approve(x: int): int => x + 1\nfn main() { print(approve(3)) }'), ['4'])
})
