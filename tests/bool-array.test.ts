// A bool takes one byte in an array (4 in a field or variable): same behaviour everywhere.
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { lines } from './helpers.ts'

test('bool arrays: literals, push, pop, index, copy, compare, nested, print', async () => {
  const src = readFileSync(new URL('./poison/bool-arrays.tin', import.meta.url), 'utf8')
  assert.deepEqual(await lines(src), [
    '[true, true, true, true, false, false, true, false, false, true, false, false, true, false, false, true, false, false, true, false, false, true, false]',
    '[false, false, false, false, true, true, false, true, true, false, true, true, false, true, true, false, true, true, false, true, true, false, true]',
    '23 true false true false false 22',
    '[[true], [false, true, false]]',
    '1000003 333335',
  ])
})

test('bool arrays cross the tool boundary (JSON in and out)', async () => {
  const src = `/// negate every flag
tool fn negate(flags: bool[]): bool[] {
  var out: bool[] = []
  for f in flags { out.push(!f) }
  out
}
agent A {
  model: "mock"
  tools: [negate]
}
fn main() { print(A("negate: true")) }`
  assert.deepEqual(await lines(src), ['mock: [false]'])
})
