// `cosmos("edge-policy?task=…")`: NVIDIA Cosmos 3 action policies (Cosmos3-Edge-Policy-DROID) as a robot policy. The
// server is vLLM-Omni's OpenPI websocket (COSMOS_POLICY_URL, else ws://localhost:8462; tools/cosmos/serve-policy.sh):
// msgpack messages, numpy arrays as OpenPI markers {__ndarray__, data, dtype, shape}. On connect it sends its config;
// each observation (two exterior RGB images, the wrist RGB image, 7 joint positions, the gripper, the task) gets a chunk
// of joint-position rows back ([32, 8] for DROID), played here one row per tick at 15 Hz through the robot's gate.
// Browser-safe: no Node imports.
import type { RobotDesc } from './robots.ts'
import type { World } from './robot-world.ts'
import type { OpenPolicy, PolicyObs } from './robot-policy.ts'
import { ChunkQueue } from './robot-agidiy.ts'

export const COSMOS_POLICY_URL = 'ws://localhost:8462'
export const COSMOS_POLICY_PATH = '/v1/realtime/robot/openpi'
/** the policy names (served checkpoint families) and the robot each acts for */
export const COSMOS_POLICIES: Record<string, { robot: string, joints: number, fps: number, cameras: string[] }> = {
  'edge-policy': { robot: 'panda', joints: 7, fps: 15, cameras: ['exterior_image_1_left', 'exterior_image_2_left', 'wrist_image_left'] },
  'nano-policy': { robot: 'panda', joints: 7, fps: 15, cameras: ['exterior_image_1_left', 'exterior_image_2_left', 'wrist_image_left'] },
}
const PARAMS = 'task (the instruction), cameras (policy:world pairs, e.g. exterior_image_1_left:free,wrist_image_left:), steps (denoising steps), seed, blend (rows over which a new chunk eases in from the last target, 0–32), fps (rows played per second, 1–30; DROID records at 15)'

export type CosmosSpec = { name: string, task: string, cameras: Record<string, string>, steps?: number, seed?: number, blend: number, fps?: number }

export function parseCosmosSpec(spec: string): CosmosSpec | { error: string } {
  const at = `cosmos("${spec}")`
  const qi = spec.indexOf('?')
  const name = qi < 0 ? spec : spec.slice(0, qi)
  if (!COSMOS_POLICIES[name]) return { error: `${at}: expected a policy name: ${Object.keys(COSMOS_POLICIES).join(', ')} (the server is COSMOS_POLICY_URL)` }
  const out: CosmosSpec = { name, task: '', cameras: {}, blend: 0 }
  if (qi >= 0) for (const kv of spec.slice(qi + 1).split('&')) {
    if (!kv) continue
    const eq = kv.indexOf('=')
    const k = eq < 0 ? kv : kv.slice(0, eq)
    const raw = eq < 0 ? '' : kv.slice(eq + 1)
    if (k === 'task') {
      try { out.task = decodeURIComponent(raw.replace(/\+/g, ' ')) } catch { out.task = raw }
    } else if (k === 'steps' || k === 'seed') {
      if (!/^\d{1,4}$/.test(raw) || Number(raw) > 1000) return { error: `${at}: ${k} is a whole number 0–1000, not '${raw}'` }
      out[k] = Number(raw)
    } else if (k === 'fps') {
      if (!/^\d{1,2}$/.test(raw) || Number(raw) < 1 || Number(raw) > 30) return { error: `${at}: fps is a whole number of rows per second 1–30, not '${raw}'` }
      out.fps = Number(raw)
    } else if (k === 'blend') {
      if (!/^\d{1,2}$/.test(raw) || Number(raw) > 32) return { error: `${at}: blend is a whole number of rows 0–32, not '${raw}'` }
      out.blend = Number(raw)
    } else if (k === 'cameras') {
      for (const pair of raw.split(',')) {
        const m = /^(\w+):([\w-]*)$/.exec(pair)
        if (!m || !COSMOS_POLICIES[name].cameras.includes(m[1])) return { error: `${at}: cameras takes policy:world pairs for ${COSMOS_POLICIES[name].cameras.join(', ')}, got '${pair}'` }
        out.cameras[m[1]] = m[2]
      }
    } else return { error: `${at}: unknown parameter '${k}'; known: ${PARAMS}` }
  }
  return out
}

// ── msgpack (the subset OpenPI uses) ─────────────────────────────────────────────────────────────────────────
export type Ndarray = { dtype: string, shape: number[], data: Uint8Array }
const nd = (dtype: string, shape: number[], data: Uint8Array): Ndarray => ({ dtype, shape, data })
export const f32 = (xs: ArrayLike<number>, shape = [xs.length]) => nd('<f4', shape, new Uint8Array(Float32Array.from(xs).buffer))
export const u8img = (rgb: Uint8Array, h: number, w: number) => nd('|u1', [h, w, 3], rgb)
const isNd = (v: any): v is Ndarray => v && typeof v === 'object' && v.data instanceof Uint8Array && typeof v.dtype === 'string' && Array.isArray(v.shape)

export function packMsg(v: unknown): Uint8Array {
  const out: number[] = []
  const u = (n: number, bytes: number) => { for (let i = bytes - 1; i >= 0; i--) out.push((n / 2 ** (8 * i)) & 255) }
  const str = (s: string) => {
    const b = new TextEncoder().encode(s)
    if (b.length < 32) out.push(0xa0 | b.length); else if (b.length < 256) out.push(0xd9, b.length); else if (b.length < 65536) { out.push(0xda); u(b.length, 2) } else { out.push(0xdb); u(b.length, 4) }
    for (const x of b) out.push(x)
  }
  const bin = (b: Uint8Array) => {
    if (b.length < 256) out.push(0xc4, b.length); else if (b.length < 65536) { out.push(0xc5); u(b.length, 2) } else { out.push(0xc6); u(b.length, 4) }
    for (let i = 0; i < b.length; i++) out.push(b[i])
  }
  const map = (n: number) => { if (n < 16) out.push(0x80 | n); else { out.push(0xde); u(n, 2) } }
  const enc = (x: any): void => {
    if (x === null || x === undefined) out.push(0xc0)
    else if (x === true) out.push(0xc3)
    else if (x === false) out.push(0xc2)
    else if (typeof x === 'string') str(x)
    else if (typeof x === 'number') {
      if (Number.isInteger(x) && x >= 0 && x < 2 ** 32) { if (x < 128) out.push(x); else { out.push(0xce); u(x, 4) } }
      else if (Number.isInteger(x) && x < 0 && x >= -32) out.push(x & 255)
      else { out.push(0xcb); const b = new Uint8Array(new Float64Array([x]).buffer); for (let i = 7; i >= 0; i--) out.push(b[i]) }
    } else if (x instanceof Uint8Array) bin(x)
    else if (isNd(x)) { map(4); str('__ndarray__'); out.push(0xc3); str('data'); bin(x.data); str('dtype'); str(x.dtype); str('shape'); enc(x.shape) }
    else if (Array.isArray(x)) { if (x.length < 16) out.push(0x90 | x.length); else { out.push(0xdc); u(x.length, 2) } x.forEach(enc) }
    else if (typeof x === 'object') { const ks = Object.keys(x); map(ks.length); for (const k of ks) { str(k); enc(x[k]) } }
    else throw new Error(`msgpack: cannot encode ${typeof x}`)
  }
  enc(v)
  return Uint8Array.from(out)
}

export function unpackMsg(b: Uint8Array): unknown {
  const dv = new DataView(b.buffer, b.byteOffset, b.byteLength)
  let i = 0
  const need = (n: number) => { if (i + n > b.length) throw new Error('msgpack: truncated message') }
  const s = (n: number) => { need(n); const t = new TextDecoder().decode(b.subarray(i, i + n)); i += n; return t }
  const raw = (n: number) => { need(n); const t = b.slice(i, i + n); i += n; return t }
  const arr = (n: number): unknown[] => { const a = []; for (let k = 0; k < n; k++) a.push(dec()); return a }
  const obj = (n: number): Record<string, unknown> => { const o: Record<string, unknown> = {}; for (let k = 0; k < n; k++) { const key = dec(); o[key instanceof Uint8Array ? new TextDecoder().decode(key) : String(key)] = dec() } return fromMarker(o) }
  const dec = (): any => {
    need(1)
    const t = b[i++]
    if (t < 0x80) return t
    if (t >= 0xe0) return t - 256
    if ((t & 0xf0) === 0x80) return obj(t & 15)
    if ((t & 0xf0) === 0x90) return arr(t & 15)
    if ((t & 0xe0) === 0xa0) return s(t & 31)
    const n8 = () => { need(1); return b[i++] }, n16 = () => { need(2); const v = dv.getUint16(i); i += 2; return v }, n32 = () => { need(4); const v = dv.getUint32(i); i += 4; return v }
    switch (t) {
      case 0xc0: return null
      case 0xc2: return false
      case 0xc3: return true
      case 0xc4: return raw(n8()); case 0xc5: return raw(n16()); case 0xc6: return raw(n32())
      case 0xca: { need(4); const v = dv.getFloat32(i); i += 4; return v }
      case 0xcb: { need(8); const v = dv.getFloat64(i); i += 8; return v }
      case 0xcc: return n8(); case 0xcd: return n16(); case 0xce: return n32()
      case 0xcf: { need(8); const v = Number(dv.getBigUint64(i)); i += 8; return v }
      case 0xd0: { need(1); const v = dv.getInt8(i); i += 1; return v }
      case 0xd1: { need(2); const v = dv.getInt16(i); i += 2; return v }
      case 0xd2: { need(4); const v = dv.getInt32(i); i += 4; return v }
      case 0xd3: { need(8); const v = Number(dv.getBigInt64(i)); i += 8; return v }
      case 0xd9: return s(n8()); case 0xda: return s(n16()); case 0xdb: return s(n32())
      case 0xdc: return arr(n16()); case 0xdd: return arr(n32())
      case 0xde: return obj(n16()); case 0xdf: return obj(n32())
    }
    throw new Error(`msgpack: unsupported type byte 0x${t.toString(16)}`)
  }
  const v = dec()
  if (i !== b.length) throw new Error('msgpack: trailing bytes')
  return v
}

// an ndarray marker (OpenPI {__ndarray__, data, dtype, shape} or msgspec {nd, type, kind, shape, data}) → number rows
function fromMarker(o: Record<string, unknown>): any {
  const openpi = o.__ndarray__ === true, msgspec = 'nd' in o && 'type' in o && 'data' in o
  if (!openpi && !msgspec) return o
  const dtype = String(openpi ? o.dtype : o.type), data = o.data as Uint8Array, shape = (o.shape as number[]) ?? [1]
  if (!(data instanceof Uint8Array)) throw new Error('an ndarray without bytes')
  const le = !dtype.startsWith('>')
  const kind = dtype.replace(/^[<>|=]/, '')
  if (kind === 'u1') return data // an image
  const dv = new DataView(data.buffer, data.byteOffset, data.byteLength)
  const size = kind === 'f4' ? 4 : kind === 'f8' ? 8 : 0
  if (!size) throw new Error(`an ndarray of ${dtype}; a policy answers float32 or float64`)
  const flat: number[] = []
  for (let k = 0; k + size <= data.length; k += size) flat.push(size === 4 ? dv.getFloat32(k, le) : dv.getFloat64(k, le))
  const total = shape.reduce((a, n) => a * n, 1)
  if (flat.length !== total) throw new Error(`an ndarray of shape [${shape}] with ${flat.length} values`)
  if (shape.length !== 2) return flat
  const rows: number[][] = []
  for (let r = 0; r < shape[0]; r++) rows.push(flat.slice(r * shape[1], (r + 1) * shape[1]))
  return rows
}

export type CosmosHost = { env: (name: string) => string | undefined, WebSocket?: any }

/** One open connection to an OpenPI policy server: its config, then one reply per sent observation, in order. */
class OpenPiWire {
  config: Record<string, unknown> = {}
  private replies: ((m: Uint8Array | Error) => void)[] = []
  private ws: any
  static async open(url: string, host: CosmosHost, timeoutMs = 30_000): Promise<OpenPiWire> {
    const WS = host.WebSocket ?? (globalThis as any).WebSocket
    if (!WS) throw new Error('this host has no WebSocket client')
    const w = new OpenPiWire()
    const ws = new WS(url)
    ws.binaryType = 'arraybuffer'
    w.ws = ws
    const first = new Promise<Uint8Array | Error>((r) => w.replies.push(r))
    ws.onmessage = (m: any) => w.replies.shift()?.(m.data instanceof ArrayBuffer ? new Uint8Array(m.data) : m.data instanceof Uint8Array ? m.data : new TextEncoder().encode(String(m.data)))
    ws.onclose = () => { for (const r of w.replies.splice(0)) r(new Error('the policy server closed the connection')) }
    ws.onerror = () => { for (const r of w.replies.splice(0)) r(new Error(`could not connect to ${url}`)) }
    let timer: any
    const hello = await Promise.race([first, new Promise<Error>((r) => { timer = setTimeout(() => r(new Error(`no answer from ${url} in ${timeoutMs / 1000} s`)), timeoutMs) })])
    clearTimeout(timer)
    if (hello instanceof Error) { try { ws.close() } catch {} ; throw hello }
    const c = unpackMsg(hello)
    if (!c || typeof c !== 'object' || Array.isArray(c)) throw new Error('the policy server did not send its config first')
    w.config = c as Record<string, unknown>
    return w
  }
  async ask(obs: Record<string, unknown>): Promise<unknown> {
    const reply = new Promise<Uint8Array | Error>((r) => this.replies.push(r))
    this.ws.send(packMsg(obs))
    const m = await reply
    if (m instanceof Error) throw m
    return unpackMsg(m)
  }
  close() { try { this.ws?.close() } catch {} }
}

export class CosmosPolicy implements OpenPolicy {
  readonly name: string
  readonly spec: CosmosSpec
  asks = 0
  /** the round trip of every chunk, seconds (telemetry and the run's latency report) */
  readonly latency: number[] = []
  private wire!: OpenPiWire
  private q: ChunkQueue
  private session = `tin-${Date.now().toString(36)}`
  private last?: number[]
  private desc: RobotDesc
  private world: World | undefined
  readonly url: string
  private constructor(specText: string, spec: CosmosSpec, desc: RobotDesc, world: World | undefined, url: string) {
    this.spec = spec; this.desc = desc; this.world = world; this.url = url
    this.name = `cosmos("${specText}")`
    this.q = new ChunkQueue(spec.fps ?? COSMOS_POLICIES[spec.name].fps)
  }
  get address(): string { try { return new URL(this.url).host } catch { return this.url } }

  static async open(specText: string, desc: RobotDesc, world: World | undefined, host: CosmosHost): Promise<CosmosPolicy> {
    const spec = parseCosmosSpec(specText)
    if ('error' in spec) throw new Error(spec.error.replace(`cosmos("${specText}"): `, ''))
    const info = COSMOS_POLICIES[spec.name]
    if (desc.id !== info.robot) throw new Error(`${spec.name} acts for the DROID arm (${info.robot}); this robot is ${desc.id}`)
    const base = (host.env('COSMOS_POLICY_URL') || COSMOS_POLICY_URL).replace(/\/+$/, '')
    const url = /\/v\d+\//.test(base) ? base : base + COSMOS_POLICY_PATH
    if (!/^wss?:\/\//.test(url)) throw new Error(`COSMOS_POLICY_URL must be a ws:// or wss:// address, not '${base}'`)
    const p = new CosmosPolicy(specText, spec, desc, world, url)
    p.wire = await OpenPiWire.open(url, host)
    const space = p.wire.config.action_space
    if (space !== undefined && space !== 'joint_position') { p.close(); throw new Error(`the server's policy acts in ${String(space)}, not joint positions`) }
    return p
  }

  private async frame(cam: string, h: number, w: number): Promise<Uint8Array> {
    const from = cam in this.spec.cameras ? this.spec.cameras[cam] : 'free'
    const rgb = new Uint8Array(h * w * 3)
    if (!from || !this.world?.render) return rgb // black: the policy sees nothing from this camera
    const f = await this.world.render(from === 'free' ? undefined : from, w, h)
    if (f.w !== w || f.h !== h) throw new Error(`camera '${from}' rendered ${f.w}×${f.h}, not ${w}×${h}`)
    for (let k = 0, j = 0; k < f.rgba.length; k += 4) { rgb[j++] = f.rgba[k]; rgb[j++] = f.rgba[k + 1]; rgb[j++] = f.rgba[k + 2] }
    return rgb
  }

  private async ask(o: PolicyObs) {
    const res = (this.wire.config.image_resolution as number[] | undefined) ?? [540, 640]
    const [h, w] = res
    const info = COSMOS_POLICIES[this.spec.name]
    const obs: Record<string, unknown> = { prompt: this.spec.task, session_id: this.session }
    for (const cam of info.cameras) obs[`observation/${cam}`] = u8img(await this.frame(cam, h, w), h, w)
    obs['observation/joint_position'] = f32(Array.from(o.q).slice(0, info.joints))
    obs['observation/gripper_position'] = f32([0])
    if (this.spec.steps !== undefined) obs.sampling_params = { num_inference_steps: this.spec.steps }
    if (this.spec.seed !== undefined) obs.seed = this.spec.seed
    const t0 = Date.now()
    this.asks++
    const r = await this.wire.ask(obs)
    this.latency.push((Date.now() - t0) / 1000)
    if (r && typeof r === 'object' && !Array.isArray(r)) throw new Error(`the policy server answered ${(r as any).message ?? JSON.stringify(r).slice(0, 120)}`)
    if (!Array.isArray(r) || !r.length || !Array.isArray(r[0])) throw new Error('the policy server answered something that is not a chunk of rows')
    const rows = r as number[][]
    for (const row of rows) {
      if (row.length < info.joints) throw new Error(`answered rows of ${row.length} values; ${this.desc.id} has ${info.joints} joints`)
      for (const x of row) if (!Number.isFinite(x)) throw new Error('answered a non-finite action')
    }
    // the first 7 values are the arm's joint positions (rad); the 8th, the gripper, has no joint in the description
    const chunk = rows.map((row) => row.slice(0, info.joints))
    // blend=N: a chunk planned from where the arm was when it was asked for starts where the last one ended, easing
    // into the policy's own rows over N rows (the gate still checks every row; without it a jump is refused)
    const last = this.last, n = this.spec.blend
    if (last && n > 0) {
      const d = chunk[0].map((x, j) => last[j] - x)
      for (let k = 0; k < Math.min(n, chunk.length); k++) for (let j = 0; j < info.joints; j++) chunk[k][j] += d[j] * (1 - k / n)
    }
    this.q.merge(chunk, this.q.cursor, 'append')
  }

  async act(o: PolicyObs): Promise<Float64Array | null> {
    // a virtual clock stops while the policy answers; the next chunk is asked for when this one has played
    if (this.q.drained) await this.ask(o)
    const row = this.q.take(o.period)
    if (!row) return null
    this.last = row
    const out = new Float64Array(this.desc.joints.length).fill(NaN)
    row.forEach((x, i) => (out[i] = x))
    return out
  }
  close() { this.wire?.close() }
}
