// Floats as text, printed by the standard library in Tin (src/prelude.ts __float_to_str, Ryu with small tables) on every
// host. The text must stay what the hosts printed before: runtime.ts formatFloat (JavaScript's Number#toString digits,
// toFixed(1) for whole numbers below 1e16, an exponent from 1e16, NaN, inf). Here: the tables against BigInt, edge
// cases, tens of thousands of random doubles against formatFloat, and the places a float is printed. A longer run, natively
// and with millions of doubles: node scripts/float-print-check.mjs.

import { test } from 'node:test'
import assert from 'node:assert/strict'
import { lines, main, runTin } from './helpers.ts'
import { PRELUDE } from '../src/prelude.ts'
import { formatFloat } from '../src/runtime.ts'
import { compile } from '../src/compiler.ts'
import { parseModule } from '../src/wasm-read.ts'

const M64 = (1n << 64n) - 1n
const hexOf = (name: string): string => {
  const m = new RegExp(`fn ${name}\\(\\): int => __data_hex\\("([0-9a-f]+)"\\)`).exec(PRELUDE)
  assert.ok(m, `${name} in the prelude`)
  return m[1]
}
const words = (hex: string, bytes: number): bigint[] => {
  const out: bigint[] = []
  for (let i = 0; i < hex.length; i += bytes * 2) {
    let v = 0n
    for (let k = bytes - 1; k >= 0; k--) v = (v << 8n) | BigInt(parseInt(hex.slice(i + 2 * k, i + 2 * k + 2), 16))
    out.push(v)
  }
  return out
}

test("the float printer's tables give Ryu's 125-bit powers of five for every index it uses", () => {
  // the full tables, by definition (ulfjack/ryu d2s_full_table.h): 5^i to 125 bits, and 2^(bits + 124) / 5^i + 1
  const bitlen = (x: bigint) => x.toString(2).length
  const pow = (i: number) => { const p = 5n ** BigInt(i); const j = bitlen(p) - 125; return j >= 0 ? p >> BigInt(j) : p << BigInt(-j) }
  const inv = (i: number) => { const p = 5n ** BigInt(i); return (1n << BigInt(bitlen(p) - 1 + 125)) / p + 1n }
  const pow5bits = (e: number) => ((e * 1217359) >>> 19) + 1
  const pow5 = words(hexOf('__ryu_pow5'), 8)
  const split = words(hexOf('__ryu_split'), 8)
  const invSplit = words(hexOf('__ryu_inv_split'), 8)
  const offs = words(hexOf('__ryu_offsets'), 4).map(Number)
  const invOffs = words(hexOf('__ryu_inv_offsets'), 4).map(Number)
  assert.deepEqual(pow5, Array.from({ length: 26 }, (_, i) => 5n ** BigInt(i)))
  const at = (xs: bigint[], k: number) => (xs[2 * k + 1] << 64n) | xs[2 * k]
  const shr = (lo: bigint, hi: bigint, d: number) => (((hi << 64n) | lo) >> BigInt(d)) & M64
  // what the prelude computes (__f64_shortest), in BigInt
  const small = (i: number) => {
    const base = Math.floor(i / 26), off = i - base * 26, mul = at(split, base)
    if (off === 0) return mul
    const m = pow5[off], p1 = m * (mul >> 64n), p0 = m * (mul & M64)
    const lo = p0 & M64, sum = ((p0 >> 64n) + p1) & M64, hi = (p1 + (p0 >> 64n)) >> 64n
    const d = pow5bits(i) - pow5bits(base * 26), c = BigInt((offs[i >> 4] >>> ((i & 15) * 2)) & 3)
    return (shr(sum, hi, d) << 64n) | ((shr(lo, sum, d) + c) & M64)
  }
  const smallInv = (i: number) => {
    const base = Math.floor((i + 25) / 26), off = base * 26 - i, mul = at(invSplit, base)
    if (off === 0) return mul
    const m = pow5[off], p1 = m * (mul >> 64n), p0 = m * ((mul & M64) - 1n)
    const lo = p0 & M64, sum = ((p0 >> 64n) + p1) & M64, hi = (p1 + (p0 >> 64n)) >> 64n
    const d = pow5bits(base * 26) - pow5bits(i), c = BigInt((invOffs[i >> 4] >>> ((i & 15) * 2)) & 3)
    return (shr(sum, hi, d) << 64n) | ((shr(lo, sum, d) + 1n + c) & M64)
  }
  for (let i = 0; i < 326; i++) assert.equal(small(i), pow(i), `5^${i}`)
  for (let i = 0; i < 342; i++) assert.equal(smallInv(i), inv(i), `5^-${i}`)
  // below 5^26 the power is 5^i shifted into the high word (the printer's fast path), nothing in the low one
  for (let i = 0; i < 26; i++) assert.equal(pow(i), (5n ** BigInt(i)) << BigInt(125 - pow5bits(i)), `5^${i} exact`)
})

/** The doubles the Tin program below makes, the same xorshift in BigInt: raw bits, short decimals, normal exponents, tiny. */
function* doubles(n: number, seed: number): Generator<number> {
  const scale = [1, 10, 100, 1000, 10000, 1e5, 1e6, 1e7]
  const dv = new DataView(new ArrayBuffer(8))
  const f = (b: bigint) => (dv.setBigUint64(0, b & M64), dv.getFloat64(0))
  let x = (BigInt(seed) * 2654435761n + 88172645463325252n) & M64
  for (let i = 0; i < n; i++) {
    x ^= (x << 13n) & M64
    x ^= x >> 7n
    x ^= (x << 17n) & M64
    const mode = i % 4
    if (mode === 0) yield f(x)
    else if (mode === 1) yield Number(x >> 40n) / scale[Number((x >> 33n) & 7n)]
    else if (mode === 2) yield f((x & 0xfffffffffffffn) | (BigInt((Number((x >> 52n) & 2047n) % 120) + 960) << 52n))
    else yield f(x >> (BigInt(Number(x & 31n)) + 1n))
  }
}
const generator = (n: number, seed: number) => main(`
  var x = i64(${seed}) * 2654435761 + 88172645463325252
  let scale = [1.0, 10.0, 100.0, 1000.0, 10000.0, 1e5, 1e6, 1e7]
  for i in 0..${n} {
    x = x ^ x.shl(13)
    x = x ^ x.ushr(7)
    x = x ^ x.shl(17)
    let mode = i % 4
    let v = if mode == 0 { floatFromBits(x) }
      else if mode == 1 { float(int(x.ushr(40))) / scale[int(x.ushr(33) & 7)] }
      else if mode == 2 { floatFromBits((x & 4503599627370495) | i64(int(x.ushr(52) & 2047) % 120 + 960).shl(52)) }
      else { floatFromBits(x.ushr(int(x & 31) + 1)) }
    print(str(v))
  }`)

test('random doubles print as JavaScript-digit text, the same as the hosts printed it', async () => {
  for (const seed of [1, 7]) {
    const got = await lines(generator(20000, seed))
    const want = [...doubles(20000, seed)].map(formatFloat)
    assert.equal(got.length, want.length)
    for (let i = 0; i < want.length; i++) assert.equal(got[i], want[i], `seed ${seed}, double ${i}`)
  }
})

const EDGES = [
  0, -0, NaN, Infinity, -Infinity, 5e-324, -5e-324, 1e-323, 2.2250738585072014e-308, 2.225073858507201e-308, 1.7976931348623157e308,
  0.1, 0.2, 0.1 + 0.2, 1 / 3, 2 / 3, 0.5, 1.5, -2.5, 4.35, 0.3, 1e-7, 1.5e-7, 1e-6, 1.234e-6, 0.000001, 0.0000012345, 1e-5, 9.999999999999999e-7,
  1, 100, 123456.789, 1e15, 999999999999999.9, 9999999999999998, 1e16, 1e16 + 2, 1.5e16, 12345678901234567, 9007199254740992, 9007199254740994,
  1e21, 1e22, 1e23, 9.999999999999999e22, 123e300, 2 ** 53 - 0.5, 2 ** 52 + 0.5, 2 ** -1074 * 3, 2 ** -1022, 2 ** 1023, 2 ** 63, 2 ** 64, 2 ** 64 + 2 ** 12,
  // ties between two shortest candidates go to the even digit (as V8 prints them; Rust's own formatting differed)
  1307848647184.65625, 5e-324 * 2 ** 52, 0.07142857142857142, 3.0000000000000004, 1.0000000000000002, 0.9999999999999999,
  ...Array.from({ length: 40 }, (_, i) => 10 ** (i - 20)), ...Array.from({ length: 40 }, (_, i) => 2 ** (i * 50 - 1000)),
]

test('edge cases: zeros, subnormals, the largest double, powers of ten and two, the exponent thresholds, ties', async () => {
  const lits = EDGES.map((v) => (Number.isNaN(v) ? '0.0 / 0.0' : v === Infinity ? '1.0 / 0.0' : v === -Infinity ? '-1.0 / 0.0' : Object.is(v, -0) ? '-0.0' : `floatFromBits(${new BigInt64Array(new Float64Array([v]).buffer)[0]})`))
  const got = await lines(main(`let xs = [${lits.join(', ')}]\nfor x in xs { print(str(x)) }\nfor x in xs { print("{-x}") }`))
  assert.deepEqual(got, [...EDGES.map(formatFloat), ...EDGES.map((v) => formatFloat(-v))])
})

test('a float prints the same in interpolation, inside values, as units, and with format specs', async () => {
  assert.deepEqual(await lines(main(`
    let x = 2.0 / 3.0
    print("[{x}] [{-x:?}] [{[x, 0.5, 1e21, -0.0]}] [{(x, 1.0)}]")
    print("{x:>22}|{x:<8}|{x:.3}|{-x:010.2}|{1e-7:e<12}")
    print("{1.5kHz} {0.25rad} {100.0Hz} {x * 1.0rad}")
    print(toJson([x, 1e21, 0.5, 3.0, 1e-7]))`)), [
    '[0.6666666666666666] [-0.6666666666666666] [[0.6666666666666666, 0.5, 1e+21, 0.0]] [(0.6666666666666666, 1.0)]',
    '    0.6666666666666666|0.6666666666666666|0.667|-000000.67|1e-7eeeeeeee',
    '1500Hz 0.25rad 100Hz 0.6666666666666666rad',
    '[0.6666666666666666,1e+21,0.5,3,1e-7]',
  ])
})

test('printing a float needs nothing from the host', () => {
  const wasm = compile(main('let x = 2.0 / 3.0\nprint(str(x))\nprint("{x * 1e300} {[x]}")'), 'test.tin').wasm
  const imports = parseModule(wasm).imports.map((i) => i.name)
  assert.ok(!imports.includes('float_to_str'), imports.join(', '))
})

test('__data_hex is the standard library\'s own', async () => {
  const r = await runTin(main('print(__data_hex("00"))'))
  assert.equal(r.kind, 'compile')
  assert.match(r.error!, /intrinsic|standard library/)
})

test('x.fixed(n) and {x:.n} round as toFixed does, on the exact value, ties away from zero', async () => {
  // halves at every precision (exact ties: 0.125, 2.5), values just below them (1.005), small and large, and the host's
  // part: more than four decimals, x past 9e14, NaN and inf
  let x = 3
  const rnd = () => ((x = (x * 48271) % 2147483647), x / 2147483647)
  const xs = [0, -0, 1.005, 2.5, -2.5, 0.125, -0.125, 0.0005, -0.0005, -0.001, 1.45, 8.345, 899999999999999.9, 9e14, -9e14, 1e21, 2 ** -1074, NaN, Infinity, -Infinity]
  for (let i = 0; i < 400; i++) xs.push((rnd() - 0.5) * 10 ** Math.floor(rnd() * 20 - 6), Math.round(rnd() * 1e6) / 8 / 10 ** Math.floor(rnd() * 4))
  const lit = (v: number) => (Number.isNaN(v) ? '0.0 / 0.0' : v === Infinity ? '1.0 / 0.0' : v === -Infinity ? '-1.0 / 0.0' : `floatFromBits(${new BigInt64Array(new Float64Array([v]).buffer)[0]})`)
  const got = await lines(main(`for x in [${xs.map(lit).join(', ')}] { print("{x:.0}|{x:.1}|{x:.2}|{x:.3}|{x.fixed(4)}|{x.fixed(7)}|{x.fixed(-3)}") }`))
  assert.deepEqual(got, xs.map((v) => [0, 1, 2, 3, 4, 7, 0].map((d) => v.toFixed(d)).join('|')))
})
