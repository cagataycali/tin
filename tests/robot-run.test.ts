// The control loop: arm.run(policy, seconds, hz) / runUntil, RunResult, and the policy forms written in
// Tin (policy(f), sequence, chunked, hold, perturb) — src/robot-prelude.ts. The built-in world's clock
// is virtual, so a run takes no wall time and repeats exactly.
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { lines, runTin } from './helpers.ts'

const ARM = 'robot Arm = so101\n'
const prog = (body: string, decls = '') => `${ARM}${decls}\nfn main() {\n  var arm = Arm()\n${body}\n}\n`
const WAVE = 'fn wave(o: Observation): Option<Pose> => Some(Pose { shoulder_pan: 0.5rad * sin(o.t / 1s * 2.0) })'

test('the couple-of-lines run: steps = round(seconds × hz), on a virtual clock', async () => {
  const out = await lines(prog(`  let r = arm.run(policy(wave), 5s, 50Hz)
  print("{r.steps} steps, {r.holds} holds, {r.misses} misses, stopped by {r.stoppedBy}, {r.seconds} at {r.hz}")
  print(r.final.t)`, WAVE))
  assert.deepEqual(out, ['250 steps, 0 holds, 0 misses, stopped by steps, 5s at 50Hz', '5s'])
})

test('a policy returning None is a hold: counted, nothing written, never a miss', async () => {
  const out = await lines(prog(`  arm.reach(Pose { elbow_flex: 0.3rad }, 200ms)
  let r = arm.run(policy(o => if o.t < 1s { Some(Pose { shoulder_pan: 0.2rad }) } else { None }), 2s, 10Hz)
  print("{r.steps} {r.holds} {r.misses}")
  print(r.final.at("elbow_flex").rad() > 0.299)
  print(arm.run(hold(), 1s, 25Hz).holds)`))
  assert.equal(out[0], '20 12 0')
  assert.equal(out[1], 'true')
  assert.equal(out[2], '25')
})

test('runUntil stops before the first tick where the condition holds', async () => {
  const out = await lines(prog(`  let r = arm.runUntil(policy(o => Some(Pose { shoulder_pan: 1.5rad })), 10s, 50Hz, o => o.at("shoulder_pan") > 1rad)
  print("{r.steps} {r.stoppedBy}")
  print(r.final.at("shoulder_pan") > 1rad)`))
  const [steps, why] = out[0].split(' ')
  assert.equal(why, 'stopWhen')
  // 1 rad at vmax 4 rad/s is 0.25 s = 12.5 ticks; the servo's lag adds a few
  assert.ok(Number(steps) >= 13 && Number(steps) < 30, out[0])
  assert.equal(out[1], 'true')
})

test('a sequence ramps waypoint to waypoint from where the run started, then holds the last', async () => {
  const out = await lines(prog(`  arm.reach(Pose { elbow_flex: 0.4rad }, 300ms)
  arm.wait(500ms)
  let p = sequence([step(Pose { elbow_flex: 0rad }, 1s), step(Pose { elbow_flex: 30deg, gripper: 0.5rad }, 500ms)])
  print(p)
  let half = arm.run(p, 500ms, 100Hz)
  print(arm.target().get("elbow_flex").or(0rad).rad())
  let rest = arm.run(p, 2s, 100Hz)
  print(rest.final.at("elbow_flex").deg())
  print(rest.final.at("gripper").rad())`))
  assert.equal(out[0], 'sequence(2 steps)')
  // tick 49 of 100 in the first 1 s ramp from 0.4 → 0: 0.4 × (1 − 0.49)
  assert.ok(Math.abs(Number(out[1]) - 0.4 * (1 - 0.49)) < 1e-9, out[1])
  // the second run starts again from its own start (0.2 rad) and ends on the last waypoint
  assert.ok(Math.abs(Number(out[2]) - 30) < 0.01, out[2])
  assert.ok(Math.abs(Number(out[3]) - 0.5) < 1e-3, out[3])
})

test('chunked plays a chunk one action per tick and asks again every n ticks (or when it runs out)', async () => {
  const out = await lines(prog(`  let r = arm.run(chunked(o => {
    print("ask {o.t}")
    [Pose { shoulder_pan: 0.1rad }, Pose { shoulder_pan: 0.2rad }, Pose { shoulder_pan: 0.3rad }]
  }, 2), 100ms, 50Hz)
  print("{r.steps} {r.holds}")
  let e = arm.run(chunked(o => [], 3), 100ms, 50Hz)
  print("{e.steps} {e.holds}")`))
  assert.deepEqual(out, ['ask 0ms', 'ask 40ms', 'ask 80ms', '5 0', '5 5'])
})

test('perturb adds seeded noise: the same seed repeats exactly, another seed differs, and the range still holds', async () => {
  const run = (seed: number) => lines(prog(`  let r = arm.run(perturb(policy(o => Some(Pose { shoulder_pan: 1.9rad, elbow_flex: 0rad })), ${seed}, 0.2rad), 1s, 50Hz)
  print(r.final.at("elbow_flex").rad())
  print(r.final.at("shoulder_pan").rad() <= 1.91986)`))
  const a = await run(7), b = await run(7), c = await run(8)
  assert.deepEqual(a, b)
  assert.notEqual(a[0], c[0])
  assert.ok(Math.abs(Number(a[0])) <= 0.2 && Number(a[0]) !== 0, a[0])
  assert.equal(a[1], 'true')
})

test('a pose the robot refuses mid-run ends the run with a fault, not a crash', async () => {
  const out = await lines(prog(`  let r = arm.run(policy(o => Some(Pose { shoulder_pan: 0.1rad }.with(if o.t < 100ms { "gripper" } else { "grip" }, 0.1rad))), 1s, 50Hz)
  print(r.steps)
  print(r.stoppedBy)
  print(arm.target().get("shoulder_pan").or(0rad) == r.final.at("shoulder_pan"))
  print(arm.target().get("shoulder_pan").or(0rad) < 0.1rad)`))
  assert.equal(out[0], '5')
  assert.match(out[1], /^fault: Arm has no joint 'grip' \(it has shoulder_pan/)
  // a fault leaves the robot in its safe state: every joint holds where it is (short of the 0.1 rad it was heading to)
  assert.equal(out[2], 'true')
  assert.equal(out[3], 'true')
})

test('the rate must be positive', async () => {
  const r = await runTin(prog('  let r = arm.run(hold(), 1s, 0Hz)'))
  assert.equal(r.kind, 'panic')
  assert.match(r.error!, /a run needs a rate above 0Hz/)
})

test('two runs of the same program give the same trajectory', async () => {
  const src = prog(`  let r = arm.run(perturb(policy(wave), 3, 0.05rad), 2s, 200Hz)
  for j in r.final.joints { print("{j.name} {j.position.rad()} {j.velocity}") }`, WAVE)
  assert.deepEqual(await lines(src), await lines(src))
})

test('examples/robots print the same under tin run, wasmtime (WASI 0.2) and as a native executable', async (t) => {
  const { spawnSync } = await import('node:child_process')
  const { mkdtempSync, readdirSync } = await import('node:fs')
  const { join } = await import('node:path')
  const { tmpdir } = await import('node:os')
  const root = join(import.meta.dirname, '..')
  const tin = join(root, 'bin/tin')
  const hasWasmtime = spawnSync('wasmtime', ['--version']).status === 0
  if (!hasWasmtime) return t.skip('wasmtime is not installed')
  const dir = mkdtempSync(join(tmpdir(), 'tin-robot-'))
  for (const f of readdirSync(join(root, 'examples/robots')).filter((f) => f.endsWith('.tin'))) {
    const src = join(root, 'examples/robots', f)
    const want = spawnSync(tin, ['run', src], { encoding: 'utf8' })
    assert.equal(want.status, 0, want.stderr)
    const w = join(dir, f + '.wasm')
    assert.equal(spawnSync(tin, ['build', '--target', 'wasi', src, '-o', w]).status, 0)
    assert.equal(spawnSync('wasmtime', [w], { encoding: 'utf8' }).stdout, want.stdout, `${f} under wasmtime`)
    const n = join(dir, f + '.bin')
    const b = spawnSync(tin, ['build', '--native', src, '-o', n], { encoding: 'utf8' })
    if (b.status !== 0 && /cc|clang|zig/i.test(b.stderr)) continue // no C toolchain here
    assert.equal(b.status, 0, b.stderr)
    assert.equal(spawnSync(n, [], { encoding: 'utf8' }).stdout, want.stdout, `${f} native`)
  }
})

test('a function where a policy goes is policy(f): arm.run(wave, 5s, 50Hz), and a lambda too', async () => {
  const out = await lines(prog(`  print(arm.run(wave, 5s, 50Hz).steps)
  print(arm.run(o => None, 1s, 10Hz).holds)
  print(arm.runUntil(wave, 1s, 10Hz, o => false).steps)`, WAVE))
  assert.deepEqual(out, ['250', '10', '10'])
})

// onnx(...), hub(...) and remote(...) policies: tests/robot-policy.test.ts
