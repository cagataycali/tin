// The Feetech arm driver: radians <-> servo counts through a LeRobot calibration, a speed cap on every write, torque,
// hold. A port of strands-labs/robots strands_robots/robot/drivers/{feetech/driver.py, feetech/readout.py,
// calibration.py, slew.py} (f719072), same rules and same messages where they apply. Synchronous, like the bus.
import { decodeSm, FeetechBus, REG_GOAL_POSITION, REG_PRESENT_POSITION, RESOLUTION, word } from './robot-feetech-bus.ts'

export type JointCalibration = { id: number, drive_mode: number, homing_offset: number, range_min: number, range_max: number }
export type Calibration = Record<string, JointCalibration>

/** A calibration in LeRobot's JSON format (what lerobot-calibrate writes), checked like the reference checks it. */
export function parseCalibration(data: unknown, source: string, limits: Map<string, [number, number]>): Calibration {
  if (!data || typeof data !== 'object') throw new Error(`calibration ${source}: not a JSON object of joints`)
  const out: Calibration = {}
  for (const [name, jc] of Object.entries(data as Record<string, Record<string, unknown>>)) {
    const c = Object.fromEntries(['id', 'drive_mode', 'homing_offset', 'range_min', 'range_max'].map((k) => {
      const v = Number(jc?.[k])
      if (!Number.isInteger(v)) throw new Error(`calibration ${source}: joint '${name}' has no integer ${k}`)
      return [k, v]
    })) as JointCalibration
    if (!(c.range_min < c.range_max)) throw new Error(`motor ${c.id}: range_min=${c.range_min} must be < range_max=${c.range_max} (re-run lerobot-calibrate: the joint was not swept)`)
    const bad = ([['range_min', c.range_min, 0, RESOLUTION - 1], ['range_max', c.range_max, 0, RESOLUTION - 1], ['homing_offset', c.homing_offset, -2047, 2047], ['drive_mode', c.drive_mode, 0, 1]] as const)
      .filter(([, v, lo, hi]) => !(lo <= v && v <= hi)).map(([f, v, lo, hi]) => `${f}=${v} (allowed ${lo}..${hi})`)
    if (bad.length) throw new Error(`calibration ${source}: joint '${name}' has ${bad.join(', ')}; this is not a calibration of this arm. Re-run lerobot-calibrate, or point calibration: at a file you trust`)
    // a span wider than the limits would put a goal inside them past the joint's end stop
    const [lo, hi] = limits.get(name) ?? [-Math.PI, Math.PI]
    const scale = (c.range_max - c.range_min) / ((hi - lo) * RESOLUTION / (2 * Math.PI))
    if (scale > 1.5) throw new Error(`calibration ${source}: joint '${name}' spans ${c.range_min}..${c.range_max} counts, ${scale.toFixed(2)}x what its limits ${lo.toFixed(3)}..${hi.toFixed(3)} rad take on the servo (at most 1.5x): this is not a calibration of this joint. Re-run lerobot-calibrate`)
    out[name] = c
  }
  return out
}

/** rad/s: a trained chunk moves slower, an STS3215 can move ~5 rad/s */
export const MAX_SPEED = 2.0
const DT_MIN = 1 / 200, DT_MAX = 0.5

/** A joint speed cap on a real body's writes: a far goal becomes a ramp (slew.py). */
export class Slew {
  readonly maxSpeed: number | null
  private now: () => number
  private goal: Float64Array | null = null
  private seenQ: Float64Array | null = null
  private t: number | null = null
  count = 0
  constructor(maxSpeed: number | null = MAX_SPEED, now: () => number = () => performance.now() / 1000) {
    if (maxSpeed !== null && !(maxSpeed > 0)) throw new Error(`max_speed must be > 0 rad/s or None (no cap), got ${maxSpeed}`)
    this.maxSpeed = maxSpeed
    this.now = now
  }
  seen(q: Float64Array) {
    this.seenQ = Float64Array.from(q)
    if (this.goal === null) this.t = this.now()
  }
  release() { this.goal = this.seenQ = this.t = null }
  /** a hold: the goal IS the anchor (the measured pose), however far the last goal was */
  reset(anchor: Float64Array) {
    this.goal = Float64Array.from(anchor)
    this.t = this.now()
  }
  apply(targets: Float64Array, read: () => void): Float64Array {
    let t = Float64Array.from(targets)
    if (this.maxSpeed !== null && this.goal === null && this.seenQ === null) read()
    const now = this.now()
    const anchor = this.goal ?? this.seenQ
    if (this.maxSpeed !== null && anchor !== null) {
      const dt = this.t === null ? DT_MAX : Math.min(DT_MAX, Math.max(DT_MIN, now - this.t))
      const lim = this.maxSpeed * dt
      let capped = false
      t = t.map((x, i) => {
        const d = x - anchor[i]
        if (Math.abs(d) > lim + 1e-12) capped = true
        return anchor[i] + Math.min(lim, Math.max(-lim, d))
      })
      if (capped) this.count++
    }
    this.goal = Float64Array.from(t)
    this.t = now
    return t
  }
}

/** round half to even, as Python's round() */
export function roundHalfEven(x: number): number {
  const r = Math.round(x)
  return Math.abs(x % 1) === 0.5 && r % 2 !== 0 ? r - 1 : r
}

export type DriverOptions = { calibration?: Calibration, maxSpeed?: number | null, readMotion?: boolean, retries?: number, now?: () => number }

/** A hardware body for an SO-10x arm: joint values are radians, mapped through the calibration. */
export class FeetechDriver {
  readonly names: string[]
  readonly ids: number[]
  readonly bus: FeetechBus
  readonly slew: Slew
  readonly calibration?: Calibration
  private limits: Map<string, [number, number]>
  private readMotion: boolean
  private retries: number
  torqueOn = false
  constructor(bus: FeetechBus, joints: { name: string, lo: number, hi: number }[], opts: DriverOptions = {}) {
    this.bus = bus
    this.names = joints.map((j) => j.name)
    this.ids = joints.map((_, i) => i + 1)
    this.limits = new Map(joints.map((j) => [j.name, [j.lo, j.hi]]))
    this.calibration = opts.calibration
    this.slew = new Slew(opts.maxSpeed === undefined ? MAX_SPEED : opts.maxSpeed, opts.now)
    this.readMotion = !!opts.readMotion
    this.retries = opts.retries ?? 2 // LeRobot's SO follower default (huggingface/lerobot#4207)
    const missing = this.ids.filter((i) => !bus.ping(i))
    if (missing.length) throw new Error(`no reply from servo id(s) [${missing.join(', ')}] on ${bus.port}`)
  }

  /** (count_min, count_max, rad_lo, rad_hi, reversed) for a joint, or the uncalibrated full turn */
  span(name: string): [number, number, number, number, boolean] {
    const [lo, hi] = this.limits.get(name) ?? [-Math.PI, Math.PI]
    const c = this.calibration?.[name]
    if (c) return [c.range_min, c.range_max, lo, hi, !!c.drive_mode]
    return [0, RESOLUTION, -Math.PI, Math.PI, false] // 2048 counts = 0 rad, like lerobot DEGREES mode
  }
  countsToRad(name: string, counts: number): number {
    const [cmin, cmax, lo, hi, rev] = this.span(name)
    let f = (counts - cmin) / (cmax - cmin)
    if (rev) f = 1 - f
    return lo + f * (hi - lo)
  }
  radToCounts(name: string, rad: number): number {
    if (!Number.isFinite(rad)) throw new Error(`${name}: non-finite goal ${rad}`)
    const [cmin, cmax, lo, hi, rev] = this.span(name)
    let f = hi !== lo ? (rad - lo) / (hi - lo) : 0
    f = Math.min(1, Math.max(0, rev ? 1 - f : f))
    return roundHalfEven(cmin + f * (cmax - cmin)) // Python's round(), as the reference rounds
  }

  /** positions (rad), and with readMotion velocity (rad/s) and load (fraction of max torque); else NaN */
  read(): { q: Float64Array, qd: Float64Array, load: Float64Array } {
    const raw = this.bus.syncRead(REG_PRESENT_POSITION, this.readMotion ? 6 : 2, this.ids, this.retries)
    const q = new Float64Array(this.names.length)
    const qd = new Float64Array(this.names.length).fill(NaN)
    const load = new Float64Array(this.names.length).fill(NaN)
    this.names.forEach((n, i) => {
      const r = raw.get(this.ids[i])!
      q[i] = this.countsToRad(n, decodeSm(r.subarray(0, 2), 15))
      if (r.length >= 6) {
        const [cmin, cmax, lo, hi, rev] = this.span(n)
        qd[i] = decodeSm(r.subarray(2, 4), 15) * (hi - lo) / (cmax - cmin) * (rev ? -1 : 1)
        load[i] = decodeSm(r.subarray(4, 6), 10) / 1000
      }
    })
    this.slew.seen(q)
    return { q, qd, load }
  }

  /** every goal computed (a non-finite target refused) BEFORE torque comes on, so a refused write stays limp */
  write(targets: Float64Array): void {
    if (!targets.every(Number.isFinite)) throw new Error(`non-finite goal [${Array.from(targets).join(', ')}]`)
    const t = this.slew.apply(targets, () => this.read())
    const goals: [number, number[]][] = this.names.map((n, i) => [this.ids[i], word(this.radToCounts(n, t[i]))])
    if (!this.torqueOn) {
      this.bus.torque(this.ids, true)
      this.torqueOn = true
    }
    this.bus.syncWrite(REG_GOAL_POSITION, 2, goals)
  }

  /** Goal_Position := Present_Position under torque: the measured pose, never speed-capped */
  hold(): Float64Array {
    const q = this.read().q
    this.slew.reset(q)
    this.write(q)
    return q
  }
  /** the fastest stop that does not drop the arm: a hold if torque is on; a limp arm is left limp */
  estop() { if (this.torqueOn) this.hold() }
  torque(on: boolean) {
    this.bus.torque(this.ids, on)
    this.torqueOn = on
    if (!on) this.slew.release()
  }
  /** holds a torqued arm (never drops it); the port closes anyway */
  close() {
    try {
      if (this.torqueOn) this.hold()
    } finally {
      this.bus.close()
    }
  }
}
