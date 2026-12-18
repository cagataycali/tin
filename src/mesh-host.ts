// The mesh behind std/mesh: one interface, several transports.
//
// A Tin program reaches other agents and robots through host imports (src/host.ts mesh_*). The runtime
// answers them through a MeshHost given in RuntimeOptions.mesh, so the language never depends on one Zenoh
// binding (docs/design/mesh.md §7):
//   - memMesh(fabric)  in-process, deterministic: tests, tapes, two programs in one process
//   - the zenoh hosts (tiny/devduck/strands keys over a Zenoh session) live in their own files and are loaded
//     only when a program uses the mesh.
// Bluetooth Messaging uses a separate radio and address space. Both transports' peers, messages,
// samples and agent turns are untrusted input (src/taint.ts).

/** A peer as std/mesh sees it. Every field is the peer's own claim. */
export interface MeshPeer {
  id: string
  host: string
  model: string
  tools: string[]
  /** which wire it was seen on: "tiny", "devduck", "strands", "tin", "mem", "bluetooth" */
  fabric: string
}

/** The Bluetooth Messaging part of a mesh host. Handles share next/take/answer with the LAN.
 * An embedding that offers this includes the joined peers in peers(), with fabric "bluetooth". */
export interface BluetoothHost {
  open(name: string): Promise<string>
  peers(): Promise<{ id: string; name: string; hops: number; agent: boolean }[]>
  send(peer: string, text: string, timeoutMs: number): Promise<void>
  receive(timeoutMs: number): Promise<{ from: string; text: string } | null>
  serve(): Promise<number>
  ask(peer: string, text: string, timeoutMs: number): Promise<string>
  put(topic: string, json: string): Promise<void>
  subscribe(topic: string): Promise<number>
}

export interface MeshHost {
  bluetooth?: BluetoothHost
  peers(): Promise<MeshPeer[]>
  /** One text turn on another agent; resolves with its answer, rejects with the reason. */
  ask(peer: string, text: string, timeoutMs: number): Promise<string>
  /** Publish a JSON value on a key. */
  put(key: string, json: string): Promise<void>
  /** Subscribe to a key expression; the handle is passed to next(). */
  subscribe(key: string): Promise<number>
  /** The next sample's JSON, or null when none came within timeoutMs. */
  next(handle: number, timeoutMs: number): Promise<string | null>
  /** E-stop every device matching selector in tenant. Never rate limited, never refused by trust. */
  estop(tenant: string, selector: string): Promise<void>
  /** Announce this program as agent `name` and start taking asks; `open` = unsigned asks (design §4). */
  serve?(name: string, open: boolean): Promise<number>
  /** The next admitted agent message as MeshAsk JSON, or null on timeout. Bluetooth tells have an empty turn. */
  take?(handle: number, timeoutMs: number): Promise<string | null>
  /** Append answer text on a served handle (including Bluetooth). Never completes the turn. */
  replyPart?(handle: number, turn: string, text: string): Promise<boolean>
  /** Answer (ok) or refuse (!ok) the ask with this turn. */
  answer?(handle: number, turn: string, text: string, ok: boolean): Promise<void>
  /** strands-robots devices of a tenant: [{id, kind}] as JSON. */
  devices?(tenant: string, timeoutMs: number): Promise<string>
  /** One rpc to a device (observe, describe, act, …): its result as JSON; rejects with "Type: message" for its error. */
  rpc?(tenant: string, device: string, name: string, argsJson: string, timeoutMs: number): Promise<string>
  /** A device's state and events (strands-robots' state and event keys) as a subscription: next() gives each as
   *  {"name": "state" | "estop" | "fault" | "run.started" | "run.stopped", "payload": ...} JSON. */
  events?(tenant: string, device: string): Promise<number>
  /** Serve a robot of this program as device `device` of `tenant` (src/mesh-device.ts): its record is the JSON a peer
   *  discovers. The host holds its presence and answers manifest, describe, observe, lockout and estop (onEstop latches
   *  the body first); every other rpc waits in take() as {turn, name, args, by, peer} JSON for answer() (text: the
   *  result's JSON, or "Type: message" refused). `real`: a body with motors. */
  mount?(tenant: string, device: string, record: string, o: { real: boolean; onEstop: (by: string) => void }): Promise<number>
  /** A mounted device's state ("state") or event (estop, fault, run.started, run.stopped), published as strands does. */
  emit?(handle: number, name: string, json: string): Promise<void>
}

/** A message to a served agent. Bluetooth tells use turn='' after checking the wire ID.
 * `by` is the certificate name for signed LAN asks, empty for Bluetooth or open service. */
export interface MeshAsk { turn: string; from: string; hop: number; by: string; text: string }

import { MountedDevice, DeviceError, selects } from './mesh-device.ts'

// browser-safe: a page has no process
const hostEnv = (name: string): string | undefined => (globalThis as { process?: { env?: Record<string, string | undefined> } }).process?.env?.[name]

/** How long a served agent has to answer an admitted ask before the asker is told and its slot is freed. tiny waits 120 s too. */
export const meshAnswerMs = () => Math.max(1, Number(hostEnv('TIN_MESH_ANSWER_MS')) || 120_000)

/** How many mesh legs an ask may have travelled (tiny-tech TINY_MESH_MAX_HOPS; same default, same variable). */
export const meshMaxHops = () => Math.max(1, Number(hostEnv('TIN_MESH_MAX_HOPS') ?? hostEnv('TINY_MESH_MAX_HOPS')) || 1)

/** A token bucket: `perMinute` refill, `burst` capacity. */
class Bucket {
  tokens: number
  at: number
  perMinute: number
  burst: number
  constructor(perMinute: number, burst: number, now: number) { this.perMinute = perMinute; this.burst = burst; this.tokens = burst; this.at = now }
  take(now: number): boolean {
    this.tokens = Math.min(this.burst, this.tokens + ((now - this.at) / 60_000) * this.perMinute)
    this.at = now
    if (this.tokens < 1) return false
    this.tokens -= 1
    return true
  }
}

/**
 * What every served agent checks before an ask reaches the program, whatever carries it (design §5):
 * a repeat of a (sender, turn) is dropped; more hops than meshMaxHops() is refused with tiny's words; a global bucket
 * for unsigned asks (sender ids are free to mint, so this is the one that bites), then one per sender; at most
 * `inFlight` asks taken and not yet answered.
 */
export class ServeGate {
  private seen = new Map<string, number>()
  private global: Bucket
  private per = new Map<string, Bucket>()
  open = 0
  private now: () => number
  private o: { unsignedPerMinute: number; unsignedBurst: number; perPeerPerMinute: number; perPeerBurst: number; inFlight: number; seenMax: number; seenTtlMs: number; peersMax: number }
  constructor(now: () => number = Date.now, o: Partial<ServeGate['o']> = {}) {
    this.now = now
    // the person running the agent may raise (or lower) the limits: TIN_MESH_UNSIGNED_PER_MIN, TIN_MESH_PER_PEER_PER_MIN
    // (each also sets its burst to a twelfth of a minute's worth, at least the default)
    const envN = (k: string) => { const v = Number(hostEnv(k)); return Number.isFinite(v) && v > 0 ? v : undefined }
    const un = envN('TIN_MESH_UNSIGNED_PER_MIN'), pp = envN('TIN_MESH_PER_PEER_PER_MIN')
    this.o = { unsignedPerMinute: un ?? 30, unsignedBurst: un ? Math.max(5, Math.ceil(un / 12)) : 5, perPeerPerMinute: pp ?? 20, perPeerBurst: pp ? Math.max(5, Math.ceil(pp / 12)) : 5, inFlight: 4, seenMax: 2000, seenTtlMs: 120_000, peersMax: 1024, ...o }
    this.global = new Bucket(this.o.unsignedPerMinute, this.o.unsignedBurst, now())
  }
  /** Has this (sender, turn) come before? Marks it. A sender on both namespaces sends every turn twice. */
  repeat(from: string, turn: string): boolean {
    const now = this.now()
    const k = `${from}|${turn}`
    for (const [key, at] of this.seen) { if (now - at > this.o.seenTtlMs || this.seen.size > this.o.seenMax) this.seen.delete(key); else break }
    if (this.seen.has(k)) return true
    this.seen.set(k, now)
    return false
  }
  /** null = admit (the caller must call done() after answering), 'drop' = a repeat, else the refusal to send back.
   *  `checked`: the caller already ran repeat() (before verifying a signature, so the second copy is not a refusal). */
  admit(from: string, turn: string, hop: number, checked = false, signed = false): null | 'drop' | string {
    const now = this.now()
    if (!checked && this.repeat(from, turn)) return 'drop'
    const max = meshMaxHops()
    if (hop > max) return `mesh hop limit reached (hop ${hop} > TINY_MESH_MAX_HOPS ${max}) — refusing to relay further`
    // the shared bucket is for unsigned asks (ids are free to mint); a signed sender is limited by its own bucket
    if (!signed && !this.global.take(now)) return `rate limited: this agent takes at most ${this.o.unsignedPerMinute} unsigned asks a minute`
    let b = this.per.get(from)
    if (!b) {
      if (this.per.size >= this.o.peersMax) this.per.delete(this.per.keys().next().value!)
      b = new Bucket(this.o.perPeerPerMinute, this.o.perPeerBurst, now)
      this.per.set(from, b)
    }
    if (!b.take(now)) return `rate limited: at most ${this.o.perPeerPerMinute} asks a minute from ${from}`
    if (this.open >= this.o.inFlight) return `busy: ${this.o.inFlight} asks are already being answered`
    this.open++
    return null
  }
  done() { if (this.open > 0) this.open-- }
}


/** A key segment a peer may name: one segment, no wildcards or separators (strands-robots' rule). */
export const MESH_ID = /^[A-Za-z0-9_.:-]{1,128}$/

/** A key expression a program may use: segments of MESH_ID characters, `*` or `**`, separated by `/`. */
export function checkMeshKey(key: string): string | null {
  if (!key) return 'mesh: an empty key'
  for (const seg of key.split('/')) {
    if (seg === '*' || seg === '**') continue
    if (!MESH_ID.test(seg)) return `mesh: key segment ${JSON.stringify(seg)} must be letters, digits or _ . : - (or * / **)`
  }
  return null
}

/** Key roots the fabrics own: only std/mesh's typed calls (ask, estop, presence) write there, never publish(). */
export const RESERVED_ROOTS = ['tiny', 'devduck', 'strands', 'tin']

/** Why a program may not publish on `key`, or null: a valid key, concrete, outside the fabrics' own roots. */
export function checkPublishKey(key: string): string | null {
  const bad = checkMeshKey(key)
  if (bad) return bad
  if (key.includes('*')) return `mesh: cannot publish on a wildcard key ${key}`
  const own = touchesFabric(key)
  return own ? `mesh: ${own}; use mesh.ask, mesh.estop or a robot in world: mesh instead of publish` : null
}

/**
 * Does key expression `expr` intersect a fabric's own keys ({tiny,devduck,strands,tin}/**)? A key does exactly when its
 * first segment is a reserved root or a wildcard (`*`, `**`), since Zenoh matches segment by segment from the left.
 */
export function touchesFabric(expr: string): string | null {
  const root = expr.split('/')[0]
  if (RESERVED_ROOTS.includes(root)) return `${root}/… belongs to the mesh itself`
  if (root === '*' || root === '**') return `a wildcard first segment (${root}) would include the mesh's own keys (tiny/…, devduck/…, strands/…, tin/…)`
  return null
}

/** Why a program may not subscribe to `key`, or null. The fabrics' own keys are read through peers()/ask()/robot(). */
export function checkSubscribeKey(key: string): string | null {
  const bad = checkMeshKey(key)
  if (bad) return bad
  const own = touchesFabric(key)
  return own ? `mesh: ${own}; use mesh.peers(), mesh.ask, mesh.events or a robot in world: mesh instead of subscribe` : null
}

/** Does key expression `expr` match the concrete key `key`? (`*` one segment, `**` zero or more) */
export function keyMatches(expr: string, key: string): boolean {
  const e = expr.split('/').filter((s, i, a) => !(s === '**' && a[i - 1] === '**')), k = key.split('/')
  // memoised on (i, j): `**/**/…` against a long key stays O(|e|·|k|)
  const memo = new Map<number, boolean>()
  const go = (i: number, j: number): boolean => {
    if (i === e.length) return j === k.length
    const at = i * (k.length + 1) + j
    const known = memo.get(at)
    if (known !== undefined) return known
    const r = e[i] === '**' ? go(i + 1, j) || (j < k.length && go(i, j + 1)) : j < k.length && (e[i] === '*' || e[i] === k[j]) && go(i + 1, j + 1)
    memo.set(at, r)
    return r
  }
  return go(0, 0)
}

/** An in-process mesh several runtimes can share: agents, samples and stops never leave the process. */
export class MemFabric {
  agents = new Map<string, { peer: MeshPeer; answer: (text: string, from?: string, hop?: number) => Promise<string> }>()
  subs = new Map<number, { key: string; queue: string[]; wake: (() => void) | null }>()
  estops: { tenant: string; selector: string }[] = []
  /** strands-like devices: `${tenant}/${id}` → kind and an rpc handler (tests' stand-in for a mounted robot) */
  devices = new Map<string, { kind: string; rpc: (name: string, args: any) => any; facts?: Record<string, string> }>()
  mount(tenant: string, id: string, kind: string, rpc: (name: string, args: any) => any, facts?: Record<string, string>) { this.devices.set(`${tenant}/${id}`, { kind, rpc, facts }) }
  private nextHandle = 1
  /** Put an answering agent on the fabric. */
  serve(id: string, answer: (text: string) => Promise<string>, peer: Partial<MeshPeer> = {}) {
    this.agents.set(id, { peer: { id, host: 'mem', model: 'mem', tools: [], fabric: 'mem', ...peer }, answer })
  }
  publish(key: string, json: string) {
    for (const s of this.subs.values()) if (keyMatches(s.key, key)) { s.queue.push(json); s.wake?.() }
  }
  /** A device's state or event, as a mounted strands device publishes it (state at its rate; estop, fault, run.*). */
  emit(tenant: string, device: string, name: string, payload: unknown) {
    this.publish(name === 'state' ? `strands/${tenant}/${device}/state` : `strands/${tenant}/${device}/event/${name}`, JSON.stringify({ name, payload }))
  }
  handle() { return this.nextHandle++ }
}

export function memMesh(fabric: MemFabric = new MemFabric()): MeshHost {
  // robots this program serves as devices: the same MountedDevice the Zenoh host uses, its rpcs from the fabric
  const mounted = new Map<number, MountedDevice>()
  const served = new Map<number, { queue: MeshAsk[]; waiting: Map<string, (r: { ok: boolean; text: string }) => void>; gate: ServeGate; wake: () => void; setWake: (w: (() => void) | null) => void }>()
  return {
    async peers() {
      return [...fabric.agents.values()].map((a) => a.peer).sort((a, b) => (a.id < b.id ? -1 : a.id > b.id ? 1 : 0))
    },
    async ask(peer, text, timeoutMs) {
      if (!MESH_ID.test(peer)) throw new Error(`mesh: peer id ${JSON.stringify(peer)} must be letters, digits or _ . : -`)
      const a = fabric.agents.get(peer)
      if (!a) throw new Error(`mesh: no peer ${peer}`)
      let timer: ReturnType<typeof setTimeout> | undefined
      const late = new Promise<never>((_, no) => { timer = setTimeout(() => no(new Error(`mesh: ${peer} did not answer within ${timeoutMs} ms`)), timeoutMs) })
      try { return await Promise.race([a.answer(text), late]) } finally { clearTimeout(timer) }
    },
    async put(key, json) {
      fabric.publish(key, json)
    },
    async subscribe(key) {
      const h = fabric.handle()
      fabric.subs.set(h, { key, queue: [], wake: null })
      return h
    },
    async events(tenant, device) {
      const h = fabric.handle()
      fabric.subs.set(h, { key: `strands/${tenant}/${device}/**`, queue: [], wake: null })
      return h
    },
    async next(handle, timeoutMs) {
      const s = fabric.subs.get(handle)
      if (!s) throw new Error('mesh: not a subscription')
      if (!s.queue.length) {
        await new Promise<void>((done) => {
          const t = setTimeout(() => { s.wake = null; done() }, timeoutMs)
          s.wake = () => { clearTimeout(t); s.wake = null; done() }
        })
      }
      return s.queue.shift() ?? null
    },
    async estop(tenant, selector) {
      fabric.estops.push({ tenant, selector })
      for (const [k, d] of fabric.devices) if (k.startsWith(tenant + '/') && (!d.facts || selects(selector, d.facts))) { try { await d.rpc('estop', { selector }) } catch {} }
    },
    async devices(tenant) {
      return JSON.stringify([...fabric.devices].filter(([k]) => k.startsWith(tenant + '/')).map(([k, d]) => ({ id: k.slice(tenant.length + 1), kind: d.kind })))
    },
    async rpc(tenant, device, name, argsJson) {
      const d = fabric.devices.get(`${tenant}/${device}`)
      if (!d) throw new Error(`mesh: no device ${device} in ${tenant}`)
      try {
        return JSON.stringify((await d.rpc(name, JSON.parse(argsJson))) ?? null)
      } catch (e: any) {
        throw e instanceof DeviceError ? new Error(`${e.type}: ${e.message}`) : e
      }
    },
    async mount(tenant, device, record, o) {
      if (fabric.devices.has(`${tenant}/${device}`)) throw new Error(`mesh: device ${device} is already on the mesh in tenant ${tenant}`)
      const rec = JSON.parse(record)
      const h = fabric.handle()
      const dev = new MountedDevice(tenant, device, rec, { observeOnly: null, onEstop: o.onEstop, publish: (name, payload) => fabric.emit(tenant, device, name, payload) })
      mounted.set(h, dev)
      fabric.mount(tenant, device, String(rec?.device_type ?? ''), (name, args) => {
        const { selector, ...rest } = args ?? {}
        return dev.call(name, name === 'estop' ? { by: 'the mesh', ...rest } : rest, meshAnswerMs())
      }, dev.facts)
      return h
    },
    async emit(handle, name, json) {
      const dev = mounted.get(handle)
      if (!dev) throw new Error('mesh: not a mounted device')
      dev.emit(name, JSON.parse(json))
    },
    async serve(name, _open) {
      if (!MESH_ID.test(name)) throw new Error(`mesh: agent name ${JSON.stringify(name)} must be letters, digits or _ . : -`)
      const h = fabric.handle()
      const gate = new ServeGate()
      const queue: MeshAsk[] = []
      const waiting = new Map<string, (r: { ok: boolean; text: string }) => void>()
      let wake: (() => void) | null = null
      let turns = 0
      served.set(h, { queue, waiting, gate, wake: () => wake?.(), setWake: (w) => { wake = w } })
      // peers on the fabric ask it through MemFabric.ask (from, hop): the gate runs first, as on the network
      fabric.agents.set(name, {
        peer: { id: name, host: 'mem', model: 'tin', tools: [], fabric: 'mem' },
        answer: (text, from = 'mem-peer', hop = 1) => new Promise<string>((resolve, reject) => {
          const turn = (++turns).toString(16).padStart(8, '0')
          const verdict = gate.admit(from, turn, hop)
          if (verdict === 'drop') return reject(new Error('mesh: a repeated ask'))
          if (verdict) return reject(new Error(`mesh: ${name}: ${verdict}`))
          const late = setTimeout(() => {
            const w = waiting.get(turn)
            if (!w) return
            waiting.delete(turn)
            const at = queue.findIndex((a) => a.turn === turn)
            if (at >= 0) queue.splice(at, 1)
            gate.done()
            w({ ok: false, text: `no answer within ${meshAnswerMs()} ms` })
          }, meshAnswerMs())
          ;(late as any).unref?.()
          waiting.set(turn, (r) => { clearTimeout(late); r.ok ? resolve(r.text) : reject(new Error(`mesh: ${name}: ${r.text}`)) })
          queue.push({ turn, from, hop, by: '', text })
          wake?.()
        }),
      })
      return h
    },
    async take(handle, timeoutMs) {
      const dev = mounted.get(handle)
      if (dev) return dev.take(timeoutMs)
      const sv = served.get(handle)
      if (!sv) throw new Error('mesh: not serving')
      if (!sv.queue.length) await new Promise<void>((done) => { const t = setTimeout(() => { sv.setWake(null); done() }, timeoutMs); sv.setWake(() => { clearTimeout(t); sv.setWake(null); done() }) })
      const a = sv.queue.shift()
      return a ? JSON.stringify(a) : null
    },
    async answer(handle, turn, text, ok) {
      const dev = mounted.get(handle)
      if (dev) return dev.answer(turn, text, ok)
      const sv = served.get(handle)
      const w = sv?.waiting.get(turn)
      if (!sv || !w) throw new Error(`mesh: no open ask ${turn}`)
      sv.waiting.delete(turn)
      sv.gate.done()
      w({ ok, text })
    },
  }
}
