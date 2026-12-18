// std/mesh in native executables (src/native/mesh.c over zenoh-c): two binaries talking, a binary and tin run on one
// mesh, a scripted hostile peer, and what is refused. Skipped without wabt and zenoh-c (sh scripts/install-native.sh
// zenoh); the tests with another host also need @diskette/dialtone in ~/.tin/mesh.
// Every program here is isolated (tests/mesh-native-helpers.ts).
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { randomBytes } from 'node:crypto'
import { existsSync, readFileSync, statSync, writeFileSync } from 'node:fs'
import { homedir, hostname } from 'node:os'
import { join } from 'node:path'
import { findMbedtls, findZenoh } from '../src/native.ts'
import { compile } from '../src/compiler.ts'
import { bundle } from '../src/modules.ts'
import { instantiate } from '../src/runtime.ts'
import { nodeFs } from '../src/fs-node.ts'
import { build, dir, fakePeer, freePort, isolated, native, root, skip, skipPeer, source, start, tin, tinRun } from './mesh-native-helpers.ts'

// ── two native executables ──────────────────────────────────────────────────

const SUB = `fn main() {
  let s = mesh.subscribe("lab/*/temp")
  let ps = mesh.peers().unwrap()
  for p in ps { print("peer {p.fabric} {p.model} {p.id.startsWith("tin-")} {p.host.len > 0} {p.tools.len}") }
  for i in 0..5 {
    match s.next(8s) { Ok(Some(j)) => print(j.stringify())
      Ok(None) => print("none")
      Err(e) => print(e) }
  }
}`
const PUB = `fn main() {
  let ps = mesh.peers().unwrap()
  for p in ps { print("peer {p.fabric} {p.model} {p.id.startsWith("tin-")} {p.host.len > 0} {p.tools.len}") }
  if ps.len != 1 { print("not isolated: {ps.len}"); return }
  mesh.publish("lab/a/temp", Num(21.5)).unwrap()
  mesh.publish("lab/a/hum", Num(40.0)).unwrap()
  mesh.publish("lab/b/temp", Str("hot \\"q\\" ☃ 😀\\n")).unwrap()
  mesh.publish("lab/c/temp", Obj([("a", Arr([Null, Bool(true)]))])).unwrap()
  mesh.publish("lab/d/temp", Str("x".repeat(200000) + "end")).unwrap()
}`
const SENT = ['21.5', '"hot \\"q\\" ☃ 😀\\n"', '{"a":[null,true]}', `"${'x'.repeat(200000)}end"`, 'none']

async function pubSub(sub: string, pub: string) {
  const a = await freePort(), b = await freePort()
  const s = native(sub, isolated(a))
  if (spawnSync('lsof', ['-v']).status === 0) {
    let sockets: string[] = []
    for (let i = 0; i < 50 && !sockets.length; i++) {
      await new Promise((r) => setTimeout(r, 100))
      sockets = spawnSync('lsof', ['-nP', '-a', '-p', String(s.child.pid), '-i'], { encoding: 'utf8' }).stdout.trim().split('\n').slice(1)
    }
    assert.ok(sockets.length >= 1 && sockets.every((l) => /TCP 127\.0\.0\.1:/.test(l)), `only loopback TCP:\n${sockets.join('\n')}`)
  } else await new Promise((r) => setTimeout(r, 700))
  const p = await native(pub, isolated(b, a)).done
  const r = await s.done
  assert.equal(p.out, 'peer tiny tin true true 0\n', p.err)
  assert.equal(p.status, 0, p.err)
  assert.equal(r.out, ['peer tiny tin true true 0', ...SENT, ''].join('\n'), r.err)
  assert.equal(r.status, 0, r.err)
}

test('two native executables: each lists the other; publishes arrive in order, byte for byte, the last ones too', { skip }, async () => {
  await pubSub(build('sub', SUB), build('pub', PUB))
})

// ── native and tin run ──────────────────────────────────────────────────────

const BOTH = `fn main() {
  let s = mesh.subscribe("lab/{env("MINE")}/*")
  let ps = mesh.peers().unwrap()
  if ps.len != 1 { print("not isolated: {ps.len}"); return }
  print("peer {ps[0].fabric} {ps[0].model} {ps[0].tools.len}")
  sleep(500ms)
  mesh.publish("lab/{env("THEIRS")}/greeting", Obj([("from", Str(env("MINE"))), ("n", Num(1.5))])).unwrap()
  match s.next(10s) { Ok(Some(j)) => print(j.stringify())
    Ok(None) => print("none")
    Err(e) => print(e) }
  sleep(1s)
}`

for (const first of ['native', 'tin run'] as const) {
  test(`native and tin run on one mesh: peers and publish/subscribe both ways (${first} listens)`, { skip: skipPeer }, async () => {
    const exe = build('both', BOTH), file = join(dir, 'both.tin')
    const a = await freePort(), b = await freePort()
    const run = (who: string, env: Record<string, string>) => (who === 'native' ? native(exe, env) : tinRun(file, env))
    const second = first === 'native' ? 'tin run' : 'native'
    const x = run(first, isolated(a, undefined, { MINE: 'one', THEIRS: 'two' }))
    await new Promise((r) => setTimeout(r, 1200))
    const y = run(second, isolated(b, a, { MINE: 'two', THEIRS: 'one' }))
    const [rx, ry] = await Promise.all([x.done, y.done])
    assert.equal(rx.out, 'peer tiny tin 0\n{"from":"two","n":1.5}\n', rx.err)
    assert.equal(ry.out, 'peer tiny tin 0\n{"from":"one","n":1.5}\n', ry.err)
    assert.equal(rx.status, 0, rx.err)
    assert.equal(ry.status, 0, ry.err)
  })
}

const SERVER = (how: string) => `fn main() {
  let s = mesh.${how}("helper").unwrap()
  for i in 0..40 {
    match s.next(1s) {
      Ok(Some(a)) => if a.text == "no" { s.refuse(a, "I don't do that").unwrap() } else if a.text == "quiet" { print("ignored") } else { s.reply(a, "HELPER: {a.text.upper()} hop {a.hop} {a.from.startsWith("tin-")}").unwrap() }
      Ok(None) => print("")
      Err(e) => print(e)
    }
  }
}`
const ASKER = `fn main() {
  let ps = mesh.peers().unwrap()
  if ps.len != 1 || ps[0].model != "tin (helper)" { print("not isolated: {ps.len}"); return }
  print("peer {ps[0].tools} {ps[0].fabric}")
  for text in ["hello ☃ \\"q\\"", "no", "quiet"] {
    match mesh.askWithin(ps[0].id, text, 1500ms) { Ok(a) => print(a)
      Err(e) => print(e.replace(ps[0].id, "ID")) }
  }
}`

type Host = 'native' | 'tin run'
async function askServer(how: string, env: Record<string, string>, serves: Host = 'tin run', asks: Host = 'native') {
  const a = await freePort(), b = await freePort()
  const run = (who: Host, name: string, text: string, e: Record<string, string>) => (who === 'native' ? native(build(name, text), e) : tinRun(source(name, text), e))
  const server = run(serves, 'server-' + how, SERVER(how), isolated(a, undefined, env))
  await new Promise((r) => setTimeout(r, 2500))
  const asker = await run(asks, 'asker', ASKER, isolated(b, a)).done
  server.child.kill('SIGKILL')
  await server.done
  assert.equal(asker.status, 0, asker.err + server.got.err)
  return { asker: asker.out, server: server.got }
}

for (const [serves, asks] of [['tin run', 'native'], ['native', 'native'], ['native', 'tin run']] as const) {
  test(`serveOpen under ${serves}, asked by ${asks}: the answer, a refusal, a timeout`, { skip: skipPeer }, async () => {
    const r = await askServer('serveOpen', { TIN_MESH_TRUSTED: '1' }, serves, asks)
    assert.equal(r.asker, 'peer ["helper"] tiny\nHELPER: HELLO ☃ "Q" hop 1 true\nmesh: ID: I don\'t do that\nmesh: ID did not answer within 1500 ms\n', r.server.err)
    assert.match(r.server.out, /ignored/)
    assert.match(r.server.err, /^mesh: serving helper as tin-[A-Za-z0-9_-]+-helper \(open: unsigned asks; the tiny fabric is cleartext\)$/m)
  })
}

// ── a hostile peer ──────────────────────────────────────────────────────────

const VICTIM = `fn main() {
  let s = mesh.subscribe("lab/in")
  let ps = mesh.peers().unwrap()
  for p in ps { print("{p.id} [{p.host}] [{p.model}] {p.tools} {p.fabric}") }
  for p in ps { if !p.id.contains(env("TAG")) { print("not isolated"); return } }
  let peer = "fake-" + env("TAG")
  for text in ["ping", "err"] {
    match mesh.askWithin(peer, text, 3s) { Ok(a) => print(a)
      Err(e) => print(e) }
  }
  if env("OVER") == "1" {
    for text in ["huge", "deep"] {
      match mesh.askWithin(peer, text, 2500ms) { Ok(a) => print("{a.len}")
        Err(e) => print(e) }
    }
    match mesh.askWithin(peer, "chunks", 30s) { Ok(a) => print("{a.len}")
      Err(e) => print(e) }
  }
  match mesh.askWithin("helper", "which", 3s) { Ok(a) => print(a)
    Err(e) => print(e) }
  match mesh.askWithin("twice", "which", 3s) { Ok(a) => print(a)
    Err(e) => print(e) }
  mesh.publish("lab/out", Str("send")).unwrap()
  for i in 0..4 {
    match s.next(1500ms) { Ok(Some(j)) => print(j.stringify())
      Ok(None) => print("none")
      Err(e) => print(e) }
  }
}`

async function hostile(over: boolean, command: (env: Record<string, string>) => ReturnType<typeof start>) {
  const tag = randomBytes(4).toString('hex')
  const peer = `fake-${tag}`
  const f = await fakePeer()
  // presence: what is kept, cut or dropped
  f.beat(peer, { hostname: 'h'.repeat(255) + '😀tail', model: 'm\u0000"x', tools: ['ok_tool', 'bad/tool', 7, 'x'.repeat(200), 'b'] })
  f.beat(`both-${tag}`, { hostname: 'two', tools: 'none' })
  f.beat(`both-${tag}`, {}, 'devduck')
  f.beat(`duck-${tag}`, { model: 5 }, 'devduck')
  f.beat(`tin-a-${tag}.helper`)
  f.beat(`tin-b-${tag}.twice`)
  f.beat(`tin-c-${tag}.twice`)
  f.rawBeat(`tiny/presence/evil-${tag}`, JSON.stringify({ instance_id: 'evil/**' }))
  f.rawBeat(`tiny/presence/junk-${tag}`, `{"instance_id":"junk-${tag}",}`)
  f.rawBeat(`tiny/presence/arr-${tag}`, '["instance_id"]')
  const asked = new Set<string>()
  f.on((key, c) => {
    if (key.startsWith('lab/out')) {
      const big = Buffer.from(JSON.stringify('B'.repeat(5 << 20)))
      ;(async () => {
        if (over) await f.put('lab/in', big)
        await f.put('lab/in', Buffer.concat([Buffer.from('"bad '), Buffer.from([0xff, 0xe2, 0x28, 0xed, 0xa0, 0x80]), Buffer.from('"')]))
        await f.put('lab/in', '"ok"')
      })()
      return
    }
    const to = /^tiny\/cmd\/(.+)$/.exec(key)?.[1]
    if (!to || asked.has(c.turn_id)) return
    asked.add(c.turn_id)
    const send = (body: object | string, turn = c.turn_id) => f.put(`tiny/response/${c.sender_id}/${turn}`, typeof body === 'string' ? body : { responder_id: to, turn_id: turn, ...body })
    ;(async () => {
      if (c.command === 'ping') {
        await send({ responder_id: `duck-${tag}`, type: 'turn_end', result: 'forged by another peer' })
        await send({ type: 'turn_end', result: 'another turn' }, '00000000')
        await send('{"type":"turn_end"')
        await send(`{"responder_id":"${to}","turn_id":"${c.turn_id}","type":"turn_end","result":"trailing"} x`)
        await send({ responder_id: undefined, type: 'turn_end', result: 'nobody' })
        await send({ type: 'ack' })
        await send({ type: 'stream', chunk_type: 'reasoning', data: 'hmm' })
        await send({ type: 'stream', chunk_type: null, data: 'po' })
        await send({ type: 'stream', data: 5 })
        await send({ type: 'stream', chunk_type: 'text', data: 'ng' })
        await send({ type: 'turn_end', result: '' })
      } else if (c.command === 'err') await send({ type: 'error', error: 'mesh hop limit reached' })
      else if (c.command === 'huge') await send({ type: 'turn_end', result: 'H'.repeat(5 << 20) })
      else if (c.command === 'deep') await send(`{"responder_id":"${to}","turn_id":"${c.turn_id}","type":"turn_end","result":"deep","x":${'['.repeat(2000)}${']'.repeat(2000)}}`)
      // 18 MiB of stream, none of it dropped on the way
      else if (c.command === 'chunks') for (let i = 0; i < 18; i++) await f.put(`tiny/response/${c.sender_id}/${c.turn_id}`, { responder_id: to, turn_id: c.turn_id, type: 'stream', data: 'c'.repeat(1 << 20) }, { congestionControl: 'block' })
      else await send({ type: 'turn_end', result: `served by ${to.replace(tag, 'TAG')}` })
    })()
  })
  const r = await command(isolated(await freePort(), f.port, { TAG: tag, OVER: over ? '1' : '0', TIN_MESH_DISCOVER_MS: '6500' })).done
  const heard = [...f.heard]
  await f.close()
  return { ...r, out: r.out.replaceAll(tag, 'TAG'), tag, heard }
}

const SEEN = [
  `both-TAG [two] [] [] tiny`,
  `duck-TAG [] [] [] devduck`,
  `fake-TAG [${'h'.repeat(255)}�] [m\u0000"x] ["ok_tool", "b"] tiny`,
  `tin-a-TAG.helper [] [] [] tiny`,
  `tin-b-TAG.twice [] [] [] tiny`,
  `tin-c-TAG.twice [] [] [] tiny`,
]

test('a hostile peer: presence is filtered, only the asked peer answers its turn, oversized and too deep messages are dropped', { skip: skipPeer }, async () => {
  const victim = build('victim', VICTIM)
  const r = await hostile(true, (env) => native(victim, env))
  assert.equal(r.status, 0, r.err)
  assert.equal(r.out, [
    ...SEEN,
    'pong',
    'mesh: fake-TAG: mesh hop limit reached',
    'mesh: fake-TAG did not answer within 2500 ms',
    'mesh: fake-TAG did not answer within 2500 ms',
    'mesh: fake-TAG: the answer is over 16 MiB',
    'served by tin-a-TAG.helper',
    'mesh: 2 peers serve "twice" (tin-b-TAG.twice, tin-c-TAG.twice): ask one by its id',
    '"bad ��(���"', '"ok"', 'none', 'none', '',
  ].join('\n'), r.err)
  assert.match(r.err, /mesh: dropped a message of \d+ bytes/)
  // what the executable sent: presence (twice by now: the heartbeat), and each ask on both namespaces with one turn
  const beats = r.heard.filter((h) => /^tiny\/presence\/tin-/.test(h.key) && !h.key.includes(r.tag))
  assert.ok(beats.length >= 2, `heartbeats: ${beats.length}`)
  const me = beats[0].value
  assert.deepEqual(Object.keys(me), ['instance_id', 'hostname', 'model', 'timestamp', 'platform', 'cwd', 'started', 'tools', 'tool_count', 'system_prompt', 'python_version', 'node_version'])
  assert.deepEqual([me.model, me.cwd, me.tools, me.system_prompt, me.platform], ['tin', '', [], '', `${process.platform}-${process.arch}`])
  assert.ok(r.heard.some((h) => h.key === `devduck/presence/${me.instance_id}`))
  const ping = r.heard.filter((h) => h.key.endsWith(`/cmd/fake-${r.tag}`) && h.value.command === 'ping')
  assert.deepEqual(ping.map((p) => p.key.split('/')[0]).sort(), ['devduck', 'tiny'])
  const c = ping[0].value
  assert.deepEqual(Object.keys(c), ['sender_id', 'turn_id', 'command', 'hop', 'timestamp'])
  assert.deepEqual([c.sender_id, c.hop, ping[1].value.turn_id], [me.instance_id, 1, c.turn_id])
  assert.match(c.turn_id, /^[0-9a-f]{8}$/)
  assert.ok(Math.abs(c.timestamp - Date.now() / 1000) < 120)
})

test('the same hostile peer, the same lines under tin run', { skip: skipPeer }, async () => {
  const file = source('victim-js', VICTIM)
  const r = await hostile(false, (env) => tinRun(file, env))
  assert.equal(r.out, [
    ...SEEN,
    'pong',
    'mesh: fake-TAG: mesh hop limit reached',
    'served by tin-a-TAG.helper',
    'mesh: 2 peers serve "twice" (tin-b-TAG.twice, tin-c-TAG.twice): ask one by its id',
    '"bad ��(���"', '"ok"', 'none', 'none', '',
  ].join('\n'), r.err)
})

// ── tasks ───────────────────────────────────────────────────────────────────

const TASKS = `fn ask(text: string): string => match mesh.askWithin("fake-{env("TAG")}", text, 6s) { Ok(a) => a
  Err(e) => e.replace(env("TAG"), "TAG") }
fn sample(s: mesh.Sub): string => match s.next(8s) { Ok(Some(j)) => j.stringify()
  _ => "nothing" }
fn tick(): int {
  for i in 0..3 {
    sleep(300ms)
    print("tick")
  }
  3
}
fn main() {
  let s = mesh.subscribe("lab/task")
  let ps = mesh.peers().unwrap()
  if ps.len != 1 || !ps[0].id.contains(env("TAG")) { print("not isolated"); return }
  let slow = spawn ask("slow")
  let fast = spawn ask("fast")
  let got = spawn sample(s)
  let ticks = spawn tick()
  print(await fast)
  print(await ticks)
  print(await slow)
  print(await got)
  print(spawn ask("never") |> within(200ms))
  let dropped = spawn sample(s)
  dropped.stop()
  mesh.publish("lab/ready", Null).unwrap()
  print(sample(s))
}`

test('asks and next() wait as tasks: others run meanwhile, answers come as they arrive, a stopped one takes no sample', { skip: skipPeer }, async () => {
  const outputs: string[] = []
  const exe = build('tasks', TASKS), file = join(dir, 'tasks.tin')
  for (const how of ['native', 'tin run']) {
    const tag = randomBytes(4).toString('hex')
    const f = await fakePeer()
    f.beat(`fake-${tag}`)
    f.on((key, c) => {
      if (key === 'lab/ready') return void f.put('lab/task', '"second"')
      const to = /^tiny\/cmd\/(.+)$/.exec(key)?.[1]
      const after = { fast: 20, slow: 1800 }[c?.command as 'fast' | 'slow']
      if (!to || after === undefined) return
      setTimeout(async () => {
        await f.put(`tiny/response/${c.sender_id}/${c.turn_id}`, { responder_id: to, turn_id: c.turn_id, type: 'turn_end', result: `${c.command} answered` })
        if (c.command === 'slow') await f.put('lab/task', '"first"')
      }, after)
    })
    const env = isolated(await freePort(), f.port, { TAG: tag, TIN_MESH_DISCOVER_MS: '1500' })
    const r = await (how === 'native' ? native(exe, env) : tinRun(file, env)).done
    await f.close()
    assert.equal(r.status, 0, r.err)
    outputs.push(r.out)
  }
  assert.equal(outputs[0], 'fast answered\ntick\ntick\ntick\n3\nslow answered\n"first"\nNone\n"second"\n', outputs[0])
  assert.equal(outputs[1], outputs[0])
})

// ── admission ───────────────────────────────────────────────────────────────

const SERVED = `fn main() {
  let s = mesh.serveOpen("helper").unwrap()
  for i in 0..150 {
    match s.next(200ms) {
      Ok(Some(a)) => {
        print("ask {a.turn} {a.from} {a.hop} [{a.by}] {a.text.len}")
        if a.text == "bye" {
          assert(s.replyPart(a, "by").unwrap())
          assert(s.replyPart(a, "e").unwrap())
          s.reply(a, "bye").unwrap()
          return
        }
        if a.text == "nap" { sleep(2500ms) }
        if !a.text.startsWith("hold") {
          match s.reply(a, "ok " + a.text.slice(0, min(a.text.len, 20))) { Ok(_) => {}
            Err(e) => print(e) }
        }
      }
      Ok(None) => {}
      Err(e) => print(e)
    }
  }
}`

type Send = [from: string, turn: string, command: unknown, more?: { hop?: unknown; ns?: string; broadcast?: boolean }] | number

/** Run SERVED on a host against a scripted peer: what the program printed, and every reply by turn. */
async function served(how: Host, env: Record<string, string>, script: (me: string) => Send[]) {
  const f = await fakePeer()
  const e = isolated(await freePort(), f.port, { TIN_MESH_TRUSTED: '1', ...env })
  const server = how === 'native' ? native(build('served', SERVED), e) : tinRun(source('served', SERVED), e)
  const wait = (ms: number) => new Promise((r) => setTimeout(r, ms))
  const id = () => f.heard.find((h) => /^tiny\/presence\//.test(h.key) && h.value.model === 'tin (helper)')?.value.instance_id as string | undefined
  for (let i = 0; i < 200 && !id(); i++) await wait(100)
  const me = id()!
  assert.ok(me, 'the server announced itself: ' + server.got.err)
  assert.match(me, /^tin-[A-Za-z0-9_-]+-helper$/)
  await wait(500)
  for (const s of script(me)) {
    if (typeof s === 'number') { await wait(s); continue }
    const [from, turn, command, more = {}] = s
    const ns = more.ns ?? 'tiny'
    await f.put(more.broadcast ? `${ns}/broadcast` : `${ns}/cmd/${me}`, { sender_id: from, turn_id: turn, command, ...('hop' in more ? { hop: more.hop } : {}), timestamp: Date.now() / 1000 })
    await wait(120)
  }
  const r = await server.done
  const replies: Record<string, string[]> = {}
  for (const h of f.heard) {
    const k = /^(tiny|devduck)\/response\/([^/]+)\/([^/]+)$/.exec(h.key)
    if (!k) continue
    assert.equal(h.value.responder_id, me)
    assert.equal(h.value.turn_id, k[3])
    assert.ok(Math.abs(h.value.timestamp - Date.now() / 1000) < 120)
    ;(replies[`${k[1]} ${k[2]} ${k[3]}`] ??= []).push(`${h.value.type} ${h.value.error ?? h.value.result ?? h.value.data ?? ''}`.trimEnd())
  }
  await f.close()
  assert.equal(r.status, 0, r.err)
  return { out: r.out, replies }
}

const answered = (text: string) => ['ack', `stream ok ${text}`, `turn_end ok ${text}`]

test('admission, native and tin run alike: hops, repeats, bad ids, one turn once, 4 in flight, per sender, the answer time', { skip: skipPeer }, async () => {
  const script = (me: string): Send[] => [
    ['u1', 'a1', 'hi'], ['u1', 'a1', 'hi again'],
    ['u1', 'a2', 'far', { hop: 2 }], ['u1', 'a3', 'far', { hop: ' 0x3 ' }], ['u1', 'a4', 'far', { hop: [7] }], ['u1', 'a5', 'near', { hop: 'many' }],
    ['bad/id', 'b1', 'x'], ['u1', 'b*', 'x'], [me, 'b2', 'x'], ['u1', 'b3', 5], ['u'.repeat(129), 'b4', 'x'],
    ['u1', 'd1', 'duck', { ns: 'devduck' }], ['u1', 'c1', 'all', { broadcast: true }],
    ['r', 'r1', 'one'], ['r', 'r2', 'two'], ['r', 'r3', 'three'], ['r', 'r4', 'four'], ['r', 'r5', 'five'], ['r', 'r6', 'six'],
    ['u2', 'l1', 'x'.repeat(63_999) + '😀tail'],
    ['h1', 'w1', 'hold'], ['h2', 'w2', 'hold'], ['h3', 'w3', 'hold'], ['h4', 'w4', 'hold'], ['h5', 'w5', 'hold'], ['h6', 'w1', 'mine now'], 2200,
    ['h7', 'w7', 'hold'], ['h8', 'n1', 'nap'], 3000,
    ['u3', 'z1', 'bye'],
  ]
  const env = { TIN_MESH_ANSWER_MS: '1500', TIN_MESH_UNSIGNED_PER_MIN: '600' }
  const a = await served('native', env, script)
  const hop = (n: number) => [`error mesh hop limit reached (hop ${n} > TINY_MESH_MAX_HOPS 1) — refusing to relay further`]
  const late = ['ack', 'error no answer within 1500 ms']
  assert.deepEqual(a.replies, {
    'tiny u1 a1': answered('hi'), 'tiny u1 a2': hop(2), 'tiny u1 a3': hop(3), 'tiny u1 a4': hop(7), 'tiny u1 a5': answered('near'),
    'devduck u1 d1': answered('duck'), 'tiny u1 c1': answered('all'),
    'tiny r r1': answered('one'), 'tiny r r2': answered('two'), 'tiny r r3': answered('three'), 'tiny r r4': answered('four'), 'tiny r r5': answered('five'),
    'tiny r r6': ['error rate limited: at most 20 asks a minute from r'],
    'tiny u2 l1': answered('x'.repeat(20)),
    'tiny h1 w1': late, 'tiny h2 w2': late, 'tiny h3 w3': late, 'tiny h4 w4': late,
    'tiny h5 w5': ['error busy: 4 asks are already being answered'],
    'tiny h6 w1': ['error a turn with this id is already being answered'],
    'tiny h7 w7': late, 'tiny h8 n1': late,
    'tiny u3 z1': ['ack', 'stream by', 'stream e', 'turn_end bye'],
  }, a.out)
  assert.match(a.out, /^ask a1 u1 1 \[\] 2$/m)
  assert.match(a.out, /^ask l1 u2 1 \[\] 64002$/m) // 63999 and U+FFFD for the half of the pair at the cut
  assert.match(a.out, /^mesh: no open ask n1$/m)
  const b = await served('tin run', env, script)
  assert.deepEqual(b.replies, a.replies, b.out)
  assert.equal(b.out, a.out)
})

test('unsigned asks share one limit however many names send them, as under tin run', { skip: skipPeer }, async () => {
  const script = (): Send[] => [...Array.from({ length: 8 }, (_, i): Send => [`s${i}`, `g${i}`, 'q']), 4000, ['last', 'z', 'bye']]
  const a = await served('native', {}, script), b = await served('tin run', {}, script)
  for (let i = 0; i < 8; i++) assert.deepEqual(a.replies[`tiny s${i} g${i}`], i < 5 ? answered('q') : ['error rate limited: this agent takes at most 30 unsigned asks a minute'], `s${i}`)
  assert.deepEqual(b.replies, a.replies)
})

const SERVE_RULES = `fn why(r: Result<mesh.Served, string>) {
  match r { Ok(_) => print("serving")
    Err(e) => print(e) }
}
fn main() {
  if env("TIN_MESH_TRUSTED") != "1" {
    why(mesh.serveOpen("helper"))
    why(mesh.serve("helper"))
    return
  }
  why(mesh.serveOpen("a/b"))
  why(mesh.serve("helper"))
  print(mesh.publish("lab/x", Null).isOk())
  let s = mesh.serveOpen("helper").unwrap()
  why(mesh.serveOpen("other"))
  match mesh.askWithin("a/b", "hi", 10ms) { Ok(_) => print("?")
    Err(e) => print(e) }
  match mesh.publish("lab/x", Null) { Ok(_) => print("?")
    Err(e) => print(e) }
  match mesh.publish("tiny/x", Null) { Ok(_) => print("?")
    Err(e) => print(e) }
  let other = mesh.Served { handle: s.handle + 1 }
  match other.next(10ms) { Ok(_) => print("?")
    Err(e) => print(e) }
  let forged = mesh.Ask { turn: "t9", from: "f", hop: 1, by: "", text: "x" }
  match s.reply(forged, "y") { Ok(_) => print("?")
    Err(e) => print(e) }
  match other.refuse(forged, "y") { Ok(_) => print("?")
    Err(e) => print(e) }
  match s.next(10ms) { Ok(None) => print("no ask")
    _ => print("?") }
  let sub = mesh.Sub { handle: s.handle }
  match sub.next(10ms) { Ok(_) => print("?")
    Err(e) => print(e) }
}`

test('who may serve, and what a serveOpen agent may no longer do, in tin run\'s words', { skip: skipPeer }, async () => {
  const exe = build('rules', SERVE_RULES), file = join(dir, 'rules.tin')
  for (const [env, lines] of [[{}, 2], [{ TIN_MESH_TRUSTED: '1' }, 12]] as const) {
    const e = async () => isolated(await freePort(), undefined, { TIN_MESH_DISCOVER_MS: '100', ...env })
    const a = await native(exe, await e()).done, b = await tinRun(file, await e()).done
    assert.equal(b.status, 0, b.err)
    assert.equal(a.status, 0, a.err)
    assert.equal(a.out, b.out, a.err)
    assert.equal(a.out.trim().split('\n').length, lines, a.out)
    assert.doesNotMatch(a.out, /^(serving|\?)$/m)
  }
})

test('a native agent refuses to serve under an id another program already holds', { skip: skipPeer }, async () => {
  const f = await fakePeer()
  const id = `tin-${hostname().split('.')[0].replace(/[^A-Za-z0-9_-]/g, '-')}-dup`
  f.beat(id, { started: '2020-01-01T00:00:00.000Z' })
  const exe = build('dup', 'fn main() {\n  match mesh.serveOpen("dup") { Ok(_) => print("serving")\n    Err(e) => print(e) }\n}')
  const r = await native(exe, isolated(await freePort(), f.port, { TIN_MESH_TRUSTED: '1' })).done
  await f.close()
  assert.equal(r.out, `mesh: ${id} is already on the mesh (another program serves dup from this machine)\n`, r.err)
})

// ── what is refused ─────────────────────────────────────────────────────────

const KEYS = `fn main() {
  for k in ["lab/*", "strands/lab/@estop", "tiny/cmd/x", "devduck/x", "tin/x", "strands/lab/arm1/rpc/act", "", "a//b", "a b", "lab/\\"q\\""] {
    match mesh.publish(k, Null) { Ok(_) => print("sent {k}")
      Err(e) => print(e) }
  }
  for k in ["tiny/response/**", "strands/lab/@estop", "**", "*", "*/cmd/*", "*/**", "devduck/*", "a b", "", "lab/a*"] {
    match mesh.subscribe(k).next(10ms) { Ok(_) => print("?")
      Err(e) => print(e) }
  }
  for who in ["a/b", "x/**", "", "x".repeat(129), "é"] {
    match mesh.askWithin(who, "hi", 10ms) { Ok(_) => print("?")
      Err(e) => print(e) }
  }
  let forged = mesh.Sub { handle: 7 }
  match forged.next(10ms) { Ok(_) => print("?")
    Err(e) => print(e) }
}`

test('the refused keys and peer ids, in tin run\'s words', { skip: skipPeer }, async () => {
  const exe = build('keys', KEYS)
  const a = await native(exe, isolated(await freePort(), undefined, { TIN_MESH_DISCOVER_MS: '100' })).done
  const b = await tinRun(join(dir, 'keys.tin'), isolated(await freePort(), undefined, { TIN_MESH_DISCOVER_MS: '100' })).done
  assert.equal(b.status, 0, b.err)
  assert.equal(a.out, b.out, a.err)
  assert.equal(a.out.trim().split('\n').length, 26)
  assert.doesNotMatch(a.out, /^(sent|\?)/m)
})

test('only a program that imports std/mesh links zenoh; WASI says no, a native server builds (tests/mesh-native-server.test.ts runs it)', { skip }, () => {
  const mesh = build('keys', KEYS)
  writeFileSync(join(dir, 'plain.tin'), 'fn main() { print("hi") }\n')
  const none = { ...process.env, TIN_ZENOH: '/nonexistent' }
  const plain = spawnSync(tin, ['build', 'plain.tin', '--native', '-o', 'plain'], { cwd: dir, env: none, encoding: 'utf8' })
  assert.equal(plain.status, 0, plain.stderr)
  assert.ok(statSync(mesh).size > statSync(join(dir, 'plain')).size + 4_000_000)
  const missing = spawnSync(tin, ['build', 'keys.tin', '--native', '-o', 'x'], { cwd: dir, env: none, encoding: 'utf8' })
  assert.equal(missing.status, 1)
  assert.match(missing.stderr, /this program uses std\/mesh, so --native links zenoh-c 1\.10\.1 statically, which was not found\.\ninstall it with: .*sh -s zenoh/)
  const unsigned = spawnSync(tin, ['build', 'keys.tin', '--native', '-o', 'x'], { cwd: dir, env: { ...process.env, TIN_MBEDTLS: '/nonexistent' }, encoding: 'utf8' })
  assert.equal(unsigned.status, 1)
  assert.match(unsigned.stderr, /this program uses std\/mesh, so --native links Mbed TLS 3\.6\.7 for mesh signatures, which was not found\./)
  const wasi = spawnSync(tin, ['build', 'keys.tin', '--target', 'wasi'], { cwd: dir, encoding: 'utf8' })
  assert.equal(wasi.status, 1)
  assert.match(wasi.stderr, /--target wasi does not support the mesh \(std\/mesh\) yet \(tin build --native does\)/)
  writeFileSync(join(dir, 'srv.tin'), 'import "std/mesh"\nserver Api grants [net.listen(8080), mesh] {\n  get "/peers" (req) => "{mesh.peers().unwrap().len}"\n}\n')
  const server = spawnSync(tin, ['build', 'srv.tin', '--native', '-o', 'srv'], { cwd: dir, encoding: 'utf8' })
  assert.equal(server.status, 0, server.stderr)
  const wasiServer = spawnSync(tin, ['build', 'srv.tin', '--target', 'wasi'], { cwd: dir, encoding: 'utf8' })
  assert.equal(wasiServer.status, 1)
  assert.match(wasiServer.stderr, /--target wasi does not support the mesh \(std\/mesh\) yet \(tin build --native does\)/)
})

const zig = spawnSync('zig', ['version']).status === 0
const crossSkip = skip || (!zig ? 'zig is not on PATH' : ['linux-x64', 'linux-arm64'].some((t) => !findZenoh(t) || !findMbedtls(t)) ? 'zenoh-c or Mbed TLS for Linux is not installed (TIN_ZENOH_TARGET=linux-x64-musl sh scripts/install-native.sh zenoh; TIN_TLS_TARGET=linux-x64 with CC and AR from zig for tls)' : false)
/** e_machine of a 64-bit ELF file */
const elfMachine = (path: string) => { const b = readFileSync(path); return b.subarray(0, 4).toString('latin1') === '\x7fELF' ? b.readUInt16LE(18) : 0 }

test('--cross links a static Linux executable with zenoh-c in it (linked here, not run)', { skip: crossSkip }, () => {
  build('keys', KEYS)
  for (const [target, machine] of [['linux-x64', 62], ['linux-arm64', 183]] as const) {
    const r = spawnSync(tin, ['build', 'keys.tin', '--native', '--cross', target, '-o', target], { cwd: dir, encoding: 'utf8' })
    assert.equal(r.status, 0, r.stderr)
    assert.equal(elfMachine(join(dir, target)), machine)
    assert.ok(statSync(join(dir, target)).size > 5_000_000)
  }
})

test('tinc build --native makes a mesh program that behaves as tin\'s does, and says the same when zenoh-c is missing', { skip }, async () => {
  const file = join(root, 'compiler/tinc.tin')
  const j = bundle(file, readFileSync(file, 'utf8'))
  const tinc = compile(j.src, file, { segments: j.segments }).wasm
  const runTinc = async (args: string[], vars: Record<string, string>) => {
    let err = ''
    const was = process.cwd()
    process.chdir(dir)
    try {
      const inst = await instantiate(tinc, { args, fs: nodeFs, env: (n) => (n === 'PWD' ? dir : vars[n]), write: () => {}, writeErr: (s) => (err += s) })
      try { await inst.run(); return { status: 0, err } } catch (e: any) { return { status: e.code as number, err } }
    } finally {
      process.chdir(was)
    }
  }
  const vars = { PATH: process.env.PATH!, HOME: homedir() }
  for (const [name, text] of [['sub', SUB], ['pub', PUB]]) {
    source(name, text)
    const r = await runTinc(['build', name + '.tin', '--native', '-o', 'tinc-' + name], vars)
    assert.equal(r.status, 0, r.err)
  }
  assert.ok(existsSync(join(dir, 'tinc-sub')))
  if (!crossSkip) {
    const r = await runTinc(['build', 'pub.tin', '--native', '--cross', 'linux-arm64', '-o', 'tinc-arm'], vars)
    assert.equal(r.status, 0, r.err)
    assert.equal(elfMachine(join(dir, 'tinc-arm')), 183)
  }
  await pubSub(join(dir, 'tinc-sub'), join(dir, 'tinc-pub'))
  for (const missing of ['TIN_ZENOH', 'TIN_MBEDTLS']) {
    const none = { ...vars, [missing]: '/nonexistent' }
    const want = spawnSync(tin, ['build', 'sub.tin', '--native', '-o', 'x'], { cwd: dir, env: { ...process.env, ...none }, encoding: 'utf8' })
    const got = await runTinc(['build', 'sub.tin', '--native', '-o', 'x'], none)
    assert.equal(got.status, want.status)
    assert.equal(got.err.replace(/^tinc build/gm, 'tin build'), want.stderr, missing)
  }
})
