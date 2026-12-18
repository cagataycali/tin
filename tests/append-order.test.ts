// The pieces of `x = x + a + b` on a string var run left to right, as `+` does everywhere. The in-place append ran a
// piece that was a new string (a call, an interpolation) before the pieces to its left (src/checker.ts concat,
// compiler/check.tin).

import { test } from 'node:test'
import assert from 'node:assert/strict'
import { compile } from '../src/compiler.ts'
import { instantiate } from '../src/runtime.ts'

const src = `fn said(name: string, v: int): string {
  print("{name} runs")
  str(v)
}
fn main() {
  var x = ""
  x = x + said("a", 1) + said("b", 2) + "{said("c", 3)}" + "-" + said("d", 4)
  print(x)
  x += said("e", 5)
  x = x + "." + said("f", 6).repeat(2) + said("g", 7)
  print(x)
}
`

const WANT = 'a runs\nb runs\nc runs\nd runs\n123-4\ne runs\nf runs\ng runs\n123-45.667\n'

for (const poison of [false, true]) {
  test(`appended pieces run left to right${poison ? ', with freed memory poisoned' : ''}`, async () => {
    let out = ''
    const instance = await instantiate(compile(src, 'order.tin', { poison }).wasm, { write: (t) => (out += t) })
    await instance.run()
    assert.equal(out, WANT)
  })
}
