// The safety gate every write to a robot passes (src/robot-prelude.ts __robot_gate): estop → unknown
// joint → finite → hard range → safe bounds → speed (agents) → validators. The program's own code is
// clipped to the ranges; a write from a model (arm.tool(), next slice) is refused instead.
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { lines, runTin } from './helpers.ts'

const ARM = 'robot Arm = so101\n'
const prog = (body: string, decls = '') => `${ARM}${decls}\nfn main() {\n  var arm = Arm()\n${body}\n}\n`

test('safe bounds narrow a joint: the program is clipped to them, and they must sit inside the hard range', async () => {
  const out = await lines(prog(`  arm.safe("elbow_flex", -30deg, 30deg)
  arm.reach(Pose { elbow_flex: 80deg }, 500ms)
  arm.wait(1s)
  print(arm.target().get("elbow_flex").or(0rad).deg())
  print(arm.observe().at("elbow_flex").deg() <= 30.0)`))
  assert.ok(Math.abs(Number(out[0]) - 30) < 1e-9, out[0])
  assert.equal(out[1], 'true')
  for (const [args, msg] of [['"elbow_flex", 30deg, -30deg', /wrong way round/], ['"elbow_flex", -3rad, 0rad', /must be inside its range/], ['"elbo", 0rad, 1rad', /no joint 'elbo'/]]) {
    const r = await runTin(prog(`  arm.safe(${args})`))
    assert.equal(r.kind, 'panic', String(args))
    assert.match(r.error!, msg as RegExp)
  }
})

test('a validator can refuse a write: act panics with its reason, a run ends with a fault and holds', async () => {
  const v = `  arm.validate((p, o) => match p.get("gripper") {
    Some(g) => if g > 0.5rad { Some("gripper wider than 0.5rad") } else { None },
    None => None,
  })`
  const r = await runTin(prog(`${v}\n  arm.act(Pose { gripper: 0.4rad })\n  print("ok")\n  arm.act(Pose { gripper: 0.6rad })`))
  assert.equal(r.out, 'ok\n')
  assert.equal(r.kind, 'panic')
  assert.match(r.error!, /gripper wider than 0.5rad/)
  const out = await lines(prog(`${v}
  let r = arm.run(policy(o => Some(Pose { gripper: o.t / 1s * 1rad })), 2s, 10Hz)
  print("{r.steps} {r.stoppedBy}")`))
  // the target reaches 0.6 rad at t = 0.6 s: tick 6 is refused, 6 ticks ran
  assert.deepEqual(out, ['6 fault: gripper wider than 0.5rad'])
})

test('a validator sees the clipped pose and the current observation', async () => {
  const out = await lines(prog(`  arm.validate((p, o) => {
    print("{p} at {o.t}")
    None
  })
  arm.act(Pose { shoulder_pan: 9rad })
  arm.act(Pose { gripper: 0.1rad })`))
  assert.deepEqual(out, ['Pose { shoulder_pan: 1.91986rad } at 0ms', 'Pose { gripper: 0.1rad } at 20ms'])
})

test('estop latches: joints hold where they are, writes are refused, a run ends at once; resume clears it', async () => {
  const out = await lines(prog(`  arm.act(Pose { shoulder_pan: 1rad })
  arm.estop()
  let here = arm.observe().at("shoulder_pan")
  arm.wait(1s)
  print(arm.observe().at("shoulder_pan") == here)
  print(arm.stopped())
  let r = arm.run(policy(o => Some(Pose { shoulder_pan: 1rad })), 1s, 50Hz)
  print("{r.steps} {r.stoppedBy}")
  arm.resume()
  let s = arm.run(policy(o => Some(Pose { shoulder_pan: 1rad })), 1s, 50Hz)
  print("{s.steps} {s.stoppedBy}")`))
  assert.deepEqual(out, ['true', 'true', '0 estop', '50 steps'])
  const r = await runTin(prog('  arm.estop()\n  arm.act(Pose { shoulder_pan: 1rad })'))
  assert.equal(r.kind, 'panic')
  assert.match(r.error!, /emergency-stopped \(arm.resume\(\) clears it\)/)
})

test('a refused pose changes nothing, even its valid joints', async () => {
  const out = await lines(prog(`  arm.validate((p, o) => if p.get("wrist_roll").isSome() { Some("no wrist") } else { None })
  let r = arm.run(policy(o => Some(Pose { shoulder_pan: 1rad, wrist_roll: 1rad })), 1s, 50Hz)
  print(r.stoppedBy)
  print(arm.target())`))
  assert.equal(out[0], 'fault: no wrist')
  assert.match(out[1], /^Pose \{ shoulder_pan: 0rad, /)
})

test('tin caps shows the robots, their joints, and robot.move on whatever moves one', async () => {
  const { compile } = await import('../src/compiler.ts')
  const { formatReport } = await import('../src/caps.ts')
  const c = compile('robot Arm = so101\nagent D { model: "mock" }\nfn still() { print("no motion") }\nfn main() {\n  var arm = Arm()\n  let d = arm.drive(D, "wave", 2)\n  still()\n}\n')
  const r = c.capabilities.report()
  assert.deepEqual(r.robots, [{ name: 'Arm', id: 'so101', joints: ['shoulder_pan', 'shoulder_lift', 'elbow_flex', 'wrist_flex', 'wrist_roll', 'gripper'] }])
  assert.deepEqual(r.main, ['model', 'output', 'robot.move'])
  const text = formatReport(r)
  assert.match(text, /robots\n  Arm = so101  6 joints: shoulder_pan, /)
  assert.match(text, /from a model:    only through arm\.drive/)
  // a program that never moves its robot has no robot.move
  const idle = compile('robot Arm = so101\nfn main() {\n  let arm = Arm()\n  print(arm.observe().t)\n}\n').capabilities.report()
  assert.deepEqual(idle.main, ['output'])
})
