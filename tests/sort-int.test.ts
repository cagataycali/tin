// sort() on int[] runs the prelude's radix sort; it must give exactly what the generic sort gives.
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { lines } from './helpers.ts'

test('sort on int[]: same as a comparison sort, for small and large arrays with negatives', async () => {
  const src = `fn main() {
  var s = 99
  for n in [0, 1, 2, 255, 256, 257, 3000] {
    var xs: int[] = []
    for i in 0..n {
      s = (s * 7621 + 1) % 32768
      xs.push((s - 16384) * 65537)
    }
    let a = sort(xs)
    let b = sortBy(xs, (x, y) => x < y)
    var ok = a == b && a.len == n
    for i in 1..a.len { if a[i - 1] > a[i] { ok = false } }
    print("{n} {ok}")
  }
}`
  assert.deepEqual(await lines(src), ['0 true', '1 true', '2 true', '255 true', '256 true', '257 true', '3000 true'])
})
