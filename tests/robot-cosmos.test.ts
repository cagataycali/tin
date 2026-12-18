// cosmos("edge-policy?task=…"): Cosmos 3 action policies over the OpenPI websocket (src/robot-cosmos.ts). Offline against
// tests/fixtures/openpi-fake.mjs; live on a Thor with TIN_LIVE_COSMOS_POLICY=ws://<thor>:8462.
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { lines, runTin } from './helpers.ts'
import { nodeRobotHost, nodePolicyHost } from '../src/robot-mujoco-node.ts'
import { packMsg, unpackMsg, f32, parseCosmosSpec } from '../src/robot-cosmos.ts'
// @ts-ignore a plain .mjs fixture
import { startOpenPi } from './fixtures/openpi-fake.mjs'

const hostWith = (env: Record<string, string>) => ({ ...nodeRobotHost(), policies: { ...nodePolicyHost(), env: (n: string) => env[n] } })
const prog = (body: string, head = 'robot Arm = panda\n') => `${head}\nfn main() {\n  var arm = Arm()\n${body}\n}\n`

test('msgpack: maps, strings, floats, ints, bins and OpenPI ndarrays round-trip', () => {
  const v = { a: 1, b: -3, c: 1.5, d: 'héllo', e: [true, false, null], f: new Uint8Array([1, 2, 3]), big: 70000 }
  assert.deepEqual(unpackMsg(packMsg(v)), v)
  assert.deepEqual(unpackMsg(packMsg(f32([1, 2, 3, 4, 5, 6], [2, 3]))), [[1, 2, 3], [4, 5, 6]])
  assert.throws(() => unpackMsg(new Uint8Array([0x92, 1])), /truncated/)
})

test('a cosmos() spec is checked at compile time: name, parameters, the robot', async () => {
  assert.match(parseCosmosSpec('nope') as any && (parseCosmosSpec('nope') as any).error, /expected a policy name: edge-policy, nano-policy/)
  assert.match((parseCosmosSpec('edge-policy?colour=red') as any).error, /unknown parameter 'colour'/)
  const r = await runTin(prog('  let r = arm.run(cosmos("edge-policy?task=x"), 1s, 15Hz)', 'robot Arm = so101\n'))
  assert.match(r.error ?? '', /the Cosmos DROID policy acts for the Franka Panda; this program's robot is so101/)
  const b = await runTin(prog('  let r = arm.run(cosmos("edge-pol"), 1s, 15Hz)'))
  assert.match(b.error ?? '', /expected a policy name/)
})

test('cosmos(): observations go out in DROID form, the chunk plays row by row at 15 Hz through the gate', async () => {
  const fake = await startOpenPi()
  try {
    const out = await lines(prog(`  let r = arm.run(cosmos("edge-policy?task=put+the+cube+in+the+bowl&steps=4"), 3s, 15Hz)
  print("{r.steps} {r.stoppedBy}")
  print(arm.observe().joints[3].position)`), { robots: hostWith({ COSMOS_POLICY_URL: fake.url }) })
    assert.equal(out[0], '45 steps')
    assert.equal(fake.log.connects, 1)
    // 45 ticks of a 32-row chunk: asked twice
    assert.equal(fake.log.obs.length, 2)
    const o = fake.log.obs[0] as any
    assert.equal(o.prompt, 'put the cube in the bowl')
    assert.deepEqual(o.sampling_params, { num_inference_steps: 4 })
    assert.equal(o['observation/joint_position'].length, 7)
    for (const cam of ['exterior_image_1_left', 'exterior_image_2_left', 'wrist_image_left']) assert.ok(o[`observation/${cam}`], cam)
    // joint4 moved from its start toward -1.8 rad
    assert.ok(Number(out[1].replace('rad', '')) < -1.0, out[1])
  } finally { await fake.close() }
})

test('cosmos(): a server error stops the run with the message; a non-joint action space is refused', async () => {
  const bad = await startOpenPi({ error: true })
  try {
    const r = await runTin(prog('  let r = arm.run(cosmos("edge-policy"), 1s, 15Hz)\n  print(r.stoppedBy)'), { robots: hostWith({ COSMOS_POLICY_URL: bad.url }) })
    assert.match((r.out ?? '') + (r.error ?? ''), /Internal inference error/)
  } finally { await bad.close() }
  const eef = await startOpenPi({ space: 'eef_pose' })
  try {
    const r = await runTin(prog('  let r = arm.run(cosmos("edge-policy"), 1s, 15Hz)\n  print(r.stoppedBy)'), { robots: hostWith({ COSMOS_POLICY_URL: eef.url }) })
    assert.match((r.out ?? '') + (r.error ?? ''), /acts in eef_pose, not joint positions/)
  } finally { await eef.close() }
})

test('cosmos(): fps sets how fast rows play (5 fps: one 32-row chunk lasts 6.4 s), blend eases a new chunk in from the last target', async () => {
  assert.match((parseCosmosSpec('edge-policy?fps=0') as any).error, /fps is a whole number of rows per second 1–30, not '0'/)
  assert.match((parseCosmosSpec('edge-policy?blend=40') as any).error, /blend is a whole number of rows 0–32, not '40'/)
  const fake = await startOpenPi({ rows: 8, target: [0.1, 0, 0, -0.2, 0, 0.1, 0] })
  try {
    // 8-row chunks at 15 fps on a 15 Hz loop: a new chunk every 8 ticks; with blend the arm never jumps at the seams
    const out = await lines(prog(`  let r = arm.run(cosmos("edge-policy?fps=15&blend=4"), 2s, 15Hz)
  print("{r.steps} {r.stoppedBy}")`), { robots: hostWith({ COSMOS_POLICY_URL: fake.url }) })
    assert.equal(out[0], '30 steps')
    assert.equal(fake.log.obs.length, 4)
  } finally { await fake.close() }
  const slow = await startOpenPi()
  try {
    await lines(prog(`  let r = arm.run(cosmos("edge-policy?fps=5"), 3s, 15Hz)`), { robots: hostWith({ COSMOS_POLICY_URL: slow.url }) })
    assert.equal(slow.log.obs.length, 1)
  } finally { await slow.close() }
})
