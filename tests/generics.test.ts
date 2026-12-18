// Monomorphisation limits: polymorphic recursion is a compile error, not an
// endless compile.

import { test } from 'node:test'
import assert from 'node:assert/strict'
import { lines, runTin } from './helpers.ts'

test('polymorphic recursion is a normal compile error', async () => {
  const r = await runTin(`type Box<T> = { v: T }
fn grow<T>(x: T, n: int): int => if n == 0 { 0 } else { grow(Box { v: x }, n - 1) }
fn main() { print(grow(1, 3)) }`)
  assert.equal(r.kind, 'compile')
  assert.match(r.error!, /'grow' calls itself with an ever-growing type/)
  assert.ok(r.error!.length < 2000, 'the message stays readable')
})

test('ordinary deep generic types still compile', async () => {
  const out = await lines(`type Box<T> = { v: T }
fn main() {
  let b = Box { v: Box { v: Box { v: Box { v: [[1, 2], [3]] } } } }
  print(b.v.v.v.v[0][1])
}`)
  assert.deepEqual(out, ['2'])
})
