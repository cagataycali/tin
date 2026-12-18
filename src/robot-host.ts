// The runtime side of robot worlds: a table of open worlds behind the robot_* host imports
// (src/host.ts). Browser-safe; the host supplies how a world is made (RuntimeOptions.robots):
// Node uses nodeRobotHost() (src/robot-mujoco-node.ts), the playground its own loader.
import { ROBOTS } from './robots.ts'
import type { World } from './robot-world.ts'
import type { PolicyHost } from './robot-policy.ts'

export interface RobotHost {
  /** A world holding one robot of this registry id (or alias), e.g. world 'mujoco'. Throws with a reason. */
  open(kind: string, world: string): Promise<World>
  /** Learned policies (onnx/hub/remote, src/robot-policy.ts): how graphs load, files cache and bytes arrive. */
  policies?: PolicyHost
}

/** Open worlds by handle; every target is staged per joint, then written whole on step (the contract: FULL targets). */
export class RobotTable {
  private next = 1
  private open = new Map<number, { w: World, targets: Float64Array }>()
  error = ''
  private host?: RobotHost
  constructor(host?: RobotHost) {
    this.host = host
  }

  async openWorld(kind: string, world: string): Promise<number> {
    try {
      // (a device on the mesh is not a world here: the prelude reaches it through std/mesh's rpcs, ROBOT_MESHWORLD_PRELUDE)
      if (!this.host) throw new Error(`robot world '${world}' is not available on this host (the built-in kinematic world is)`)
      const w: World = await this.host.open(kind, world)
      const desc = ROBOTS.find((r) => r.id === kind || r.aliases.includes(kind))
      const n = desc?.joints.length ?? w.read(0).q.length
      const h = this.next++
      this.open.set(h, { w, targets: Float64Array.from(w.read(0).q.subarray(0, n)) })
      this.error = ''
      return h
    } catch (e: any) {
      this.error = String(e?.message ?? e)
      return 0
    }
  }

  private get(h: number) {
    const o = this.open.get(h)
    if (!o) throw new Error(`robot world handle ${h} is not open`)
    return o
  }
  /** The world behind a handle (the policy table reads its base and installs gains), undefined when not open. */
  world(h: number): World | undefined { return this.open.get(h)?.w }
  get policyHost(): PolicyHost | undefined { return this.host?.policies }
  /**
   * index -1: the world's own watchdog timeout in seconds (0 = off); a world without one ignores it.
   * index -2-2j / -3-2j: joint j's PD gain kp / kd (kp first; the pair is installed when kd arrives, as setGains).
   */
  set(h: number, i: number, x: number): void {
    const o = this.get(h)
    // messages to a world's thread stay in order, so the next step sees the new timeout
    if (i === -1) void Promise.resolve(o.w.watch?.(x)).catch(() => {})
    else if (i <= -2) {
      const j = Math.floor((-2 - i) / 2), n = o.targets.length
      if (j >= n) return
      if ((-2 - i) % 2 === 0) { this.kp = x; return }
      const kp = new Float64Array(n).fill(NaN), kd = new Float64Array(n).fill(NaN)
      kp[j] = this.kp; kd[j] = x
      o.w.setGains?.(0, kp, kd)
    } else o.targets[i] = x
  }
  private kp = NaN
  step(h: number, s: number): void | Promise<void> {
    const o = this.get(h)
    // e-stopped over the mesh: the body holds where it is, whatever the program last wrote
    if (this.latched.has(h)) o.targets.set(o.w.read(0).q.subarray(0, o.targets.length))
    o.w.write(0, o.targets)
    return o.w.step(s)
  }
  /** An e-stop for a robot this program serves on the mesh (src/mesh-device.ts): from its next step the body holds and
   *  status() says so, before the program has heard of it; the program's resume releases it. */
  private latched = new Set<number>()
  latch(h: number) { if (this.open.has(h)) this.latched.add(h) }
  unlatch(h: number) { this.latched.delete(h) }
  /** robot_cmd: "status" (a remote body's refusal of the last step, "" = none), or a body's own verb (estop [by],
   * resume <operator>, hold); "" when done or when the world has no such verb of its own, else the reason. */
  async cmd(h: number, c: string): Promise<string> {
    const w = this.get(h).w
    if (c === 'status') return this.latched.has(h) ? 'estop: the mesh' : w.status?.() ?? ''
    return w.cmd ? await w.cmd(c) : ''
  }
  q(h: number, i: number) { return this.get(h).w.read(0).q[i] }
  qd(h: number, i: number) { return this.get(h).w.read(0).qd[i] }
  time(h: number) { return this.get(h).w.now() }
  /** 0..2 position, 3..6 orientation (w, x, y, z), 7..9 angular velocity in the body frame; NaN without a floating base */
  base(h: number, i: number) {
    const w = this.get(h).w
    if (i >= 7) return w.twist?.(0)?.[i - 7] ?? NaN
    return w.base?.(0)?.[i < 3 ? 'pos' : 'quat'][i < 3 ? i : i - 3] ?? NaN
  }
  /** A named body of the scene: "x y z\tcell" (cell "" off the board), or "" when the world has no such body. */
  body(h: number, name: string): string {
    const b = this.get(h).w.body?.(name)
    return b ? `${b.pos.join(' ')}\t${b.cell}` : ''
  }
  /** One frame as RGB bytes (w*h*3, rows from the top), or empty with the reason in error. */
  async camera(h: number, name: string, w: number, hh: number): Promise<Uint8Array> {
    try {
      const world = this.get(h).w
      if (!world.render) throw new Error(`the ${world.name} world draws no camera frames`)
      const f = await world.render(name === 'free' ? undefined : name, w, hh)
      if (f.w !== w || f.h !== hh) throw new Error(`the ${world.name} world drew ${f.w}×${f.h}, not ${w}×${hh}`)
      const rgb = new Uint8Array(w * hh * 3)
      for (let i = 0, j = 0; i < rgb.length; i += 3, j += 4) {
        rgb[i] = f.rgba[j]
        rgb[i + 1] = f.rgba[j + 1]
        rgb[i + 2] = f.rgba[j + 2]
      }
      this.error = ''
      return rgb
    } catch (e: any) {
      this.error = String(e?.message ?? e).replace('leave it out for the free camera', '"free" frames the whole robot')
      return new Uint8Array(0)
    }
  }
  close(h: number) {
    this.open.get(h)?.w.close()
    this.open.delete(h)
  }
  closeAll() { for (const h of [...this.open.keys()]) this.close(h) }
}
