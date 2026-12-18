// std/mesh in native executables with identities and robots: signed asks both ways with tin run, who is refused, and
// e-stop, devices and rpc against a scripted strands device. Every program here is isolated (mesh-native-helpers.ts);
// the devices are this test's own, under a random tenant. Certificates come from `tin mesh`'s own code (openssl).
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { randomBytes } from 'node:crypto'
import { cpSync, mkdirSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { loadIdentity, type Identity } from '../src/mesh-identity.ts'
import { issue, makeCa } from '../src/mesh-pki.ts'
import { build, dir, fakePeer, freePort, home, isolated, native, skipPeer, source, start, tinRun } from './mesh-native-helpers.ts'

type Host = 'native' | 'tin run'
const HOSTS: Host[] = ['native', 'tin run']
const skip = skipPeer || (spawnSync('openssl', ['version']).status !== 0 ? 'openssl is not installed' : false)
const run = (who: Host, name: string, text: string, env: Record<string, string>): ReturnType<typeof start> => (who === 'native' ? native(build(name, text), env) : tinRun(source(name, text), env))
const wait = (ms: number) => new Promise((r) => setTimeout(r, ms))

// one mesh CA with robot (serves arm*), alice and bob; another CA with its own alice
const pki = (() => {
  if (skip) return undefined
  const at = (n: string) => join(dir, 'pki', n)
  makeCa(at('ca'))
  makeCa(at('other-ca'), 'other-ca')
  issue(at('ca'), 'robot', at('robot'), ['arm*'])
  issue(at('ca'), 'alice', at('alice'))
  issue(at('ca'), 'bob', at('bob'))
  issue(at('other-ca'), 'alice', at('stranger'))
  return { at, load: (n: string) => loadIdentity(at(n)) }
})()
const as = (name: string) => ({ TIN_MESH_IDENTITY: pki!.at(name) })

// ── signed asks ─────────────────────────────────────────────────────────────

const SERVER = `fn main() {
  let s = mesh.serve("helper").unwrap()
  for i in 0..150 {
    match s.next(200ms) {
      Ok(Some(a)) => {
        print("ask {a.from.startsWith("tin-" + a.by + ".")} {a.hop} [{a.by}] {a.text}")
        if a.text == "bye" {
          s.reply(a, "bye").unwrap()
          return
        }
        if a.text == "no" { s.refuse(a, "no").unwrap() } else { s.reply(a, "ok " + a.text).unwrap() }
      }
      Ok(None) => {}
      Err(e) => print(e)
    }
  }
}`
const ASKER = `fn main() {
  let ps = mesh.peers().unwrap()
  if ps.len != 1 || ps[0].model != "tin (helper)" { print("not isolated: {ps.len}"); return }
  print("{ps[0].id} {ps[0].tools}")
  for text in ["hello ☃", "no", "bye"] {
    match mesh.askWithin("helper", text, 3s) { Ok(a) => print(a)
      Err(e) => print(e) }
  }
}`

for (const [serves, asks] of [['native', 'native'], ['native', 'tin run'], ['tin run', 'native']] as const) {
  test(`signed asks: serve under ${serves}, ask("helper") from ${asks}`, { skip }, async () => {
    const a = await freePort(), b = await freePort()
    const server = run(serves, 'signed-server', SERVER, isolated(a, undefined, as('robot')))
    await wait(2500)
    const asker = await run(asks, 'signed-asker', ASKER, isolated(b, a, as('alice'))).done
    const s = await server.done
    assert.equal(asker.out, 'tin-robot.helper ["helper"]\nok hello ☃\nmesh: tin-robot.helper: no\nbye\n', asker.err + s.err)
    assert.equal(s.out, 'ask true 1 [alice] hello ☃\nask true 1 [alice] no\nask true 1 [alice] bye\n', s.err)
    assert.match(s.err, /^mesh: serving helper as tin-robot\.helper \(signed asks only; the tiny fabric is cleartext\)$/m)
  })
}

test('a signed-only agent refuses an unsigned ask, native or not', { skip }, async () => {
  for (const [serves, asks] of [['native', 'native'], ['native', 'tin run'], ['tin run', 'native']] as const) {
    const a = await freePort(), b = await freePort()
    const server = run(serves, 'signed-server', SERVER, isolated(a, undefined, as('robot')))
    await wait(2500)
    const asker = await run(asks, 'signed-asker', ASKER, isolated(b, a)).done
    server.child.kill('SIGKILL')
    await server.done
    const refused = 'mesh: tin-robot.helper: Unverified: the envelope is not signed; every peer on this mesh signs with its mesh certificate\n'
    assert.equal(asker.out, 'tin-robot.helper ["helper"]\n' + refused.repeat(3), `${serves} ${asks} ${asker.err}`)
    assert.equal(server.got.out, '', 'no ask reached the program')
  }
})

/** Run SERVER with an identity against scripted asks; its output and the replies by turn, each reply's signature checked. */
async function signedServer(how: Host) {
  const f = await fakePeer()
  const server = run(how, 'signed-server', SERVER, isolated(await freePort(), f.port, as('robot')))
  const me = 'tin-robot.helper'
  for (let i = 0; i < 200 && !f.heard.some((h) => h.key === `tiny/presence/${me}` && h.value.model === 'tin (helper)'); i++) await wait(100)
  await wait(500)
  const alice = pki!.load('alice'), bob = pki!.load('bob'), stranger = pki!.load('stranger')
  const ask = (turn: string, from: string, command: string, who: Identity | null, more: { off?: number; hop?: number; change?: object; noTime?: boolean } = {}) => {
    const plain = { sender_id: from, turn_id: turn, command, hop: more.hop ?? 1, ...(more.noTime ? {} : { timestamp: Date.now() / 1000 - (more.off ?? 0) }) }
    return { ...(who ? who.seal(plain) : plain), ...more.change }
  }
  const good = ask('g1', 'tin-alice.x', 'first', alice)
  const sends = [
    good, good,
    ask('u1', 'tin-alice.x', 'unsigned', null),
    ask('s1', 'tin-alice.x', 'stranger', stranger),
    ask('o1', 'tin-alice.x', 'not bobs id', bob),
    ask('o2', 'tin-alicex.y', 'not alices id', alice),
    ask('o3', 'alice', 'not a tin id', alice),
    ask('t1', 'tin-alice.x', 'tampered', alice, { change: { command: 'rm -rf' } }),
    ask('c1', 'tin-alice.x', 'stale', alice, { off: 45 }),
    ask('c2', 'tin-alice.x', 'early', alice, { off: -45 }),
    ask('c3', 'tin-alice.x', 'timeless', alice, { noTime: true }),
    ask('h1', 'tin-alice.x', 'far', alice, { hop: 2 }),
    // one certificate, many ids: its own limit, not the unsigned one
    ...[1, 2, 3, 4, 5].map((i) => ask(`a${i}`, `tin-alice.p${i}`, `more ${i}`, alice)),
    ...[1, 2, 3, 4, 5, 6].map((i) => ask(`b${i}`, `tin-bob.p${i}`, `bob ${i}`, bob)),
    ask('z', 'tin-robot.asker', 'bye', pki!.load('robot')),
  ]
  for (const s of sends) {
    await f.put(`tiny/cmd/${me}`, s)
    await wait(120)
  }
  const r = await server.done
  const replies: Record<string, string[]> = {}
  for (const h of f.heard) {
    const k = /^tiny\/response\/([^/]+)\/([^/]+)$/.exec(h.key)
    if (!k) continue
    const signer = alice.verify(h.value, h.raw)
    assert.equal(signer.name, 'robot', h.raw)
    assert.equal(h.value.responder_id, me)
    ;(replies[`${k[1]} ${k[2]}`] ??= []).push(`${h.value.type} ${h.value.error ?? h.value.result ?? h.value.data ?? ''}`.replace(/is -?4\d\.\d s off/, 'is N s off').trimEnd())
  }
  await f.close()
  assert.equal(r.status, 0, r.err)
  return { out: r.out, replies }
}

test('a signed-only agent admits only its CA, the signer\'s own ids, fresh requests, and so many a minute per certificate, as under tin run', { skip }, async () => {
  const a = await signedServer('native')
  const ok = (t: string) => ['ack', `stream ok ${t}`, `turn_end ok ${t}`]
  const no = (why: string) => [`error Unverified: ${why}`]
  assert.deepEqual(a.replies, {
    'tin-alice.x g1': ok('first'),
    'tin-alice.x u1': no('the envelope is not signed; every peer on this mesh signs with its mesh certificate'),
    'tin-alice.x s1': no("alice was not issued by this mesh's CA"),
    'tin-alice.x o1': no('bob signed an ask for tin-alice.x, which is not its own'),
    'tin-alicex.y o2': no('alice signed an ask for tin-alicex.y, which is not its own'),
    'alice o3': no('alice signed an ask for alice, which is not its own'),
    'tin-alice.x t1': no('the envelope\'s signature by "alice" does not hold'),
    'tin-alice.x c1': no("the request is N s off this machine's clock; sync the clocks (NTP)"),
    'tin-alice.x c2': no("the request is N s off this machine's clock; sync the clocks (NTP)"),
    'tin-alice.x c3': no('a signed request needs its time t'),
    'tin-alice.x h1': ['error mesh hop limit reached (hop 2 > TINY_MESH_MAX_HOPS 1) — refusing to relay further'],
    ...Object.fromEntries([1, 2, 3, 4].map((i) => [`tin-alice.p${i} a${i}`, ok(`more ${i}`)])),
    'tin-alice.p5 a5': ['error rate limited: at most 20 asks a minute from alice'],
    ...Object.fromEntries([1, 2, 3, 4, 5].map((i) => [`tin-bob.p${i} b${i}`, ok(`bob ${i}`)])),
    'tin-bob.p6 b6': ['error rate limited: at most 20 asks a minute from bob'],
    'tin-robot.asker z': ['ack', 'stream bye', 'turn_end bye'],
  }, a.out)
  assert.doesNotMatch(a.out, /unsigned|stranger|not bobs|not alices|rm -rf|stale|timeless|far/)
  const b = await signedServer('tin run')
  assert.deepEqual(b.replies, a.replies, b.out)
  assert.equal(b.out, a.out)
})

const ANSWERS = `fn main() {
  let ps = mesh.peers().unwrap()
  for p in ps { if !p.id.contains(env("TAG")) { print("not isolated"); return } }
  for peer in ["tin-robot.{env("TAG")}", "duck-{env("TAG")}"] {
    match mesh.askWithin(peer, "hi", 2500ms) { Ok(a) => print(a)
      Err(e) => print(e.replace(env("TAG"), "TAG")) }
  }
  match mesh.askWithin("tin-bob.{env("TAG")}", "hi", 1s) { Ok(a) => print(a)
    Err(e) => print(e.replace(env("TAG"), "TAG")) }
}`

test('a signed ask takes only an answer signed by the certificate that owns the peer; the ask itself is signed', { skip }, async () => {
  for (const how of HOSTS) {
    const tag = randomBytes(4).toString('hex')
    const robot = pki!.load('robot'), bob = pki!.load('bob')
    // the stranger's robot: the same name from another CA
    issue(pki!.at('other-ca'), 'robot', pki!.at('stranger-robot-' + tag))
    const forged = loadIdentity(pki!.at('stranger-robot-' + tag))
    const f = await fakePeer()
    for (const id of [`tin-robot.${tag}`, `duck-${tag}`, `tin-bob.${tag}`]) f.beat(id)
    const asked = new Set<string>()
    const checked: string[] = []
    f.on((key, c) => {
      const to = /^tiny\/cmd\/(.+)$/.exec(key)?.[1]
      if (!to || asked.has(c.turn_id)) return
      asked.add(c.turn_id)
      const raw = f.heard.find((h) => h.key === key && h.value.turn_id === c.turn_id)!.raw
      checked.push(`${robot.verify(c, raw).name} ${Object.keys(c)}`)
      const body = (result: string) => ({ type: 'turn_end', responder_id: to, turn_id: c.turn_id, result, timestamp: Date.now() / 1000 })
      const send = (v: object) => f.put(`tiny/response/${c.sender_id}/${c.turn_id}`, v)
      ;(async () => {
        if (to.startsWith('duck-')) return void send(body('quack, unsigned'))
        if (to.startsWith('tin-bob')) return void send(body('bob did not sign'))
        await send(body('unsigned'))
        await send(forged.seal(body('another CA')))
        await send(bob.seal(body('signed, not the owner')))
        await send({ ...robot.seal(body('signed')), result: 'tampered' })
        await send(robot.seal(body('signed by the owner')))
      })()
    })
    const env = isolated(await freePort(), f.port, { TAG: tag, TIN_MESH_DISCOVER_MS: '2000', ...as('alice') })
    const r = await run(how, 'answers', ANSWERS, env).done
    await f.close()
    assert.equal(r.out, 'signed by the owner\nquack, unsigned\nmesh: tin-bob.TAG did not answer within 1000 ms\n', how + r.err)
    assert.deepEqual(checked, Array(3).fill('alice sender_id,turn_id,command,hop,timestamp,sig'), how)
  }
})

test('the identity in the home directory is used; one that does not load fails every call', { skip }, async () => {
  for (const where of ['.tin/mesh/identity', '.strands/mesh/identity']) {
    const f = await fakePeer()
    const h = home()
    mkdirSync(join(h, where), { recursive: true })
    cpSync(pki!.at('alice'), join(h, where), { recursive: true })
    const tag = randomBytes(4).toString('hex')
    f.beat(`duck-${tag}`)
    let who = ''
    f.on((key, c) => {
      if (!key.startsWith('tiny/cmd/')) return
      const heard = f.heard.find((x) => x.key === key)!
      who = `${pki!.load('robot').verify(c, heard.raw).name} ${c.sender_id}`
      f.put(`tiny/response/${c.sender_id}/${c.turn_id}`, { type: 'turn_end', responder_id: `duck-${tag}`, turn_id: c.turn_id, result: 'ok' })
    })
    const text = `fn main() {
  for p in mesh.peers().unwrap() { if p.id != "duck-" + env("TAG") { print("not isolated"); return } }
  print(mesh.askWithin("duck-" + env("TAG"), "hi", 2s).unwrap())
}`
    const r = await native(build('homeid', text), isolated(await freePort(), f.port, { HOME: h, TAG: tag, TIN_MESH_DISCOVER_MS: '1500' })).done
    await f.close()
    assert.equal(r.out, 'ok\n', r.err)
    assert.match(who, /^alice tin-alice\.[0-9a-f]{6}$/)
  }
  const broken = join(dir, 'broken-identity')
  cpSync(pki!.at('alice'), broken, { recursive: true })
  writeFileSync(join(broken, 'ca.pem'), 'junk')
  const calls = `fn main() {
  match mesh.peers() { Ok(_) => print("?")
    Err(e) => print(e) }
  match mesh.askWithin("duck", "hi", 1s) { Ok(_) => print("?")
    Err(e) => print(e) }
  match mesh.publish("lab/x", Null) { Ok(_) => print("?")
    Err(e) => print(e) }
  match mesh.subscribe("lab/x").next(1s) { Ok(_) => print("?")
    Err(e) => print(e) }
  match mesh.serve("helper") { Ok(_) => print("?")
    Err(e) => print(e) }
  match mesh.estop("lab", "device(*)") { Ok(_) => print("?")
    Err(e) => print(e) }
  match mesh.devices("lab") { Ok(_) => print("?")
    Err(e) => print(e) }
  match mesh.observe("lab", "arm") { Ok(_) => print("?")
    Err(e) => print(e) }
}`
  for (const [identity, why] of [[broken, `mesh: ${broken}/ca.pem is not a certificate`], ['/nonexistent', 'mesh: no ca.pem in /nonexistent (make one with `tin mesh cert NAME` or `python -m strands_robots.mesh cert NAME`)']]) {
    const r = await native(build('broken', calls), isolated(await freePort(), undefined, { TIN_MESH_IDENTITY: identity })).done
    assert.equal(r.out, `${why}\n`.repeat(8), r.err)
  }
  const js = await tinRun(source('broken', calls), isolated(await freePort(), undefined, { TIN_MESH_IDENTITY: '/nonexistent' })).done
  assert.notEqual(js.status, 0)
  assert.match(js.err, /no ca\.pem in \/nonexistent/)
})

// ── robots ──────────────────────────────────────────────────────────────────

/** A program on the strands fabric of this test only: its second session connects to the scripted peer. */
const robotEnv = async (port: number, extra: Record<string, string> = {}) => isolated(await freePort(), undefined, { TIN_MESH_STRANDS_CONNECT: `tcp/127.0.0.1:${port}`, ...extra })

const STOP = `fn main() {
  match mesh.estop(env("T"), "device(*)") { Ok(a) => print(a)
    Err(e) => print(e) }
  match mesh.estop("", "device(arm\\"1\\") ☃") { Ok(a) => print(a)
    Err(e) => print(e) }
  match mesh.estop("a/b", "device(*)") { Ok(a) => print(a)
    Err(e) => print(e) }
}`

test('estop goes out on the tenant\'s key at real-time priority, unbatched and blocking, before the program ends; as under tin run', { skip }, async () => {
  const seen: unknown[] = []
  for (const how of HOSTS) {
    const tenant = 'test-' + randomBytes(4).toString('hex')
    for (const identity of [{}, as('alice')]) {
      const f = await fakePeer()
      const env = await robotEnv(f.port, { T: tenant, TIN_MESH_TENANT: tenant + '-default', USER: 'tester', ...identity })
      const r = await run(how, 'stop', STOP, env).done
      await wait(300)
      const stops = f.heard.filter((h) => h.key.startsWith('strands/'))
      await f.close()
      assert.equal(r.out, 'true\ntrue\nmesh: tenant "a/b" must be letters, digits or _ . : -\n', how + r.err)
      assert.deepEqual(stops.map((s) => s.key), [`strands/${tenant}/@estop`, `strands/${tenant}-default/@estop`], how)
      const [one, two] = stops.map((s) => s.value)
      assert.match(one.device_id, 'TIN_MESH_IDENTITY' in identity ? /^tin-alice\.[0-9a-f]{6}$/ : /^tin-[A-Za-z0-9_-]+-[0-9a-f]{6}$/)
      assert.match(one.args.epoch, /^[0-9a-f]{32}$/)
      assert.notEqual(one.args.epoch, two.args.epoch)
      assert.ok(Math.abs(one.t - Date.now() / 1000) < 60)
      assert.match(one.args.by, /^tester@./)
      seen.push(stops.map((s) => ({ ...s.value, device_id: '', t: 0, tenant: s.value.tenant.replace(tenant, 'T'), args: { ...s.value.args, epoch: '' }, qos: s.qos })))
    }
  }
  assert.deepEqual(seen[2], seen[0])
  assert.deepEqual(seen[3], seen[1])
  const first = (seen[0] as any[])[0]
  assert.deepEqual(Object.keys(first), ['v', 'tenant', 'device_id', 'seq', 't', 'kind', 'name', 'args', 'qos'])
  assert.deepEqual(first.qos, ['real_time', true, 'block'])
})
