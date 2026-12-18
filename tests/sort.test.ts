// `sort` and `sortBy` are stable merge sorts, O(n log n) on every input.

import { test } from 'node:test'
import assert from 'node:assert/strict'
import { lines } from './helpers.ts'

test('sortBy is stable: equal keys keep their order (structs with strings, so items own memory)', async () => {
  const out = await lines(`type P = { k: int, i: int, s: string }
fn main() {
  var xs: P[] = []
  for i in 0..500 { xs.push(P { k: (i * 7) % 5, i: i, s: "s{i}" }) }
  let s = sortBy(xs, (a, b) => a.k < b.k)
  var ok = s.len == 500
  for i in 1..s.len {
    if s[i - 1].k > s[i].k { ok = false }
    if s[i - 1].k == s[i].k && s[i - 1].i > s[i].i { ok = false }
  }
  print(ok)
  print(xs[3].s)
  print(s[0].s)
}`)
  assert.deepEqual(out, ['true', 's3', 's0'])
})

test('sort is stable for a type ordered by compare', async () => {
  const out = await lines(`type V = { major: int, tag: string }
fn V.compare(a: V, b: V): int => a.major - b.major
fn main() {
  let s = sort([V { major: 2, tag: "a" }, V { major: 1, tag: "b" }, V { major: 2, tag: "c" }, V { major: 1, tag: "d" }])
  print(s.map((v) => v.tag))
}`)
  assert.deepEqual(out, ['["b", "d", "a", "c"]'])
})

test('sort handles the inputs that break a middle-pivot quicksort, and checks every result', async () => {
  const out = await lines(`fn check(name: string, xs: int[]) {
  let s = sort(xs)
  var ok = s.len == xs.len
  for i in 1..s.len { if s[i - 1] > s[i] { ok = false } }
  var sum = 0
  var sumS = 0
  for x in xs { sum = (sum + x) % 1000003 }
  for x in s { sumS = (sumS + x) % 1000003 }
  print("{name} {ok && sum == sumS}")
}
fn main() {
  let n = 20000
  var up: int[] = []
  var down: int[] = []
  var same: int[] = []
  var organ: int[] = []
  var saw: int[] = []
  for i in 0..n {
    up.push(i)
    down.push(n - i)
    same.push(7)
    organ.push(if i < n / 2 { i } else { n - i })
    saw.push(i % 17)
  }
  check("ascending", up)
  check("descending", down)
  check("all equal", same)
  check("organ pipe", organ)
  check("sawtooth", saw)
  check("empty", [])
  check("one", [1])
}`)
  assert.deepEqual(out, ['ascending true', 'descending true', 'all equal true', 'organ pipe true', 'sawtooth true', 'empty true', 'one true'])
})

test('sort leaves its input alone and sorts strings and floats (NaN last)', async () => {
  const out = await lines(`fn main() {
  let words = ["pear", "fig", "apple", "fig"]
  print(sort(words))
  print(words)
  print(sort([2.5, 0.0 / 0.0, -1.0, 2.5]))
}`)
  assert.deepEqual(out, ['["apple", "fig", "fig", "pear"]', '["pear", "fig", "apple", "fig"]', '[-1.0, 2.5, 2.5, NaN]'])
})
