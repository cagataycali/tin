#!/usr/bin/env node
// HTTP hello-server benchmark: GET / → "hello" on every language with a server in its standard library or runtime.
//   node bench/http.mjs [--seconds=10] [--conns=64] [--rounds=3] [--only=go,tin-native] [--out=file.json]
// Lanes (each skipped when its tool is missing): tin-native (tin build --native), tin-wasi (tin build --target wasi
// under `wasmtime serve`), tin-serve (`tin serve`, Node), go (net/http), node (node:http), bun (Bun.serve),
// deno (Deno.serve), python (http.server.ThreadingHTTPServer). Rust, C and Zig are left out: no HTTP server in
// their standard library (Zig's std.http.Server needs a hand-written accept loop; a later lane may add it).
// Method: all servers start once and stay up; every response is checked (200 + body "hello") before measuring;
// a 2 s warm-up per lane; then `rounds` interleaved rounds (round 1 of every lane, then round 2, ...) of
// `oha -z <seconds> -c <conns>` with keep-alive. Client and server share the machine, so the numbers are a
// relative comparison, not a capacity figure. Peak RSS of the server process is sampled after each round.
// Writes bench/results/http-<date>-<machine>.json (or --out) and the table between the BENCH:HTTP markers in
// bench/README.md.
import { spawn, spawnSync, execFileSync } from 'node:child_process'
import { chmodSync, copyFileSync, existsSync, mkdtempSync, readFileSync, writeFileSync, mkdirSync } from 'node:fs'
import { join, dirname } from 'node:path'
import { tmpdir, homedir, cpus, totalmem, platform, arch, loadavg } from 'node:os'
import { fileURLToPath } from 'node:url'
import { machineLabel } from './machine.mjs'

const here = dirname(fileURLToPath(import.meta.url))
const root = join(here, '..')
const args = Object.fromEntries(process.argv.slice(2).map((a) => a.replace(/^--/, '').split('=')).map(([k, v]) => [k, v ?? true]))
const SECONDS = Number(args.seconds ?? 10)
const CONNS = Number(args.conns ?? 64)
const ROUNDS = Number(args.rounds ?? 3)
const only = args.only ? String(args.only).split(',') : undefined
// --max-load=8: wait before every round while load1 is above it (rounds keep their load); --aa: a second tin-native
// server from a byte-identical copy of the executable, measured as one more lane — the A/A control (its difference
// from tin-native is the noise of this machine, not a property of either)
const MAX_LOAD = args['max-load'] ? Number(args['max-load']) : undefined
const AA = !!args.aa
const home = homedir()
const PATH = [process.env.PATH, join(home, '.cargo', 'bin'), join(home, '.local', 'bin'), join(home, '.wasmtime', 'bin')].join(':')
const env = { ...process.env, PATH }
const which = (cmd) => { const r = spawnSync('sh', ['-c', `command -v ${cmd}`], { env, encoding: 'utf8' }); return r.status === 0 ? r.stdout.trim() : undefined }
const version = (cmd, a) => { try { return execFileSync(cmd, a, { env, encoding: 'utf8' }).trim().split('\n')[0] } catch { return undefined } }
const git = (a) => { try { return execFileSync('git', a, { cwd: root, encoding: 'utf8' }).trim() } catch { return undefined } }

const oha = which('oha')
if (!oha) { console.error('bench/http: needs oha (https://github.com/hatoo/oha/releases)'); process.exit(2) }
const python = process.env.PYTHON ?? Array.from({ length: 20 }, (_, i) => which(`python3.${29 - i}`)).find(Boolean) ?? which('python3')
const node = process.execPath
const tin = join(root, 'bin', 'tin')
const build = mkdtempSync(join(tmpdir(), 'tin-http-'))
const h = (f) => join(here, 'http', f)
const tinBuild = (out, flags) => spawnSync(node, [tin, 'build', h('hello.tin'), '-o', out, ...flags], { env, encoding: 'utf8' }).status === 0

// [name, () => [cmd, args] | undefined (skipped)]
const lanes = [
  ['tin-native', () => tinBuild(join(build, 'tin-native'), ['--native']) && [join(build, 'tin-native'), []]],
  ...(AA ? [['tin-native-aa', () => existsSync(join(build, 'tin-native')) && (copyFileSync(join(build, 'tin-native'), join(build, 'tin-native-aa')), chmodSync(join(build, 'tin-native-aa'), 0o755), [join(build, 'tin-native-aa'), []])]] : []),
  ['tin-wasi', () => which('wasmtime') && tinBuild(join(build, 'tin.wasm'), ['--target', 'wasi']) && [which('wasmtime'), ['serve', '-S', 'cli', '--addr', '127.0.0.1:$PORT', join(build, 'tin.wasm')]]],
  ['tin-serve', () => [node, [tin, 'serve', h('hello.tin'), '--port', '$PORT']]],
  ['go', () => which('go') && spawnSync(which('go'), ['build', '-o', join(build, 'go'), h('server.go')], { env }).status === 0 && [join(build, 'go'), []]],
  ['node', () => [node, [h('server.mjs')]]],
  ['bun', () => which('bun') && [which('bun'), [h('bun.mjs')]]],
  ['deno', () => which('deno') && [which('deno'), ['run', '-A', h('deno.mjs')]]],
  ['python', () => python && [python, [h('server.py')]]],
].filter(([n]) => !only || only.includes(n))

const sleep = (ms) => new Promise((r) => setTimeout(r, ms))
async function ready(port) {
  for (let i = 0; i < 150; i++) {
    try {
      const r = await fetch(`http://127.0.0.1:${port}/`)
      const body = await r.text()
      if (r.status !== 200 || body !== 'hello') throw new Error(`answered ${r.status} ${JSON.stringify(body)}, expected 200 "hello"`)
      return
    } catch (e) {
      if (String(e.message).startsWith('answered')) throw e
      await sleep(100)
    }
  }
  throw new Error(`no answer on port ${port} after 15 s`)
}
// RSS of the server's whole process tree (a native Tin server is a supervisor + workers; Python threads share one)
const rss = (pid) => {
  try {
    const rows = execFileSync('ps', ['-A', '-o', 'pid=,ppid=,rss='], { encoding: 'utf8' }).trim().split('\n').map((l) => l.trim().split(/\s+/).map(Number))
    const tree = new Set([pid])
    for (let grew = true; grew; ) { grew = false; for (const [p, pp] of rows) if (tree.has(pp) && !tree.has(p)) { tree.add(p); grew = true } }
    return rows.filter(([p]) => tree.has(p)).reduce((a, [, , r]) => a + r, 0) / 1024
  } catch { return null }
}
function load(port, seconds) {
  const r = spawnSync(oha, ['-z', `${seconds}s`, '-c', String(CONNS), '--no-tui', '--output-format', 'json', `http://127.0.0.1:${port}/`], { env, encoding: 'utf8', maxBuffer: 64 << 20 })
  if (r.status !== 0) throw new Error(`oha failed: ${r.stderr}`)
  const d = JSON.parse(r.stdout)
  const codes = d.statusCodeDistribution ?? {}
  const ok = codes['200'] ?? 0
  const bad = Object.entries(codes).filter(([c]) => c !== '200').reduce((a, [, n]) => a + n, 0)
  // oha counts requests cut off by the -z deadline as errors; those are not the server's fault
  const errors = Object.entries(d.errorDistribution ?? {}).filter(([e]) => !/deadline/.test(e)).reduce((a, [, n]) => a + n, 0)
  const ms = (s) => Math.round(s * 1e6) / 1e3
  return { rps: Math.round(d.summary.requestsPerSec), p50: ms(d.latencyPercentiles.p50), p99: ms(d.latencyPercentiles.p99), ok, non200: bad, errors }
}

const loadBefore = loadavg()[0]
const roundLoads = []
const servers = []
let port = 18200 + Math.floor(Math.random() * 500)
try {
  for (const [name, make] of lanes) {
    const cmd = make()
    if (!cmd) { process.stderr.write(`${name}: skipped (tool missing or build refused)\n`); continue }
    const p = port++
    const child = spawn(cmd[0], cmd[1].map((a) => a.replace('$PORT', String(p))), { env: { ...env, PORT: String(p) }, stdio: ['ignore', 'ignore', 'pipe'] })
    let err = ''
    child.stderr.on('data', (d) => (err += d))
    try { await ready(p) } catch (e) { child.kill(); throw new Error(`${name}: ${e.message}\n${err}`) }
    load(p, 2) // warm-up, not counted
    servers.push({ name, port: p, child, rounds: [], rss: 0 })
    process.stderr.write(`${name}: up on ${p}\n`)
  }
  for (let i = 0; i < ROUNDS; i++) {
    if (MAX_LOAD) while (loadavg()[0] > MAX_LOAD) await sleep(15000)
    roundLoads.push(Math.round(loadavg()[0] * 10) / 10)
    for (const s of servers) {
      const r = load(s.port, SECONDS)
      s.rss = Math.max(s.rss, rss(s.child.pid) ?? 0)
      s.rounds.push(r)
      process.stderr.write(`round ${i + 1} ${s.name.padEnd(10)} ${String(r.rps).padStart(7)} req/s  p50 ${r.p50} ms  p99 ${r.p99} ms  non-200 ${r.non200}  errors ${r.errors}\n`)
    }
  }
} finally {
  for (const s of servers) s.child.kill()
}

const median = (xs) => { const s = [...xs].sort((a, b) => a - b); const m = s.length >> 1; return s.length % 2 ? s[m] : (s[m - 1] + s[m]) / 2 }
const cpuModel = platform() === 'darwin' ? version('sysctl', ['-n', 'machdep.cpu.brand_string']) : cpus()[0]?.model
const report = {
  date: new Date().toISOString(),
  host: machineLabel(),
  machine: { cpu: cpuModel, cores: cpus().length, memoryGB: Math.round(totalmem() / 2 ** 30), os: platform() === 'darwin' ? `macOS ${version('sw_vers', ['-productVersion'])}` : platform(), arch: arch() },
  load: { start: Math.round(loadBefore * 100) / 100, end: Math.round(loadavg()[0] * 100) / 100, rounds: roundLoads },
  versions: {
    tin: `${JSON.parse(readFileSync(join(root, 'package.json'), 'utf8')).version} (${git(['rev-parse', '--short', 'HEAD']) ?? 'unknown'})`,
    node: process.version, oha: version(oha, ['--version']),
    ...Object.fromEntries([['go', ['version']], ['bun', ['--version']], ['deno', ['--version']], ['wasmtime', ['--version']]].map(([c, a]) => [c, which(c) && version(which(c), a)]).filter(([, v]) => v)),
    ...(python ? { python: version(python, ['--version']) } : {}),
  },
  method: { seconds: SECONDS, conns: CONNS, rounds: ROUNDS, warmup: '2 s per lane', order: 'interleaved rounds', client: `oha -z ${SECONDS}s -c ${CONNS}, keep-alive, on the same machine`, check: 'every lane answered 200 "hello" before measuring', 'tin-serve': 'tin serve as shipped (it logs each request to stdout, sent to /dev/null like every server here)' },
  lanes: Object.fromEntries(servers.map((s) => [s.name, { rps: median(s.rounds.map((r) => r.rps)), p50: median(s.rounds.map((r) => r.p50)), p99: median(s.rounds.map((r) => r.p99)), rssMB: Math.round(s.rss * 10) / 10, non200: s.rounds.reduce((a, r) => a + r.non200, 0), errors: s.rounds.reduce((a, r) => a + r.errors, 0), rounds: s.rounds }])),
}
if (report.lanes['tin-native'] && report.lanes['tin-native-aa']) report.aaControl = Math.round((report.lanes['tin-native-aa'].rps / report.lanes['tin-native'].rps - 1) * 1000) / 1000
const json = JSON.stringify(report, null, 2) + '\n'
const file = args.out ? String(args.out) : join(here, 'results', `http-${report.date.slice(0, 16).replace(':', '')}Z-${report.host}.json`)
mkdirSync(dirname(file), { recursive: true })
writeFileSync(file, json)
console.log(`wrote ${file}`)
if (!args.out) await import('./report-http.mjs').then((m) => m.render(file))
