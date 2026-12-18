// A robot of this program served as a strands-robots device: `robot Arm = so101 { mesh: "lab/arm1" }` (the device
// side of strands_robots/mesh/serve.py, for any MeshHost: memMesh in tests, the Zenoh host under tin run). Browser-safe.
//
// Decisions:
// - The host answers what needs no program, at once: the record (manifest), describe, observe (from the last state the
//   program published), lockout and estop. A stop is never refused, never waits on the program: it latches here
//   (onEstop: the robot's world holds from its next step), goes out as the device's estop event, and is then told to
//   the program, whose own latch takes over.
// - Every other rpc is the program's: act, hold, stop, resume, skill and skill_status wait in take() and are answered
//   through the robot's own gate (src/robot-prelude.ts ROBOT_MOUNT_PRELUDE), which refuses what it would clip for the
//   program's own code. A request the program does not answer in time is refused for it.
// - A real body on a mesh that cannot prove who asks (no mesh identity, not TIN_MESH_TRUSTED=1) is served observe-only,
//   as strands-robots does: its writes are refused by name before the program hears of them.
// - Errors travel as "Type: message" (strands' {type, message}), the message verbatim.

/** The rpcs a mounted device answers, and the arguments each takes (strands_robots/mesh/serve.py ARGS). */
export const DEVICE_ARGS: Record<string, readonly string[]> = {
  describe: [],
  observe: ['images'],
  act: ['action', 'steps', 'seconds', 'by'],
  hold: ['by'],
  stop: ['by'],
  estop: ['by', 'epoch'],
  resume: ['approved_by', 'assertion'],
  lockout: [],
  skill: ['name', 'seconds', 'instruction', 'by'],
  skill_status: [],
}
export const DEVICE_RPCS = Object.keys(DEVICE_ARGS)
/** The rpcs that move a body: an observe-only device refuses them by name. */
const WRITES = ['act', 'hold', 'skill', 'resume']
export const DEVICE_EVENTS = ['state', 'fault', 'estop', 'run.started', 'run.stopped']

export class DeviceError extends Error {
  readonly type: string
  constructor(type: string, message: string) { super(message); this.type = type }
}
/** "Type: message" (the program's refusals) as a DeviceError. */
export function deviceError(text: string): DeviceError {
  const m = /^([A-Za-z_][A-Za-z0-9_]*): ([\s\S]*)$/.exec(text)
  return m ? new DeviceError(m[1], m[2]) : new DeviceError('RequestRefused', text)
}

/** Does strands selector `sel` ("device(*)", "device(k:v,…)" or a bare id) pick this device? */
export function selects(sel: string, facts: Record<string, string>): boolean {
  const text = (sel || '').trim()
  if (/^[A-Za-z0-9_.:-]+$/.test(text) && !text.startsWith('device(')) return facts.id === text
  const m = /^device\((.*)\)$/.exec(text)
  if (!m) return false
  const body = m[1].trim()
  if (body === '*') return true
  return body.split(',').every((part) => {
    const [k, ...v] = part.trim().split(':')
    return v.length > 0 && facts[k] === v.join(':')
  })
}

export interface DeviceHooks {
  /** a real body: writes on an unproven mesh are refused (observeOnly says why, null when they are not) */
  observeOnly: string | null
  /** an e-stop arrived: latch the body now */
  onEstop(by: string): void
  /** publish a state sample ("state") or an event on the device's keys */
  publish(name: string, payload: unknown): void
}

/** One mounted device: its record, its latch, the program's queue of requests and their answers. */
export class MountedDevice {
  readonly tenant: string
  readonly device: string
  readonly record: any
  private hooks: DeviceHooks
  private queue: string[] = []
  private wake: (() => void) | null = null
  private waiting = new Map<string, { resolve: (v: unknown) => void; reject: (e: Error) => void; late: ReturnType<typeof setTimeout> }>()
  private turns = 0
  /** the last state sample the program published */
  state: Record<string, unknown> | null = null
  lockout: { engaged: boolean; by: string | null; at: number | null } = { engaged: false, by: null, at: null }
  constructor(tenant: string, device: string, record: any, hooks: DeviceHooks) {
    this.tenant = tenant
    this.device = device
    this.record = record
    this.hooks = hooks
  }
  get facts(): Record<string, string> { return { ...(this.record?.labels ?? {}), id: this.device, type: String(this.record?.device_type ?? ''), tenant: this.tenant } }
  private joints(): string[] { return (this.record?.manifest?.joints ?? []).map((j: any) => String(j?.name)) }

  /** One rpc: its result, or a DeviceError the caller gets as {type, message}. `answerMs`: how long the program has. */
  async call(name: string, args: Record<string, unknown>, answerMs: number, peer = ''): Promise<unknown> {
    const allowed = DEVICE_ARGS[name]
    if (!allowed) throw new DeviceError('LookupError', `${this.device} has no rpc '${name}' over the mesh; known: ${DEVICE_RPCS.join(', ')}`)
    if (args === null || typeof args !== 'object' || Array.isArray(args)) throw new DeviceError('TypeError', `${this.device}.${name} takes its arguments as a map`)
    const extra = Object.keys(args).filter((k) => !allowed.includes(k)).sort()
    if (extra.length) throw new DeviceError('TypeError', `${this.device}.${name} takes ${allowed.length ? allowed.join(', ') : 'no arguments'}, not ${extra.join(', ')}`)
    const by = typeof args.by === 'string' ? args.by : typeof args.approved_by === 'string' ? args.approved_by : ''
    if (name === 'describe') return { ...this.record?.manifest, estop: this.lockout.engaged }
    if (name === 'observe') return this.observation()
    if (name === 'lockout') return { ...this.lockout }
    if (name === 'estop') { this.estop(by); return null }
    if (this.hooks.observeOnly && WRITES.includes(name)) throw new DeviceError('RequestRefused', `${this.device} is served observe-only (${this.hooks.observeOnly}); ${name} is refused`)
    const turn = (++this.turns).toString(16).padStart(8, '0')
    return new Promise((resolve, reject) => {
      const late = setTimeout(() => {
        if (!this.waiting.delete(turn)) return
        const at = this.queue.findIndex((q) => JSON.parse(q).turn === turn)
        if (at >= 0) this.queue.splice(at, 1)
        reject(new DeviceError('TimeoutError', `${this.device}'s program did not answer ${name} within ${answerMs} ms (it answers moves while it serves: arm.serve())`))
      }, answerMs)
      ;(late as any).unref?.()
      this.waiting.set(turn, { resolve, reject, late })
      this.queue.push(JSON.stringify({ turn, name, args, by, peer }))
      this.wake?.()
    })
  }

  /** Latch now, say so on the mesh, then tell the program (a turn of "" needs no answer). Never refused. */
  estop(by: string) {
    const first = !this.lockout.engaged
    if (first) this.lockout = { engaged: true, by: by || null, at: Date.now() / 1000 }
    this.hooks.onEstop(by)
    if (first) this.hooks.publish('estop', { device_id: this.device, engaged: true, by: by || null })
    this.queue.unshift(JSON.stringify({ turn: '', name: 'estop', args: { by }, by, peer: '' }))
    this.wake?.()
  }

  /** The next request for the program as {turn, name, args, by, peer} JSON, or null when none came in time. */
  async take(timeoutMs: number): Promise<string | null> {
    if (!this.queue.length && timeoutMs > 0) {
      await new Promise<void>((done) => {
        const t = setTimeout(() => { this.wake = null; done() }, timeoutMs)
        this.wake = () => { clearTimeout(t); this.wake = null; done() }
      })
    }
    return this.queue.shift() ?? null
  }

  /** The program's answer: the result's JSON (ok), or "Type: message" (refused). */
  answer(turn: string, text: string, ok: boolean) {
    if (turn === '') return
    const w = this.waiting.get(turn)
    if (!w) throw new Error(`mesh: no open request ${turn}`)
    this.waiting.delete(turn)
    clearTimeout(w.late)
    if (ok) w.resolve(JSON.parse(text))
    else w.reject(deviceError(text))
  }

  /** What the program publishes: its state (kept, for observe) and its events (an estop it pressed or released moves
   *  the latch here too). */
  emit(name: string, payload: any) {
    if (name === 'state') this.state = payload
    if (name === 'estop' && payload && typeof payload === 'object') {
      if (payload.engaged === false) this.lockout = { engaged: false, by: null, at: null }
      else if (!this.lockout.engaged) this.lockout = { engaged: true, by: payload.by ?? null, at: Date.now() / 1000 }
    }
    this.hooks.publish(name, payload)
  }

  /** observe's reply (strands' observation_to_dict), from the last state sample. */
  observation() {
    const s: any = this.state ?? {}
    const names = this.joints()
    const num = (v: unknown) => (typeof v === 'number' && Number.isFinite(v) ? v : 0)
    return {
      t: num(s.t),
      names,
      positions: names.map((n) => num(s[`${n}.pos`])),
      velocities: names.map((n) => num(s[`${n}.vel`])),
      efforts: names.map(() => null),
      pose: null,
    }
  }

  /** Refuse whatever still waits (the program ended or the device was withdrawn). */
  close() {
    for (const [, w] of this.waiting) { clearTimeout(w.late); w.reject(new DeviceError('RequestRefused', `${this.device} is no longer served`)) }
    this.waiting.clear()
  }
}
