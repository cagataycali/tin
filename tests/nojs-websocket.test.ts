// WebSocket routes in a native server (wasi-shim/src/ws.rs, the session in src/wasi-serve.ts): a client sees what
// tin serve sends (agent events, done, the error texts, a fresh agent after an error), and the frames follow RFC 6455
// where it says MUST, on the native server and on tin serve alike (src/serve-node.ts), checked byte by byte with a raw
// TCP client (an autobahn-style list of cases).
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { spawn, spawnSync, type ChildProcess } from 'node:child_process'
import { mkdtempSync, writeFileSync } from 'node:fs'
import { connect } from 'node:net'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { nativeAvailable } from '../src/native.ts'

const root = join(dirname(fileURLToPath(import.meta.url)), '..')
const tin = join(root, 'bin/tin')
const dir = mkdtempSync(join(tmpdir(), 'tin-ws-'))
const skip = nativeAvailable() ? false : 'wasm2c (wabt) is not installed'

const program = `/// Multiplies two numbers.
tool fn mul(a: int, b: int): int => a * b

/// A helper.
agent Helper {
  model: "mock"
  tools: [mul]
}

/// Says it back.
agent Echo { model: "mock" }

/// Gives up after one turn.
agent Short {
  model: "mock"
  tools: [mul]
  maxTurns: 1
}

server App grants [net.listen, model] {
  agents: [Helper]
  ws "/chat" = Helper
  ws "/echo" = Echo
  ws "/short" = Short
  get "/" () => "home"
}
`
const wait = (ms: number) => new Promise((r) => setTimeout(r, ms))

async function start(cmd: string, args: string[], port: number): Promise<ChildProcess> {
  const p = spawn(cmd, args, { env: { ...process.env, PORT: String(port) }, stdio: ['ignore', 'pipe', 'pipe'] })
  for (let i = 0; i < 200; i++) {
    if (await fetch(`http://127.0.0.1:${port}/`).then((r) => r.text().then(() => true), () => false)) return p
    await wait(50)
  }
  p.kill()
  throw new Error(`${cmd} did not start`)
}

/** A whole conversation over the WebSocket API: every message the server sent, in order. */
async function conversation(port: number, path: string, msgs: (string | Uint8Array)[]): Promise<string[]> {
  const ws = new WebSocket(`ws://127.0.0.1:${port}${path}`)
  const got: string[] = []
  const opened = await new Promise<boolean>((res) => ((ws.onopen = () => res(true)), (ws.onerror = () => res(false))))
  if (!opened) return ['(refused)']
  ws.onmessage = (e) => got.push(String(e.data))
  for (const m of msgs) {
    const before = got.length
    ws.send(m)
    for (let i = 0; i < 200 && !got.slice(before).some((g) => /"type":"(done|error)"/.test(g)); i++) await wait(10)
  }
  ws.close()
  return got
}

test('a native WebSocket route talks like tin serve (events, done, errors, an agent\'s panic, the agent endpoint, a 404)', { skip }, async () => {
  const f = join(dir, 'app.tin')
  writeFileSync(f, program)
  const exe = join(dir, 'app')
  const b = spawnSync(tin, ['build', f, '--native', '-o', exe], { encoding: 'utf8' })
  assert.equal(b.status, 0, b.stderr)
  const runs: string[][] = []
  for (const [cmd, args, port] of [[tin, ['serve', f, '--port', '7861'], 7861], [exe, ['--port', '7862'], 7862]] as const) {
    const p = await start(cmd, [...args], port)
    try {
      runs.push([
        ...(await conversation(port, '/chat', ['hello', '{"prompt": "what is 3 times 4 with mul"}', '{"type": "prompt", "text": "again"}', '{bad', '{"x": 1}', '   ', new Uint8Array([1, 2])])),
        // a text message that starts with U+FEFF reaches the agent with it
        ...(await conversation(port, '/echo', ['\uFEFFbom first'])),
        // an agent's failure is a panic, as tin serve words it
        ...(await conversation(port, '/short', ['what is 3 times 4 with mul'])),
        ...(await conversation(port, '/agents/Helper/ws', ['hi there'])),
        ...(await conversation(port, '/nope', ['x'])),
        await (await fetch(`http://127.0.0.1:${port}/agents/Helper`)).text(),
      ])
    } finally {
      p.kill()
    }
  }
  assert.ok(runs[0].includes('{"type":"done","text":"mock: 12","turns":2,"tokens":292}'))
  assert.ok(runs[0].includes('{"type":"error","message":"Helper is a text agent: send text messages"}'))
  assert.ok(runs[0].includes('(refused)'))
  assert.ok(runs[0].some((m) => m.includes('\uFEFFbom first')), 'the BOM is kept')
  assert.ok(runs[0].includes('{"type":"error","message":"panic: Short did not finish within 1 turns (set maxTurns to allow more)"}'), runs[0].join('\n'))
  assert.deepEqual(runs[1], runs[0])
})

// ── frames, byte by byte ────────────────────────────────────────────────

/** A client frame: masked (unless told not to), FIN, opcode, payload. */
function frame(op: number, payload: Uint8Array | string, o: { fin?: boolean; mask?: boolean; rsv?: number; len?: bigint } = {}): Buffer {
  const p = Buffer.from(typeof payload === 'string' ? Buffer.from(payload) : payload)
  const n = o.len ?? BigInt(p.length)
  const head = [((o.fin ?? true) ? 0x80 : 0) | ((o.rsv ?? 0) << 4) | op]
  const m = o.mask ?? true ? 0x80 : 0
  if (n < 126n) head.push(m | Number(n))
  else if (n < 65536n) head.push(m | 126, Number(n >> 8n), Number(n & 255n))
  else head.push(m | 127, ...Array.from({ length: 8 }, (_, i) => Number((n >> BigInt(56 - i * 8)) & 255n)))
  if (!(o.mask ?? true)) return Buffer.concat([Buffer.from(head), p])
  const key = Buffer.from([0x12, 0x34, 0x56, 0x78])
  return Buffer.concat([Buffer.from(head), key, Buffer.from(p.map((x, i) => x ^ key[i & 3]))])
}

/** Server frames out of raw bytes (after the 101 head). */
function parse(b: Buffer): { op: number; payload: Buffer }[] {
  const out: { op: number; payload: Buffer }[] = []
  let at = 0
  while (at + 2 <= b.length) {
    let n = b[at + 1] & 0x7f
    let h = 2
    if (n === 126) (n = b.readUInt16BE(at + 2)), (h = 4)
    else if (n === 127) (n = Number(b.readBigUInt64BE(at + 2))), (h = 10)
    if (at + h + n > b.length) break
    out.push({ op: b[at] & 0x0f, payload: b.subarray(at + h, at + h + n) })
    at += h + n
  }
  return out
}

/** Open a raw upgrade, send the frames, collect what comes back until the server closes (or 1.5 s). */
function raw(port: number, frames: Buffer[], key = 'dGhlIHNhbXBsZSBub25jZQ=='): Promise<{ head: string; frames: { op: number; payload: Buffer }[] }> {
  return new Promise((resolve) => {
    const s = connect(port, '127.0.0.1')
    let buf = Buffer.alloc(0)
    let sent = false
    const done = () => {
      const i = buf.indexOf('\r\n\r\n')
      resolve({ head: i < 0 ? buf.toString() : buf.subarray(0, i).toString(), frames: i < 0 ? [] : parse(buf.subarray(i + 4)) })
      s.destroy()
    }
    const timer = setTimeout(done, 1500)
    s.on('data', (d) => {
      buf = Buffer.concat([buf, d])
      if (!sent && buf.includes('\r\n\r\n')) {
        sent = true
        for (const f of frames) s.write(f)
      }
    })
    s.on('close', () => (clearTimeout(timer), done()))
    s.on('error', () => {})
    s.write(`GET /chat HTTP/1.1\r\nHost: 127.0.0.1\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Key: ${key}\r\nSec-WebSocket-Version: 13\r\n\r\n`)
  })
}

const closeCode = (fs: { op: number; payload: Buffer }[]) => {
  const c = fs.find((f) => f.op === 8)
  return c ? (c.payload.length >= 2 ? c.payload.readUInt16BE(0) : 0) : -1
}
const texts = (fs: { op: number; payload: Buffer }[]) => fs.filter((f) => f.op === 1).map((f) => f.payload.toString())

test('WebSocket frames follow RFC 6455 on the native server and on tin serve: handshake, masking, opcodes, control frames, fragments, UTF-8, sizes, close', { skip }, async () => {
  const f = join(dir, 'app.tin')
  writeFileSync(f, program)
  const exe = join(dir, 'app-rfc')
  const b = spawnSync(tin, ['build', f, '--native', '-o', exe], { encoding: 'utf8' })
  assert.equal(b.status, 0, b.stderr)
  for (const [cmd, args, port] of [[exe, ['--port', '7863'], 7863], [tin, ['serve', f, '--port', '7864'], 7864]] as const) {
    const p = await start(cmd, [...args], port)
    try {
      // the RFC's own example key and answer (section 1.3)
      const ok = await raw(port, [frame(8, Buffer.from([0x03, 0xe8]))])
      assert.match(ok.head, /^HTTP\/1\.1 101 Switching Protocols\r\n/)
      assert.match(ok.head, /sec-websocket-accept: s3pPLMBiTxaQ9kYGzzhZRbK\+xOo=/i)
      assert.equal(closeCode(ok.frames), 1000, 'a close is echoed with its code')
      const cases: [string, Buffer[], number][] = [
        ['an unmasked frame', [frame(1, 'hi', { mask: false })], 1002],
        ['RSV1 set', [frame(1, 'hi', { rsv: 4 })], 1002],
        ['opcode 3', [frame(3, 'hi')], 1002],
        ['a continuation with nothing to continue', [frame(0, 'hi')], 1002],
        ['a new text frame inside a fragmented one', [frame(1, 'he', { fin: false }), frame(1, 'llo')], 1002],
        ['a ping over 125 bytes', [frame(9, Buffer.alloc(126))], 1002],
        ['a fragmented ping', [frame(9, 'x', { fin: false })], 1002],
        ['a text message that is not UTF-8', [frame(1, Buffer.from([0xff, 0xfe]))], 1007],
        ['UTF-8 broken across two fragments', [frame(1, Buffer.from([0xe2]), { fin: false }), frame(0, Buffer.from([0x28, 0xa1]))], 1007],
        // fail fast (RFC 6455 8.1, Autobahn 6.4.x): the first fragment is already bad, and the rest never comes
        ['bad UTF-8 in a first fragment, the message never finished', [frame(1, Buffer.from([0x68, 0xff]), { fin: false })], 1007],
        ['bad UTF-8 in a middle fragment', [frame(1, 'ok', { fin: false }), frame(0, Buffer.from([0xc0, 0x80]), { fin: false })], 1007],
        ['a character cut off by the end of the message', [frame(1, Buffer.from([0x68, 0xe2, 0x82]))], 1007],
        ['a message over 1 MiB', [frame(1, '', { len: 1048577n })], 1009],
        ['a length with its top bit set', [frame(1, '', { len: 1n << 63n })], 1002],
        ['a close with a 1-byte body', [frame(8, Buffer.from([3]))], 1002],
        ['a close with code 1005 (never sent)', [frame(8, Buffer.from([0x03, 0xed]))], 1002],
        ['a close with code 999', [frame(8, Buffer.from([0x03, 0xe7]))], 1002],
        ['a close reason that is not UTF-8', [frame(8, Buffer.from([0x03, 0xe8, 0xff]))], 1007],
      ]
      for (const [what, frames, code] of cases) assert.equal(closeCode((await raw(port, frames)).frames), code, what)
      // a ping is answered with a pong carrying its payload; a pong is ignored; fragments (with a ping between them)
      // make one message, and UTF-8 split across fragments is fine
      const flow = await raw(port, [frame(9, 'ping!'), frame(10, 'pong?'), frame(1, Buffer.from([0x68, 0xe2]), { fin: false }), frame(9, 'mid'), frame(0, Buffer.from([0x82, 0xac]), { fin: true })])
      const pongs = flow.frames.filter((x) => x.op === 10).map((x) => x.payload.toString())
      assert.deepEqual(pongs, ['ping!', 'mid'])
      assert.ok(texts(flow.frames).some((t) => t.startsWith('{"type":"done"')), texts(flow.frames).join(' | '))
    } finally {
      p.kill()
    }
  }
})
