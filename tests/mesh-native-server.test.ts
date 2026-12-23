// std/mesh inside a server: the same program under tin serve, built with tin build --native and under tinc serve gives
// the same answers. Natively one mesh process per server holds the session (src/native/mesh_ipc.c), so the server is one
// peer however many workers answer its requests: routes ask peers, read them, publish and subscribe; an agent serves on
// the mesh while the server answers HTTP; presence stays one id across many requests; an e-stop goes out while other
// requests wait; a served name takes signed asks only, with no way around that for a request; and a robot served from a
// request is moved and e-stopped by a peer.
// Every program is isolated (tests/mesh-native-helpers.ts): scouting off, loopback endpoints only, its own HOME, and on
// macOS a sandbox that allows loopback, the server's own port and unix sockets.
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { spawn, spawnSync, type ChildProcess } from 'node:child_process'
import { randomBytes } from 'node:crypto'
import { existsSync, mkdtempSync, rmSync, utimesSync } from 'node:fs'
import { request } from 'node:http'
import { join } from 'node:path'
import { findZenoh } from '../src/native.ts'
import { as } from './mesh-native-fixtures.ts'
import { build, dir, fakePeer, freePort, isolated, native, root, skipPeer, source } from './mesh-native-helpers.ts'
import { nativeTinc } from './tinc-native.ts'

const skip = skipPeer || (spawnSync('openssl', ['version']).status !== 0 ? 'openssl is not installed' : false)
type Host = 'tin serve' | 'native' | 'tinc serve'
const HOSTS: Host[] = ['tin serve', 'native', 'tinc serve']
const wait = (ms: number) => new Promise((r) => setTimeout(r, ms))

const LOOPBACK_ONLY = '(version 1)(allow default)(deny network*)(allow network-bind (local ip "localhost:*"))(allow network-inbound (local ip "localhost:*"))(allow network-outbound (remote ip "localhost:*"))'
type Server = { child: ChildProcess; got: { out: string; err: string; status: number | null }; done: Promise<unknown> }

/** A server program on `port`: under tin serve, built natively, or under the native tin's serve. Its own process group,
 *  so stopping it stops what it started (workers, the mesh process, the server tinc serve built). */
function serve(how: Host, name: string, text: string, port: number, env: Record<string, string>): Server {
  let cmd: string, args: string[]
  if (how === 'native') cmd = build(name, text), args = [], env = { ...env, PORT: String(port) }
  else if (how === 'tin serve') cmd = process.execPath, args = [join(root, 'bin/tin'), 'serve', '--no-env-file', source(name, text), '--port', String(port)]
  else {
    const t = nativeTinc()
    cmd = t.exe, args = ['serve', '--no-env-file', source(name, text), '--port', String(port)]
    env = { ...env, ...t.env, HOME: env.HOME, TINC_AS: 'tin', TIN_ZENOH: findZenoh()! }
  }
  // on macOS a sandbox: loopback only, and this server's own port (a built server listens on every interface) and the
  // unix socket of its mesh process
  const boxed = process.platform === 'darwin'
  const allow = `(allow network-bind (local ip "*:${port}"))(allow network-inbound (local ip "*:${port}"))(allow network* (local unix-socket))(allow network* (remote unix-socket))`
  const child = spawn(boxed ? '/usr/bin/sandbox-exec' : cmd, boxed ? ['-p', LOOPBACK_ONLY + allow, cmd, ...args] : args, { env, cwd: dir, detached: true, stdio: ['ignore', 'pipe', 'pipe'] })
  const got = { out: '', err: '', status: null as number | null }
  child.stdout!.on('data', (d) => (got.out += d))
  child.stderr!.on('data', (d) => (got.err += d))
  const done = new Promise((resolve) => child.on('exit', (status) => { got.status = status ?? -1; resolve(status) }))
  return { child, got, done }
}

function http(port: number, method: string, path: string, body?: string, ms = 60_000): Promise<string> {
  return new Promise((ok, bad) => {
    const r = request({ host: '127.0.0.1', port, method, path, headers: { connection: 'close' }, timeout: ms }, (res) => {
      let text = ''
      res.setEncoding('utf8')
      res.on('data', (b) => (text += b))
      res.on('end', () => ok(`${res.statusCode} ${text}`))
    })
    r.on('error', bad)
    r.on('timeout', () => r.destroy(new Error('timed out')))
    r.end(body)
  })
}

async function ready(port: number, s: Server) {
  const end = Date.now() + 300_000  // tinc serve builds first: on a busy machine that takes a while
  while (Date.now() < end) {
    if (s.got.status !== null) throw new Error(`the server ended: ${s.got.out}${s.got.err}`)
    try { if ((await http(port, 'GET', '/healthz', undefined, 2000)).startsWith('200')) return } catch {}
    await wait(100)
  }
  throw new Error(`the server did not start: ${s.got.out}${s.got.err}`)
}

/** Until the server says it serves (its log under tin serve, the mesh process's stderr natively). */
async function serving(s: Server, line: RegExp) {
  const end = Date.now() + 60_000
  while (!line.test(s.got.out + s.got.err)) {
    if (Date.now() > end) throw new Error(`no ${line}: ${s.got.out}${s.got.err}`)
    await wait(50)
  }
}

async function stop(s: Server) {
  const group = (sig: NodeJS.Signals) => { try { process.kill(-s.child.pid!, sig) } catch {} }
  group('SIGTERM')
  const end = setTimeout(() => group('SIGKILL'), 5000)
  await s.done
  clearTimeout(end)
  await wait(300)
  group('SIGKILL')  // whatever is left of the group
}

/** Requests `n` at a time. */
async function many<T>(count: number, n: number, one: (i: number) => Promise<T>): Promise<T[]> {
  const out: T[] = new Array(count)
  let next = 0
  await Promise.all(Array.from({ length: n }, async () => { while (next < count) { const i = next++; out[i] = await one(i) } }))
  return out
}

// ── routes that ask, read, publish and subscribe ────────────────────────────

const HELPER = `fn main() {
  let s = mesh.serveOpen("helper").unwrap()
  for i in 0..240 {
    match s.next(500ms) {
      Ok(Some(a)) => if a.text == "no" { s.refuse(a, "I don't do that").unwrap() } else if a.text != "quiet" { s.reply(a, "HELPER: {a.text.upper()}").unwrap() }
      Ok(None) => {}
      Err(e) => print(e)
    }
  }
}`

const ROUTES = `fn helper(): Result<string, string> {
  for p in mesh.peers()? { if p.model == "tin (helper)" { return Ok(p.id) } }
  Err("no helper")
}
server Api grants [net.listen(8080), mesh] {
  get "/peers" (req) {
    var out: string[] = []
    for p in mesh.peers().unwrap() { out.push("{p.fabric} {p.model} {p.tools} {p.id.startsWith("tin-")}") }
    out.join("\\n")
  }
  get "/ask" (req) => match helper() {
    Ok(id) => match mesh.askWithin(id, req.query.getOr("q", ""), 1500ms) {
      Ok(a) => a
      Err(e) => e.replace(id, "ID")
    }
    Err(e) => e
  }
  post "/loop" (req) {
    let s = mesh.subscribe("lab/loop/{req.body}")
    match mesh.publish("lab/loop/{req.body}", Str(req.body)) {
      Ok(_) => match s.next(3s) {
        Ok(Some(j)) => j.stringify()
        Ok(None) => "none"
        Err(e) => e
      }
      Err(e) => e
    }
  }
  get "/refused" (req) {
    var out: string[] = []
    match mesh.publish("tiny/cmd/x", Null) { Ok(_) => out.push("sent")
      Err(e) => out.push(e) }
    match mesh.subscribe("**").next(10ms) { Ok(_) => out.push("read")
      Err(e) => out.push(e) }
    match mesh.serveOpen("other") { Ok(_) => out.push("serving")
      Err(e) => out.push(e) }
    out.join("\\n")
  }
}`

test('routes ask a peer, read peers, publish and subscribe through the one session: the same answers under tin serve, native and tinc serve', { skip }, async () => {
  const seen: Record<string, string[]> = {}
  for (const how of HOSTS) {
    const a = await freePort(), b = await freePort(), port = await freePort()
    const server = serve(how, 'srv-routes', ROUTES, port, isolated(b, a))
    let helper: ReturnType<typeof native> | undefined
    try {
      await ready(port, server)
      // started once the server is up (tinc serve builds it first): the helper lives 90 s at most
      helper = native(build('srv-helper', HELPER), isolated(a, undefined, { TIN_MESH_TRUSTED: '1' }))
      await wait(500)
      const out = [
        await http(port, 'GET', '/peers'),
        await http(port, 'GET', '/ask?q=hello%20%E2%98%83'),
        await http(port, 'GET', '/ask?q=no'),
        await http(port, 'GET', '/ask?q=quiet'),
        await http(port, 'POST', '/loop', 'round'),
        await http(port, 'GET', '/refused'),
      ]
      // more subscriptions than a program may hold at once (256): each request's go when it ends
      const loops = await many(300, 8, (i) => http(port, 'POST', '/loop', `n${i}`))
      assert.deepEqual(loops, loops.map((_, i) => `200 "n${i}"`), how)
      seen[how] = out
    } finally {
      await stop(server)
      helper?.child.kill('SIGKILL')
      await helper?.done
    }
  }
  const expected = [
    '200 tiny tin (helper) ["helper"] true',
    '200 HELPER: HELLO ☃',
    "200 mesh: ID: I don't do that",
    '200 mesh: ID did not answer within 1500 ms',
    '200 "round"',
    '200 mesh: tiny/… belongs to the mesh itself; use mesh.ask, mesh.estop or a robot in world: mesh instead of publish\n' +
      "mesh: a wildcard first segment (**) would include the mesh's own keys (tiny/…, devduck/…, strands/…, tin/…); use mesh.peers(), mesh.ask, mesh.events or a robot in world: mesh instead of subscribe\n" +
      'mesh: serveOpen answers unsigned asks from anyone on the network; run with TIN_MESH_TRUSTED=1 only on a network you trust (signed serving comes with mesh identities)',
  ]
  for (const how of HOSTS) assert.deepEqual(seen[how], expected, how)
})

// ── an agent serving on the mesh while the server answers HTTP ──────────────

const AGENT = `agent Echo { model: "mock" }
server Api grants [net.listen(8080), mesh, model] {
  post "/serve" (req) => match Echo.serveOpen("echo") {
    Ok(_) => "stopped"
    Err(e) => e
  }
  get "/hello" (req) => "hello"
  get "/ask" (req) => match mesh.askWithin("echo", "hi", 1s) {
    Ok(a) => a
    Err(e) => e
  }
}`

const ASKER = `fn main() {
  let ps = mesh.peers().unwrap()
  if ps.len != 1 || ps[0].model != "tin (echo)" { print("not isolated: {ps.len}"); return }
  print("{ps[0].tools} {ps[0].fabric}")
  for text in ["one", "two ☃", "three"] {
    match mesh.askWithin(ps[0].id, text, 5s) { Ok(a) => print(a)
      Err(e) => print(e.replace(ps[0].id, "ID")) }
  }
}`

test('an agent serves asks on the mesh from a request while the server answers HTTP; serveOpen holds for every request', { skip }, async () => {
  const seen: Record<string, string[]> = {}
  for (const how of HOSTS) {
    const a = await freePort(), b = await freePort(), port = await freePort()
    const server = serve(how, 'srv-agent', AGENT, port, isolated(a, undefined, { TIN_MESH_TRUSTED: '1' }))
    try {
      await ready(port, server)
      // the serving request runs until the server stops
      const held = http(port, 'POST', '/serve').catch((e) => String(e))
      await serving(server, /^mesh: serving echo as /m)
      const asker = native(build('srv-asker', ASKER), isolated(b, a))
      const hellos = await many(40, 4, () => http(port, 'GET', '/hello'))
      const asked = await asker.done
      assert.equal(asked.status, 0, asked.err)
      seen[how] = [
        asked.out,
        ...new Set(hellos),
        await http(port, 'POST', '/serve'),
        await http(port, 'GET', '/ask'),
        // in the server's log (tin serve) or on its stderr (the mesh process)
        String(/^mesh: serving echo as tin-[A-Za-z0-9_-]+-echo \(open: unsigned asks; the tiny fabric is cleartext\)$/m.test(server.got.out + server.got.err)),
      ]
      assert.equal(await Promise.race([held, wait(10).then(() => 'still serving')]), 'still serving', how)
    } finally {
      await stop(server)
    }
  }
  const expected = [
    '["echo"] tiny\nmock: one\nmock: two ☃\nmock: three\n',
    '200 hello',
    '200 mesh: this program already serves echo',
    '200 mesh: this program answers unsigned asks (serveOpen), so it may not ask or publish on the mesh itself',
    'true',
  ]
  for (const how of HOSTS) assert.deepEqual(seen[how], expected, how)
})

// ── one id, however many requests and workers ───────────────────────────────

const PRESENCE = `server Api grants [net.listen(8080), mesh] {
  get "/ask/:peer" (req) => match mesh.askWithin(req.params.getOr("peer", ""), req.query.getOr("q", ""), 5s) {
    Ok(a) => a
    Err(e) => e
  }
}`

test('presence: a server is one peer with one id across hundreds of requests on several workers, as under tin serve', { skip }, async () => {
  const ids: Record<string, number> = {}
  for (const how of HOSTS) {
    const f = await fakePeer()
    const peer = 'fake-' + randomBytes(4).toString('hex')
    f.beat(peer, { model: 'scripted' })
    const senders = new Set<string>()
    f.on((key, c) => {
      if (key !== `tiny/cmd/${peer}`) return
      senders.add(c.sender_id)
      f.put(`tiny/response/${c.sender_id}/${c.turn_id}`, { type: 'turn_end', responder_id: peer, turn_id: c.turn_id, result: `pong ${c.command}` })
    })
    // a native server clears the directory of a dead one when it starts, not that of one that starts beside it
    const dead = mkdtempSync('/tmp/tin-mesh-'), starting = mkdtempSync('/tmp/tin-mesh-')
    const hourAgo = Date.now() / 1000 - 3600
    utimesSync(dead, hourAgo, hourAgo)
    const port = await freePort()
    const server = serve(how, 'srv-presence', PRESENCE, port, isolated(await freePort(), f.port, { TIN_SERVE_PROCS: '4' }))
    try {
      await ready(port, server)
      const answers = await many(240, 12, (i) => http(port, 'GET', `/ask/${peer}?q=${i}`))
      assert.deepEqual(answers, answers.map((_, i) => `200 pong ${i}`), how)
      // its heartbeats, every 5 s on both namespaces (the one it sends as its session opens may come before the link)
      const beats = f.heard.filter((h) => h.key.startsWith('tiny/presence/'))
      for (let i = 0; i < 120 && beats.length < 4; i++) await wait(100), beats.splice(0, beats.length, ...f.heard.filter((h) => h.key.startsWith('tiny/presence/')))
      const beating = new Set(beats.map((h) => h.value.instance_id))
      assert.equal(beating.size, 1, `${how}: ${[...beating]}`)
      assert.deepEqual([...senders], [...beating], how)
      assert.ok(beats.length >= 2, `${how}: ${beats.length} heartbeats`)
      ids[how] = beating.size
      assert.deepEqual([existsSync(dead), existsSync(starting)], [how === 'tin serve', true], how)
    } finally {
      for (const d of [dead, starting]) rmSync(d, { recursive: true, force: true })
      await stop(server)
      await f.close()
    }
  }
  assert.deepEqual(ids, Object.fromEntries(HOSTS.map((h) => [h, 1])))
})

// ── an e-stop while other requests wait ─────────────────────────────────────

const STOP = `server Api grants [net.listen(8080), mesh] {
  get "/slow/:peer" (req) => match mesh.askWithin(req.params.getOr("peer", ""), "wait", 3s) {
    Ok(a) => a
    Err(e) => "waited"
  }
  post "/stop/:tenant" (req) => match mesh.estop(req.params.getOr("tenant", ""), "device(*)") {
    Ok(_) => "stopped"
    Err(e) => e
  }
}`

test('an e-stop from a route goes out at once while other requests wait on the mesh, as under tin serve', { skip }, async () => {
  const seen: Record<string, unknown> = {}
  for (const how of HOSTS) {
    const f = await fakePeer()
    const peer = 'fake-' + randomBytes(4).toString('hex')
    f.beat(peer)
    const tenant = 'test-' + randomBytes(4).toString('hex')
    const port = await freePort()
    const server = serve(how, 'srv-stop', STOP, port, isolated(await freePort(), f.port, { TIN_MESH_STRANDS_CONNECT: `tcp/127.0.0.1:${f.port}`, TIN_SERVE_PROCS: '4', USER: 'tester' }))
    try {
      await ready(port, server)
      assert.equal(await http(port, 'POST', `/stop/${tenant}`), '200 stopped', how)  // the strands session opens
      const slow = Array.from({ length: 6 }, () => http(port, 'GET', `/slow/${peer}`))
      await wait(500)
      const heard = () => f.heard.filter((h) => h.key === `strands/${tenant}/@estop`).length
      const before = heard(), at = performance.now()
      assert.equal(await http(port, 'POST', `/stop/${tenant}`), '200 stopped', how)
      const answered = performance.now() - at
      while (heard() === before && performance.now() - at < 5000) await wait(1)
      const landed = performance.now() - at
      assert.ok(landed < 1500, `${how}: the stop landed after ${landed.toFixed(1)} ms`)
      assert.deepEqual(await Promise.all(slow), Array(6).fill('200 waited'), how)
      const stops = f.heard.filter((h) => h.key === `strands/${tenant}/@estop`)
      assert.equal(stops.length, 2, how)
      const s = stops[1]
      seen[how] = { ...s.value, device_id: '', t: 0, tenant: s.value.tenant.replace(tenant, 'T'), args: { ...s.value.args, epoch: '' }, qos: s.qos }
      console.log(`# ${how}: e-stop answered in ${answered.toFixed(1)} ms, heard by the device's side in ${landed.toFixed(1)} ms, with 6 requests waiting`)
    } finally {
      await stop(server)
      await f.close()
    }
  }
  const first = seen[HOSTS[0]] as { qos: unknown }
  assert.deepEqual(Object.keys(first), ['v', 'tenant', 'device_id', 'seq', 't', 'kind', 'name', 'args', 'qos'])
  assert.deepEqual(first.qos, ['real_time', true, 'block'])
  for (const how of HOSTS) assert.deepEqual(seen[how], first, how)
})

// ── signed-only admission ───────────────────────────────────────────────────

const SIGNED = `agent Echo { model: "mock" }
server Api grants [net.listen(8080), mesh, model] {
  post "/serve" (req) => match Echo.serve("helper") {
    Ok(_) => "stopped"
    Err(e) => e
  }
}`

const SIGNED_ASKER = `fn main() {
  let ps = mesh.peers().unwrap()
  if ps.len != 1 || ps[0].model != "tin (helper)" { print("not isolated: {ps.len}"); return }
  print("{ps[0].id} {ps[0].tools}")
  for text in ["hello ☃", "bye"] {
    match mesh.askWithin("helper", text, 3s) { Ok(a) => print(a)
      Err(e) => print(e) }
  }
}`

test('a served name takes signed asks only: a signed peer is answered, an unsigned one refused, as under tin serve', { skip }, async () => {
  const seen: Record<string, string[]> = {}
  for (const how of HOSTS) {
    const a = await freePort(), port = await freePort()
    const server = serve(how, 'srv-signed', SIGNED, port, isolated(a, undefined, as('robot')))
    try {
      await ready(port, server)
      const held = http(port, 'POST', '/serve').catch((e) => String(e))
      await serving(server, /^mesh: serving helper as /m)
      const signed = await native(build('srv-signed-asker', SIGNED_ASKER), isolated(await freePort(), a, as('alice'))).done
      const unsigned = await native(build('srv-signed-asker', SIGNED_ASKER), isolated(await freePort(), a)).done
      seen[how] = [signed.out, unsigned.out, String(/^mesh: serving helper as tin-robot\.helper \(signed asks only; the tiny fabric is cleartext\)$/m.test(server.got.out + server.got.err))]
      assert.equal(await Promise.race([held, wait(10).then(() => 'still serving')]), 'still serving', how)
    } finally {
      await stop(server)
    }
  }
  const refused = 'mesh: tin-robot.helper: Unverified: the envelope is not signed; every peer on this mesh signs with its mesh certificate\n'
  const expected = ['tin-robot.helper ["helper"]\nmock: hello ☃\nmock: bye\n', 'tin-robot.helper ["helper"]\n' + refused.repeat(2), 'true']
  for (const how of HOSTS) assert.deepEqual(seen[how], expected, how)
})

// ── a robot served from a request ───────────────────────────────────────────

const ROBOT = `robot Arm = so101 { mesh: "lab/arm1" }
server Api grants [net.listen(8080), mesh] {
  post "/serve" (req) {
    var arm = Arm()
    arm.serveFor(15s)
    "{arm.stopped()}"
  }
}`

const FAR = `robot Far = so101 { world: mesh, device: "lab/arm1" }
fn main() {
  var far = Far()
  far.reach(Pose { shoulder_pan: 20deg }, 400ms)
  print("there {far.observe().get("shoulder_pan").unwrap() > 10deg}")
  far.estop()
  print("there {far.stopped()}")
}`

test('a robot served from a request: a peer moves it and e-stops it, and the request sees the stop, as under tin serve', { skip }, async () => {
  const seen: Record<string, string[]> = {}
  for (const how of HOSTS) {
    const s = await freePort(), port = await freePort()
    const server = serve(how, 'srv-robot', ROBOT, port, isolated(await freePort(), undefined, { TIN_MESH_STRANDS_LISTEN: `tcp/127.0.0.1:${s}` }))
    try {
      await ready(port, server)
      const held = http(port, 'POST', '/serve')
      await serving(server, /^mesh: serving arm1 in tenant lab as a strands-robots device$/m)
      const far = await native(build('srv-far', FAR), isolated(await freePort(), undefined, { TIN_MESH_STRANDS_CONNECT: `tcp/127.0.0.1:${s}`, TIN_APPROVE: 'all' })).done
      seen[how] = [far.out, await held, far.err.trim()]
    } finally {
      await stop(server)
    }
  }
  for (const how of HOSTS) assert.deepEqual(seen[how], ['there true\nthere true\n', '200 true', ''], how)
})
