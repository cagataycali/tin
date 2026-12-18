// Small language fixes, each with what it promises.

import { test } from 'node:test'
import assert from 'node:assert/strict'
import { compile, CompileError } from '../src/compiler.ts'
import { lines, runTin } from './helpers.ts'

const diag = (src: string) => {
  try {
    compile(src, 't.tin')
  } catch (e) {
    if (e instanceof CompileError) return e
  }
  throw new Error('expected a compile error')
}
const applyFix = (src: string, e: CompileError) => {
  const f = e.diagnostic.fix!
  return src.slice(0, f.start) + f.text + src.slice(f.end)
}

test('#12 \\u{hex} escapes; a bad escape lists the valid ones', async () => {
  assert.deepEqual(await lines('fn main() {\n  print("h\\u{e9}llo \\u{1F600}")\n  print("\\u{41}".len)\n}'), ['héllo 😀', '1'])
  assert.match(diag('fn main() { print("\\u{zz}") }').message, /a \\u escape is \\u\{hex\}/)
  assert.match(diag('fn main() { print("\\u{d800}") }').message, /a \\u escape is \\u\{hex\}/)
  assert.match(diag('fn main() { print("\\q") }').message, /the escapes are .*\\u\{hex\}/)
})

test('#8 charAt returns the whole character at a byte position, and refuses the middle of one', async () => {
  assert.deepEqual(await lines('fn main() {\n  let s = "h\\u{e9}llo"\n  print(s.charAt(0) + s.charAt(1) + s.charAt(3) + "[" + s.charAt(99) + "]")\n}'), ['hél[]'])
  const r = await runTin('fn main() {\n  let s = "héllo"\n  print(s.charAt(2))\n}')
  assert.equal(r.kind, 'panic')
  assert.match(r.error!, /byte 2 is inside a character; positions count bytes, use s.chars\(\)/)
})

test('#10 `->` before a return type says Tin uses `:` and fixes it', () => {
  const src = 'fn fib(n: int) -> int { n }\nfn main() {}'
  const e = diag(src)
  assert.match(e.message, /Tin writes the return type after a colon/)
  const fixed = applyFix(src, e)
  assert.equal(fixed.split('\n')[0], 'fn fib(n: int): int { n }')
  compile(fixed, 't.tin')
})

test('#13 agent fields on one line without a comma: the fix adds it', () => {
  const src = '/// a\ntool fn add(a: int, b: int): int => a + b\nagent C { model: "mock" tools: [add] }\nfn main() {}'
  const e = diag(src)
  assert.match(e.message, /expected ',' or a new line between agent fields/)
  assert.match(applyFix(src, e), /model: "mock", tools: \[add\]/)
})
