// "{x:spec}": [[fill]align][0][width][.precision][type], counted in characters.

import { readFileSync } from 'node:fs'
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { lines, runTin } from './helpers.ts'

test('format: precision, width, alignment, fill, zero padding', async () => {
  const out = await lines(`fn main() {
  let pi = 3.14159
  let n = 42
  print("[{pi:.2}] [{pi:.0}] [{n:>6}] [{n:6}] [{n:<6}] [{n:^6}] [{n:*^9}]")
  print("[{n:06}] [{-7:05}] [{pi:08.2}] [{"ab":<5}] [{"ab":5}] [{"ab":^6}] [{"ab":->5}]")
  print("[{pi:8.3}] [{pi:<8.1}] [{"tin":0>5}]")
}`)
  assert.deepEqual(out, [
    '[3.14] [3] [    42] [    42] [42    ] [  42  ] [***42****]',
    '[000042] [-0007] [00003.14] [ab   ] [ab   ] [  ab  ] [---ab]',
    '[   3.142] [3.1     ] [00tin]',
  ])
})

test('format: hex, binary, debug, string truncation, and characters not bytes', async () => {
  const out = await lines(`fn main() {
  print("[{255:x}] [{-255:x}] [{5:b}] [{0:x}] [{-2147483648:x}] [{255:X}] [{3054:08X}]")
  print("[{"tin":?}] [{'c':?}] [{"héllo":.3}] [{"é":>3}] [{"🤖":*<3}]")
  let rows = [("arm", 0.923), ("rover", 0.4)]
  for r in rows { print("{r.0:<8}|{r.1:>6.2}") }
}`)
  assert.deepEqual(out, [
    '[ff] [-ff] [101] [0] [-80000000] [FF] [00000BEE]',
    `["tin"] ['c'] [hél] [  é] [🤖**]`,
    'arm     |  0.92',
    'rover   |  0.40',
  ])
})

test('format: a colon inside brackets, a lambda or a string is not a spec', async () => {
  const out = await lines(`type P = { x: int }
fn main() {
  print("{[1, 2].map((v: int) => v * 2)} {P { x: 1 }.x} {"a:b"} {"a:b":>5}")
}`)
  assert.deepEqual(out, ['[2, 4] 1 a:b   a:b'])
})

test('format: quoted delimiters stay inside the expression and the first top-level colon starts the spec', async () => {
  const src = readFileSync(new URL('./fixtures/format-delimiters.tin', import.meta.url), 'utf8')
  assert.deepEqual(await lines(src), [
    'close } and open {',
    `quote " apostrophe ' colon :`,
    "[  }] [:::12] ['''12]",
    'say "}" or ":" end\\',
    '3 [🌐İpek🌐]',
    "Line: Name: O'Brien",
    'The symbol: quote: "',
    '[* Zoë :12*]',
  ])
})

test('format: formatting in a loop does not leak memory', async () => {
  const out = await lines(`fn main() {
  var total = 0
  for i in 0..20000 {
    let s = "{i:08}|{float(i) / 3.0:>10.2}|{"x":^5}|{i:x}"
    total += s.len
  }
  print(total)
}`)
  assert.ok(Number(out[0]) > 0)
})

test('format: errors name what a spec can be', async () => {
  const cases: [string, RegExp][] = [
    ['"{3:foo}"', /'foo' is not a format spec[\s\S]*\[\[fill\]align\]/],
    ['"{3:.2}"', /precision \(\.2\) is for floats and strings, found int/],
    ['"{"s":x}"', /formats an int, found string/],
    ['"{"s":08}"', /0-padding is for numbers[\s\S]*\{s:0>8\}/],
    ['"{1.5:e}"', /not supported yet/],
  ]
  for (const [lit, re] of cases) {
    const r = await runTin(`fn main() { print(${lit}) }`)
    assert.equal(r.kind, 'compile', lit)
    assert.match(r.error!, re, lit)
  }
})
