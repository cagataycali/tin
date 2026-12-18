// filled(n, value): a new array of n copies of value.
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { lines, runTin } from './helpers.ts'

test('filled: flat and owned items, zero and non-zero values, copies are independent', async () => {
  assert.deepEqual(await lines(readFileSync(new URL('./poison/filled.tin', import.meta.url), 'utf8')), [
    '[false, false, false, false, false] [7, 7, 7] [1.5, 1.5] ["x", "x", "x"] [[1, 2, 3], [1, 2]] [] [true, true, false] [0.0, 0.0, 0.0, 0.0]',
  ])
})

test('filled: a negative length panics, a huge one is out of memory', async () => {
  const neg = await runTin('fn main() {\n  let x = filled(0 - 1, 1)\n  print(x)\n}')
  assert.equal(neg.kind, 'panic')
  assert.match(neg.error!, /must not be negative/)
  const big = await runTin('fn main() {\n  let x = filled(2000000000, 1.0)\n  print(x.len)\n}')
  assert.equal(big.kind, 'panic')
  assert.match(big.error!, /out of memory/)
})
