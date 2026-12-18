// `A | B => ...` in a match: one arm per alternative, sharing the guard and the body.

import { test } from 'node:test'
import assert from 'node:assert/strict'
import { lines, runTin } from './helpers.ts'

test('or-patterns: alternatives share one body, count for exhaustiveness, and bind the same names', async () => {
  assert.deepEqual(await lines(`
type Light = | Red | Amber | Green
type Shape = | Circle { r: float } | Square { r: float } | Dot
fn act(l: Light): string => match l {
  Red | Amber => "stop"
  Green => "go"
}
fn size(s: Shape): float => match s {
  Circle { r } | Square { r } => r
  Dot => 0.0
}
fn main() {
  for l in [Red, Amber, Green] { print(act(l)) }
  print(size(Square { r: 2.5 }))
  print(match 3 { 1 | 2 => "small", 3 | 4 if true => "mid", _ => "big" })
  print(match "b" { "a" | "b" => 1, _ => 0 })
  print(match (1, true) { (1, true) | (2, false) => "yes", _ => "no" })
}`), ['stop', 'stop', 'go', '2.5', 'mid', '1', 'yes'])
})

test('or-patterns: a missing case, a repeated alternative and different bindings are errors', async () => {
  let r = await runTin('type L = | A | B | C\nfn main() { print(match A { A | B => 1 }) }')
  assert.match(r.error!, /match is not exhaustive: missing C/)
  r = await runTin('type L = | A | B\nfn main() { print(match A { A | A => 1, B => 2 }) }')
  assert.match(r.error!, /A is already handled by an earlier arm/)
  r = await runTin('type L = | A(int) | B(int)\nfn main() { print(match A(1) { A(x) | B(y) => 1 }) }')
  assert.match(r.error!, /each side of a \| pattern must bind the same names: the first binds x, this one y/)
  r = await runTin('type L = | A(int) | B\nfn main() { print(match A(1) { A(x) | B => 1 }) }')
  assert.match(r.error!, /the first binds x, this one none/)
})

test('or-patterns: rename and references see one name across the sides', async () => {
  const { analyze, rename, references } = await import('../src/analysis.ts')
  const src = 'type S = | C { r: float } | Q { r: float } | D\nfn f(s: S): float => match s {\n  C { r } | Q(r) => r * 2.0\n  D => 0.0\n}\n'
  const a = analyze(src.replace('Q(r)', 'Q { r }'))
  const text = src.replace('Q(r)', 'Q { r }')
  const want = [text.indexOf('C { r }') + 4, text.indexOf('Q { r }') + 4, text.indexOf('r * 2')]
  for (const at of want) {
    assert.deepEqual(rename(a, at, 'rad').edits?.map((s) => s.s), want, `rename from ${at}`)
    assert.deepEqual(references(a, at).map((s) => s.s), want)
  }
})
