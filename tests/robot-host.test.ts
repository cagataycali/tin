// The robot_* host imports (src/host.ts → src/robot-host.ts → a World): what the robot prelude calls to
// run a robot in a world other than the built-in kinematic one. Driven here through runtime source
// (compile's extraSource, the same privilege the prelude has) until the prelude routes Robot<R> to them. The
// program calls it by a plain name: a library function starting __ is not a program's to name.
import { test as nodeTest } from 'node:test'
import assert from 'node:assert/strict'
import { compile } from '../src/compiler.ts'
import { instantiate } from '../src/runtime.ts'
import { unsupportedOnWasi } from '../src/wasi.ts'
import { MujocoWorld } from '../src/robot-mujoco.ts'
import { loadMujocoNode } from '../src/robot-mujoco-node.ts'
import type { RobotHost } from '../src/robot-host.ts'
import type { RobotDesc } from '../src/robots.ts'

const HAVE = await import('@mujoco/mujoco').then(() => true, () => false)
const skip = HAVE ? false : '@mujoco/mujoco (optional dependency) is not installed: npm install'
const test = (name: string, f: () => Promise<void>) => nodeTest(name, { skip }, f)

const ONE: RobotDesc = { id: 'one', aliases: [], category: 'arm', note: 'test', gripper: [], joints: [{ name: 'a', kind: 'hinge', lo: -2, hi: 2, vmax: 4 }], source: { url: 'inline', sha256: '', license: 'test' } }
const XML = `<mujoco><option gravity="0 0 0"/><worldbody><body><joint name="a" axis="0 0 1"/><geom type="capsule" fromto="0 0 0 .2 0 0" size=".02"/></body></worldbody><actuator><position joint="a" kp="20" kv="1"/></actuator></mujoco>`
const inline: RobotHost = { async open(kind, world) {
  if (world !== 'mujoco' || kind !== 'one') throw new Error(`no ${kind} in ${world}`)
  return MujocoWorld.fromXml(await loadMujocoNode(), ONE, XML)
} }

const RUNTIME = `
fn robotSim(kind: string) {
  let h = __host_robot_open(kind, "mujoco")
  if h == 0 { print("refused: " + __host_robot_error()); return }
  __host_robot_set(h, 0, 0.5)
  for k in 0..50 { __host_robot_step(h, 0.02) }
  print("t={__host_robot_time(h)} q={__host_robot_q(h, 0)} base={__host_robot_base(h, 0)}")
  __host_robot_close(h)
}`

const run = async (kind: string, robots?: RobotHost) => {
  const { wasm } = compile(`fn main() { robotSim("${kind}") }`, 'test.tin', { extraSource: RUNTIME })
  let out = ''
  const inst = await instantiate(wasm, { write: (t) => (out += t), robots })
  await inst.run()
  return { out: out.trim(), wasm }
}

test('robot_* imports: open a MuJoCo world, set a target, step, read it back', async () => {
  const { out } = await run('one', inline)
  const m = out.match(/^t=(\S+) q=(\S+) base=(\S+)$/)
  assert.ok(m, out)
  assert.equal(Number(m[1]), 1)
  assert.ok(Math.abs(Number(m[2]) - 0.5) < 0.01, out)
  assert.equal(m[3], 'NaN', 'a fixed-base robot has no base pose')
  assert.equal((await run('one', inline)).out, out, 'deterministic')
})

test('robot_* imports: an unknown robot or a host without worlds answers 0 with the reason (no crash)', async () => {
  assert.equal((await run('nope', inline)).out, 'refused: no nope in mujoco')
  assert.match((await run('one')).out, /^refused: robot world 'mujoco' is not available on this host/)
})

nodeTest('robot_* imports are refused at build time for --target wasi with a reason; --native answers them (src/native/robot.c)', async () => {
  const { wasm } = compile(`fn main() { robotSim("one") }`, 'test.tin', { extraSource: RUNTIME })
  const why = unsupportedOnWasi(wasm)
  assert.equal(why.length, 1)
  assert.match(why[0], /robot worlds other than the built-in kinematic one/)
  assert.deepEqual(unsupportedOnWasi(wasm, 'abi'), [])
})
