// The mesh over Zenoh, speaking tiny-tech's and devduck's wire (docs/design/mesh.md §6):
//
//   tiny/presence/{id}  devduck/presence/{id}        heartbeat every 5 s, JSON {instance_id, hostname, model, …}
//   tiny/cmd/{id}       devduck/cmd/{id}             {sender_id, turn_id, command, hop, timestamp}
//   tiny/response/{sender}/{turn_id}                 {type: ack | stream | turn_end | error, responder_id, …}
//   strands/{tenant}/@estop                          the strands-robots tenant-wide e-stop (its own session, 7447)
//
// A native executable speaks the same wire through zenoh-c (src/native/mesh.c); change both.
//
// The Zenoh binding is @diskette/dialtone (napi; no licence field, one maintainer, no linux-arm64:
// docs/design/mesh.md §7), so it is NOT a dependency of Tin. It is native code that runs outside every Tin capability,
// so it is loaded only from where the user put it: TIN_MESH_DIALTONE or ~/.tin/mesh, never the current directory (a
// cloned repo's node_modules must not run because its program uses the mesh), and only version 0.9.0. A host without
// it answers every mesh call with how to get it. Nothing opens a session until the program first uses it.

import { existsSync, readFileSync } from 'node:fs'
import { pathToFileURL } from 'node:url'
import { hostname, homedir } from 'node:os'
import { join } from 'node:path'
import { randomBytes } from 'node:crypto'
import { DEVICE_RPCS, DeviceError, MountedDevice, selects } from './mesh-device.ts'
import { Freshness, Unverified, identityDir, loadIdentity, type Identity } from './mesh-identity.ts'
import { MESH_ID, ServeGate, meshAnswerMs, keyMatches, type MeshAsk, type MeshHost, type MeshPeer } from './mesh-host.ts'

const HEARTBEAT_MS = 5_000
const PEER_STALE_MS = 30_000
const TOOLS_MAX = 50
/** How long the first peers() waits for heartbeats (tiny beats every 5 s; measured first sample ≈ 1.3–7.7 s). */
const DISCOVER_MS = 6_000
const NAMESPACES = ['tiny', 'devduck'] as const
/** fnmatch: * and ? (strands' serves patterns) */
const globMatch = (p: string, s: string) => new RegExp('^' + p.replace(/[.+^${}()|[\]\\]/g, '\\$&').replace(/\*/g, '.*').replace(/\?/g, '.') + '$').test(s)
type Ns = (typeof NAMESPACES)[number]

export const DIALTONE_VERSION = '0.9.0'
export const NO_DIALTONE =
  'mesh: the Zenoh binding is not installed; run `npm i --prefix ~/.tin/mesh @diskette/dialtone@0.9.0` (or set TIN_MESH_DIALTONE to its directory); it is native code that runs outside Tin\'s capabilities'

/** Find and load @diskette/dialtone, or undefined. */
export async function loadDialtone(): Promise<any | undefined> {
  const tries = [process.env.TIN_MESH_DIALTONE, join(homedir(), '.tin/mesh')].filter(Boolean) as string[]
  for (const dir of tries) {
    // the package is ESM-only ("exports" with an import condition), so resolve its entry by hand
    const pkg = dir.endsWith('dialtone') ? dir : join(dir, 'node_modules/@diskette/dialtone')
    const meta = join(pkg, 'package.json')
    if (!existsSync(meta)) continue
    try {
      const j = JSON.parse(readFileSync(meta, 'utf8'))
      if (j.name !== '@diskette/dialtone' || j.version !== DIALTONE_VERSION) continue
      const e = j.exports?.['.'] ?? j.exports
      const entry = (typeof e === 'string' ? e : e?.import?.default ?? e?.import ?? e?.default) ?? j.main ?? 'index.js'
      return await import(pathToFileURL(join(pkg, typeof entry === 'string' ? entry : 'index.js')).href)
    } catch {}
  }
  return undefined
}

/**
 * strands' arrays on the wire, {"__nd__": [dtype, shape, base64]} (strands_robots/mesh/wire.py), as nested JSON
 * arrays of numbers, so a Tin program reads joints as numbers. An unknown dtype or a size that does not match its
 * shape is an error, never a guessed value.
 */
export function decodeNd(v: unknown): unknown {
  if (Array.isArray(v)) return v.map(decodeNd)
  if (!v || typeof v !== 'object') return v
  const o = v as Record<string, unknown>
  const nd = o.__nd__
  if (Array.isArray(nd) && Object.keys(o).length === 1) {
    const [dtype, shape, data] = nd as [string, number[], string]
    const kinds: Record<string, [number, (dv: DataView, at: number) => number | boolean]> = {
      '<f8': [8, (d, a) => d.getFloat64(a, true)], '<f4': [4, (d, a) => d.getFloat32(a, true)],
      '<i8': [8, (d, a) => Number(d.getBigInt64(a, true))], '<i4': [4, (d, a) => d.getInt32(a, true)], '<i2': [2, (d, a) => d.getInt16(a, true)], '|i1': [1, (d, a) => d.getInt8(a)],
      '<u8': [8, (d, a) => Number(d.getBigUint64(a, true))], '<u4': [4, (d, a) => d.getUint32(a, true)], '<u2': [2, (d, a) => d.getUint16(a, true)], '|u1': [1, (d, a) => d.getUint8(a)],
      '|b1': [1, (d, a) => d.getUint8(a) !== 0],
    }
    const k = kinds[dtype]
    if (!k || !Array.isArray(shape) || typeof data !== 'string') throw new Error(`mesh: an array of dtype ${JSON.stringify(dtype)} that Tin does not read`)
    const bytes = Buffer.from(data, 'base64')
    const n = shape.reduce((a, b) => a * b, 1)
    if (bytes.length !== n * k[0]) throw new Error(`mesh: an array of shape [${shape}] with ${bytes.length} bytes, not ${n * k[0]}`)
    const dv = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength)
    const flat = Array.from({ length: n }, (_, i) => k[1](dv, i * k[0]))
    const nest = (at: number, dims: number[]): unknown => (dims.length === 0 ? flat[at] : Array.from({ length: dims[0] }, (_, i) => nest(at * dims[0] + i, dims.slice(1))))
    return shape.length === 0 ? flat[0] : nest(0, shape)
  }
  return Object.fromEntries(Object.entries(o).map(([key, x]) => [key, decodeNd(x)]))
}

export interface ZenohMeshOptions {
  /** {host}-{6 hex} by default, prefixed tin- so it can't collide with a tiny id. */
  instanceId?: string
  /** Shown as presence `model`. */
  model?: string
  /** Advertised tool names (≤50). */
  tools?: string[]
  /** Explicit endpoints (TIN_MESH_CONNECT / ZENOH_CONNECT), tried besides scouting. */
  connect?: string[]
  /** Endpoints to listen on (TIN_MESH_LISTEN) in place of zenoh's default. */
  listen?: string[]
  /** false (TIN_MESH_SCOUTING=off): no multicast and no gossip; only the named endpoints are used. */
  scouting?: boolean
  /** strands tenant for estop (TIN_MESH_TENANT, STRANDS_TENANT, else the login name). */
  tenant?: string
  /** This machine's mesh identity (design §4); default: the one in identityDir(), if any. null = none. */
  identity?: Identity | null
  /** E-stop QoS (design §6): real_time, express, block. false = the session default (bench/mesh/estop.mjs's A/B arm). */
  estopQos?: boolean
  /** How long the first peers() waits for heartbeats (default TIN_MESH_DISCOVER_MS, else 6 s). */
  discoverMs?: number
  /** Loads the binding (tests pass a fake). */
  load?: () => Promise<any | undefined>
}

interface Pending { peer: string; signed: boolean; chunks: string; resolve: (s: string) => void; reject: (e: Error) => void }

const defaultIdentity = (): Identity | null => {
  const dir = identityDir()
  return dir ? loadIdentity(dir) : null
}

export function zenohMesh(o: ZenohMeshOptions = {}): MeshHost & { rpcRaw(t: string, device: string, name: string, args: unknown, timeoutMs: number): Promise<string>; close(): void; readonly id: string; readonly stats: { beatFailures: number; replyFailures: number; expired: number; foreign: number; unsigned: number; peers: number } } {
  // with an identity, the id says whose it is: tin-<cert name>.<suffix>. A cert name has no dots (strands pki), so the
  // first dot ends it and cert `lab` cannot claim tin-lab-arm.…; without one: tin-<host>-<6 hex>, no dot
  // (so it is no signer's)
  let ident: Identity | null | undefined = o.identity
  const identity = () => (ident === undefined ? (ident = defaultIdentity()) : ident)
  const owns = (signer: string, peerId: string) => peerId.startsWith(`tin-${signer}.`) && !/[^A-Za-z0-9_-]/.test(signer)
  const hostPart = () => hostname().split('.')[0].replace(/[^A-Za-z0-9_-]/g, '-')
  let id = o.instanceId ?? (identity() ? `tin-${identity()!.name}.${randomBytes(3).toString('hex')}` : `tin-${hostPart()}-${randomBytes(3).toString('hex')}`)
  const started = new Date().toISOString()
  const tenant = o.tenant ?? process.env.TIN_MESH_TENANT ?? process.env.STRANDS_TENANT ?? (process.env.USER || 'tin').replace(/[^A-Za-z0-9_.:-]/g, '-')
  // A test run (node --test sets NODE_TEST_CONTEXT, and what a test starts inherits it) never reaches the real network:
  // unless the test says how with TIN_MESH_SCOUTING, no scouting and none of the shell's endpoints. A fake binding is free.
  const guarded = !o.load && !!process.env.NODE_TEST_CONTEXT && !process.env.TIN_MESH_SCOUTING
  const endpoints = (n: string | undefined) => (guarded ? [] : (n ?? '').split(',').filter(Boolean))
  const connect = o.connect ?? endpoints(process.env.TIN_MESH_CONNECT ?? process.env.ZENOH_CONNECT)
  const listenOn = o.listen ?? endpoints(process.env.TIN_MESH_LISTEN)
  const scouting = o.scouting ?? (!guarded && process.env.TIN_MESH_SCOUTING !== 'off')
  const peers = new Map<string, MeshPeer & { seen: number }>()
  const pending = new Map<string, Pending>()
  const subs = new Map<number, { queue: string[]; wake: (() => void) | null }>()
  let nextHandle = 1
  let foreign = 0
  let unsigned = 0
  let replyFailures = 0
  let collided = false
  let expired = 0
  /** At most this many peers are remembered (a LAN host can mint presence ids for free). */
  const PEERS_MAX = 1024
  let z: any
  let tiny: Promise<any> | undefined
  let strands: Promise<any> | undefined
  let openedAt = 0
  let timer: ReturnType<typeof setInterval> | undefined

  // the strands fabric's own endpoints (TIN_MESH_STRANDS_CONNECT / _LISTEN)
  const strandsEnds = (n: string) => endpoints(process.env[n])
  const open = async (group: string) => {
    z ??= await (o.load ?? loadDialtone)()
    if (!z) throw new Error(NO_DIALTONE)
    const conf: any = { mode: 'peer', scouting: { multicast: { enabled: scouting, address: group }, ...(scouting ? {} : { gossip: { enabled: false } }) } }
    // each fabric has its named endpoints; without scouting a session listens on nothing else
    const tinyGroup = group.endsWith(':7446')
    const to = tinyGroup ? connect : strandsEnds('TIN_MESH_STRANDS_CONNECT')
    if (to.length) conf.connect = { endpoints: to }
    const heard = tinyGroup ? listenOn : strandsEnds('TIN_MESH_STRANDS_LISTEN')
    if (heard.length || !scouting) conf.listen = { endpoints: heard }
    return z.Session.open(z.Config.fromJson5(JSON.stringify(conf)))
  }
  const listen = async (s: any, key: string, on: (key: string, text: string) => void) => {
    const sub = await s.declareSubscriber(key)
    ;(async () => {
      try {
        for await (const x of sub.receive()) {
          try { on(String(x.keyExpr), Buffer.from(x.payload.toBytes()).toString('utf8')) } catch {}
        }
      } catch {}
    })()
  }
  // Session.put returns a Promise: every put is awaited, so a failure is the caller's Err and never an unhandled
  // rejection. Heartbeats count their failures instead of failing anything.
  let beatFailures = 0
  const put = async (s: any, key: string, v: unknown, opts?: any): Promise<void> => { await s.put(key, typeof v === 'string' ? v : JSON.stringify(v), opts) }

  const onPresence = (ns: Ns, text: string) => {
    const d = JSON.parse(text)
    const pid = d?.instance_id
    // a peer's id becomes a key segment (tiny/cmd/{id}): only ids that are one segment
    if (typeof pid !== 'string' || !MESH_ID.test(pid) || pid.startsWith('btm:')) return
    // our own id from another program (not our own heartbeat: a different start time) is a collision
    if (pid === id) { if (d.started !== started) collided = true; return }
    const prev = peers.get(pid)
    const now = Date.now()
    if (!prev) {
      for (const [k, p] of peers) if (now - p.seen > PEER_STALE_MS) peers.delete(k)
      if (peers.size >= PEERS_MAX) {
        let oldest: string | undefined, at = Infinity
        for (const [k, p] of peers) if (p.seen < at) { at = p.seen; oldest = k }
        if (oldest) peers.delete(oldest)
      }
    }
    peers.set(pid, {
      id: pid,
      host: typeof d.hostname === 'string' ? d.hostname.slice(0, 256) : prev?.host ?? '',
      model: typeof d.model === 'string' ? d.model.slice(0, 256) : prev?.model ?? '',
      // Tool names are one key segment, like ids (a peer's claim, shown to programs and models)
      tools: Array.isArray(d.tools) ? d.tools.filter((t: unknown) => typeof t === 'string' && MESH_ID.test(t)).slice(0, TOOLS_MAX) : prev?.tools ?? [],
      fabric: prev && prev.fabric !== ns ? 'tiny' : ns,
      seen: now,
    })
  }
  const onResponse = (text: string) => {
    const d = JSON.parse(text)
    const p = typeof d?.turn_id === 'string' ? pending.get(d.turn_id) : undefined
    if (!p) return
    // Only the peer that was asked answers its turn; anyone else on the turn is dropped and counted
    if (d.responder_id !== p.peer) { foreign++; return }
    // D1: a Tin peer asked with a signature answers with one, by the certificate that owns its id; anything else on
    // the turn is someone else's (tiny/devduck cannot sign, so their answers stay unsigned and mesh-tainted)
    if (p.signed) {
      try { if (!owns(identity()!.verify(d, text).name, p.peer)) { foreign++; return } } catch { foreign++; return }
    }
    if (d.type === 'stream' && typeof d.data === 'string' && (d.chunk_type ?? 'text') === 'text') p.chunks += d.data
    else if (d.type === 'turn_end') p.resolve(typeof d.result === 'string' && d.result ? d.result : p.chunks)
    else if (d.type === 'error') p.reject(new Error(`mesh: ${d.responder_id ?? 'the peer'}: ${String(d.error ?? 'error')}`))
  }
  const beat = (s: any) => {
    const presence = {
      instance_id: id, hostname: hostname(), model: serving ? `tin (${serving})` : o.model ?? 'tin', timestamp: Date.now() / 1000,
      platform: `${process.platform}-${process.arch}`,
      // R5: no working directory, no system prompt in presence
      cwd: '', started, tools: (serving ? [serving] : o.tools ?? []).slice(0, TOOLS_MAX), tool_count: (serving ? [serving] : o.tools ?? []).length,
      system_prompt: '', python_version: '', node_version: process.version,
    }
    for (const ns of NAMESPACES) put(s, `${ns}/presence/${id}`, presence).catch(() => { beatFailures++ })
  }
  const tinySession = () =>
    (tiny ??= (async () => {
      const s = await open('224.0.0.224:7446')
      for (const ns of NAMESPACES) {
        await listen(s, `${ns}/presence/*`, (_k, t) => onPresence(ns, t))
        await listen(s, `${ns}/response/${id}/*`, (_k, t) => onResponse(t))
      }
      for (const [h, sub] of generic) await sub(s, h)
      openedAt = Date.now()
      beat(s)
      timer = setInterval(() => beat(s), HEARTBEAT_MS)
      ;(timer as any).unref?.()
      return s
    })())
  // strands-robots' liveliness for this peer (its @peer token, per tenant it talks to): a device's watchdog sees this program
  // leave, as it sees a strands Mesh close
  const peerTokens = new Set<string>()
  const strandsSession = () => (strands ??= open('224.0.0.224:7447'))
  const asPeer = async (s: any, t: string) => {
    if (peerTokens.has(t) || !MESH_ID.test(t)) return
    peerTokens.add(t)
    try { await s.liveliness().declareToken(`strands/${t}/@peer/${strandsPeer()}`) } catch { peerTokens.delete(t) }
  }
  let seq = 0
  // strands' peer id: <cert name>.<16 hex> with an identity (the signer owns it), else 32 hex
  let sPeer: string | undefined
  // one peer on both fabrics: without an identity a program's strands peer id is its id on the agents' fabric (as it is
  // when used: serve() may name it); with one, <cert>.<16 hex>, which strands requires its signer to own
  const strandsPeer = () => (identity() ? (sPeer ??= `${identity()!.name}.${randomBytes(8).toString('hex')}`) : id)
  // subscriptions made before the session opened are declared when it does
  const generic = new Map<number, (s: any, h: number) => Promise<void>>()
  // served agents: the asks admitted and waiting for the program, and where each one's answer goes
  const served = new Map<number, { gate: ServeGate; queue: MeshAsk[]; wake: (() => void) | null; turns: Map<string, { ns: Ns; from: string; chunk: number; late: ReturnType<typeof setTimeout> }> }>()
  let serving: string | undefined
  // serveOpen holds for the whole program: under tin serve that is every request of the server, not only the instance
  // that called it (the words of src/runtime.ts and src/native/mesh.c)
  let servingOpen = false
  const relayRefused = () => { if (servingOpen) throw new Error('mesh: this program answers unsigned asks (serveOpen), so it may not ask or publish on the mesh itself') }
  // robots this program serves as strands-robots devices (src/mesh-device.ts), by handle
  const mounted = new Map<number, { dev: MountedDevice; seq: number }>()
  // replies of a served agent with an identity are signed, so the asker can tell them from a forgery
  const sealed = (body: Record<string, unknown>) => identity()?.seal(body) ?? body
  const respond = (s: any, ns: Ns, from: string, turn: string, body: object) =>
    put(s, `${ns}/response/${from}/${turn}`, sealed({ responder_id: id, turn_id: turn, timestamp: Date.now() / 1000, ...body })).catch(() => { replyFailures++ })

  return {
    get id() { return id },
    get stats() { return { beatFailures, replyFailures, expired, foreign, unsigned, peers: peers.size } },
    async peers() {
      await tinySession()
      const wait = openedAt + (o.discoverMs ?? (Number(process.env.TIN_MESH_DISCOVER_MS) || DISCOVER_MS)) - Date.now()
      if (wait > 0) await new Promise((r) => setTimeout(r, wait))
      const now = Date.now()
      for (const [k, p] of peers) if (now - p.seen > PEER_STALE_MS) peers.delete(k)
      return [...peers.values()].map(({ seen, ...p }) => p).sort((a, b) => (a.id < b.id ? -1 : a.id > b.id ? 1 : 0))
    },
    async ask(peer, text, timeoutMs) {
      relayRefused()
      if (!MESH_ID.test(peer)) throw new Error(`mesh: peer id ${JSON.stringify(peer)} must be letters, digits or _ . : -`)
      const s = await tinySession()
      // a put made before Zenoh has a route to the peer goes nowhere (measured: a program's first ask after start
      // was lost on the LAN and timed out). Until the peer's heartbeat has been seen, wait for it, at most the
      // discovery window and never past this ask's own limit; a peer that never beats is still tried after that.
      const discover = o.discoverMs ?? (Number(process.env.TIN_MESH_DISCOVER_MS) || DISCOVER_MS)
      const until = Math.min(openedAt + discover, Date.now() + timeoutMs)
      // a served name: serve("helper") is heard as tin-<cert>.helper, so ask("helper") goes to that peer when exactly one
      // tin peer serves it (the docs' learn/36-mesh asker); an exact id always wins
      const served = () => [...peers.keys()].filter((k) => k.startsWith('tin-') && k.endsWith(`.${peer}`)).sort()
      while (!peers.has(peer) && served().length === 0 && Date.now() < until) await new Promise((r) => setTimeout(r, 25))
      if (!peers.has(peer)) {
        const hits = served()
        if (hits.length > 1) throw new Error(`mesh: ${hits.length} peers serve ${JSON.stringify(peer)} (${hits.join(', ')}): ask one by its id`)
        if (hits.length === 1) peer = hits[0]
      }
      const turn = randomBytes(4).toString('hex')
      let timer: ReturnType<typeof setTimeout> | undefined
      try {
        return await new Promise<string>((resolve, reject) => {
          const me = identity()
          pending.set(turn, { peer, signed: !!me && peer.startsWith('tin-'), chunks: '', resolve, reject })
          timer = setTimeout(() => reject(new Error(`mesh: ${peer} did not answer within ${timeoutMs} ms`)), timeoutMs)
          // the same turn on both namespaces: a peer that speaks both runs it once (tiny dedupes sender+turn)
          const plain = { sender_id: id, turn_id: turn, command: text, hop: 1, timestamp: Date.now() / 1000 }
          // signed when this machine has an identity: tiny/devduck ignore the extra `sig` field
          const cmd = identity()?.seal(plain) ?? plain
          Promise.all(NAMESPACES.map((ns) => put(s, `${ns}/cmd/${peer}`, cmd))).catch((e) => reject(new Error(`mesh: could not send to ${peer}: ${e?.message ?? e}`)))
        })
      } finally {
        clearTimeout(timer)
        pending.delete(turn)
      }
    },
    async put(key, json) {
      relayRefused()
      const s = await tinySession()
      await put(s, key, json)
    },
    async subscribe(key) {
      const h = nextHandle++
      subs.set(h, { queue: [], wake: null })
      const declare = (s: any, hh: number) => listen(s, key, (k, t) => {
        const q = subs.get(hh)
        if (!q || !keyMatches(key, k)) return
        q.queue.push(t)
        q.wake?.()
      })
      generic.set(h, declare)
      if (tiny) await declare(await tiny, h)
      else await tinySession()
      return h
    },
    async events(t, device) {
      for (const [what, v] of [['tenant', t], ['device', device]]) if (!MESH_ID.test(v)) throw new Error(`mesh: ${what} ${JSON.stringify(v)} must be letters, digits or _ . : -`)
      const s = await strandsSession()
      const h = nextHandle++
      subs.set(h, { queue: [], wake: null })
      const me = identity()
      // the device's own state and events (strands-robots mesh/stream.py); with an identity, only those signed by a
      // certificate that serves this device count (strands' signed.from_server)
      const on = (_k: string, raw: string) => {
        const q = subs.get(h)
        const d = JSON.parse(raw)
        if (!q || d?.v !== 1 || d.device_id !== device || d.tenant !== t || (d.kind !== 'state' && d.kind !== 'event') || typeof d.name !== 'string') return
        if (me) { try { const sg = me.verify(d, raw); if (!sg.serves.some((p) => globMatch(p, device))) return } catch { return } }
        q.queue.push(JSON.stringify({ name: d.kind === 'state' ? 'state' : d.name, payload: decodeNd(d.result ?? null) }))
        q.wake?.()
      }
      await listen(s, `strands/${t}/${device}/state`, on)
      await listen(s, `strands/${t}/${device}/event/*`, on)
      return h
    },
    async next(handle, timeoutMs) {
      const q = subs.get(handle)
      if (!q) throw new Error('mesh: not a subscription')
      if (!q.queue.length) {
        await new Promise<void>((done) => {
          const t = setTimeout(() => { q.wake = null; done() }, timeoutMs)
          q.wake = () => { clearTimeout(t); q.wake = null; done() }
        })
      }
      return q.queue.shift() ?? null
    },
    async devices(t, timeoutMs) {
      const s = await strandsSession()
      const out: { id: string; kind: string }[] = []
      // presence is a liveliness token per device; the manifest (a queryable) says what it is
      for await (const r of (await s.liveliness().get(`strands/${t}/@presence/*`, { timeout: timeoutMs })).receive()) {
        const k = r.result?.sample ? String(r.result.sample.keyExpr) : ''
        const did = k.split('/')[3]
        if (!did || !MESH_ID.test(did) || out.some((d) => d.id === did)) continue
        let kind = ''
        try { kind = String(JSON.parse(await this.rpcRaw(t, did, 'manifest', null, Math.min(timeoutMs, 1500)))?.result?.device_type ?? '') } catch {}
        out.push({ id: did, kind })
      }
      return JSON.stringify(out.sort((a, b) => (a.id < b.id ? -1 : 1)))
    },
    /** The raw reply of a manifest get or an rpc (strands v1 envelope), checked when this machine has an identity. */
    async rpcRaw(t: string, device: string, name: string, args: unknown, timeoutMs: number): Promise<string> {
      const s = await strandsSession()
      await asPeer(s, t)
      const me = identity()
      const key = name === 'manifest' ? `strands/${t}/${device}/manifest` : `strands/${t}/${device}/rpc/${name}`
      const env = { v: 1, tenant: t, device_id: device, seq: ++seq, t: Date.now() / 1000, kind: 'rpc', name, peer: strandsPeer(), args: args ?? {} }
      const payload = name === 'manifest' ? undefined : JSON.stringify(me ? me.seal(env) : env)
      const errs: string[] = []
      for await (const r of (await s.get(key, { ...(payload ? { payload } : {}), timeout: timeoutMs, consolidation: 'none' })).receive()) {
        if (r.result?.error) { errs.push(Buffer.from(r.result.error.payload.toBytes()).toString()); continue }
        const raw = Buffer.from(r.result.sample.payload.toBytes()).toString()
        const d = JSON.parse(raw)
        if (d?.v !== 1 || d.device_id !== device) continue
        if (name !== 'manifest' && d.seq !== env.seq) continue
        // with an identity, an answer counts only signed by a certificate that serves this device (strands' rule)
        if (me) { try { const sg = me.verify(d, raw); if (!sg.serves.some((p) => globMatch(p, device))) continue } catch { continue } }
        return raw
      }
      throw new Error(errs.find((e) => !/^Timeout/.test(e)) ?? `mesh: ${device}.${name}: no reply within ${timeoutMs} ms`)
    },
    async rpc(t, device, name, argsJson, timeoutMs) {
      const d = JSON.parse(await this.rpcRaw(t, device, name, JSON.parse(argsJson), timeoutMs))
      if (d.kind === 'error') throw new Error(`${d.error?.type ?? 'Error'}: ${d.error?.message ?? ''}`)
      return JSON.stringify(decodeNd(d.result ?? null))
    },
    async estop(t, selector) {
      // A tenant that is not one key segment would publish where no device listens, silently
      if (t && !MESH_ID.test(t)) throw new Error(`mesh: tenant ${JSON.stringify(t)} must be letters, digits or _ . : -`)
      const s = await strandsSession()
      const env = { v: 1, tenant: t || tenant, device_id: id.replace(/[^A-Za-z0-9_.:-]/g, '-'), seq: 0, t: Date.now() / 1000, kind: 'event', name: 'estop', args: { by: `${process.env.USER ?? 'tin'}@${hostname()}`, epoch: randomBytes(16).toString('hex'), selector } }
      // design §6: a stop goes out at the top priority, unbatched, and blocks rather than drops under congestion
      // (dialtone 0.9 PutOptions: priority 'real_time' | … , congestionControl 'drop' | 'block' | 'block_first')
      // a stop that might not have gone out is the one result never to report as Ok
      await put(s, `strands/${t || tenant}/@estop`, env, o.estopQos === false ? undefined : { priority: 'real_time', express: true, congestionControl: 'block' })
    },
    async mount(t, device, record, o) {
      for (const [what, v] of [['tenant', t], ['device', device]]) if (!MESH_ID.test(v)) throw new Error(`mesh: ${what} ${JSON.stringify(v)} must be letters, digits or _ . : -`)
      const me = identity()
      // a device with an identity answers signed; its certificate must name the device (strands' check_mount)
      if (me && !me.serves.some((p) => globMatch(p, device))) throw new Error(`mesh: identity ${me.name} may not answer for ${device}: issue it a certificate that serves it (tin mesh cert ${me.name} --serves ${device})`)
      const s = await strandsSession()
      // a device id names one robot per tenant: refuse one another peer already holds
      for await (const r of (await s.liveliness().get(`strands/${t}/@presence/${device}`, { timeout: 500 })).receive()) {
        if (r.result?.sample) throw new Error(`mesh: device ${device} is already on the mesh in tenant ${t}`)
      }
      await asPeer(s, t)
      const rec = JSON.parse(record)
      const h = nextHandle++
      const m = { dev: undefined as unknown as MountedDevice, seq: 0 }
      const envelope = (kind: string, name: string, body: Record<string, unknown>, seq = 0, peer?: unknown) =>
        ({ v: 1, tenant: t, device_id: device, seq, t: Date.now() / 1000, kind, name, ...(typeof peer === 'string' && MESH_ID.test(peer) ? { peer } : {}), ...body })
      const seal = (env: Record<string, unknown>) => JSON.stringify(me ? me.seal(env) : env)
      // a real body on a mesh that cannot prove who asks is served observe-only (strands-robots' rule)
      const observeOnly = o.real && !me && process.env.TIN_MESH_TRUSTED !== '1' ? 'a real robot on a mesh any peer may join: give this machine a mesh identity (tin mesh cert) or vouch for the network with TIN_MESH_TRUSTED=1' : null
      m.dev = new MountedDevice(t, device, rec, {
        observeOnly,
        onEstop: o.onEstop,
        publish: (name, payload) => {
          const state = name === 'state'
          put(s, state ? `strands/${t}/${device}/state` : `strands/${t}/${device}/event/${name}`, seal(envelope(state ? 'state' : 'event', name, { result: payload }, ++m.seq)), name === 'estop' ? { priority: 'real_time', express: true, congestionControl: 'block' } : undefined).catch(() => { beatFailures++ })
        },
      })
      mounted.set(h, m)
      const fresh = new Freshness()
      const answer = async (q: any, name: string) => {
        let env: any = {}
        let reply: Record<string, unknown>
        try {
          const raw = q.payload ? Buffer.from(q.payload.toBytes()).toString('utf8') : ''
          env = JSON.parse(raw || 'null')
          if (env?.v !== 1) throw new DeviceError('ValueError', `mesh envelope version ${env?.v} is not supported (this peer speaks version 1)`)
          // estop is exempt: a stop only halts, so it always lands
          if ((env.tenant !== t || env.device_id !== device || env.name !== name) && name !== 'estop') throw new DeviceError('RequestRefused', `a request naming ${env.tenant}/${env.device_id}.${env.name} arrived on ${t}/${device}.${name}: answered only on the key it names`)
          // with an identity, a request proves its peer: signed by a certificate that owns it, and fresh (strands' check_request)
          if (me && name !== 'estop') {
            try {
              const signer = me.verify(env, raw)
              const peer = String(env.peer ?? '')
              if (!(peer === signer.name || peer.startsWith(`${signer.name}.`) || peer.startsWith(`tin-${signer.name}.`))) throw new Unverified(`${signer.name} signed a request for peer ${peer}, which is not its own`)
              fresh.admit(`${peer}|${env.seq}`, env.t)
            } catch (e: any) {
              unsigned++
              throw new DeviceError('Unverified', e?.message ?? String(e))
            }
          }
          const result = await m.dev.call(name, env.args ?? {}, meshAnswerMs(), typeof env.peer === 'string' ? env.peer : '')
          reply = envelope('result', name, { result }, Number.isInteger(env.seq) ? env.seq : 0, env.peer)
        } catch (e: any) {
          const type = e instanceof DeviceError ? e.type : e?.name === 'SyntaxError' ? 'ValueError' : 'Error'
          reply = envelope('error', name, { error: { type, message: String(e?.message ?? e) } }, Number.isInteger(env?.seq) ? env.seq : 0, env?.peer)
        }
        // the reply, then the query's end: a caller that gathers every reply (strands-robots does) waits for that
        try { await q.reply(`strands/${t}/${device}/rpc/${name}`, seal(reply)) } catch { replyFailures++ } finally { try { q.drop() } catch {} }
      }
      const queryables: any[] = []
      const serveQueries = async (key: string, on: (q: any) => Promise<void>) => {
        const qa = await s.declareQueryable(key)
        queryables.push(qa)
        ;(async () => { try { for await (const q of qa.receive()) on(q).catch(() => {}) } catch {} })()
      }
      // its record, for discover(), and each rpc (estop answered at once, never behind another)
      await serveQueries(`strands/${t}/${device}/manifest`, async (q) => { try { await q.reply(`strands/${t}/${device}/manifest`, seal(envelope('manifest', 'manifest', { result: rec }))) } catch { replyFailures++ } finally { try { q.drop() } catch {} } })
      for (const name of DEVICE_RPCS) await serveQueries(`strands/${t}/${device}/rpc/${name}`, (q) => answer(q, name))
      // the tenant e-stop, for every device its selector picks
      await listen(s, `strands/${t}/@estop`, (_k, text) => {
        const d = JSON.parse(text)
        if (d?.v === 1 && selects(String(d?.args?.selector ?? 'device(*)'), m.dev.facts)) m.dev.estop(typeof d.args?.by === 'string' ? d.args.by : 'the mesh')
      })
      // presence last: a peer that sees the token finds everything above answering
      await s.liveliness().declareToken(`strands/${t}/@presence/${device}`)
      await s.liveliness().declareToken(`strands/${t}/@holder/${device}/${strandsPeer()}`)
      return h
    },
    async emit(handle, name, json) {
      const m = mounted.get(handle)
      if (!m) throw new Error('mesh: not a mounted device')
      m.dev.emit(name, JSON.parse(json))
    },
    async serve(name, open) {
      if (!MESH_ID.test(name)) throw new Error(`mesh: agent name ${JSON.stringify(name)} must be letters, digits or _ . : -`)
      if (serving) throw new Error(`mesh: this program already serves ${serving}`)
      const me = identity()
      // A served agent keeps one id across runs, tin-<cert or host>-<name>, so tiny users can name it; only
      // when it is set before the session opens (a running session's id is already on the mesh)
      if (!tiny && !o.instanceId) {
        const stable = me ? `tin-${me.name}.${name}` : `tin-${hostPart()}-${name}`
        if (MESH_ID.test(stable)) id = stable
      }
      if (!open && !me) throw new Error('mesh: serve() answers only signed asks, and this machine has no mesh identity: make one with `tin mesh cert NAME` (or serveOpen on a network you trust)')
      const fresh = new Freshness()
      const s = await tinySession()
      // another program already answering as this id: refuse rather than split its asks (seen within the discovery wait)
      await new Promise((r) => setTimeout(r, Math.min(o.discoverMs ?? 1500, 1500)))
      if (collided) { serving = undefined; throw new Error(`mesh: ${id} is already on the mesh (another program serves ${name} from this machine)`) }
      const h = nextHandle++
      const sv = { gate: new ServeGate(), queue: [] as MeshAsk[], wake: null as (() => void) | null, turns: new Map<string, { ns: Ns; from: string; chunk: number; late: ReturnType<typeof setTimeout> }>() }
      served.set(h, sv)
      serving = name
      if (open) servingOpen = true
      const onCmd = (ns: Ns, text: string) => {
        const d = JSON.parse(text)
        const from = d?.sender_id, turn = d?.turn_id, command = d?.command
        // the sender's id and turn become key segments of our reply (tiny/response/{from}/{turn}): one segment each
        if (typeof from !== 'string' || !MESH_ID.test(from) || from.startsWith('btm:') || from === id || typeof turn !== 'string' || !MESH_ID.test(turn) || typeof command !== 'string') return
        if (sv.gate.repeat(from, turn)) return
        let by = ''
        if (!open) {
          // design §4: signed by a certificate from this mesh's CA, for an id that signer owns, and fresh
          try {
            const signer = me!.verify(d, text)
            if (!owns(signer.name, from)) throw new Unverified(`${signer.name} signed an ask for ${from}, which is not its own`)
            fresh.admit(`${signer.name}|${from}|${turn}`, d.timestamp)
            by = signer.name
          } catch (e: any) {
            unsigned++
            respond(s, ns, from, turn, { type: 'error', error: `Unverified: ${e?.message ?? e}` })
            return
          }
        }
        // tiny-tech: a sender with no hop field (devduck) is leg 1
        const hop = Math.max(1, Number(d.hop) || 1)
        // one turn, one open ask: the program answers by turn, so a second would take the first one's answer
        const verdict = sv.turns.has(turn) ? 'a turn with this id is already being answered' : sv.gate.admit(by || from, turn, hop, true, !!by)
        if (verdict === 'drop') return
        if (verdict) { respond(s, ns, from, turn, { type: 'error', error: verdict }); return }
        respond(s, ns, from, turn, { type: 'ack' })
        // An admitted ask the program never answers is answered for it, and its slot freed
        const late = setTimeout(() => {
          if (!sv.turns.delete(turn)) return
          const at = sv.queue.findIndex((a) => a.turn === turn)
          if (at >= 0) sv.queue.splice(at, 1)
          sv.gate.done()
          expired++
          respond(s, ns, from, turn, { type: 'error', error: `no answer within ${meshAnswerMs()} ms` })
        }, meshAnswerMs())
        ;(late as any).unref?.()
        sv.turns.set(turn, { ns, from, chunk: 0, late })
        sv.queue.push({ turn, from, hop, by, text: command.slice(0, 64_000) })
        sv.wake?.()
      }
      for (const ns of NAMESPACES) {
        await listen(s, `${ns}/cmd/${id}`, (_k, t) => onCmd(ns, t))
        await listen(s, `${ns}/broadcast`, (_k, t) => onCmd(ns, t))
      }
      beat(s)
      return h
    },
    async take(handle, timeoutMs) {
      const md = mounted.get(handle)
      if (md) return md.dev.take(timeoutMs)
      const sv = served.get(handle)
      if (!sv) throw new Error('mesh: not serving')
      if (!sv.queue.length) await new Promise<void>((done) => { const t = setTimeout(() => { sv.wake = null; done() }, timeoutMs); sv.wake = () => { clearTimeout(t); sv.wake = null; done() } })
      const a = sv.queue.shift()
      return a ? JSON.stringify(a) : null
    },
    async replyPart(handle, turn, text) {
      if (mounted.has(handle)) return false
      const s = await tinySession()
      const t = served.get(handle)?.turns.get(turn)
      if (!t) throw new Error(`mesh: no open ask ${turn}`)
      await put(s, `${t.ns}/response/${t.from}/${turn}`, sealed({ type: 'stream', chunk_type: 'text', responder_id: id, turn_id: turn, chunk_num: ++t.chunk, data: text, timestamp: Date.now() / 1000 }))
      return true
    },
    async answer(handle, turn, text, ok) {
      const md = mounted.get(handle)
      if (md) return md.dev.answer(turn, text, ok)
      const sv = served.get(handle)
      const t = sv?.turns.get(turn)
      if (!sv || !t) throw new Error(`mesh: no open ask ${turn}`)
      sv.turns.delete(turn)
      clearTimeout(t.late)
      sv.gate.done()
      const s = await tinySession()
      if (ok) {
        if (!t.chunk) await put(s, `${t.ns}/response/${t.from}/${turn}`, sealed({ type: 'stream', chunk_type: 'text', responder_id: id, turn_id: turn, chunk_num: 1, data: text, timestamp: Date.now() / 1000 }))
        await put(s, `${t.ns}/response/${t.from}/${turn}`, sealed({ type: 'turn_end', responder_id: id, turn_id: turn, result: text, chunks_sent: t.chunk || 1, timestamp: Date.now() / 1000 }))
      } else await put(s, `${t.ns}/response/${t.from}/${turn}`, sealed({ type: 'error', responder_id: id, turn_id: turn, error: text, timestamp: Date.now() / 1000 }))
    },
    close() {
      if (timer) clearInterval(timer)
      // dialtone panics when a session closes under an in-flight receive (tiny-tech zenoh.ts stop()): the process
      // exit reclaims it, and peers age us out after 30 s
    },
  }
}
