#!/usr/bin/env node
// The benchmark results (results/*.json, written by the harnesses beside this file) as flat rows, one file per dataset
// of the report: datasets/<name>.json = { rows, meta }. meta carries this script and the harness each came from, so a
// reader can check how a number was made. Run after run-all.sh:  node to-datasets.mjs
import { readFileSync, writeFileSync, mkdirSync, existsSync } from 'node:fs'
import { join, dirname } from 'node:path'
import { fileURLToPath } from 'node:url'

const here = dirname(fileURLToPath(import.meta.url))
const R = process.env.RESULTS ?? join(here, 'results', new Date().toISOString().slice(0, 10)), D = join(here, 'datasets')
mkdirSync(D, { recursive: true })
const me = readFileSync(fileURLToPath(import.meta.url), 'utf8')
const read = (f) => (existsSync(join(R, f)) ? JSON.parse(readFileSync(join(R, f), 'utf8')) : undefined)
const r1 = (x, d = 1) => (x === undefined || x === null || Number.isNaN(x) ? null : Number(x.toFixed(d)))
const out = (name, rows, harness, notes) => {
  writeFileSync(join(D, `${name}.json`), JSON.stringify({ rows, meta: [
    { label: 'to-datasets.mjs', value: me, type: 'code', lang: 'javascript' },
    { label: 'Measured by', value: harness },
    ...(notes ? [{ label: 'Method', value: notes }] : []),
  ] }, null, 1))
  console.log(`${name}: ${rows.length} rows`)
}

// ── what you install, per block ─────────────────────────────────────────────
const fp = read('footprint.json')
if (fp) {
  const rows = []
  for (const [block, b] of Object.entries(fp.install.npm)) if (b.packages !== undefined) rows.push({ stack: 'Node (npm)', block, what: b.what, packages: b.packages, mib: r1(b.MiB), install_scripts: b.installScripts })
  if (fp.install.strands) rows.push({ stack: 'Python (pip)', block: 'agent-strands', what: fp.install.strands.what, packages: fp.install.strands.packages, mib: r1(fp.install.strands.MiB), install_scripts: 0 })
  const t = fp.install.tin
  const tools = Object.values(t['native tools']).reduce((a, b) => a + (b ?? 0), 0)
  rows.push({ stack: 'Tin', block: 'tinc', what: 'the native compiler: every block is in its standard library', packages: 0, mib: r1(t['tinc (native compiler, one file)']?.MiB), install_scripts: 0 })
  rows.push({ stack: 'Tin', block: 'native-tools', what: 'wasm2c, zenoh-c, Mbed TLS, SQLite (for native builds)', packages: 0, mib: r1(tools), install_scripts: 0 })
  rows.push({ stack: 'Tin', block: 'all', what: 'tinc and its native tools', packages: 0, mib: r1((t['tinc (native compiler, one file)']?.MiB ?? 0) + tools), install_scripts: 0 })
  out('install', rows, 'footprint.mjs (npm install --ignore-scripts per block; du -sk)', 'Packages: unique name@version folders under node_modules (or dist-info folders in the venv). Install scripts: packages declaring preinstall, install or postinstall (not run here).')
  const b = []
  for (const [k, v] of Object.entries(fp.build)) b.push({ group: 'build', item: k.replace(/ \(ms\)$/, ''), value: r1(v, 0), unit: 'ms' })
  for (const [k, v] of Object.entries(fp.ship)) if (v !== undefined) b.push({ group: 'ship', item: k.replace(/ \(MiB\)$/, ''), value: r1(v), unit: 'MiB' })
  for (const [k, v] of Object.entries(fp.startup)) if (v !== undefined) b.push({ group: 'startup', item: k.replace(/ \(ms\)$/, ''), value: r1(v), unit: 'ms' })
  for (const [k, v] of Object.entries(fp.grants)) b.push({ group: 'grants', item: k.replace(/ \(ms\)$/, ''), value: r1(v), unit: 'ms' })
  out('build', b, 'footprint.mjs', 'Builds: median of 5 (native: 3). Startup: a program that prints one line, median of 30 starts after 3 warm-ups. Grants: the same native program with and without grants on main.')
}

// ── the same app, door by door ──────────────────────────────────────────────
const dr = read('doors.json')
if (dr) {
  const name = (s) => ({ node: 'Node + Express + ws + AI SDK + MCP SDK', 'tin-native': 'Tin native', 'tin-serve': 'tin serve (Node)', 'node-app on bun (bun build --compile)': 'Same Node app on Bun (compiled)' }[s] ?? s)
  const http = [], ws = [], stacks = []
  for (const [lane, s] of Object.entries(dr.summary)) {
    stacks.push({ stack: name(lane), startup_ms: r1(s.startupMs, 0), idle_mib: r1(s.idleMiB) })
    for (const [door, m] of Object.entries(s.doors)) {
      if (door.startsWith('WS ')) ws.push({ stack: name(lane), test: door, p50_ms: r1(m.p50us !== undefined ? m.p50us / 1000 : m.p50ms, 3), p99_ms: r1(m.p99us !== undefined ? m.p99us / 1000 : m.p99ms, 3), per_sec: r1(m.perSec ?? m.msgsPerSec ?? m.runsPerSec, 0), peak_mib: r1(m.peakMiB) })
      else http.push({ stack: name(lane), door, rps: r1(m.rps, 0), p50_ms: r1(m.p50ms, 2), p99_ms: r1(m.p99ms, 2), ok: r1(m.ok, 4), peak_mib: r1(m.peakMiB) })
    }
  }
  const sz = dr.sizes['app-tin (native executable)']
  out('doors', http, 'doors.mjs (oha with keep-alive, 64 connections; agent doors 16)', `${dr.method.rounds} interleaved rounds of ${dr.method.seconds} s per door; medians. ${dr.method.model}.`)
  out('sockets', ws, 'doors.mjs (a client on the ws package)', 'Round trip: 5000 sequential echoes on one connection. Throughput: 64 connections, 8 messages in flight each. Agent: 300 sequential runs over one socket.')
  out('stacks', stacks.map((s) => ({ ...s, executable_mib: s.stack === 'Tin native' ? r1(sz / 2 ** 20) : null })), 'doors.mjs', 'Startup: spawn to the first 200 on GET /. Idle: RSS of the whole process tree 1 s after start.')
}

// ── the agent loop by itself ────────────────────────────────────────────────
const lp = read('loop.json')
if (lp) out('loop', Object.entries(lp.summary).map(([lane, s]) => ({ lane, per_run_ms: r1(s.perRunMs, 3), runs_per_s: r1(s.runsPerSec1, 0), runs_per_s_16: r1(s.runsPerSecConc, 0), startup_ms: r1(s.startupMs, 0), peak_mib: r1(s.peakMiB) })), 'loop.mjs', `Per run: (T(N=${lp.method.big}) − T(N=${lp.method.small})) / ${lp.method.big - lp.method.small}, median of ${lp.method.reps}. Concurrent: ${lp.method.big * 2} runs, ${lp.method.conc} at a time. ${lp.method.model}.`)

// ── x402 ────────────────────────────────────────────────────────────────────
const xp = read('x402.json')
if (xp) out('x402', [
  { metric: 'One purchase: quote, approve, sign, pay, verify, settle, receipt', lane: 'Tin native', value: r1(xp.purchase.msPerPurchase, 2), unit: 'ms' },
  { metric: 'Paid requests per second (verified and settled)', lane: 'Tin native', value: r1(xp.paidPerSecond.perSec, 0), unit: 'per s' },
  { metric: 'Paid request latency, median', lane: 'Tin native', value: r1(xp.paidPerSecond.p50ms, 2), unit: 'ms' },
  { metric: 'Paid request latency, p99', lane: 'Tin native', value: r1(xp.paidPerSecond.p99ms, 2), unit: 'ms' },
  { metric: 'Sign + recover one EIP-712 authorization', lane: 'Tin native', value: r1(xp.crypto['Tin native (ms per sign + recover)'], 3), unit: 'ms' },
  { metric: 'Sign + recover one EIP-712 authorization', lane: 'tin run', value: r1(xp.crypto['tin run (ms)'], 3), unit: 'ms' },
  { metric: 'Sign + recover one EIP-712 authorization', lane: 'viem on Node', value: r1(xp.crypto['viem on Node (ms)'], 3), unit: 'ms' },
], 'x402.mjs (local facilitator and shop, native)', `Payments: ${xp.paidPerSecond.sent} sent, ${xp.paidPerSecond.paid} paid. Ledger afterwards: buyer ${xp.ledger.buyer}, shop ${xp.ledger.shop}.`)

// ── tasks ───────────────────────────────────────────────────────────────────
const tk = read('tasks.json')
if (tk) {
  const rows = []
  for (const [kind, lanes] of Object.entries(tk.results)) for (const [lane, v] of Object.entries(lanes)) rows.push({ kind, n: tk.kinds[kind], lane, ms: r1(v.ms, 1), peak_mib: r1(v.peakMiB) })
  out('tasks', rows, 'tasks.mjs', 'Whole process, median of 7, minus the same process with N = 1.')
}

// ── mesh (bench/mesh/server.mjs prints JSON) ────────────────────────────────
const ms = read('mesh.json')
if (ms) {
  const what = { none: 'HTTP request, no mesh call', put: 'publish (to the server\'s mesh process)', ask: 'ask a peer, through a native server', ask_4_at_a_time: 'ask, 4 at a time', direct: 'ask from a program\'s own session (the floor)', cold: 'a new session\'s first answer (cold)', estop: 'e-stop to the device', estop_with_8_waiting: 'e-stop with 8 requests waiting' }
  out('mesh', Object.entries(what).filter(([k]) => ms[k]).map(([k, w]) => ({ path: w, n: ms[k].n, p50_ms: r1(ms[k].p50_ms, 3), p90_ms: r1(ms[k].p90_ms, 3), p99_ms: r1(ms[k].p99_ms, 3), per_s: ms[k].per_s ?? null })), 'bench/mesh/server.mjs 1000 (Tin repository)', ms.path)
}

// ── HTTP hello across languages (bench/http.mjs) ────────────────────────────
const hp = read('http.json')
if (hp) {
  const lanes = hp.lanes ?? hp.results ?? hp.summary
  const NAME = { 'tin-native': 'Tin native (worker pool)', 'tin-wasi': 'Tin on wasmtime serve', 'tin-serve': 'tin serve (Node)', go: 'Go net/http', node: 'Node node:http', bun: 'Bun.serve', deno: 'Deno.serve', python: 'Python http.server' }
  const rows = Object.entries(lanes).map(([lane, v]) => ({ lane: NAME[lane] ?? lane, rps: r1(v.rps, 0), p50_ms: r1(v.p50, 3), p99_ms: r1(v.p99, 3), rss_mib: r1(v.rssMB), errors: v.errors + v.non200 }))
  out('http_hello', rows, 'bench/http.mjs (Tin repository)', 'GET / → "hello" on each language\'s own server; oha, keep-alive, 64 connections, 3 interleaved rounds of 10 s.')
}

// ── the language underneath (bench/run.mjs in the Tin repository: bench/results/latest.json) ────────────────
const REPO = process.env.REPO ?? join(here, '../..')
const lb = existsSync(join(REPO, 'bench/results/latest.json')) ? JSON.parse(readFileSync(join(REPO, 'bench/results/latest.json'), 'utf8')) : undefined
if (lb) {
  const NAME = { 'tin-native': 'Tin native', tin: 'tin run (Node)', 'tin-wasi': 'Tin on wasmtime (WASI)', c: 'C', rust: 'Rust', 'rust-checked': 'Rust, overflow checks', zig: 'Zig', go: 'Go', bun: 'Bun', deno: 'Deno', js: 'Node', python: 'Python' }
  const programs = lb.programs.filter((p) => p.name !== 'hello' && p.name !== 'agent' && p.run.c)
  const per = [], geo = []
  for (const [k, name] of Object.entries(NAME)) {
    const ratios = programs.filter((p) => p.run[k]).map((p) => { const r = p.run[k].median / p.run.c.median; per.push({ program: p.name, language: name, ms: p.run[k].median, vs_c: r1(r, 3) }); return r })
    if (ratios.length) geo.push({ language: name, vs_c: r1(Math.exp(ratios.reduce((a, r) => a + Math.log(r), 0) / ratios.length), 3), programs: ratios.length })
  }
  geo.sort((a, b) => a.vs_c - b.vs_c)
  const method = `${lb.method.runs} runs after ${lb.method.warmup} warm-up, interleaved; whole-process wall time; geometric mean over the ${programs.length} programs C has (hello and agent left out). ${lb.machine.cpu}, ${lb.date}.`
  out('lang_geo', geo, 'bench/run.mjs (Tin repository), bench/results/latest.json', method)
  out('lang', per, 'bench/run.mjs (Tin repository), bench/results/latest.json', method)
}
