// NET-B4 gate: a client that floods pings and never reads must not grow the server (tin serve and a native server).
// Pongs stay within maxBuffered (RFC 6455 5.5.3 lets a server skip pings) and reading stops while the client is behind.
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { execFileSync, spawn, spawnSync } from 'node:child_process'
import { mkdtempSync } from 'node:fs'
import { connect, createServer } from 'node:net'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { nativeAvailable } from '../src/native.ts'
import { frame } from './ws-helpers.ts'

const root = join(import.meta.dirname, '..')
const tin = join(root, 'bin/tin')
const dir = mkdtempSync(join(tmpdir(), 'tin-pingflood-'))
const freePort = () => new Promise<number>((r) => { const s = createServer().listen(0, '127.0.0.1', () => { const p = (s.address() as { port: number }).port; s.close(() => r(p)) }) })
const rssMiB = (pid: number) => Number(execFileSync('ps', ['-o', 'rss=', '-p', String(pid)]).toString().trim()) / 1024
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms))

async function start(cmd: string, args: string[]) {
  const port = await freePort()
  const child = spawn(cmd, [...args, '--port', String(port)], { stdio: ['ignore', 'pipe', 'pipe'] })
  let out = ''
  child.stdout.on('data', (d) => (out += d))
  child.stderr.on('data', (d) => (out += d))
  for (let i = 0; i < 300 && !/listening/.test(out); i++) await sleep(50)
  return { port, pid: child.pid!, kill: () => child.kill() }
}

/** Write up to `mib` MiB of 125-byte pings on a socket that never reads, for at most `ms`; how much went out. */
async function flood(port: number, mib: number, ms: number): Promise<number> {
  const sock = connect(port, '127.0.0.1')
  await new Promise((r) => sock.once('connect', r))
  sock.write('GET /echo HTTP/1.1\r\nHost: x\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Key: dGhlIHNhbXBsZSBub25jZQ==\r\nSec-WebSocket-Version: 13\r\n\r\n')
  await sleep(200)
  sock.pause()
  const chunk = Buffer.concat(Array.from({ length: 512 }, () => frame(9, Buffer.alloc(125, 7))))
  let sent = 0
  const until = Date.now() + ms
  while (sent < mib * 1048576 && Date.now() < until && !sock.destroyed) {
    if (!sock.write(chunk)) await new Promise((r) => { sock.once('drain', r); setTimeout(r, 200) })
    sent += chunk.length
  }
  sock.destroy()
  return sent
}

const ECHO = join(root, 'examples/net/echo-ws.tin')

test('tin serve: 60 MiB of pings (or 8 s of them) from a client that never reads → server RSS bounded', { timeout: 120_000 }, async () => {
  const s = await start(tin, ['serve', ECHO])
  try {
    const before = rssMiB(s.pid)
    const sent = await flood(s.port, 60, 8_000)
    const after = rssMiB(s.pid)
    assert.ok(after - before < 32, `RSS ${before.toFixed(0)} → ${after.toFixed(0)} MiB after ${(sent / 1048576).toFixed(0)} MiB of pings`)
  } finally {
    s.kill()
  }
})

test('native server: 60 MiB of pings (or 8 s of them) from a client that never reads → server RSS bounded', { skip: nativeAvailable() ? false : 'wasm2c (wabt) is not installed', timeout: 180_000 }, async () => {
  const exe = join(dir, 'echo')
  const b = spawnSync(tin, ['build', ECHO, '--native', '-o', exe], { encoding: 'utf8' })
  assert.equal(b.status, 0, b.stderr)
  const s = await start(exe, [])
  try {
    // the hub is the server's other process: measure every process of the server
    const all = () => execFileSync('pgrep', ['-f', exe]).toString().trim().split('\n').map(Number).reduce((a, p) => a + rssMiB(p), 0)
    const before = all()
    const sent = await flood(s.port, 60, 8_000)
    const after = all()
    assert.ok(after - before < 32, `RSS ${before.toFixed(0)} → ${after.toFixed(0)} MiB after ${(sent / 1048576).toFixed(0)} MiB of pings`)
  } finally {
    s.kill()
  }
})
