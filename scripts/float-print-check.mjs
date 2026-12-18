#!/usr/bin/env node
// Floats as text, at length: millions of doubles printed by Tin (src/prelude.ts __float_to_str) against the text the
// hosts printed before (src/runtime.ts formatFloat, JavaScript's digits), line by line. tests/float-print.test.ts runs
// the same generator for 40 000 doubles on every npm test; this is the long run.
//   node scripts/float-print-check.mjs [--n=10000000] [--seed=1] [--run]    (--run: under tin run instead of --native)
import { spawn, spawnSync } from 'node:child_process'
import { mkdtempSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { createInterface } from 'node:readline'
import { fileURLToPath } from 'node:url'
import { formatFloat } from '../src/runtime.ts'

const root = join(dirname(fileURLToPath(import.meta.url)), '..')
const args = Object.fromEntries(process.argv.slice(2).map((a) => a.replace(/^--/, '').split('=')).map(([k, v]) => [k, v ?? true]))
const n = Number(args.n ?? 10_000_000)
const seed = Number(args.seed ?? 1)
const M64 = (1n << 64n) - 1n
// the doubles: raw bits, short decimals, normal exponents, tiny ones (the same xorshift as the program below)
function* doubles() {
  const scale = [1, 10, 100, 1000, 10000, 1e5, 1e6, 1e7]
  const dv = new DataView(new ArrayBuffer(8))
  const f = (b) => (dv.setBigUint64(0, b & M64), dv.getFloat64(0))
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
const program = `fn main() {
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
  }
}
`
const dir = mkdtempSync(join(tmpdir(), 'tin-floats-'))
writeFileSync(join(dir, 'floats.tin'), program)
const tin = join(root, 'bin', 'tin')
let child
if (args.run) child = spawn(process.execPath, [tin, 'run', join(dir, 'floats.tin')])
else {
  const b = spawnSync(process.execPath, [tin, 'build', join(dir, 'floats.tin'), '--native', '-o', join(dir, 'floats')], { encoding: 'utf8' })
  if (b.status !== 0) throw new Error(b.stderr)
  child = spawn(join(dir, 'floats'))
}
const want = doubles()
let i = 0
let bad = 0
for await (const line of createInterface({ input: child.stdout })) {
  const v = want.next().value
  const w = formatFloat(v)
  if (line !== w && bad++ < 20) console.log(`double ${i} (bits ${new BigUint64Array(new Float64Array([v]).buffer)[0].toString(16)}): printed ${line}, want ${w}`)
  i++
}
console.log(`${i} doubles, ${bad} differ (seed ${seed}, ${args.run ? 'tin run' : 'native'})`)
process.exit(bad || i !== n ? 1 : 0)
