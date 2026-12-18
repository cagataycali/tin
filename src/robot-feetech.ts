// The Feetech world (`robot Arm = so101 { world: feetech, port: "/dev/tty.usbmodem…" }`): a real SO-101 (STS3215
// servos on a half-duplex bus), or `port: "emulator"` for the in-process STS3215 emulator. The bus and the hardware
// watchdog run on their own thread (src/robot-feetech-worker.ts), so a stuck program never leaves the arm unwatched.
// Node only. Joint values map to servo counts through a LeRobot calibration over the reference's hardware limits.
import { Worker } from 'node:worker_threads'
import { readFileSync } from 'node:fs'
import type { RobotDesc } from './robots.ts'
import type { BodyState, World } from './robot-world.ts'
import type { Init } from './robot-feetech-worker.ts'
// (bin/load.mjs runs these sources as stripped .js copies, so the worker's file follows this module's extension)

/** The joint limits the reference maps a calibration onto (strands_robots' so101 / so100 descriptions, f719072).
 * Tin's registry limits (Menagerie) are what the safety gate checks; these only set the counts <-> radians map. */
export const HARDWARE_LIMITS: Record<string, [string, number, number][]> = {
  so101: [
    ['shoulder_pan', -1.9198621771937616, 1.9198621771937634],
    ['shoulder_lift', -1.7453292519943269, 1.7453292519943322],
    ['elbow_flex', -1.7453292519943295, 1.5707963267948966],
    ['wrist_flex', -1.6580627969561903, 1.658062781833036],
    ['wrist_roll', -2.7925268969992407, 2.7925267093826136],
    ['gripper', -0.17453292519943295, 1.7453292519943295],
  ],
}

/** world spec: "feetech|<port>|<calibration file or empty>" (src/checker.ts robotWorldSpec writes it from the declaration) */
export function parseSpec(world: string): { port: string, calibration?: string } {
  const [, port, calibration] = world.split('|')
  if (!port) throw new Error('a feetech robot needs port: "/dev/tty.usbmodem…" (or "emulator")')
  return { port, calibration: calibration ? calibration.replace(/^~(?=\/)/, process.env.HOME ?? '~') : undefined }
}

export class FeetechWorld implements World {
  readonly name = 'feetech'
  readonly paced = true
  private worker: Worker
  private waiting: ((m: any) => void)[] = []
  private last: { q: number[], qd: number[] }
  private t0 = performance.now()
  private desc: RobotDesc
  /** a hold the watchdog thread made, reported at the next step */
  private constructor(worker: Worker, desc: RobotDesc, first: { q: number[], qd: number[] }) {
    this.worker = worker
    this.desc = desc
    this.last = first
    worker.on('message', (m) => this.waiting.shift()?.(m))
    worker.on('error', (e) => { for (const w of this.waiting.splice(0)) w({ error: String(e) }) })
    worker.on('exit', () => { for (const w of this.waiting.splice(0)) w({ error: 'the feetech thread exited' }) })
  }

  static async open(desc: RobotDesc, world: string, extra: Partial<Init> = {}): Promise<FeetechWorld> {
    const hw = HARDWARE_LIMITS[desc.id]
    if (!hw) throw new Error(`the feetech world drives an SO-101 (so101); ${desc.id} is not one`)
    const { port, calibration } = parseSpec(world)
    let cal: unknown
    if (calibration) {
      try { cal = JSON.parse(readFileSync(calibration, 'utf8')) } catch (e: any) { throw new Error(`calibration ${calibration}: ${e?.message ?? e}`) }
    }
    const init: Init = { port, joints: hw.map(([name, lo, hi]) => ({ name, lo, hi })), calibration: cal, calibrationSource: calibration, log: process.env.TIN_FEETECH_LOG, ...extra }
    const worker = new Worker(new URL(`./robot-feetech-worker.${import.meta.url.endsWith('.js') ? 'js' : 'ts'}`, import.meta.url), { workerData: init })
    const first: any = await new Promise((resolve) => {
      worker.once('message', resolve)
      worker.once('error', (e) => resolve({ error: String(e) }))
    })
    if (first.error) {
      await worker.terminate()
      throw new Error(`feetech on ${port}: ${first.error}`)
    }
    if (!calibration) process.stderr.write(`tin: feetech on ${port}: no calibration (calibration: "<LeRobot json>"); joints read as a raw full turn\n`)
    return new FeetechWorld(worker, desc, first)
  }

  private call(msg: unknown): Promise<any> {
    return new Promise((resolve, reject) => {
      this.waiting.push((m) => (m.error ? reject(new Error(m.error)) : resolve(m)))
      this.worker.postMessage(msg)
    })
  }

  add(desc: RobotDesc): number {
    if (desc.id !== this.desc.id) throw new Error(`this feetech world holds one robot ('${this.desc.id}')`)
    return 0
  }
  read(_body: number): BodyState {
    return { t: this.now(), q: Float64Array.from(this.last.q), qd: Float64Array.from(this.last.qd) }
  }
  private targets: number[] | undefined
  write(_body: number, targets: Float64Array) { this.targets = Array.from(targets) }
  /** write the (gated) targets now, and again every 20 ms until `seconds` have passed on the wall clock; then read
   * back. A paced run's tick asks for 0 s (its pacer waits). */
  async step(seconds: number): Promise<void> {
    const r = await this.call({ op: 'step', targets: this.targets ?? this.last.q, seconds })
    this.last = r
    // the program's own watchdog (the same timeout) refuses the late action and ends the run; this says what the
    // thread did meanwhile
    if (r.fault) process.stderr.write(`tin: feetech: ${r.fault}\n`)
  }
  now() { return (performance.now() - this.t0) / 1000 }
  /** the hardware watchdog: hold the arm when no command comes within `seconds` of a write (0 = off) */
  watch(seconds: number): Promise<void> { return this.call({ op: 'watch', seconds }) }
  safe(_body: number) { void this.call({ op: 'hold' }) }
  /** the emulator's frames (tests) */
  async frames(): Promise<string[]> { return (await this.call({ op: 'frames' })).frames }
  remove() {}
  close() {
    this.call({ op: 'close' }).catch(() => {}).finally(() => this.worker.terminate())
  }
}
