// `robot Far = so101 { world: mesh, device: "lab/arm1" }`: a robot whose body is a strands-robots device on another
// machine (src/robot-prelude.ts ROBOT_MESHWORLD_PRELUDE), typed like any Robot<Far>. Here the device is a scripted stand-in on the in-process mesh
// (memMesh), so nothing leaves the process; tests/robot-mesh-strands.test.ts runs the same against strands-robots itself.
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { runTin } from './helpers.ts'
import { bundle } from '../src/modules.ts'
import { instantiate } from '../src/runtime.ts'
import { mkdtempSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { compile, CompileError } from '../src/compiler.ts'
import { MemFabric, memMesh } from '../src/mesh-host.ts'

const JOINTS = ['shoulder_pan', 'shoulder_lift', 'elbow_flex', 'wrist_flex', 'wrist_roll', 'gripper']

/** A strands-like SO-101 device: each act moves every joint halfway to its target; estop latches until resume.
 * `pressAfter`: its own operator presses the e-stop after that many moves. */
function device(f: MemFabric, o: { names?: string[], pressAfter?: number, emitOnFirstAct?: boolean } = {}) {
  const names = o.names ?? JOINTS
  const d = { q: names.map(() => 0), t: 0, latched: false, acts: 0, calls: [] as string[], resumedBy: '' }
  const obs = () => ({ t: d.t, names, positions: [...d.q], velocities: names.map(() => 0) })
  f.mount('lab', 'arm1', 'robot_arm', (name, args) => {
    d.calls.push(name)
    if (name === 'observe') return obs()
    if (name === 'act') {
      if (d.latched) throw new Error('EStopped: arm1 is e-stopped (by alice@lab); resume it first')
      for (const [k, v] of Object.entries(args.action as Record<string, number>)) {
        const i = names.indexOf(k)
        if (i < 0) throw new Error(`LookupError: no joint ${k}`)
        if (Math.abs(v) > 1) throw new Error(`RequestRefused: ${k} target ${v} is outside arm1's safe range`)
        d.q[i] += (v - d.q[i]) / 2
      }
      d.t += 0.02
      if (++d.acts === o.pressAfter) d.latched = true
      // the device's own events, as strands-robots publishes them (mesh/stream.py): once, on its first move
      if (o.emitOnFirstAct && d.acts === 1) {
        f.emit('lab', 'arm1', 'state', { 'shoulder_pan.pos': d.q[0], 'shoulder_pan.vel': 0, t: d.t, seq: 1 })
        f.emit('lab', 'arm1', 'estop', { device_id: 'arm1', engaged: true, by: 'alice@lab' })
        f.emit('lab', 'arm1', 'fault', { device_id: 'arm1', reason: 'bus voltage low' })
      }
      return obs()
    }
    if (name === 'estop') { d.latched = true; return null }
    if (name === 'resume') { d.latched = false; d.resumedBy = String(args.approved_by ?? ''); return null }
    if (name === 'hold') return null
    throw new Error(`LookupError: no rpc ${name}`)
  })
  return d
}

const HEAD = 'robot Far = so101 { world: mesh, device: "lab/arm1" }\n'
const dir = mkdtempSync(join(tmpdir(), 'tin-robot-mesh-'))
/** A program that imports std/mesh: bundled as tin run bundles it. */
async function runBundled(src: string, opts: any): Promise<{ out: string, error?: string }> {
  const j = bundle(join(dir, 'main.tin'), src)
  let out = ''
  const instance = await instantiate(compile(j.src, join(dir, 'main.tin'), { segments: j.segments }).wasm, { write: (t: string) => (out += t), ...opts })
  try { await instance.run() } catch (e: any) { return { out, error: String(e?.message ?? e) } }
  return { out }
}
const yes = { approve: async () => true }

test('a device on the mesh is a typed robot: observe, reach and estop go to the device', async () => {
  const f = new MemFabric()
  const d = device(f)
  const r = await runTin(HEAD + `fn main() {
  var far = Far()
  print("{far.world} {far.jointNames().len} {far.observe().get("shoulder_pan")}")
  far.reach(Pose { shoulder_pan: 0.5rad }, 100ms)
  print(far.observe().get("shoulder_pan").unwrap() > 0.3rad)
  far.estop()
  print(far.stopped())
}`, { mesh: memMesh(f), ...yes } as any)
  assert.equal(r.error, undefined, r.error)
  assert.equal(r.out, 'mesh 6 Some(0rad)\ntrue\ntrue\n')
  assert.ok(d.calls.includes('act') && d.calls.includes('estop'), d.calls.join(' '))
  assert.equal(d.latched, true)
  // the stop also goes out as the tenant e-stop for this device, which reaches it if the rpc is lost
  assert.deepEqual(f.estops, [{ tenant: 'lab', selector: 'device(id:arm1)' }])
})

test('opening a device on the mesh asks the operator first; without a yes nothing is sent', async () => {
  const f = new MemFabric()
  const d = device(f)
  const asked: string[] = []
  const r = await runTin(HEAD + 'fn main() { var far = Far() }', { mesh: memMesh(f), approve: async (tool: string, input: any) => (asked.push(`${tool}: ${typeof input === 'string' ? input : JSON.stringify(input)}`), false) } as any)
  assert.match(r.error ?? '', /Far: opening the arm on the mesh as lab\/arm1 was not approved/)
  assert.equal(asked.length, 1)
  assert.match(asked[0], /^robotHardware: .*open Far \(so101\) on the mesh as lab\/arm1: real motors move under this program/)
  assert.deepEqual(d.calls, [])
})

test("an e-stop pressed at the device becomes the robot's own; resume asks a person and names them to the device", async () => {
  const f = new MemFabric()
  const d = device(f, { pressAfter: 1 })
  const asked: string[] = []
  const r = await runTin(HEAD + `fn main() {
  var far = Far()
  far.act(Pose { shoulder_pan: 0.2rad })
  print(far.stopped())
  far.act(Pose { shoulder_pan: 0.4rad })
  print(far.stopped())
  far.resume()
  print(far.stopped())
}`, { mesh: memMesh(f), approve: async (tool: string) => (asked.push(tool), true) } as any)
  assert.equal(r.error, undefined, r.error)
  assert.equal(r.out, 'false\ntrue\nfalse\n')
  assert.deepEqual(asked, ['robotHardware', 'robotResume'])
  assert.equal(d.latched, false)
  assert.match(d.resumedBy, /\S/)
})

test('resume without a yes keeps the device stopped', async () => {
  const f = new MemFabric()
  const d = device(f, { pressAfter: 1 })
  const r = await runTin(HEAD + `fn main() {
  var far = Far()
  far.act(Pose { shoulder_pan: 0.2rad })
  far.act(Pose { shoulder_pan: 0.4rad })
  far.resume()
}`, { mesh: memMesh(f), approve: async (tool: string) => tool === 'robotHardware' } as any)
  assert.match(r.error ?? '', /Far: resuming it was not approved/)
  assert.equal(d.latched, true)
  assert.ok(!d.calls.includes('resume'))
})

test("any other refusal stops the program with the device's own words", async () => {
  const f = new MemFabric()
  device(f)
  const r = await runTin(HEAD + `fn main() {
  var far = Far()
  far.act(Pose { shoulder_pan: 1.5rad })
}`, { mesh: memMesh(f), ...yes } as any)
  assert.match(r.error ?? '', /Far on the mesh refused the move: RequestRefused: shoulder_pan target 1\.5 is outside arm1's safe range/)
})

test('a device that is not the declared model is refused when it opens, naming the joints', async () => {
  const f = new MemFabric()
  device(f, { names: ['joint1', 'joint2'] })
  const r = await runTin(HEAD + 'fn main() { var far = Far() }', { mesh: memMesh(f), ...yes } as any)
  assert.match(r.error ?? '', /Far: cannot open the mesh world: lab\/arm1 has joints joint1, joint2, not the so101's shoulder_pan, shoulder_lift/)
})

test('no device of that id: open says so', async () => {
  const r = await runTin(HEAD + 'fn main() { var far = Far() }', { mesh: memMesh(new MemFabric()), ...yes } as any)
  assert.match(r.error ?? '', /Far: cannot open the mesh world: no device lab\/arm1 answered on the mesh \(mesh: no device arm1 in lab\)/)
})

test("a device's events: mesh.events gives them raw (and mesh-tainted); a robot in world: mesh gives them typed", async () => {
  const f = new MemFabric()
  device(f, { emitOnFirstAct: true })
  const r = await runBundled(`import "std/mesh"
` + HEAD + `fn main() {
  let raw = mesh.events("lab", "arm1")
  var far = Far()
  let ev = far.events()
  match ev.within(1ms) { Ok(None) => {}, _ => print("an event before any move") }
  far.act(Pose { shoulder_pan: 0.2rad })
  for i in 0..4 {
    match ev.within(100ms) {
      Ok(Some(RobotState(o))) => print("state {o.get("shoulder_pan")}")
      Ok(Some(RobotEStop { engaged, by })) => print("estop {engaged} by {by}")
      Ok(Some(RobotFault { reason })) => print("fault {reason}")
      Ok(Some(RobotRun { started, what })) => print("run {started}")
      Ok(None) => print("none")
      Err(e) => print("ended {e}")
    }
  }
  match raw.within(100ms) { Ok(Some(e)) => print("raw {e.name} {e.payload.field("seq")}"), _ => print("no raw") }
}`, { mesh: memMesh(f), ...yes } as any)
  assert.equal(r.error, undefined, r.error)
  assert.equal(r.out, 'state Some(0.1rad)\nestop true by alice@lab\nfault bus voltage low\nnone\nraw state 1\n')
})

test('one robot type, two bodies: Arm() here and Arm(world: mesh("…")) there, chosen where each is made', async () => {
  const f = new MemFabric()
  const d = device(f)
  const r = await runTin(`robot Arm = so101
fn main() {
  var here = Arm()
  let id = "arm1"
  var far = Arm(world: mesh("lab/" + id))
  here.act(Pose { shoulder_pan: 0.2rad })
  far.act(Pose { shoulder_pan: 0.4rad })
  print("{here.world} {far.world} {far.observe().get("shoulder_pan")}")
}`, { mesh: memMesh(f), ...yes } as any)
  assert.equal(r.error, undefined, r.error)
  assert.equal(r.out, 'kin mesh Some(0.2rad)\n')
  assert.ok(d.calls.includes('act'))
})

test('a world chosen where a robot is made is kin, mujoco, py or mesh("tenant/id")', () => {
  assert.equal(compileErr('robot Arm = so101\nfn main() { var a = Arm(world: moon) }').message, 'a robot made here is in world kin, mujoco, py or mesh("tenant/id")')
  assert.equal(compileErr('robot Arm = so101\nfn main() { var a = Arm(world: mesh("bad id")) }').message, 'a robot\'s device is a plain string literal "tenant/id"')
  assert.equal(compileErr('robot Arm = so101\nfn main() { var a = Arm(2) }').message, 'Arm() takes one argument, its world, or none')
})

test('what mesh.events gives came from another machine: it cannot choose a program to run', () => {
  const j = bundle(join(dir, 'taint.tin'), 'import "std/mesh"\nfn main() {\n  let raw = mesh.events("lab", "arm1")\n  match raw.within(1s) {\n    Ok(Some(e)) => print(exec(e.name, []))\n    _ => {}\n  }\n}\n')
  assert.throws(() => compile(j.src, join(dir, 'taint.tin'), { segments: j.segments }), /a value from the mesh chooses a program to run or its arguments without anyone approving it/)
})

function compileErr(src: string) {
  try { compile(src) } catch (e) {
    if (!(e instanceof CompileError)) throw e
    return { message: e.diagnostic.message, notes: e.diagnostic.notes }
  }
  throw new Error('expected a compile error')
}

test('world: mesh needs a device "tenant/id", and device is a field of world: mesh only', () => {
  assert.equal(compileErr('robot Far = so101 { world: mesh }\nfn main() {}').message, 'Far is in world: mesh, which needs the device it is')
  assert.equal(compileErr('robot Arm = so101 { device: "lab/arm1" }\nfn main() {}').message, "'device' is a field of a robot in world: mesh")
  for (const bad of ['"arm1"', '"lab/arm 1"', '"a/b/c"', 'x']) assert.equal(compileErr(`robot Far = so101 { world: mesh, device: ${bad} }\nfn main() {}`).message, 'a robot\'s device is a plain string literal "tenant/id"', bad)
  assert.match(compileErr('robot Far = so101 { world: moon }\nfn main() {}').message, /^a robot's world is one of kin, mujoco, py, feetech, mesh$/)
})

test('a robot on the mesh lends its verbs to an agent: the moves it sends are its own gate-checked targets', async () => {
  const f = new MemFabric()
  device(f)
  // a model's reach goes through this program's gate, then the device's: not a pose the model sends the device directly
  const r = await runTin(`robot Far = so101 { world: mesh, device: "lab/arm1" }
agent Pilot { model: "mock" }
fn main() {
  var far = Far()
  print(far.ask(Pilot, "look").startsWith("mock: Far (so101)"))
}`, { mesh: memMesh(f), ...yes } as any)
  assert.equal(r.error, undefined, r.error)
  assert.equal(r.out, 'true\n')
})
