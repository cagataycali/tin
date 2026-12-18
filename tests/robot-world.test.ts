// `robot Arm = so101 { world: mujoco }`: the robot lives in another world behind the robot_* host imports
// (src/robot-host.ts, MuJoCo). The language side is the same: the gate, the loop and
// the policies run in Tin; only the world's step is the host's. A kin-only program never imports robot_*.
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { existsSync } from 'node:fs'
import { join } from 'node:path'
import { homedir } from 'node:os'
import { compile, CompileError } from '../src/compiler.ts'
import { unsupportedOnWasi } from '../src/wasi.ts'
import { runTin } from './helpers.ts'

const err = (src: string) => {
  try {
    compile(src)
  } catch (e) {
    if (e instanceof CompileError) return e.diagnostic
    throw e
  }
}

test('world: kin | mujoco | py | feetech | mesh; anything else is an error with the nearest name', () => {
  const d = err('robot Arm = so101 { world: mujoko }\nfn main() { }\n')!
  assert.equal(d.message, "a robot's world is one of kin, mujoco, py, feetech, mesh")
  assert.equal(d.fix?.text, 'mujoco')
  assert.equal(err('robot Arm = so101 { world: kin }\nfn main() { var a = Arm()\n a.act(Pose { gripper: 0.1rad }) }\n'), undefined)
})

test('only a program with another world imports robot_*: kin programs still build for WASI and native', () => {
  const kin = compile('robot Arm = so101\nfn main() {\n  var a = Arm()\n  a.act(Pose { gripper: 0.1rad })\n}\n').wasm
  assert.deepEqual(unsupportedOnWasi(kin), [])
  const mj = compile('robot Arm = so101 { world: mujoco }\nfn main() {\n  var a = Arm()\n  a.act(Pose { gripper: 0.1rad })\n}\n').wasm
  assert.ok(unsupportedOnWasi(mj).some((r) => /robot worlds other than the built-in kinematic one/.test(JSON.stringify(r))))
})

test('without a world host, opening a mujoco robot panics with the reason', async () => {
  const r = await runTin('robot Arm = so101 { world: mujoco }\nfn main() {\n  var a = Arm()\n}\n')
  assert.equal(r.kind, 'panic')
  assert.match(r.error!, /Arm: cannot open the mujoco world: robot world 'mujoco' is not available on this host/)
})

const cached = existsSync(join(homedir(), '.tin/cache/robots/robotstudio_so101'))
test('a policy runs the SO-101 in MuJoCo, through the same loop and gate (when the Menagerie files are cached)', { skip: !cached && 'Menagerie so101 not cached (tin run downloads it on first use)' }, async () => {
  const { nodeRobotHost } = await import('../src/robot-mujoco-node.ts')
  const src = `robot Arm = so101 { world: mujoco }
fn main() {
  var arm = Arm()
  arm.safe("shoulder_pan", -0.3rad, 0.3rad)
  let r = arm.run(policy(o => Some(Pose { shoulder_pan: 1rad })), 2s, 50Hz)
  print("{arm.world} {r.steps} {r.stoppedBy} {r.final.t}")
  print(r.final.at("shoulder_pan").rad())
}
`
  const a = await runTin(src, { robots: nodeRobotHost() } as any)
  assert.equal(a.error, undefined, a.error)
  const out = a.out.trim().split('\n')
  assert.equal(out[0], 'mujoco 100 steps 2s')
  // the gate clipped the target to the safe bound; the physics brought the joint close to it
  assert.ok(Math.abs(Number(out[1]) - 0.3) < 0.05, out[1])
  const b = await runTin(src, { robots: nodeRobotHost() } as any)
  assert.equal(b.out, a.out)
})
