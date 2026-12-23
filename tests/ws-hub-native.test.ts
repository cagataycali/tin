// src/native/hub.c, the WebSocket hub of native servers, driven by tests/native/th-hub.c (a server of its own: accept,
// handshake, th_hub_add, an echo/publish program in C). The protocol and queue rules must match tin serve
// (tests/ws-server.test.ts); the fuzz comparison with tin serve is in this file too.
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { spawn, spawnSync } from 'node:child_process'
import { mkdtempSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { compile } from '../src/compiler.ts'
import { createHandler } from '../src/serve.ts'
import { listen } from '../src/serve-node.ts'
import { closeCode, frame, fuzzStreams, rawClient } from './ws-helpers.ts'

const root = join(import.meta.dirname, '..')
const cc = process.env.CC ?? 'cc'
const hasCc = spawnSync(cc, ['--version'], { stdio: 'ignore' }).status === 0
const dir = mkdtempSync(join(tmpdir(), 'tin-th-hub-'))
const bin = join(dir, 'th-hub')

function build() {
  const r = spawnSync(cc, ['-O2', '-Wall', '-Werror', '-Wno-unused-function', `-I${join(root, 'src/native')}`, '-o', bin, join(root, 'tests/native/th-hub.c'), join(root, 'src/native/tinhost.c')], { encoding: 'utf8' })
  assert.equal(r.status, 0, r.stderr)
}

async function hub(args: string[] = []) {
  const child = spawn(bin, ['0', ...args], { stdio: ['ignore', 'pipe', 'pipe'] })
  let out = ''
  child.stdout.on('data', (d) => (out += d))
  child.stderr.on('data', (d) => (out += d))
  for (let i = 0; i < 100 && !/port \d+/.test(out); i++) await new Promise((r) => setTimeout(r, 20))
  const port = Number(/port (\d+)/.exec(out)![1])
  return { port, out: () => out, kill: () => child.kill() }
}

test('hub: echo with a per-connection count, publish to the others, close with the program\'s code; close codes reported', { skip: !hasCc && 'no C compiler' }, async () => {
  build()
  const h = await hub()
  try {
    const a = new WebSocket(`ws://127.0.0.1:${h.port}/t`), b = new WebSocket(`ws://127.0.0.1:${h.port}/t`)
    const got: Record<string, string[]> = { a: [], b: [] }
    a.onmessage = (e) => got.a.push(String(e.data))
    b.onmessage = (e) => got.b.push(String(e.data))
    await Promise.all([a, b].map((w) => new Promise((r) => (w.onopen = r))))
    a.send('one')
    a.send('pub hello')
    b.send('two')
    await new Promise((r) => setTimeout(r, 200))
    const c = await new Promise<[number, string]>((r) => { a.onclose = (e) => r([e.code, e.reason]); a.send('close') })
    assert.deepEqual(got, { a: ['1: one', 'queued 1'], b: ['hello', '1: two'] })
    assert.deepEqual(c, [4000, 'bye'])
    b.close(4001, 'done')
    for (let i = 0; i < 50 && !/closed 2/.test(h.out()); i++) await new Promise((r) => setTimeout(r, 20))
    assert.match(h.out(), /closed 1 4000 bye\nclosed 2 4001 done\n/)
  } finally {
    h.kill()
  }
})

// the same limits as tests/ws-server.test.ts LIMITS('drop'): maxMessage 1024, maxBuffered 1 MiB, drop, idle 1 s
const LIMITS = `server L grants [net.listen] {
  ws "/l" {
    maxMessage: 1024
    maxBuffered: 1048576
    onSlow: drop
    idle: 1s
    message(c, m) { match m { WsText(t) => c.send(t).or(0), WsBinary(b) => c.sendBytes(b).or(0) } }
  }
}
`

async function codeOf(port: number, path: string, bytes: Buffer): Promise<number | undefined> {
  const c = await rawClient(port, path)
  c.sock.write(bytes)
  setTimeout(() => c.sock.end(), 30)
  await c.ended
  return closeCode(c.got())
}

test('hub vs tin serve: the same close code for 1009 (whole and fragmented), 1007, 1002 and 300 fuzzed streams', { skip: !hasCc && 'no C compiler', timeout: 120_000 }, async () => {
  build()
  const h = await hub(['1024', '1048576', '0', '1000'])
  const { wasm } = compile(LIMITS)
  const handler = createHandler({ wasm: new WebAssembly.Module(wasm), log: () => {} })
  const { server, port } = await listen(() => handler, 0)
  try {
    const cases: [string, Buffer][] = [
      ['over maxMessage', frame(1, 'y'.repeat(1025))],
      ['fragmented over maxMessage', Buffer.concat([frame(1, 'a'.repeat(600), false), frame(0, 'b'.repeat(600))])],
      ['bad UTF-8', frame(1, Buffer.from([0x68, 0xc3, 0x28]))],
      ['UTF-8 cut across fragments then fine', Buffer.concat([frame(1, Buffer.from([0xe2, 0x82]), false), frame(0, Buffer.from([0xac])), frame(8, Buffer.from([3, 232]))])],
      ['unmasked', Buffer.from([0x81, 0x02, 0x68, 0x69])],
      ['close 1000', frame(8, Buffer.from([3, 232]))],
      ['close with a bad code', frame(8, Buffer.from([3, 237]))],
      ['close of 1 byte', frame(8, Buffer.from([3]))],
      ['ping too long', frame(9, 'p'.repeat(126))],
      ['continuation first', frame(0, 'x')],
    ]
    for (const [name, bytes] of cases) assert.equal(await codeOf(h.port, '/t', bytes), await codeOf(port, '/l', bytes), name)
    const diffs: string[] = []
    const streams = fuzzStreams(300)
    for (const [i, bytes] of streams.entries()) {
      const [a, b] = [await codeOf(h.port, '/t', bytes), await codeOf(port, '/l', bytes)]
      if (a !== b) diffs.push(`stream ${i}: hub ${a}, tin serve ${b}`)
    }
    assert.deepEqual(diffs, [])
  } finally {
    h.kill()
    server.closeAllConnections?.()
    server.close()
  }
})

test('hub: silence → ping, then 1001 after idle; a client that never reads is skipped and its buffer stays ≤ maxBuffered', { skip: !hasCc && 'no C compiler', timeout: 60_000 }, async () => {
  build()
  const h = await hub(['1024', '65536', '0', '1000'])
  try {
    const quiet = await rawClient(h.port, '/t')
    const t0 = Date.now()
    await quiet.ended
    assert.equal(quiet.got()[0] & 15, 9)
    assert.equal(closeCode(quiet.got()), 1001)
    assert.ok(Date.now() - t0 >= 1500)
    const slow = await rawClient(h.port, '/t')
    slow.sock.pause()
    const fast = new WebSocket(`ws://127.0.0.1:${h.port}/t`)
    await new Promise((r) => (fast.onopen = r))
    let got = 0
    let queued = -1
    fast.onmessage = (e) => { if (String(e.data).startsWith('queued')) queued = Number(String(e.data).slice(7)); else got++ }
    // "big N" publishes N × 16 KiB to "all" except the sender: the slow client takes at most 64 KiB before it is skipped
    const other = new WebSocket(`ws://127.0.0.1:${h.port}/t`)
    await new Promise((r) => (other.onopen = r))
    let otherQueued = -1
    other.onmessage = (e) => { if (String(e.data).startsWith('queued')) otherQueued = Number(String(e.data).slice(7)) }
    other.send('big 3')
    for (let i = 0; i < 100 && (otherQueued < 0 || got < 3); i++) await new Promise((r) => setTimeout(r, 20))
    assert.equal(got, 3)
    // 3 to fast; the slow one: as much as fits (its kernel buffer takes some first)
    assert.ok(otherQueued >= 3 && otherQueued <= 6, `queued ${otherQueued}`)
    void queued
    fast.close()
    other.close()
    slow.sock.destroy()
  } finally {
    h.kill()
  }
})
