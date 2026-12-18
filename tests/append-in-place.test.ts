// `x = x + a`, `s.f = s.f + a` and `xs[i] += a` append to the string in place (src/checker.ts appendStart,
// compiler/check.tin). Only a string nothing else holds may be written, a statement that is left half way must leave its
// target as it was, and the pieces run left to right. tests/poison.test.ts runs the same two programs with freed memory
// poisoned; here their output is pinned, and appending is timed (tests/linear.ts).

import { test } from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { check, compile } from '../src/compiler.ts'
import { instantiate } from '../src/runtime.ts'
import { lines } from './helpers.ts'
import { growsLinearly } from './linear.ts'

const program = (name: string) => readFileSync(new URL(`poison/${name}.tin`, import.meta.url), 'utf8')

test('every other holder of an appended string keeps what it had', async () => {
  assert.deepEqual(await lines(program('string-append-places')), [
    'abc abcdefghi',
    'abcdefghi-s abcdefghi-t abc',
    '["x1-more-again!", "y"] ["x1-ys", "y"] x1',
    '{"a": "x1-more-again!"} x1-more-again!-after-map x1-more-again!|z',
    'pq pqrrrrrrrrrrrrrrrrrrrrrrrrrrrrrrrrrrrrrrrrrr',
    'x1-more-again!|z?',
    'spawn spawn-changed-0123456789012345678901234567890123456789',
    'inout-1inout-1',
    'inout-1inout-1-grown-past-the-block-size-0123456789012345678901234567890123456789',
    'aa',
    'bb',
    '118',
    '163',
    'hh',
    'ee|ee-x0123456789012345678901234567890123456789',
    '["dup-0", "dup-1"] dup',
    'lit!0 lit ["lit?0"]',
    'lit!1 lit ["lit?1"]',
    'lit!2 lit ["lit?2"]',
    'w0-a ["i0-b-c1"]',
    'rr;rr;rr;rr;',
  ])
})

test('a chain left by ?, return, break or continue leaves its target as it was; pieces and indexes run once, in order', async () => {
  assert.deepEqual(await lines(program('string-append-leaves')), [
    'None',
    'Some("T:0123456789012345678901234567890123456789012345678901234567890123456789!")',
    'None',
    'Some("F:0123456789012345678901234567890123456789012345678901234567890123456789!I:0123456789012345678901234567890123456789012345678901234567890123456789!")',
    'left',
    'head:0123456789012345678901234567890123456789012345678901234567890123456789!kept:0123456789012345678901234567890123456789012345678901234567890123456789!',
    'L:0123456789012345678901234567890123456789012345678901234567890123456789end',
    'Some("a!?,b 1")',
    'None',
    'B:0123456789012345678901234567890123456789012345678901234567890123456789001234567890123456789012345678901234567890123456789012345678901234567891',
    'None',
    'kept',
    'Some(75)',
    '[8, 24, 40, 56, 72, 88, 104, 120]',
    'f runs',
    'g runs',
    'h runs',
    'i runs',
    'j runs',
    '123 77',
    'a!b ["p?"]["q"] ["u.", "v"] {0: 6, 1: 7} [11, 20] 11111',
  ])
})

/** The names of the functions each of the program's own functions calls. */
function calls(src: string, extraSource?: string): Map<string, string[]> {
  const out = new Map<string, string[]>()
  for (const fn of check(src, 'append.tin', extraSource === undefined ? {} : { extraSource, extraExports: ['__tin_test_append'] }).funcs) {
    const found: string[] = []
    const seen = new Set<unknown>()
    const walk = (n: any) => {
      if (!n || typeof n !== 'object' || seen.has(n)) return
      seen.add(n)
      if (n.k === 'call') found.push(n.fn.name)
      for (const [key, v] of Object.entries(n)) if (key !== 't' && key !== 'fn') walk(v)
    }
    walk(fn.body)
    out.set(fn.name, found)
  }
  return out
}

test('which assignments append in place', () => {
  const places = ['x = x + a', 'x += a', 's.f = s.f + a', 's.f += a + a', 'xs[0] += a', 'xs[i] = xs[i] + a', 'ss[i].f += a', 'ss[ss.len - 1].f = ss[ss.len - 1].f + a', 'x = x + a + p.or(a)', 'x = x + p?',
    // a later piece that may leave the statement: the pieces run first, then the appends
    'x = x + a + p?', 's.f = s.f + a + (match p { Some(v) => v, None => return None })', 'xs[i] += a + p?']
  const copies = [
    'x = a + x', 'x = x + a + x', 's.f = s.g + a', 's.f = s.f + s.g', 'xs[i] = xs[0] + a', 'xs[i] = xs[i] + xs[0]', 'ss[next(i)].f = ss[next(i)].f + a',
    // an item is found before the pieces run: one that may leave after the first piece builds a new string
    'xs[i] = xs[i] + a + p?', 'ss[i].f = ss[i].f + a + p?',
  ]
  const src = (statement: string) => `type S = { f: string, g: string }
fn next(i: int): int => i
fn change(p: Option<string>, a: string): Option<int> {
  var x = "x"
  var s = S { f: "f", g: "g" }
  var xs = ["i"]
  var ss = [S { f: "f", g: "g" }]
  let i = 0
  ${statement}
  Some(x.len + s.f.len + xs.len + ss.len + i + a.len + p.or("").len)
}
fn main() { print(change(None, "a")) }`
  for (const statement of places) assert.ok(calls(src(statement)).get('change')!.includes('__raw_str_append'), `${statement}: appends in place`)
  for (const statement of copies) assert.ok(!calls(src(statement)).get('change')!.includes('__raw_str_append'), `${statement}: builds a new string`)
})

test('the standard library and the runtime compiled into native and WASI builds append in place too', () => {
  const found = calls('fn main() {}', 'fn __tin_test_append(a: string): string {\n  var t = ""\n  t += a\n  var xs = [""]\n  xs[0] += a\n  t + xs[0]\n}\n')
  assert.equal(found.get('__tin_test_append')!.filter((n) => n === '__raw_str_append').length, 2)
})

// ── the speed ────────────────────────────────────────────────────────────

// 400 bytes a piece
const PIECE = 'let piece = "0123456789".repeat(40)'
const PLACES: [string, string][] = [
  ['a local', `var text = ""\n  for i in 0..n { text = text + piece }\n  text.len`],
  ['a local, +=', `var text = ""\n  for i in 0..n { text += piece }\n  text.len`],
  ['a struct field', `var s = S { text: "" }\n  for i in 0..n { s.text = s.text + piece }\n  s.text.len`],
  ['an array item', `var xs = [""]\n  for i in 0..n { xs[0] += piece }\n  xs[0].len`],
  ['a field of an item', `var ss = [S { text: "" }]\n  let at = 0\n  for i in 0..n { ss[at].text += piece }\n  ss[0].text.len`],
  ['an item of a field of an inout struct', `var h = H { all: [S { text: "" }] }\n  for i in 0..n { add(&h, piece) }\n  h.all[0].text.len`],
  ['a chain of pieces', `var s = S { text: "" }\n  for i in 0..n { s.text = s.text + piece.slice(0, 200) + piece.slice(200, 400) }\n  s.text.len`],
  ['a chain with a piece that may leave', `var s = S { text: "" }\n  for i in 0..n { s.text = s.text + piece + (if i < 0 { continue } else { "" }) }\n  s.text.len`],
]

for (const [place, body] of PLACES) {
  test(`appending to ${place} is linear`, async () => {
    const wasm = compile(`type S = { text: string }
type H = { all: S[] }
fn add(h: inout H, piece: string) { h.all[0].text += piece }
fn grow(n: int): int {
  ${PIECE}
  ${body}
}
fn main() {
  print(grow(parseInt(args()[0]).unwrap()))
}`, 'append.tin').wasm
    await growsLinearly(async (n) => {
      let out = ''
      const instance = await instantiate(wasm, { write: (t) => (out += t), args: [String(n)] })
      await instance.run()
      assert.equal(out, `${n * 400}\n`)
    }, place)
  })
}
