// xs[i] op= v indexes once: the index is evaluated once and the element read and written in place.
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { lines, runTin } from './helpers.ts'

test('compound assignment on an element evaluates its index once', async () => {
  const src = `fn idx(i: int): int {
  print("idx {i}")
  i
}
fn main() {
  var xs = [1, 2, 3]
  xs[idx(1)] += 10
  var g = [[1.5], [2.5, 3.5]]
  g[1][idx(0)] *= 2.0
  xs[0] -= 1
  xs[2] /= 2
  print("{xs} {g}")
}`
  assert.deepEqual(await lines(src), ['idx 1', 'idx 0', '[0, 12, 1] [[1.5], [5.0, 3.5]]'])
})

test('compound assignment on an element keeps overflow and bounds checks', async () => {
  const over = await runTin('fn main() {\n  var xs = [2147483000]\n  xs[0] += 1000\n}')
  assert.equal(over.kind, 'panic')
  assert.match(over.error!, /integer overflow/)
  const oob = await runTin('fn main() {\n  var xs = [1]\n  xs[3] += 1\n}')
  assert.equal(oob.kind, 'panic')
  assert.match(oob.error!, /out of bounds/)
})
