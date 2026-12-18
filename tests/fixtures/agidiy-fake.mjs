// A stand-in for api.agi.diy in tests: the REST lease (POST/GET/DELETE /v1/sessions, GET …/wire, GET /v1/models) and
// the agi-wire/1 WebSocket (hello, then `u32 LE header length · JSON header (space-padded to ×4) · blobs` frames), per
// agi.diy's docs/DOCS.md, sdk/js/src/index.ts and runtime/gateway/server.py. No dependencies: the WebSocket server
// side is ~40 lines of RFC 6455 (unfragmented frames, which is all a client sends here).
//
// Chunks come from `tape` (the `chunk` records of a tape a live run wrote with TIN_AGIDIY_TAPE, replayed in order) or,
// without one, are synthetic: one smooth ramp from the first observed state toward `target` (the model's units) — labelled so.
import { createServer } from 'node:http'
import { createHash } from 'node:crypto'

export const KEY = 'agi_sk_test_FAKE0000000000000000000000'

export async function startFake(opts = {}) {
  const horizon = opts.horizon ?? 32, fps = opts.fps ?? 15
  const chunks = (opts.tape ?? []).filter((r) => r.k === 'chunk')
  const log = { leases: [], obs: [], ended: [], tokens: 0, wires: 0 }
  let nextChunk = 0, sent = 0, start
  const sessions = new Map()
  const json = (res, status, body) => { res.writeHead(status, { 'content-type': 'application/json' }); res.end(JSON.stringify(body)) }
  const srv = createServer((req, res) => {
    const u = new URL(req.url, 'http://x')
    if (u.pathname === '/v1/models') return json(res, 200, { models: [{ id: 'agi-wfm/so101-ttt', units: 'so101-normalized-v1', action_horizon: horizon, fps, cameras: ['front', 'wrist'] }] })
    if (req.headers.authorization !== `Bearer ${KEY}`) return json(res, 401, { error: 'unauthorized', message: 'The API key is missing or invalid.' })
    let body = ''
    req.on('data', (c) => (body += c))
    req.on('end', () => {
      const m = /^\/v1\/sessions(?:\/([^/]+))?(\/wire)?$/.exec(u.pathname)
      if (!m) return json(res, 404, { error: 'not_found', message: 'Not found.' })
      if (req.method === 'POST' && !m[1]) {
        const b = JSON.parse(body || '{}')
        if (opts.refuse) return json(res, opts.refuse.status, opts.refuse.body)
        const id = `ses_fake${sessions.size + 1}`
        const lease = { id, model: b.model, state: 'leased', units: opts.units ?? 'so101-normalized-v1', execution: opts.execution ?? 'sequential', action_horizon: horizon, fps, ttl_s: b.ttl_s, record: b.record, tokens_used: 0 }
        sessions.set(id, lease)
        log.leases.push({ ...b })
        return json(res, 201, lease)
      }
      const s = sessions.get(decodeURIComponent(m[1] ?? ''))
      if (!s) return json(res, 404, { error: 'not_found', message: 'No such session.' })
      if (m[2] && req.method === 'GET') return json(res, 200, { url: `ws://127.0.0.1:${srv.address().port}/wire/${s.id}?sig=fake`, session: s.id, protocol: 'agi-wire/1', encoding: 'jpeg' })
      if (req.method === 'DELETE') { s.state = 'ended'; log.ended.push(s.id); return json(res, 200, s) }
      return json(res, 200, s)
    })
  })
  srv.on('upgrade', (req, sock) => {
    const id = /^\/wire\/([^?]+)/.exec(req.url)?.[1]
    if (!id || !sessions.has(id)) return sock.destroy()
    log.wires++
    const accept = createHash('sha1').update(req.headers['sec-websocket-key'] + '258EAFA5-E914-47DA-95CA-C5AB0DC85B11').digest('base64')
    sock.write(`HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Accept: ${accept}\r\n\r\n`)
    const send = (op, data) => {
      const n = data.length
      const head = n < 126 ? Buffer.from([0x80 | op, n]) : n < 65536 ? Buffer.from([0x80 | op, 126, n >> 8, n & 255]) : (() => { const b = Buffer.alloc(10); b[0] = 0x80 | op; b[1] = 127; b.writeBigUInt64BE(BigInt(n), 2); return b })()
      sock.write(Buffer.concat([head, data]))
    }
    const frame = (header, blob) => {
      let hb = Buffer.from(JSON.stringify(header))
      if (hb.length % 4) hb = Buffer.concat([hb, Buffer.alloc(4 - (hb.length % 4), 32)])
      const len = Buffer.alloc(4)
      len.writeUInt32LE(hb.length)
      return Buffer.concat([len, hb, blob])
    }
    send(1, Buffer.from(JSON.stringify({ type: 'hello', session: id, model: sessions.get(id).model, semantics: 'so101-normalized-v1', action_horizon: horizon, action_dim: 6, fps, cameras: ['front', 'wrist'], state_dim: 6, action_names: ['shoulder_pan', 'shoulder_lift', 'elbow_flex', 'wrist_flex', 'wrist_roll', 'gripper'], encoding: 'jpeg', connect_ms: 1 })))
    let buf = Buffer.alloc(0)
    sock.on('data', (d) => {
      buf = Buffer.concat([buf, d])
      while (buf.length >= 2) {
        const op = buf[0] & 15, masked = buf[1] & 128
        let n = buf[1] & 127, off = 2
        if (n === 126) { if (buf.length < 4) return; n = buf.readUInt16BE(2); off = 4 } else if (n === 127) { if (buf.length < 10) return; n = Number(buf.readBigUInt64BE(2)); off = 10 }
        const mask = masked ? buf.subarray(off, off + 4) : null
        if (masked) off += 4
        if (buf.length < off + n) return
        const p = Buffer.from(buf.subarray(off, off + n))
        buf = buf.subarray(off + n)
        if (mask) for (let i = 0; i < p.length; i++) p[i] ^= mask[i & 3]
        if (op === 8) { send(8, Buffer.alloc(0)); sock.end(); return }
        if (op === 1) continue // {"type":"bye"}
        if (op !== 2) continue
        const hlen = p.readUInt32LE(0)
        const h = JSON.parse(p.subarray(4, 4 + hlen).toString())
        const images = h.images.map((im, i) => ({ ...im, start: 4 + hlen + h.images.slice(0, i).reduce((a, x) => a + x.bytes, 0) }))
        log.obs.push({ ...h, imageBytes: images.map((im) => p.subarray(im.start, im.start + im.bytes)) })
        if (opts.wireError) { send(1, Buffer.from(JSON.stringify({ type: 'error', code: opts.wireError, message: 'refused by the fake' }))); continue }
        let rows
        if (chunks.length) rows = chunks[nextChunk++ % chunks.length].rows
        else {
          // one smooth trajectory from the first observed state to `target` over `ramp` rows, indexed by the run's row
          // number: aligned chunks start at the observation's cursor, sequential ones after every row sent so far
          const target = opts.target ?? [10, -20, 30, 10, 0, 40], ramp = opts.ramp ?? 48
          start ??= h.state
          const g0 = sessions.get(id).execution === 'sequential' ? sent : h.cursor ?? 0
          rows = Array.from({ length: horizon }, (_, i) => start.map((x, k) => x + (target[k] - x) * Math.min(1, (g0 + i + 1) / ramp)))
        }
        sent += rows.length
        const f = new Float32Array(rows.flat())
        log.tokens += rows.length
        sessions.get(id).tokens_used += rows.length
        send(2, frame({ type: 'chunk', request_id: h.request_id, n: rows.length, dims: 6, dtype: 'float32', tokens: rows.length, cursor: h.cursor ?? 0, gateway_ms: 1 }, Buffer.from(f.buffer)))
      }
    })
    sock.on('error', () => {})
  })
  await new Promise((r) => srv.listen(0, '127.0.0.1', r))
  return { url: `http://127.0.0.1:${srv.address().port}`, log, close: () => new Promise((r) => { srv.closeAllConnections?.(); srv.close(r) }) }
}
