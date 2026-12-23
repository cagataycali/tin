// Bluetooth Messaging in std/mesh. The native pair use the pinned C core on both sides of a private stream.
// Scouting stays off throughout. Only the test library has the stream driver. The real driver must refuse to start.
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { spawn, spawnSync, execFileSync } from 'node:child_process'
import { createServer } from 'node:http'
import { copyFileSync, existsSync, mkdirSync, readFileSync } from 'node:fs'
import { join } from 'node:path'
import { homedir } from 'node:os'
import type { Duplex } from 'node:stream'
import { compile } from '../src/compiler.ts'
import { bundle } from '../src/modules.ts'
import { instantiate, type RuntimeOptions } from '../src/runtime.ts'
import { mockChat } from '../src/models.ts'
import { memMesh } from '../src/mesh-host.ts'
import { emptyTape } from '../src/tape.ts'
import { dir, root, tin, skip, skipPeer, fakePeer, source, isolated, freePort } from './mesh-native-helpers.ts'

function program(body: string) {
  const path = join(dir, 'bt.tin')
  const j = bundle(path, 'import "std/mesh"\n' + body)
  return compile(j.src, path, { segments: j.segments })
}
async function run(body: string, options: RuntimeOptions) {
  let output = ''
  const instance = await instantiate(program(body).wasm, { ...options, write: (s) => { output += s } })
  await instance.run()
  return output
}

const id = 'btm:' + 'a'.repeat(32)

test('Bluetooth is mesh taint, including names, private messages and the key of a publication', () => {
  const body = (expr: string) => `fn main() {
    let b = mesh.bluetooth("test").unwrap()
    ${expr}
  }`
  assert.deepEqual(program(body('print(b.serve())')).capabilities.report().main?.filter((s) => s.startsWith('mesh')).sort(), ['mesh', 'mesh.serve'])
  assert.throws(() => program('fn main() grants [] { print(mesh.bluetooth("test")) }'), /mesh/)
  for (const value of ['b.peers().unwrap()[0].name', 'b.receive(1s).unwrap().unwrap().text']) {
    assert.throws(() => program(body(`print(writeFile(${value}, "x"))`)), /mesh/)
    assert.throws(() => program(body(`print(b.publish(${value}, Null))`)), /mesh/)
  }
})

test('a Bluetooth address never falls back to the LAN and replay needs no radio', async () => {
  const mesh = memMesh()
  const outputs: string[] = []
  mesh.ask = async () => 'LAN'
  const body = `fn main() {
    let b = mesh.bluetooth("test").unwrap()
    print(b.id)
    print(b.peers().unwrap()[0].name)
    print(mesh.ask("helper", "hello").unwrap())
    print(mesh.ask("${id}", "question").unwrap())
    print(b.send("${id}", "note", 1s).unwrap())
    print(b.receive(1s).unwrap().unwrap().text)
    print(b.publish("lab/t", Num(3.0)).unwrap())
    print(b.subscribe("lab/*").handle)
  }`
  assert.match(await run(`fn main() { print(mesh.ask("${id}", "x")) }`, { mesh }), /Bluetooth Messaging needs/)
  mesh.bluetooth = {
    open: async () => id, peers: async () => [{ id, name: 'Blue', hops: 1, agent: true }],
    ask: async (to, text) => to + text, send: async (to, text) => { outputs.push(to, text) },
    receive: async () => ({ from: id, text: 'received' }), serve: async () => 83,
    put: async (topic, json) => { outputs.push(topic, json) },
    subscribe: async (topic) => { outputs.push(topic); return 42 },
  }
  const tape = emptyTape()
  const out = await run(body, { mesh, record: tape })
  assert.equal(out, `${id}\nBlue\nLAN\n${id}question\ntrue\nreceived\ntrue\n42\n`)
  assert.deepEqual(outputs, [id, 'note', 'lab/t', '3', 'lab/*'])
  assert.equal(await run(body, { replay: tape }), out)
  const bad = await run(`fn main() {
    print(mesh.bluetooth("ü".repeat(17)))
    let b = mesh.bluetooth("test").unwrap()
    print(b.send("test", "note", 1s))
    print(b.send("${id}", "ü".repeat(8193), 1s))
    print(mesh.ask("btm:short", "no LAN fallback"))
    print(b.publish("agents/x", Null))
    print(b.publish("tin/cmd/x", Null))
    print(b.publish("lab/x", Str("ü".repeat(160))))
    print(b.subscribe("**").next(1ms))
    mesh.serveOpen("open").unwrap()
    print(b.send("${id}", "x", 1s))
    print(b.publish("lab/x", Null))
  }`, { mesh, env: (name) => name === 'TIN_MESH_TRUSTED' ? '1' : undefined })
  assert.match(bad, /1 to 32 UTF-8 bytes/)
  assert.equal(bad.match(/32 lowercase hex/g)?.length, 2)
  assert.match(bad, /16384 bytes/)
  assert.match(bad, /agents\/… belongs/)
  assert.match(bad, /tin\/… belongs/)
  assert.match(bad, /320 bytes/)
  assert.match(bad, /wildcard first segment/)
  assert.equal(bad.match(/serveOpen/g)?.length, 2)
  assert.equal(outputs.length, 5)
})

test('a one-way Bluetooth turn never calls the host to reply or refuse', async () => {
  const mesh = memMesh()
  const answers: string[][] = []
  const turns = ['', '0123456789abcdef']
  mesh.take = async () => JSON.stringify({ from: id, turn: turns.shift(), hop: 1, by: '', text: 'hello' })
  mesh.answer = async (_, turn, text) => { answers.push([turn, text]) }
  const inbox = await run(`fn main() {
    let s = mesh.Served { handle: 83 }
    let note = s.next(1s).unwrap().unwrap()
    assert(note.isTell())
    print(s.reply(note, "ignore").unwrap())
    print(s.refuse(note, "ignore").unwrap())
    let q = s.next(1s).unwrap().unwrap()
    assert(!q.isTell())
    print(s.reply(q, "answer").unwrap())
  }`, { mesh })
  assert.equal(inbox, 'false\nfalse\ntrue\n')
  assert.deepEqual(answers, [['0123456789abcdef', 'answer']])
})

function lab() {
  return readFileSync(join(root, 'site/snippets/mesh-program.tin'), 'utf8')
    .replace('import "std/mesh"', '').replace('while true {', 'for i in 0..2 {')
}

test('Lab keeps serving after a missing answer receipt without replaying the question', async () => {
  const mesh = memMesh()
  mesh.bluetooth = {
    open: async () => id, serve: async () => 83, peers: async () => [], receive: async () => null,
    send: async () => {}, ask: async () => '', put: async () => {}, subscribe: async () => 0,
  }
  const turns = ['0123456789abcdef', '123456789abcdef0']
  const answers: string[] = []
  let next = 0
  mesh.take = async () => JSON.stringify({ from: id, turn: turns[next++], hop: 1, by: '', text: 'hi' })
  mesh.replyPart = async () => false
  mesh.answer = async (_, turn) => {
    answers.push(turn)
    if (turn === turns[0]) throw new Error('mesh: Bluetooth delivery was not confirmed in time')
  }
  const out = await run(lab(), { mesh, models: () => ({ model: 'mock', chat: mockChat }) })
  assert.deepEqual(answers, turns)
  assert.equal(out, id + '\nAnswer delivery unconfirmed\n')
})

test('a native Zenoh-only build refuses Bluetooth calls before opening a LAN session', { skip }, async () => {
  const exe = join(dir, 'without-radio')
  const file = source('without-radio', `fn main() {
    print(mesh.bluetooth("Tin"))
    print(mesh.askWithin("${id}", "private", 10ms))
    print(mesh.publish("btm://lab/t", Num(1.0)))
    print(mesh.subscribe("btm://lab/*").next(10ms))
  }`)
  execFileSync(tin, ['build', file, '--native', '-o', exe], { env: { ...process.env, TIN_MESH_BLUETOOTH: '0', TIN_BTM: '' } })
  const env = isolated(await freePort(), undefined, { TIN_MESH_CONNECT: 'invalid' })
  const out = execFileSync(exe, [], { env, encoding: 'utf8' })
  assert.equal(out.match(/needs a native build with TIN_MESH_BLUETOOTH=1/g)?.length, 4, out)
})

const lib = join(homedir(), '.tin', 'btm-0.2.0', (process.platform === 'darwin' ? 'macos-' : process.platform + '-') + process.arch)
const skipRadio = skip || !['darwin', 'linux'].includes(process.platform) || (!existsSync(join(lib, 'lib/libtinradio.a')) && 'sh scripts/install-native.sh bluetooth')
const pair = `fn main() {
  let b = mesh.bluetooth("Tin").unwrap()
  print(b.id)
  if args()[0] == "id" {
    print(b.serve())
    print(b.receive(5ms).unwrap())
    print(b.publish("agents/no", Null))
    print(b.publish("lab/x", Str("a".repeat(319))))
    print(b.send("name", "hey", 1s))
    return
  }
  if args()[0] == "server" {
    let readings = b.subscribe("lab/*/temp")
    let msg = b.receive(10s).unwrap().unwrap()
    let s = b.serve().unwrap()
    print(msg.text.len)
    print(readings.next(10s).unwrap().unwrap().stringify())
    let a = s.next(10s).unwrap().unwrap()
    print(a.from == msg.from)
    print(a.by == "")
    assert(!s.replyPart(a, "unrequested").unwrap())
    s.reply(a, "reply " + a.text).unwrap()
    let denied = s.next(6s).unwrap().unwrap()
    s.refuse(denied, "local detail").unwrap()
    for i in 0..8 {
      let q = s.next(6s).unwrap().unwrap()
      s.reply(q, q.text).unwrap()
    }
    print(s.next(2s).unwrap())
  } else {
    for i in 0..200 {
      if b.peers().unwrap().len > 0 { break }
      sleep(30ms)
    }
    let p = b.peers().unwrap()[0]
    print(p.hops)
    let peers = mesh.peers().unwrap()
    let pending = spawn mesh.askWithin(p.id, "no agent yet", 500ms)
    for peer in peers {
      print(peer.fabric)
      if peer.id == "lan-helper" { print(mesh.askWithin(peer.id, "ping", 3s).unwrap()) }
    }
    print(await pending)
    b.send(p.id, "ü".repeat(1024), 6s).unwrap()
    b.publish("lab/a/temp", Num(21.5)).unwrap()
    for i in 0..200 {
      if b.peers().unwrap()[0].agent { break }
      sleep(20ms)
    }
    print(b.peers().unwrap()[0].agent)
    let long = "hello".repeat(400)
    print(mesh.askWithin(p.id, long, 6s).unwrap() == "reply " + long)
    print(mesh.askWithin(p.id, "refuse", 6s))
    for i in 0..8 {
      assert(mesh.askWithin(p.id, "{i}", 6s).unwrap() == "{i}")
    }
    print(mesh.askWithin(p.id, "eleven", 6s))
    sleep(300ms)
  }
}`

test('native Bluetooth discovery, fragmented text, receipt, topic and agent turn alongside Zenoh', { skip: skipRadio }, async (t) => {
  const sim = join(dir, 'btm')
  mkdirSync(join(sim, 'lib'), { recursive: true })
  mkdirSync(join(sim, 'include'))
  for (const f of ['include/btm.h', 'lib/libbtm.a', ...(process.platform === 'darwin' ? ['bluetooth.plist'] : [])]) copyFileSync(join(lib, f), join(sim, f))
  const radio = join(sim, 'radio.o')
  execFileSync('cc', ['-c', '-I' + join(sim, 'include'), '-I' + join(root, 'src/native'), join(root, 'tests/fixtures/mesh-bluetooth-radio.c'), '-o', radio])
  execFileSync('ar', ['rcs', join(sim, 'lib/libtinradio.a'), radio])
  const build = (name: string, src: string, library: string) => {
    const exe = join(dir, name)
    execFileSync(tin, ['build', source(name, src), '--native', '-o', exe], { env: { ...process.env, TIN_BTM: library } })
    return exe
  }
  const real = build('radio', 'fn main() { print(mesh.bluetooth("offline")) }', lib)
  const env = isolated(await freePort(), undefined, { TIN_MESH_DISCOVER_MS: '1500', TEST_RADIO: 'a' })
  assert.match(execFileSync(real, [], { env, encoding: 'utf8' }), /disabled by TIN_MESH_SCOUTING=off/)
  const exe = build('pair', pair, sim)
  const info = spawnSync(exe, ['id'], { env: { ...env, TEST_ID_ONLY: '1' }, encoding: 'utf8' })
  assert.equal(info.status, 0, info.stderr)
  const alice = info.stdout.split('\n')[0]
  assert.match(alice, /^btm:[a-f0-9]{32}$/)
  assert.match(info.stdout, /TIN_MESH_BLUETOOTH_ALLOW.*\nNone\n.*agents\/… belongs.*\n.*320 bytes.*\n.*32 lowercase hex/)
  const peer = (role: string, env: Record<string, string>, program = exe) => {
    const p = spawn(program, [role], { env, stdio: ['ignore', 'pipe', 'pipe', 'pipe'], timeout: 30000 })
    let out = '', err = ''
    p.stdout.on('data', (s) => { out += s })
    p.stderr.on('data', (s) => { err += s })
    const link = p.stdio[3] as Duplex
    link.on('error', (e: NodeJS.ErrnoException) => { if (e.code !== 'ECONNRESET' && e.code !== 'EPIPE') throw e })
    return { link, output: () => out, done: new Promise<{ code: number | null; out: string; err: string }>((resolve) => p.on('close', (code) => resolve({ code, out, err }))) }
  }
  const receiver = {
    TEST_RADIO: 'b', TIN_MESH_BLUETOOTH_ALLOW: alice, TIN_MESH_UNSIGNED_PER_MIN: '240', TIN_MESH_PER_PEER_PER_MIN: '240',
  }
  const server = peer('server', isolated(await freePort(), undefined, receiver))
  const lan = skipPeer ? undefined : await fakePeer()
  lan?.beat('lan-helper')
  lan?.beat(alice) // Zenoh presence may not claim the Bluetooth namespace
  lan?.on((key, c) => {
    if (key === 'tiny/cmd/lan-helper' && c.command === 'ping')
      void lan.put(`tiny/response/${c.sender_id}/${c.turn_id}`, { responder_id: 'lan-helper', turn_id: c.turn_id, type: 'turn_end', result: 'pong' })
  })
  const client = peer('client', lan ? { ...env, TIN_MESH_CONNECT: 'tcp/127.0.0.1:' + lan.port } : env)
  client.link.pipe(server.link).pipe(client.link)
  const [s, c] = await Promise.all([server.done, client.done]).finally(() => lan?.close())
  if (lan) assert.ok(!lan.heard.some(({ key, value }) => key.startsWith('lab/') ||
    (key.includes('/cmd/') && (!key.endsWith('/lan-helper') || value.command !== 'ping'))))
  assert.deepEqual([s.code, c.code], [0, 0], JSON.stringify({ s, c }))
  assert.match(s.out, /^btm:[a-f0-9]{32}\n2048\n21.5\ntrue\ntrue\nNone\n$/)
  const bob = s.out.split('\n')[0]
  assert.equal(c.out, alice + (lan ? '\n0\ntiny\npong' : '\n0') + '\nbluetooth\nErr("mesh: Bluetooth peer did not answer in time")\ntrue\ntrue\n'
    + `Err("mesh: ${bob}: failed")\nErr("mesh: ${bob}: busy")\n`)

  await t.test('a private chat and a program question stream through two relays in series', async (t) => {
    const phone = join(dir, 'phone')
    execFileSync('cc', ['-I' + join(sim, 'include'), join(root, 'tests/fixtures/mesh-bluetooth-stream.c'),
      join(sim, 'lib/libbtm.a'), '-o', phone])
    // Run the documented program for exactly two turns. A local model fixture speaks
    // Ollama's protocol. It will not finish a response until the phone sees the pieces.
    const program = build('stream', lab(), sim)
    const client = peer('phone', env, phone)
    let streamed = 0
    const model = createServer(async (req, res) => {
      req.resume()
      res.writeHead(200, { 'content-type': 'application/x-ndjson' })
      const row = (content: string, done: boolean) => JSON.stringify({ model: 'offline', message: { role: 'assistant', content }, done }) + '\n'
      for (const token of ['Hi', ' there', '!']) {
        res.write(row(token, false))
        for (let i = 0; i < 200 && !res.destroyed; i++) {
          if ((client.output().match(/^[012]:Hi/gm) ?? []).length > streamed) { streamed++; break }
          await new Promise((resolve) => setTimeout(resolve, 10))
        }
      }
      res.end(row('', true))
    })
    t.after(() => { model.close(); model.closeAllConnections() })
    await new Promise<void>((ready) => model.listen(0, '127.0.0.1', ready))
    const port = (model.address() as { port: number }).port
    const server = peer('server', isolated(await freePort(), undefined, {
      ...receiver, TIN_MESH_BLUETOOTH_CHAT: '1', TIN_MODEL: 'ollama:offline', OLLAMA_HOST: 'http://127.0.0.1:' + port,
    }), program)
    client.link.pipe(server.link).pipe(client.link)
    const [run, app] = await Promise.all([server.done, client.done])
    assert.deepEqual([run.code, app.code], [0, 0], JSON.stringify({ run, app }))
    assert.equal(streamed, 6, 'each model fragment reached the phone before completion')
    const rows = app.out.trim().split('\n')
    const updates = ['0:Hi', '1:Hi there', '2:Hi there!']
    assert.deepEqual(rows.slice(0, -1), [...updates, 'Hi there!', ...updates])
    const response = JSON.parse(rows.at(-1)!)
    assert.deepEqual([response.id, response.type, response.text], ['000000000000cdef', 'answer', 'Hi there!'])
  })

  await t.test('agent tells wait behind an active ask, arrive once in order and never take a reply slot', async () => {
    const agent = join(dir, 'agent')
    execFileSync('cc', ['-I' + join(sim, 'include'), '-I' + join(root, 'src/native'),
      join(root, 'tests/fixtures/mesh-bluetooth-agent.c'), join(sim, 'lib/libbtm.a'), '-o', agent])
    const inbox = build('inbox', `fn main() {
      let b = mesh.bluetooth("Tin").unwrap()
      let s = b.serve().unwrap()
      b.send("${alice}", "start", 8s).unwrap()
      let question = s.next(6s).unwrap().unwrap()
      assert(!question.isTell() && question.text == "job 0")
      assert(s.replyPart(question, "an").unwrap())
      b.send(question.from, "taken", 6s).unwrap()
      assert(b.receive(6s).unwrap().unwrap().text == "done")
      print(s.next(20ms).unwrap())
      s.reply(question, "answer").unwrap()
      for i in 1..9 {
        let note = s.next(1s).unwrap().unwrap()
        assert(note.isTell() && note.text == "job {i}")
        assert(note.from == question.from && note.by == "" && note.hop == 1)
        assert(!s.replyPart(note, "no preview").unwrap())
        assert(!s.reply(note, "no reply").unwrap())
        assert(!s.refuse(note, "no refusal").unwrap())
      }
      print(s.next(100ms).unwrap())
      print(b.receive(100ms).unwrap())
    }`, sim)
    const serving = peer('server', isolated(await freePort(), undefined, receiver), inbox)
    const sender = peer('agent', { ...env, TEST_RADIO: 'a' }, agent)
    sender.link.pipe(serving.link).pipe(sender.link)
    const [serverResult, agentResult] = await Promise.all([serving.done, sender.done])
    assert.deepEqual([serverResult.code, agentResult.code], [0, 0], JSON.stringify({ serverResult, agentResult }))
    assert.equal(serverResult.out, 'None\nNone\nNone\n')
    const replies = agentResult.out.trim().split('\n').map((line) => JSON.parse(line))
    assert.equal(replies.find((m) => m.type === 'progress')?.seq, 1)
    assert.deepEqual(replies.map(({ type, id, text }) => [type, id, text]).sort(), [
      ['answer', '0000000000000000', 'answer'], ['error', '0000000000000009', 'busy'],
      ['progress', '0000000000000000', 'an'],
    ])
  })
})
