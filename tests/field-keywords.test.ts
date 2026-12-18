// Language gaps the self-hosted compiler hit: keywords as field names,
// the error for an assigning match arm, and linkWasi refusing a module whose data overlaps the shim's.

import { test } from 'node:test'
import assert from 'node:assert/strict'
import { lines, runTin } from './helpers.ts'
import { compile } from '../src/compiler.ts'
import { linkWasi, shimDataEnd } from '../src/wasi.ts'

test('a field may be named with a keyword (`r.type`, `{ agent: 1 }`), but not used as a shorthand', async () => {
  assert.deepEqual(await lines(`
type Route = { type: string, agent: int, match: bool }
type E = | Hit { for: int, in: string } | Miss
fn main() {
  var r = Route { type: "get", agent: 2, match: true }
  r.type = "post"
  print("{r.type} {r.agent} {r.match}")
  match (Hit { for: 3, in: "x" }) {
    Hit { for: n, in: s } => print("{n} {s}")
    Miss => print("miss")
  }
}`), ['post 2 true', '3 x'])
  const r = await runTin('type R = { type: int }\nfn main() { let r = R { type }\n print(r.type) }')
  assert.match(r.error!, /'type' is a keyword, so it can't also be a variable here: write `type: value`/)
})

// (G7 first made this an error with a fix; 0cd709b, TINPROV, then made an assigning arm legal: it is wrapped in a block)
test('an assignment as a match arm runs as if it were in a block', async () => {
  assert.deepEqual(await lines('fn main() {\n  var x = 0\n  match Some(1) {\n    Some(v) => x += v\n    None => {}\n  }\n  print(x)\n}'), ['1'])
})

test('linkWasi refuses a module compiled without the shim data offset', () => {
  assert.throws(() => linkWasi(compile('fn main() { print("hi") }').wasm), /inside the WASI shim's .*dataStart: shimDataEnd/)
  assert.ok(linkWasi(compile('fn main() { print("hi") }', 'm.tin', { dataStart: shimDataEnd() }).wasm).length > 0)
})
