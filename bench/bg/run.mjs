// Benchmarks Game ports: build each program once, check that every language prints the same bytes, then
// time whole-process runs (startup included), interleaved, at a bounded machine load.
//   node bench/bg/run.mjs [--only=fasta,pidigits] [--n=5] [--size=check|bench] [--max-load=8] [--tin-node]
// Languages: C (cc -O2; GMP for pidigits), Rust (rustc -C opt-level=3, std only; on PATH or ~/.cargo/bin),
// Tin native (tin build --native), JavaScript (node), Python.
// --tin-node adds `tin run main.tin` (compile included; stdin programs need Node 24+ for JSPI).
// Rust has no pidigits or regex-redux here: those need crates (num-bigint, regex), and these ports use std only.
// Go and Zig versions are not here: those toolchains were not installed where this was written.
import { spawnSync } from 'node:child_process'
import { mkdirSync, writeFileSync, readFileSync, existsSync, mkdtempSync, rmSync } from 'node:fs'
import { join, dirname } from 'node:path'
import { fileURLToPath } from 'node:url'
import { tmpdir, loadavg, cpus, platform, release, arch, homedir } from 'node:os'
import { createHash } from 'node:crypto'
import { machineLabel } from '../machine.mjs'

const here = dirname(fileURLToPath(import.meta.url))
const root = join(here, '..', '..')
const args = Object.fromEntries(process.argv.slice(2).map((a) => a.replace(/^--/, '').split('=')).map(([k, v]) => [k, v ?? true]))
const RUNS = Number(args.n ?? 5)
const MAX_LOAD = Number(args['max-load'] ?? 8)
const SIZE = args.size ?? 'bench'
const python = process.env.PYTHON ?? 'python3'
const rustc = [spawnSync('sh', ['-c', 'command -v rustc'], { encoding: 'utf8' }).stdout.trim(), join(homedir(), '.cargo', 'bin', 'rustc')].find((p) => p && existsSync(p))
const gmp = ['/opt/homebrew', '/usr/local'].find((p) => existsSync(join(p, 'include', 'gmp.h')))

// check = the size the game publishes an output file for; bench = a size that runs ~0.1–few s in C here
// (the game's own sizes are larger: fasta 25M, revcomp/knucleotide/regex on fasta 25M output, mandelbrot 16000,
// nbody 50M, spectralnorm 5500, fannkuch 12, binarytrees 21, pidigits 10000)
const PROGRAMS = {
  fasta: { check: 1000, bench: 2500000 },
  revcomp: { stdin: true, check: 1000, bench: 2500000 },
  knucleotide: { stdin: true, check: 1000, bench: 250000 },
  regexredux: { stdin: true, check: 1000, bench: 250000 },
  mandelbrot: { check: 200, bench: 4000 },
  nbody: { check: 1000, bench: 5000000 },
  spectralnorm: { check: 100, bench: 2000 },
  fannkuchredux: { check: 7, bench: 10 },
  binarytrees: { check: 10, bench: 17 },
  pidigits: { check: 30, bench: 2000 },
}
const only = args.only ? String(args.only).split(',') : Object.keys(PROGRAMS)
const tmp = mkdtempSync(join(tmpdir(), 'tin-bg-'))
const md5 = (b) => createHash('md5').update(b).digest('hex')
const ok = (r, what) => { if (r.status !== 0) { console.error(`${what} failed:\n${r.stderr}`); return false } return true }
const version = (cmd, a) => (spawnSync(cmd, a, { encoding: 'utf8' }).stdout || '').split('\n')[0].trim()

// fasta's output is the input of the stdin programs; made once per size by the C fasta
const inputs = {}
function inputFor(n) {
  if (inputs[n]) return inputs[n]
  const exe = join(tmp, 'fasta-c-gen')
  if (!existsSync(exe)) spawnSync('cc', ['-O2', '-o', exe, join(here, 'fasta', 'main.c')])
  const file = join(tmp, `fasta-${n}.txt`)
  writeFileSync(file, spawnSync(exe, [String(n)], { maxBuffer: 1 << 30 }).stdout)
  return (inputs[n] = file)
}

function waitLoad() {
  while (loadavg()[0] > MAX_LOAD) spawnSync('sleep', ['15'])
  return Math.round(loadavg()[0] * 10) / 10
}

function time(cmd, argv, stdinFile) {
  const t0 = process.hrtime.bigint()
  const r = spawnSync(cmd, argv, { input: stdinFile ? readFileSync(stdinFile) : undefined, maxBuffer: 1 << 30 })
  const ms = Number(process.hrtime.bigint() - t0) / 1e6
  return { ms, status: r.status, out: r.stdout, err: String(r.stderr || '') }
}

const results = []
for (const name of only) {
  const p = PROGRAMS[name]
  if (!p) { console.error(`unknown program ${name}`); continue }
  const dir = join(here, name)
  const n = p[SIZE]
  const langs = {}
  const cExe = join(tmp, `${name}-c`)
  const cFlags = name === 'pidigits' && gmp ? [`-I${gmp}/include`, `-L${gmp}/lib`, '-lgmp'] : []
  if ((name !== 'pidigits' || gmp) && ok(spawnSync('cc', ['-O2', '-o', cExe, join(dir, 'main.c'), '-lm', ...cFlags], { encoding: 'utf8' }), `${name} cc`)) langs.c = [cExe, []]
  const rsExe = join(tmp, `${name}-rs`)
  if (rustc && existsSync(join(dir, 'main.rs')) && ok(spawnSync(rustc, ['-C', 'opt-level=3', '-o', rsExe, join(dir, 'main.rs')], { encoding: 'utf8' }), `${name} rustc`)) langs.rust = [rsExe, []]
  const tinExe = join(tmp, `${name}-tin`)
  if (ok(spawnSync(join(root, 'bin', 'tin'), ['build', '--native', join(dir, 'main.tin'), '-o', tinExe], { encoding: 'utf8' }), `${name} tin build --native`)) langs['tin-native'] = [tinExe, []]
  langs.js = [process.execPath, [join(dir, 'main.js')]]
  langs.python = [python, [join(dir, 'main.py')]]
  if (args['tin-node']) langs['tin-node'] = [join(root, 'bin', 'tin'), ['run', join(dir, 'main.tin')]]
  const stdin = p.stdin ? inputFor(n) : undefined
  const argv = p.stdin ? [] : [String(n)]

  // correctness first: one run each, every output must be byte-identical
  const outputs = {}
  for (const [lang, [cmd, pre]] of Object.entries(langs)) {
    const r = time(cmd, [...pre, ...argv], stdin)
    if (r.status !== 0) { console.error(`${name}/${lang} exited ${r.status}: ${r.err.slice(0, 300)}`); delete langs[lang]; continue }
    outputs[lang] = md5(r.out)
  }
  const distinct = new Set(Object.values(outputs))
  if (distinct.size !== 1) {
    console.error(`${name}: outputs differ, not timed: ${JSON.stringify(outputs)}`)
    results.push({ name, n, outputsDiffer: outputs })
    continue
  }

  // timed runs, interleaved: run i of every language, then run i + 1
  const times = Object.fromEntries(Object.keys(langs).map((l) => [l, []]))
  const loads = []
  for (let i = 0; i < RUNS; i++) {
    loads.push(waitLoad())
    for (const [lang, [cmd, pre]] of Object.entries(langs)) times[lang].push(time(cmd, [...pre, ...argv], stdin).ms)
  }
  const median = (xs) => { const s = [...xs].sort((a, b) => a - b); return s[s.length >> 1] }
  const row = { name, n, outputMd5: [...distinct][0], loads, ms: {} }
  for (const [lang, xs] of Object.entries(times)) row.ms[lang] = { median: Math.round(median(xs) * 10) / 10, min: Math.round(Math.min(...xs) * 10) / 10, max: Math.round(Math.max(...xs) * 10) / 10 }
  results.push(row)
  console.error(`${name} n=${n}: ${Object.entries(row.ms).map(([l, v]) => `${l} ${v.median}ms`).join(', ')}`)
}

const meta = {
  date: new Date().toISOString(),
  host: machineLabel(), cpu: cpus()[0]?.model, cores: cpus().length, os: `${platform()} ${release()} ${arch()}`,
  runs: RUNS, size: SIZE, maxLoad: MAX_LOAD,
  versions: { cc: version('cc', ['--version']), rustc: rustc ? version(rustc, ['--version']) : 'not found', node: process.version, python: version(python, ['--version']), tin: version(join(root, 'bin', 'tin'), ['--version']) },
  missing: [...(rustc ? [] : ['rustc']), ...['go', 'zig'].filter((t) => !spawnSync('which', [t]).stdout?.length)],
}
const report = { meta, results }
mkdirSync(join(here, 'results'), { recursive: true })
const file = join(here, 'results', `${meta.date.slice(0, 10)}-${meta.host}-${SIZE}.json`)
writeFileSync(file, JSON.stringify(report, null, 2) + '\n')
rmSync(tmp, { recursive: true, force: true })

// a markdown table on stdout: median ms, and time relative to C
const langs = ['c', 'rust', 'tin-native', 'js', 'python', 'tin-node'].filter((l) => results.some((r) => r.ms?.[l]))
console.log(`Measured ${meta.date.slice(0, 16).replace('T', ' ')} UTC on ${meta.cpu} (${meta.cores} cores), ${meta.os}; ${RUNS} runs, median, whole process; each round started at load ≤ ${MAX_LOAD}.`)
console.log(`${Object.entries(meta.versions).map(([k, v]) => `${k}: ${v}`).join(' · ')}. Not installed here: ${meta.missing.join(', ') || 'none'}.\n`)
console.log(`| program | N | ${langs.join(' | ')} |\n|---|--:|${langs.map(() => '--:').join('|')}|`)
for (const r of results) {
  if (!r.ms) { console.log(`| ${r.name} | ${r.n} | outputs differ |`); continue }
  const c = r.ms.c?.median
  console.log(`| ${r.name} | ${r.n} | ${langs.map((l) => r.ms[l] ? `${r.ms[l].median} ms${c ? ` (${(r.ms[l].median / c).toFixed(2)}×)` : ''}` : '—').join(' | ')} |`)
}
console.error(`wrote ${file}`)
