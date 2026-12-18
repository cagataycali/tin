// The MuJoCo world: real rigid-body physics (gravity, contacts, actuator dynamics) behind the robot
// backend contract (src/robot-world.ts). MuJoCo is Google DeepMind's official WebAssembly build,
// npm @mujoco/mujoco pinned to one version (package.json, package-lock integrity), single-threaded so
// it needs no cross-origin isolation and is deterministic. Browser-safe: the host passes the loaded
// module (src/robot-mujoco-node.ts for Node, the playground worker for the browser).
//
// Targets drive the robot's own actuators, in the description's joint order:
//  - a position actuator (MJCF <position>, a servo like the SO-101's STS3215) gets the target as ctrl;
//  - a torque motor (MJCF <motor>, e.g. the Go2's) is driven by a PD loop run here every physics
//    step, torque = kp·(target − q) − kd·q̇, clamped to the motor's ctrlrange (gains in PD_GAINS).
// The physics timestep is the model's own (2 ms for the Menagerie robots); step(s) runs round(s/timestep)
// steps on an integer step count, so the clock never drifts. Same program → same bytes of state.

import type { RobotDesc } from './robots.ts'
import type { BodyState, World } from './robot-world.ts'
import { ROBOT_ASSETS } from './robot-assets.ts'
import { SceneRenderer, type View } from './robot-render.ts'
import { loadRobotFiles, robotAssets, sha256hex, type AssetStore, type Fetcher } from './robot-assets-load.ts'
import { sceneNamed, SCENES, type Scene } from './robot-scenes.ts'

/** PD gains for torque-motor robots (Nm/rad, Nm·s/rad); the values the Go2 locomotion examples use. */
/** Robots that start from a Menagerie keyframe instead of all-zero joints (a humanoid at 0 falls over at once). */
export const DEFAULT_KEYFRAME: Record<string, string> = { unitree_g1: 'stand' }

export const PD_GAINS: Record<string, { kp: number, kd: number }> = {
  unitree_go2: { kp: 20, kd: 0.5 },
}

// The parts of the @mujoco/mujoco module this file uses (its .d.ts is 150 KB; typed loosely on purpose).
export type MujocoModule = any

// servo: a position actuator (ctrl = target); vel: a velocity actuator (ctrl = VEL_GAIN·(target − q)); else a torque motor (PD)
type Act = { joint: number, qadr: number, dadr: number, servo: boolean, vel: boolean, lo: number, hi: number }

/** Velocity actuators (Stretch 3's wheels) hold a target ANGLE: commanded speed = VEL_GAIN · error, within ctrlrange. */
export const VEL_GAIN = 5

export class MujocoWorld implements World {
  readonly name = 'mujoco'
  readonly paced = false
  private model: any
  private data: any
  private desc!: RobotDesc
  private acts: Act[] = []
  private target = new Float64Array(0)
  private steps = 0
  private dt = 0.002
  private gains = { kp: 0, kd: 0 }
  private freeAdr = -1
  private freeDof = -1
  private kps?: Float64Array
  private kds?: Float64Array

  private mj: MujocoModule
  /** the scene this world was composed from (src/robot-scenes.ts), if any */
  scene?: Scene
  private constructor(mj: MujocoModule) {
    this.mj = mj
  }

  /** A world with one robot in its Menagerie scene (floor + light), loaded and verified by hash. */
  static async open(mj: MujocoModule, desc: RobotDesc, opts: { store?: AssetStore, fetch?: Fetcher, keyframe?: string, scene?: string } = {}): Promise<MujocoWorld> {
    opts = { keyframe: DEFAULT_KEYFRAME[desc.id], ...opts }
    const assets = robotAssets(desc.id)
    if (!assets) throw new Error(`the MuJoCo world has no model for '${desc.id}' yet (it has ${listMujocoRobots().join(', ')}); the built-in kinematic world can still move it`)
    const files = await loadRobotFiles(assets, opts)
    const w = new MujocoWorld(mj)
    if (opts.scene) {
      // a scene (src/robot-scenes.ts): the robot's own model + the scene's files, composed by the scene's XML
      const sc = sceneNamed(opts.scene)
      if (!sc) throw new Error(`no scene '${opts.scene}' (there are ${SCENES.map((x) => x.name).join(', ')})`)
      if (sc.robot !== desc.id) throw new Error(`the scene ${sc.name} is built for ${sc.robot}, not ${desc.id}`)
      for (const [path, bytes] of await loadSceneFiles(sc, opts)) files.set(path, bytes)
      files.set('tin-scene.xml', new TextEncoder().encode(sc.xml))
      w.scene = sc
      w.model = loadIntoMemfs(mj, `/tin-scenes/${sc.name.replace(/[^\w.-]/g, '_')}/${assets.dir}`, files, 'tin-scene.xml')
    } else w.model = loadIntoMemfs(mj, `/tin-robots/${assets.dir}`, files, assets.scene)
    w.data = new mj.MjData(w.model)
    w.bind(desc, opts.keyframe)
    return w
  }

  /** From files you already have (path relative to the scene's folder → bytes), e.g. another library's model of the robot. */
  static fromFiles(mj: MujocoModule, desc: RobotDesc, files: Map<string, Uint8Array>, scene: string, opts: { keyframe?: string, key?: string, jointNames?: string[] } = {}): MujocoWorld {
    const w = new MujocoWorld(mj)
    w.model = loadIntoMemfs(mj, `/tin-files/${opts.key ?? desc.id + '-' + (++filesSeq)}`, files, scene)
    w.data = new mj.MjData(w.model)
    w.bind(desc, opts.keyframe, opts.jointNames)
    return w
  }

  /** Same, from an MJCF string with no external files (tests, the playground's tiny scenes). */
  static fromXml(mj: MujocoModule, desc: RobotDesc, xml: string): MujocoWorld {
    const w = new MujocoWorld(mj)
    w.model = mj.MjModel.from_xml_string(xml)
    w.data = new mj.MjData(w.model)
    w.bind(desc)
    return w
  }

  // jointNames: the model's own name for each description joint, when it differs (the SO-ARM100 repo calls them '1'…'6')
  private bind(desc: RobotDesc, keyframe?: string, jointNames?: string[]) {
    const { mj, model: m, data: d } = this
    this.desc = desc
    this.dt = m.opt.timestep
    this.gains = PD_GAINS[desc.id] ?? { kp: 0, kd: 0 }
    const JOINT = mj.mjtObj.mjOBJ_JOINT.value
    const trn = m.actuator_trnid, bias = m.actuator_biastype, bprm = m.actuator_biasprm, cr = m.actuator_ctrlrange, limited = m.actuator_ctrllimited
    const byJoint = new Map<number, number>()
    for (let a = 0; a < m.nu; a++) if (m.actuator_trntype[a] === 0 || m.actuator_trntype[a] === 1) byJoint.set(trn[2 * a], a) // mjTRN_JOINT / JOINTINPARENT (not tendons)
    this.acts = desc.joints.map((j, i) => {
      const jid = mj.mj_name2id(m, JOINT, jointNames?.[i] ?? j.name)
      if (jid < 0) throw new Error(`MuJoCo model for '${desc.id}' has no joint '${j.name}'`)
      const a = byJoint.get(jid)
      if (a === undefined) throw new Error(`MuJoCo model for '${desc.id}': joint '${j.name}' has no actuator`)
      // MJCF <position>: biasprm = [0, -kp, -kv]; <velocity>: [0, 0, -kv]; <motor>: no bias
      const affine = bias[a] === 1, kp = -bprm[10 * a + 1]
      const free = limited[a] === 0
      return { joint: a, qadr: m.jnt_qposadr[jid], dadr: m.jnt_dofadr[jid], servo: affine && kp !== 0, vel: affine && kp === 0, lo: free ? -Infinity : cr[2 * a], hi: free ? Infinity : cr[2 * a + 1] }
    })
    // a scene's free bodies (game pieces) are not the robot's floating base
    if (!this.scene) for (let j = 0; j < m.njnt; j++) if (m.jnt_type[j] === 0) { this.freeAdr = m.jnt_qposadr[j]; this.freeDof = m.jnt_dofadr[j]; break } // mjJNT_FREE
    if (keyframe) {
      const k = mj.mj_name2id(m, mj.mjtObj.mjOBJ_KEY.value, keyframe)
      if (k < 0) throw new Error(`MuJoCo model for '${desc.id}' has no keyframe '${keyframe}'`)
      mj.mj_resetDataKeyframe(m, d, k)
    } else if (this.scene?.homeDeg && desc.id === 'so101') {
      // a scene's home pose (degrees, gripper % of its range): where its recordings start
      const h = this.scene.homeDeg, g = desc.joints[5]
      desc.joints.forEach((j, i) => { d.qpos[this.acts[i].qadr] = i < 5 ? (h[i] * Math.PI) / 180 : g.lo + (h[5] / 100) * (g.hi - g.lo) })
    } else {
      // the same start as the kinematic world: 0, or the nearest end of the joint's range
      desc.joints.forEach((j, i) => { d.qpos[this.acts[i].qadr] = 0 < j.lo ? j.lo : 0 > j.hi ? j.hi : 0 })
    }
    this.target = Float64Array.from(this.acts, (a) => d.qpos[a.qadr])
    this.apply()
    mj.mj_forward(m, d)
  }

  add(desc: RobotDesc): number {
    if (desc.id !== this.desc.id) throw new Error(`this MuJoCo world holds one robot ('${this.desc.id}'); open another world for '${desc.id}'`)
    return 0
  }

  read(_body: number): BodyState {
    const d = this.data
    return {
      t: this.now(),
      q: Float64Array.from(this.acts, (a) => d.qpos[a.qadr]),
      qd: Float64Array.from(this.acts, (a) => d.qvel[a.dadr]),
    }
  }

  /** Where a floating-base robot (quadruped, humanoid) is: position (m) and orientation quaternion (w x y z). */
  base(_body: number): { pos: number[], quat: number[] } | undefined {
    if (this.freeAdr < 0) return undefined
    const q = this.data.qpos, i = this.freeAdr
    return { pos: [q[i], q[i + 1], q[i + 2]], quat: [q[i + 3], q[i + 4], q[i + 5], q[i + 6]] }
  }

  /** Where a named body of the scene is (e.g. a game piece), metres in the world frame; undefined for no such body. */
  bodyPos(name: string): number[] | undefined {
    const mj = this.mj, id = mj.mj_name2id(this.model, mj.mjtObj.mjOBJ_BODY.value, name)
    if (id < 0) return undefined
    const x = this.data.xpos
    return [x[3 * id], x[3 * id + 1], x[3 * id + 2]]
  }

  /** A named body of the scene with the board cell it rests on: agi.diy's occupancy rule (web/lib/ttt/engine.ts): resting
   *  (z below 12 mm) within half a pitch of a cell's centre, the nearest centre when two are in reach; "" otherwise. A
   *  piece still within 2 cm of where the scene put it is in the pile, not on a cell (/play's inPile: the o pile's
   *  nearest token starts 29 mm from the bottom left centre, inside the 42 mm reach). */
  body(name: string): { pos: number[], cell: string } | undefined {
    const pos = this.bodyPos(name)
    if (!pos) return undefined
    let cell = '', best = Infinity
    const sc = this.scene
    const mj = this.mj, id = mj.mj_name2id(this.model, mj.mjtObj.mjOBJ_BODY.value, name)
    const p0 = this.model.body_pos, inPile = Math.hypot(pos[0] - p0[3 * id], pos[1] - p0[3 * id + 1]) < 0.02
    if (sc && pos[2] < 0.012 && !inPile) {
      for (const [n, c] of Object.entries(sc.cells)) {
        const d = Math.hypot(pos[0] - c[0], pos[1] - c[1])
        if (d <= sc.cellHalf && d < best) { best = d; cell = n }
      }
    }
    return { pos, cell }
  }

  /** The floating base's angular velocity, body frame (a free joint's qvel[3..6] is already in it). */
  twist(_body: number): number[] | undefined {
    if (this.freeDof < 0) return undefined
    const v = this.data.qvel, i = this.freeDof
    return [v[i + 3], v[i + 4], v[i + 5]]
  }

  /**
   * Per-joint PD gains: a position actuator becomes torque = kp·(target − q) − kd·q̇ (MuJoCo's own gain/bias
   * parameters, no recompile, as the reference's set_gains); a torque motor's PD loop here uses them instead of
   * PD_GAINS. NaN keeps that joint's gains.
   */
  setGains(_body: number, kp: Float64Array, kd: Float64Array): void {
    const m = this.model
    this.kps ??= new Float64Array(this.acts.length).fill(NaN)
    this.kds ??= new Float64Array(this.acts.length).fill(NaN)
    this.acts.forEach((a, i) => {
      if (Number.isNaN(kp[i])) return
      this.kps![i] = kp[i]; this.kds![i] = kd[i]
      if (a.servo) {
        m.actuator_gainprm[10 * a.joint] = kp[i]
        m.actuator_biasprm[10 * a.joint] = 0
        m.actuator_biasprm[10 * a.joint + 1] = -kp[i]
        m.actuator_biasprm[10 * a.joint + 2] = -kd[i]
      }
    })
  }

  write(_body: number, targets: Float64Array): void {
    if (targets.length !== this.acts.length) throw new Error(`expected ${this.acts.length} targets, got ${targets.length}`)
    this.target = Float64Array.from(targets)
    this.apply()
  }

  private apply() {
    const d = this.data, { kp, kd } = this.gains
    for (let i = 0; i < this.acts.length; i++) {
      const a = this.acts[i]
      const p = this.kps && !Number.isNaN(this.kps[i]) ? this.kps[i] : kp, v = this.kds && !Number.isNaN(this.kds[i]) ? this.kds[i] : kd
      let u = a.servo ? this.target[i] : a.vel ? VEL_GAIN * (this.target[i] - d.qpos[a.qadr]) : p * (this.target[i] - d.qpos[a.qadr]) - v * d.qvel[a.dadr]
      if (!a.servo) u = Math.min(a.hi, Math.max(a.lo, u))
      d.ctrl[a.joint] = u
    }
  }

  step(seconds: number): void {
    const n = Math.round(seconds / this.dt)
    for (let k = 0; k < n; k++) {
      this.apply()
      this.mj.mj_step(this.model, this.data)
    }
    this.steps += n
  }

  now(): number {
    return this.steps * this.dt
  }

  private renderer?: SceneRenderer
  /** A camera frame (RGBA): a named model camera (e.g. so101's 'wrist_cam'), or the free camera (src/robot-render.ts). */
  render(camera?: string, w = 320, h = 240, view: View = {}): { w: number, h: number, rgba: Uint8Array } {
    this.renderer ??= new SceneRenderer(this.model, this.scene?.light ?? undefined)
    return this.renderer.render(this.data, w, h, { ...view, camera })
  }

  remove(_body: number): void {}

  close(): void {
    this.data?.delete()
    this.model?.delete()
    this.data = this.model = undefined
  }
}

/** A scene's own files, verified like a robot's: meshes go beside the robot's (its meshdir), the rest at the top. */
export async function loadSceneFiles(sc: Scene, opts: { store?: AssetStore, fetch?: Fetcher } = {}): Promise<Map<string, Uint8Array>> {
  const get = opts.fetch ?? (async (url: string) => {
    const r = await fetch(url)
    if (!r.ok) throw new Error(`${url}: HTTP ${r.status}`)
    return new Uint8Array(await r.arrayBuffer())
  })
  const out = new Map<string, Uint8Array>()
  await Promise.all(sc.files.map(async ([path, sha, size]) => {
    const key = `scenes/${sc.name}/${path}@${sha}`
    let bytes = await opts.store?.get(key)
    if (bytes && (await sha256hex(bytes)) !== sha) bytes = undefined
    if (!bytes) {
      bytes = await get(sc.base + path)
      const got = await sha256hex(bytes)
      if (got !== sha || bytes.length !== size) throw new Error(`scene file ${sc.base}${path}: expected sha256 ${sha} (${size} bytes), got ${got} (${bytes.length} bytes); refusing to load it`)
      await opts.store?.put(key, bytes)
    }
    const file = path.split('/').pop()!
    out.set(/\.(stl|obj|msh)$/i.test(file) ? `assets/${file}` : file, bytes)
  }))
  return out
}

let filesSeq = 0
// Emscripten's in-memory file system (MjVFS.addBuffer copies byte by byte: 5 s for the SO-101's 18 MB).
function loadIntoMemfs(mj: MujocoModule, root: string, files: Map<string, Uint8Array>, scene: string): any {
  if (!mj.FS.analyzePath(`${root}/${scene}`).exists) {
    for (const [path, bytes] of files) {
      const full = `${root}/${path}`
      mj.FS.mkdirTree(full.slice(0, full.lastIndexOf('/')))
      mj.FS.writeFile(full, bytes)
    }
  }
  return mj.MjModel.from_xml_path(`${root}/${scene}`)
}

export function listMujocoRobots(): string[] {
  return ROBOT_ASSETS.map((a) => a.id)
}
