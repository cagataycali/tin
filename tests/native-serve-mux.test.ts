// Multiplexing server workers (src/native/tinhost.c worker_mux): a worker keeps many keep-alive connections at once and
// serves whichever has a request. With ONE base worker holding two kept connections: a request that waits (a timer)
// or computes for long gives the worker's idle connections to other workers, so a request on the other connection is
// answered at once; a worker that leaves (recycled, or retired after a stack overflow) gives its kept connections back,
// so a keep-alive client never sees its connection close under it. The connections here are raw sockets, so a reconnect
// cannot hide a lost one.
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { spawn, spawnSync, type ChildProcess } from 'node:child_process'
import { mkdtempSync, writeFileSync } from 'node:fs'
import { connect, createServer, type Socket } from 'node:net'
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

const APP = `fn depth(n: int): int => depth(n + 1) + 1
server M grants [net.listen] {
  get "/" (req) => "ok"
  get "/nap" (req) => {
    sleep(800ms)
    "napped"
  }
  get "/spin" (req) => {
    let t = now()
    var x = 0
    while now() - t < 800ms { x += 1 }
    "spun {x > 0}"
  }
  get "/deep" (req) => "{depth(0)}"
}
`

/** One keep-alive connection: requests one after the other on the same socket; it fails if the server closes it. */
class Conn {
  private sock: Socket
  private buf = Buffer.alloc(0)
  private waiting?: { resolve: (r: { status: number; body: string; close: boolean }) => void; reject: (e: Error) => void }
  closed = false
  constructor(port: number) {
    this.sock = connect(port, '127.0.0.1')
    this.sock.on('data', (d) => {
      this.buf = Buffer.concat([this.buf, d])
      this.take()
    })
    const gone = (why: string) => {
      this.closed = true
      this.waiting?.reject(new Error(`the connection ${why}`))
      this.waiting = undefined
    }
    this.sock.on('close', () => gone('closed'))
    this.sock.on('error', (e) => gone(`failed: ${e.message}`))
  }
  private take() {
    const end = this.buf.indexOf('\r\n\r\n')
    if (end < 0 || !this.waiting) return
    const head = this.buf.subarray(0, end).toString()
    const len = Number(/content-length: *(\d+)/i.exec(head)?.[1] ?? 0)
    if (this.buf.length < end + 4 + len) return
    const body = this.buf.subarray(end + 4, end + 4 + len).toString()
    this.buf = this.buf.subarray(end + 4 + len)
    const w = this.waiting
    this.waiting = undefined
    w.resolve({ status: Number(head.split(' ')[1]), body, close: /connection: *close/i.test(head) })
  }
  request(path: string): Promise<{ status: number; body: string; close: boolean }> {
    if (this.closed) return Promise.reject(new Error('the connection closed'))
    return new Promise((resolve, reject) => {
      this.waiting = { resolve, reject }
      this.sock.write(`GET ${path} HTTP/1.1\r\nHost: x\r\n\r\n`)
    })
  }
  end() {
    this.sock.destroy()
  }
}

async function start(env: Record<string, string>): Promise<{ port: number; p: ChildProcess; exe: string }> {
  const dir = mkdtempSync(join(tmpdir(), 'tin-serve-mux-'))
  writeFileSync(join(dir, 'm.tin'), APP)
  const exe = join(dir, 'm')
  const b = spawnSync(join(root, 'bin/tin'), ['build', join(dir, 'm.tin'), '--native', '-o', exe], { encoding: 'utf8' })
  assert.equal(b.status, 0, b.stderr)
  const port = await freePort()
  const p = spawn(exe, ['--port', String(port)], { env: { ...process.env, ...env }, stdio: ['ignore', 'pipe', 'pipe'] })
  await new Promise<void>((resolve, reject) => {
    let log = ''
    p.stderr!.on('data', (d) => ((log += d), /listening on/.test(log) && resolve()))
    p.on('exit', () => reject(new Error(`the server exited: ${log}`)))
  })
  return { port, p, exe }
}
const stop = (s: { p: ChildProcess; exe: string }) => {
  s.p.kill('SIGKILL')
  spawnSync('pkill', ['-KILL', '-f', s.exe])
}
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms))

test('a multiplexing worker: a request that waits or computes long does not hold up its other kept connections', { skip }, async () => {
  const s = await start({ TIN_SERVE_PROCS: '1' })
  const a = new Conn(s.port)
  const b = new Conn(s.port)
  try {
    assert.equal((await a.request('/')).body, 'ok')
    assert.equal((await b.request('/')).body, 'ok')
    for (const [path, said] of [['/nap', 'napped'], ['/spin', 'spun true']]) {
      const long = a.request(path)
      await sleep(100)
      const t0 = Date.now()
      const r = await b.request('/')
      assert.equal(r.body, 'ok')
      assert.ok(Date.now() - t0 < 400, `${path}: the other connection waited ${Date.now() - t0} ms`)
      assert.equal((await long).body, said)
    }
    // both still the same connections
    assert.equal((await a.request('/')).body, 'ok')
    assert.equal((await b.request('/')).body, 'ok')
  } finally {
    a.end()
    b.end()
    stop(s)
  }
})

test('a multiplexing worker that leaves gives its kept connections back: recycled every 25 requests, none is closed', { skip }, async () => {
  const s = await start({ TIN_SERVE_PROCS: '2', TIN_SERVE_RECYCLE: '25' })
  const conns = Array.from({ length: 4 }, () => new Conn(s.port))
  try {
    for (let i = 0; i < 300; i++) {
      const r = await conns[i % 4].request('/')
      assert.equal(r.body, 'ok', `request ${i}`)
      assert.equal(r.close, false, `request ${i} said Connection: close`)
    }
  } finally {
    for (const c of conns) c.end()
    stop(s)
  }
})

test('a worker retired after a stack overflow gives its other kept connections back', { skip }, async () => {
  const s = await start({ TIN_SERVE_PROCS: '1' })
  const a = new Conn(s.port)
  const b = new Conn(s.port)
  try {
    assert.equal((await a.request('/')).body, 'ok')
    assert.equal((await b.request('/')).body, 'ok')
    const deep = await a.request('/deep')
    assert.equal(deep.status, 500)
    assert.match(deep.body, /stack overflow \(infinite recursion\?\)/)
    for (let i = 0; i < 5; i++) assert.equal((await b.request('/')).body, 'ok', `request ${i} after the overflow`)
  } finally {
    a.end()
    b.end()
    stop(s)
  }
})
