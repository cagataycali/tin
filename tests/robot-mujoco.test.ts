// The MuJoCo world (src/robot-mujoco.ts) behind the backend contract: real physics from Google
// DeepMind's official WebAssembly build (@mujoco/mujoco, pinned). Offline: an inline MJCF arm for the
// physics, a scripted fetch for the asset hash check; the Menagerie SO-101/Go2 cases run only when
// their verified files are already in the cache (TIN_CACHE or ~/.tin/cache), and say so when skipped.
import { test as nodeTest } from 'node:test'
import assert from 'node:assert/strict'
import { existsSync } from 'node:fs'
import { homedir } from 'node:os'
import { join } from 'node:path'
import { MujocoWorld, listMujocoRobots } from '../src/robot-mujoco.ts'
import { loadMujocoNode, nodeAssetStore } from '../src/robot-mujoco-node.ts'
import { loadRobotFiles, robotAssets, sha256hex } from '../src/robot-assets-load.ts'
import { ROBOTS, type RobotDesc } from '../src/robots.ts'

const HAVE = await import('@mujoco/mujoco').then(() => true, () => false)
const skip = HAVE ? false : '@mujoco/mujoco (optional dependency) is not installed: npm install'
const test = (name: string, ...rest: any[]) => (typeof rest[0] === 'function' ? nodeTest(name, { skip }, rest[0]) : nodeTest(name, { ...rest[0], skip: skip || rest[0].skip }, rest[1]))

const TWO: RobotDesc = {
  id: 'two', aliases: [], category: 'arm', note: 'test', gripper: [],
  joints: [{ name: 'a', kind: 'hinge', lo: -2, hi: 2, vmax: 4 }, { name: 'b', kind: 'hinge', lo: -2, hi: 2, vmax: 4 }],
  source: { url: 'inline', sha256: '', license: 'test' },
}
const XML = `<mujoco><option timestep="0.002"/><worldbody><geom type="plane" size="1 1 .1"/>
<body pos="0 0 .1"><joint name="a" axis="0 0 1"/><geom type="capsule" fromto="0 0 0 .2 0 0" size=".02"/>
<body pos=".2 0 0"><joint name="b" axis="0 1 0"/><geom type="capsule" fromto="0 0 0 .2 0 0" size=".02"/></body></body></worldbody>
<actuator><position joint="b" kp="20" kv="1"/><position joint="a" kp="20" kv="1"/></actuator></mujoco>`

const run = async () => {
  const w = MujocoWorld.fromXml(await loadMujocoNode(), TWO, XML)
  const trace: number[] = []
  for (let k = 0; k < 50; k++) {
    w.write(0, Float64Array.of(Math.sin(k * 0.1), 0.5))
    w.step(0.02)
    const s = w.read(0)
    trace.push(s.t, ...s.q, ...s.qd)
  }
  w.close()
  return trace
}

test('mujoco: targets drive the actuators by joint name (not actuator order), the clock is exact', async () => {
  const w = MujocoWorld.fromXml(await loadMujocoNode(), TWO, XML)
  assert.equal(w.name, 'mujoco')
  assert.equal(w.paced, false)
  w.write(0, Float64Array.of(0.3, -0.4))
  for (let k = 0; k < 100; k++) w.step(0.02)
  const s = w.read(0)
  assert.equal(s.t, 1000 * 0.002)
  assert.ok(Math.abs(s.q[0] - 0.3) < 0.02, `a reached ${s.q[0]}`)
  assert.ok(Math.abs(s.q[1] + 0.4) < 0.05, `b reached ${s.q[1]} (gravity sag allowed)`)
  assert.equal(w.read(0).t, s.t, 'read never advances time')
  w.close()
})

test('mujoco: the same program gives bit-identical trajectories (tapes can compare)', async () => {
  assert.deepEqual(await run(), await run())
})

test('mujoco: a wrong-length write and a second robot are errors, not silent', async () => {
  const w = MujocoWorld.fromXml(await loadMujocoNode(), TWO, XML)
  assert.throws(() => w.write(0, Float64Array.of(1)), /expected 2 targets/)
  assert.throws(() => w.add(ROBOTS[0]), /holds one robot/)
  w.close()
})

test('assets: every listed robot has a registry description; a byte that does not match its hash is refused', async () => {
  for (const id of listMujocoRobots()) assert.ok(ROBOTS.some((r) => r.id === id), id)
  const a = robotAssets('so101_follower')!
  assert.equal(a.id, 'so101')
  assert.equal(a.license, 'Apache-2.0')
  const one = { ...a, files: [a.files.find((f) => f[0] === 'scene.xml')!] }
  await assert.rejects(loadRobotFiles(one, { fetch: async () => new TextEncoder().encode('<mujoco/>') }), /expected sha256 .* refusing to load it/)
  assert.equal(await sha256hex(new Uint8Array()), 'e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855')
})

const cached = (id: string) => {
  const root = process.env.TIN_CACHE ? join(process.env.TIN_CACHE, 'robots') : join(homedir(), '.tin', 'cache', 'robots')
  const a = robotAssets(id)!
  return a.files.every(([p, sha]) => existsSync(join(root, a.dir, `${p}.${sha}`)))
}
const offline = async () => { throw new Error('network is off in npm test') }

for (const id of ['so101', 'unitree_go2', 'unitree_g1', 'stretch3']) {
  test(`mujoco: Menagerie ${id} loads from the verified cache and holds a target`, { skip: cached(id) ? false : `${id} files not cached (run any MuJoCo robot program once online)` }, async () => {
    const desc = ROBOTS.find((r) => r.id === id)!
    const w = await MujocoWorld.open(await loadMujocoNode(), desc, { store: nodeAssetStore(), fetch: offline })
    const tg = Float64Array.from(w.read(0).q)
    // a mobile base drives both wheels a turn-ish (a small step is lost in the base's friction and caster)
    const wheels = id === 'stretch3'
    tg[0] += wheels ? 3 : 0.4
    if (wheels) tg[1] += 3
    for (let k = 0; k < (wheels ? 100 : 50); k++) { w.write(0, tg); w.step(0.02) }
    const s = w.read(0)
    assert.equal(s.q.length, desc.joints.length)
    assert.ok(Math.abs(s.q[0] - tg[0]) < (wheels ? 0.4 : 0.1), `${desc.joints[0].name} at ${s.q[0]}, target ${tg[0]}`)
    if (id === 'unitree_go2') assert.ok(w.base(0)!.pos[2] > 0.05, 'the base stays above the floor')
    if (id === 'unitree_g1') assert.ok(w.base(0)!.pos[2] > 0.5, `the G1 starts from its stand keyframe: pelvis at ${w.base(0)!.pos[2]}`)
    if (id === 'stretch3') {
      assert.equal(desc.joints[0].name, 'joint_left_wheel')
      assert.ok(Math.hypot(w.base(0)!.pos[0], w.base(0)!.pos[1]) > 0.05, `turning both wheels moves the base: ${w.base(0)!.pos}`)
    }
    w.close()
  })
}

test('render: a camera frame is RGBA, deterministic, and shows the robot where MuJoCo put it', async () => {
  const xml = `<mujoco><worldbody><geom type="plane" size="1 1 .1"/><camera name="top" pos="0 0 2" xyaxes="1 0 0 0 1 0"/>
<body pos="0 0 .3"><joint name="a" axis="0 0 1"/><joint name="b" axis="0 1 0"/><geom type="box" size=".2 .2 .2" rgba="1 0 0 1"/></body></worldbody>
<actuator><position joint="a" kp="20"/><position joint="b" kp="20"/></actuator></mujoco>`
  const w = MujocoWorld.fromXml(await loadMujocoNode(), TWO, xml)
  const f = w.render('top', 64, 48)
  assert.equal(f.rgba.length, 64 * 48 * 4)
  const at = (x: number, y: number) => Array.from(f.rgba.subarray(4 * (y * 64 + x), 4 * (y * 64 + x) + 4))
  const c = at(32, 24)
  assert.ok(c[0] > 150 && c[1] < 40 && c[2] < 40, `the red box is in the middle of the top camera: ${c}`)
  assert.notDeepEqual(at(1, 1).slice(0, 3), c.slice(0, 3), 'the corner is floor, not box')
  assert.deepEqual(w.render('top', 64, 48).rgba, f.rgba, 'same scene → same bytes')
  const free = w.render(undefined, 64, 48)
  assert.equal(free.rgba.length, 64 * 48 * 4)
  assert.throws(() => w.render('nope'), /no camera 'nope' \(the model has top/)
  w.close()
})
