// `place op= value` finds its place once: a computed index (a call) on the way runs one time, and the same item is read
// and written. It ran twice for a string item, a field of an item and a Map entry (src/checker.ts computedIndex,
// compiler/check.tin).

import { test } from 'node:test'
import assert from 'node:assert/strict'
import { compile } from '../src/compiler.ts'
import { instantiate } from '../src/runtime.ts'

const src = `type S = { n: int, t: string, l: string[] }
type Count = { n: int }
fn Count.next(c: inout Count): int {
  print("next {c.n}")
  c.n += 1
  c.n - 1
}
fn main() {
  var ss = [S { n: 0, t: "a" + "", l: ["p" + ""] }, S { n: 10, t: "b" + "", l: ["q" + ""] }]
  var a = Count { n: 0 }
  ss[a.next()].n += 1
  var b = Count { n: 0 }
  ss[b.next()].t += "!"
  var c = Count { n: 0 }
  ss[c.next()].l[0] += "?"
  var words = ["u" + "", "v" + ""]
  var d = Count { n: 0 }
  words[d.next()] += "."
  var tally: Map<int, int> = newMap()
  tally[0] = 5
  tally[1] = 7
  var e = Count { n: 0 }
  tally[e.next()] += 1
  var nums = [10, 20]
  var f = Count { n: 0 }
  nums[f.next()] += 1
  var grid = [[1, 2], [3, 4]]
  var g = Count { n: 0 }
  grid[g.next()][g.next()] *= 100
  print("{ss} {words} {tally} {nums} {grid} {a.n}{b.n}{c.n}{d.n}{e.n}{f.n}{g.n}")
}
`

const WANT = 'next 0\n'.repeat(6) + 'next 0\nnext 1\n' + '[S { n: 1, t: "a!", l: ["p?"] }, S { n: 10, t: "b", l: ["q"] }] ["u.", "v"] {0: 6, 1: 7} [11, 20] [[1, 200], [3, 4]] 1111112\n'

for (const poison of [false, true]) {
  test(`a compound assignment runs a computed index once${poison ? ', with freed memory poisoned' : ''}`, async () => {
    let out = ''
    const instance = await instantiate(compile(src, 'compound.tin', { poison }).wasm, { write: (t) => (out += t) })
    await instance.run()
    assert.equal(out, WANT)
  })
}
