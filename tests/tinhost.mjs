// A JavaScript reference host for the Tin Host ABI v1 (`tinhost.*`, src/native/tinhost.h),
// so the parity suite can run a module linked with the `abi` shim (src/tinhost-shim.wasm) in plain
// `node --test`. Not shipped: native host.c and the wasip2 adapter are the real hosts.
//
// The module runs in a worker, because the ABI is synchronous (park is the one blocking call). The main
// thread does the network with fetch() and sends events on a MessagePort; the worker's park waits on an
// Atomics counter and drains the port with receiveMessageOnPort.
import { Worker, isMainThread, parentPort, workerData, receiveMessageOnPort, MessageChannel } from 'node:worker_threads'
import { fileURLToPath } from 'node:url'
import { nodeFs } from '../src/fs-node.ts'
import { createHash, createHmac, getHashes } from 'node:crypto'

const END = -1, IO = -2, DNS = -3, REFUSED = -5, DENIED = -7, INVALID = -8

/** Run a linked module: → { stdout, stderr, status }. */
export function runTinhost(wasm, { args = [], env = {}, stdin = '' } = {}) {
  return new Promise((resolve, reject) => {
    const signal = new Int32Array(new SharedArrayBuffer(4))
    const { port1, port2 } = new MessageChannel()
    const w = new Worker(fileURLToPath(import.meta.url), {
      workerData: { wasm, args, env, stdin, signal, port: port2 },
      transferList: [port2],
    })
    let stdout = '', stderr = ''
    const reqs = new Map() // h -> AbortController
    const send = (m) => { port1.postMessage(m); Atomics.add(signal, 0, 1); Atomics.notify(signal, 0) }
    w.on('message', async (m) => {
      if (m.op === 'out') (m.fd === 1 ? (stdout += m.text) : (stderr += m.text))
      else if (m.op === 'request') {
        const ac = new AbortController()
        reqs.set(m.h, ac)
        try {
          const headers = Object.fromEntries(m.headers.split('\n').filter(Boolean).map((l) => [l.slice(0, l.indexOf(':')), l.slice(l.indexOf(':') + 1).trim()]))
          const { fetchErrorText } = await import('../src/net-errors.ts').catch(() => ({ fetchErrorText: (_u, e) => String(e?.message ?? e) }))
          let res
          try {
            res = await fetch(m.url, { method: m.method, headers, body: m.body.length ? m.body : undefined, signal: ac.signal })
          } catch (e) {
            const code = e?.cause?.code === 'ECONNREFUSED' ? REFUSED : e?.cause?.code === 'ENOTFOUND' ? DNS : IO
            return send({ h: m.h, kind: 'error', code, text: fetchErrorText(m.url, e) })
          }
          const hs = [...res.headers].map(([k, v]) => `${k}: ${v}\n`).join('')
          send({ h: m.h, kind: 'head', status: res.status, headers: hs })
          const reader = res.body?.getReader()
          for (;;) {
            const r = reader ? await reader.read() : { done: true }
            if (r.done) break
            send({ h: m.h, kind: 'chunk', bytes: r.value })
          }
          send({ h: m.h, kind: 'end' })
        } catch (e) {
          send({ h: m.h, kind: 'error', code: IO, text: String(e?.message ?? e) })
        }
      } else if (m.op === 'close') reqs.get(m.h)?.abort(), reqs.delete(m.h)
    })
    w.on('error', reject)
    w.on('exit', (status) => resolve({ stdout, stderr, status }))
  })
}

if (!isMainThread) {
  const { wasm, args, env, stdin, signal, port } = workerData
  const enc = new TextEncoder(), dec = new TextDecoder()
  let mem
  const u8 = () => new Uint8Array(mem.buffer)
  const str = (p, n) => dec.decode(u8().subarray(p, p + n))
  let result = new Uint8Array(0)
  const setResult = (b) => { result = typeof b === 'string' ? enc.encode(b) : b }
  let stdinBytes = enc.encode(stdin)
  const t0 = process.hrtime.bigint()
  let next = 2
  const conns = new Map() // h -> { status, headers, chunks: Uint8Array[], ended, error }
  const drain = () => {
    for (let m; (m = receiveMessageOnPort(port)); ) {
      const c = conns.get(m.message.h)
      if (!c) continue
      const e = m.message
      if (e.kind === 'head') (c.status = e.status), (c.headers = e.headers)
      else if (e.kind === 'chunk') c.chunks.push(e.bytes)
      else if (e.kind === 'end') c.ended = true
      else if (e.kind === 'error') (c.error = e), (c.ended = true)
    }
  }
  const ready = (h) => {
    if (h === 1) return true
    const c = conns.get(h)
    return !c || c.status || c.error || c.chunks.length || c.ended
  }
  const exit = (code) => process.exit(code)
  const tinhost = {
    abi_version: () => 1,
    fd_write: (fd, p, n) => (parentPort.postMessage({ op: 'out', fd, text: str(p, n) }), n),
    stdin_read: (p, cap) => {
      if (!stdinBytes.length) return END
      const n = Math.min(cap, stdinBytes.length)
      u8().set(stdinBytes.subarray(0, n), p)
      stdinBytes = stdinBytes.subarray(n)
      return n
    },
    args: () => (setResult(args.join('\0')), result.length),
    env: (p, n) => { const v = env[str(p, n)]; return v === undefined ? -1 : (setResult(v), result.length) },
    exit,
    clock_mono_ns: () => process.hrtime.bigint() - t0,
    clock_wall_ms: () => Date.now(),
    random_fill: (p, n) => (crypto.getRandomValues(u8().subarray(p, p + n)), 0),
    // ABI v1 additive (HASH): a digest as src/native/digest.c th_digest writes it (kinds TH_SHA1 ...), by node:crypto
    digest: (kind, k, kn, d, dn, out) => {
      const alg = ['', 'sha1', 'sha256', 'sha512', 'sha256', 'sha512', 'keccak-256'][kind]
      if (!alg || !getHashes().includes(alg)) return 0
      const data = u8().subarray(d, d + dn)
      u8().set((kind === 4 || kind === 5 ? createHmac(alg, u8().subarray(k, k + kn)) : createHash(alg)).update(data).digest(), out)
      return 1
    },
    // base64 / hex: none (the prelude does it all; src/native/tinhost.c does a leading part with SIMD)
    bytes_encode: () => 0,
    bytes_decode: () => 0,
    result_read: (dst) => { const n = result.length; u8().set(result, dst); result = new Uint8Array(0); return n },
    result_len: () => result.length,
    // ABI v1 additive (TIN-ON-TIN): run a program, as src/fs-node.ts exec and src/native/tinhost.c th_proc_run
    proc_run: (c, cn, a, an, inherit) => {
      try {
        const joined = str(a, an)
        const r = nodeFs.exec(str(c, cn), joined.length ? joined.slice(0, -1).split('\0') : [], !!inherit)
        const head = new TextEncoder().encode(`${r.status}\n${r.stdout.length}\n`)
        const out = new Uint8Array(head.length + r.stdout.length + r.stderr.length)
        out.set(head, 0); out.set(r.stdout, head.length); out.set(r.stderr, head.length + r.stdout.length)
        return setResult(out), result.length
      } catch (e) { return setResult(e.message), -2 }
    },
    proc_run2: (c, cn, a, an, o, on, i, inn, inherit) => {
      try {
        const joined = str(a, an)
        const parts = str(o, on).split('\0')
        const stdin = u8().slice(i, i + inn)
        const opts = { cwd: parts[0], timeoutMs: Number(parts[1]) || 0, clear: parts[2] === '1', stdin: stdin.length || !inherit ? stdin : undefined, env: parts.slice(3, -1).map((kv) => [kv.slice(0, kv.indexOf('=')), kv.slice(kv.indexOf('=') + 1)]) }
        const r = nodeFs.exec(str(c, cn), joined.length ? joined.slice(0, -1).split('\0') : [], !!inherit, opts)
        const head = new TextEncoder().encode(`${r.status}\n${r.stdout.length}\n`)
        const out = new Uint8Array(head.length + r.stdout.length + r.stderr.length)
        out.set(head, 0); out.set(r.stdout, head.length); out.set(r.stderr, head.length + r.stdout.length)
        return setResult(out), result.length
      } catch (e) { return setResult(e.message), -2 }
    },
    // ABI v1 additive: running programs need a non-blocking host (src/native/tinhost.c); this synchronous
    // reference only says so (tests/exec-opts.test.ts runs Command.start under tin run and natively)
    proc_spawn: () => (setResult('running programs is not available in tests/tinhost.mjs'), 0),
    proc_read: () => (setResult('no such program'), -2),
    proc_write: () => (setResult('no such program'), -2),
    proc_close: () => {},
    proc_kill: () => {},
    proc_wait: () => -1,
    // ABI v1 additive (TINC): files, with src/fs-host.ts's words
    fs_read: (p, n) => { try { return setResult(nodeFs.read(str(p, n))), result.length } catch (e) { return setResult(e.message), -2 } },
    fs_write: (p, n, d, dn) => { try { return nodeFs.write(str(p, n), u8().slice(d, d + dn)), setResult(''), 0 } catch (e) { return setResult(e.message), -2 } },
    fs_list: (p, n) => { try { return setResult(nodeFs.list(str(p, n)).join('\n')), result.length } catch (e) { return setResult(e.message), -2 } },
    fs_stat: (p, n) => nodeFs.stat(str(p, n)),
    fs_info: (p, n) => {
      try {
        const i = nodeFs.info(str(p, n))
        const b = new Uint8Array(18)
        const v = new DataView(b.buffer)
        b[0] = i.kind.charCodeAt(0)
        v.setBigUint64(1, BigInt(i.size), true)
        v.setBigUint64(9, BigInt(i.mtimeMs), true)
        b[17] = i.link ? 1 : 0
        return setResult(b), 18
      } catch (e) { return setResult(e.message), -2 }
    },
    // ABI v1 additive: a path made absolute with its links resolved (a grants check), as tinhost.c th_fs_real
    fs_real: (p, n) => { try { return setResult(nodeFs.real(str(p, n))), result.length } catch (e) { return setResult(''), -2 } },
    fs_change: (op, p, n, q, qn) => {
      try { return nodeFs.change(op, str(p, n), op === 3 ? str(q, qn) : u8().slice(q, q + qn)), setResult(''), 0 } catch (e) { return setResult(e.message), -2 }
    },
    stdin_is_tty: () => 0,
    stdin_discard: () => {},
    // ABI v1 additive: robot worlds; this runner has none (src/native/robot.c answers them natively)
    robot_open: () => (setResult('this runner has no robot worlds'), 0),
    // ABI v1 additive (MESH): this runner has no mesh (src/native/mesh.c answers it natively)
    mesh_start: () => 1,
    mesh_try: () => (setResult('-this runner has no mesh'), 1),
    mesh_sub: () => 0,
    mesh_events: () => 0,
    // ABI v1 additive (SQLITE): this runner has no SQLite (src/native/sqlite.c answers it natively)
    sqlite_open: () => (setResult('-this runner has no SQLite'), 0),
    sqlite_run: () => (setResult('-this runner has no SQLite'), 0),
    sqlite_close: () => {},
    robot_set: () => {}, robot_step: () => {}, robot_q: () => NaN, robot_qd: () => NaN, robot_time: () => NaN, robot_base: () => NaN, robot_close: () => {}, robot_cmd: () => setResult(''),
    http_request: (mp, ml, up, ul, hp, hl, bp, bl) => {
      const url = str(up, ul)
      let u
      try { u = new URL(url) } catch { return setResult(`invalid URL '${url}'`), INVALID }
      if (u.protocol !== 'http:' && u.protocol !== 'https:') return setResult(`unsupported URL scheme in '${url}' (only http and https)`), INVALID
      if (env.TINHOST_DENY_HTTP) return setResult('outgoing HTTP is not granted by this runner'), DENIED
      const h = next++
      conns.set(h, { status: 0, headers: '', chunks: [], ended: false, error: null })
      parentPort.postMessage({ op: 'request', h, method: str(mp, ml), url, headers: str(hp, hl), body: u8().slice(bp, bp + bl) })
      return h
    },
    http_head: (h) => {
      drain()
      const c = conns.get(h)
      if (!c) return setResult('unknown handle'), INVALID
      if (c.status) return setResult(c.headers), c.status
      if (c.error) return setResult(c.error.text), c.error.code
      return 0
    },
    body_read: (h, p, cap) => {
      drain()
      const c = conns.get(h)
      if (!c) return setResult('unknown handle'), INVALID
      if (c.chunks.length) {
        const b = c.chunks[0]
        const n = Math.min(cap, b.length)
        u8().set(b.subarray(0, n), p)
        if (n === b.length) c.chunks.shift()
        else c.chunks[0] = b.subarray(n)
        return n
      }
      if (c.error) return setResult(c.error.text), c.error.code
      return c.ended ? END : 0
    },
    body_write: () => (setResult('no incoming requests in this host'), INVALID),
    // NET (src/native/tcp.c, hub.c): not in this reference host — sockets and the ws hub answer 'not here'
    ...Object.fromEntries(['tcp_connect', 'tcp_listen', 'udp_bind'].map((n) => [n, () => (setResult('sockets are not in this host'), -1)])),
    tcp_try: () => -1, tcp_write: () => -1, tcp_port: () => 0, tcp_remote: () => setResult(''), tcp_error: () => setResult('sockets are not in this host'), tcp_data: () => setResult(''), tcp_want: () => {}, tcp_timeout: () => {}, tcp_close: () => {},
    wsc_open: () => (setResult('sockets are not in this host'), -1), wsc_send: () => -1, wsc_data: () => setResult(''), wsc_error: () => setResult('sockets are not in this host'), wsc_close: () => {},
    udp_port: () => 0, udp_send: () => -1, udp_data: () => setResult(''), udp_from: () => setResult(''), udp_from_port: () => 0, udp_error: () => setResult('sockets are not in this host'), udp_timeout: () => {}, udp_close: () => {},
    dns_resolve: () => setResult('-DNS is not in this host'),
    hub_accept: () => 0, hub_route: () => -1, hub_head: () => setResult('{}'), hub_next: () => 0, hub_data: () => setResult(''), hub_code: () => 1006, hub_reason: () => setResult(''), hub_send: () => -1, hub_close: () => {}, hub_sub: () => 0, hub_pub: () => 0, hub_buffered: () => 0, hub_done: () => {}, hub_wait: () => 0, hub_handoff: () => -1, hub_panic: () => {}, hub_room: () => 0,
    close: (h) => { if (conns.delete(h)) parentPort.postMessage({ op: 'close', h }); return 0 },
    park: (hp, n, deadline) => {
      const hs = [...new Int32Array(mem.buffer, hp, n)]
      for (;;) {
        drain()
        const i = hs.findIndex(ready)
        if (i >= 0) return i
        const now = process.hrtime.bigint() - t0
        if (deadline >= 0n && now >= deadline) return -1
        const seen = Atomics.load(signal, 0)
        drain()
        if (hs.some(ready)) continue
        Atomics.wait(signal, 0, seen, deadline >= 0n ? Number(deadline - now) / 1e6 : undefined)
      }
    },
    serve_head: () => INVALID,
    resp_start: () => INVALID,
  }
  const { instance } = await WebAssembly.instantiate(wasm, { tinhost })
  mem = instance.exports.memory
  instance.exports._start()
  exit(0)
}
