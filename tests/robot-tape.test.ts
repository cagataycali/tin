// Run tapes: every RunResult carries a Tape (the actions and where every joint was after each tick);
// replay(tape) plays it back, arm.verify(tape) checks a replay reproduces it exactly, and tapes save to and
// load from JSON (floats round-trip exactly).
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { lines } from './helpers.ts'
import { nodeFs } from '../src/fs-node.ts'

const dir = mkdtempSync(join(tmpdir(), 'tin-tape-'))
const ARM = 'robot Arm = so101\n'
const RUN = 'let r = arm.run(perturb(policy(o => if o.t < 200ms { None } else { Some(Pose { shoulder_pan: 1rad, gripper: 0.4rad }) }), 4, 0.2rad), 1s, 20Hz)'

test('a run records its tape; replay on a fresh robot reproduces every joint exactly', async () => {
  const out = await lines(`${ARM}fn main() {
  var arm = Arm()
  ${RUN}
  print("{r.tape.q.len} {r.tape.actions.filter(a => a.isNone()).len} {r.tape.robot} {r.tape.hz}")
  var again = Arm()
  print(again.verify(r.tape))
  var b = Arm()
  let s = b.run(replay(r.tape), 2s, 20Hz)
  print("{s.steps} {s.holds}")
  print(replay(r.tape))
}`)
  // 20 ticks, the first 4 hold; replaying for longer holds after the last recorded tick
  assert.deepEqual(out, ['20 4 so101 20.0', 'None', '40 24', 'replay(so101, 20 ticks at 20.0Hz)'])
})

test('save and load round-trip exactly; a tape from somewhere else is checked, not trusted', async () => {
  const path = join(dir, 'wave.tape.json')
  const out = await lines(`${ARM}fn main() {
  var arm = Arm()
  ${RUN}
  match r.tape.save("${path}") { Ok(_) => {}, Err(e) => print(e) }
  match loadTape("${path}") {
    Ok(t) => print(t.diff(r.tape)),
    Err(e) => print(e),
  }
}`, { fs: nodeFs })
  assert.deepEqual(out, ['None'])
  const j = JSON.parse(readFileSync(path, 'utf8'))
  assert.equal(j.tape, 'tin-robot/1')
  assert.equal(j.ticks.length, 20)
  assert.equal(j.ticks[0].a, null)
  // nudge one recorded position by one ulp-ish: verify finds the tick and the joint
  j.ticks[7].q[0] += 1e-12
  const bad = join(dir, 'bad.tape.json')
  writeFileSync(bad, JSON.stringify(j))
  const v = await lines(`${ARM}fn main() {
  var arm = Arm()
  match loadTape("${bad}") {
    Ok(t) => print(arm.verify(t)),
    Err(e) => print(e),
  }
  match parseTape("[1]") {
    Ok(_) => print("?"),
    Err(e) => print(e),
  }
}`, { fs: nodeFs })
  assert.match(v[0], /^Some\("the replay differs from the tape at tick 7: shoulder_pan /)
  assert.match(v[1], /not a robot tape/)
})

test('verify needs the robot where the tape started', async () => {
  const out = await lines(`${ARM}fn main() {
  var arm = Arm()
  ${RUN}
  var moved = Arm()
  moved.act(Pose { elbow_flex: 0.1rad })
  print(moved.verify(r.tape))
}`)
  assert.match(out[0], /differs from the tape at start: elbow_flex/)
})
