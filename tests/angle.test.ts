// Angle: a unit type like Duration and Frequency (0.5rad, 30deg), held as f64 radians.
// The rules: same-unit + - and compares, unit * n, unit / n, unit / unit is a float; nothing
// mixes Angle with another unit, and a bare number is not an Angle (with a one-edit fix).
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { lines } from './helpers.ts'
import { compile, CompileError } from '../src/compiler.ts'

function compileErr(src: string) {
  try {
    compile(src)
  } catch (e) {
    if (!(e instanceof CompileError)) throw e
    const d = e.diagnostic
    return { message: String(d.message), notes: (d.notes ?? []) as string[], fix: d.fix as { text: string } | undefined }
  }
  throw new Error('expected a compile error')
}

test('angle literals are radians; deg converts on the way in', async () => {
  assert.deepEqual(await lines(`fn main() {
  print(0.5rad)
  print(180deg == 3.141592653589793rad)
  print(30deg + 0.5rad > 1rad)
  print((90deg).rad())
  print(-1rad)
  print(2 * 1rad / 4)
  print(1rad / 0.5rad)
}`), ['0.5rad', 'true', 'true', '1.5707963267948966', '-1rad', '0.5rad', '2.0'])
})

test('angle methods: deg, sin, cos, wrap, clamp, sort', async () => {
  assert.deepEqual(await lines(`fn main() {
  print((1rad).deg())
  print("{(0rad).cos()} {(0rad).sin()}")
  print((3.5rad).wrap())
  print((540deg).wrap() == 180deg)
  print((2rad).clamp(-1rad, 1rad))
  let xs: Angle[] = [1rad, -1rad, 0rad]
  print(xs.sort())
}`), ['57.29577951308232', '1.0 0.0', '-2.7831853071795862rad', 'true', '1rad', '[-1rad, 0rad, 1rad]'])
})

test('angles are values: in records, maps and equality', async () => {
  assert.deepEqual(await lines(`type J = { name: string, q: Angle }
fn main() {
  var m: Map<string, Angle> = newMap()
  m["pan"] = 10deg
  let j = J { name: "pan", q: m["pan"] }
  print(j == J { name: "pan", q: 10deg })
  print(j)
}`), ['true', 'J { name: "pan", q: 0.17453292519943295rad }'])
})

test('a bare number is not an Angle: the note says the units, and only zero gets one by a fix', async () => {
  const e = compileErr('fn main() { let a: Angle = 3\n print(a) }')
  assert.match(e.message, /expected Angle, found int/)
  assert.ok(e.notes.some((n: string) => n.includes('an Angle needs a unit')))
  // 3 could be meant in radians or degrees: no guess (newcomer report 2026-11-28)
  assert.equal(e.fix, undefined)
  assert.equal(compileErr('fn main() { let a: Angle = 0\n print(a) }').fix?.text, '0rad')
})

test('Angle never mixes with other units', async () => {
  for (const [src, note] of [
    ['1rad + 2s', 'only adds to'],
    ['1rad * 2Hz', 'no angular-velocity unit'],
    ['2 / 1rad', 'divide by `1rad`'],
    ['1rad + 3', 'write 3rad or 3deg'],
  ]) {
    const e = compileErr(`fn main() { print(${src}) }`)
    assert.match(e.message, /cannot combine/, src)
    assert.ok(e.notes.some((n: string) => n.includes(note)), `${src}: ${e.notes}`)
  }
})

test('unknown suffixes still name every unit', async () => {
  const e = compileErr('fn main() { print(3rads) }')
  assert.ok(e.notes.some((n: string) => n.includes('angle units are rad and deg')), String(e.notes))
})
