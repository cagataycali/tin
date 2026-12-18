// TechEmpower-style HTTP tests (plaintext, json, single-query db) on Tin native, Tin serve, Node and Python.
//   node bench/http/tfb/run.mjs [--requests=20000] [--conns=32] [--rounds=3] [--max-load=8] [--only=tin-native,node]
// The load client is ApacheBench (`ab`, ships with macOS); oha and wrk were not installed where this was
// written. ab opens a new connection per request (its keep-alive is HTTP/1.0 style, which these servers do not
// answer), so these numbers include connection setup: they are a relative comparison on one machine where client
// and servers share the CPU, not TechEmpower capacity figures. db reads SQLite (one 10,000-row World table), not
// TechEmpower's PostgreSQL. Tin's handlers keep no state between requests, so the Tin db handler opens world.db
// on every request; Node keeps one connection, Python one per server thread.
import { spawn, spawnSync } from 'node:child_process'
import { mkdtempSync, copyFileSync, writeFileSync, mkdirSync, rmSync } from 'node:fs'
import { join, dirname } from 'node:path'
import { tmpdir, loadavg, cpus, platform, release, arch } from 'node:os'
import { fileURLToPath } from 'node:url'
import { machineLabel } from '../../machine.mjs'

const here = dirname(fileURLToPath(import.meta.url))
const root = join(here, '..', '..', '..')
const args = Object.fromEntries(process.argv.slice(2).map((a) => a.replace(/^--/, '').split('=')).map(([k, v]) => [k, v ?? true]))
const REQUESTS = Number(args.requests ?? 20000), CONNS = Number(args.conns ?? 32), ROUNDS = Number(args.rounds ?? 3)
const MAX_LOAD = Number(args['max-load'] ?? 8)
const python = process.env.PYTHON ?? 'python3'
const work = mkdtempSync(join(tmpdir(), 'tin-tfb-'))
for (const f of ['server.tin', 'server.mjs', 'server.py']) copyFileSync(join(here, f), join(work, f))
spawnSync(python, [join(here, 'make-db.py'), join(work, 'world.db')])
const built = spawnSync(join(root, 'bin', 'tin'), ['build', '--native', 'server.tin', '-o', 'tin-server'], { cwd: work, encoding: 'utf8' })
const LANES = [
  ['tin-native', built.status === 0 && [join(work, 'tin-server'), []]],
  ['tin-serve', [join(root, 'bin', 'tin'), ['serve', 'server.tin', '--port', '$PORT']]],
  ['node', [process.execPath, ['--no-warnings', 'server.mjs', '$PORT']]],
  ['python', [python, ['server.py', '$PORT']]],
].filter(([name, cmd]) => cmd && (!args.only || String(args.only).split(',').includes(name)))
const TESTS = { plaintext: (b) => b === 'Hello, World!', json: (b) => JSON.parse(b).message === 'Hello, World!', db: (b) => { const j = JSON.parse(b); return j.id >= 1 && j.id <= 10000 && Number.isInteger(j.randomNumber) } }
const sleep = (ms) => new Promise((r) => setTimeout(r, ms))

const servers = {}
let port = 18080
for (const [name, [cmd, a]] of LANES) {
  const p = port++
  const child = spawn(cmd, a.map((x) => x.replace('$PORT', String(p))), { cwd: work, env: { ...process.env, PORT: String(p) }, stdio: 'ignore' })
  servers[name] = { child, p }
}
await sleep(3000)
const results = {}
try {
  // every lane must answer every test correctly before anything is measured
  for (const [name, { p }] of Object.entries(servers)) {
    for (const [t, valid] of Object.entries(TESTS)) {
      const r = await fetch(`http://127.0.0.1:${p}/${t}`).then(async (r) => [r.status, await r.text()]).catch((e) => [0, String(e)])
      let good = false
      try { good = r[0] === 200 && valid(r[1]) } catch {}
      if (!good) { console.error(`${name} /${t}: ${r[0]} ${r[1].slice(0, 120)} — not measured`); (servers[name].skip ??= new Set()).add(t) }
    }
  }
  for (let round = 0; round < ROUNDS; round++) {
    for (const t of Object.keys(TESTS)) {
      for (const [name, s] of Object.entries(servers)) {
        if (s.skip?.has(t)) continue
        while (loadavg()[0] > MAX_LOAD) await sleep(15000)
        const load = Math.round(loadavg()[0] * 10) / 10
        const out = spawnSync('ab', ['-q', '-n', String(REQUESTS), '-c', String(CONNS), `http://127.0.0.1:${s.p}/${t}`], { encoding: 'utf8' }).stdout ?? ''
        const rps = Number(/Requests per second:\s+([\d.]+)/.exec(out)?.[1] ?? 0)
        // ab counts a body whose length differs from the first one as "failed (Length)"; db bodies vary, so those are not errors
        const failedAll = Number(/Failed requests:\s+(\d+)/.exec(out)?.[1] ?? -1)
        const lengthOnly = Number(/Length: (\d+)/.exec(out)?.[1] ?? 0)
        const failed = (failedAll < 0 ? 1 : failedAll - lengthOnly) + Number(/Non-2xx responses:\s+(\d+)/.exec(out)?.[1] ?? 0)
        ;((results[t] ??= {})[name] ??= []).push({ rps, failed, load })
        console.error(`round ${round + 1} ${t} ${name}: ${rps} req/s, ${failed} failed, load ${load}`)
      }
    }
  }
} finally {
  for (const s of Object.values(servers)) s.child.kill()
  spawnSync('pkill', ['-f', join(work, 'tin-server')])
}
const median = (xs) => { const s = [...xs].sort((a, b) => a - b); return s[s.length >> 1] }
const meta = { date: new Date().toISOString(), host: machineLabel(), cpu: cpus()[0]?.model, cores: cpus().length, os: `${platform()} ${release()} ${arch()}`, requests: REQUESTS, conns: CONNS, rounds: ROUNDS, maxLoad: MAX_LOAD, client: 'ab (no keep-alive)', node: process.version, python: spawnSync(python, ['--version'], { encoding: 'utf8' }).stdout.trim() }
mkdirSync(join(here, 'results'), { recursive: true })
const file = join(here, 'results', `${meta.date.slice(0, 10)}-${meta.host}.json`)
writeFileSync(file, JSON.stringify({ meta, results }, null, 2) + '\n')
rmSync(work, { recursive: true, force: true })
const lanes = Object.keys(servers)
console.log(`Measured ${meta.date.slice(0, 16).replace('T', ' ')} UTC on ${meta.cpu} (${meta.cores} cores), ${meta.os}; ${meta.client}, ${REQUESTS} requests × ${ROUNDS} rounds, ${CONNS} concurrent; median req/s; each run started at load ≤ ${MAX_LOAD}. ${meta.node}, ${meta.python}.\n`)
console.log(`| test | ${lanes.join(' | ')} |\n|---|${lanes.map(() => '--:').join('|')}|`)
for (const [t, by] of Object.entries(results)) console.log(`| ${t} | ${lanes.map((l) => by[l] ? `${Math.round(median(by[l].map((x) => x.rps)))}${by[l].some((x) => x.failed) ? ' ⚠ failures' : ''}` : '—').join(' | ')} |`)
console.error(`wrote ${file}`)
