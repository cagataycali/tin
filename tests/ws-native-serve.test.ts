// ws "/p" { ... } on a native server (tin build --native): the request child hands the upgrade to the hub process
// (src/native/hub.c), whose tasks run the handlers (wasi-shim/src/hub.rs). The same programs as under tin serve.
import { after, test } from 'node:test'
import assert from 'node:assert/strict'
import { spawn, spawnSync } from 'node:child_process'
import { existsSync, mkdtempSync, rmSync, utimesSync } from 'node:fs'
import { createServer } from 'node:net'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { nativeAvailable } from '../src/native.ts'
import { closeCode, frame, rawClient } from './ws-helpers.ts'

const root = join(import.meta.dirname, '..')
const skip = nativeAvailable() ? false : 'wasm2c (wabt) is not installed'
const dir = mkdtempSync(join(tmpdir(), 'tin-wsnative-'))
const freePort = () => new Promise<number>((r) => { const s = createServer().listen(0, '127.0.0.1', () => { const p = (s.address() as { port: number }).port; s.close(() => r(p)) }) })
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms))

// every server a test starts is killed when the file ends, also after a test timed out (its finally never ran)
const started: string[] = []
after(() => { for (const exe of started) spawnSync('pkill', ['-f', exe]) })
/** Wait for p, at most ms (a socket that never opens fails the test instead of hanging the run). */
function within<T>(p: Promise<T>, ms: number, what: string): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined
  const late = new Promise<T>((_, reject) => { timer = setTimeout(() => reject(new Error(`${what}: nothing after ${ms} ms`)), ms) })
  return Promise.race([p, late]).finally(() => clearTimeout(timer))
}

async function serveNative(example: string, env: Record<string, string> = {}) {
  const exe = join(dir, example.replace(/\W/g, '_'))
  const b = spawnSync(join(root, 'bin/tin'), ['build', example.startsWith('/') ? example : join(root, example), '--native', '-o', exe], { encoding: 'utf8' })
  assert.equal(b.status, 0, b.stderr)
  const port = await freePort()
  const child = spawn(exe, ['--port', String(port)], { stdio: ['ignore', 'pipe', 'pipe'], env: { ...process.env, ...env } })
  const closed = new Promise<void>((resolve) => child.once('close', () => resolve()))
  let out = ''
  child.stdout.on('data', (d) => (out += d))
  child.stderr.on('data', (d) => (out += d))
  started.push(exe)
  // a loaded machine (the full suite runs every file at once) can take seconds to start it
  for (let i = 0; i < 1500 && !/listening/.test(out); i++) await sleep(20)
  assert.match(out, /listening/, `the server did not start: ${out}`)
  // every process of the server (the hub, retired hubs): the test must not leave any behind
  const killAll = () => { child.kill(); spawnSync('pkill', ['-f', exe]) }
  return { port, exe, pid: child.pid!, out: () => out, kill: killAll, closed }
}

test('a starting server clears the hub directory of a dead one, not that of one that starts beside it', { skip }, async () => {
  const dead = mkdtempSync('/tmp/tin-hub-'), starting = mkdtempSync('/tmp/tin-hub-')
  const hourAgo = Date.now() / 1000 - 3600
  utimesSync(dead, hourAgo, hourAgo)
  try {
    const s = await serveNative('examples/net/echo-ws.tin')
    s.kill()
    await within(s.closed, 30_000, 'the server and its hub exit')
    assert.equal(existsSync(dead), false, 'the dead server\'s directory is gone')
    assert.equal(existsSync(starting), true, 'the starting server keeps its directory')
  } finally {
    for (const d of [dead, starting]) rmSync(d, { recursive: true, force: true })
  }
})

test('an idle WebSocket hub exits when the server disappears', { skip }, async () => {
  const s = await serveNative('examples/net/echo-ws.tin')
  try {
    // Exercise the hub and leave no connections or timers that could wake its poll.
    const ws = new WebSocket(`ws://127.0.0.1:${s.port}/echo`)
    await within(new Promise<void>((resolve, reject) => {
      ws.onopen = () => ws.close()
      ws.onerror = () => reject(new Error('connection failed'))
      ws.onclose = () => resolve()
    }), 30_000, 'open and close')
    await sleep(300)
    process.kill(s.pid, 'SIGKILL')
    // Unlike exit, close waits for every child which inherited the server's pipes.
    await within(s.closed, 5000, 'idle hub shutdown')
  } finally {
    s.kill()
  }
})

test('native chat (examples/net/chat.tin): rooms, per-connection nick, HTTP announce from a request child, close announced', { skip, timeout: 120_000 }, async () => {
  const s = await serveNative('examples/net/chat.tin')
  try {
    const got: Record<string, string[]> = { a: [], b: [], c: [] }
    // The assertions depend on join order. A second socket opened in parallel can already have
    // fired its open event while the test is still waiting for the first one.
    const joinRoom = async (room: string, nick: string, messages: string[]) => {
      const w = new WebSocket(`ws://127.0.0.1:${s.port}/room/${room}?nick=${nick}`)
      w.onmessage = (e) => messages.push(String(e.data))
      const received = (count: number) => within(new Promise<void>((resolve, reject) => {
        if (messages.length >= count) return resolve()
        const check = () => {
          if (messages.length < count) return
          w.removeEventListener('message', check)
          w.removeEventListener('error', failed)
          resolve()
        }
        const failed = () => reject(new Error(`${nick} could not receive message ${count}`))
        w.addEventListener('message', check)
        w.addEventListener('error', failed)
      }), 30_000, `${nick} message ${count}`)
      await received(1)
      return { w, received }
    }
    const { w: a, received: ada } = await joinRoom('lobby', 'ada', got.a)
    const { w: b, received: bob } = await joinRoom('lobby', 'bob', got.b)
    const { w: c } = await joinRoom('other', 'cy', got.c)
    a.send('hello')
    await bob(2)
    b.send('/nick bobby')
    await ada(3)
    const r = await fetch(`http://127.0.0.1:${s.port}/announce/lobby`, { method: 'POST', body: 'tea' })
    assert.equal(await r.text(), 'sent to 2', JSON.stringify(got))
    await bob(4)
    b.close()
    await ada(5)
    assert.deepEqual(got.a, ['ada joined', 'bob joined', 'bob is now bobby', '📣 tea', 'bobby left'])
    assert.deepEqual(got.b, ['bob joined', 'ada: hello', 'bob is now bobby', '📣 tea'])
    assert.deepEqual(got.c, ['cy joined'])
    // binary is refused with 1003 by the program
    const code = await within(new Promise<number>((res) => { a.onclose = (e) => res(e.code); a.send(new Uint8Array([1])) }), 30_000, 'close')
    assert.equal(code, 1003)
    c.close()
  } finally {
    s.kill()
  }
})

test('native echo (examples/net/echo-ws.tin): per-connection count, bytes as they came, a first frame sent with the upgrade is not lost, 1009/1002', { skip, timeout: 120_000 }, async () => {
  const s = await serveNative('examples/net/echo-ws.tin')
  try {
    const ws = new WebSocket(`ws://127.0.0.1:${s.port}/echo`)
    ws.binaryType = 'arraybuffer'
    const got: unknown[] = []
    ws.onmessage = (e) => got.push(typeof e.data === 'string' ? e.data : [...new Uint8Array(e.data as ArrayBuffer)])
    await new Promise((r) => (ws.onopen = r))
    ws.send('a')
    ws.send('b')
    ws.send(new Uint8Array([0, 255, 128]))
    await sleep(300)
    assert.deepEqual(got, ['1: a', '2: b', [0, 255, 128]])
    ws.close()
    // NET-D4: the upgrade request and a first frame in one write (the request child read both)
    const { connect } = await import('node:net')
    const both = await new Promise<string>((res) => {
      const sock = connect(s.port, '127.0.0.1', () => sock.write(Buffer.concat([Buffer.from(`GET /echo HTTP/1.1\r\nHost: x\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Key: dGhlIHNhbXBsZSBub25jZQ==\r\nSec-WebSocket-Version: 13\r\n\r\n`), frame(1, 'early')])))
      let buf = Buffer.alloc(0)
      sock.on('data', (d) => {
        buf = Buffer.concat([buf, d])
        const at = buf.indexOf('\r\n\r\n')
        if (at >= 0 && buf.length >= at + 4 + 2 + 8) { res(buf.subarray(at + 6, at + 4 + 2 + 8).toString()); sock.destroy() }
      })
    })
    assert.equal(both, '1: early')
    const big = await rawClient(s.port, '/echo')
    big.sock.write(frame(1, 'y'.repeat((1 << 20) + 1)))
    await big.ended
    assert.equal(closeCode(big.got()), 1009)
    const bad = await rawClient(s.port, '/echo')
    bad.sock.write(Buffer.from([0x81, 0x02, 0x68, 0x69]))
    await bad.ended
    assert.equal(closeCode(bad.got()), 1002)
  } finally {
    s.kill()
  }
})

const PANICKY = `type Me = { n: int }
server P grants [net.listen] {
  ws "/p" {
    open(c): Me => Me { n: 0 }
    message(c, m, me: inout Me) {
      me.n += 1
      match m {
        WsText(t) => {
          if t == "boom" { let xs: int[] = []; print("{xs[3]}") }
          c.send("ok {t} {me.n}").or(0)
        }
        _ => {}
      }
    }
    close(c, code, reason, me: Me) { print("close {c.id} {code} after {me.n}") }
  }
}
`

test('native: a panic in a handler ends that connection only (1011, no close handler); the others and new ones go on', { skip, timeout: 120_000 }, async () => {
  const { writeFileSync } = await import('node:fs')
  const file = join(dir, 'panicky.tin')
  writeFileSync(file, PANICKY)
  const s = await serveNative(file)
  try {
    const open = (u: string) => within(new Promise<WebSocket>((r, j) => { const w = new WebSocket(u); w.onopen = () => r(w); w.onerror = () => j(new Error('refused')) }), 30_000, 'open')
    const next = (w: WebSocket) => new Promise<string>((r) => (w.onmessage = (e) => r(String(e.data))))
    const url = `ws://127.0.0.1:${s.port}/p`
    const a = await open(url), b = await open(url)
    const codeA = new Promise<number>((r) => (a.onclose = (e) => r(e.code)))
    a.send('boom')
    assert.equal(await codeA, 1011)
    b.send('still')
    assert.equal(await next(b), 'ok still 1')
    const c = await open(url)
    c.send('new')
    assert.equal(await next(c), 'ok new 1')
    b.close()
    c.close()
    await sleep(300)
    assert.match(s.out(), /ws: panic: index 3 is out of bounds/)
    assert.equal((s.out().match(/^close /gm) ?? []).length, 2, s.out())
  } finally {
    s.kill()
  }
})

test('native: maxSockets → 503 before the upgrade; a dead hub is replaced at the next connection; retiring after 64 panics keeps old clients', { skip, timeout: 180_000 }, async () => {
  const { writeFileSync } = await import('node:fs')
  const { execFileSync } = await import('node:child_process')
  const file = join(dir, 'panicky2.tin')
  writeFileSync(file, PANICKY)
  const s = await serveNative(file, { TIN_WS_MAX_SOCKETS: '3' })
  const url = `ws://127.0.0.1:${s.port}/p`
  const open = (u: string) => new Promise<WebSocket>((r, j) => { const w = new WebSocket(u); w.onopen = () => r(w); w.onerror = () => j(new Error('refused')) })
  const next = (w: WebSocket) => new Promise<string>((r) => (w.onmessage = (e) => r(String(e.data))))
  const raw503 = () => new Promise<string>(async (res) => {
    const { connect } = await import('node:net')
    const sock = connect(s.port, '127.0.0.1', () => sock.write('GET /p HTTP/1.1\r\nHost: x\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Key: dGhlIHNhbXBsZSBub25jZQ==\r\nSec-WebSocket-Version: 13\r\n\r\n'))
    let got = ''
    sock.on('data', (d) => (got += d))
    sock.on('close', () => res(got))
  })
  try {
    const ws = [await open(url), await open(url), await open(url)]
    await sleep(100)
    assert.match(await raw503(), /^HTTP\/1.1 503 Service Unavailable[\s\S]*too many connections/)
    for (const w of ws.slice(1)) w.close()
    await sleep(200)
    // the hub dies (killed): the next connection gets a new one (the old connections are gone with it)
    const pids = () => execFileSync('pgrep', ['-f', s.exe]).toString().trim().split('\n').map(Number).filter((p) => p !== s.pid)
    for (const p of pids()) process.kill(p, 'SIGKILL')
    await sleep(100)
    // the first connection after the hub died starts a new one; that one may race it, so take the next
    await open(url).catch(() => undefined)
    await sleep(200)
    const fresh = await open(url)
    fresh.send('hi')
    assert.equal(await next(fresh), 'ok hi 1')
    assert.match(s.out(), /the WebSocket hub stopped; starting a new one/)
    // retire: 64 panics with `fresh` open → a new hub for new connections; `fresh` keeps working on the old one
    for (let i = 0; i < 64; i++) {
      const w = await open(url)
      await new Promise((r) => { w.onclose = r; w.send('boom') })
    }
    await sleep(200)
    assert.match(s.out(), /ws: hub retired after 64 handler panics/)
    fresh.send('again')
    assert.equal(await next(fresh), 'ok again 2')
    const after = await open(url)
    after.send('new')
    assert.equal(await next(after), 'ok new 1')
    fresh.close()
    after.close()
  } finally {
    s.kill()
  }
})

test('native NET-B5 gate: 4,000 panicking connections next to a long-lived client → the server\'s memory stays bounded, the client is kept', { skip, timeout: 300_000 }, async () => {
  const { writeFileSync } = await import('node:fs')
  const { execFileSync } = await import('node:child_process')
  const file = join(dir, 'panicky3.tin')
  // each panic leaves 64 KiB behind in the hub (what the handler had allocated)
  writeFileSync(file, PANICKY.replace('if t == "boom" { let xs: int[] = []; print("{xs[3]}") }', 'if t == "boom" {\n            var big: string[] = []\n            for i in 0..64 { big.push("x".repeat(1024)) }\n            let xs: int[] = []\n            print("{big.len} {xs[3]}")\n          }'))
  const s = await serveNative(file)
  const url = `ws://127.0.0.1:${s.port}/p`
  const open = (u: string) => new Promise<WebSocket>((r, j) => { const w = new WebSocket(u); w.onopen = () => r(w); w.onerror = () => j(new Error('refused')) })
  const rss = () => execFileSync('pgrep', ['-f', s.exe]).toString().trim().split('\n').map(Number).reduce((a, p) => { try { return a + Number(execFileSync('ps', ['-o', 'rss=', '-p', String(p)]).toString().trim()) / 1024 } catch { return a } }, 0)
  try {
    const keeper = await open(url)
    let closed = false
    keeper.onclose = () => (closed = true)
    const replies: string[] = []
    keeper.onmessage = (e) => replies.push(String(e.data))
    const seen: number[] = []
    const lat: number[] = []
    for (let round = 0; round < 20; round++) {
      for (let k = 0; k < 2; k++) {
        await Promise.all(Array.from({ length: 100 }, async () => {
          for (let t = 0; ; t++) {
            try {
              const w = await open(url)
              await new Promise((r) => { w.onclose = r; w.send('boom') })
              return
            } catch (e) { if (t > 4) throw e; await sleep(100) }
          }
        }))
      }
      const t0 = Date.now()
      keeper.send(`r${round}`)
      for (let t = 0; t < 1000 && replies.length < round + 1; t++) await sleep(10)
      assert.equal(replies.at(-1), `ok r${round} ${round + 1}`, `after ${Date.now() - t0} ms`)
      lat.push(Date.now() - t0)
      seen.push(rss())
    }
    console.log(`native server RSS MiB every 200 panics: ${seen.map((x) => x.toFixed(0)).join(' ')}; keeper answers in ms: ${lat.join(' ')}`)
    assert.equal(closed, false)
    // unbounded this is +235 MiB per 1,000 panics; retired hubs exit when empty, the keeper's hub keeps ≤ 64 panics
    // bounded: a plateau (retired hubs exit when empty, the keeper's holds ≤ 64 panics), far below the +940 MiB unbounded
    assert.ok(Math.max(...seen) - seen[0] < 300, seen.join(' '))
    assert.ok(Math.max(...seen.slice(-5)) - Math.min(...seen.slice(-5)) < 60, seen.join(' '))
    keeper.close()
  } finally {
    s.kill()
  }
})
