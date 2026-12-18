// std/mesh inside a native server (src/native/mesh_ipc.c), measured on one machine over loopback, scouting off:
// a native helper serves "helper" and a native server answers HTTP by asking it, once per request. What it measures:
//   none / put / ask    an HTTP request that does no mesh call / one publish (a round trip to the server's mesh process
//                       and back, nothing on the network) / one ask of the helper; in turn, shuffled each round; then
//                       the asks 4 at a time (the helper takes 4 at once: its gate)
//   direct              the same ask from a native program's own session, no HTTP and no mesh process (the floor)
//   cold                a native program that opens its own session and asks once, started anywhere in the helper's
//                       heartbeat: what a session per request or per worker would pay before its first answer
//   one process         requests that take 20 ms of their own and then ask, 4 at a time: the pool, and
//                       TIN_SERVE_PROCS=1 TIN_SERVE_MAX=1, one request at a time, as a server that does not fork would
//                       answer them without threads
//   estop               a route's mesh.estop to the moment a subscriber on the device's side has it, alone and with
//                       8 requests waiting on the mesh
//   memory              resident memory of each process of the server after the runs (ps rss)
//   node bench/mesh/server.mjs [n = 500]      (needs tin build --native with zenoh-c, and @diskette/dialtone in ~/.tin/mesh)
import { spawn, spawnSync, execFileSync } from 'node:child_process'
import { mkdtempSync, writeFileSync } from 'node:fs'
import { createServer } from 'node:net'
import { cpus, tmpdir, totalmem } from 'node:os'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { loadDialtone } from '../../src/mesh-zenoh.ts'

const n = Number(process.argv[2] ?? 500)
const root = join(dirname(fileURLToPath(import.meta.url)), '../..')
const dir = mkdtempSync(join(tmpdir(), 'tin-mesh-server-bench-'))
const port = () => new Promise((ok) => { const s = createServer().listen(0, '127.0.0.1', () => { const p = s.address().port; s.close(() => ok(p)) }) })
const wait = (ms) => new Promise((r) => setTimeout(r, ms))

const HELPER = `import "std/mesh"
fn main() {
  let s = mesh.serveOpen("helper").unwrap()
  while true {
    match s.next(1s) {
      Ok(Some(a)) => {
        s.reply(a, "pong " + a.text).unwrap()
      }
      Ok(None) => {}
      Err(e) => print(e)
    }
  }
}`
const SERVER = `import "std/mesh"
server Api grants [net.listen(8080), mesh] {
  get "/none" (req) => "ok"
  get "/put" (req) => match mesh.publish("bench/nobody", Str("x")) { Ok(_) => "ok"
    Err(e) => e }
  get "/ask/:peer" (req) => match mesh.askWithin(req.params.getOr("peer", ""), req.query.getOr("q", ""), 5s) { Ok(a) => a
    Err(e) => e }
  get "/slow/:peer" (req) {
    sleep(20ms)
    match mesh.askWithin(req.params.getOr("peer", ""), req.query.getOr("q", ""), 5s) { Ok(a) => a
      Err(e) => e }
  }
  post "/stop/:tenant" (req) => match mesh.estop(req.params.getOr("tenant", ""), "device(*)") { Ok(_) => "stopped"
    Err(e) => e }
}`
const DIRECT = `import "std/mesh"
fn main() {
  var id = ""
  for p in mesh.peers().unwrap() { if p.model == "tin (helper)" { id = p.id } }
  let n = parseInt(env("N")).or(100)
  for i in 0..n {
    let t = now()
    match mesh.askWithin(id, "{i}", 5s) { Ok(a) => print("{(now() - t) / 1ms}")
      Err(e) => print("error {e}") }
  }
}`
const COLD = `import "std/mesh"
fn main() {
  match mesh.askWithin(env("PEER"), "cold", 10s) { Ok(a) => print(a)
    Err(e) => print(e) }
}`

const build = (name, text) => {
  writeFileSync(join(dir, name + '.tin'), text)
  execFileSync(join(root, 'bin/tin'), ['build', join(dir, name + '.tin'), '--native', '-o', join(dir, name)], { stdio: ['ignore', 'ignore', 'inherit'] })
  return join(dir, name)
}
const env = (listen, connect, more = {}) => ({
  PATH: '/usr/bin:/bin', HOME: mkdtempSync(join(dir, 'home-')), TIN_MESH_SCOUTING: 'off', TIN_MESH_LISTEN: `tcp/127.0.0.1:${listen}`,
  ...(connect ? { TIN_MESH_CONNECT: `tcp/127.0.0.1:${connect}` } : {}), TIN_MESH_DISCOVER_MS: '6000', ...more,
})
const pct = (xs, p) => { const s = [...xs].sort((a, b) => a - b); return +s[Math.max(0, Math.ceil((p / 100) * s.length) - 1)].toFixed(3) }
const stats = (xs) => ({ n: xs.length, p50_ms: pct(xs, 50), p90_ms: pct(xs, 90), p99_ms: pct(xs, 99), max_ms: pct(xs, 100) })
// a kept connection the server closed as it was reused is tried again (counted in `retried`)
let retried = 0
async function get(p, path, method = 'GET') {
  for (let tries = 0; ; tries++) {
    const t = performance.now()
    try {
      const r = await fetch(`http://127.0.0.1:${p}${path}`, { method })
      const body = await r.text()
      return { ms: performance.now() - t, body }
    } catch (e) {
      if (tries > 0 || e?.cause?.code !== 'UND_ERR_SOCKET') throw e
      retried++
    }
  }
}
async function many(count, k, one) {
  let next = 0
  const out = []
  await Promise.all(Array.from({ length: k }, async () => { while (next < count) out.push(await one(next++)) }))
  return out
}

const helperExe = build('helper', HELPER), serverExe = build('server', SERVER), directExe = build('direct', DIRECT), coldExe = build('cold', COLD)
const gate = { TIN_MESH_TRUSTED: '1', TIN_MESH_UNSIGNED_PER_MIN: '1000000', TIN_MESH_PER_PEER_PER_MIN: '1000000' }
const procs = []
const run = (exe, e) => { const c = spawn(exe, [], { env: e, stdio: ['ignore', 'pipe', 'inherit'] }); procs.push(c); return c }

async function serverWith(helperPort, more = {}) {
  const http = await port()
  const s = run(serverExe, { ...env(await port(), helperPort, more), PORT: String(http) })
  for (let i = 0; i < 100; i++) { try { if ((await get(http, '/none')).body === 'ok') break } catch {} await wait(100) }
  return { s, http }
}
const out = { date: new Date().toISOString().slice(0, 10), machine: `${process.platform} ${process.arch}, ${cpus().length} cores, ${Math.round(totalmem() / 2 ** 30)} GiB`, load: execFileSync('uptime').toString().trim().replace(/.*load averages?: /, ''), n, path: 'HTTP on 127.0.0.1 → a worker → the server\'s mesh process (unix socket) → Zenoh on 127.0.0.1 → the helper, and back' }

// the helper, and its id as peers see it
const hp = await port()
const helper = run(helperExe, env(hp, undefined, gate))
await wait(800)
const { s: server, http } = await serverWith(hp)
// the helper's id as peers hear it (serveOpen without an identity: tin-<host>-<name>, src/native/mesh.c serve_start)
const id = `tin-${execFileSync('hostname').toString().trim().split('.')[0].replace(/[^A-Za-z0-9_-]/g, '-')}-helper`
// the server's first ask waits for the helper's heartbeat (once for the whole server)
for (let i = 0; i < 20; i++) await get(http, `/ask/${id}?q=warm`)
// none, put and ask in turn, in a shuffled order each round, so drift and load fall on all three alike
{
  const xs = { none: [], put: [], ask: [] }
  for (let i = 0; i < n; i++) {
    for (const k of Object.keys(xs).sort(() => Math.random() - 0.5)) {
      const r = await get(http, k === 'ask' ? `/ask/${id}?q=${i}` : `/${k}`)
      if (r.body !== (k === 'ask' ? `pong ${i}` : 'ok')) throw new Error(`${k} ${i}: ${r.body}`)
      xs[k].push(r.ms)
    }
  }
  for (const [k, v] of Object.entries(xs)) out[k] = stats(v)
}
{
  const t = performance.now()
  const xs = await many(n * 4, 4, async (i) => {
    const r = await get(http, `/ask/${id}?q=c${i}`)
    if (r.body !== `pong c${i}`) throw new Error(`ask c${i}: ${r.body}`)
    return r.ms
  })
  out.ask_4_at_a_time = { ...stats(xs), per_s: Math.round((n * 4) / ((performance.now() - t) / 1000)) }
}

// the floor: one program's own session asking in a loop
{
  const d = spawnSync(directExe, [], { env: { ...env(await port(), hp), N: String(n) }, encoding: 'utf8', timeout: 120_000 })
  const xs = d.stdout.trim().split('\n').filter((l) => /^[\d.e+-]+$/.test(l)).map(Number)
  out.direct = stats(xs)
}

// a fresh session's first ask, ten times
{
  const xs = []
  for (let i = 0; i < 10; i++) {
    await wait(Math.random() * 5000)  // anywhere in the helper's heartbeat
    const t = performance.now()
    const c = spawnSync(coldExe, [], { env: { ...env(await port(), hp), PEER: id }, encoding: 'utf8', timeout: 30_000 })
    if (c.stdout.trim() !== 'pong cold') throw new Error(`cold: ${c.stdout}${c.stderr}`)
    xs.push(performance.now() - t)
  }
  out.cold = stats(xs)
}

// e-stops, heard on the device's side by a subscriber of this process
{
  const z = await loadDialtone()
  if (!z) throw new Error('no dialtone in ~/.tin/mesh')
  const sp = await port()
  const session = await z.Session.open(z.Config.fromJson5(JSON.stringify({ mode: 'peer', scouting: { multicast: { enabled: false }, gossip: { enabled: false } }, listen: { endpoints: [`tcp/127.0.0.1:${sp}`] } })))
  const tenant = 'bench' + Date.now().toString(36)
  let heard = null
  const sub = await session.declareSubscriber(`strands/${tenant}/@estop`)
  ;(async () => { for await (const _ of sub.receive()) heard?.(performance.now()) })()
  const { s: stopper, http: sh } = await serverWith(hp, { TIN_MESH_STRANDS_CONNECT: `tcp/127.0.0.1:${sp}` })
  await get(sh, `/stop/${tenant}`, 'POST')
  await wait(500)
  const one = async () => {
    const got = new Promise((r) => { heard = r })
    const t = performance.now()
    await get(sh, `/stop/${tenant}`, 'POST')
    const at = await Promise.race([got, wait(2000).then(() => NaN)])
    heard = null
    return at - t
  }
  const alone = []
  for (let i = 0; i < 200; i++) alone.push(await one())
  out.estop = stats(alone.filter(Number.isFinite))
  out.estop.lost = alone.filter((x) => !Number.isFinite(x)).length
  // eight requests waiting on the mesh (an ask nobody answers) the whole time
  let busy = true
  const waiting = Array.from({ length: 8 }, async () => { while (busy) await get(sh, '/ask/nobody-answers?q=x') })
  await wait(300)
  const loaded = []
  for (let i = 0; i < 200; i++) loaded.push(await one())
  busy = false
  out.estop_with_8_waiting = stats(loaded.filter(Number.isFinite))
  out.estop_with_8_waiting.lost = loaded.filter((x) => !Number.isFinite(x)).length
  await Promise.race([Promise.allSettled(waiting), wait(8000)])
  stopper.kill('SIGTERM')
  await session.close()
}

// memory of the server's processes: supervisor, its mesh process and workers (ps rss, KiB)
{
  const ps = execFileSync('ps', ['-o', 'pid=,ppid=,rss=', '-ax']).toString().trim().split('\n').map((l) => l.trim().split(/\s+/).map(Number))
  const kids = ps.filter(([, pp]) => pp === server.pid)
  const rss = (pid) => ps.find(([p]) => p === pid)?.[2] ?? 0
  const kidRss = kids.map(([pid, , kb]) => kb).sort((a, b) => b - a)
  out.memory_kib = { supervisor: rss(server.pid), children: kidRss, total: rss(server.pid) + kidRss.reduce((a, b) => a + b, 0), note: 'the largest child is the mesh process (Zenoh); the rest are workers' }
}

// requests that take 20 ms of their own before they ask, 4 at a time: the pool, and one process taking one at a time
{
  for (const [name, more] of [['pool', {}], ['one_process', { TIN_SERVE_PROCS: '1', TIN_SERVE_MAX: '1' }]]) {
    const { s, http: p } = await serverWith(hp, more)
    await get(p, `/ask/${id}?q=warm`)
    const t = performance.now()
    const xs = await many(400, 4, async (i) => {
      const r = await get(p, `/slow/${id}?q=${i}`)
      if (r.body !== `pong ${i}`) throw new Error(`slow ${i}: ${r.body}`)
      return r.ms
    })
    out[`slow_requests_4_at_a_time_${name}`] = { ...stats(xs), per_s: Math.round(400 / ((performance.now() - t) / 1000)) }
    s.kill('SIGTERM')
  }
}

out.retried = retried
console.log(JSON.stringify(out, null, 1))
server.kill('SIGTERM')
helper.kill('SIGKILL')
await wait(500)
for (const c of procs) { try { c.kill('SIGKILL') } catch {} }
process.exit(0)
