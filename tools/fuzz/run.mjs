// Differential fuzzer: one random program, four ways — tin run (JS host), --native, --target wasi (wasmtime),
// and tinc (the self-hosted compiler: same bytes as tin build, else its WASI build is run too).
//   node tools/fuzz/run.mjs <fromSeed> <count> [--gen 1|2|3] [--sort] [--tinc path] [--out dir] [--no-native]
// Exit 1 on differences and save each mismatching program with every differing leg in <out>/gG-seed-N/.
import { spawnSync } from 'node:child_process'
import { mkdirSync, writeFileSync, readFileSync } from 'node:fs'
import { join, resolve } from 'node:path'
import { generate as gen1 } from './gen.mjs'
import { generate2 } from './gen2.mjs'
import { generate3 } from './gen3.mjs'

const root = join(import.meta.dirname, '../..')
const tin = join(root, 'bin/tin')
const arg = (k, d) => { const i = process.argv.indexOf(k); return i > 0 ? process.argv[i + 1] : d }
const from = Number(process.argv[2] ?? 1), count = Number(process.argv[3] ?? 10)
const compiler = arg('--tinc', '/tmp/tin-fuzz/tinc')
const tinc = compiler.includes('/') ? resolve(compiler) : compiler
const out = resolve(arg('--out', '/tmp/tin-fuzz/out'))
const native = !process.argv.includes('--no-native')
const generate = { 1: gen1, 2: generate2, 3: generate3 }[arg('--gen', '1')]
const work = join(out, 'work'); mkdirSync(work, { recursive: true })

const sh = (cmd, args, ms = 60000) => {
  const r = spawnSync(cmd, args, { encoding: 'utf8', timeout: ms, cwd: work })
  return { status: r.error?.code === 'ETIMEDOUT' || r.signal ? `timeout/${r.signal}` : r.status, out: r.stdout ?? '', err: r.stderr ?? '' }
}
// a panic is compared by its first line without location/backtrace noise
// WASI: a trap that is not a Tin panic is reported by wasmtime (exit 134) — documented in docs/ref/cli (tin build --target
// wasi, "Differences from tin run"), so it is mapped to tin run's words rather than counted
const TRAPS = [[/wasm trap: integer divide by zero/, 'runtime error: division by zero'], [/wasm trap: integer overflow/, 'runtime error: integer overflow in division']]
const norm = (r) => {
  for (const [re, words] of TRAPS) if (r.status === 134 && re.test(r.err)) return { status: 1, out: r.out, err: words, mapped: true }
  return { status: r.status, out: r.out, err: (r.err.split('\n').find((l) => /panic|error/i.test(l)) ?? '').replace(/\s*(at|-->) .*$/, '').trim() }
}
// --sort tolerates tied timers with FUZZ_SLEEP=1. Otherwise compare the order too.
const SORT = process.argv.includes('--sort')
const key = (r) => JSON.stringify([r.status === 0 ? 0 : 'fail', SORT ? r.out.split('\n').sort().join('\n') : r.out, r.status === 0 ? '' : r.err])

let checked = 0, rejected = 0, mism = 0, tincSame = 0, tincUnsup = 0, panics = 0
for (let seed = from; seed < from + count; seed++) {
  const src = generate(seed), f = join(work, 'p.tin')
  writeFileSync(f, src)
  const ck = sh(tin, ['check', f]), ck2 = sh(tinc, ['check', f])
  const legs = {}
  const cn = (x) => x.replace(/^tinc?: /gm, 'tin: ')
  if (ck.status !== ck2.status || cn(ck.err) !== cn(ck2.err)) legs['check'] = { tin: ck, tinc: ck2 }
  if (ck.status !== 0) { rejected++; if (!legs.check) continue }
  else {
    checked++
    const res = {}
    res.js = norm(sh(tin, ['run', f]))
    if (native) {
      const b = sh(tin, ['build', f, '--native', '-o', join(work, 'p.exe')], 180000)
      res.native = b.status === 0 ? norm(sh(join(work, 'p.exe'), [])) : { status: 'build-fail', out: '', err: b.err.trim().split('\n')[0] }
    }
    const w = sh(tin, ['build', f, '--target', 'wasi', '-o', join(work, 'a.wasm')])
    res.wasi = w.status === 0 ? norm(sh('wasmtime', ['run', join(work, 'a.wasm')])) : { status: 'build-fail', out: '', err: w.err.trim().split('\n')[0] }
    const t = sh(tinc, ['build', f, '--target', 'wasi', '-o', join(work, 'b.wasm')])
    if (t.status === 3) { res.tinc = { status: 'unsupported', skip: true }; tincUnsup++ }
    else if (t.status !== w.status) res.tinc = { status: `build ${t.status} vs ${w.status}`, out: '', err: t.err.trim().split('\n')[0] }
    else if (t.status === 0 && !readFileSync(join(work, 'a.wasm')).equals(readFileSync(join(work, 'b.wasm')))) res.tinc = norm(sh('wasmtime', ['run', join(work, 'b.wasm')]))
    else if (t.status === 0) tincSame++
    if (res.js.status !== 0) panics++
    const base = key(res.js)
    for (const [k, v] of Object.entries(res)) if (k !== 'js' && !v.skip && key(v) !== base) legs[k] = { js: res.js, [k]: v }
  }
  if (Object.keys(legs).length) {
    mism++
    const d = join(out, `g${arg('--gen', '1')}-seed-${seed}`); mkdirSync(d, { recursive: true })
    writeFileSync(join(d, 'p.tin'), src)
    writeFileSync(join(d, 'legs.json'), JSON.stringify(legs, null, 2))
    console.log(`seed ${seed}: ${Object.keys(legs).join(', ')} differ`)
  }
}
console.log(`fuzz ${from}..${from + count - 1}: ${checked} programs ran, ${rejected} rejected by check, ${mism} mismatching; ${panics} panicked (compared too), tinc same bytes ${tincSame}, tinc unsupported ${tincUnsup}`)
if (mism) process.exitCode = 1
