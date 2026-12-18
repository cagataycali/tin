// `robot Arm = so101 { mesh: "lab/arm1", skills: [wave] }`: a robot of this program served on the mesh as a
// strands-robots device (src/mesh-device.ts, the ROBOT_MOUNT_PRELUDE in src/robot-prelude.ts). Peers here are the
// in-process mesh's (memMesh): a client making the rpcs strands-robots makes, and a second Tin program that opens the
// device as `world: mesh`. tests/robot-mesh-strands.test.ts drives the same through strands-robots itself.
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { compile, CompileError } from '../src/compiler.ts'
import { instantiate } from '../src/runtime.ts'
import { MemFabric, memMesh } from '../src/mesh-host.ts'
import { MountedDevice, selects } from '../src/mesh-device.ts'

const WAVE = 'fn wave(): Policy => sequence([step(Pose { shoulder_pan: 20deg }, 200ms), step(Pose { shoulder_pan: 0deg }, 200ms)])\n'

/** Start a program on the fabric; resolves when it ends. */
function start(f: MemFabric, src: string, approve: (...a: any[]) => Promise<boolean> = async () => true) {
  const got = { out: '', err: '' }
  const done = (async () => {
    const instance = await instantiate(compile(src).wasm, { write: (t: string) => (got.out += t), writeErr: (t: string) => (got.err += t), mesh: memMesh(f), approve } as any)
    await instance.run()
  })()
  return { got, done }
}
/** An rpc as a strands-robots client makes it: the result, or "Type: message". */
const rpc = async (f: MemFabric, name: string, args: unknown = {}, device = 'arm1') => {
  try { return JSON.parse(await memMesh(f).rpc!('lab', device, name, JSON.stringify(args), 5000)) } catch (e: any) { return String(e.message) }
}
const until = async (ok: () => boolean, ms = 5000) => { const end = Date.now() + ms; while (!ok() && Date.now() < end) await new Promise((r) => setTimeout(r, 10)); return ok() }

test('a served robot answers a strands client: record, observe, a move through its gate, a skill, an e-stop', async () => {
  const f = new MemFabric()
  const p = start(f, WAVE + `robot Arm = so101 { mesh: "lab/arm1", skills: [wave] }
fn main() {
  var arm = Arm()
  print("serving {arm.skills()}")
  arm.serveFor(4s)
  print("end {arm.stopped()}")
}`)
  assert.ok(await until(() => f.devices.has('lab/arm1')), p.got.err)
  assert.deepEqual(JSON.parse(await memMesh(f).devices!('lab', 100)), [{ id: 'arm1', kind: 'so101' }])
  const desc = await rpc(f, 'describe')
  assert.equal(desc.device_type, 'so101')
  assert.deepEqual(desc.skills, ['wave'])
  assert.equal(desc.estop, false)
  assert.deepEqual((await rpc(f, 'observe')).names.slice(0, 2), ['shoulder_pan', 'shoulder_lift'])
  // a move over 300 ms: it takes that long on the wall clock, and lands
  const t0 = Date.now()
  const moved = await rpc(f, 'act', { action: { shoulder_pan: 0.3 }, seconds: 0.3, by: 'bob' })
  assert.ok(Date.now() - t0 >= 250, `the move took ${Date.now() - t0} ms`)
  assert.ok(Math.abs(moved.positions[0] - 0.3) < 0.05, JSON.stringify(moved))
  // the gate refuses what it would clip for the program's own code, and never moves for it
  assert.equal(await rpc(f, 'act', { action: { shoulder_pan: 9 }, seconds: 0.3 }), 'RequestRefused: shoulder_pan target 9rad is outside its range -1.91986rad..1.91986rad')
  assert.match(await rpc(f, 'act', { action: { shoulder_pan: -1.5 }, steps: 1 }), /^RequestRefused: shoulder_pan would move -1\.\d+rad in one 20ms step; the most is 0\.08rad \(4\.0 rad\/s\)$/)
  assert.equal(await rpc(f, 'act', { action: { elbow: 0.1 } }), 'RequestRefused: Arm has no joint \'elbow\' (it has shoulder_pan, shoulder_lift, elbow_flex, wrist_flex, wrist_roll, gripper)')
  assert.equal(await rpc(f, 'act', { action: { shoulder_pan: 0.1 }, speed: 2 }), 'TypeError: arm1.act takes action, steps, seconds, by, not speed')
  // a skill by name: started at once, run by the program, its status after
  assert.equal(await rpc(f, 'skill', { name: 'dance' }), 'LookupError: Arm has no skill \'dance\' (its skills: wave)')
  assert.deepEqual(await rpc(f, 'skill', { name: 'wave', seconds: 0.5 }), { name: 'wave', started: true })
  await new Promise((r) => setTimeout(r, 100))
  assert.equal(await rpc(f, 'act', { action: { shoulder_pan: 0.1 } }), 'RequestRefused: Arm is running its skill wave; a stop ends it')
  assert.deepEqual(await rpc(f, 'skill_status'), { running: true, name: 'wave', last: '' })
  await new Promise((r) => setTimeout(r, 700))
  const status = await rpc(f, 'skill_status')
  assert.equal(status.running, false)
  assert.match(status.last, /^wave: \d+ steps, stopped by steps$/)
  // an e-stop latches at once (the host answers it), and every write after is refused until a resume
  assert.equal(await rpc(f, 'estop', { by: 'carol' }), null)
  assert.deepEqual({ ...(await rpc(f, 'lockout')), at: 0 }, { engaged: true, by: 'carol', at: 0 })
  assert.equal((await rpc(f, 'describe')).estop, true)
  assert.equal(await rpc(f, 'act', { action: { shoulder_pan: 0.1 }, seconds: 0.2 }), 'EStopped: Arm is e-stopped; act waits for a resume')
  await p.done
  assert.equal(p.got.out, 'serving ["wave"]\nend true\n')
  assert.match(p.got.err, /mesh: serving arm1 in tenant lab as a strands-robots device/)
})

test('a resume over the mesh names who approves it, and a person here says yes', async () => {
  const f = new MemFabric()
  const asked: string[] = []
  let yes = true
  const p = start(f, `robot Arm = so101 { mesh: "lab/arm1" }
fn main() {
  var arm = Arm()
  arm.serveFor(2s)
  print(arm.stopped())
}`, async (...a: any[]) => { asked.push(JSON.stringify(a)); return yes })
  assert.ok(await until(() => f.devices.has('lab/arm1')))
  await rpc(f, 'estop', { by: 'carol' })
  assert.equal(await rpc(f, 'resume', {}), 'RequestRefused: a resume names who approves it (approved_by=)')
  yes = false
  assert.equal(await rpc(f, 'resume', { approved_by: 'dave' }), 'RequestRefused: resuming Arm was not approved here')
  yes = true
  assert.equal(await rpc(f, 'resume', { approved_by: 'dave' }), null)
  assert.equal((await rpc(f, 'lockout')).engaged, false)
  assert.ok(asked.some((x) => x.includes('dave asks over the mesh')), asked.join('\n'))
  assert.ok(typeof (await rpc(f, 'act', { action: { shoulder_pan: 0.05 }, steps: 1 })) === 'object')
  await p.done
  assert.equal(p.got.out, 'false\n')
})

test('while its program moves it, a peer\'s move is refused as busy; a stop ends the program\'s run', async () => {
  const f = new MemFabric()
  const p = start(f, `robot Arm = so101 { mesh: "lab/arm1" }
fn main() {
  var arm = Arm()
  let res = arm.run(policy(o => Some(Pose { shoulder_pan: 10deg })), 3s, 50Hz)
  print("{res.stoppedBy} {res.seconds < 2.5s}")
}`)
  assert.ok(await until(() => f.devices.has('lab/arm1')))
  await new Promise((r) => setTimeout(r, 200))
  assert.equal(await rpc(f, 'act', { action: { shoulder_pan: 0.1 } }), 'RequestRefused: Arm is moving under its own program now; it takes act over the mesh while it serves')
  // reads never wait on the program
  assert.ok(Math.abs((await rpc(f, 'observe')).positions[0] - 10 * Math.PI / 180) < 0.05)
  assert.equal(await rpc(f, 'stop', { by: 'bob' }), null)
  await p.done
  assert.equal(p.got.out, 'stopWhen true\n')
})

test('two Tin programs: one serves its arm, the other drives it as a robot in world: mesh and e-stops it', async () => {
  const f = new MemFabric()
  const served = start(f, `robot Arm = so101 { mesh: "lab/arm1" }
fn main() {
  var arm = Arm()
  arm.serveFor(3s)
  print("here {arm.stopped()} {arm.observe().get("shoulder_pan").unwrap() > 10deg}")
}`)
  assert.ok(await until(() => f.devices.has('lab/arm1')))
  const far = start(f, `robot Far = so101 { world: mesh, device: "lab/arm1" }
fn main() {
  var far = Far()
  far.reach(Pose { shoulder_pan: 20deg }, 400ms)
  print("there {far.observe().get("shoulder_pan").unwrap() > 10deg}")
  far.estop()
  print("there {far.stopped()}")
}`)
  await far.done
  assert.equal(far.got.out, 'there true\nthere true\n', far.got.err)
  await served.done
  assert.equal(served.got.out, 'here true true\n')
})

test('a served robot\'s own events go out on the mesh: its state, an e-stop it pressed and a run', async () => {
  const f = new MemFabric()
  const mesh = memMesh(f)
  const ev = await mesh.events!('lab', 'arm1')
  const p = start(f, `robot Arm = so101 { mesh: "lab/arm1" }
fn main() {
  var arm = Arm()
  arm.run(policy(o => Some(Pose { shoulder_pan: 5deg })), 200ms, 50Hz)
  arm.estop()
}`)
  await p.done
  const got: any[] = []
  for (let x = await mesh.next(ev, 50); x; x = await mesh.next(ev, 50)) got.push(JSON.parse(x))
  const names = got.map((e) => e.name)
  assert.ok(names.includes('state'), names.join())
  assert.deepEqual(names.filter((n) => n !== 'state'), ['run.started', 'run.stopped', 'estop'])
  assert.deepEqual(got.find((e) => e.name === 'estop').payload, { engaged: true, by: 'this program' })
  const st = got.find((e) => e.name === 'state').payload
  assert.ok('shoulder_pan.pos' in st && 'gripper.vel' in st && 't' in st && 'seq' in st, JSON.stringify(st))
})

test('the tenant e-stop picks devices by selector, as strands-robots does', async () => {
  assert.ok(selects('device(*)', { id: 'a', type: 'so101', tenant: 'lab' }))
  assert.ok(selects('a', { id: 'a', type: 'so101', tenant: 'lab' }))
  assert.ok(selects('device(id:a,type:so101)', { id: 'a', type: 'so101', tenant: 'lab' }))
  assert.ok(!selects('device(id:b)', { id: 'a', type: 'so101', tenant: 'lab' }))
  assert.ok(!selects('device(type:g1)', { id: 'a', type: 'so101', tenant: 'lab' }))
  assert.ok(!selects('nonsense(', { id: 'a', type: 'so101', tenant: 'lab' }))
  const f = new MemFabric()
  const p = start(f, `robot Arm = so101 { mesh: "lab/arm1" }
fn main() {
  var arm = Arm()
  arm.serveFor(600ms)
  print(arm.stopped())
}`)
  assert.ok(await until(() => f.devices.has('lab/arm1')))
  await memMesh(f).estop('lab', 'device(type:g1)')
  assert.equal((await rpc(f, 'lockout')).engaged, false)
  await memMesh(f).estop('lab', 'device(id:arm1)')
  assert.equal((await rpc(f, 'lockout')).engaged, true)
  await p.done
  assert.equal(p.got.out, 'true\n')
})

test('a real body on a mesh that cannot prove who asks is served observe-only: its writes are refused by name', async () => {
  const told: string[] = []
  const dev = new MountedDevice('lab', 'arm1', { device_type: 'so101', manifest: { joints: [{ name: 'shoulder_pan' }] } }, { observeOnly: 'a real robot on a mesh any peer may join', onEstop: (by) => told.push(`estop ${by}`), publish: (n) => told.push(n) })
  for (const name of ['act', 'hold', 'skill', 'resume']) await assert.rejects(dev.call(name, {}, 100), { message: `arm1 is served observe-only (a real robot on a mesh any peer may join); ${name} is refused` })
  // a stop is never refused
  assert.equal(await dev.call('estop', { by: 'eve' }, 100), null)
  assert.deepEqual(told, ['estop eve', 'estop'])
  assert.deepEqual((await dev.call('observe', {}, 100) as any).names, ['shoulder_pan'])
})

test('a request the program does not answer in time is refused for it', async () => {
  const dev = new MountedDevice('lab', 'arm1', { manifest: { joints: [] } }, { observeOnly: null, onEstop: () => {}, publish: () => {} })
  await assert.rejects(dev.call('hold', {}, 30), /arm1's program did not answer hold within 30 ms/)
  assert.equal(await dev.take(0), null)
})

test('mesh: and skills: are checked where the robot is declared', () => {
  const err = (src: string) => {
    try { compile(src) } catch (e) { if (e instanceof CompileError) return e.diagnostic.message; throw e }
    throw new Error('compiled')
  }
  assert.equal(err('robot Arm = so101 { world: mesh, device: "a/b", mesh: "x/y" }\nfn main() {}'), "Arm is a device on another machine, which serves it; 'mesh' serves a robot of this program")
  assert.equal(err('robot Arm = so101 { mesh: "bad id" }\nfn main() {}'), 'a robot\'s mesh name is a plain string literal "tenant/id"')
  assert.equal(err('robot Arm = so101 { skills: [1] }\nfn main() {}'), "a robot's skills are a list of functions that make a policy")
  assert.equal(err('fn w(): Policy => hold()\nrobot Arm = so101 { skills: [w, w] }\nfn main() {}'), "the skill 'w' is listed twice")
  assert.equal(err('fn w(n: int): Policy => hold()\nrobot Arm = so101 { skills: [w] }\nfn main() { let a = Arm() }'), 'expected () => Policy, found (int) => Policy')
  assert.equal(err('robot Arm = so101 { mesh: "a/b" }\nfn main() { var a = Arm(world: mesh("c/d")) }'), 'Arm is served on the mesh from here; a device on another machine is served by that machine')
})

test('a program that serves no robot imports nothing of the device side', () => {
  const imports = (src: string) => WebAssembly.Module.imports(new WebAssembly.Module(compile(src).wasm as BufferSource)).map((i) => i.name)
  const plain = imports(WAVE + 'robot Arm = so101 { skills: [wave] }\nfn main() {\n  var a = Arm()\n  a.run(a.skill("wave").unwrap(), 1s, 50Hz)\n}')
  assert.ok(!plain.some((n) => n.startsWith('mesh_')), plain.join())
  const served = imports('robot Arm = so101 { mesh: "lab/a" }\nfn main() {\n  var a = Arm()\n  a.serve()\n}')
  assert.ok(served.includes('mesh_mount') && served.includes('mesh_emit') && served.includes('mesh_take'), served.join())
})
