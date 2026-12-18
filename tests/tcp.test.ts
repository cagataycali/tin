// std TCP (tcpConnect / tcpListen) under tin run: a Tin server and client, a Tin client against a
// Node server (line reads across chunks, EOF, timeouts, bytes), errors in the words every host uses, caps, taint.
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { createServer } from 'node:net'
import type { Socket } from 'node:net'
import { join } from 'node:path'
import { check } from '../src/compiler.ts'
import { runTin } from './helpers.ts'
import { mkdtempSync, writeFileSync } from 'node:fs'
import { spawn } from 'node:child_process'
import { tmpdir } from 'node:os'
import { nativeAvailable } from '../src/native.ts'

const dir = mkdtempSync(join(tmpdir(), 'tin-tcp-'))
let nth = 0
/** What src prints under tin run and as a native executable (the same text is the point). */
async function both(src: string): Promise<string[]> {
  const js = await runTin(src)
  const outs = [js.out + (js.error ?? '')]
  if (!nativeAvailable()) return outs
  const file = join(dir, `p${nth++}.tin`)
  writeFileSync(file, src)
  const b = spawnSync(tin, ['build', file, '--native', '-o', file + '.exe'], { encoding: 'utf8' })
  assert.equal(b.status, 0, b.stderr)
  outs.push(await new Promise<string>((res) => {
    const c = spawn(file + '.exe', [], { stdio: ['ignore', 'pipe', 'pipe'] })
    let o = ''
    c.stdout.on('data', (d) => (o += d))
    c.stderr.on('data', (d) => (o += d))
    c.on('close', () => res(o))
  }))
  return outs
}

const root = join(import.meta.dirname, '..')
const tin = join(root, 'bin/tin')

test('examples/net/tcp-echo.tin: a Tin listener, a task per connection, two clients, connection refused (tin run and native)', async () => {
  const { readFileSync } = await import('node:fs')
  for (const o of await both(readFileSync(join(root, 'examples/net/tcp-echo.tin'), 'utf8'))) assert.equal(o, 'echo: hello 0\necho: second line\necho: hello 1\necho: second line\nas expected: connection refused by 127.0.0.1:1\n')
})

/** A Node server that runs `serve` on each connection; its port. */
function nodeServer(serve: (s: Socket) => void): Promise<{ port: number; close: () => void }> {
  return new Promise((r) => {
    const srv = createServer(serve).listen(0, '127.0.0.1', () => r({ port: (srv.address() as { port: number }).port, close: () => srv.close() }))
  })
}

test('a Tin client: lines split across chunks and joined in one, \\r\\n, a last line without \\n, EOF → None', async () => {
  const s = await nodeServer((sock) => {
    sock.write('par')
    setTimeout(() => sock.write('tial\r\none\ntwo\nlast'), 30)
    setTimeout(() => sock.end(), 60)
  })
  try {
    const outs = await both(`fn main() {
  let c = tcpConnect("127.0.0.1", ${s.port}).unwrap()
  loop {
    match c.readLine() {
      Ok(Some(l)) => print("[{l}]")
      Ok(None) => { print("end"); break }
      Err(e) => { print("err {e}"); break }
    }
  }
}`)
    for (const o of outs) assert.equal(o, '[partial]\n[one]\n[two]\n[last]\nend\n')
  } finally {
    s.close()
  }
})

test('bytes both ways (0x00 and 0xFF kept), read(max) takes at most max, a timeout is an Err', async () => {
  const s = await nodeServer((sock) => sock.on('data', (d) => sock.write(Buffer.concat([d, Buffer.from([0, 255])]))))
  try {
    const outs = await both(`fn main() {
  let c = tcpConnect("127.0.0.1", ${s.port}).unwrap()
  c.writeBytes(bytesOf([1, 2, 3])).unwrap()
  var got: int[] = []
  while got.len < 5 {
    match c.read(2) {
      Ok(Some(b)) => { if b.len > 2 { print("too many") }; for i in 0..b.len { got.push(b.at(i)) } }
      _ => break
    }
  }
  print("{got}")
  c.timeout(100ms)
  match c.read(10) {
    Ok(_) => print("no timeout?")
    Err(e) => print("err: {e}")
  }
}`)
    for (const o of outs) assert.equal(o, '[1, 2, 3, 0, 255]\nerr: timed out\n')
  } finally {
    s.close()
  }
})

test('errors in the shared words: refused, cannot resolve, port in use, port out of range', async () => {
  const s = await nodeServer(() => {})
  try {
    const outs = await both(`fn show(r: Result<TcpConn, string>) => match r { Ok(_) => print("ok"), Err(e) => print(e) }
fn main() {
  show(tcpConnect("127.0.0.1", 1))
  show(tcpConnect("no-such-host.invalid", 80))
  show(tcpConnect("127.0.0.1", 70000))
  match tcpListen(${s.port}) { Ok(_) => print("listening?"), Err(e) => print(e) }
}`)
    for (const o of outs) assert.equal(o, `connection refused by 127.0.0.1:1\ncannot resolve host 'no-such-host.invalid'\nport 70000 is out of range (1 to 65535)\nport ${s.port} is already in use\n`)
  } finally {
    s.close()
  }
})

test('caps: net.connect and net.listen; a server needs them granted', () => {
  const r = spawnSync(tin, ['caps', '--json', join(root, 'examples/net/tcp-echo.tin')], { encoding: 'utf8' })
  assert.deepEqual(JSON.parse(r.stdout).main, ['net.connect', 'net.listen', 'output', 'spawn'])
  // where: literal hosts and ports, '*' for a computed part (l.port)
  assert.deepEqual(JSON.parse(r.stdout).mainNet, ['connect 127.0.0.1:*', 'connect 127.0.0.1:1', 'listen 127.0.0.1:0'])
  assert.throws(() => check('server S grants [net.listen] {\n  get "/" (req) => match tcpConnect("db.internal", 5432) { Ok(_) => "up", Err(e) => e }\n}\n'), /the handler of GET \/ needs 'net.connect', which server 'S' does not grant/)
})

test('taint: a model reply, a tool parameter, a request or network input may not choose the host or port (the .fails.tin examples); the program\'s own hosts and ports are fine', () => {
  for (const [f, re] of [
    ['tcp-model', /in main: a value from a model's reply chooses the host or port of a TCP connection without anyone approving it/],
    ['tcp-tool', /tool 'dial' lets the model choose the host or port of a TCP connection without anyone approving it/],
    ['tcp-request', /in GET \/probe\/:host: the request's input reaches the host or port of a TCP connection/],
  ] as const) {
    const r = spawnSync(tin, ['check', join(root, `examples/net/${f}.fails.tin`)], { encoding: 'utf8' })
    assert.notEqual(r.status, 0)
    assert.match(r.stderr, re)
  }
  // NET-B7: the port is where too — a parsed number does not clean it (6379 on localhost is Redis)
  assert.throws(() => check('server Probe grants [net.listen, net.connect] {\n  get "/p/:port" (req) => match tcpConnect("127.0.0.1", parseInt(req.params.getOr("port", "")).or(80)) { Ok(_) => "up", Err(e) => e }\n}\n'), /in GET \/p\/:port: the request's input reaches the host or port of a TCP connection/)
  assert.throws(() => check('tool fn dial(port: int): string => match tcpConnect("127.0.0.1", port) { Ok(_) => "ok", Err(e) => e }\nagent A { model: "mock", tools: [dial] }\nfn main() { print(A("x")) }\n'), /tool 'dial' lets the model choose the host or port of a TCP connection/)
  assert.throws(() => check('agent A { model: "mock" }\nfn main() { match tcpConnect("127.0.0.1", parseInt(A("pick a port")).or(80)) { Ok(_) => {}, Err(e) => print(e) } }\n'), /a value from a model's reply chooses the host or port of a TCP connection/)
  assert.throws(() => check('fn main() {\n  let c = tcpConnect("127.0.0.1", 9).unwrap()\n  match c.readLine() { Ok(Some(n)) => { match tcpConnect("127.0.0.1", parseInt(n).or(0)) { Ok(_) => {}, Err(_) => {} } }, _ => {} }\n}\n'), /data read from the network reaches the host or port of a TCP connection/)
  // the program's own ports are fine, a listener's own port included (it is not input)
  check('fn main() {\n  let l = tcpListen(0).unwrap()\n  let c = tcpConnect("127.0.0.1", l.port).unwrap()\n  print(c.readLine().unwrap().unwrap())\n}\n')
  assert.throws(() => check('agent A { model: "mock" }\nfn main() { match tcpListenOn(A("where?"), 8080) { Ok(_) => {}, Err(e) => print(e) } }\n'), /chooses the address or port a socket listens on/)
})

test('network input: what a socket gives may not reach a program to run (examples/net/tcp-read-exec.fails.tin); parsed numbers may', () => {
  const r = spawnSync(tin, ['check', join(root, 'examples/net/tcp-read-exec.fails.tin')], { encoding: 'utf8' })
  assert.match(r.stderr, /in main: data read from the network reaches a program to run or its arguments/)
  check('fn main() {\n  let c = tcpConnect("127.0.0.1", 9).unwrap()\n  match c.readLine() {\n    Ok(Some(n)) => { exec("echo", ["{parseInt(n).or(0)}"]); print(n); {} }\n    _ => {}\n  }\n}\n')
  assert.throws(() => check('fn main() {\n  let c = tcpConnect("127.0.0.1", 9).unwrap()\n  match c.readLine() { Ok(Some(f)) => { writeFile(f, "x"); {} }, _ => {} }\n}\n'), /data read from the network reaches a file path/)
})

test('UDP and DNS (tin run and native): datagrams with their sender, bytes kept, a recv timeout, resolve, a port in use; caps; taint', async () => {
  const src = (await import('node:fs')).readFileSync('/dev/null', 'utf8') + `fn main() {
  let a = udpBind(0).unwrap()
  let b = udpBind(0).unwrap()
  a.sendTextTo("127.0.0.1", b.port, "pose 1.5 2.0").unwrap()
  a.sendTo("127.0.0.1", b.port, bytesOf([0, 255, 7])).unwrap()
  let d1 = b.recvFrom().unwrap()
  print("{d1.data.textLossy()} from {d1.from}, its port: {d1.port == a.port}")
  let d2 = b.recvFrom().unwrap()
  print("{d2.data.len} bytes: {d2.data.at(0)} {d2.data.at(1)} {d2.data.at(2)}")
  b.timeout(50ms)
  match b.recvFrom() { Ok(_) => print("more?"), Err(e) => print("then: {e}") }
  print("localhost: {resolve("localhost").unwrap().len > 0}")
  match resolve("no-such-host.invalid") { Ok(_) => print("?"), Err(e) => print(e) }
  match udpBind(b.port) { Ok(_) => print("bound twice?"), Err(e) => print(e.replace("{b.port}", "N")) }
  match a.sendTo("127.0.0.1", b.port, bytesOf(filled(65508, 1))) { Ok(_) => print("too big?"), Err(e) => print(e) }
  a.close()
  b.close()
}`
  for (const o of await both(src)) assert.equal(o, "pose 1.5 2.0 from 127.0.0.1, its port: true\n3 bytes: 0 255 7\nthen: timed out\nlocalhost: true\ncannot resolve host 'no-such-host.invalid'\nport N is already in use\na datagram is at most 65507 bytes, not 65508\n")
  const { writeFileSync } = await import('node:fs')
  const f = join(dir, 'udp-caps.tin')
  writeFileSync(f, src)
  const r = spawnSync(tin, ['caps', '--json', f], { encoding: 'utf8' })
  assert.deepEqual(JSON.parse(r.stdout).mainNet, ['resolve localhost', 'resolve no-such-host.invalid', 'udp bind 127.0.0.1:*', 'udp bind 127.0.0.1:0', 'udp send 127.0.0.1:*'])
  assert.throws(() => check('agent A { model: "mock" }\nfn main() {\n  let s = udpBind(0).unwrap()\n  s.sendTextTo(A("where?"), 9999, "hi").or(0)\n}\n'), /a value from a model's reply chooses the host or port a datagram goes to/)
  assert.throws(() => check('agent A { model: "mock" }\nfn main() { print("{resolve(A("name?")).isOk()}") }\n'), /chooses a name looked up in DNS/)
  assert.throws(() => check('fn main() {\n  let s = udpBind(0).unwrap()\n  match s.recvFrom() { Ok(d) => { exec(d.data.textLossy(), []); {} }, Err(_) => {} }\n}\n'), /data read from the network reaches a program to run/)
  // the payload of a datagram may come from a model (only where it goes is the program's)
  check('agent A { model: "mock" }\nfn main() {\n  let s = udpBind(0).unwrap()\n  s.sendTextTo("127.0.0.1", 9999, A("what?")).or(0)\n}\n')
})

test('examples/net/udp-telemetry.tin: a sender task streams datagrams, the receiver notices gaps, a timeout ends it (tin run and native)', async () => {
  const { readFileSync } = await import('node:fs')
  for (const o of await both(readFileSync(join(root, 'examples/net/udp-telemetry.tin'), 'utf8'))) assert.equal(o, 'seq 0: shoulder 0.00 elbow 0.00\nseq 1: shoulder 0.10 elbow -0.05\nseq 2: shoulder 0.20 elbow -0.10\nseq 3: shoulder 0.30 elbow -0.15\nseq 4: shoulder 0.40 elbow -0.20\nstream ended (timed out)\n')
})

test('NET-B6: a listener whose program does not accept reads nothing and keeps at most 128 waiting (tin run)', async () => {
  const { spawn: sp } = await import('node:child_process')
  const { connect } = await import('node:net')
  const { writeFileSync } = await import('node:fs')
  const port = await new Promise<number>((r) => { const srv = createServer().listen(0, '127.0.0.1', () => { const p = (srv.address() as { port: number }).port; srv.close(() => r(p)) }) })
  const f = join(dir, 'noaccept.tin')
  writeFileSync(f, `fn main() {\n  let l = tcpListen(${port}).unwrap()\n  print("listening")\n  sleep(6s)\n  l.close()\n}\n`)
  const child = sp(tin, ['run', f], { stdio: ['ignore', 'pipe', 'pipe'] })
  try {
    await new Promise<void>((r) => child.stdout.on('data', (d) => /listening/.test(String(d)) && r()))
    const rss = () => Number(spawnSync('ps', ['-o', 'rss=', '-p', String(child.pid)], { encoding: 'utf8' }).stdout.trim()) / 1024
    const before = rss()
    const big = Buffer.alloc(1 << 20, 7)
    await Promise.all(Array.from({ length: 300 }, () => new Promise<void>((r) => {
      const s = connect(port, '127.0.0.1')
      s.on('connect', () => { s.write(big); setTimeout(() => (s.destroy(), r()), 1500) })
      s.on('error', () => r())
      s.on('close', () => r())
    })))
    const grew = rss() - before
    assert.ok(grew < 32, `RSS grew ${grew.toFixed(1)} MiB for 300 × 1 MiB sent to a listener that never accepts`)
  } finally {
    child.kill()
  }
})
