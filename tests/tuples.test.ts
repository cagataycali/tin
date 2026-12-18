// Tuples: (a, b) values, (int, string) types, t.0 fields and let (a, b) = ... destructuring.

import { test } from 'node:test'
import assert from 'node:assert/strict'
import { lines, main, runTin } from './helpers.ts'

const MINMAX = 'fn minMax(xs: int[]): (int, int) {\n  var lo = xs[0]\n  var hi = xs[0]\n  for x in xs {\n    if x < lo { lo = x }\n    if x > hi { hi = x }\n  }\n  (lo, hi)\n}'

test('a function returns two values', async () => {
  assert.deepEqual(await lines(main('let r = minMax([3, 9, 1, 5])\nprint(r)\nprint(r.0 + r.1)\nlet (lo, hi) = minMax([4, 2])\nprint("{lo}..{hi}")', MINMAX)), ['(1, 9)', '10', '2..4'])
})

test('tuples in arrays, equality, nesting, and var destructuring', async () => {
  const out = await lines(main(`let pairs: (string, int)[] = [("a", 1), ("b", 2)]
for p in pairs { print("{p.0}={p.1}") }
print(("x", [1, 2]) == ("x", [1, 2]))
let nested = ((1, 2), "z")
print((nested.0).1)
var (a, b) = (1, [2])
b.push(3)
print("{a} {b}")`))
  assert.deepEqual(out, ['a=1', 'b=2', 'true', '2', '1 [2, 3]'])
})

test('tuples are values: a copy does not change with the original', async () => {
  assert.deepEqual(await lines(main('var t = (1, [1])\nlet u = t\nt.1.push(2)\nprint("{u.1.len} {t.1.len}")')), ['1 2'])
})

test('mistakes are clear', async () => {
  for (const [body, want] of [
    ['let t = (1, 2)\nprint(t.2)', /has no field '2'/],
    ['let (a, b) = 5', /only a tuple can be destructured/],
    ['let (a, b) = (1, 2, 3)', /has 3 items, but 2 names/],
    ['print(((1, 2), 3).0.1)', /write \(t\.0\)\.1/],
  ] as [string, RegExp][]) {
    const r = await runTin(main(body))
    assert.equal(r.kind, 'compile', body)
    assert.match(r.error!, want)
  }
})
