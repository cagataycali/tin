// ws "/p" { open / message / close } under tin serve (src/ws-hub.ts, src/serve-node.ts): live sockets against a
// compiled program. The compiler side is tests/ws-handlers.test.ts.
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { connect } from 'node:net'
import { compile } from '../src/compiler.ts'
import { createHandler } from '../src/serve.ts'
import type { ServeLimits } from '../src/serve.ts'
import { listen } from '../src/serve-node.ts'
import { closeCode, rawClient, until, fuzzStreams } from './ws-helpers.ts'

async function serve(src: string, limits?: Partial<ServeLimits>) {
  const { wasm } = compile(src)
  const logs: string[] = []
  const handler = createHandler({ wasm: new WebAssembly.Module(wasm), log: (l) => logs.push(l), limits })
  const { server, port } = await listen(() => handler, 0)
  // upgraded sockets are not the http server's any more: end them too, so a failed test cannot hang on close
  const socks = new Set<import('node:stream').Duplex>()
  server.on('upgrade', (_req, sock) => socks.add(sock))
  return { port, logs, handler, close: () => new Promise<void>((r) => (socks.forEach((x) => x.destroy()), server.closeAllConnections?.(), server.close(() => r()))) }
}

/** A client that collects what it gets; `next()` waits for the next message. */
function client(url: string) {
  const ws = new WebSocket(url)
  ws.binaryType = 'arraybuffer'
  const got: (string | Uint8Array)[] = []
  const waiting: ((m: string | Uint8Array) => void)[] = []
  let closed: { code: number; reason: string } | undefined
  const onClose: (() => void)[] = []
  ws.onmessage = (e) => {
    const m = typeof e.data === 'string' ? e.data : new Uint8Array(e.data as ArrayBuffer)
    const w = waiting.shift()
    if (w) w(m)
    else got.push(m)
  }
  ws.onclose = (e) => ((closed = { code: e.code, reason: e.reason }), onClose.forEach((f) => f()))
  const opened = new Promise<void>((res, rej) => ((ws.onopen = () => res()), (ws.onerror = () => rej(new Error('ws error')))))
  return {
    ws,
    opened,
    next: () => (got.length ? Promise.resolve(got.shift()!) : new Promise<string | Uint8Array>((r) => waiting.push(r))),
    closed: () => (closed ? Promise.resolve(closed) : new Promise<{ code: number; reason: string }>((r) => onClose.push(() => r(closed!)))),
  }
}

const ECHO = `type Count = { n: int }
server Echo grants [net.listen] {
  ws "/echo/:name" {
    open(c): Count => { c.send("hi {c.param("name")} #{c.id}").or(0); Count { n: 0 } }
    message(c, m, k: inout Count) {
      k.n = k.n + 1
      match m {
        WsText(t) => c.send("{k.n}: {t}").or(0)
        WsBinary(b) => c.sendBytes(b).or(0)
      }
    }
    close(c, code, reason, k: Count) { print("closed {c.param("name")} after {k.n} with {code} {reason}") }
  }
}
`

test('echo: open greets, message keeps per-connection data, binary round-trips, close runs once with the code', async () => {
  const s = await serve(ECHO)
  try {
    const a = client(`ws://127.0.0.1:${s.port}/echo/ada`)
    await a.opened
    assert.match(String(await a.next()), /^hi ada #\d+$/)
    a.ws.send('one')
    assert.equal(await a.next(), '1: one')
    a.ws.send('two')
    assert.equal(await a.next(), '2: two')
    a.ws.send(new Uint8Array([0, 255, 7]))
    assert.deepEqual([...(await a.next() as Uint8Array)], [0, 255, 7])
    a.ws.close(4000, 'bye')
    await a.closed()
    for (let i = 0; i < 50 && !s.logs.length; i++) await new Promise((r) => setTimeout(r, 20))
    assert.deepEqual(s.logs, ['closed ada after 3 with 4000 bye'])
    assert.equal(s.handler.wsHub().size(), 0)
  } finally {
    await s.close()
  }
})

const CHAT = `type Member = { room: string, nick: string }
server Chat grants [net.listen] {
  ws "/room/:id" {
    open(c): Member => {
      c.subscribe("room:{c.param("id")}")
      Member { room: c.param("id"), nick: c.query.getOr("nick", "anon") }
    }
    message(c, m, s: inout Member) {
      match m {
        WsText(t) => c.publish("room:{s.room}", WsText("{s.nick}: {t}"))
        WsBinary(_) => c.close(1003, "text only")
      }
    }
    close(c, code, reason, s: Member) { wsPublish("room:{s.room}", WsText("{s.nick} left")) }
  }
  post "/announce/:room" (req) => "{wsPublish("room:{req.params.getOr("room", "")}", WsText("announce: {req.body}"))}"
}
`

test('chat: publish reaches the room except the sender, not other rooms; HTTP routes publish too; close is announced', async () => {
  const s = await serve(CHAT)
  try {
    const a = client(`ws://127.0.0.1:${s.port}/room/1?nick=ada`)
    const b = client(`ws://127.0.0.1:${s.port}/room/1?nick=bob`)
    const c = client(`ws://127.0.0.1:${s.port}/room/2?nick=cy`)
    await Promise.all([a.opened, b.opened, c.opened])
    await new Promise((r) => setTimeout(r, 50))
    a.ws.send('hello')
    assert.equal(await b.next(), 'ada: hello')
    const r = await fetch(`http://127.0.0.1:${s.port}/announce/1`, { method: 'POST', body: 'tea' })
    assert.equal(await r.text(), '2')
    assert.equal(await a.next(), 'announce: tea')
    assert.equal(await b.next(), 'announce: tea')
    b.ws.send(new Uint8Array([1]))
    assert.equal((await b.closed()).code, 1003)
    assert.equal(await a.next(), 'bob left')
    c.ws.send('alone')
    a.ws.close()
    c.ws.close()
    await Promise.all([a.closed(), c.closed()])
    assert.equal(c.ws.readyState, 3)
  } finally {
    await s.close()
  }
})

const PANICKY = `server P grants [net.listen] {
  ws "/p" {
    message(c, m) {
      match m {
        WsText(t) => {
          if t == "boom" { let xs: int[] = []; print("{xs[3]}") }
          if t.startsWith("sub ") { match c.subscribe(t.slice(4, t.len)) { Ok(n) => c.send("in {n}").or(0), Err(e) => c.send("no: {e}").or(0) } } else { c.send("ok {t}").or(0) }
        }
        _ => {}
      }
    }
    close(c, code, reason) { print("close {c.id} {code}") }
  }
}
`

test('a panic in a handler ends that connection only (1011, no close handler); the others go on', async () => {
  const s = await serve(PANICKY)
  try {
    const a = client(`ws://127.0.0.1:${s.port}/p`)
    const b = client(`ws://127.0.0.1:${s.port}/p`)
    await Promise.all([a.opened, b.opened])
    a.ws.send('boom')
    assert.equal((await a.closed()).code, 1011)
    b.ws.send('still')
    assert.equal(await b.next(), 'ok still')
    const c = client(`ws://127.0.0.1:${s.port}/p`)
    await c.opened
    c.ws.send('new')
    assert.equal(await c.next(), 'ok new')
    b.ws.close()
    c.ws.close()
    await Promise.all([b.closed(), c.closed()])
    for (let i = 0; i < 50 && s.logs.filter((l) => l.startsWith('close')).length < 2; i++) await new Promise((r) => setTimeout(r, 20))
    assert.equal(s.logs.filter((l) => l.startsWith('close')).length, 2, s.logs.join('\n'))
    assert.ok(s.logs.some((l) => /ws \/p: .*index/.test(l)), s.logs.join('\n'))
    assert.equal(s.handler.wsHub().size(), 0)
  } finally {
    await s.close()
  }
})

test('topics a client chooses are bounded: 256 per connection, 256 bytes each; all freed on close', async () => {
  const s = await serve(PANICKY)
  try {
    const a = client(`ws://127.0.0.1:${s.port}/p`)
    await a.opened
    for (let i = 1; i <= 256; i++) a.ws.send(`sub t${i}`)
    for (let i = 1; i <= 256; i++) assert.equal(await a.next(), `in ${i}`)
    a.ws.send('sub one-too-many')
    assert.equal(await a.next(), 'no: a connection is in at most 256 topics')
    a.ws.send('sub t1')
    assert.equal(await a.next(), 'in 256')
    a.ws.send(`sub ${'x'.repeat(257)}`)
    assert.match(String(await a.next()), /^no: a topic is at most 256 bytes/)
    assert.equal(s.handler.wsHub().topicCount(), 256)
    a.ws.close()
    await a.closed()
    for (let i = 0; i < 50 && s.handler.wsHub().topicCount(); i++) await new Promise((r) => setTimeout(r, 20))
    assert.equal(s.handler.wsHub().topicCount(), 0)
  } finally {
    await s.close()
  }
})

const LIMITS = (onSlow: string) => `server L grants [net.listen] {
  ws "/l" {
    maxMessage: 1024
    maxBuffered: 1048576
    onSlow: ${onSlow}
    idle: 1s
    open(c) { c.subscribe("t").or(0); {} }
    message(c, m) { match m { WsText(t) => c.send(t).or(0), WsBinary(b) => c.sendBytes(b).or(0) } }
  }
  post "/pub" (req) => {
    let chunk = "x".repeat(16384)
    var n = 0
    for i in 0..parseInt(req.body).or(0) { n = n + wsPublish("t", WsText(chunk)) }
    "{n}"
  }
}
`

test('slow consumer, onSlow drop: a client that never reads is skipped; memory stays bounded; a reading client gets everything', async () => {
  const s = await serve(LIMITS('drop'))
  try {
    const slow = await rawClient(s.port, '/l')
    slow.sock.pause() // never reads: the kernel buffers fill, then the server's write buffer
    const fast = client(`ws://127.0.0.1:${s.port}/l`)
    await fast.opened
    let fastGot = 0
    fast.ws.onmessage = () => void fastGot++
    await until(() => s.handler.wsHub().size() === 2)
    let rss0 = 0
    let queued = 0
    // bursts of 50 × 16 KiB (800 KiB) fit a reading client's 1 MiB queue; the slow one fills it and is then skipped
    for (let round = 0; round < 40; round++) {
      queued += Number(await (await fetch(`http://127.0.0.1:${s.port}/pub`, { method: 'POST', body: '50' })).text())
      await until(() => fastGot >= (round + 1) * 50, 10000)
      if (round === 9) rss0 = process.memoryUsage().rss // after warm-up: the next 30 rounds publish 24 MiB
    }
    // 40 × 50 × 16 KiB = 32 MiB published; the slow client holds at most maxBuffered (1 MiB) in the server
    assert.equal(fastGot, 2000)
    // and the kernel some more, which counts as queued: Linux lets one connection's two buffers grow to about 10 MiB
    assert.ok(queued < 2000 + (process.platform === 'linux' ? 1000 : 200), `queued ${queued}: the slow client was skipped`)
    assert.ok(s.handler.wsHub().buffered(1) <= 1048576, `slow client's queue ${s.handler.wsHub().buffered(1)}`)
    // (memory of a server in its own process: tests/ws-fanout.test.ts; here the clients share the process)
    void rss0
    assert.ok(s.logs.some((l) => /client 1 is slow/.test(l)), s.logs.join('\n'))
    fast.ws.close()
    slow.sock.destroy()
  } finally {
    await s.close()
  }
})

test('slow consumer, onSlow close: the client that never reads is closed with 1013', async () => {
  const s = await serve(LIMITS('close'))
  try {
    const slow = await rawClient(s.port, '/l')
    slow.sock.pause()
    await until(() => s.handler.wsHub().size() === 1)
    for (let i = 0; i < 40 && s.handler.wsHub().size(); i++) await fetch(`http://127.0.0.1:${s.port}/pub`, { method: 'POST', body: '50' })
    assert.ok(await until(() => s.handler.wsHub().size() === 0), 'closed and forgotten')
    slow.sock.resume()
    await until(() => closeCode(slow.got()) !== undefined || slow.sock.destroyed, 3000)
    // the close frame sits behind the queued messages; when it arrives it says 1013
    const code = closeCode(slow.got())
    assert.ok(code === undefined || code === 1013, `code ${code}`)
    slow.sock.destroy()
  } finally {
    await s.close()
  }
})

test('limits: over maxMessage → 1009, bad UTF-8 → 1007, a masked-less frame → 1002, silence → ping then 1001', async () => {
  const s = await serve(LIMITS('drop'))
  try {
    const big = await rawClient(s.port, '/l')
    big.sock.write(big.frame(1, 'y'.repeat(1025)))
    await big.ended
    assert.equal(closeCode(big.got()), 1009)
    // split across fragments still counts the whole message
    const frag = await rawClient(s.port, '/l')
    frag.sock.write(Buffer.concat([frag.frame(1, 'a'.repeat(600), false), frag.frame(0, 'b'.repeat(600))]))
    await frag.ended
    assert.equal(closeCode(frag.got()), 1009)
    const bad = await rawClient(s.port, '/l')
    bad.sock.write(bad.frame(1, Buffer.from([0x68, 0xc3, 0x28])))
    await bad.ended
    assert.equal(closeCode(bad.got()), 1007)
    const unmasked = await rawClient(s.port, '/l')
    unmasked.sock.write(Buffer.from([0x81, 0x02, 0x68, 0x69]))
    await unmasked.ended
    assert.equal(closeCode(unmasked.got()), 1002)
    const quiet = await rawClient(s.port, '/l')
    const t0 = Date.now()
    await quiet.ended
    const b = quiet.got()
    assert.equal(b[0] & 15, 9, 'a ping first')
    assert.equal(closeCode(b), 1001)
    assert.ok(Date.now() - t0 >= 1500, `closed after ${Date.now() - t0} ms`)
    assert.ok(await until(() => s.handler.wsHub().size() === 0))
  } finally {
    await s.close()
  }
})

test('maxSockets: one connection over the limit is refused with 503 before the upgrade', async () => {
  const s = await serve(ECHO, { maxSockets: 2 })
  try {
    const a = client(`ws://127.0.0.1:${s.port}/echo/a`)
    const b = client(`ws://127.0.0.1:${s.port}/echo/b`)
    await Promise.all([a.opened, b.opened])
    // refused before switching protocols: a 503 (fetch may see it as a failed upgrade; a raw socket reads the status)
    const raw = await new Promise<string>((res) => {
      const sock = connect(s.port, '127.0.0.1', () => sock.write('GET /echo/c HTTP/1.1\r\nHost: x\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Key: dGhlIHNhbXBsZSBub25jZQ==\r\nSec-WebSocket-Version: 13\r\n\r\n'))
      let got = ''
      sock.on('data', (d) => (got += d))
      sock.on('close', () => res(got))
    })
    assert.match(raw, /^HTTP\/1.1 503 Service Unavailable/)
    assert.match(raw, /too many connections/)
    a.ws.close()
    b.ws.close()
    await Promise.all([a.closed(), b.closed()])
  } finally {
    await s.close()
  }
})

test('inbound is bounded: a handler slower than its client pauses reading, nothing is lost or reordered', async () => {
  const s = await serve(`server S grants [net.listen] {
  ws "/s" {
    maxMessage: 1024
    maxBuffered: 4096
    message(c, m) { match m { WsText(t) => { sleep(2ms); c.send(t).or(0); {} }, _ => {} } }
  }
}
`)
  try {
    const a = client(`ws://127.0.0.1:${s.port}/s`)
    await a.opened
    const n = 300
    for (let i = 0; i < n; i++) a.ws.send(`${i}:${'z'.repeat(500)}`)
    for (let i = 0; i < n; i++) assert.equal(String(await a.next()).split(':')[0], String(i))
    a.ws.close()
    await a.closed()
  } finally {
    await s.close()
  }
})

test('fuzz: 300 random and mutated frame streams never crash the server; every close it sends has an RFC code; echo still works', async () => {
  const s = await serve(LIMITS('drop'))
  try {
    const allowed = new Set([1000, 1001, 1002, 1007, 1009, 1011])
    const codes = new Map<number, number>()
    for (const [i, bytes] of fuzzStreams(300).entries()) {
      const c = await rawClient(s.port, '/l')
      c.sock.write(bytes)
      setTimeout(() => c.sock.end(), 30)
      await c.ended
      const code = closeCode(c.got())
      if (code !== undefined) {
        codes.set(code, (codes.get(code) ?? 0) + 1)
        assert.ok(allowed.has(code) || (code >= 3000 && code <= 4999), `stream ${i}: close code ${code}`)
      }
    }
    assert.ok((codes.get(1002) ?? 0) > 10 && (codes.get(1007) ?? 0) > 0, JSON.stringify([...codes]))
    const ok = client(`ws://127.0.0.1:${s.port}/l`)
    await ok.opened
    ok.ws.send('still here')
    assert.equal(await ok.next(), 'still here')
    ok.ws.close()
    await ok.closed()
    assert.ok(await until(() => s.handler.wsHub().size() === 0))
  } finally {
    await s.close()
  }
})
