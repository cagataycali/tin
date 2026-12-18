// Model output may move a robot only through arm.drive (where the gate refuses and the operator approved
// the drive). A reply reaching the pose of act/reach or the policy of run/runUntil is a compile error
// (src/taint.ts ROBOT_SINKS); matching the reply against the program's own poses is fine.
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { compile, CompileError } from '../src/compiler.ts'

const HEAD = 'robot Arm = so101\ntype Where = { rad: float, left: bool }\nagent A { model: "mock" }\n'
function err(body: string, decls = ''): string | undefined {
  try {
    compile(`${HEAD}${decls}\nfn main() {\n  var arm = Arm()\n  let w: Where = A.ask("where?")\n${body}\n}\n`)
  } catch (e) {
    if (e instanceof CompileError) return e.diagnostic.message + '\n' + e.diagnostic.notes.join('\n')
    throw e
  }
  return undefined
}

test('a reply chosen pose, reach target, sequence or policy built from it is refused at compile time', () => {
  for (const body of [
    '  arm.act(Pose { shoulder_pan: w.rad * 1rad })',
    '  arm.reach(Pose { elbow_flex: 0rad }.with("shoulder_pan", w.rad * 1rad), 1s)',
    '  let r = arm.run(sequence([step(Pose { shoulder_pan: w.rad * 1rad }, 1s)]), 2s, 50Hz)',
    '  let r = arm.runUntil(perturb(sequence([step(Pose { shoulder_pan: w.rad * 1rad }, 1s)]), 1, 0.1rad), 2s, 50Hz, o => false)',
    '  go(&arm, w.rad)',
  ]) {
    const m = err(body, 'fn go<R>(a: inout Robot<R>, x: float) {\n  a.act(Pose { gripper: x * 1rad })\n}')
    assert.ok(m, body)
    assert.match(m!, /^in main: a value from a model's reply moves a robot outside arm\.ask and arm\.drive/, body)
    assert.match(m!, /lend the agent the robot: `arm\.ask\(Agent, goal\)`/)
  }
})

test('a reply may choose between the program\'s own poses; a robot an agent drove stays usable', () => {
  assert.equal(err('  if w.left { arm.act(Pose { shoulder_pan: 0.5rad }) } else { arm.act(Pose { shoulder_pan: -0.5rad }) }'), undefined)
  assert.equal(err(`  let d = arm.drive(A, "wave", 3)
  arm.act(Pose { shoulder_pan: 0rad })
  arm.reach(Pose { elbow_flex: 10deg }, 1s)
  let r = arm.run(hold(), 1s, 10Hz)
  print(d.notes)`), undefined)
})
