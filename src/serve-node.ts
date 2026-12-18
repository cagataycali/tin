// Node's http server in front of a fetch handler (src/serve.ts): what `tin serve` and the
// `node.js` entry of `tin build --target server` run. Node only.
//
// Decisions:
// - The adapter only translates: node:http request → web Request, web Response → node:http
//   response, streaming the body as it is produced (SSE flushes each event).
// - `tin serve` reloads on save: the file is recompiled and the next request gets the new handler.
//   A compile error keeps the old handler serving and prints the error.

import { createHash } from 'node:crypto'
import { setFlagsFromString } from 'node:v8'
import { runInNewContext } from 'node:vm'
import { createServer } from 'node:http'
import type { IncomingMessage, Server, ServerResponse } from 'node:http'
import type { Duplex } from 'node:stream'
import { Readable } from 'node:stream'
import type { Handler, TinSocket } from './serve.ts'
import { wholeBody } from './serve.ts'

// a full collection on demand (src/serve.ts: after a retired ws instance's last connection ends, so its wasm memory goes)
try {
  setFlagsFromString('--expose_gc')
  ;(globalThis as { __tinGc?: () => void }).__tinGc ??= runInNewContext('gc') as () => void
} catch {}

/** A node:http request as a web Request (`signal`: aborted when the client goes away before its answer). */
export function toRequest(req: IncomingMessage, base: string, signal?: AbortSignal): Request {
  const headers = new Headers()
  for (const [k, v] of Object.entries(req.headers)) {
    if (v === undefined) continue
    if (Array.isArray(v)) for (const x of v) headers.append(k, x)
    else headers.set(k, v)
  }
  const method = req.method ?? 'GET'
  const body = method === 'GET' || method === 'HEAD' ? undefined : (Readable.toWeb(req) as ReadableStream<Uint8Array>)
  return new Request(new URL(req.url ?? '/', base), { method, headers, body, signal, duplex: 'half' } as RequestInit)
}

/** Write a web Response to a node:http response, streaming its body. */
export async function writeResponse(res: ServerResponse, r: Response): Promise<void> {
  const headers: Record<string, string> = {}
  r.headers.forEach((v, k) => (headers[k] = v))
  // a body made whole (a route's string, bytes or JSON): one write with its length, not a stream read back in chunks
  const body = r.body && !r.bodyUsed ? wholeBody.get(r) : undefined
  if (body !== undefined) {
    if (!headers['content-length']) headers['content-length'] = String(typeof body === 'string' ? Buffer.byteLength(body) : body.byteLength)
    res.writeHead(r.status, headers)
    return void res.end(body)
  }
  res.writeHead(r.status, headers)
  if (!r.body) return void res.end()
  const reader = r.body.getReader()
  const cancel = () => reader.cancel().catch(() => {})
  res.on('close', cancel)
  // the client left while the handler was still working: 'close' is not emitted a second time
  if (res.destroyed) cancel()
  for (;;) {
    const { done, value } = await reader.read()
    if (done) break
    res.write(value)
  }
  res.end()
}

/** Listen on `port` (0 = any free port); `current()` is asked for the handler on every request. */
export function listen(current: () => Handler, port: number, host = '127.0.0.1'): Promise<{ server: Server; port: number }> {
  const server = createServer(async (req, res) => {
    const gone = new AbortController()
    res.on('close', () => void (res.writableFinished || gone.abort()))
    try {
      const r = await current().fetch(toRequest(req, `http://${req.headers.host ?? `${host}:${port}`}`, gone.signal))
      await writeResponse(res, r)
    } catch (e) {
      if (!res.headersSent) res.writeHead(500, { 'content-type': 'text/plain' })
      res.end(`internal error: ${(e as Error).message}\n`)
    }
  })
  server.on('upgrade', (req, sock: Duplex) => {
    const handler = current()
    const request = toRequest(req, `http://${req.headers.host ?? `${host}:${port}`}`)
    const key = req.headers['sec-websocket-key']
    if (!handler.wants(request) || typeof key !== 'string') {
      sock.end('HTTP/1.1 404 Not Found\r\ncontent-type: text/plain\r\nconnection: close\r\n\r\nno WebSocket endpoint here\n')
      return
    }
    const route = handler.wsRoute(request)
    if (route && handler.wsFull()) {
      sock.end('HTTP/1.1 503 Service Unavailable\r\ncontent-type: text/plain\r\nretry-after: 5\r\nconnection: close\r\n\r\ntoo many connections\n')
      return
    }
    const accept = createHash('sha1').update(key + '258EAFA5-E914-47DA-95CA-C5AB0DC85B11').digest('base64')
    sock.write(`HTTP/1.1 101 Switching Protocols\r\nupgrade: websocket\r\nconnection: Upgrade\r\nsec-websocket-accept: ${accept}\r\n\r\n`)
    // one connection's failure closes that connection (1011), never the server
    const fail = (e: unknown) => {
      console.error(`ws ${new URL(request.url).pathname}: ${(e as Error)?.stack ?? e}`)
      try { sock.end(frame(0x8, Buffer.from([0x03, 0xf3]))) } catch {}
    }
    try {
      const r: unknown = handler.socket(nodeSocket(sock, route ? { maxMessage: route.maxMessage, idleMs: route.idleMs, maxBuffered: route.maxBuffered } : { maxMessage: handler.messageLimit?.(request) }), request)
      if (r && typeof (r as Promise<unknown>).catch === 'function') (r as Promise<unknown>).catch(fail)
    } catch (e) {
      fail(e)
    }
  })
  return new Promise((resolve, reject) => {
    server.once('error', reject)
    server.listen(port, host, () => {
      const addr = server.address()
      resolve({ server, port: typeof addr === 'object' && addr ? addr.port : port })
    })
  })
}

/** Frame one message (server → client frames are never masked). */
function frame(op: number, payload: Buffer): Buffer {
  const n = payload.length
  const head = n < 126 ? Buffer.from([0x80 | op, n]) : n < 65536 ? Buffer.from([0x80 | op, 126, n >> 8, n & 255]) : Buffer.concat([Buffer.from([0x80 | op, 127]), (() => { const b = Buffer.alloc(8); b.writeBigUInt64BE(BigInt(n)); return b })()])
  return Buffer.concat([head, payload])
}

/** Close codes a peer may send (RFC 6455 7.4): the defined ones that may go on the wire, and 3000–4999. */
const validClose = (c: number) => (c >= 1000 && c <= 1003) || (c >= 1007 && c <= 1011) || (c >= 3000 && c <= 4999)
// ignoreBOM: a leading U+FEFF is part of the message (the native server and Buffer.toString keep it too)
const utf8 = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true })

/**
 * RFC 6455 over a raw socket: text and binary messages (fragmented or not), ping/pong, close. Strict where the RFC says
 * MUST, as a native server is (wasi-shim/src/ws.rs): client frames masked, RSV bits 0, known opcodes, control frames
 * whole and at most 125 bytes, continuations only inside a fragmented message (1002); text valid UTF-8, also across
 * fragments (1007); a message over maxMessage (default 1 MB; a voice agent's socket takes pictures, so more) (1009); close codes and reasons checked, a valid close echoed.
 */
export function nodeSocket(sock: Duplex, opts: { maxMessage?: number; idleMs?: number; maxBuffered?: number } = {}): TinSocket {
  const maxMessage = opts.maxMessage ?? 1 << 20
  const maxBuffered = opts.maxBuffered ?? 1 << 20
  // reading stops for two reasons: the program is behind (pause()), or the client is (our writes past maxBuffered: a
  // client that pings and never reads would otherwise grow us without bound); it resumes when neither holds
  let heldByProgram = false
  let heldByClient = false
  const hold = () => (heldByProgram || heldByClient ? sock.pause() : sock.resume())
  const checkOut = (next = 0) => {
    if (!heldByClient && sock.writableLength + next > maxBuffered) {
      heldByClient = true
      hold()
      sock.once('drain', () => ((heldByClient = false), hold()))
    }
  }
  let buf: Buffer = Buffer.alloc(0)
  let parts: Buffer[] = []
  let partLen = 0
  let partOp = 0 // 0: no fragmented message open
  // a text message is decoded frame by frame, so bad UTF-8 closes the socket at the frame it is in (RFC 6455 8.1)
  const textDecoder = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true })
  let text = ''
  let open = true
  // how it ended, for onclose: the client's close frame, the code we sent, or 1006 (the connection just went away)
  let endCode = 1006
  let endReason = ''
  // after our close frame the client has 2 s to finish the handshake; one that never reads (a slow consumer) is cut off
  const linger = () => setTimeout(() => sock.destroy(), 2000).unref?.()
  const ws: TinSocket = {
    send: (data) => void (open && sock.write(typeof data === 'string' ? frame(1, Buffer.from(data)) : frame(2, Buffer.from(data instanceof Uint8Array ? data : new Uint8Array(data))))),
    close: (code = 1000, reason = '') => {
      if (!open) return
      open = false
      endCode = code
      endReason = Buffer.from(reason).subarray(0, 123).toString()
      const b = Buffer.alloc(2)
      b.writeUInt16BE(code)
      sock.end(frame(8, Buffer.concat([b, Buffer.from(reason).subarray(0, 123)])))
      linger()
    },
    buffered: () => sock.writableLength,
    pause: () => void ((heldByProgram = true), hold()),
    resume: () => void ((heldByProgram = false), hold()),
  }
  const fail = (code: number) => {
    if (!open) return
    open = false
    endCode = code
    const b = Buffer.alloc(2)
    b.writeUInt16BE(code)
    sock.end(frame(8, b))
    linger()
  }
  // idle: no frame from the client for idleMs → a ping; still nothing after another idleMs → close 1001
  let heard = Date.now()
  let pinged = false
  const idle = opts.idleMs
    ? setInterval(() => {
        if (!open) return
        // paused (the handler is behind): the client is not silent, we are not reading
        if (heldByProgram) return void (heard = Date.now())
        if (Date.now() - heard < opts.idleMs!) return
        if (!pinged) return void ((pinged = true), (heard = Date.now()), sock.write(frame(9, Buffer.alloc(0))))
        fail(1001)
      }, Math.max(250, Math.min(opts.idleMs, 5000)))
    : undefined
  idle?.unref?.()
  const gone = () => {
    if (idle) clearInterval(idle)
    if (open) open = false
    ws.onclose?.(endCode, endReason)
  }
  sock.on('close', gone)
  // the client half-closed (FIN) without a close frame: nothing more can arrive, so the connection is over (1006)
  sock.on('end', () => sock.destroy())
  sock.on('error', () => sock.destroy())
  sock.on('data', (chunk: Buffer) => {
    heard = Date.now()
    pinged = false
    buf = buf.length ? Buffer.concat([buf, chunk]) : chunk
    for (;;) {
      if (!open || buf.length < 2) return
      const fin = (buf[0] & 0x80) !== 0
      const op = buf[0] & 0x0f
      const masked = (buf[1] & 0x80) !== 0
      if (buf[0] & 0x70 || !masked || ![0, 1, 2, 8, 9, 10].includes(op)) return fail(1002)
      let n = buf[1] & 0x7f
      let at = 2
      if (n === 126) {
        if (buf.length < 4) return
        n = buf.readUInt16BE(2)
        at = 4
      } else if (n === 127) {
        if (buf.length < 10) return
        const big = buf.readBigUInt64BE(2)
        if (big >> 63n) return fail(1002)
        n = big > BigInt(Number.MAX_SAFE_INTEGER) ? Number.MAX_SAFE_INTEGER : Number(big)
        at = 10
      }
      const control = op >= 8
      if (control && (!fin || n > 125)) return fail(1002)
      if (!control && (op === 0) !== (partOp !== 0)) return fail(1002)
      if (!control && partLen + n > maxMessage) return fail(1009)
      if (buf.length < at + 4 + n) return
      const mask = buf.subarray(at, at + 4)
      const data = Buffer.from(buf.subarray(at + 4, at + 4 + n))
      for (let i = 0; i < n; i++) data[i] ^= mask[i & 3]
      buf = buf.subarray(at + 4 + n)
      if (op === 8) {
        // echo the code, then no more frames
        if (n === 1) return fail(1002)
        if (n >= 2 && !validClose(data.readUInt16BE(0))) return fail(1002)
        try {
          utf8.decode(data.subarray(2))
        } catch {
          return fail(1007)
        }
        open = false
        if (n >= 2) (endCode = data.readUInt16BE(0)), (endReason = data.subarray(2).toString())
        else endCode = 1005
        return void sock.end(frame(8, data.subarray(0, Math.min(n, 2))))
      }
      // a pong only within maxBuffered (RFC 6455 5.5.3 lets a server skip pings); past it, reading stops until drained
      if (op === 9) { if (open && sock.writableLength + data.length + 2 <= maxBuffered) sock.write(frame(10, data)); checkOut(127); continue }
      if (op === 10) continue
      if (op === 1 || op === 2) partOp = op
      partLen += n
      if (partOp === 1) {
        try {
          text += textDecoder.decode(data, { stream: !fin })
        } catch {
          return fail(1007)
        }
      } else parts.push(data)
      if (fin) {
        const kind = partOp
        const all = kind === 1 ? undefined : Buffer.concat(parts)
        const message = text
        parts = []
        partLen = 0
        partOp = 0
        text = ''
        if (kind === 1) ws.onmessage?.(message)
        else ws.onmessage?.(new Uint8Array(all!.buffer, all!.byteOffset, all!.length))
      }
    }
  })
  return ws
}
