#!/usr/bin/env node
// The same app on two stacks, door by door: app.tin (Tin native, and `tin serve` on Node) against node/app.mjs
// (Express + ws + the AI SDK + zod + the MCP SDK). One mock model (mock-model.mjs) answers every agent at once, so an
// agent door measures the runtime around the model, not the model.
//   node doors.mjs [--seconds=8] [--rounds=3] [--conns=64] [--only=node,tin-native] [--out=file.json]
// Method: every server starts once and stays up; each door is checked (status and body) before it is measured; then
// `rounds` interleaved rounds (round 1 of every lane, then round 2...). HTTP doors: `oha -z <seconds>` with keep-alive.
// WebSocket doors: a client on the ws package, the same for every server. Memory: the RSS of the server's whole process
// tree (a native server is a supervisor, workers and an acceptor), sampled every 100 ms; idle after start, and the peak
// under each door. Startup: spawn → the first 200 on GET /. Client and servers share the machine: a relative comparison.
import { spawn, spawnSync, execFileSync } from 'node:child_process'
import { writeFileSync, existsSync, statSync } from 'node:fs'
import { join, dirname } from 'node:path'
import { fileURLToPath } from 'node:url'
import { cpus, totalmem, loadavg } from 'node:os'
import { createRequire } from 'node:module'

const here = dirname(fileURLToPath(import.meta.url))
const args = Object.fromEntries(process.argv.slice(2).map((a) => a.replace(/^--/, '').split('=')).map(([k, v]) => [k, v ?? true]))
const SECONDS = Number(args.seconds ?? 8), ROUNDS = Number(args.rounds ?? 3), CONNS = Number(args.conns ?? 64)
const TIN = process.env.TIN ?? join(here, '../../bin/tin')
const WebSocket = createRequire(join(here, 'node/package.json'))('ws')
const sleep = (ms) => new Promise((r) => setTimeout(r, ms))
const median = (xs) => { const s = [...xs].sort((a, b) => a - b); return s[s.length >> 1] }
const pct = (xs, p) => { const s = [...xs].sort((a, b) => a - b); return s[Math.min(s.length - 1, Math.floor(s.length * p))] }

// ── the model ───────────────────────────────────────────────────────────────
const MODEL_PORT = 18950
const model = spawn(process.execPath, [join(here, 'mock-model.mjs'), String(MODEL_PORT)], { stdio: ['ignore', 'ignore', 'pipe'] })
await new Promise((r) => model.stderr.once('data', r))
const env = { ...process.env, OPENAI_BASE_URL: `http://127.0.0.1:${MODEL_PORT}/v1`, OPENAI_API_KEY: 'mock', TIN_APPROVE: '' }

// ── the lanes ───────────────────────────────────────────────────────────────
const LANES = {
  node: { port: 18951, cmd: [process.execPath, [join(here, 'node/app.mjs')]], env: { PORT: '18951' }, mcpTool: true },
  'tin-native': { port: 18952, cmd: [join(here, 'app-tin'), ['--port', '18952']], env: {}, mcpTool: true },
  'tin-serve': { port: 18953, cmd: [TIN, ['serve', join(here, 'app.tin'), '--port', '18953']], env: {}, mcpTool: true },
  'node-app on bun (bun build --compile)': { port: 18954, cmd: [join(here, 'node/app-bun'), []], env: { PORT: '18954' }, mcpTool: true },
}
const lanes = Object.entries(LANES).filter(([n]) => !args.only || String(args.only).split(',').includes(n))

const tree = (pid) => {
  const all = execFileSync('ps', ['-axo', 'pid=,ppid=,rss='], { encoding: 'utf8' }).trim().split('\n').map((l) => l.trim().split(/\s+/).map(Number))
  const kids = new Map()
  for (const [p, pp] of all) kids.set(pp, [...(kids.get(pp) ?? []), p])
  const rss = new Map(all.map(([p, , r]) => [p, r]))
  let total = 0
  const walk = (p) => { total += rss.get(p) ?? 0; for (const k of kids.get(p) ?? []) walk(k) }
  walk(pid)
  return total / 1024  // MiB
}
const sampler = (pid) => {
  let peak = 0, stop = false
  const loop = async () => { while (!stop) { try { peak = Math.max(peak, tree(pid)) } catch {} await sleep(100) } }
  loop()
  return () => ((stop = true), peak)
}

const started = {}
const cleanup = () => { for (const s of Object.values(started)) try { s.proc.kill('SIGTERM') } catch {} ; try { model.kill() } catch {} }
process.on('exit', cleanup)
process.on('uncaughtException', (e) => { console.error(e); cleanup(); process.exit(1) })
for (const [name, l] of lanes) {
  try { await fetch(`http://127.0.0.1:${l.port}/`); throw new Error(`port ${l.port} is already taken`) } catch (e) { if (String(e.message).includes('already taken')) throw e }
  const t0 = performance.now()
  const p = spawn(l.cmd[0], l.cmd[1], { env: { ...env, ...l.env }, stdio: ['ignore', 'ignore', 'pipe'] })
  let log = ''
  p.stderr.on('data', (d) => (log += d))
  let ok = false
  for (let i = 0; i < 4000 && !ok; i++) {
    try { ok = (await fetch(`http://127.0.0.1:${l.port}/`)).status === 200 } catch { await sleep(5) }
  }
  if (!ok) throw new Error(`${name} did not start: ${log}`)
  const startupMs = performance.now() - t0
  await sleep(1000)
  started[name] = { proc: p, startupMs, idleMiB: tree(p.pid) }
  console.error(`${name}: up in ${startupMs.toFixed(0)} ms, ${started[name].idleMiB.toFixed(1)} MiB idle`)
}

// ── the doors ───────────────────────────────────────────────────────────────
const mcpBody = (name, a) => JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name, arguments: a } })
const MCP_H = ['-H', 'content-type: application/json', '-H', 'accept: application/json, text/event-stream']
const HTTP_DOORS = [
  { door: 'GET /', path: '/', check: (t) => t === 'hello' || t === 'hello from tin' },
  { door: 'GET /hello/:name', path: '/hello/ada', check: (t) => t === 'hi ada' },
  { door: 'GET /json', path: '/json', check: (t) => JSON.parse(t).n === 42 },
  { door: 'POST /agents/Helper (agent: 2 model calls + 1 tool)', path: '/agents/Helper', method: 'POST', body: '{"prompt":"what time is it in Paris"}', headers: ['-H', 'content-type: application/json'], conns: 16, check: (t) => JSON.parse(t).text === 'It is 12:00 in Paris.' },
  { door: 'MCP tools/call Helper (the agent as a tool)', path: '/mcp', method: 'POST', body: mcpBody('Helper', { prompt: 'time in Lima' }), headers: MCP_H, conns: 16, check: (t) => t.includes('It is 12:00 in Lima.') },
  { door: 'MCP tools/call clock (a plain tool)', path: '/mcp', method: 'POST', body: mcpBody('clock', { city: 'Rome' }), headers: MCP_H, needs: 'mcpTool', check: (t) => t.includes('12:00 in Rome') },
]
const ohaRun = (l, d) => {
  const url = `http://127.0.0.1:${l.port}${d.path}`
  const a = ['-z', `${SECONDS}s`, '-c', String(d.conns ?? CONNS), '--no-tui', '--output-format', 'json', ...(d.method ? ['-m', d.method] : []), ...(d.headers ?? []), ...(d.body ? ['-d', d.body] : []), url]
  const r = spawnSync('oha', a, { encoding: 'utf8', maxBuffer: 1 << 26 })
  const j = JSON.parse(r.stdout)
  const codes = j.statusCodeDistribution ?? {}
  const total = Object.values(codes).reduce((x, y) => x + y, 0)
  return { rps: j.summary.requestsPerSec, p50ms: j.latencyPercentiles.p50 * 1000, p99ms: j.latencyPercentiles.p99 * 1000, ok: (codes['200'] ?? 0) / Math.max(1, total), errors: j.errorDistribution ?? {} }
}
const check = async (l, d) => {
  const r = await fetch(`http://127.0.0.1:${l.port}${d.path}`, { method: d.method ?? 'GET', body: d.body, headers: Object.fromEntries((d.headers ?? []).filter((_, i) => i % 2).map((h) => h.split(': '))) })
  const t = await r.text()
  if (r.status !== 200 || !d.check(t)) throw new Error(`${d.door}: ${r.status} ${t.slice(0, 200)}`)
}

// WebSocket doors: echo round trips on one connection; echo throughput on 64; the agent over a socket
const wsOpen = (url) => new Promise((res, rej) => { const w = new WebSocket(url); w.once('open', () => res(w)); w.once('error', rej) })
const wsEchoRtt = async (port, n = 5000) => {
  const w = await wsOpen(`ws://127.0.0.1:${port}/echo`)
  const lat = []
  for (let i = 0; i < n; i++) {
    const t0 = process.hrtime.bigint()
    await new Promise((r) => { w.once('message', (m) => { if (String(m) !== `m${i}`) throw new Error(`echo: ${m}`); r() }); w.send(`m${i}`) })
    lat.push(Number(process.hrtime.bigint() - t0) / 1e3)
  }
  w.close()
  return { p50us: median(lat), p99us: pct(lat, 0.99), perSec: 1e6 / (lat.reduce((a, b) => a + b, 0) / n) }
}
const wsEchoThroughput = async (port, conns = 64, ms = SECONDS * 1000) => {
  const socks = await Promise.all(Array.from({ length: conns }, () => wsOpen(`ws://127.0.0.1:${port}/echo`)))
  let count = 0, live = true
  const end = Date.now() + ms
  await Promise.all(socks.map((w) => new Promise((r) => {
    const pipeline = 8  // messages in flight per connection
    let out = 0
    const pump = () => { while (live && out < pipeline) { w.send('x'.repeat(32)); out++ } }
    w.on('message', () => { count++; out--; if (Date.now() > end) { live = false; if (out === 0) r() } else pump() })
    pump()
  })))
  socks.forEach((w) => w.close())
  return { msgsPerSec: count / (ms / 1000) }
}
const wsChat = async (port, n = 300) => {
  const w = await wsOpen(`ws://127.0.0.1:${port}/chat`)
  const lat = []
  for (let i = 0; i < n; i++) {
    const t0 = process.hrtime.bigint()
    const got = await new Promise((r) => { const on = (m) => { const s = String(m); if (s.includes('It is')) { w.off('message', on); r(s) } }; w.on('message', on); w.send('what time is it in Oslo') })
    if (!got.includes('12:00 in Oslo')) throw new Error(`chat: ${got}`)
    lat.push(Number(process.hrtime.bigint() - t0) / 1e3)
  }
  w.close()
  return { p50ms: median(lat) / 1000, p99ms: pct(lat, 0.99) / 1000, runsPerSec: 1e6 / (lat.reduce((a, b) => a + b, 0) / n) }
}

// one probe of the chat socket per lane, to see what a reply looks like before measuring
for (const [name, l] of lanes) {
  for (const d of HTTP_DOORS) if (!d.needs || l[d.needs]) await check(l, d)
  await wsEchoRtt(l.port, 10)
  await wsChat(l.port, 2)
}

const results = {}
for (let round = 0; round < ROUNDS; round++) {
  for (const [name, l] of lanes) {
    const r = (results[name] ??= {})
    for (const d of HTTP_DOORS) {
      if (d.needs && !l[d.needs]) continue
      const stop = sampler(started[name].proc.pid)
      const m = ohaRun(l, d)
      ;(r[d.door] ??= []).push({ ...m, peakMiB: stop() })
    }
    let stop = sampler(started[name].proc.pid)
    ;(r['WS /echo round trip (1 connection)'] ??= []).push({ ...(await wsEchoRtt(l.port)), peakMiB: stop() })
    stop = sampler(started[name].proc.pid)
    ;(r['WS /echo throughput (64 connections)'] ??= []).push({ ...(await wsEchoThroughput(l.port)), peakMiB: stop() })
    stop = sampler(started[name].proc.pid)
    ;(r['WS /chat (the agent over a socket)'] ??= []).push({ ...(await wsChat(l.port)), peakMiB: stop() })
    console.error(`round ${round + 1}: ${name} done`)
  }
}

// median per metric over the rounds
const summary = {}
for (const [name, doors] of Object.entries(results)) {
  summary[name] = { startupMs: started[name].startupMs, idleMiB: started[name].idleMiB, doors: {} }
  for (const [door, runs] of Object.entries(doors)) {
    const keys = Object.keys(runs[0]).filter((k) => typeof runs[0][k] === 'number')
    summary[name].doors[door] = Object.fromEntries(keys.map((k) => [k, median(runs.map((x) => x[k]))]))
    summary[name].doors[door].rounds = runs.length
  }
}
const out = {
  date: new Date().toISOString(), machine: { cpu: cpus()[0].model, cores: cpus().length, memoryGB: Math.round(totalmem() / 2 ** 30) }, load: loadavg()[0],
  method: { seconds: SECONDS, rounds: ROUNDS, conns: CONNS, agentConns: 16, model: 'mock-model.mjs: OpenAI Chat Completions, answers at once' },
  versions: { node: process.version, tin: execFileSync(TIN, ['--version'], { encoding: 'utf8' }).trim(), oha: execFileSync('oha', ['--version'], { encoding: 'utf8' }).trim() },
  sizes: { 'app-tin (native executable)': statSync(join(here, 'app-tin')).size },
  summary, raw: results,
}
writeFileSync(args.out ?? join(here, 'doors.json'), JSON.stringify(out, null, 2))
for (const [, s] of Object.entries(started)) s.proc.kill('SIGTERM')
model.kill()
console.log(JSON.stringify(summary, null, 1))
