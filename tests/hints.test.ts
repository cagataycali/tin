// Errors for the mistakes people (and models) coming from other languages make first.

import { test } from 'node:test'
import assert from 'node:assert/strict'
import { main, runTin } from './helpers.ts'

const cases: [string, RegExp][] = [
  ['var m = newMap()', /write the type where the result goes: `var m: Map<string, int> = newMap\(\)`/],
  ['print(1 +)', /expected a value here, found '\)'/],
  ['print(len([1]))', /the length is a field: `xs\.len`/],
  ['print(toString(1))', /convert with `str\(x\)`/],
  ['print(console)', /use print/],
  ['print("a" * 2)', /repeat a string with `s\.repeat\(n\)`/],
  ['var xs = [1]\nxs.append(2)', /in Tin it is push/],
  ['print("ab".toUpperCase())', /in Tin it is upper/],
]

for (const [body, want] of cases) {
  test(`hint: ${body.split('\n').pop()}`, async () => {
    const r = await runTin(main(body))
    assert.equal(r.kind, 'compile')
    assert.match(r.error!, want)
  })
}
