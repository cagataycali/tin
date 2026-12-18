// Bit operations for checksums and hashes (written for the providers in Tin: CRC-32, SHA-256):
// ushr, rotl/rotr, wrapping + - *, and the int <-> unsigned 32-bit bridges u32() and lo32().

import { test } from 'node:test'
import assert from 'node:assert/strict'
import { lines, main, runTin } from './helpers.ts'

test('ushr fills zeros, shr copies the sign bit', async () => {
  assert.deepEqual(await lines(main('let m = 0 - 8\nprint(m.shr(1))\nprint(m.ushr(28))\nprint(m.ushr(0))\nlet b: i64 = 0 - 1\nprint(b.ushr(60))')), ['-4', '15', '-8', '15'])
})

test('ushr checks its count like shl and shr', async () => {
  const r = await runTin(main('let n = 32\nprint(1.ushr(n))'))
  assert.equal(r.kind, 'panic')
  assert.match(r.error!, /a shift must be 0 to 31 bits/)
})

test('rotations take the count mod the width', async () => {
  assert.deepEqual(await lines(main('print(0x12345678.rotr(8) == 0x78123456)\nprint(0x12345678.rotl(4) == 0x23456781)\nprint(1.rotr(33) == 1.rotr(1))\nlet x: i64 = 1\nprint(x.rotr(1) == x.shl(63))')), ['true', 'true', 'true', 'true'])
})

test('wrapping arithmetic wraps where + - * panic', async () => {
  assert.deepEqual(await lines(main('print(2147483647.wrapAdd(1))\nprint((0 - 2147483647).wrapSub(2))\nprint(65536.wrapMul(65536))\nlet m: i64 = 9223372036854775807\nprint(m.wrapAdd(1))')), ['-2147483648', '2147483647', '0', '-9223372036854775808'])
})

test('u32() reads an int as unsigned and lo32() takes it back', async () => {
  assert.deepEqual(await lines(main('let poly: i64 = 0xEDB88320\nlet p = poly.lo32()\nprint(p)\nprint(p.u32())\nprint(p.u32().lo32() == p)')), ['-306674912', '3988292384', 'true'])
})

test('CRC-32 in Tin matches the standard check value', async () => {
  const src = `
fn crc32(s: string): int {
  let poly: i64 = 0xEDB88320
  let p = poly.lo32()
  var c = 0 - 1
  for i in 0..s.len {
    c = c ^ s.byteAt(i)
    for _ in 0..8 { c = if c & 1 == 1 { c.ushr(1) ^ p } else { c.ushr(1) } }
  }
  c ^ (0 - 1)
}
fn main() {
  print(crc32("123456789").u32())
}`
  assert.deepEqual(await lines(src), ['3421780262'])
})

test('float.bits() gives the IEEE 754 bits and floatFromBits turns them back', async () => {
  assert.deepEqual(await lines(main('print(1.5.bits())\nprint((-0.0).bits())\nprint(floatFromBits(4609434218613702656))\nlet nan = 0.0 / 0.0\nprint(floatFromBits(nan.bits()) == nan)\nprint(floatFromBits((2.25).bits()))')), ['4609434218613702656', '-9223372036854775808', '1.5', 'false', '2.25'])
})
