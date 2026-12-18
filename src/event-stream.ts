// The binary event-stream framing (application/vnd.amazon.eventstream) that Bedrock's
// ConverseStream answers with. Each message is:
//   total length (u32) · headers length (u32) · prelude CRC32 · headers · payload · message CRC32
// Both CRCs are checked, so a cut or corrupted stream fails loudly instead of losing text.

export interface StreamMessage {
  headers: Record<string, string | number | boolean | Uint8Array>
  payload: Uint8Array
}

const TABLE = (() => {
  const t = new Uint32Array(256)
  for (let n = 0; n < 256; n++) {
    let c = n
    for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1
    t[n] = c >>> 0
  }
  return t
})()
export function crc32(b: Uint8Array, start = 0, end = b.length): number {
  let c = 0xffffffff
  for (let i = start; i < end; i++) c = TABLE[(c ^ b[i]) & 0xff] ^ (c >>> 8)
  return (c ^ 0xffffffff) >>> 0
}

export class EventStreamError extends Error {}

const dec = new TextDecoder()

function parseHeaders(b: Uint8Array, view: DataView, start: number, end: number): StreamMessage['headers'] {
  const out: StreamMessage['headers'] = {}
  let i = start
  while (i < end) {
    const nameLen = b[i++]
    const name = dec.decode(b.subarray(i, (i += nameLen)))
    const type = b[i++]
    switch (type) {
      case 0: out[name] = true; break
      case 1: out[name] = false; break
      case 2: out[name] = view.getInt8(i); i += 1; break
      case 3: out[name] = view.getInt16(i); i += 2; break
      case 4: out[name] = view.getInt32(i); i += 4; break
      case 5: case 8: out[name] = Number(view.getBigInt64(i)); i += 8; break
      case 6: case 7: {
        const len = view.getUint16(i)
        i += 2
        const v = b.subarray(i, (i += len))
        out[name] = type === 7 ? dec.decode(v) : v.slice()
        break
      }
      case 9: out[name] = b.slice(i, (i += 16)); break
      default: throw new EventStreamError(`event stream: unknown header type ${type}`)
    }
  }
  return out
}

/** Decode one complete message; `b` holds exactly its bytes. */
export function decodeMessage(b: Uint8Array): StreamMessage {
  const view = new DataView(b.buffer, b.byteOffset, b.byteLength)
  const total = view.getUint32(0)
  const headersLen = view.getUint32(4)
  if (total !== b.length || total < 16 || headersLen > total - 16) throw new EventStreamError('event stream: bad message length')
  if (crc32(b, 0, 8) !== view.getUint32(8)) throw new EventStreamError('event stream: prelude checksum mismatch')
  if (crc32(b, 0, total - 4) !== view.getUint32(total - 4)) throw new EventStreamError('event stream: message checksum mismatch')
  return { headers: parseHeaders(b, view, 12, 12 + headersLen), payload: b.slice(12 + headersLen, total - 4) }
}

/** Encode one message (used by tests and fixtures). Header values are strings. */
export function encodeMessage(headers: Record<string, string>, payload: Uint8Array | string): Uint8Array {
  const e = new TextEncoder()
  const p = typeof payload === 'string' ? e.encode(payload) : payload
  const hs: number[] = []
  for (const [k, v] of Object.entries(headers)) {
    const kb = e.encode(k)
    const vb = e.encode(v)
    hs.push(kb.length, ...kb, 7, vb.length >> 8, vb.length & 0xff, ...vb)
  }
  const total = 16 + hs.length + p.length
  const b = new Uint8Array(total)
  const view = new DataView(b.buffer)
  view.setUint32(0, total)
  view.setUint32(4, hs.length)
  view.setUint32(8, crc32(b, 0, 8))
  b.set(hs, 12)
  b.set(p, 12 + hs.length)
  view.setUint32(total - 4, crc32(b, 0, total - 4))
  return b
}

/** Split a byte stream into messages, however the bytes were chunked. */
export async function* eventStream(body: ReadableStream<Uint8Array>): AsyncGenerator<StreamMessage> {
  const reader = body.getReader()
  let buf = new Uint8Array(0)
  try {
    for (;;) {
      while (buf.length >= 4) {
        const total = new DataView(buf.buffer, buf.byteOffset, buf.byteLength).getUint32(0)
        if (total < 16 || total > 64 * 1024 * 1024) throw new EventStreamError('event stream: bad message length')
        if (buf.length < total) break
        yield decodeMessage(buf.subarray(0, total))
        buf = buf.subarray(total)
      }
      const { done, value } = await reader.read()
      if (done) break
      const next = new Uint8Array(buf.length + value.length)
      next.set(buf)
      next.set(value, buf.length)
      buf = next
    }
    if (buf.length) throw new EventStreamError(`event stream: the stream ended inside a message (${buf.length} bytes left)`)
  } finally {
    reader.releaseLock()
  }
}
