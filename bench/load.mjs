#!/usr/bin/env node
// Sustained concurrent load on a Tin server: `tin serve` (started here, RSS sampled) or any URL (a tin.ad deployment).
//   node bench/load.mjs                         tin serve bench/load/app.tin, 60 s, 64 then 256 connections
//   node bench/load.mjs --url https://x.tin.ad  a live deployment (no RSS; 429s are the platform's limit, counted apart)
//   --seconds 60 --conns 64,256 --json out.json
// The mix (bench/load/app.tin): GET /ok (CPU work, body checked) 60%, GET /big (20k-element array) 15%,
// GET /boom (an out-of-bounds panic → 500) 10%, POST /agents/Echo SSE with the mock model 15% (reply checked
// against the prompt, so a crossed stream is an error). Isolation holds when every /ok, /big and SSE answer is right
// while /boom panics around them. Prints one JSON summary per connection count.
import { spawn, execFileSync } from 'node:child_process'
import { writeFileSync } from 'node:fs'
import { fileURLToPath } from 'node:url'
import { dirname, join } from 'node:path'
import http from 'node:http'
import https from 'node:https'

const arg = (k, d) => { const i = process.argv.indexOf(`--${k}`); return i > 0 ? process.argv[i + 1] : d }
const SECONDS = Number(arg('seconds', 60))
const CONNS = String(arg('conns', '64,256')).split(',').map(Number)
const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..')
let base = arg('url')
let child
if (!base) {
  // port 0: the OS picks a free one; tin serve prints it
  child = spawn(process.execPath, [join(ROOT, 'bin/tin'), 'serve', join(ROOT, 'bench/load/app.tin'), '--port', '0'], { stdio: ['ignore', 'pipe', 'inherit'] })
  base = await new Promise((ok, no) => { child.stdout.on('data', (d) => { const m = /on (http:\/\/[^\s]+)/.exec(String(d)); if (m) ok(m[1]) }); child.on('exit', no) })
}
const u = new URL(base)
const lib = u.protocol === 'https:' ? https : http
const rss = () => { try { return Number(execFileSync('ps', ['-o', 'rss=', '-p', String(child.pid)], { encoding: 'utf8' }).trim()) * 1024 } catch { return 0 } }

function request(method, path, body, headers = {}) {
  return new Promise((ok) => {
    const t0 = performance.now()
    const r = lib.request({ host: u.hostname, port: u.port || (u.protocol === 'https:' ? 443 : 80), method, path, agent, headers: body ? { 'content-type': 'application/json', 'content-length': Buffer.byteLength(body), ...headers } : headers }, (res) => {
      let data = ''
      res.setEncoding('utf8')
      res.on('data', (c) => (data += c))
      res.on('end', () => ok({ status: res.statusCode, body: data, ms: performance.now() - t0 }))
      res.on('error', (e) => ok({ status: 0, body: String(e), ms: performance.now() - t0 }))
    })
    r.on('error', (e) => ok({ status: 0, body: String(e.code ?? e), ms: performance.now() - t0 }))
    r.setTimeout(30000, () => r.destroy(new Error('timeout')))
    if (body) r.write(body)
    r.end()
  })
}

let agent
const pick = () => { const x = Math.random(); return x < 0.6 ? 'ok' : x < 0.75 ? 'big' : x < 0.85 ? 'boom' : 'sse' }
async function one(kind, n) {
  if (kind === 'sse') {
    const prompt = `p${n}-${Math.random().toString(36).slice(2, 8)}`
    const r = await request('POST', '/agents/Echo', JSON.stringify({ prompt }), { accept: 'text/event-stream' })
    return { ...r, good: r.status === 200 && r.body.includes(`"text":"mock: ${prompt}"`) && r.body.includes('event: done') }
  }
  const r = await request('GET', `/${kind}`)
  const good = kind === 'ok' ? r.status === 200 && r.body === 'ok 2997' : kind === 'big' ? r.status === 200 && r.body === 'big 20000' : r.status === 500 && /out of bounds/.test(r.body)
  return { ...r, good }
}

const pct = (xs, p) => { if (!xs.length) return null; const s = [...xs].sort((a, b) => a - b); return +s[Math.min(s.length - 1, Math.floor((p / 100) * s.length))].toFixed(1) }
const results = []
for (const conns of CONNS) {
  agent = new lib.Agent({ keepAlive: true, maxSockets: conns })
  const by = {}
  let n = 0, limited = 0
  const rssSamples = []
  const end = Date.now() + SECONDS * 1000
  const sampler = child && setInterval(() => rssSamples.push(rss()), 1000)
  await Promise.all(Array.from({ length: conns }, async () => {
    while (Date.now() < end) {
      const kind = pick()
      const r = await one(kind, n++)
      if (r.status === 429) { limited++; await new Promise((s) => setTimeout(s, 250)); continue }
      const b = (by[kind] ??= { n: 0, bad: 0, ms: [], badSamples: [] })
      b.n++; b.ms.push(r.ms)
      if (!r.good) { b.bad++; if (b.badSamples.length < 3) b.badSamples.push(`${r.status} ${r.body.slice(0, 120)}`) }
    }
  }))
  if (sampler) clearInterval(sampler)
  agent.destroy()
  const all = Object.values(by).flatMap((b) => b.ms)
  const total = Object.values(by).reduce((s, b) => s + b.n, 0)
  const bad = Object.values(by).reduce((s, b) => s + b.bad, 0)
  const mb = (x) => +(x / 1048576).toFixed(1)
  const q = Math.max(1, Math.floor(rssSamples.length / 4))
  const out = {
    target: child ? 'tin serve bench/load/app.tin' : base, conns, seconds: SECONDS, requests: total, rps: +(total / SECONDS).toFixed(0), wrong: bad, errorRate: total ? +(bad / total).toFixed(5) : null, limited429: limited,
    p50ms: pct(all, 50), p99ms: pct(all, 99),
    routes: Object.fromEntries(Object.entries(by).map(([k, b]) => [k, { n: b.n, wrong: b.bad, p50ms: pct(b.ms, 50), p99ms: pct(b.ms, 99), ...(b.badSamples.length ? { badSamples: b.badSamples } : {}) }])),
    ...(rssSamples.length ? { rssMB: { first: mb(rssSamples[0]), firstQuarterMax: mb(Math.max(...rssSamples.slice(0, q))), lastQuarterMax: mb(Math.max(...rssSamples.slice(-q))), max: mb(Math.max(...rssSamples)) } } : {}),
  }
  results.push(out)
  console.log(JSON.stringify(out))
}
child?.kill()
if (arg('json')) writeFileSync(arg('json'), JSON.stringify({ when: new Date().toISOString(), node: process.version, results }, null, 2) + '\n')
