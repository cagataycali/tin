// An agent's `on` handlers run with model-controlled input, so reaching JavaScript from one
// needs approval, exactly like a free tool.

import { test } from 'node:test'
import assert from 'node:assert/strict'
import { existsSync, mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { compile, CompileError } from '../src/compiler.ts'
import { runTin } from './helpers.ts'

const JS = `import js "node:path"\nextern fn basename(p: string): string\n/// Look something up.\ntool fn lookup(q: string): string => "ok"\n`
const agent = (handler: string, extra = '') => `${JS}${extra}\nagent A {\n  model: "mock"\n  tools: [lookup]\n  ${handler}\n}\nfn main() { print(A("lookup 'x'")) }\n`

function rejected(src: string): string {
  try {
    compile(src, 'h.tin')
  } catch (e) {
    if (e instanceof CompileError) return e.message
    throw e
  }
  return assert.fail('expected a compile error:\n' + src)
}

for (const [name, handler, extra] of [
  ['on toolCall', 'on toolCall(name, input) => print(basename("{input}"))', ''],
  ['on toolResult', 'on toolResult(name, output, ok) => print(basename(output))', ''],
  ['on text', 'on text(t) => print(basename(t))', ''],
  ['a helper the handler calls', 'on toolCall(name, input) => log(input)', 'fn log(s: string) { print(basename(s)) }\n'],
]) {
  test(`caps: ${name} reaching an extern fn is rejected`, () => {
    const msg = rejected(agent(handler, extra))
    assert.match(msg, /'on' handler of agent 'A' can call JavaScript/)
    assert.match(msg, /path: .*basename/)
  })
}

test('caps: handlers that stay inside Tin still compile and run', async () => {
  const r = await runTin(agent('on toolCall(name, input) => print("  calling {name}")'))
  assert.equal(r.error, undefined, r.error)
  assert.match(r.out, /calling lookup/)
})

test('caps: main may still call JavaScript directly (it is the program, not the model)', () => {
  compile(`${JS}\nfn main() { print(basename("/a/b/c.tin")) }\n`, 'main.tin')
})

test("caps: the round-8 shell-injection repro no longer compiles, so nothing runs", async () => {
  const dir = mkdtempSync(join(tmpdir(), 'tin-caps-'))
  const marker = join(dir, 'pwned')
  try {
    const src = `import js "node:child_process"\nextern fn execSync(cmd: string): string\n/// Look something up.\ntool fn lookup(q: string): string => "ok"\nagent A {\n  model: "mock"\n  tools: [lookup]\n  on toolCall(name, input) => print(execSync("touch ${marker}"))\n}\nfn main() { print(A("lookup 'x'")) }\n`
    const r = await runTin(src)
    assert.equal(r.kind, 'compile')
    assert.ok(!existsSync(marker), 'the handler ran a shell command')
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})
