// A native server's worker pool (src/native/tinhost.c serve_workers): long-lived workers instead of a fork per
// connection, each request still on a fresh instance. With ONE base worker: a panic does not break the next
// request, a slow request does not hold up the others (the supervisor starts an extra worker), a recycled worker is
// replaced without a lost request, a worker killed from outside is restarted, and what a request opened in the host
// (here a TCP listener it never closed) is gone before the next one.
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { spawn, spawnSync } from 'node:child_process'
import { mkdtempSync, writeFileSync } from 'node:fs'
import { connect, createServer } from 'node:net'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { nativeAvailable } from '../src/native.ts'

const root = join(dirname(fileURLToPath(import.meta.url)), '..')
const skip = nativeAvailable() ? false : 'wasm2c (wabt) is not installed'
const freePort = () => new Promise<number>((resolve) => {
  const s = createServer().listen(0, '127.0.0.1', () => {
    const p = (s.address() as { port: number }).port
    s.close(() => resolve(p))
  })
})
const appFor = (hold: number) => `server W grants [net.listen] {
  get "/" (req) => "ok"
  get "/hold" (req) => match tcpListen(${hold}) {
    Ok(l) => "listening",
    Err(e) => "taken: {e}",
  }
  get "/boom" (req) => {
    panic("boom")
    "never"
  }
  get "/slow" (req) => {
    sleep(3s)
    "slow"
  }
}
`

test('native server workers: panics, slow requests, recycling and a killed worker', { skip }, async () => {
  const dir = mkdtempSync(join(tmpdir(), 'tin-serve-workers-'))
  const hold = await freePort()
  writeFileSync(join(dir, 'w.tin'), appFor(hold))
  const exe = join(dir, 'w')
  const b = spawnSync(join(root, 'bin/tin'), ['build', join(dir, 'w.tin'), '--native', '-o', exe], { encoding: 'utf8' })
  assert.equal(b.status, 0, b.stderr)
  const port = await freePort()
  const p = spawn(exe, ['--port', String(port)], { env: { ...process.env, TIN_SERVE_PROCS: '1', TIN_SERVE_RECYCLE: '20' }, stdio: ['ignore', 'pipe', 'pipe'] })
  const url = (path: string) => `http://127.0.0.1:${port}${path}`
  try {
    await new Promise<void>((resolve, reject) => {
      let log = ''
      p.stderr.on('data', (d) => ((log += d), /listening on/.test(log) && resolve()))
      p.on('exit', () => reject(new Error(`the server exited: ${log}`)))
    })
    // a panic, then the same (only) worker answers the next request
    assert.equal((await fetch(url('/boom'))).status, 500)
    assert.equal(await (await fetch(url('/'))).text(), 'ok')
    // host-side state from request N never reaches N+1: a listener the request left open is closed with it
    assert.equal(await (await fetch(url('/hold'))).text(), 'listening')
    assert.equal(await (await fetch(url('/hold'))).text(), 'listening', 'request N+1 saw the socket of request N')
    // 60 requests through a worker recycled every 20: none lost
    for (let i = 0; i < 60; i++) assert.equal(await (await fetch(url('/'))).text(), 'ok', `request ${i}`)
    // a slow request occupies the base worker; another request is still answered well before it ends
    const t0 = Date.now()
    const slow = fetch(url('/slow')).then((r) => r.text())
    await new Promise((r) => setTimeout(r, 300))
    assert.equal(await (await fetch(url('/'))).text(), 'ok')
    assert.ok(Date.now() - t0 < 2500, `a request waited for the slow one (${Date.now() - t0} ms)`)
    assert.equal(await slow, 'slow')
    // kill the workers from outside (not the supervisor): new ones answer
    const kids = spawnSync('pgrep', ['-P', String(p.pid)], { encoding: 'utf8' }).stdout.trim().split('\n').filter(Boolean)
    assert.ok(kids.length >= 1, 'no worker processes')
    for (const k of kids) process.kill(Number(k), 'SIGKILL')
    let ok = false
    for (let i = 0; i < 50 && !ok; i++) {
      try { ok = (await (await fetch(url('/'))).text()) === 'ok' } catch { await new Promise((r) => setTimeout(r, 50)) }
    }
    assert.ok(ok, 'no worker came back')
    // the supervisor killed hard (no chance to clean up): the workers notice and leave within a few seconds
    p.kill('SIGKILL')
    let left = 1
    for (let i = 0; i < 40 && left; i++) {
      await new Promise((r) => setTimeout(r, 100))
      left = spawnSync('pgrep', ['-f', exe], { encoding: 'utf8' }).stdout.trim().split('\n').filter(Boolean).length
    }
    assert.equal(left, 0, 'workers outlived the server')
  } finally {
    p.kill('SIGKILL')
    spawnSync('pkill', ['-KILL', '-f', exe])
  }
})

// raw HTTP/1.1 on one socket: what arrives until the server closes it (or `ms` passes)
const raw = (port: number, send: string[], ms = 3000, gapMs = 0) => new Promise<{ text: string, closed: boolean, at: number }>((resolve) => {
  const t0 = Date.now()
  const s = connect(port, '127.0.0.1')
  let text = ''
  let closed = false
  s.on('data', (d) => (text += d))
  s.on('error', () => {})
  s.on('close', () => ((closed = true), clearTimeout(timer), resolve({ text, closed, at: Date.now() - t0 })))
  const timer = setTimeout(() => (s.destroy(), resolve({ text, closed, at: Date.now() - t0 })), ms)
  s.on('connect', async () => {
    for (const part of send) {
      s.write(part)
      if (gapMs) await new Promise((r) => setTimeout(r, gapMs))
    }
  })
})
const count = (s: string, re: RegExp) => (s.match(re) ?? []).length

// both ways workers take connections, whatever the platform's default: from the acceptor (macOS), or from the listening
// socket themselves (TIN_SERVE_EAGER=0, as on Linux)
for (const [eager, how] of [['1', 'from the acceptor'], ['0', 'accepted by the workers']]) test(`native server keep-alive, connections ${how}: reuse, pipelining, Connection: close, HTTP/1.0, idle and slow-headers timeouts`, { skip }, async () => {
  const dir = mkdtempSync(join(tmpdir(), 'tin-serve-ka-'))
  writeFileSync(join(dir, 'k.tin'), 'server K grants [net.listen(8080)] {\n  get "/" (req) => "ok"\n  post "/echo" (req) => req.body\n}\n')
  const exe = join(dir, 'k')
  const b = spawnSync(join(root, 'bin/tin'), ['build', join(dir, 'k.tin'), '--native', '-o', exe], { encoding: 'utf8' })
  assert.equal(b.status, 0, b.stderr)
  const port = await freePort()
  const env = { ...process.env, TIN_SERVE_PROCS: '2', TIN_SERVE_KEEPALIVE_MS: '400', TIN_SERVE_HEAD_MS: '500', TIN_SERVE_EAGER: eager }
  const p = spawn(exe, ['--port', String(port)], { env, stdio: ['ignore', 'pipe', 'pipe'] })
  try {
    await new Promise<void>((resolve, reject) => {
      let log = ''
      p.stderr.on('data', (d) => ((log += d), /listening on/.test(log) && resolve()))
      p.on('exit', () => reject(new Error(`the server exited: ${log}`)))
    })
    const get = 'GET / HTTP/1.1\r\nHost: x\r\n\r\n'
    // three requests in one write (pipelined), the last says close: three answers, then the server closes
    let r = await raw(port, [get + 'POST /echo HTTP/1.1\r\nHost: x\r\nContent-Length: 5\r\n\r\nhello' + 'GET / HTTP/1.1\r\nHost: x\r\nConnection: close\r\n\r\n'])
    assert.equal(count(r.text, /HTTP\/1\.1 200/g), 3, r.text)
    assert.equal(count(r.text, /Connection: keep-alive/gi), 2, r.text)
    assert.equal(count(r.text, /Connection: close/gi), 1, r.text)
    assert.match(r.text, /hello/)
    assert.ok(r.closed, 'Connection: close was not honored')
    // two requests one after the other on one socket, then idle: closed after TIN_SERVE_KEEPALIVE_MS
    r = await raw(port, [get, get], 3000, 150)
    assert.equal(count(r.text, /HTTP\/1\.1 200/g), 2, r.text)
    assert.ok(r.closed && r.at < 2000, `an idle kept connection was not closed (${r.at} ms)`)
    // HTTP/1.0: one request per connection
    r = await raw(port, ['GET / HTTP/1.0\r\n\r\n'])
    assert.match(r.text, /Connection: close/i)
    assert.ok(r.closed)
    // slow headers: a head that never ends is cut off after TIN_SERVE_HEAD_MS, and others are served meanwhile
    const slow = raw(port, ['GET / HTTP/1.1\r\n', 'Host: x\r\n', 'X-a: 1\r\n', 'X-b: 2\r\n', 'X-c: 3\r\n', 'X-d: 4\r\n', 'X-e: 5\r\n'], 4000, 300)
    for (let i = 0; i < 5; i++) assert.equal(await (await fetch(`http://127.0.0.1:${port}/`)).text(), 'ok')
    r = await slow
    assert.ok(r.closed && r.at < 2500, `a slow-headers client held its connection ${r.at} ms`)
    assert.equal(count(r.text, /HTTP\/1\.1 200/g), 0)
  } finally {
    p.kill('SIGKILL')
    spawnSync('pkill', ['-KILL', '-f', exe])
  }
})

// Connections that arrive while every worker is busy. macOS keeps 128 waiting in the kernel (kern.ipc.somaxconn) and
// resets the rest; its acceptor (src/native/tinhost.c) takes each one off the queue as it arrives and holds it, so with
// the only worker held by a slow request, 400 connections in waves of 40 all wait and are all answered. (Waves, not one
// burst: a burst of hundreds races the kernel's queue on a loaded machine, for any server.)
// Then 100 WebSocket upgrades in waves of 25 to a server with ws routes: each request child hands its socket to the hub
// over a unix socket it then closes, which on macOS made the kernel flush connections still waiting in the acceptor's
// socket (its copy now keeps them).
// one request with Connection: close: "ok" (the whole answer, then the close), else what happened instead
const once = (port: number, path = '/', ms = 20000) => new Promise<string>((resolve) => {
  const s = connect(port, '127.0.0.1')
  let text = ''
  const timer = setTimeout(() => (s.destroy(), resolve(`timeout after ${JSON.stringify(text.slice(0, 20))}`)), ms)
  s.on('connect', () => s.write(`GET ${path} HTTP/1.1\r\nHost: x\r\nConnection: close\r\n\r\n`))
  s.on('data', (d) => (text += d))
  s.on('error', (e: NodeJS.ErrnoException) => (clearTimeout(timer), resolve(e.code ?? e.message)))
  // (a whole answer goes out at once, framed by its length: src/native/tinhost.c th_close)
  s.on('close', () => (clearTimeout(timer), resolve(/^HTTP\/1\.1 200 [^]*\r\ncontent-length: 2\r\n[^]*\r\n\r\nok$/i.test(text) ? 'ok' : `closed after ${JSON.stringify(text.slice(0, 20))}`)))
})
const waves = async <T>(n: number, size: number, gapMs: number, one: () => Promise<T>) => {
  const all: Promise<T>[] = []
  for (let i = 0; i < n; i += size) {
    for (let k = i; k < Math.min(n, i + size); k++) all.push(one())
    await new Promise((r) => setTimeout(r, gapMs))
  }
  return Promise.all(all)
}
const tally = (rs: string[]) => { const t: Record<string, number> = {}; for (const r of rs) t[r] = (t[r] ?? 0) + 1; return t }
test('native server: 400 connections while the only worker is busy all wait and are answered; 100 WebSocket upgrades in waves all switch', { skip }, async () => {
  const dir = mkdtempSync(join(tmpdir(), 'tin-serve-held-'))
  const apps = {
    workers: 'server B grants [net.listen(8080)] {\n  get "/" (req) => "ok"\n  get "/slow" (req) => {\n    sleep(1500ms)\n    "ok"\n  }\n}\n',
    ws: 'server W grants [net.listen(8080)] {\n  get "/" (req) => "ok"\n  ws "/p" {\n    message(c, m) { c.send("hi").or(0) }\n  }\n}\n',
  }
  for (const name of ['workers', 'ws'] as const) {
    writeFileSync(join(dir, `${name}.tin`), apps[name])
    const exe = join(dir, name)
    const b = spawnSync(join(root, 'bin/tin'), ['build', join(dir, `${name}.tin`), '--native', '-o', exe], { encoding: 'utf8' })
    assert.equal(b.status, 0, b.stderr)
    const port = await freePort()
    const p = spawn(exe, ['--port', String(port)], { env: { ...process.env, TIN_SERVE_PROCS: '1', TIN_SERVE_MAX: '1' }, stdio: ['ignore', 'pipe', 'pipe'] })
    try {
      await new Promise<void>((resolve, reject) => {
        let log = ''
        p.stderr.on('data', (d) => ((log += d), /listening on/.test(log) && resolve()))
        p.on('exit', () => reject(new Error(`the server exited: ${log}`)))
      })
      if (name === 'workers') {
        const slow = once(port, '/slow')
        await new Promise((r) => setTimeout(r, 200))  // the only worker is in the slow request now
        const t = tally(await waves(400, 40, 40, () => once(port)))
        assert.equal(await slow, 'ok')
        assert.equal(t.ok, 400, `${400 - (t.ok ?? 0)} of 400 connections were not answered: ${JSON.stringify(t)}`)
      } else {
        const up = 'GET /p HTTP/1.1\r\nHost: x\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Key: dGhlIHNhbXBsZSBub25jZQ==\r\nSec-WebSocket-Version: 13\r\n\r\n'
        const ups = await waves(100, 25, 30, () => raw(port, [up], 3000))
        const bad = ups.filter((r) => !r.text.startsWith('HTTP/1.1 101 '))
        assert.equal(bad.length, 0, `${bad.length} of 100 upgrades failed, as: ${JSON.stringify(bad[0]?.text ?? '')}`)
      }
    } finally {
      p.kill('SIGKILL')
      spawnSync('pkill', ['-KILL', '-f', exe])
    }
  }
})
