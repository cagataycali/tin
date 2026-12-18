// `robot Arm = so101`: a robot kind from the registry (src/robots.ts, generated from MJCF by
// scripts/robots.mjs). `Arm()` gives a Robot<Arm> carrying the description; `Pose { joint: angle }`
// literals are checked against the declared robots' joints at compile time.
import { test } from 'node:test'
import { readFileSync } from 'node:fs'
import assert from 'node:assert/strict'
import { lines } from './helpers.ts'
import { compile, CompileError } from '../src/compiler.ts'
import { ROBOTS, robotDesc } from '../src/robots.ts'

function compileErr(src: string) {
  try {
    compile(src)
  } catch (e) {
    if (!(e instanceof CompileError)) throw e
    const d = e.diagnostic
    return { message: d.message, notes: d.notes, fix: d.fix }
  }
  throw new Error('expected a compile error')
}

test('the registry: every robot has joints in actuator order, ranges, and a pinned source', () => {
  assert.ok(ROBOTS.length >= 5)
  for (const r of ROBOTS) {
    assert.ok(r.joints.length > 0, r.id)
    assert.match(r.source.sha256, /^[0-9a-f]{64}$/)
    assert.match(r.source.url, /^https:\/\/raw\.githubusercontent\.com\/google-deepmind\/mujoco_menagerie\/[0-9a-f]{40}\//)
    for (const j of r.joints) assert.ok(j.lo < j.hi && j.vmax > 0, `${r.id}.${j.name}`)
  }
  assert.deepEqual(robotDesc('so101')!.joints.map((j) => j.name), ['shoulder_pan', 'shoulder_lift', 'elbow_flex', 'wrist_flex', 'wrist_roll', 'gripper'])
  assert.equal(robotDesc('so101_follower')!.id, 'so101')
})

test('a robot declaration opens with Name() and carries its description', async () => {
  assert.deepEqual(await lines(`robot Arm = so101
fn describe(a: Robot<Arm>): string => "{a.kind}/{a.model}: {a.joints.len} joints"
fn main() {
  let arm = Arm()
  print(describe(arm))
  print(arm.jointNames()[2])
  match arm.joint("gripper") {
    Some(j) => print(j.hi > j.lo)
    None => print("missing")
  }
  print(arm.joint("nope"))
}`), ['Arm/so101: 6 joints', 'elbow_flex', 'true', 'None'])
})

test('an alias works, and an unknown robot is an error with the registry and a fix', async () => {
  assert.deepEqual(await lines('robot Leader = so101_follower\nfn main() { print(Leader().model) }'), ['so101'])
  const e = compileErr('robot Arm = so10\nfn main() { }')
  assert.equal(e.message, "unknown robot 'so10'")
  assert.ok(e.notes[0].includes('so101, so100, panda'))
  // so101 and so100 are both one letter away, and they are different arms: no fix picks one
  assert.equal(e.fix, undefined)
  assert.equal(compileErr('robot Arm = pandda\nfn main() { }').fix?.text, 'panda')
})

test('robot names start uppercase; `robot` stays an ordinary name elsewhere', async () => {
  assert.match(compileErr('robot arm = so101\nfn main() { }').message, /robot names start with an uppercase letter/)
  assert.deepEqual(await lines('fn main() {\n  let robot = 3\n  print(robot + 1)\n}'), ['4'])
})

test('Pose literals: joints by name, Angle values, show, get, with', async () => {
  assert.deepEqual(await lines(`robot Arm = so101
fn main() {
  let p = Pose { shoulder_pan: 0.5rad, elbow_flex: 30deg }
  print(p)
  print(p.get("elbow_flex") == Some(30deg))
  print(p.get("gripper"))
  print(p.with("gripper", 1rad).with("shoulder_pan", 0rad))
  print(Pose {})
}`), [
    'Pose { shoulder_pan: 0.5rad, elbow_flex: 0.5235987755982988rad }',
    'true',
    'None',
    'Pose { shoulder_pan: 0rad, elbow_flex: 0.5235987755982988rad, gripper: 1rad }',
    'Pose {}',
  ])
})

test('an unknown joint is a compile error naming the robot, its joints and the nearest name', () => {
  const e = compileErr('robot Arm = so101\nfn main() { print(Pose { shoulder_pann: 1rad }) }')
  assert.equal(e.message, "Arm (so101) has no joint 'shoulder_pann'")
  assert.deepEqual(e.notes, ['Arm joints: shoulder_pan, shoulder_lift, elbow_flex, wrist_flex, wrist_roll, gripper'])
  assert.equal(e.fix?.text, 'shoulder_pan')
})

test('with two robots a joint must belong to one of them', async () => {
  assert.deepEqual(await lines('robot A = so101\nrobot B = panda\nfn main() { print(Pose { joint1: 1rad, gripper: 0rad }.joints()) }'), ['["joint1", "gripper"]'])
  const e = compileErr('robot A = so101\nrobot B = panda\nfn main() { print(Pose { zz: 1rad }) }')
  assert.equal(e.message, "no robot has a joint 'zz' (checked A, B)")
  assert.equal(e.notes.length, 2)
})

test('a joint target is an Angle, set once', () => {
  const e = compileErr('robot Arm = so101\nfn main() { print(Pose { elbow_flex: 1 }) }')
  assert.equal(e.message, 'expected Angle, found int')
  // 1 could be radians or degrees: the note says both, no fix picks (newcomer report 2026-11-28)
  assert.equal(e.fix, undefined)
  assert.ok(e.notes.some((n: string) => n.includes('0.5rad or 30deg')))
  assert.match(compileErr('robot Arm = so101\nfn main() { print(Pose { gripper: 1rad, gripper: 0rad }) }').message, /set twice/)
})

test('the parser names only the fields a robot declaration takes', () => {
  const msg = compileErr('robot Arm = so101 { 5: 1 }\nfn main() { }').message
  assert.match(msg, /a robot field \(world, port, calibration, scene, device, mesh, skills\)/)
  const checker = readFileSync(new URL('../src/checker.ts', import.meta.url), 'utf8')
  const robot = checker.slice(checker.indexOf("if (d.k === 'robot')"), checker.indexOf("if (d.k === 'server')"))
  assert.deepEqual([...robot.matchAll(/f\.name === '(\w+)'/g)].map((m) => m[1]).filter((n, i, all) => all.indexOf(n) === i).sort(), ['calibration', 'device', 'mesh', 'port', 'scene', 'skills', 'world'])
})

test('robot fields are refused until they mean something', () => {
  assert.match(compileErr('robot Arm = so101 { hz: 50Hz }\nfn main() { }').message, /'hz' is not a robot field/)
})

test('a robot model is not a robot: a method on it says how to make one, and a tool cannot take it', () => {
  const m = compileErr(`robot Arm = so101
fn main() {
  let a = Arm {}
  a.act(1)
}`)
  assert.equal(m.message, "no method 'act' for Arm")
  assert.deepEqual(m.notes, ['Arm names a robot model (so101); the robot itself is a Robot<Arm>: `var arm = Arm()`, then `arm.act(...)`'])
  const t = compileErr(`robot Arm = so101
/// Wave.
tool fn wave(arm: Arm): string => "waved"
agent Pilot { model: "mock", tools: [wave] }
fn main() { print(Pilot("wave")) }`)
  assert.equal(t.message, 'Arm names a robot model, not data a model can send')
  assert.deepEqual(t.notes, ["lend the robot for one question: `arm.ask(Agent, goal)`, or list `Arm.verbs` in the agent's tools"])
})
