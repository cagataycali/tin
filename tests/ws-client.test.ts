// wsConnect: a WebSocket client in Tin, against a small echo server written here (RFC 6455 framing).
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { spawnSync, spawn } from 'node:child_process'
import { createServer } from 'node:http'
import { createHash } from 'node:crypto'
import { mkdtempSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import type { Socket } from 'node:net'

const tin = join(import.meta.dirname, '..', 'bin', 'tin')

/** An echo server: text back as "echo: <text>", binary back reversed; "bye" closes; "die" drops the socket; the auth header is checked. */
function echoServer(): Promise<{ port: number; close: () => void; seen: string[] }> {
  const seen: string[] = []
  const server = createServer()
  server.on('upgrade', (req, sock: Socket) => {
    seen.push(String(req.headers['x-token'] ?? ''))
    if (req.headers['x-token'] === 'bad') return sock.end('HTTP/1.1 401 Unauthorized\r\n\r\n')
    const accept = createHash('sha1').update(req.headers['sec-websocket-key'] + '258EAFA5-E914-47DA-95CA-C5AB0DC85B11').digest('base64')
    sock.write(`HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Accept: ${accept}\r\n\r\n`)
    const send = (op: number, data: Buffer) => {
      const head = data.length < 126 ? Buffer.from([0x80 | op, data.length]) : Buffer.from([0x80 | op, 126, data.length >> 8, data.length & 255])
      sock.write(Buffer.concat([head, data]))
    }
    let buf = Buffer.alloc(0)
    sock.on('data', (d: Buffer) => {
      buf = Buffer.concat([buf, d])
      for (;;) {
        if (buf.length < 2) return
        const op = buf[0] & 15
        let len = buf[1] & 127
        let at = 2
        if (len === 126) (len = buf.readUInt16BE(2)), (at = 4)
        if (buf.length < at + 4 + len) return
        const mask = buf.subarray(at, at + 4)
        const data = Buffer.from(buf.subarray(at + 4, at + 4 + len).map((b, i) => b ^ mask[i % 4]))
        buf = buf.subarray(at + 4 + len)
        if (op === 8) return void (send(8, Buffer.from([3, 232])), sock.end())
        if (op === 1 && data.toString() === 'bye') return void (send(8, Buffer.from([3, 232])), sock.end())
        if (op === 1 && data.toString() === 'die') return void sock.destroy()
        if (op === 1) send(1, Buffer.from('echo: ' + data.toString()))
        if (op === 2) send(2, Buffer.from([...data].reverse()))
      }
    })
    sock.on('error', () => {})
  })
  return new Promise((resolve) => server.listen(0, '127.0.0.1', () => resolve({ port: (server.address() as { port: number }).port, close: () => server.close(), seen })))
}

const run = (src: string) =>
  new Promise<{ status: number | null; stdout: string; stderr: string }>((resolve) => {
    const dir = mkdtempSync(join(tmpdir(), 'tin-ws-'))
    writeFileSync(join(dir, 'main.tin'), src)
    const p = spawn(process.execPath, [tin, 'run', join(dir, 'main.tin'), '--no-env-file'], { stdio: ['ignore', 'pipe', 'pipe'] })
    let stdout = ''
    let stderr = ''
    p.stdout.on('data', (d) => (stdout += d))
    p.stderr.on('data', (d) => (stderr += d))
    p.on('close', (status) => resolve({ status, stdout, stderr }))
  })

test('wsConnect: send text and bytes, recv them back, None after the server closes, headers on the handshake', async () => {
  const s = await echoServer()
  try {
    const r = await run(`fn main() {
  let ws = wsConnect("ws://127.0.0.1:${s.port}/echo", [("x-token", "t1")]).unwrap()
  print(ws.send("héllo"))
  print(ws.recv())
  print(ws.sendBytes(hexBytes("0102ff").unwrap()))
  match ws.recv() {
    Ok(Some(WsBinary(b))) => print(b.hex())
    other => print(other)
  }
  ws.send("bye").unwrap()
  print(ws.recv())
  print(ws.send("late").isErr())
  ws.close()
  print(wsConnect("ws://127.0.0.1:${s.port}/echo", [("x-token", "bad")]).isErr())
  print(wsConnect("ws://127.0.0.1:1/none", []).isErr())
}
`)
    assert.equal(r.stdout, ['Ok(6)', 'Ok(Some(WsText("echo: héllo")))', 'Ok(3)', 'ff0201', 'Ok(None)', 'true', 'true', 'true', ''].join('\n'), r.stderr)
    assert.equal(r.status, 0)
    assert.equal(s.seen[0], 't1')
    assert.ok(s.seen.slice(1).every((x) => x === 'bad'))
  } finally {
    s.close()
  }
})

test('for msg in ws: walks messages until a normal close (error() is None), and ends on a dropped connection (error() is Some)', async () => {
  const s = await echoServer()
  try {
    const r = await run(`fn main() {
  let ws = wsConnect("ws://127.0.0.1:${s.port}/echo", []).unwrap()
  ws.send("a").unwrap()
  ws.send("b").unwrap()
  ws.send("bye").unwrap()
  for i, msg in ws {
    match msg {
      WsText(t) => print("{i}: {t}")
      WsBinary(b) => print("{i}: {b.len} bytes")
    }
  }
  print("clean: {ws.error().isNone()}")
  let w2 = wsConnect("ws://127.0.0.1:${s.port}/echo", []).unwrap()
  w2.send("die").unwrap()
  var n = 0
  for msg in w2 { n += 1 }
  print("dropped: {n} {w2.error().isSome()}")
  let w3 = wsConnect("ws://127.0.0.1:${s.port}/echo", []).unwrap()
  w3.close()
  print("closed: {w3.error().isNone()} {w3.recv()}")
}
`)
    assert.equal(r.stdout, ['0: echo: a', '1: echo: b', 'clean: true', 'dropped: 0 true', 'closed: true Err("the WebSocket is closed")', ''].join('\n'), r.stderr)
    assert.equal(r.status, 0)
  } finally {
    s.close()
  }
})

test('wsConnect needs net; a request input may not choose the URL; WASI refuses it with the reason (natively it runs: tests/ws-client-native.test.ts)', () => {
  const dir = mkdtempSync(join(tmpdir(), 'tin-ws-c-'))
  writeFileSync(join(dir, 'caps.tin'), 'fn main() {\n  let w = wsConnect("ws://x/", [])\n  print(w.isOk())\n}\n')
  assert.match(spawnSync(process.execPath, [tin, 'caps', join(dir, 'caps.tin')], { encoding: 'utf8' }).stdout, /net/)
  writeFileSync(join(dir, 'srv.tin'), 'server S grants [net.listen, net.fetch] {\n  get "/p/:u" (req) => wsConnect(req.params.getOr("u", ""), []).isOk()\n}\n')
  const c = spawnSync(process.execPath, [tin, 'check', join(dir, 'srv.tin')], { encoding: 'utf8' })
  assert.equal(c.status, 1)
  assert.match(c.stderr, /request's input reaches the URL of wsConnect/)
  const w = spawnSync(process.execPath, [tin, 'build', join(dir, 'caps.tin'), '--target', 'wasi', '-o', join(dir, 'c.wasm')], { encoding: 'utf8' })
  assert.notEqual(w.status, 0)
  assert.match(w.stderr, /wsConnect \(a WebSocket client\)/)
})
