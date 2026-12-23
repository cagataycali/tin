// wsConnect in a native executable (src/native/wsc.c) against WebSocket servers written here on 127.0.0.1 (RFC 6455
// framing by hand, so the server can do what a library would not: fragment a message around a ping, close with any
// code, drop the connection, send too much, break the protocol). The same program must print the same thing under
// `tin run` (src/runtime.ts) and natively, over ws:// and over wss:// with a self-signed certificate.
// Skipped without wasm2c, Mbed TLS (sh scripts/install-native.sh) or openssl.
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { spawn, spawnSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import { mkdtempSync, readFileSync, writeFileSync } from 'node:fs'
import { createServer } from 'node:http'
import { createServer as createHttps } from 'node:https'
import type { AddressInfo, Socket } from 'node:net'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { findMbedtls, nativeAvailable } from '../src/native.ts'

const tin = join(import.meta.dirname, '..', 'bin', 'tin')
const dir = mkdtempSync(join(tmpdir(), 'tin-wsc-native-'))
const skip = !nativeAvailable() ? 'wasm2c (wabt) is not installed' : !findMbedtls() ? 'Mbed TLS is not installed (sh scripts/install-native.sh tls)' : false
const hasOpenssl = spawnSync('openssl', ['version']).status === 0

interface Seen { tokens: string[]; agents: string[]; unmasked: number; closes: number[] }

/** The upgrade handler both servers use: what each path and each message makes the server do. */
function upgrade(seen: Seen) {
  return (req: { url?: string; headers: Record<string, string | string[] | undefined> }, sock: Socket) => {
    sock.on('error', () => {})
    if (req.url === '/silent') return // never answers the upgrade
    if (req.url === '/refuse') return sock.end('HTTP/1.1 401 Unauthorized\r\ncontent-length: 0\r\n\r\n')
    seen.tokens.push(String(req.headers['x-token'] ?? ''))
    seen.agents.push(String(req.headers['user-agent'] ?? ''))
    const accept = createHash('sha1').update(req.headers['sec-websocket-key'] + '258EAFA5-E914-47DA-95CA-C5AB0DC85B11').digest('base64')
    sock.write(`HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Accept: ${req.url === '/badaccept' ? 'AAAA' : accept}\r\n\r\n`)
    const frame = (op: number, data: Buffer, fin = true) => {
      const n = data.length
      const head = n < 126 ? Buffer.from([(fin ? 0x80 : 0) | op, n]) : n < 65536 ? Buffer.from([(fin ? 0x80 : 0) | op, 126, n >> 8, n & 255]) : Buffer.concat([Buffer.from([(fin ? 0x80 : 0) | op, 127]), (() => { const b = Buffer.alloc(8); b.writeBigUInt64BE(BigInt(n)); return b })()])
      return Buffer.concat([head, data])
    }
    const send = (op: number, data: Buffer, fin = true) => sock.write(frame(op, data, fin))
    const close = (code?: number, reason = '') => {
      send(8, code === undefined ? Buffer.alloc(0) : Buffer.concat([Buffer.from([code >> 8, code & 255]), Buffer.from(reason)]))
      sock.end()
    }
    // protocol breaks a client must refuse (the native host says how; tin run only that it closed)
    if (req.url === '/badutf8') return void sock.write(frame(1, Buffer.from([0xc3, 0x28])))
    if (req.url === '/masked') return void sock.write(Buffer.from([0x81, 0x81, 1, 2, 3, 4, 0x41 ^ 1]))
    if (req.url === '/reserved') return void sock.write(Buffer.from([0xc1, 1, 0x41]))
    let buf = Buffer.alloc(0)
    let parts: Buffer[] = []
    sock.on('data', (d: Buffer) => {
      buf = Buffer.concat([buf, d])
      for (;;) {
        if (buf.length < 2) return
        const fin = (buf[0] & 0x80) !== 0
        const op = buf[0] & 15
        if (!(buf[1] & 0x80)) return void (seen.unmasked++, sock.destroy())
        let len = buf[1] & 127
        let at = 2
        if (len === 126) {
          if (buf.length < 4) return
          ;(len = buf.readUInt16BE(2)), (at = 4)
        } else if (len === 127) {
          if (buf.length < 10) return
          ;(len = Number(buf.readBigUInt64BE(2))), (at = 10)
        }
        if (buf.length < at + 4 + len) return
        const mask = buf.subarray(at, at + 4)
        const data = Buffer.from(buf.subarray(at + 4, at + 4 + len).map((b, i) => b ^ mask[i % 4]))
        buf = buf.subarray(at + 4 + len)
        if (op === 8) {
          seen.closes.push(data.length >= 2 ? data.readUInt16BE(0) : 1005)
          return close(1000)
        }
        if (op === 10 && data.toString() === 'p1') send(1, Buffer.from('pong ' + data.toString()))
        if (op === 9 || op === 10) continue
        parts.push(data)
        if (!fin) continue
        const whole = Buffer.concat(parts)
        parts = []
        const text = whole.toString()
        if (op === 2) send(2, Buffer.from([...whole].reverse()))
        else if (text === 'bye') return close(1000)
        else if (text === 'die') return void sock.destroy()
        else if (text === 'close4000') return close(4000, 'bye!')
        else if (text === 'close1001') return close(1001)
        else if (text === 'closenocode') return close()
        else if (text === 'two then 4000') return (send(1, Buffer.from('one')), send(1, Buffer.from('two')), close(4000, 'done'))
        else if (text === 'frag') (send(1, Buffer.from('ab'), false), send(9, Buffer.from('in between')), send(0, Buffer.from('c é'), true))
        else if (text === 'fragbin') (send(2, Buffer.from([1, 2]), false), send(0, Buffer.from([3]), false), send(0, Buffer.from([4]), true))
        else if (text === 'ping') send(9, Buffer.from('p1'))
        else if (text === 'headers') send(1, Buffer.from(`x-token=${req.headers['x-token']}`))
        else if (text === 'big') send(2, Buffer.alloc((16 << 20) + 1, 7))
        else if (text === 'most') send(2, Buffer.alloc(16 << 20, 7))
        else if (text === 'later') setTimeout(() => send(1, Buffer.from('late news')), 400)
        else if (text === 'many') for (let i = 0; i < 50; i++) send(1, Buffer.from(`m${i}`))
        else send(1, Buffer.from(`echo: ${text.length > 64 ? `${Buffer.byteLength(text)} bytes` : text}`))
      }
    })
  }
}

async function listen(tls?: { key: Buffer; cert: Buffer }) {
  const seen: Seen = { tokens: [], agents: [], unmasked: 0, closes: [] }
  const server = tls ? createHttps(tls) : createServer()
  server.on('upgrade', upgrade(seen) as any)
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', r))
  const port = (server.address() as AddressInfo).port
  return { port, seen, close: () => (server.closeAllConnections?.(), server.close()) }
}

function run(cmd: string, args: string[], env: Record<string, string> = {}): Promise<{ status: number | null; stdout: string; stderr: string }> {
  return new Promise((resolve) => {
    const p = spawn(cmd, args, { env: { ...process.env, ...env }, stdio: ['ignore', 'pipe', 'pipe'] })
    let stdout = '', stderr = ''
    p.stdout.on('data', (d) => (stdout += d))
    p.stderr.on('data', (d) => (stderr += d))
    p.on('close', (status) => resolve({ status, stdout, stderr }))
  })
}

/** The program both hosts run: every line is what one call gave. */
const program = (base: string) => `fn show(r: Result<Option<WsMessage>, string>): string => match r {
  Ok(Some(WsText(t))) => "text {t}"
  Ok(Some(WsBinary(b))) => if b.len > 16 { "{b.len} bytes" } else { "bytes {b.hex()}" }
  Ok(None) => "closed"
  Err(e) => "error {e}"
}
/// the handshake's failure up to its reason (tin run cannot say why a server refused, a native build can)
fn refused(r: Result<WsConn, string>): string => match r {
  Ok(_) => "open"
  Err(e) => e.slice(0, max(0, e.indexOf(" ("))) + " (...)"
}
fn main() {
  let ws = wsConnect("${base}/echo", [("x-token", "t1")]).unwrap()
  print(ws.send("héllo"))
  print(show(ws.recv()))
  print(ws.sendBytes(hexBytes("0102ff").unwrap()))
  print(show(ws.recv()))
  ws.send("frag").unwrap()
  print("fragmented around a ping: " + show(ws.recv()))
  ws.send("fragbin").unwrap()
  print("fragmented bytes: " + show(ws.recv()))
  ws.send("ping").unwrap()
  print("the server's ping answered: " + show(ws.recv()))
  ws.send("x".repeat(300000)).unwrap()
  print(show(ws.recv()))
  ws.send("headers").unwrap()
  print(show(ws.recv()))
  ws.send("most").unwrap()
  print("16 MiB: " + show(ws.recv()))
  ws.send("many").unwrap()
  var got = 0
  for i in 0..50 {
    match ws.recv() {
      Ok(Some(WsText(t))) => if t == "m{i}" { got += 1 }
      _ => {}
    }
  }
  print("in order: {got} of 50")
  ws.send("bye").unwrap()
  print("after bye: " + show(ws.recv()) + ", error() {ws.error()}")
  print(ws.send("late"))
  ws.close()
  for word in ["close4000", "close1001", "closenocode", "die", "big", "two then 4000"] {
    let w = wsConnect("${base}/echo", []).unwrap()
    w.send(word).unwrap()
    var seen: string[] = []
    for m in w {
      seen.push(show(Ok(Some(m))))
    }
    print("{word}: {seen} then {w.error()}")
    print("{word}: recv " + show(w.recv()))
    w.close()
  }
  let w2 = wsConnect("${base}/echo", []).unwrap()
  w2.close()
  print("after close(): {w2.error()} " + show(w2.recv()) + " {w2.send("x")}")
  // a recv that waits too long is given up; what comes later is still there
  let w3 = wsConnect("${base}/echo", []).unwrap()
  w3.send("later").unwrap()
  print("within 100ms: {within(spawn w3.recv(), 100ms).isSome()}")
  print("then: " + show(w3.recv()))
  w3.close()
  print(refused(wsConnect("${base}/refuse", [])))
  print(refused(wsConnect("${base}/badaccept", [])))
  print(refused(wsConnect("ws://127.0.0.1:1/x", [])))
  print(wsConnectWithin("${base}/silent", [], 300ms))
  print(wsConnect("ftp://127.0.0.1/x", []))
  print(wsConnect("${base}/x#part", []))
  print(wsConnect("ws://127.0.0.1:99999/x", []))
  print(wsConnect("${base}/echo", [("bad:name", "v")]))
}
`

async function both(base: string, env: { node: Record<string, string>; native: Record<string, string> }, name: string) {
  const f = join(dir, `${name}.tin`)
  writeFileSync(f, program(base))
  const exe = join(dir, name)
  const b = spawnSync(tin, ['build', f, '--native', '-o', exe], { encoding: 'utf8' })
  assert.equal(b.status, 0, b.stderr)
  const [node, native] = [await run(tin, ['run', f, '--no-env-file'], env.node), await run(exe, [], env.native)]
  return { node, native }
}

const want = (base: string) => [
  'Ok(6)',
  'text echo: héllo',
  'Ok(3)',
  'bytes ff0201',
  'fragmented around a ping: text abc é',
  'fragmented bytes: bytes 01020304',
  "the server's ping answered: text pong p1",
  'text echo: 300000 bytes',
  'text x-token=t1',
  '16 MiB: 16777216 bytes',
  'in order: 50 of 50',
  'after bye: closed, error() None',
  'Err("the WebSocket is closed")',
  `close4000: [] then Some("${base}/echo: closed with 4000 (bye!)")`,
  `close4000: recv error ${base}/echo: closed with 4000 (bye!)`,
  `close1001: [] then Some("${base}/echo: closed with 1001")`,
  `close1001: recv error ${base}/echo: closed with 1001`,
  'closenocode: [] then None',
  'closenocode: recv closed',
  `die: [] then Some("${base}/echo: closed with 1006")`,
  `die: recv error ${base}/echo: closed with 1006`,
  `big: [] then Some("${base}/echo: closed with 1009 (a message over 16 MiB)")`,
  `big: recv error ${base}/echo: closed with 1009 (a message over 16 MiB)`,
  `two then 4000: ["text one", "text two"] then Some("${base}/echo: closed with 4000 (done)")`,
  `two then 4000: recv error ${base}/echo: closed with 4000 (done)`,
  'after close(): None error the WebSocket is closed Err("the WebSocket is closed")',
  'within 100ms: false',
  'then: text late news',
  `${base}/refuse: the handshake failed (...)`,
  `${base}/badaccept: the handshake failed (...)`,
  'ws://127.0.0.1:1/x: the handshake failed (...)',
  `Err("${base}/silent: the handshake failed (no answer within 0.3 s)")`,
  'Err("ftp://127.0.0.1/x: a WebSocket URL starts with ws:// or wss://")',
  `Err("${base}/x#part: a WebSocket URL cannot have a #fragment")`,
  'Err("ws://127.0.0.1:99999/x: not a valid URL")',
  `Err("header 'bad:name' has a line break or a colon in the wrong place")`,
  '',
].join('\n')

test('native wsConnect over ws:// prints what tin run prints: text, bytes, fragments, pings, close codes, limits, timeouts, refusals', { skip, timeout: 240_000 }, async () => {
  const s = await listen()
  try {
    const base = `ws://127.0.0.1:${s.port}`
    const { node, native } = await both(base, { node: {}, native: {} }, 'plain')
    assert.equal(node.stdout, want(base), node.stderr)
    assert.equal(native.stdout, node.stdout, native.stderr)
    assert.equal(native.status, 0)
    assert.equal(s.seen.unmasked, 0, 'every client frame was masked')
    assert.deepEqual(s.seen.tokens.filter((t) => t === 't1').length, 2, 'the headers went with the handshake, on both')
    assert.ok(s.seen.closes.includes(1000), 'close() sent 1000')
  } finally {
    s.close()
  }
})

test('native wsConnect over wss:// trusts SSL_CERT_FILE, refuses an untrusted certificate, and says why', { skip: skip || (!hasOpenssl && 'openssl is not installed'), timeout: 240_000 }, async () => {
  const key = join(dir, 'key.pem'), cert = join(dir, 'cert.pem')
  const g = spawnSync('openssl', ['req', '-x509', '-newkey', 'ec', '-pkeyopt', 'ec_paramgen_curve:prime256v1', '-pkeyopt', 'ec_param_enc:named_curve', '-nodes', '-keyout', key, '-out', cert,
    '-days', '2', '-subj', '/CN=localhost', '-addext', 'subjectAltName=DNS:localhost,IP:127.0.0.1'], { encoding: 'utf8' })
  assert.equal(g.status, 0, g.stderr)
  const s = await listen({ key: readFileSync(key), cert: readFileSync(cert) })
  try {
    const base = `wss://localhost:${s.port}`
    const { node, native } = await both(base, { node: { NODE_EXTRA_CA_CERTS: cert }, native: { SSL_CERT_FILE: cert } }, 'tls')
    // tin run cannot tell 127.0.0.1:1 refused (its handshake has no words); over TLS the rest is the same
    assert.equal(node.stdout, want(base), node.stderr)
    assert.equal(native.stdout, node.stdout, native.stderr)
    const f = join(dir, 'untrusted.tin')
    writeFileSync(f, `fn main() { print(wsConnect("${base}/echo", [])) }\n`)
    const exe = join(dir, 'untrusted')
    assert.equal(spawnSync(tin, ['build', f, '--native', '-o', exe]).status, 0)
    const refused = await run(exe, [], { SSL_CERT_FILE: '' })
    assert.equal(refused.stdout, `Err("${base}/echo: the handshake failed (TLS certificate for localhost is not trusted: its issuer is not trusted)")\n`)
  } finally {
    s.close()
  }
})

test('native send: a message that went out is Ok, also when the server has closed before send returns', { skip, timeout: 120_000 }, async () => {
  // the close has to be there when send looks: this build waits 50 ms after each write to a socket
  const late = join(dir, 'late.h'), cc = join(dir, 'cc-late')
  writeFileSync(late, `#include <sys/types.h>
#include <sys/socket.h>
#include <unistd.h>
static inline ssize_t late_send(int fd, const void* p, size_t n, int flags) { ssize_t k = send(fd, p, n, flags); usleep(50000); return k; }
#define send late_send
`)
  writeFileSync(cc, `#!/bin/sh\nexec cc -include '${late}' "$@"\n`, { mode: 0o755 })
  const s = await listen()
  try {
    const url = `ws://127.0.0.1:${s.port}/echo`
    const f = join(dir, 'late.tin'), exe = join(dir, 'late')
    writeFileSync(f, `fn main() {
  for word in ["two then 4000", "close4000", "bye"] {
    let w = wsConnect("${url}", []).unwrap()
    print(w.send(word))
    var n = 0
    for m in w { n += 1 }
    print("{n} then {w.error()}")
    print(w.send("late"))
  }
}
`)
    const b = spawnSync(tin, ['build', f, '--native', '-o', exe], { encoding: 'utf8', env: { ...process.env, CC: cc } })
    assert.equal(b.status, 0, b.stderr)
    const r = await run(exe, [])
    assert.equal(r.stdout, [
      'Ok(13)', `2 then Some("${url}: closed with 4000 (done)")`, `Err("${url}: closed with 4000 (done)")`,
      'Ok(9)', `0 then Some("${url}: closed with 4000 (bye!)")`, `Err("${url}: closed with 4000 (bye!)")`,
      'Ok(3)', '0 then None', 'Err("the WebSocket is closed")', '',
    ].join('\n'), r.stderr)
  } finally {
    s.close()
  }
})

test('native wsConnect: a server that breaks the protocol, refuses, or answers the wrong key is named', { skip, timeout: 120_000 }, async () => {
  const s = await listen()
  try {
    const base = `ws://127.0.0.1:${s.port}`
    const f = join(dir, 'broken.tin')
    writeFileSync(f, `fn main() {
  for p in ["/badutf8", "/masked", "/reserved"] {
    let w = wsConnect("${base}" + p, []).unwrap()
    print(w.recv())
  }
  print(wsConnect("${base}/refuse", []))
  print(wsConnect("${base}/badaccept", []))
  print(wsConnect("ws://127.0.0.1:1/x", []))
  print(wsConnect("ws://no-such-host.invalid/x", []))
}
`)
    const exe = join(dir, 'broken')
    assert.equal(spawnSync(tin, ['build', f, '--native', '-o', exe]).status, 0)
    const r = await run(exe, [])
    assert.equal(r.stdout, [
      `Err("${base}/badutf8: closed with 1007 (text that is not UTF-8)")`,
      `Err("${base}/masked: closed with 1002 (the server masked a frame)")`,
      `Err("${base}/reserved: closed with 1002 (the server set a reserved bit)")`,
      `Err("${base}/refuse: the handshake failed (the server answered 401 Unauthorized, not 101 Switching Protocols)")`,
      `Err("${base}/badaccept: the handshake failed (the server's Sec-WebSocket-Accept is not the one for this key)")`,
      'Err("ws://127.0.0.1:1/x: the handshake failed (port 1 is blocked)")',
      'Err("ws://no-such-host.invalid/x: the handshake failed (cannot resolve host \'no-such-host.invalid\')")',
      '',
    ].join('\n'), r.stderr)
    // tin run fails the same connections, in fewer words
    const node = await run(tin, ['run', f, '--no-env-file'])
    assert.equal(node.stdout.split('\n').filter((l) => l.startsWith('Err(')).length, 7, node.stdout + node.stderr)
  } finally {
    s.close()
  }
})

const server = (base: string) => `/// Says what the echo server answers to text.
tool fn relay(text: string): string {
  match wsConnect("${base}/echo", [("x-token", "srv")]) {
    Ok(ws) => {
      ws.send(text).unwrap()
      let r = match ws.recv() {
        Ok(Some(WsText(t))) => t
        other => "{other}"
      }
      ws.close()
      r
    }
    Err(e) => e
  }
}
fn readN(ws: WsConn, n: int): string[] {
  var out: string[] = []
  for i in 0..n {
    match ws.recv() {
      Ok(Some(WsText(t))) => out.push(t)
      other => out.push("{other}")
    }
  }
  out
}
/// Relays words.
agent Relay {
  model: "mock"
  tools: [relay]
}
server S grants [net.listen, net.fetch, model] {
  get "/relay" (req) => relay("from a route")
  get "/tasks" (req) => {
    let ws = wsConnect("${base}/echo", []).unwrap()
    let reader = spawn readN(ws, 3)
    for w in ["a", "b", "c"] { ws.send(w).unwrap() }
    let got = await reader
    ws.close()
    join(got, ", ")
  }
  agents: [Relay]
}
`

test('a native server opens WebSockets: in a route, with a reader task beside the writer, and in an agent\'s tool', { skip, timeout: 240_000 }, async () => {
  const s = await listen()
  try {
    const base = `ws://127.0.0.1:${s.port}`
    const f = join(dir, 'server.tin')
    writeFileSync(f, server(base))
    const exe = join(dir, 'server')
    const b = spawnSync(tin, ['build', f, '--native', '-o', exe], { encoding: 'utf8' })
    assert.equal(b.status, 0, b.stderr)
    const answers: string[][] = []
    for (const [cmd, args] of [[tin, ['serve', f, '--port', '0', '--no-env-file']], [exe, ['--port', '0']]] as const) {
      const p = spawn(cmd, args as string[], { stdio: ['ignore', 'pipe', 'pipe'], env: { ...process.env, PORT: '0' } })
      try {
        let out = ''
        const port = await new Promise<number>((resolve, reject) => {
          const t = setTimeout(() => reject(new Error(`no port in ${out}`)), 60_000)
          const on = (d: Buffer) => {
            out += d
            const m = /(?:127\.0\.0\.1|localhost|0\.0\.0\.0):(\d+)/.exec(out)
            if (m && Number(m[1]) > 0) (clearTimeout(t), resolve(Number(m[1])))
          }
          p.stdout.on('data', on)
          p.stderr.on('data', on)
        })
        const get = (path: string, init?: RequestInit) => fetch(`http://127.0.0.1:${port}${path}`, init).then((r) => r.text())
        answers.push([await get('/relay'), await get('/tasks'), JSON.parse(await get('/agents/Relay', { method: 'POST', body: "relay 'hi there'" })).text])
      } finally {
        p.kill()
      }
    }
    assert.deepEqual(answers[0], ['echo: from a route', 'echo: a, echo: b, echo: c', 'mock: echo: hi there'])
    assert.deepEqual(answers[1], answers[0])
    assert.equal(s.seen.tokens.filter((t) => t === 'srv').length, 4)
  } finally {
    s.close()
  }
})
