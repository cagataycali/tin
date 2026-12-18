// Integer overflow checks after the BENCH lane's fast paths (checker arith): a constant operand
// is checked with one or two compares against a precomputed bound, and a general int multiply
// uses an i64 product. Both must panic exactly when the true result leaves the 32-bit range,
// and give the same value otherwise. The reference here is BigInt arithmetic.

import { test } from 'node:test'
import assert from 'node:assert/strict'
import { lines, runTin } from './helpers.ts'

const MIN = -2147483648
const MAX = 2147483647
const EDGES = [MIN, MIN + 1, -65536, -46341, -46340, -7, -2, -1, 0, 1, 2, 3, 7, 46340, 46341, 65535, 65536, 306783378, 306783379, 715827882, 715827883, MAX - 1, MAX]
const OPS = ['+', '-', '*'] as const

const lit = (v: number) => (v < 0 ? `(0 - ${-v})`.replace('(0 - 2147483648)', '(0 - 2147483647 - 1)') : String(v))
const exact = (a: number, op: string, b: number) => {
  const r = op === '+' ? BigInt(a) + BigInt(b) : op === '-' ? BigInt(a) - BigInt(b) : BigInt(a) * BigInt(b)
  return r >= BigInt(MIN) && r <= BigInt(MAX) ? String(r) : null
}
// three shapes: constant on the right, constant on the left, no constant
const shapes = (a: number, op: string, b: number) => [`id(${lit(a)}) ${op} ${lit(b)}`, `${lit(a)} ${op} id(${lit(b)})`, `id(${lit(a)}) ${op} id(${lit(b)})`]

test('int + - * give the exact result whenever it fits, with a constant on either side or none', async () => {
  const exprs: string[] = []
  const want: string[] = []
  for (const a of EDGES) for (const b of EDGES) for (const op of OPS) {
    const r = exact(a, op, b)
    if (r === null) continue
    for (const e of shapes(a, op, b)) {
      exprs.push(`print(${e})`)
      want.push(r)
    }
  }
  const src = `fn id(x: int): int => x\nfn main() {\n${exprs.join('\n')}\n}\n`
  assert.deepEqual(await lines(src), want)
})

test('int + - * panic with integer overflow exactly when the result does not fit', async () => {
  let checked = 0
  for (const a of EDGES) for (const b of EDGES) for (const op of OPS) {
    if (exact(a, op, b) !== null) continue
    // a sample of the overflowing pairs keeps the test fast; the edges cover every bound
    if ((a * 31 + b * 17 + op.charCodeAt(0)) % 5 !== 0) continue
    for (const e of shapes(a, op, b)) {
      const r = await runTin(`fn id(x: int): int => x\nfn main() { print(${e}) }\n`)
      if (r.kind === 'compile') continue // both constants folded: the compile-time check owns it
      assert.equal(r.kind, 'panic', `${e} → ${r.out}`)
      assert.match(r.error!, /integer overflow/)
      checked++
    }
  }
  assert.ok(checked > 50, `only ${checked} overflow cases checked`)
})
