// Learned policies: `onnx("<preset>" | path)`, `hub("org/name")`, `remote("https://…")` and
// `agidiy("<model>")` (agi.diy's served policies: src/robot-agidiy.ts).
// The language owns the control loop and the safety gate (src/robot-prelude.ts); this file turns one observation
// into one action vector for the policy kinds a Tin function cannot be: an ONNX graph (onnxruntime-node under
// tin run / tin serve, onnxruntime-web in the playground), a Hugging Face Hub checkpoint and a policy server.
// Browser-safe: the host passes how a graph is loaded, where files are cached and how bytes are fetched.
//
// Observation → tensor mapping, units and presets follow the reference library strands_robots
// (https://github.com/strands-labs/robots, policy/onnx): angles in rad, angular velocity in rad/s in the
// body frame, projected gravity = world −Z in the body frame, float32 tensors of shape [1, width].
// Weights are never bundled: a preset downloads its file from the publisher's Hub repo at a pinned commit on
// first use and refuses any byte that does not hash to the pinned SHA-256.

import type { RobotDesc } from './robots.ts'
import type { World } from './robot-world.ts'
import { SpanKind } from './otel.ts'
import type { Span, Tracer } from './otel.ts'
import { sha256hex, type AssetStore, type Fetcher } from './robot-assets-load.ts'
import { AgiDiyPolicy, parseAgidiySpec, type AgiHost } from './robot-agidiy.ts'
import { CosmosPolicy, parseCosmosSpec } from './robot-cosmos.ts'

// ── presets ──────────────────────────────────────────────────────────────────────────────────────────────────
// The facts come from the reference's policy/onnx/presets.json (same repos, commits and hashes).
export type PresetParam = { key: string, default: number | string, doc: string }
export type Preset = {
  name: string, summary: string, robots: string[], repo: string, revision: string, license: string
  files: Record<string, string>, sha256: Record<string, string>, params: PresetParam[], hz: number
  /** what the policy reads beyond the joints: 'base_twist' = base orientation + angular velocity (a floating body in a physics world) */
  requires: string[]
}

export const PRESETS: Preset[] = [
  {
    name: 'holosoma',
    summary: '29-DoF humanoid standing and walking (FastSAC or PPO); command vx, vy (m/s), wz (rad/s); zero command = stand',
    robots: ['unitree_g1'],
    repo: 'nepyope/holosoma_locomotion',
    revision: 'a5eaedd54270ef2d457bd395af0e15574f281e57',
    license: 'not declared on the Hub repo (weights are downloaded from the publisher, never redistributed by Tin)',
    files: { fastsac: 'fastsac_g1_29dof.onnx', ppo: 'ppo_g1_29dof.onnx' },
    sha256: {
      'fastsac_g1_29dof.onnx': '8346fd90778439395922a8c7256f24125ae84b8dea949128bac9e23c02bc7717',
      'ppo_g1_29dof.onnx': 'c9d310f479c2da1e86f468de24f64e102a2a275c14eed0fa341473612d942294',
    },
    params: [
      { key: 'algorithm', default: 'fastsac', doc: 'fastsac | ppo' },
      { key: 'vx', default: 0, doc: 'forward speed, m/s' },
      { key: 'vy', default: 0, doc: 'sideways speed, m/s' },
      { key: 'wz', default: 0, doc: 'turn rate, rad/s' },
    ],
    hz: 50,
    requires: ['base_twist'],
  },
  {
    name: 'microduck',
    summary: '14-joint biped skills from Pollen Robotics (skill=alpha_walking|velstand|alpha_stand|…); command vx, vy (m/s), wz (rad/s)',
    robots: ['microduck'],
    repo: 'pollen-robotics/microduck-policies',
    revision: '665ae4eb20bfe13bca1ef4ea6d4bb6b4a096e448',
    license: 'Apache-2.0',
    files: {
      alpha_walking: 'alpha_walking.onnx', velstand: 'velstand.onnx', alpha_stand: 'alpha_stand.onnx', alpha_sitstand: 'alpha_sitstand.onnx',
      ball_kick_left: 'ball_kick_left.onnx', ball_kick_right: 'ball_kick_right.onnx', roller: 'roller.onnx', roller_crouch: 'roller_crouch.onnx',
      roulade: 'roulade.onnx', alpha_ground_pick: 'alpha_ground_pick.onnx',
    },
    sha256: {
      'alpha_walking.onnx': 'e36332d383997d51401897734cd3e79cf5038406feddb18b4d57ecfb141daa6c',
      'velstand.onnx': '2fc7f8ee6acd7d0d3f66a99927b5d5a56589aeed02ec714de329b252d5ccf492',
      'alpha_stand.onnx': '1569268713e40deea795dd2922dba50d3621e15a872855408b6b1b125b1c094b',
      'alpha_sitstand.onnx': 'a6f102d9fd655782ba85bfffe18175c34621da719cffcdd673be7982a06fc254',
      'ball_kick_left.onnx': 'd6928284dccd3dd61e08bf2f760effa74309fbefd97b2b31afb2a60f526d196a',
      'ball_kick_right.onnx': '147a32c388c6b19111b3ac3b550a9a6dc8b8bf267118af4d8c3712522eedb5af',
      'roller.onnx': 'cf05651d2708a2f9364212e86b866c97a70ace8131c492500105e8f28bf99afd',
      'roller_crouch.onnx': 'a1a084be240469c76ac9d3fa44d4792f16d4b1da60398b3ecd3cfc5e2244d990',
      'roulade.onnx': '3d60da08fc13f29c1b57f41977aa898132c0d60042100149d8e775affcbca32b',
      'alpha_ground_pick.onnx': 'ffbf5109982ff999b0ba53afe86b9ae731bbec679d67fb7f8ab4c52152c88872',
    },
    params: [
      { key: 'skill', default: 'alpha_walking', doc: 'which file of the preset' },
      { key: 'vx', default: 0, doc: 'forward speed, m/s' },
      { key: 'vy', default: 0, doc: 'sideways speed, m/s' },
      { key: 'wz', default: 0, doc: 'turn rate, rad/s' },
    ],
    hz: 50,
    requires: ['base_twist'],
  },
]

// holosoma's observation layout, scales and stance (reference presets.json): terms in alphabetical order
const HOLOSOMA = {
  defaultPose: [-0.312, 0, 0, 0.669, -0.363, 0, -0.312, 0, 0, 0.669, -0.363, 0, 0, 0, 0, 0.2, 0.2, 0, 0.6, 0, 0, 0, 0.2, -0.2, 0, 0.6, 0, 0, 0],
  scales: { base_ang_vel: 0.25, dof_vel: 0.05 },
  terms: [['actions', 29], ['base_ang_vel', 3], ['command_ang_vel', 1], ['command_lin_vel', 2], ['cos_phase', 2], ['dof_pos', 29], ['dof_vel', 29], ['projected_gravity', 3], ['sin_phase', 2]] as [string, number][],
  actionScale: 0.25, actionClip: 100, gaitPeriod: 1.0, standEps: 0.01,
}
const MICRODUCK_COMMAND_WIDTHS: Record<string, number> = { twist: 3, head_pose: 4, body_pose: 6 }

export function presetNamed(name: string): Preset | undefined {
  return PRESETS.find((p) => p.name === name)
}

/** "holosoma?vx=0.5" → the preset and its typed parameters; an unknown preset, key or value is refused by name. */
export function splitPreset(spec: string): { preset: Preset, args: Record<string, number | string> } | { error: string } | undefined {
  const [name, query = ''] = spec.split('?', 2)
  if (!/^[a-z][a-z0-9_]*$/.test(name)) return undefined
  const preset = presetNamed(name)
  if (!preset) return undefined
  const args: Record<string, number | string> = {}
  for (const p of preset.params) args[p.key] = p.default
  if (query) {
    for (const kv of query.split('&')) {
      const [k, v = ''] = kv.split('=', 2)
      const param = preset.params.find((p) => p.key === k)
      if (!param) return { error: `${name}: unknown parameter '${k}'; known: ${preset.params.map((p) => p.key).sort().join(', ')}` }
      if (typeof param.default === 'number') {
        const x = Number(v)
        if (v === '' || !Number.isFinite(x)) return { error: `${name}?${k}=${v}: expected a number` }
        args[k] = x
      } else args[k] = decodeURIComponent(v)
    }
  }
  const fileKey = preset.name === 'holosoma' ? String(args.algorithm) : String(args.skill)
  if (!(fileKey in preset.files)) return { error: `${name}: ${preset.name === 'holosoma' ? 'algorithm' : 'skill'} must be one of ${Object.keys(preset.files).sort().join(', ')}, got '${fileKey}'` }
  return { preset, args }
}

// ── the policy spec forms ────────────────────────────────────────────────────────────────────────────────────
export type SpecForm =
  | { k: 'preset', preset: Preset, args: Record<string, number | string> }
  | { k: 'file', path: string }
  | { k: 'hub', repo: string, revision?: string, file?: string, task?: string, cameras?: string[] }
  | { k: 'remote', url: string }
  | { k: 'agidiy', spec: string }
  | { k: 'cosmos', spec: string }
  | { k: 'lerobot', spec: string, cameras?: string[] }

export type PolicyKind = 'onnx' | 'hub' | 'remote' | 'agidiy' | 'cosmos' | 'lerobot'

const REPO = /^[A-Za-z0-9][\w.-]*\/[\w.-]+$/

/** What a spec names, by its FORM (never by a family name), as the reference's factory does. */
export function parseSpec(kind: PolicyKind, spec: string): SpecForm | { error: string } {
  if (kind === 'cosmos') {
    const c = parseCosmosSpec(spec)
    return 'error' in c ? c : { k: 'cosmos', spec }
  }
  if (kind === 'agidiy') {
    const a = parseAgidiySpec(spec)
    return 'error' in a ? a : { k: 'agidiy', spec }
  }
  // lerobot("zenoh://host:7447/<deployment>"): a LeRobot policy server's deployment over Zenoh (strands_robots ZenohPolicy)
  // (?cameras=wrist:640x480: scene cameras, w×h pixels (256×256 when left out), to add to the simulated py world, which
  // the checkpoint looks through)
  if (kind === 'lerobot') {
    const m = /^(zenoh:\/\/[A-Za-z0-9_.:\[\]-]+\/[A-Za-z0-9_.:-]+)(?:\?cameras=([A-Za-z_][\w.-]*(?::\d+x\d+)?(?:,[A-Za-z_][\w.-]*(?::\d+x\d+)?)*))?$/.exec(spec)
    if (!m) return { error: `lerobot("${spec}"): expected zenoh://host[:port]/<deployment>[?cameras=wrist:640x480,…], a LeRobot policy server's deployment (lerobot-policy-server)` }
    return { k: 'lerobot', spec: m[1], ...(m[2] ? { cameras: m[2].split(',') } : {}) }
  }
  if (kind === 'remote') {
    if (!/^(https?|wss?):\/\/[^\s/]+/.test(spec)) return { error: `remote("${spec}"): expected an http://, https://, ws:// or wss:// address of a policy server` }
    return { k: 'remote', url: spec }
  }
  if (kind === 'onnx') {
    const p = splitPreset(spec)
    if (p && 'error' in p) return p
    if (p) return { k: 'preset', ...p }
    if (/\.onnx$/i.test(spec)) return { k: 'file', path: spec }
    if (/^[a-z][a-z0-9_]*(\?.*)?$/.test(spec)) return { error: `unknown ONNX preset '${spec.split('?')[0]}'; known presets: ${PRESETS.map((x) => x.name).join(', ')} (or pass a path ending in .onnx)` }
    return { error: `onnx("${spec}"): expected a preset name (${PRESETS.map((x) => x.name).join(', ')}) or a path ending in .onnx` }
  }
  // hub: "org/name", "org/name@<revision>", "org/name/file.onnx", "org/name@<revision>/dir/file.onnx", "…?task=<instruction>"
  const [path, query] = spec.split('?', 2)
  let task: string | undefined, cameras: string[] | undefined
  if (query !== undefined) {
    for (const kv of query.split('&')) {
      const [k, v = ''] = kv.split('=', 2)
      if (k === 'task') task = decodeURIComponent(v.replace(/\+/g, ' '))
      else if (k === 'cameras') {
        cameras = v.split(',').map((c) => c.trim()).filter(Boolean)
        if (!cameras.every((c) => /^[A-Za-z_][\w.-]*$/.test(c))) return { error: `hub("${spec}"): cameras= takes camera names separated by commas` }
      } else return { error: `hub("${spec}"): unknown parameter '${k}'; known: task (the instruction a language-conditioned policy is given), cameras (scene cameras to add in a simulated py world)` }
    }
  }
  const m = /^([A-Za-z0-9][\w.-]*)\/([\w.-]+?)(?:@([\w.-]+))?(?:\/(.+))?$/.exec(path)
  if (!m || !REPO.test(`${m[1]}/${m[2]}`)) return { error: `hub("${spec}"): expected "owner/repo", "owner/repo@<commit>" or "owner/repo/<file>.onnx"` }
  if (m[4] && (m[4].includes('..') || m[4].startsWith('/'))) return { error: `hub("${spec}"): the file part may not leave the repo` }
  return { k: 'hub', repo: `${m[1]}/${m[2]}`, revision: m[3], file: m[4], ...(task !== undefined ? { task } : {}), ...(cameras ? { cameras } : {}) }
}

// ── the Hub allowlist (the reference's hub.py semantics) ──────────────────────────────────────────────────────
// A spec written as a string literal in the program is the developer's choice and is not checked. A spec built at
// run time (from input, a file, a model's reply) is checked against TIN_POLICY_REPOS=owner/repo,owner2/* — exact ids
// or every repo of one publisher, empty = none. A malformed entry is an error, never a wildcard.
export const POLICY_REPOS_ENV = 'TIN_POLICY_REPOS'
const ENTRY = /^[A-Za-z0-9][\w.-]*\/(\*|[\w.-]+)$/

export function allowedRepos(env: string | undefined): string[] {
  const entries = (env ?? '').split(',').map((e) => e.trim().toLowerCase()).filter(Boolean)
  const bad = entries.filter((e) => !ENTRY.test(e))
  if (bad.length) throw new Error(`${POLICY_REPOS_ENV}: ${bad.join(', ')} ${bad.length === 1 ? 'is' : 'are'} not 'owner/repo' or 'owner/*'`)
  return entries
}

export function repoAllowed(repo: string, env: string | undefined): boolean {
  const r = repo.toLowerCase(), owner = r.split('/')[0]
  return allowedRepos(env).some((e) => e === r || e === `${owner}/*`)
}

export function refuseUnlisted(repo: string, env: string | undefined): void {
  if (repoAllowed(repo, env)) return
  const now = allowedRepos(env)
  throw new Error(`Hub repo '${repo}' was named at run time (not written in the program), and ${POLICY_REPOS_ENV} does not allow it (now: ${now.join(', ') || 'none'}); `
    + `to allow it, run with ${POLICY_REPOS_ENV}=${repo} (or ${repo.split('/')[0]}/* for every repo of that publisher), or write the repo as a string literal in the program`)
}

// ── ONNX metadata (ModelProto.metadata_props, field 14) ──────────────────────────────────────────────────────
// onnxruntime's JS API has no metadata reader, so the presets read the graph's own key/values from its bytes.
export function onnxMetadata(b: Uint8Array): Record<string, string> {
  const out: Record<string, string> = {}
  const td = new TextDecoder()
  let i = 0
  const varint = () => {
    let r = 0, s = 0, x: number
    do {
      if (i >= b.length) throw new Error('truncated ONNX file')
      x = b[i++]
      r += (x & 0x7f) * 2 ** s
      s += 7
    } while (x & 0x80)
    return r
  }
  while (i < b.length) {
    const tag = varint(), field = Math.floor(tag / 8), wire = tag & 7
    if (wire === 0) varint()
    else if (wire === 1) i += 8
    else if (wire === 5) i += 4
    else if (wire === 2) {
      const n = varint(), start = i, end = start + n
      if (end > b.length) throw new Error('truncated ONNX file')
      if (field === 14) {
        let key = '', value = ''
        while (i < end) {
          const t = varint(), f = Math.floor(t / 8), len = varint()
          const s = td.decode(b.subarray(i, i + len))
          i += len
          if (f === 1) key = s
          else if (f === 2) value = s
        }
        out[key] = value
      }
      i = end
    } else throw new Error(`not an ONNX file (protobuf wire type ${wire})`)
  }
  return out
}

// ── base-frame math (reference graph.py) ─────────────────────────────────────────────────────────────────────
/** A world-frame vector in the body frame of a (w, x, y, z) quaternion, normalised first. */
export function quatRotateInverse(q: number[], v: number[]): number[] {
  const n = Math.hypot(q[0], q[1], q[2], q[3])
  if (!(n > 1e-8)) throw new Error('the base quaternion has ~zero norm')
  const w = q[0] / n, x = q[1] / n, y = q[2] / n, z = q[3] / n
  // t = 2·(xyz × v); v − w·t + xyz × t
  const tx = 2 * (y * v[2] - z * v[1]), ty = 2 * (z * v[0] - x * v[2]), tz = 2 * (x * v[1] - y * v[0])
  return [v[0] - w * tx + (y * tz - z * ty), v[1] - w * ty + (z * tx - x * tz), v[2] - w * tz + (x * ty - y * tx)]
}
export const projectedGravity = (q: number[]) => quatRotateInverse(q, [0, 0, -1])

// ── running a graph ──────────────────────────────────────────────────────────────────────────────────────────
/** One loaded graph: one float32 input [1, width], one output. width −1 = dynamic. */
export interface Graph { inputWidth: number, run(x: Float32Array): Promise<Float32Array>, close?(): void }
/** How a host loads a graph from its bytes (onnxruntime-node or onnxruntime-web). */
export type GraphLoader = (bytes: Uint8Array) => Promise<Graph>

/** What a policy sees each tick, in the robot description's joint order. */
export type PolicyObs = { q: Float64Array, qd: Float64Array, base?: { quat: number[], ang: number[] }, period: number, t: number }

/** One policy, opened for one robot: act() → targets in the description's joint order, NaN = not driven; null = hold. */
export interface OpenPolicy {
  readonly name: string
  /** the SHA-256 (hex) of the graph it loaded, for telemetry (tin.robot.policy.sha256) */
  sha256?: string
  act(o: PolicyObs, headers?: Record<string, string>): Promise<Float64Array | null>
  close?(): void
}

export type PolicyHost = {
  loadGraph?: () => Promise<GraphLoader>
  store?: AssetStore
  fetch?: Fetcher
  env?: (name: string) => string | undefined
  /** a local .onnx file's bytes (Node: fs; refuse-by-trust checks live there) */
  readFile?: (path: string, dynamic: boolean) => Promise<Uint8Array>
  /** a LeRobot (PyTorch) checkpoint, run by the Python bridge; absent = refused with the install line */
  lerobot?: (repo: string, revision: string | undefined, opts: { task?: string, cameras?: string[] }, desc: RobotDesc, world: World | undefined) => Promise<OpenPolicy>
  /** agidiy(): how frames become JPEGs, where its tape goes, a fetch/WebSocket to use instead of the globals (tests) */
  agidiy?: Omit<AgiHost, 'env'>
  /** cosmos(): a WebSocket constructor to use instead of the global one (tests) */
  cosmosWebSocket?: any
  /** POST/WS transport for remote(); default: fetch POST */
  post?: (url: string, body: string, headers?: Record<string, string>) => Promise<string>
  /** every tick's observation and answer (Node: TIN_POLICY_TRACE=file.jsonl), for comparing with another implementation */
  trace?: (rec: { policy: string, t: number, period: number, q: number[], qd: number[], base: { quat: number[], ang: number[] } | null, action: (number | null)[] | null }) => void
}

const HF = 'https://huggingface.co'
const defaultFetch: Fetcher = async (url) => {
  const r = await fetch(url)
  if (!r.ok) throw new Error(`${url}: HTTP ${r.status}`)
  return new Uint8Array(await r.arrayBuffer())
}

/** A Hub file at a commit, checked against a SHA-256 (from our pins or the Hub's own LFS record). Cached by hash. */
export async function hubFile(host: PolicyHost, repo: string, revision: string, file: string, sha256: string): Promise<Uint8Array> {
  const key = `hub/${repo}/${revision}/${file}@${sha256}`
  let bytes = await host.store?.get(key)
  if (bytes && (await sha256hex(bytes)) !== sha256) bytes = undefined
  if (!bytes) {
    bytes = await (host.fetch ?? defaultFetch)(`${HF}/${repo}/resolve/${revision}/${file}`)
    const got = await sha256hex(bytes)
    if (got !== sha256) throw new Error(`${repo}@${revision.slice(0, 12)}/${file} hashes to ${got}, expected ${sha256}: refusing to run unknown weights`)
    await host.store?.put(key, bytes)
  }
  return bytes
}

type HubEntry = { path: string, size: number, sha256?: string }
/** The repo's commit and files (with each LFS file's SHA-256) from the Hub API. */
export async function hubListing(host: PolicyHost, repo: string, revision = 'main'): Promise<{ commit: string, files: HubEntry[] }> {
  const get = host.fetch ?? defaultFetch
  const td = new TextDecoder()
  let info: any
  try { info = JSON.parse(td.decode(await get(`${HF}/api/models/${repo}/revision/${encodeURIComponent(revision)}`))) } catch (e: any) {
    throw new Error(`hub("${repo}"): the Hugging Face Hub has no model repo '${repo}' at '${revision}' (or it is private/gated): ${e?.message ?? e}`)
  }
  const commit = String(info.sha ?? '')
  if (!/^[0-9a-f]{40}$/.test(commit)) throw new Error(`hub("${repo}"): the Hub did not say which commit '${revision}' is`)
  const tree: any[] = JSON.parse(td.decode(await get(`${HF}/api/models/${repo}/tree/${commit}?recursive=true`)))
  return { commit, files: tree.filter((e) => e.type === 'file').map((e) => ({ path: e.path, size: e.size, sha256: e.lfs?.oid })) }
}

/** Joint i of the robot that policy joint `name` drives; refused naming the robot's joints when it has none of that name. */
function jointIndex(desc: RobotDesc, names: string[], who: string): number[] {
  return names.map((n) => {
    const i = desc.joints.findIndex((j) => j.name === n)
    if (i < 0) throw new Error(`${who} drives joint '${n}', which ${desc.id} does not have (it has ${desc.joints.map((j) => j.name).join(', ')})`)
    return i
  })
}

function needTwist(o: PolicyObs, who: string): { quat: number[], ang: number[] } {
  if (!o.base) throw new Error(`${who} needs the base twist (orientation + angular velocity), which only a floating body in a physics world reports: declare the robot with { world: mujoco }`)
  return o.base
}

/** A graph whose input is the joint positions and whose output is one target per joint (the reference's OnnxPolicy). */
class PlainOnnx implements OpenPolicy {
  readonly name: string
  private g: Graph
  private n: number
  constructor(name: string, g: Graph, n: number) {
    this.name = name; this.g = g; this.n = n
    if (g.inputWidth > 0 && g.inputWidth !== n) throw new Error(`${name} takes ${g.inputWidth} inputs; this plain ONNX form feeds the ${n} joint positions (rad)`)
  }
  async act(o: PolicyObs) {
    const y = await this.g.run(Float32Array.from(o.q))
    if (y.length !== this.n) throw new Error(`${this.name} answered ${y.length} values for ${this.n} joints`)
    return Float64Array.from(y)
  }
  close() { this.g.close?.() }
}

/** The reference's HolosomaPolicy: alphabetical terms, a two-foot gait clock frozen at (π, π) when the command is ~0. */
export class Holosoma implements OpenPolicy {
  readonly gains: { kp: number[], kd: number[] }
  private idx: number[]
  private last = new Float64Array(29)
  private phase = [0, Math.PI]
  private standing = false
  readonly name: string
  private g: Graph
  private desc: RobotDesc
  private cmd: { vx: number, vy: number, wz: number }
  constructor(name: string, g: Graph, meta: Record<string, string>, desc: RobotDesc, cmd: { vx: number, vy: number, wz: number }) {
    this.name = name; this.g = g; this.desc = desc; this.cmd = cmd
    let names: string[], kp: number[], kd: number[]
    try {
      names = JSON.parse(meta.dof_names); kp = JSON.parse(meta.kp); kd = JSON.parse(meta.kd)
    } catch {
      throw new Error(`${name} lacks the dof_names/kp/kd metadata the holosoma preset reads`)
    }
    if (names.length !== 29 || kp.length !== 29 || kd.length !== 29) throw new Error(`${name}: expected 29 joints and gains`)
    const width = HOLOSOMA.terms.reduce((s, t) => s + t[1], 0)
    if (g.inputWidth > 0 && g.inputWidth !== width) throw new Error(`${name} takes ${g.inputWidth} inputs, the preset layout is ${width}`)
    this.idx = jointIndex(desc, names, name)
    this.gains = { kp, kd }
  }
  private stepClock(period: number) {
    const dt = 2 * Math.PI / ((1 / period) * HOLOSOMA.gaitPeriod)
    // numpy fmod keeps the sign of the dividend, as JS % does
    this.phase = this.phase.map((p) => ((p + dt + Math.PI) % (2 * Math.PI)) - Math.PI)
    const still = Math.hypot(this.cmd.vx, this.cmd.vy) < HOLOSOMA.standEps && Math.abs(this.cmd.wz) < HOLOSOMA.standEps
    if (still) { this.phase = [Math.PI, Math.PI]; this.standing = true } else if (this.standing) { this.phase = [0, Math.PI]; this.standing = false }
  }
  observation(o: PolicyObs): Float32Array {
    const { quat, ang } = needTwist(o, this.name)
    this.stepClock(o.period)
    const q = this.idx.map((i) => o.q[i]), dq = this.idx.map((i) => o.qd[i])
    const blocks: Record<string, number[]> = {
      actions: Array.from(this.last),
      base_ang_vel: ang.map((x) => x * HOLOSOMA.scales.base_ang_vel),
      command_ang_vel: [this.cmd.wz],
      command_lin_vel: [this.cmd.vx, this.cmd.vy],
      cos_phase: this.phase.map(Math.cos),
      dof_pos: q.map((x, i) => x - HOLOSOMA.defaultPose[i]),
      dof_vel: dq.map((x) => x * HOLOSOMA.scales.dof_vel),
      projected_gravity: projectedGravity(quat),
      sin_phase: this.phase.map(Math.sin),
    }
    return Float32Array.from(HOLOSOMA.terms.flatMap(([t]) => blocks[t]))
  }
  async act(o: PolicyObs) {
    const raw = await this.g.run(this.observation(o))
    const out = new Float64Array(this.desc.joints.length).fill(NaN)
    for (let k = 0; k < 29; k++) {
      const a = Math.min(HOLOSOMA.actionClip, Math.max(-HOLOSOMA.actionClip, raw[k]))
      this.last[k] = a
      out[this.idx[k]] = HOLOSOMA.defaultPose[k] + HOLOSOMA.actionScale * a
    }
    return out
  }
  close() { this.g.close?.() }
}

/** The reference's MicroduckPolicy: base twist, gravity, q − default, q̇, last action, command. */
export class Microduck implements OpenPolicy {
  private idx: number[]
  private dflt: number[]
  private scale: number
  private last: Float64Array
  private command: number[]
  readonly name: string
  private g: Graph
  private desc: RobotDesc
  constructor(name: string, g: Graph, meta: Record<string, string>, desc: RobotDesc, cmd: { vx: number, vy: number, wz: number }) {
    this.name = name; this.g = g; this.desc = desc
    if (!meta.joint_names || !meta.default_joint_pos) throw new Error(`${name} has no joint_names/default_joint_pos metadata: not a microduck export`)
    const names = meta.joint_names.split(',').map((s) => s.trim())
    this.dflt = meta.default_joint_pos.split(',').map(Number)
    if (this.dflt.length !== names.length) throw new Error(`${name}: ${this.dflt.length} default angles for ${names.length} joints`)
    this.scale = Number(meta.action_scale ?? '1')
    this.idx = jointIndex(desc, names, name)
    const n = names.length
    const declared = g.inputWidth > 0 ? g.inputWidth - (6 + 3 * n) : -1
    const width = declared > 0 ? declared : (meta.command_names ?? 'twist').split(',').reduce((s, c) => s + (MICRODUCK_COMMAND_WIDTHS[c.trim()] ?? 0), 0)
    this.command = new Array(width).fill(0)
    this.command[0] = cmd.vx; this.command[1] = cmd.vy; this.command[2] = cmd.wz
    this.last = new Float64Array(n)
  }
  observation(o: PolicyObs): Float32Array {
    const { quat, ang } = needTwist(o, this.name)
    const q = this.idx.map((i, k) => o.q[i] - this.dflt[k]), dq = this.idx.map((i) => o.qd[i])
    return Float32Array.from([...ang, ...projectedGravity(quat), ...q, ...dq, ...this.last, ...this.command])
  }
  async act(o: PolicyObs) {
    const a = await this.g.run(this.observation(o))
    const out = new Float64Array(this.desc.joints.length).fill(NaN)
    this.idx.forEach((i, k) => { this.last[k] = a[k]; out[i] = this.dflt[k] + a[k] * this.scale })
    return out
  }
  close() { this.g.close?.() }
}

/**
 * remote("https://…"): a policy server. Each tick POSTs (or sends over the WebSocket) one JSON observation
 *   {"robot": id, "joints": [names], "q": [rad], "qd": [rad/s], "t": s, "hz": n, "base": {"quat": [w,x,y,z], "ang": [rad/s]} | null}
 * and reads {"action": [rad per joint, null = not driven]} or {"targets": {"<joint>": rad}} or {"hold": true}.
 * Its actions are checked by the gate like an agent's (refused, never clipped): the bytes are a stranger's.
 */
export class RemotePolicy implements OpenPolicy {
  readonly name: string
  private ws?: { send(s: string): void, close(): void }
  private replies: ((s: string) => void)[] = []
  private url: string
  private desc: RobotDesc
  private host: PolicyHost
  constructor(url: string, desc: RobotDesc, host: PolicyHost) {
    this.url = url; this.desc = desc; this.host = host
    this.name = `remote(${url})`
  }
  private async send(body: string, headers?: Record<string, string>): Promise<string> {
    if (/^wss?:/.test(this.url)) {
      if (!this.ws) {
        const WS = (globalThis as any).WebSocket
        if (!WS) throw new Error(`${this.name}: this host has no WebSocket client`)
        const ws = new WS(this.url)
        await new Promise<void>((res, rej) => { ws.onopen = () => res(); ws.onerror = () => rej(new Error(`${this.name}: could not connect`)) })
        ws.onmessage = (m: any) => this.replies.shift()?.(String(m.data))
        ws.onclose = () => { for (const r of this.replies.splice(0)) r('{"error":"the policy server closed the connection"}') }
        this.ws = ws
      }
      const reply = new Promise<string>((r) => this.replies.push(r))
      this.ws!.send(body)
      return reply
    }
    if (this.host.post) return this.host.post(this.url, body, headers)
    const r = await fetch(this.url, { method: 'POST', headers: { 'content-type': 'application/json', ...headers }, body })
    const text = await r.text()
    if (!r.ok) throw new Error(`${this.name}: HTTP ${r.status} ${text.slice(0, 200)}`)
    return text
  }
  /** host:port, for the CLIENT span of each call (server.address) */
  get address(): string { try { return new URL(this.url).host } catch { return this.url } }
  async act(o: PolicyObs, headers?: Record<string, string>) {
    const body = JSON.stringify({ robot: this.desc.id, joints: this.desc.joints.map((j) => j.name), q: Array.from(o.q), qd: Array.from(o.qd), t: o.t, hz: 1 / o.period, base: o.base ?? null })
    let m: any
    const text = await this.send(body, headers)
    try { m = JSON.parse(text) } catch { throw new Error(`${this.name} answered something that is not JSON: ${text.slice(0, 120)}`) }
    if (m?.error) throw new Error(`${this.name}: ${m.error}`)
    if (m?.hold === true) return null
    const out = new Float64Array(this.desc.joints.length).fill(NaN)
    if (Array.isArray(m?.action)) {
      if (m.action.length !== out.length) throw new Error(`${this.name} answered ${m.action.length} actions for ${out.length} joints`)
      m.action.forEach((x: unknown, i: number) => { if (x !== null) { if (typeof x !== 'number') throw new Error(`${this.name}: action ${i} is not a number`); out[i] = x } })
      return out
    }
    if (m?.targets && typeof m.targets === 'object') {
      for (const [k, x] of Object.entries(m.targets)) {
        const i = this.desc.joints.findIndex((j) => j.name === k)
        if (i < 0) throw new Error(`${this.name} names joint '${k}', which ${this.desc.id} does not have`)
        if (typeof x !== 'number') throw new Error(`${this.name}: target '${k}' is not a number`)
        out[i] = x
      }
      return out
    }
    throw new Error(`${this.name} answered neither {"action": [...]}, {"targets": {...}} nor {"hold": true}`)
  }
  close() { this.ws?.close() }
}

/** Robots a preset drives may be named by alias; the requirement check the checker runs at compile time. */
export function presetFits(p: Preset, desc: RobotDesc): string | undefined {
  if (!p.robots.includes(desc.id)) return `the ${p.name} preset drives ${p.robots.join(', ')}, not ${desc.id}`
  return undefined
}

/** Open a policy for one robot (desc) in one world (undefined = the built-in kinematic world); onnx/hub graphs carry their SHA-256. */
export async function openPolicy(host: PolicyHost, kind: PolicyKind, spec: string, dynamic: boolean, desc: RobotDesc, world: World | undefined): Promise<OpenPolicy> {
  let bytes: Uint8Array | undefined
  const p = await openPolicyOf(host, kind, spec, dynamic, desc, world, (b) => { bytes = b })
  if (bytes) p.sha256 = await sha256hex(bytes)
  return p
}
async function openPolicyOf(host: PolicyHost, kind: PolicyKind, spec: string, dynamic: boolean, desc: RobotDesc, world: World | undefined, loaded: (b: Uint8Array) => void): Promise<OpenPolicy> {
  const form = parseSpec(kind, spec)
  if ('error' in form) throw new Error(form.error)
  if (form.k === 'remote') return new RemotePolicy(form.url, desc, host)
  // LeRobot remote inference: strands_robots' Policy(spec) (its ZenohPolicy, LeRobot's own client) in the py world's process
  if (form.k === 'lerobot') {
    const py = world as (World & { openPolicy?: (spec: string, revision: string | undefined, o: { cameras?: string[] }) => Promise<OpenPolicy> }) | undefined
    if (!py || py.name !== 'py' || !py.openPolicy) throw new Error(`lerobot("${spec}") runs through strands_robots and LeRobot's own client: declare the robot with { world: py }`)
    return py.openPolicy(form.spec, undefined, { cameras: form.cameras })
  }
  if (form.k === 'cosmos') return CosmosPolicy.open(form.spec, desc, world, { env: host.env ?? (() => undefined), WebSocket: host.cosmosWebSocket })
  if (form.k === 'agidiy') {
    // an hf: checkpoint named at run time is checked like hub(): TIN_POLICY_REPOS
    const hf = /^hf:([^@?]+)/.exec(form.spec)
    if (dynamic && hf) refuseUnlisted(hf[1], host.env?.(POLICY_REPOS_ENV))
    return AgiDiyPolicy.open(form.spec, desc, world, { env: host.env ?? (() => undefined), ...host.agidiy })
  }
  const loader = async () => {
    if (!host.loadGraph) throw new Error('ONNX policies need onnxruntime, which this host does not load')
    return host.loadGraph()
  }
  if (form.k === 'preset') {
    const p = form.preset
    const why = presetFits(p, desc)
    if (why) throw new Error(why)
    const file = p.files[String(p.name === 'holosoma' ? form.args.algorithm : form.args.skill)]
    const load = await loader()
    const bytes = await hubFile(host, p.repo, p.revision, file, p.sha256[file])
    const meta = onnxMetadata(bytes)
    loaded(bytes)
    const g = await load(bytes)
    const cmd = { vx: Number(form.args.vx), vy: Number(form.args.vy), wz: Number(form.args.wz) }
    const name = `onnx("${spec}")`
    const pol = p.name === 'holosoma' ? new Holosoma(name, g, meta, desc, cmd) : new Microduck(name, g, meta, desc, cmd)
    if (pol instanceof Holosoma) {
      // the PD gains the checkpoint was trained with, installed once before step one (the reference's policy.gains)
      if (!world?.setGains) throw new Error(`${name} needs its trained PD gains installed, which only a physics world can do: declare the robot with { world: mujoco }`)
      const kp = new Float64Array(desc.joints.length).fill(NaN), kd = new Float64Array(desc.joints.length).fill(NaN)
      ;(pol as any).idx.forEach((i: number, k: number) => { kp[i] = pol.gains.kp[k]; kd[i] = pol.gains.kd[k] })
      world.setGains(0, kp, kd)
    }
    return pol
  }
  if (form.k === 'file') {
    if (!host.readFile) throw new Error(`onnx("${spec}"): this host cannot read files (in the playground use a preset)`)
    const bytes = await host.readFile(form.path, dynamic)
    return new PlainOnnx(`onnx("${spec}")`, await (await loader())((loaded(bytes), bytes)), desc.joints.length)
  }
  // hub
  for (const p of PRESETS) {
    // a preset's repo is pinned in Tin: a hub() naming it is allowed and checked against the pins
    if (p.repo === form.repo && (!form.revision || form.revision === p.revision) && form.file && p.sha256[form.file]) {
      const bytes = await hubFile(host, p.repo, p.revision, form.file, p.sha256[form.file])
      return new PlainOnnx(`hub("${spec}")`, await (await loader())((loaded(bytes), bytes)), desc.joints.length)
    }
  }
  if (dynamic) refuseUnlisted(form.repo, host.env?.(POLICY_REPOS_ENV))
  const { commit, files } = await hubListing(host, form.repo, form.revision)
  const onnx = files.filter((f) => /\.onnx$/i.test(f.path))
  const pick = form.file ? files.find((f) => f.path === form.file) : onnx.length === 1 ? onnx[0] : undefined
  if (pick) {
    if (!/\.onnx$/i.test(pick.path)) throw new Error(`hub("${spec}"): '${pick.path}' is not an .onnx file`)
    if (!pick.sha256) throw new Error(`hub("${spec}"): the Hub has no SHA-256 for '${pick.path}' (not an LFS file), so its bytes cannot be checked`)
    const bytes = await hubFile(host, form.repo, commit, pick.path, pick.sha256)
    return new PlainOnnx(`hub("${form.repo}@${commit.slice(0, 12)}/${pick.path}")`, await (await loader())((loaded(bytes), bytes)), desc.joints.length)
  }
  if (onnx.length > 1) throw new Error(`hub("${spec}"): the repo has ${onnx.length} ONNX files (${onnx.map((f) => f.path).join(', ')}): name one, e.g. hub("${form.repo}/${onnx[0].path}")`)
  if (files.some((f) => f.path === 'config.json') && files.some((f) => /\.safetensors$/.test(f.path))) {
    const how = `declare the robot with { world: py } under tin run, with strands_robots and LeRobot installed (pip install 'strands-robots[lerobot]', Python 3.12)`
    if (!host.lerobot) throw new Error(`hub("${spec}") is a LeRobot (PyTorch) checkpoint, which runs only through the Python bridge: ${how}`)
    return host.lerobot(form.repo, commit, { task: form.task, cameras: form.cameras }, desc, world)
  }
  throw new Error(`hub("${spec}"): the repo at ${commit.slice(0, 12)} has neither an .onnx file nor a LeRobot checkpoint (config.json + .safetensors)`)
}

/** The policy table behind the policy_* host imports (src/host.ts): open by handle, inputs set per value, act, read back. */
/** Telemetry for the table: the tracer and the span the calling Tin code is in (a robot.window during a run). */
export type PolicyTel = () => { tracer: Tracer, parent: Span } | undefined
/** remote() calls kept as CLIENT spans per second of run time; slower ones (over one period) are always kept. */
const REMOTE_SPANS_PER_SECOND = 8

export class PolicyTable {
  private next = 1
  private open = new Map<number, { p: OpenPolicy, desc: RobotDesc, q: Float64Array, qd: Float64Array, out: Float64Array, sec: number, kept: number }>()
  /** telemetry hook (src/runtime.ts); undefined or answering undefined = off */
  tel?: PolicyTel
  error = ''
  private host: PolicyHost | undefined
  private world: (h: number) => World | undefined
  private robots: RobotDesc[]
  constructor(host: PolicyHost | undefined, world: (h: number) => World | undefined, robots: RobotDesc[]) {
    this.host = host; this.world = world; this.robots = robots
  }

  async openPolicy(kindSpec: string, model: string, w: number): Promise<number> {
    try {
      const at = kindSpec.indexOf(':')
      const kindDyn = kindSpec.slice(0, at), spec = kindSpec.slice(at + 1)
      const dynamic = kindDyn.endsWith('?')
      const kind = kindDyn.replace('?', '') as PolicyKind
      const desc = this.robots.find((r) => r.id === model || r.aliases.includes(model))
      if (!desc) throw new Error(`no robot '${model}' in the registry`)
      if (!this.host) throw new Error(`${kind}() policies are not available on this host`)
      const p = await openPolicy(this.host, kind, spec, dynamic, desc, w ? this.world(w) : undefined)
      const n = desc.joints.length
      const h = this.next++
      this.open.set(h, { p, desc, q: new Float64Array(n), qd: new Float64Array(n), out: new Float64Array(n), sec: -1, kept: 0 })
      // the span open is robot.policy.open (src/robot-prelude.ts): what was loaded
      const t = this.tel?.()
      if (t) { t.parent.set('tin.robot.policy.name', p.name); if (p.sha256) t.parent.set('tin.robot.policy.sha256', p.sha256) }
      this.error = ''
      return h
    } catch (e: any) {
      this.error = String(e?.message ?? e)
      return 0
    }
  }
  private get(h: number) {
    const o = this.open.get(h)
    if (!o) throw new Error(`policy handle ${h} is not open`)
    return o
  }
  /** i < n: joint i's position (rad); n ≤ i < 2n: joint i − n's velocity (rad/s) */
  set(h: number, i: number, x: number) {
    const o = this.get(h), n = o.q.length
    if (i < n) o.q[i] = x
    else o.qd[i - n] = x
  }
  /** → the number of joints (targets ready), 0 = hold this tick, −1 = failed (error says why) */
  async act(h: number, w: number, period: number, t: number): Promise<number> {
    try {
      const o = this.get(h)
      const world = w ? this.world(w) : undefined
      const b = world?.base?.(0), ang = world?.twist?.(0)
      const base = b && ang ? { quat: b.quat, ang } : undefined
      // a remote() call is a CLIENT span that carries traceparent to the policy server
      const tel = o.p instanceof RemotePolicy ? this.tel?.() : undefined
      const sp = tel?.tracer.start(`POST ${(o.p as RemotePolicy).address}`, { parent: tel.parent, kind: SpanKind.CLIENT, attrs: { 'server.address': (o.p as RemotePolicy).address, 'tin.robot.t': t } })
      let out: Float64Array | null
      try {
        out = await o.p.act({ q: o.q, qd: o.qd, period, t, base }, sp ? { traceparent: sp.traceparent() } : undefined)
      } catch (e) {
        sp?.fail(e).finish()
        throw e
      }
      if (sp) {
        const sec = Math.floor(t)
        if (sec !== o.sec) { o.sec = sec; o.kept = 0 }
        // kept: the first few per second and every slow one; the rest are never ended, so never exported
        if (o.kept++ < REMOTE_SPANS_PER_SECOND || Number(tel!.tracer.now() - sp.start) / 1e9 > period) sp.finish()
      }
      this.host?.trace?.({ policy: o.p.name, t, period, q: Array.from(o.q), qd: Array.from(o.qd), base: base ?? null, action: out ? Array.from(out, (x) => (Number.isNaN(x) ? null : x)) : null })
      if (!out) return 0
      for (const x of out) if (!Number.isNaN(x) && !Number.isFinite(x)) throw new Error(`${o.p.name} answered a non-finite action`)
      o.out = out
      return out.length
    } catch (e: any) {
      this.error = String(e?.message ?? e)
      return -1
    }
  }
  out(h: number, i: number) { return this.get(h).out[i] }
  name(h: number) { return this.get(h).p.name }
  close(h: number) {
    this.open.get(h)?.p.close?.()
    this.open.delete(h)
  }
  closeAll() { for (const h of [...this.open.keys()]) this.close(h) }
}
