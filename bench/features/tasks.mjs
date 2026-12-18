#!/usr/bin/env node
// Tasks: N at once in Tin (spawn / await) and Node (Promise.all), native and `tin run`.
//   none    N tasks that return their number: what a task costs (N = 4000; Tin native holds 4096 at once)
//   sleep   N tasks that each sleep 10 ms: all should end together, ~10 ms after the last starts
//   fetch   100 GETs at once to a local server (more than 128 at once overflows macOS's listen queue, for any client)
// Time: whole process, median of 7, minus the same process with N = 1 (startup and imports). Memory: peak RSS.
//   node tasks.mjs [--out=file.json]
import { spawn, spawnSync, execFileSync } from 'node:child_process'
import { writeFileSync } from 'node:fs'
import { join, dirname } from 'node:path'
import { fileURLToPath } from 'node:url'
import { homedir } from 'node:os'

const here = dirname(fileURLToPath(import.meta.url))
const args = Object.fromEntries(process.argv.slice(2).map((a) => a.replace(/^--/, '').split('=')).map(([k, v]) => [k, v ?? true]))
const TIN = process.env.TIN ?? join(here, '../../bin/tin')
const median = (xs) => { const s = [...xs].sort((a, b) => a - b); return s[s.length >> 1] }
const ok = spawn(process.execPath, [join(here, 'tasks/okserver.mjs'), '18611'], { stdio: ['ignore', 'ignore', 'pipe'] })
await new Promise((r) => ok.stderr.once('data', r))
process.on('exit', () => ok.kill())
const URL_ = 'http://127.0.0.1:18611/'
const lanes = { 'Tin native': [join(here, 'tasks/tasks-tin'), []], 'tin run': [TIN, ['run', join(here, 'tasks/tasks.tin')]], 'Node': [process.execPath, [join(here, 'tasks/tasks-node.mjs')]] }
const kinds = { none: 4000, sleep: 4000, fetch: 100 }
const run = (cmd, a, kind, n) => {
  const t0 = performance.now()
  const r = spawnSync('/usr/bin/time', ['-l', cmd, ...a], { env: { ...process.env, N: String(n), KIND: kind, URL: URL_ }, encoding: 'utf8' })
  const ms = performance.now() - t0
  const want = (n * (n - 1)) / 2
  if (Number(r.stdout.trim()) !== want) throw new Error(`${cmd} ${kind} N=${n}: printed ${r.stdout.trim()} ${r.stderr.slice(-300)}`)
  return { ms, rss: Number(/(\d+)\s+maximum resident set size/.exec(r.stderr)?.[1] ?? 0) / 2 ** 20 }
}
const out = { date: new Date().toISOString(), tin: execFileSync(TIN, ['--version'], { encoding: 'utf8' }).trim(), node: process.version, kinds, results: {} }
for (const [kind, n] of Object.entries(kinds)) {
  for (const [lane, [cmd, a]] of Object.entries(lanes)) {
    const base = [], full = [], rss = []
    for (let i = 0; i < 7; i++) { base.push(run(cmd, a, kind, 1).ms); const f = run(cmd, a, kind, n); full.push(f.ms); rss.push(f.rss) }
    ;(out.results[kind] ??= {})[lane] = { ms: median(full) - median(base), peakMiB: median(rss) }
  }
}
writeFileSync(args.out ?? join(here, 'tasks.json'), JSON.stringify(out, null, 2))
console.log(JSON.stringify(out.results, null, 1))

process.exit(0)
