// Integer literals, plus two small checker niceties (assert messages, did-you-mean).
// Integer literals: the full 32-bit range is writable, and nothing out of range
// slips through (hex literals used to wrap with `| 0`; -2147483648 was rejected).

import { test } from 'node:test'
import assert from 'node:assert/strict'
import { lines, main, runTin } from './helpers.ts'

async function compileError(body: string, want: RegExp) {
  const r = await runTin(main(body))
  assert.equal(r.kind, 'compile', `expected a compile error, got: ${r.error ?? r.out}`)
  assert.match(r.error!, want)
}

test('the smallest int can be written as a literal, in expressions and patterns', async () => {
  assert.deepEqual(await lines(main('let m = -2147483648\nprint(m)\nprint(m + 1)\nprint(match m { -2147483648 => "min", _ => "other" })')), ['-2147483648', '-2147483647', 'min'])
})

test('2147483648 without the minus does not fit', async () => {
  await compileError('print(2147483648)', /integer literal does not fit in int \(32-bit\)/)
  await compileError('print(1 - 2147483648)', /does not fit/)
  await compileError('print(-2147483648.abs())', /does not fit/)
})

test('hex literals are range-checked instead of wrapping', async () => {
  assert.deepEqual(await lines(main('print(0x7fff_ffff)\nprint(0xFF)\nprint(-0x10)')), ['2147483647', '255', '-16'])
  await compileError('print(0xFFFFFFFF)', /hex literal does not fit in int \(32-bit\)/)
  await compileError('print(0x80000000)', /hex literal does not fit/)
  await compileError('print(0x)', /expected hex digits after 0x/)
  await compileError('print(0x1g)', /'g' is not a hex digit/)
})

test('arithmetic at the edges panics instead of wrapping', async () => {
  for (const body of ['let m = -2147483648\nprint(m - 1)', 'let m = 2147483647\nprint(m + 1)', 'let m = -2147483648\nprint(-m)']) {
    const r = await runTin(main(body))
    assert.equal(r.kind, 'panic', body)
    assert.match(r.error!, /integer overflow/)
  }
})

test('assert takes an optional message; without one, the condition is the message', async () => {
  const r = await runTin(main('let xs = [1, 2]\nassert(xs.len == 2)\nassert(xs.len > 5)'))
  assert.equal(r.kind, 'panic')
  assert.equal(r.error, 'assertion failed: xs.len > 5')
  const r2 = await runTin(main('assert(1 > 2, "math broke")'))
  assert.equal(r2.error, 'assertion failed: math broke')
})

test('no did-you-mean guesses for one- or two-letter names', async () => {
  const r = await runTin(main('let x = 1\nprint(f)'))
  assert.equal(r.kind, 'compile')
  assert.doesNotMatch(r.error!, /did you mean/)
  const r2 = await runTin(main('let count = 1\nprint(cuont)'))
  assert.match(r2.error!, /did you mean 'count'/)
})

test('bitwise & | ^ on int and i64, shl/shr methods, bitwise binds tighter than ==', async () => {
  assert.deepEqual(await lines(main('let s = 0x05\nprint(s & 0x04 == 0x04)\nprint(s | 0x10)\nprint(s ^ 1)\nprint(1.shl(4) | 1)\nprint((0 - 16).shr(2))\nlet b: i64 = 1\nprint(b.shl(40) | 3)')), ['true', '21', '4', '17', '-4', '1099511627779'])
  const r = await runTin(main('print(1.shl(32))'))
  assert.equal(r.error, 'a shift must be 0 to 31 bits')
  const r2 = await runTin(main('print(true | false)'))
  assert.match(r2.error!, /use \|\| for bools/)
})

test('a float prints so that it reads back as a float: .0 below 1e16, exponent form from there', async () => {
  const out = await lines(main(`
print(100.0)
print(1e15)
print(9999999999999998.0)
print(1e16)
print(-1e16)
print(123456789012345680000.0)
print(1e21)
print(1500000000000000.5)
print("{1e17} {str(2.5e18)}")`))
  assert.deepEqual(out, ['100.0', '1000000000000000.0', '9999999999999998.0', '1e+16', '-1e+16', '1.2345678901234568e+20', '1e+21', '1500000000000000.5', '1e+17 2.5e+18'])
})
