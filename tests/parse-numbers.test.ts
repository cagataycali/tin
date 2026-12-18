// parseFloat and parseInt read the usual text in Tin (src/prelude.ts): parseFloat's fast path takes up to 15 significant
// digits with a power of ten up to 22 (one correctly rounded multiplication or division, as Number() rounds), and hands
// everything else to the host as before; parseInt counts nine digits or fewer without range checks. The results must be
// JavaScript's Number() (trimmed, "" is None) and the 32-bit range rules, bit for bit.

import { test } from 'node:test'
import assert from 'node:assert/strict'
import { lines, main } from './helpers.ts'

const bits = (v: number) => new BigInt64Array(new Float64Array([v]).buffer)[0].toString()
/** What the hosts answer: JavaScript's Number() of the trimmed text, None for "" and NaN. */
const want = (s: string) => {
  const t = s.trim()
  const v = t === '' ? NaN : Number(t)
  return Number.isNaN(v) ? 'None' : bits(v)
}
const tinStr = (s: string) => '"' + [...s].map((c) => (c === '"' ? '\\"' : c === '\\' ? '\\\\' : c === '\n' ? '\\n' : c === '\t' ? '\\t' : c === '\r' ? '\\r' : c === '{' ? '\\{' : c === '}' ? '\\}' : c.charCodeAt(0) < 32 || c.charCodeAt(0) > 126 ? `\\u{${c.codePointAt(0)!.toString(16)}}` : c)).join('') + '"'
const run = (xs: string[]) => lines(main(`for s in [${xs.map(tinStr).join(', ')}] {\n  print(match parseFloat(s) { Some(x) => "{x.bits()}", None => "None" })\n}`))

test('parseFloat: the fast path and the host agree with Number() on hand-picked text', async () => {
  const xs = ['3.25', '-0.5', '1e3', '12.75', '', ' ', '  1.5  ', '\t2\n', '\u000b3\u000c', '-0', '+0', '-0.0', '0e999', '-0e-999', '.5', '5.', '.', '-.5', '+.5e1',
    '1e', '1e+', '1e-', '1e+5', '1E5', '1e-5', '1.e5', 'e5', '-', '+', '--1', '+-1', '1.2.3', '0x10', '0X1f', '-0x10', '0b101', '0o17', 'Infinity', '-Infinity', '+Infinity', 'inf', 'NaN',
    '123456789012345', '1234567890123456', '12345678901234567890', '0.000000000000000000000001', '1e22', '1e23', '1e30', '5e37', '123e25', '1e-22', '1e-23', '9007199254740993',
    ' 5', '5 ', '﻿7', '1_000', '١', '1e0000001', '1e000005', '1e0000005', '0.1', '0.2', '0.3', '1.7976931348623157e308', '2e308', '5e-324', '4.9e-324',
    '2.2250738585072014e-308', '000123.4500', '00', '0.0', '1e-0', '3.14159265358979', '314159265358979e-14', '100000000000000000000000', '1.5 ', ' -1.5', '1 5', '1e5x', 'x1e5',
    '999999999999999e22', '999999999999999e23', '1e37', '1e38', '0.000001e-16', '123456789012345e-22', '4503599627370497.5', '9e15', '9.007199254740993e15']
  assert.deepEqual(await run(xs), xs.map(want))
})

test('parseFloat: random decimal text reads as Number() reads it, bit for bit', async () => {
  // short decimals the fast path takes, and longer ones it hands on: digits, a point, an exponent, a sign, spaces
  let x = 7
  const rnd = (n: number) => ((x = (x * 48271) % 2147483647), x % n)
  const xs: string[] = []
  for (let i = 0; i < 3000; i++) {
    const digits = Array.from({ length: 1 + rnd(18) }, () => String(rnd(10))).join('')
    const at = rnd(digits.length + 1)
    let s = rnd(3) === 0 ? digits : digits.slice(0, at) + '.' + digits.slice(at)
    if (rnd(3) === 0) s += (rnd(2) ? 'e' : 'E') + ['', '+', '-'][rnd(3)] + String(rnd(40))
    if (rnd(4) === 0) s = '-' + s
    if (rnd(8) === 0) s = ' ' + s + '\t'
    xs.push(s)
  }
  assert.deepEqual(await run(xs), xs.map(want))
})

test('parseInt: nine digits or fewer, ten, signs, spaces and text that is not a number', async () => {
  const xs = ['0', '-0', '+0', '12345', '-77', '9', '2147483647', '2147483648', '-2147483648', '-2147483649', '999999999', '1000000000', '-999999999', '  42  ', '\t7\n',
    '', ' ', '+', '-', '1a', 'a1', '１', '0012', '-00', '4294967296', '99999999999', '12 3', '\u000b5', '1.5', '1e3', '0x10', '+-1', '000000000000123']
  const got = await lines(main(`for s in [${xs.map(tinStr).join(', ')}] { print(parseInt(s)) }`))
  const intOf = (s: string) => {
    const t = s.replace(/^[ \t\n\r]+|[ \t\n\r]+$/g, '')
    if (!/^[+-]?[0-9]+$/.test(t)) return 'None'
    const v = Number(t)
    return v < -2147483648 || v > 2147483647 ? 'None' : `Some(${v === 0 ? 0 : v})`
  }
  assert.deepEqual(got, xs.map(intOf))
})
