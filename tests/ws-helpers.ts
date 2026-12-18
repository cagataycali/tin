// Raw WebSocket clients for the ws server tests (tin serve: tests/ws-server.test.ts, the native hub: tests/ws-hub-native.test.ts).
import { connect } from 'node:net'
import type { Socket } from 'node:net'

// ── raw sockets: a client that never reads, that sends bad frames, that sends whatever ─────────────────────────────
export function rawClient(port: number, path: string): Promise<{ sock: Socket; frame: (op: number, payload: Buffer | string, fin?: boolean) => Buffer; got: () => Buffer; ended: Promise<void> }> {
  return new Promise((resolve, reject) => {
    const sock = connect(port, '127.0.0.1')
    let buf = Buffer.alloc(0)
    let ended!: () => void
    const endedP = new Promise<void>((r) => (ended = r))
    sock.on('close', () => ended())
    sock.on('error', () => {})
    const frame = (op: number, payload: Buffer | string, fin = true) => {
      const p = Buffer.from(payload)
      const mask = Buffer.from([1, 2, 3, 4])
      const n = p.length
      const head = n < 126 ? Buffer.from([(fin ? 0x80 : 0) | op, 0x80 | n]) : n < 65536 ? Buffer.from([(fin ? 0x80 : 0) | op, 0x80 | 126, n >> 8, n & 255]) : (() => { const b = Buffer.alloc(10); b[0] = (fin ? 0x80 : 0) | op; b[1] = 0x80 | 127; b.writeBigUInt64BE(BigInt(n), 2); return b })()
      const body = Buffer.from(p.map((x, i) => x ^ mask[i & 3]))
      return Buffer.concat([head, mask, body])
    }
    sock.once('connect', () => sock.write(`GET ${path} HTTP/1.1\r\nHost: x\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Key: dGhlIHNhbXBsZSBub25jZQ==\r\nSec-WebSocket-Version: 13\r\n\r\n`))
    const onData = (c: Buffer) => {
      buf = Buffer.concat([buf, c])
      const end = buf.indexOf('\r\n\r\n')
      if (end < 0) return
      if (!buf.subarray(0, 12).toString().includes('101')) return reject(new Error(buf.toString()))
      buf = buf.subarray(end + 4)
      sock.off('data', onData)
      sock.on('data', (d: Buffer) => (buf = Buffer.concat([buf, d])))
      resolve({ sock, frame, got: () => buf, ended: endedP })
    }
    sock.on('data', onData)
  })
}
/** The close code in the first close frame the server sent, if any. */
export function closeCode(b: Buffer): number | undefined {
  for (let at = 0; at + 2 <= b.length; ) {
    const op = b[at] & 15
    let n = b[at + 1] & 127
    let h = 2
    if (n === 126) (n = b.readUInt16BE(at + 2)), (h = 4)
    else if (n === 127) (n = Number(b.readBigUInt64BE(at + 2))), (h = 10)
    if (op === 8) return n >= 2 ? b.readUInt16BE(at + h) : 1005
    at += h + n
  }
  return undefined
}
export const until = async (f: () => boolean, ms = 5000) => {
  for (const t0 = Date.now(); !f() && Date.now() - t0 < ms; ) await new Promise((r) => setTimeout(r, 10))
  return f()
}


/** A masked client frame. */
export function frame(op: number, payload: Buffer | string, fin = true): Buffer {
  const p = Buffer.from(payload)
  const mask = Buffer.from([1, 2, 3, 4])
  const n = p.length
  const head = n < 126 ? Buffer.from([(fin ? 0x80 : 0) | op, 0x80 | n]) : n < 65536 ? Buffer.from([(fin ? 0x80 : 0) | op, 0x80 | 126, n >> 8, n & 255]) : (() => { const b = Buffer.alloc(10); b[0] = (fin ? 0x80 : 0) | op; b[1] = 0x80 | 127; b.writeBigUInt64BE(BigInt(n), 2); return b })()
  return Buffer.concat([head, mask, Buffer.from(p.map((x, i) => x ^ mask[i & 3]))])
}

/** n seeded streams of random, bit-flipped and truncated frames (0x00 and lone 0x80-0xFF bytes, unknown opcodes). */
export function fuzzStreams(count: number, seed0 = 12345): Buffer[] {
  let seed = seed0
  const rnd = (n: number) => ((seed = (seed * 1103515245 + 12345) & 0x7fffffff), seed % n)
  const out: Buffer[] = []
  for (let i = 0; i < count; i++) {
    const parts: Buffer[] = []
    for (let k = 0; k < 1 + rnd(4); k++) {
      const kind = rnd(5)
      const len = rnd(3) === 0 ? rnd(1400) : rnd(130)
      const payload = Buffer.from(Array.from({ length: len }, () => rnd(256)))
      let f = frame([0, 1, 2, 8, 9, 10, 3, 11][rnd(8)], payload, rnd(4) !== 0)
      if (kind === 0) f = Buffer.from(Array.from({ length: 1 + rnd(40) }, () => rnd(256)))
      else if (kind === 1) f[rnd(f.length)] ^= 1 << rnd(8)
      else if (kind === 2) f = f.subarray(0, rnd(f.length))
      parts.push(f)
    }
    out.push(Buffer.concat(parts))
  }
  return out
}
