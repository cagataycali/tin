// A stand-in for vLLM-Omni's OpenPI websocket (/v1/realtime/robot/openpi) for cosmos() tests: sends the DROID config
// on connect, then answers each msgpack observation with a [rows, 8] float32 chunk (OpenPI ndarray marker).
import { createServer } from 'node:http'
import { createHash } from 'node:crypto'
import { packMsg, unpackMsg, f32 } from '../../src/robot-cosmos.ts'

export async function startOpenPi(opts = {}) {
  const log = { obs: [], connects: 0 }
  const rows = opts.rows ?? 32
  const srv = createServer((_q, res) => { res.writeHead(404); res.end() })
  srv.on('upgrade', (req, sock) => {
    if (!req.url.startsWith('/v1/realtime/robot/openpi')) return sock.destroy()
    log.connects++
    const accept = createHash('sha1').update(req.headers['sec-websocket-key'] + '258EAFA5-E914-47DA-95CA-C5AB0DC85B11').digest('base64')
    sock.write(`HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Accept: ${accept}\r\n\r\n`)
    const send = (op, data) => {
      const n = data.length
      const head = n < 126 ? Buffer.from([0x80 | op, n]) : n < 65536 ? Buffer.from([0x80 | op, 126, n >> 8, n & 255]) : (() => { const b = Buffer.alloc(10); b[0] = 0x80 | op; b[1] = 127; b.writeBigUInt64BE(BigInt(n), 2); return b })()
      sock.write(Buffer.concat([head, data]))
    }
    send(2, Buffer.from(packMsg({ image_resolution: opts.res ?? [54, 64], n_external_cameras: 2, needs_wrist_camera: true, needs_stereo_camera: false, needs_session_id: true, action_space: opts.space ?? 'joint_position' })))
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
        if (op !== 2) continue
        const obs = unpackMsg(new Uint8Array(p))
        log.obs.push(obs)
        if (opts.error) { send(2, Buffer.from(packMsg({ type: 'error', message: 'Internal inference error' }))); continue }
        const q = obs['observation/joint_position']
        // a ramp from the observed joints toward opts.target (rad), one row per 1/15 s
        const target = opts.target ?? [0.3, -0.2, 0.1, -1.8, 0.0, 1.6, 0.5]
        const out = []
        for (let i = 0; i < rows; i++) for (let k = 0; k < 8; k++) out.push(k < 7 ? q[k] + (target[k] - q[k]) * (i + 1) / rows : 0.5)
        send(2, Buffer.from(packMsg(f32(out, [rows, 8]))))
      }
    })
    sock.on('error', () => {})
  })
  await new Promise((r) => srv.listen(0, '127.0.0.1', r))
  return { url: `ws://127.0.0.1:${srv.address().port}`, log, close: () => new Promise((r) => { srv.closeAllConnections?.(); srv.close(r) }) }
}
