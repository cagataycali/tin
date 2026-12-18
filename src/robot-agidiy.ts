// agidiy("<model>[?k=v&…]"): a robot policy served by agi.diy (https://api.agi.diy/docs), as a Tin Policy.
// The language owns the control loop and the safety gate (src/robot-prelude.ts, strict: refused, never clipped);
// this file owns agi.diy's side: the lease (POST /v1/sessions, billed per returned action; DELETE stops the bill),
// the agi-wire/1 WebSocket (hello, then `u32 LE header length · JSON header · blobs` frames both ways), units
// (LeRobot NORMALIZED, the flagship's in its follower's calibration) and chunk splicing (agi rollout's refill).
// Browser-safe: fetch + WebSocket + crypto.subtle only.

import type { RobotDesc } from './robots.ts'
import type { World } from './robot-world.ts'
import type { OpenPolicy, PolicyObs } from './robot-policy.ts'

export const AGIDIY_URL = 'https://api.agi.diy'
export const AGIDIY_KEY_ENV = 'AGI_API_KEY'
/** One returned action = one token = $0.0001 (docs#billing). */
export const USD_PER_TOKEN = 0.0001
/** agi rollout asks for the next chunk when this much motion is still queued (sdk/python/agi/rollout.py REFILL_S). */
export const REFILL_S = 0.75
/** A paced run with an empty queue holds this long, then faults (agi rollout's starvation grace). */
export const STARVE_S = 3
export const DEFAULT_MAX_TOKENS = 3200

// ── what Tin knows about a model before any lease ───────────────────────────────────────────────────────────
// Facts from the agi.diy server: worker/src/catalog.ts (execution), runtime/worlds/worlds/ttt-board/world.v1.json
// (norm_per_deg of one calibrated follower arm, from its LeRobot calibration: 4095/360 × 200/(range_max − range_min)).
export type Units = 'so101-normalized-v1' | 'so101-degrees-gripper-percent-v1'
export type Known = { id: string, aliases: string[], cameras: string[], horizon: number, fps: number, units: Units, normPerDeg?: number[], execution: Merge }
export type Merge = 'append' | 'aligned'
export const KNOWN: Known[] = [
  {
    id: 'agi-wfm/so101-ttt', aliases: ['wfm/so101-ttt'], cameras: ['front', 'wrist'], horizon: 32, fps: 15,
    units: 'so101-normalized-v1', normPerDeg: [1.0927, 0.9685, 1.0336, 0.9913, 0.5556], execution: 'append',
  },
]
export const knownModel = (id: string) => KNOWN.find((m) => m.id === id || m.aliases.includes(id))

// ── the spec ────────────────────────────────────────────────────────────────────────────────────────────────
export type AgiSpec = {
  model: string, task: string, merge?: Merge, refill: number, record: boolean, maxTokens: number,
  /** model camera → world camera ("" = send none: the policy sees black) */
  cameras: Record<string, string>,
}
const MODEL = /^(hf:[A-Za-z0-9][\w.-]*\/[\w.-]+(@[\w.-]+)?|[a-z0-9][\w.-]*\/[\w.-]+)$/
const PARAMS = 'task (the instruction, ≤ 512 characters), merge (append | aligned), refill (seconds of queued motion left when the next chunk is asked for; 0 = only when the queue is empty), record (true | false), max_tokens (the spend cap of one run, 1 token = $0.0001), cameras (model:world pairs, e.g. front:top,wrist:wrist_cam)'

/** The spec's form; `open` also decodes the task (compile time checks everything else: tinc mirrors this in compiler/check.tin). */
export function parseAgidiySpec(spec: string, open = false): AgiSpec | { error: string } {
  const q = spec.indexOf('?')
  const model = q < 0 ? spec : spec.slice(0, q)
  const query = q < 0 ? '' : spec.slice(q + 1)
  const at = `agidiy("${spec}")`
  if (!MODEL.test(model)) return { error: `${at}: expected an agi.diy model id like "agi-wfm/so101-ttt" or "hf:owner/repo[@revision]" (GET https://api.agi.diy/v1/models lists them)` }
  const out: AgiSpec = { model, task: '', refill: REFILL_S, record: true, maxTokens: DEFAULT_MAX_TOKENS, cameras: {} }
  const seen = new Set<string>()
  for (const kv of query ? query.split('&') : []) {
    const eq = kv.indexOf('=')
    const k = eq < 0 ? kv : kv.slice(0, eq)
    let v = eq < 0 ? '' : kv.slice(eq + 1)
    if (seen.has(k)) return { error: `${at}: '${k}' is given twice` }
    seen.add(k)
    if (k === 'task') {
      if (!open) continue
      try { v = decodeURIComponent(v.replace(/\+/g, ' ')) } catch { return { error: `${at}: the task is not valid percent-encoding` } }
      const n = [...v].length
      if (n > 512) return { error: `${at}: the task is ${n} characters; agi.diy takes at most 512` }
      out.task = v
    } else if (k === 'merge') {
      if (v !== 'append' && v !== 'aligned') return { error: `${at}: merge is append (each chunk plays whole, in order) or aligned (the steps that elapsed are dropped and the rest replaces the queue), got '${v}'` }
      out.merge = v
    } else if (k === 'refill') {
      const x = Number(v)
      if (!/^\d+(\.\d+)?$/.test(v) || x > 10) return { error: `${at}: refill is seconds from 0 to 10, got '${v}'` }
      out.refill = x
    } else if (k === 'record') {
      if (v !== 'true' && v !== 'false') return { error: `${at}: record is true or false, got '${v}'` }
      out.record = v === 'true'
    } else if (k === 'max_tokens') {
      const x = Number(v)
      if (!/^\d+$/.test(v) || x < 1 || x > 200000) return { error: `${at}: max_tokens is a whole number of tokens from 1 to 200000 (1 token = 1 action = $0.0001), got '${v}'` }
      out.maxTokens = x
    } else if (k === 'cameras') {
      for (const pair of v.split(',').filter(Boolean)) {
        const m = /^([A-Za-z_][\w.-]*):([A-Za-z_][\w.-]*)?$/.exec(pair)
        if (!m) return { error: `${at}: cameras takes model:world pairs separated by commas (front:top,wrist:wrist_cam; front: sends none), got '${pair}'` }
        out.cameras[m[1]] = m[2] ?? ''
      }
    } else return { error: `${at}: unknown parameter '${k}'; known: ${PARAMS}` }
  }
  return out
}

// ── units: radians (the robot description) ↔ what the model reads and writes ────────────────────────────────
// so101-normalized-v1: LeRobot RANGE_M100_100 (arm) / RANGE_0_100 (gripper). With a follower calibration it is a pure
// scale per arm joint: norm = deg × normPerDeg (agi.diy's calNormToRad); without one, the
// description's range maps onto −100…100. The gripper is always percent of its range. Degrees: arm 1:1, gripper %.
export type UnitMap = { toModel(rad: ArrayLike<number>): number[], toRad(row: ArrayLike<number>): number[] }
export function unitMap(units: string, desc: RobotDesc, normPerDeg?: number[]): UnitMap {
  const J = desc.joints
  if (J.length !== 6 || J[5].name !== 'gripper') throw new Error(`agi.diy drives a 6-joint SO-101 (5 arm joints + gripper); ${desc.id} has ${J.length} joints`)
  const D = 180 / Math.PI
  const grip = { to: (r: number) => ((r - J[5].lo) / (J[5].hi - J[5].lo)) * 100, from: (n: number) => J[5].lo + (n / 100) * (J[5].hi - J[5].lo) }
  let arm: { to: (r: number, i: number) => number, from: (n: number, i: number) => number }
  if (units === 'so101-degrees-gripper-percent-v1') arm = { to: (r) => r * D, from: (n) => n / D }
  else if (units === 'so101-normalized-v1' && normPerDeg) {
    if (normPerDeg.length !== 5 || !normPerDeg.every((x) => Number.isFinite(x) && x > 0)) throw new Error('agi.diy: a calibration scale is 5 positive numbers')
    arm = { to: (r, i) => r * D * normPerDeg[i], from: (n, i) => n / normPerDeg[i] / D }
  } else if (units === 'so101-normalized-v1') arm = { to: (r, i) => ((r - J[i].lo) / (J[i].hi - J[i].lo)) * 200 - 100, from: (n, i) => J[i].lo + ((n + 100) / 200) * (J[i].hi - J[i].lo) }
  else throw new Error(`agi.diy answered units '${units}', which Tin does not map (it maps so101-normalized-v1 and so101-degrees-gripper-percent-v1)`)
  return {
    toModel: (rad) => Array.from({ length: 6 }, (_, i) => (i < 5 ? arm.to(Number(rad[i]), i) : grip.to(Number(rad[5])))),
    toRad: (row) => Array.from({ length: 6 }, (_, i) => (i < 5 ? arm.from(Number(row[i]), i) : grip.from(Number(row[5])))),
  }
}

// ── the queue: chunks in, one target per tick out ───────────────────────────────────────────────────────────
// Rows are numbered from the start of the run (the `cursor` agi.diy echoes). The playhead moves fps × period rows per
// tick, so a 15 Hz run plays one row per tick and a faster one interpolates between rows; at the end it waits there.
export class ChunkQueue {
  rows: number[][] = []
  head = 0 // playhead in rows (fractional): row k is the target from k/fps until (k + 1)/fps; at rows.length = drained
  readonly fps: number
  constructor(fps: number) { this.fps = fps }
  /** rows played and committed to the arm: the cursor of an observation taken now */
  get cursor() { return Math.floor(this.head + 1e-9) }
  /** seconds of motion still queued after the playhead */
  get left() { return Math.max(0, this.rows.length - this.head) / this.fps }
  /** nothing queued at the playhead (before the first chunk, or past the last row) */
  get drained() { return this.head > this.rows.length - 1e-9 }
  /** a chunk asked for at `cursor`: append it after the queue (each chunk plays whole, in order), or (aligned) drop the
   *  rows that elapsed since it was asked for and let the rest replace the queue from the playhead on */
  merge(chunk: number[][], cursor: number, how: Merge) {
    if (how === 'append') {
      // a queue that ran dry restarts at the new chunk's first row, wherever the playhead had got to
      if (this.drained) this.head = this.rows.length
      this.rows.push(...chunk)
      return
    }
    const now = Math.min(this.cursor, this.rows.length)
    const keep = chunk.slice(Math.max(0, now - cursor))
    if (!keep.length) return // the whole chunk is in the past
    this.rows.length = now
    this.rows.push(...keep)
    if (this.head < now) this.head = now
  }
  /** the target at the playhead, then advance one tick (fps × period rows); null when drained */
  take(period: number): number[] | null {
    if (this.drained) return null
    const i = this.cursor
    const f = Math.max(0, this.head - i)
    const a = this.rows[i], b = this.rows[Math.min(i + 1, this.rows.length - 1)]
    this.head += this.fps * period
    return f < 1e-9 ? a.slice() : a.map((x, k) => x + (b[k] - x) * f)
  }
}

// ── the transport: REST lease + agi-wire/1 ──────────────────────────────────────────────────────────────────
export type Hello = { type: 'hello', session?: string, model?: string, cameras: string[], state_dim: number | null, action_horizon: number, action_dim: number, fps: number, action_names?: string[], encoding?: string, units?: string }
export type WireChunk = { rows: number[][], n: number, dims: number, tokens: number, cursor: number, gatewayMs: number }
export type Lease = { id: string, model: string, units?: string, execution?: string, action_horizon?: number | null, fps?: number | null }
export type TapeRec = Record<string, unknown> & { k: string }

const te = new TextEncoder(), td = new TextDecoder()
export function encodeFrame(header: Record<string, unknown>, blobs: Uint8Array[] = []): Uint8Array {
  let hb = te.encode(JSON.stringify(header))
  const pad = (4 - (hb.length % 4)) % 4 // the gateway pads its header to ×4; so do we (blobs stay 4-aligned)
  if (pad) hb = te.encode(JSON.stringify(header) + ' '.repeat(pad))
  const out = new Uint8Array(4 + hb.length + blobs.reduce((n, b) => n + b.length, 0))
  new DataView(out.buffer).setUint32(0, hb.length, true)
  out.set(hb, 4)
  let off = 4 + hb.length
  for (const b of blobs) { out.set(b, off); off += b.length }
  return out
}
export function decodeFrame(u8: Uint8Array): { header: Record<string, any>, body: Uint8Array } {
  if (u8.length < 4) throw new Error('agi.diy sent a frame shorter than its header length')
  const hlen = new DataView(u8.buffer, u8.byteOffset, u8.byteLength).getUint32(0, true)
  if (4 + hlen > u8.length) throw new Error('agi.diy sent a frame whose header runs past its end')
  return { header: JSON.parse(td.decode(u8.subarray(4, 4 + hlen))), body: u8.subarray(4 + hlen) }
}

export type AgiHost = {
  env: (name: string) => string | undefined
  fetch?: typeof fetch
  WebSocket?: any
  /** every exchange, for tests and for comparing runs (Node: TIN_AGIDIY_TAPE=file.jsonl) */
  tape?: (rec: TapeRec) => void
  /** a JPEG of an RGBA frame (Node/browser supply one; absent = no images are sent, the policy sees black) */
  jpeg?: (f: { w: number, h: number, rgba: Uint8Array }) => Uint8Array | Promise<Uint8Array>
}

export class AgiError extends Error {}
function redact(s: string, key: string) { return key ? s.split(key).join('agi_sk_…') : s }

export class AgiClient {
  readonly base: string
  private key: string
  private f: typeof fetch
  private host: AgiHost
  constructor(host: AgiHost) {
    this.host = host
    this.base = (host.env('AGI_API_URL') || AGIDIY_URL).replace(/\/$/, '')
    this.key = host.env(AGIDIY_KEY_ENV) ?? ''
    this.f = host.fetch ?? ((i, o) => globalThis.fetch(i, o))
  }
  get hasKey() { return this.key !== '' }
  async req<T>(method: string, path: string, body?: unknown): Promise<T> {
    const headers: Record<string, string> = { accept: 'application/json' }
    if (body !== undefined) headers['content-type'] = 'application/json'
    if (this.key) headers.authorization = `Bearer ${this.key}`
    let r: Response
    try {
      r = await this.f(this.base + path, { method, headers, body: body === undefined ? undefined : JSON.stringify(body) })
    } catch (e: any) {
      throw new AgiError(`cannot reach ${this.base}${path}: ${e?.message ?? e}`)
    }
    const text = await r.text()
    let data: any = {}
    try { data = text ? JSON.parse(text) : {} } catch { /* not JSON */ }
    if (!r.ok) {
      const code = String(data.error ?? `http_${r.status}`)
      const hint = code === 'unauthorized' || code === 'invalid_key' ? ` — set ${AGIDIY_KEY_ENV} to a key from https://api.agi.diy/dashboard`
        : code === 'insufficient_credits' ? ' — the account has no tokens left (no self-serve top-up yet)'
        : typeof data.retry_after_s === 'number' ? ` — not your side; retry in ${data.retry_after_s} s (https://api.agi.diy/status)` : ''
      throw new AgiError(redact(`agi.diy ${method} ${path}: ${code}: ${data.message ?? r.status}${hint}`, this.key))
    }
    return data as T
  }
}

/** One open wire: one observation in flight at a time. */
export class AgiWire {
  private queue: (Uint8Array | string)[] = []
  private waiting: ((m: Uint8Array | string) => void)[] = []
  private closed = ''
  hello!: Hello
  private ws: any
  private constructor(ws: any) { this.ws = ws }
  static async open(url: string, host: AgiHost, timeoutMs = 30_000): Promise<AgiWire> {
    const WS = host.WebSocket ?? (globalThis as any).WebSocket
    if (!WS) throw new AgiError('agi.diy needs a WebSocket client, which this host does not have (Node 22+ or a browser)')
    const ws = new WS(url)
    ws.binaryType = 'arraybuffer'
    const w = new AgiWire(ws)
    ws.onmessage = (ev: any) => w.push(typeof ev.data === 'string' ? ev.data : new Uint8Array(ev.data))
    ws.onclose = (ev: any) => { w.closed ||= `the agi.diy wire closed (${ev?.code ?? '?'}${ev?.reason ? ' ' + ev.reason : ''})`; for (const r of w.waiting.splice(0)) r('{"type":"closed"}') }
    ws.onerror = () => {}
    await new Promise<void>((res, rej) => {
      const t = setTimeout(() => rej(new AgiError('the agi.diy wire did not open within 30 s')), timeoutMs)
      ws.onopen = () => { clearTimeout(t); res() }
      const prev = ws.onclose
      ws.onclose = (ev: any) => { clearTimeout(t); prev(ev); rej(new AgiError('agi.diy refused the wire (the ticket expired, or this session already has one)')) }
    }).finally(() => {})
    const first = await w.next(timeoutMs)
    const h = typeof first === 'string' ? JSON.parse(first) : decodeFrame(first).header
    if (h.type !== 'hello') throw new AgiError(`agi.diy did not say hello: ${h.code ?? h.type}: ${h.message ?? ''}`)
    w.hello = h
    return w
  }
  private push(m: Uint8Array | string) { const r = this.waiting.shift(); if (r) r(m); else this.queue.push(m) }
  private next(ms: number): Promise<Uint8Array | string> {
    const q = this.queue.shift()
    if (q !== undefined) return Promise.resolve(q)
    if (this.closed) return Promise.reject(new AgiError(this.closed))
    return new Promise((res, rej) => {
      const t = setTimeout(() => rej(new AgiError(`agi.diy did not answer within ${ms / 1000} s`)), ms)
      this.waiting.push((m) => { clearTimeout(t); res(m) })
    })
  }
  async ask(header: Record<string, unknown>, blobs: Uint8Array[], timeoutMs = 60_000): Promise<WireChunk> {
    if (this.closed) throw new AgiError(this.closed)
    this.ws.send(encodeFrame(header, blobs))
    const m = await this.next(timeoutMs)
    const { header: h, body } = typeof m === 'string' ? { header: JSON.parse(m), body: new Uint8Array() } : decodeFrame(m)
    if (h.type === 'closed') throw new AgiError(this.closed || 'the agi.diy wire closed')
    if (h.type !== 'chunk') throw new AgiError(`agi.diy refused the observation: ${h.code ?? h.type}: ${h.message ?? ''}`)
    const n = Number(h.n), dims = Number(h.dims)
    if (!(n >= 1 && n <= 4096 && dims >= 1 && dims <= 64) || body.length < n * dims * 4) throw new AgiError(`agi.diy sent a chunk of ${h.n}×${h.dims} with ${body.length} bytes`)
    const aligned = body.byteOffset % 4 === 0 ? body : body.slice()
    const f = new Float32Array(aligned.buffer, aligned.byteOffset, n * dims)
    const rows = Array.from({ length: n }, (_, i) => Array.from(f.subarray(i * dims, (i + 1) * dims)))
    return { rows, n, dims, tokens: Number(h.tokens ?? n), cursor: Number(h.cursor ?? header.cursor ?? 0), gatewayMs: Number(h.gateway_ms ?? 0) }
  }
  close() {
    this.closed ||= 'closed by Tin'
    try { if (this.ws.readyState === 1) this.ws.send(JSON.stringify({ type: 'bye' })); this.ws.close() } catch { /* gone */ }
  }
}

async function sha256hex(b: Uint8Array): Promise<string> {
  const d = new Uint8Array(await crypto.subtle.digest('SHA-256', b as unknown as ArrayBuffer))
  return Array.from(d, (x) => x.toString(16).padStart(2, '0')).join('')
}

/** Leases still open in this process (ended on close; the host awaits these before exit). */
export const openLeases = new Set<Promise<unknown>>()

export class AgiDiyPolicy implements OpenPolicy {
  readonly name: string
  tokens = 0
  asks = 0
  private q!: ChunkQueue
  private units!: UnitMap
  private wire!: AgiWire
  private lease!: Lease
  private merge!: Merge
  private inflight?: Promise<WireChunk>
  private starvedAt = NaN
  private seq = 0
  private client: AgiClient
  readonly spec: AgiSpec
  private desc: RobotDesc
  private world: World | undefined
  private host: AgiHost
  private constructor(specText: string, spec: AgiSpec, desc: RobotDesc, world: World | undefined, host: AgiHost) {
    this.spec = spec; this.desc = desc; this.world = world; this.host = host
    this.client = new AgiClient(host)
    this.name = `agidiy("${specText}")`
  }

  static async open(specText: string, desc: RobotDesc, world: World | undefined, host: AgiHost, runSeconds = 600): Promise<AgiDiyPolicy> {
    const spec = parseAgidiySpec(specText, true)
    // the prelude names the policy before the message (agidiy("…"): …)
    if ('error' in spec) throw new Error(spec.error.replace(`agidiy("${specText}"): `, ''))
    if (desc.id !== 'so101') throw new Error(`agi.diy serves SO-101 policies; this robot is ${desc.id}`)
    const p = new AgiDiyPolicy(specText, spec, desc, world, host)
    if (!p.client.hasKey) throw new Error(`needs an agi.diy API key: set ${AGIDIY_KEY_ENV} (create one at https://api.agi.diy/dashboard; on tin.ad: tin secrets set ${AGIDIY_KEY_ENV})`)
    const known = knownModel(spec.model)
    const ttl = Math.min(3600, Math.max(60, Math.ceil(runSeconds) + 60))
    p.lease = await p.client.req<Lease>('POST', '/v1/sessions', { model: spec.model, ttl_s: ttl, record: spec.record })
    host.tape?.({ k: 'lease', model: spec.model, session: p.lease.id, units: p.lease.units ?? null, execution: p.lease.execution ?? null })
    try {
      const ticket = await p.client.req<{ url: string }>('GET', `/v1/sessions/${encodeURIComponent(p.lease.id)}/wire`)
      p.wire = await AgiWire.open(ticket.url, host)
      const h = p.wire.hello
      host.tape?.({ k: 'hello', cameras: h.cameras, state_dim: h.state_dim, action_horizon: h.action_horizon, action_dim: h.action_dim, fps: h.fps })
      if (h.action_dim !== 6) throw new Error(`agi.diy's ${spec.model} acts on ${h.action_dim} joints; the SO-101 has 6`)
      if (!(h.fps > 0 && h.fps <= 1000)) throw new Error(`agi.diy's hello gave fps ${h.fps}`)
      const units = p.lease.units ?? h.units ?? known?.units ?? 'so101-normalized-v1'
      // the calibration scale is the flagship's; a lease for another model maps over the description's ranges
      p.units = unitMap(units, desc, known?.id === (knownModel(p.lease.model ?? spec.model)?.id) ? known?.normPerDeg : undefined)
      p.merge = spec.merge ?? (p.lease.execution === 'sequential' ? 'append' : p.lease.execution === 'rtc-splice' || p.lease.execution === 'aligned' ? 'aligned' : known?.execution ?? 'aligned')
      p.q = new ChunkQueue(h.fps)
      return p
    } catch (e) {
      p.close()
      throw e
    }
  }

  get costUsd() { return this.tokens * USD_PER_TOKEN }
  get session() { return this.lease?.id ?? '' }

  private async observe(o: PolicyObs): Promise<{ header: Record<string, unknown>, blobs: Uint8Array[] }> {
    const h = this.wire.hello
    const cams: { cam: string, bytes: number }[] = [], blobs: Uint8Array[] = []
    if (this.world?.render && this.host.jpeg) {
      for (const cam of h.cameras) {
        const from = cam in this.spec.cameras ? this.spec.cameras[cam] : defaultCamera(cam, this.desc, (this.world as { scene?: { cameras: string[] } }).scene?.cameras ?? [])
        if (!from) continue
        const f = await this.world.render(from, 640, 480)
        const jpg = await this.host.jpeg(f)
        cams.push({ cam, bytes: jpg.length })
        blobs.push(jpg)
      }
    }
    const state = this.units.toModel(o.q).map((x) => Math.round(x * 1e4) / 1e4)
    return { header: { type: 'obs', request_id: `t${++this.seq}`, task: this.spec.task, cursor: this.q.cursor, state, images: cams }, blobs }
  }

  private async ask(o: PolicyObs): Promise<WireChunk> {
    const horizon = this.wire.hello.action_horizon || 32
    if (this.tokens + horizon > this.spec.maxTokens) {
      throw new Error(`the spend cap of this run is ${this.spec.maxTokens} tokens ($${(this.spec.maxTokens * USD_PER_TOKEN).toFixed(4)}); ${this.tokens} are spent and the next chunk is ${horizon} — raise it with ?max_tokens=`)
    }
    const { header, blobs } = await this.observe(o)
    const t0 = Date.now()
    this.asks++
    const c = await this.wire.ask(header, blobs)
    this.tokens += c.tokens
    if (this.host.tape) {
      const shas = await Promise.all(blobs.map(sha256hex))
      this.host.tape({ k: 'obs', cursor: header.cursor, task: header.task, state: header.state, images: (header.images as any[]).map((im, i) => ({ ...im, sha256: shas[i] })) })
      this.host.tape({ k: 'chunk', cursor: c.cursor, n: c.n, dims: c.dims, tokens: c.tokens, rows: c.rows, rtt_ms: Date.now() - t0, gateway_ms: c.gatewayMs })
    }
    if (c.dims !== 6) throw new Error(`answered rows of ${c.dims} values; the SO-101 has 6 joints`)
    for (const r of c.rows) for (const x of r) if (!Number.isFinite(x)) throw new Error('answered a non-finite action')
    return c
  }

  async act(o: PolicyObs): Promise<Float64Array | null> {
    const paced = !!this.world?.paced
    // the answer to an earlier ask
    if (this.inflight && (!paced || this.settled)) await this.land()
    // ask when `refill` seconds (or nothing) is left
    if (!this.inflight && (this.q.drained || (this.spec.refill > 0 && this.q.left <= this.spec.refill + 1e-9))) {
      this.inflight = this.ask(o)
      this.settled = false
      this.inflight.then(() => (this.settled = true), () => (this.settled = true))
      // a virtual clock stops while agi.diy answers, so a run repeats from its tape; a paced arm keeps playing the queue
      if (!paced || this.q.drained) await this.land()
    }
    if (this.q.drained) {
      if (paced) {
        if (this.starvedAt !== this.starvedAt) this.starvedAt = o.t
        if (o.t - this.starvedAt > STARVE_S) throw new Error(`no chunk for ${STARVE_S} s (the arm held)`)
      }
      return null
    }
    this.starvedAt = NaN
    const row = this.q.take(o.period)
    if (!row) return null
    return Float64Array.from(this.units.toRad(row))
  }
  private settled = true
  private async land() {
    const c = await this.inflight!
    this.inflight = undefined
    this.q.merge(c.rows, c.cursor, this.merge)
  }

  close() {
    this.wire?.close()
    if (!this.lease?.id) return
    const id = this.lease.id
    this.host.tape?.({ k: 'end', session: id, tokens: this.tokens, usd: Math.round(this.costUsd * 1e4) / 1e4 })
    const p = this.client.req('DELETE', `/v1/sessions/${encodeURIComponent(id)}`).catch(() => {})
    openLeases.add(p)
    p.finally(() => openLeases.delete(p))
    this.lease = { ...this.lease, id: '' }
  }
}

/** The world camera a model camera is drawn from when the spec does not say: the same name; agi.diy's `wrist` is the
 *  SO-101's wrist_cam (same mount, pose and fovy) and its `front` a scene's overhead `top` (else the free camera). */
export function defaultCamera(cam: string, desc: RobotDesc, sceneCams: string[] = []): string {
  if (desc.cameras.includes(cam) || sceneCams.includes(cam)) return cam
  if (cam === 'wrist' && desc.cameras.includes('wrist_cam')) return 'wrist_cam'
  if (cam === 'front') return sceneCams.includes('top') ? 'top' : 'free'
  return ''
}
