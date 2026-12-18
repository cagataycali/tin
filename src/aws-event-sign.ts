// Signing a stream of events (SigV4 "STREAMING-AWS4-HMAC-SHA256-EVENTS"), for request bodies
// that are an event stream sent while the response streams back: Nova Sonic's
// InvokeModelWithBidirectionalStream. Each event is wrapped in an outer message whose headers
// are `:date` and `:chunk-signature`; every signature chains on the one before it, starting
// from the request's own signature. An empty signed message ends the stream.
// WebCrypto only, like aws-sign.ts.

import { amzDate, hmacBytes, sha256Hex, signingKey, signV4, toHex } from './aws-sign.ts'
import type { Credentials } from './aws-sign.ts'
import { crc32 } from './event-stream.ts'

export const STREAMING_PAYLOAD = 'STREAMING-AWS4-HMAC-SHA256-EVENTS'

type HeaderValue = { type: 'string'; value: string } | { type: 'bytes'; value: Uint8Array } | { type: 'timestamp'; value: number }

const enc = new TextEncoder()

/** Event-stream headers with typed values (string 7, byte array 6, timestamp 8). */
export function encodeHeaders(headers: [string, HeaderValue][]): Uint8Array {
  const out: number[] = []
  for (const [name, v] of headers) {
    const nb = enc.encode(name)
    out.push(nb.length, ...nb)
    if (v.type === 'string' || v.type === 'bytes') {
      const vb = v.type === 'string' ? enc.encode(v.value) : v.value
      out.push(v.type === 'string' ? 7 : 6, vb.length >> 8, vb.length & 0xff)
      for (let i = 0; i < vb.length; i++) out.push(vb[i])
    } else {
      out.push(8)
      const big = BigInt(v.value)
      for (let i = 7; i >= 0; i--) out.push(Number((big >> BigInt(i * 8)) & 0xffn))
    }
  }
  return new Uint8Array(out)
}

/** One event-stream message from encoded headers and a payload. */
export function frame(headers: Uint8Array, payload: Uint8Array): Uint8Array {
  const total = 16 + headers.length + payload.length
  const b = new Uint8Array(total)
  const view = new DataView(b.buffer)
  view.setUint32(0, total)
  view.setUint32(4, headers.length)
  view.setUint32(8, crc32(b, 0, 8))
  b.set(headers, 12)
  b.set(payload, 12 + headers.length)
  view.setUint32(total - 4, crc32(b, 0, total - 4))
  return b
}

export interface EventSigner {
  /** Request headers to open the stream with (authorization included). */
  headers: Record<string, string>
  /** Wrap one already-encoded event message in a signed envelope. */
  sign(message: Uint8Array, now?: Date): Promise<Uint8Array>
  /** The empty signed message that ends the input stream. */
  end(now?: Date): Promise<Uint8Array>
}

export async function eventSigner(
  r: { url: string; headers: Record<string, string> },
  c: Credentials,
  scope: { region: string; service: string },
  now: Date = new Date(),
): Promise<EventSigner> {
  const headers = await signV4({ method: 'POST', url: r.url, headers: r.headers, body: '' }, c, scope, now, { payloadHash: STREAMING_PAYLOAD })
  let prior = /Signature=([0-9a-f]+)/.exec(headers.authorization)![1]
  const keys = new Map<string, Uint8Array>()
  const sign = async (message: Uint8Array, at: Date = new Date()) => {
    const date = amzDate(at)
    const day = date.slice(0, 8)
    let key = keys.get(day)
    if (!key) keys.set(day, (key = await signingKey(c.secretAccessKey, day, scope.region, scope.service)))
    const dateHeader = encodeHeaders([[':date', { type: 'timestamp', value: at.getTime() }]])
    const toSign = ['AWS4-HMAC-SHA256-PAYLOAD', date, `${day}/${scope.region}/${scope.service}/aws4_request`, prior, await sha256Hex(dateHeader), await sha256Hex(message)].join('\n')
    const sig = await hmacBytes(key, toSign)
    prior = toHex(sig)
    return frame(encodeHeaders([[':date', { type: 'timestamp', value: at.getTime() }], [':chunk-signature', { type: 'bytes', value: sig }]]), message)
  }
  return { headers, sign, end: (at) => sign(new Uint8Array(0), at) }
}
