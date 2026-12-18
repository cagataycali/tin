#!/usr/bin/env node
// The agent loop by itself: N runs of "what time is it in Paris" (a model call, a tool call, a second model call)
// against mock-model.mjs over HTTP, in Tin (native and `tin run`), the AI SDK, the OpenAI Agents SDK, Strands Agents
// (Python) and a loop written by hand on fetch.
//   node loop.mjs [--reps=3] [--big=2000] [--small=200] [--conc=16] [--only=...] [--out=file.json]
// Per run: (wall time of N=big − wall time of N=small) / (big − small), so process startup and imports cancel out.
// Startup: the wall time of N=0. Concurrent: N=big*2 runs, conc at a time, as runs per second. Memory: peak RSS of the
// N=big process (/usr/bin/time -l). Every process prints how many answers were right; a lane with a wrong count fails.
// Repetitions are interleaved (rep 1 of every lane, then rep 2...); medians are reported.
import { spawn, execFileSync } from 'node:child_process'
import { writeFileSync } from 'node:fs'
import { join, dirname } from 'node:path'
import { fileURLToPath } from 'node:url'
import { cpus, loadavg } from 'node:os'

const here = dirname(fileURLToPath(import.meta.url))
const args = Object.fromEntries(process.argv.slice(2).map((a) => a.replace(/^--/, '').split('=')).map(([k, v]) => [k, v ?? true]))
const REPS = Number(args.reps ?? 3), BIG = Number(args.big ?? 2000), SMALL = Number(args.small ?? 200), CONC = Number(args.conc ?? 16)
const TIN = process.env.TIN ?? join(here, '../../bin/tin')
const PY = process.env.STRANDS_PY ?? join(here, 'stack/py/bin/python')
const median = (xs) => { const s = [...xs].sort((a, b) => a - b); return s[s.length >> 1] }

const MODEL_PORT = 18990
const model = spawn(process.execPath, [join(here, 'mock-model.mjs'), String(MODEL_PORT)], { stdio: ['ignore', 'ignore', 'pipe'] })
await new Promise((r) => model.stderr.once('data', r))
process.on('exit', () => model.kill())
const base = { ...process.env, OPENAI_BASE_URL: `http://127.0.0.1:${MODEL_PORT}/v1`, OPENAI_API_KEY: 'mock' }

const LANES = {
  'tin-native': [join(here, 'loop/loop-tin'), []],
  'tin-run': [TIN, ['run', join(here, 'loop/loop.tin')]],
  'ai-sdk': [process.execPath, [join(here, 'node/ai-sdk.mjs')]],
  'openai-agents-sdk': [process.execPath, [join(here, 'node/agents-sdk.mjs')]],
  'strands (python)': [PY, [join(here, 'loop/strands_loop.py')]],
  'fetch by hand': [process.execPath, [join(here, 'node/fetch-loop.mjs')]],
}
const lanes = Object.entries(LANES).filter(([n]) => !args.only || String(args.only).split(',').includes(n))

// one timed process: wall ms, peak RSS MiB, and the count it printed
const once = (cmd, a, n, c) => new Promise((resolve, reject) => {
  const t0 = performance.now()
  const p = spawn('/usr/bin/time', ['-l', cmd, ...a], { env: { ...base, N: String(n), C: String(c) }, stdio: ['ignore', 'pipe', 'pipe'] })
  let out = '', err = ''
  p.stdout.on('data', (d) => (out += d))
  p.stderr.on('data', (d) => (err += d))
  p.on('exit', (code) => {
    const ms = performance.now() - t0
    const right = Number(out.trim().split('\n').at(-1))
    const rss = Number(/(\d+)\s+maximum resident set size/.exec(err)?.[1] ?? 0) / 2 ** 20
    if (code !== 0 || right !== n) reject(new Error(`${cmd} N=${n} C=${c}: exit ${code}, printed ${out.trim().slice(-80)} ${err.slice(-300)}`))
    else resolve({ ms, rss })
  })
})

const raw = {}
for (let rep = 0; rep < REPS; rep++) {
  for (const [name, [cmd, a]] of lanes) {
    const r = (raw[name] ??= { start: [], small: [], big: [], conc: [], rss: [] })
    r.start.push((await once(cmd, a, 0, 1)).ms)
    r.small.push((await once(cmd, a, SMALL, 1)).ms)
    const b = await once(cmd, a, BIG, 1)
    r.big.push(b.ms), r.rss.push(b.rss)
    r.conc.push((await once(cmd, a, BIG * 2, CONC)).ms)
    console.error(`rep ${rep + 1}: ${name}: per run ${((b.ms - r.small.at(-1)) / (BIG - SMALL)).toFixed(3)} ms, ${((BIG * 2) / (r.conc.at(-1) / 1000)).toFixed(0)} runs/s at ${CONC}`)
  }
}
const summary = Object.fromEntries(Object.entries(raw).map(([name, r]) => {
  const per = r.big.map((b, i) => (b - r.small[i]) / (BIG - SMALL))
  return [name, { perRunMs: median(per), runsPerSec1: 1000 / median(per), runsPerSecConc: (BIG * 2) / (median(r.conc) / 1000), startupMs: median(r.start), peakMiB: median(r.rss) }]
}))
const out = {
  date: new Date().toISOString(), machine: { cpu: cpus()[0].model, cores: cpus().length }, load: loadavg()[0],
  method: { reps: REPS, big: BIG, small: SMALL, conc: CONC, model: 'mock-model.mjs over HTTP (answers at once)' },
  versions: { node: process.version, tin: execFileSync(TIN, ['--version'], { encoding: 'utf8' }).trim(), python: execFileSync(PY, ['--version'], { encoding: 'utf8' }).trim() },
  summary, raw,
}
writeFileSync(args.out ?? join(here, 'loop.json'), JSON.stringify(out, null, 2))
console.log(JSON.stringify(summary, null, 1))

process.exit(0)
