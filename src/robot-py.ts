// The Python world (`robot Arm = so101 { world: py }`): the robot runs in strands_robots
// (https://github.com/strands-labs/robots), the reference library, through one python3 process
// speaking JSON lines. Full fidelity with that library: its own robot models, its MuJoCo backend,
// its gains. Node only (needs a process); the interpreter is found like `import py`: $PYTHON, a
// .venv next to the program, else python3 on PATH. When strands_robots is not importable there the
// world refuses to open, saying how to install it. Targets are written whole and physics advances
// round(seconds / timestep) steps, the same contract as the MuJoCo world, so the two can be compared.
import { spawn, type ChildProcess } from 'node:child_process'
import type { RobotDesc } from './robots.ts'
import type { BodyState, World } from './robot-world.ts'
import type { OpenPolicy } from './robot-policy.ts'

const BRIDGE = String.raw`
import json, sys
# the protocol owns stdout; anything a library prints (a model loader's progress) goes to stderr
_proto = sys.stdout; sys.stdout = sys.stderr
def out(o):
    _proto.write(json.dumps(o) + "\n"); _proto.flush()
try:
    import numpy as np
    from strands_robots import Robot
except Exception as e:
    out({"error": "strands_robots is not importable by this Python (%s): pip install 'strands-robots[mujoco]' (Python >= 3.10), or set PYTHON" % e}); sys.exit(0)
out({"ready": True})
arm = None; order = None; bound = None; task = None
def state():
    js = arm.body.read()
    pos = dict(zip(js.names, js.positions)); vel = dict(zip(js.names, js.velocities))
    p = arm.body.pose()
    base = None
    if p is not None:
        try: base = [float(x) for x in list(p.position) + list(p.orientation)]
        except Exception: base = None
    return {"t": float(arm.sim.time), "q": [float(pos[n]) for n in order], "qd": [float(vel[n]) for n in order], "base": base}
for line in sys.stdin:
    m = json.loads(line)
    try:
        if m["op"] == "open":
            arm = Robot(m["kind"])
            missing = [n for n in m["joints"] if n not in arm.body.names]
            if missing: raise ValueError("strands_robots' %s has no joint %s (it has %s)" % (m["kind"], ", ".join(missing), ", ".join(arm.body.names)))
            order = m["joints"]
            r = state(); r["dt"] = float(arm.sim.scene.timestep); r["model"] = str(arm.description.model_path); out(r)
        elif m["op"] == "step":
            full = dict(zip(arm.body.names, np.array(arm.body.read().positions, dtype=float)))
            for n, x in zip(order, m["targets"]): full[n] = x
            arm.body.write(np.array([full[n] for n in arm.body.names], dtype=float))
            n = int(round(m["seconds"] / float(arm.sim.scene.timestep)))
            if n > 0: arm.sim.step(n)
            out(state())
        elif m["op"] == "policy_open":
            # a LeRobot checkpoint, loaded and checked by strands_robots itself: units, requirements (cameras,
            # state), gains (bind), the same calls its own Robot.run makes
            from strands_robots.policy import Policy
            from strands_robots.robot.run.bind import bind, install_gains
            kw = {"revision": m["revision"]} if m.get("revision") else {}
            for cam in m.get("cameras") or []:  # scene cameras the checkpoint looks through (simulation only): name[:WxH]
                name, _, size = cam.partition(":")
                w, h = (int(x) for x in size.split("x")) if size else (256, 256)
                arm.sim.camera(name, size=(w, h), attach=arm)
            pol = Policy(m["spec"], **kw)
            bound = bind(arm, pol, "auto"); install_gains({arm: bound}); task = m.get("task")
            out({"hz": bound.hz, "policy": repr(pol)})
        elif m["op"] == "policy_act":
            from strands_robots.robot.run.bind import decide, looks
            obs = arm.observe(images=looks(bound, task))
            tg = decide(arm, bound, obs, task)
            if tg is None: out({"hold": True})
            else:
                full = dict(zip(arm.action_keys, [float(x) for x in tg]))
                out({"action": [full.get(n) for n in order]})
        elif m["op"] == "policy_close":
            from strands_robots.robot.run.bind import release
            release(bound); bound = None; out({"closed": True})
        elif m["op"] == "camera":
            # strands_robots' own renderer: "free" is its auto-framed overview camera, a user camera renders through
            # sim.render, a camera only the model names through the backend; then resampled (nearest) to w x h
            import base64, mujoco
            name = m["camera"]
            if name == "free": img = arm.sim.render(None)
            elif any(c.name == name for c in arm.sim.scene.cameras): img = arm.sim.render(name)
            else:
                md = arm.sim.backend.model
                names = [mujoco.mj_id2name(md, mujoco.mjtObj.mjOBJ_CAMERA, i) for i in range(md.ncam)]
                if name not in names:
                    have = sorted(set([c for c in names if c] + [c.name for c in arm.sim.scene.cameras]) - {"overview"})
                    raise ValueError("strands_robots' %s has no camera '%s' (it has %s; \"free\" frames the whole robot)" % (m["kind"], name, ", ".join(have) or "none"))
                arm.sim._flush(); img = arm.sim.backend.render(name)
            H, W = img.shape[0], img.shape[1]
            img = np.ascontiguousarray(img[(np.arange(m["h"]) * H) // m["h"]][:, (np.arange(m["w"]) * W) // m["w"], :3], dtype=np.uint8)
            out({"w": m["w"], "h": m["h"], "rgb": base64.b64encode(img.tobytes()).decode()})
        elif m["op"] == "close":
            arm.close(); out({"closed": True}); break
    except Exception as e:
        out({"error": "%s: %s" % (type(e).__name__, e)})
`

export class PyWorld implements World {
  readonly name = 'py'
  readonly paced = false
  private child: ChildProcess
  private buf = ''
  private waiting: ((m: any) => void)[] = []
  private last: { t: number, q: number[], qd: number[], base: number[] | null } = { t: 0, q: [], qd: [], base: null }
  private targets: Float64Array
  /** The MJCF file strands_robots loaded (its own model for the robot, not Menagerie's). */
  model = ''

  private desc: RobotDesc
  private constructor(python: string, desc: RobotDesc) {
    this.desc = desc
    this.targets = new Float64Array(desc.joints.length)
    this.child = spawn(python, ['-u', '-c', BRIDGE], { stdio: ['pipe', 'pipe', 'pipe'] })
    this.child.stdout!.setEncoding('utf8')
    this.child.stdout!.on('data', (d: string) => {
      this.buf += d
      for (let i; (i = this.buf.indexOf('\n')) >= 0; ) {
        const line = this.buf.slice(0, i)
        this.buf = this.buf.slice(i + 1)
        let m: unknown
        try { m = JSON.parse(line) } catch { continue } // not the protocol: a library's print that reached stdout
        this.waiting.shift()?.(m)
      }
    })
    this.child.on('exit', () => { for (const w of this.waiting.splice(0)) w({ error: 'the Python world exited' }) })
  }

  private next(): Promise<any> {
    return new Promise((r) => this.waiting.push(r))
  }
  private async call(msg: unknown): Promise<any> {
    const reply = this.next()
    this.child.stdin!.write(JSON.stringify(msg) + '\n')
    const m = await reply
    if (m.error) throw new Error(m.error)
    return m
  }

  static async open(python: string, desc: RobotDesc): Promise<PyWorld> {
    const w = new PyWorld(python, desc)
    const ready = await w.next()
    if (ready.error) { w.child.kill(); throw new Error(ready.error) }
    const r = await w.call({ op: 'open', kind: desc.id, joints: desc.joints.map((j) => j.name) })
    w.model = r.model
    w.last = r
    w.targets = Float64Array.from(r.q)
    return w
  }

  add(desc: RobotDesc): number {
    if (desc.id !== this.desc.id) throw new Error(`this Python world holds one robot ('${this.desc.id}')`)
    return 0
  }
  read(_body: number): BodyState {
    return { t: this.last.t, q: Float64Array.from(this.last.q), qd: Float64Array.from(this.last.qd) }
  }
  async render(camera: string | undefined, w = 320, h = 240): Promise<{ w: number, h: number, rgba: Uint8Array }> {
    const r = await this.call({ op: 'camera', kind: this.desc.id, camera: camera ?? 'free', w, h })
    const rgb = Buffer.from(r.rgb, 'base64')
    const rgba = new Uint8Array(w * h * 4)
    for (let i = 0, j = 0; i < rgb.length; i += 3, j += 4) {
      rgba[j] = rgb[i]
      rgba[j + 1] = rgb[i + 1]
      rgba[j + 2] = rgb[i + 2]
      rgba[j + 3] = 255
    }
    return { w, h, rgba }
  }
  base(_body: number) {
    const b = this.last.base
    return b ? { pos: b.slice(0, 3), quat: b.slice(3, 7) } : undefined
  }
  write(_body: number, targets: Float64Array): void {
    this.targets = Float64Array.from(targets)
  }
  async step(seconds: number): Promise<void> {
    this.last = await this.call({ op: 'step', targets: Array.from(this.targets), seconds })
  }
  now(): number {
    return this.last.t
  }
  /** A LeRobot checkpoint run by strands_robots in this world's process (hub("owner/repo") on a { world: py } robot). */
  async openPolicy(repo: string, revision: string | undefined, opts: { task?: string, cameras?: string[] } = {}): Promise<OpenPolicy> {
    const r = await this.call({ op: 'policy_open', spec: repo, revision, task: opts.task, cameras: opts.cameras })
    const name = `hub("${repo}") via strands_robots (${r.policy})`
    return {
      name,
      act: async () => {
        const m = await this.call({ op: 'policy_act' })
        if (m.hold) return null
        return Float64Array.from(m.action, (x: number | null) => (x === null ? NaN : x))
      },
      close: () => { void this.call({ op: 'policy_close' }).catch(() => {}) },
    }
  }
  remove(_body: number): void {}
  close(): void {
    this.child.stdin!.end(JSON.stringify({ op: 'close' }) + '\n')
    setTimeout(() => this.child.kill(), 2000).unref()
  }
}
