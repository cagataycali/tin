// The built-in kinematic world ("kin", src/robot-prelude.ts): observe/act/reach/wait on a Robot.
// Each joint is a first-order servo (τ = 40 ms) with the description's speed limit, held in its
// hard range, integrated in 2 ms substeps — plain Tin, so deterministic and the same on every host.
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { lines, runTin } from './helpers.ts'
import { compile, CompileError } from '../src/compiler.ts'

const ARM = 'robot Arm = so101\n'
const prog = (body: string, decls = '') => `${ARM}${decls}\nfn main() {\n  var arm = Arm()\n${body}\n}\n`
const rad = (s: string) => Number(s.replace(/rad$/, ''))

test('a robot opens at rest: every joint at 0 (or inside its range), t = 0', async () => {
  const out = await lines(prog(`  let o = arm.observe()
  print(o.t)
  print(o.joints.len)
  for j in o.joints { print("{j.name} {j.position.rad()} {j.velocity}") }`))
  assert.equal(out[0], '0ms')
  assert.equal(out[1], '6')
  for (const l of out.slice(2)) assert.match(l, / 0\.0 0\.0$/)
})

test('act writes targets and lets one 20 ms period pass; the speed limit holds', async () => {
  const out = await lines(prog(`  arm.act(Pose { shoulder_pan: 1rad })
  let o = arm.observe()
  print(o.t)
  print(o.at("shoulder_pan"))
  print(o.at("elbow_flex"))
  arm.act(Pose { shoulder_pan: 1rad })
  print(arm.observe().at("shoulder_pan"))`))
  assert.equal(out[0], '20ms')
  // vmax 4 rad/s × 20 ms = 0.08 rad: the servo would go further, the speed limit stops it
  assert.ok(Math.abs(rad(out[1]) - 0.08) < 1e-9, out[1])
  assert.equal(rad(out[2]), 0)
  assert.ok(Math.abs(rad(out[3]) - 0.16) < 1e-9, out[3])
})

test('a small move is the servo, not the limit: 1 − e^(−20/40) of the way', async () => {
  const out = await lines(prog(`  arm.act(Pose { elbow_flex: 0.01rad })
  print(arm.observe().at("elbow_flex").rad())`))
  assert.ok(Math.abs(Number(out[0]) - 0.01 * (1 - Math.exp(-0.5))) < 1e-12, out[0])
})

test('reach ramps there over the given time and settles; joints left out hold', async () => {
  const out = await lines(prog(`  arm.act(Pose { wrist_flex: 0.2rad })
  arm.wait(1s)
  arm.reach(Pose { shoulder_pan: 1rad, elbow_flex: 30deg }, 1s)
  arm.wait(300ms)
  let o = arm.observe()
  print(o.t)
  print(o.at("shoulder_pan").rad())
  print(o.at("elbow_flex").deg())
  print(o.at("wrist_flex").rad())
  print(arm.target())`))
  assert.equal(out[0], '2.32s')
  assert.ok(Math.abs(Number(out[1]) - 1) < 1e-3, out[1])
  assert.ok(Math.abs(Number(out[2]) - 30) < 0.05, out[2])
  assert.ok(Math.abs(Number(out[3]) - 0.2) < 1e-6, out[3])
  assert.match(out[4], /^Pose \{ shoulder_pan: 1rad, /)
})

test('a target outside the hard range is clipped to it; the joint never leaves its range', async () => {
  const out = await lines(prog(`  arm.reach(Pose { shoulder_pan: 3rad }, 500ms)
  arm.wait(2s)
  print(arm.observe().at("shoulder_pan").rad())
  print(arm.target().get("shoulder_pan").or(0rad).rad())`))
  assert.ok(Number(out[0]) <= 1.91986 && Number(out[0]) > 1.9198, out[0])
  assert.equal(Number(out[1]), 1.91986)
})

test('the same program gives the same trajectory, bit for bit', async () => {
  const src = prog(`  for i in 0..50 {
    arm.act(Pose { shoulder_pan: sin(float(i) * 0.3) * 1rad, gripper: 0.5rad })
    print(arm.observe().at("shoulder_pan").rad())
  }`)
  const a = await lines(src)
  const b = await lines(src)
  assert.equal(a.length, 50)
  assert.deepEqual(a, b)
})

test('a joint the robot lacks: a compile error for a literal written for this arm, a panic for one built at run time', async () => {
  let msg = ''
  try {
    compile(`${ARM}robot Dog = unitree_go2\nfn main() {\n  var arm = Arm()\n  arm.act(Pose { FR_hip_joint: 0.1rad })\n}\n`)
  } catch (e) {
    if (!(e instanceof CompileError)) throw e
    msg = e.diagnostic.message
  }
  // both robots are declared, but this Pose goes to Arm: it is checked against Arm only
  assert.equal(msg, "Arm (so101) has no joint 'FR_hip_joint'")
  const r = await runTin(prog('  arm.act(Pose { shoulder_pan: 0.1rad }.with("elbow", 0.2rad))'))
  assert.equal(r.kind, 'panic')
  assert.match(r.error!, /Arm has no joint 'elbow' \(it has shoulder_pan, shoulder_lift, elbow_flex/)
})

test('a target that is not a finite angle never reaches the joint', async () => {
  const r = await runTin(prog('  let z = 0.0\n  arm.act(Pose { shoulder_pan: (z / z) * 1rad })'))
  assert.equal(r.kind, 'panic')
  assert.match(r.error!, /the target for 'shoulder_pan' is not a finite angle/)
})

test('a robot is a resource: `let arm` moves it, and every name for it sees the one robot', async () => {
  const out = await lines(`${ARM}fn nudge(a: Robot<Arm>) { a.act(Pose { shoulder_pan: 0.2rad }) }
fn main() {
  let arm = Arm()
  let same = arm
  arm.act(Pose { shoulder_pan: 0.1rad })
  nudge(same)
  print(arm.target().get("shoulder_pan"))
  print(same.observe().t)
}\n`)
  assert.deepEqual(out, ['Some(0.2rad)', '40ms'])
})

test('a robot cannot be replaced through a parameter the caller holds too', async () => {
  const r = await runTin(`${ARM}fn swap(a: inout Robot<Arm>) { a = Arm() }\nfn main() {\n  var arm = Arm()\n  swap(&arm)\n}\n`)
  assert.equal(r.kind, 'compile')
  assert.match(r.error!, /'a' is a resource the caller holds too; it cannot be replaced here/)
})

test('a function can drive a robot it is given with inout', async () => {
  const out = await lines(prog('  home(&arm)\n  print(arm.observe().t)', 'fn home<R>(a: inout Robot<R>) {\n  a.reach(Pose { shoulder_pan: 0rad }, 100ms)\n}'))
  assert.equal(out[0], '100ms')
})
