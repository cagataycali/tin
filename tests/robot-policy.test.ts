// Learned policies: onnx("<preset>" | path), hub("owner/repo"), remote("https://…") — src/robot-policy.ts and the
// policy_* host imports. Offline: the ONNX graphs here are built byte by byte (tests/onnx-build.ts); the holosoma
// walk runs only when its pinned file and the G1's files are already in the cache (run it once online).
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { createServer } from 'node:http'
import { chmodSync, existsSync, mkdtempSync, writeFileSync } from 'node:fs'
import { homedir, tmpdir } from 'node:os'
import { join } from 'node:path'
import { lines, runTin } from './helpers.ts'
import { unaryOnnx } from './onnx-build.ts'
import { nodeRobotHost } from '../src/robot-mujoco-node.ts'
import { robotAssets } from '../src/robot-assets-load.ts'
import { ROBOTS } from '../src/robots.ts'
import {
  allowedRepos, Holosoma, onnxMetadata, openPolicy, parseSpec, PRESETS, projectedGravity, quatRotateInverse, refuseUnlisted, splitPreset, type Graph,
} from '../src/robot-policy.ts'

const ARM = 'robot Arm = so101\n'
const prog = (body: string, head = ARM) => `${head}\nfn main() {\n  var arm = Arm()\n${body}\n}\n`
const HAVE_ORT = await import('onnxruntime-node').then(() => true, () => false)
const robots = nodeRobotHost()
const dir = mkdtempSync(join(tmpdir(), 'tin-policy-'))
chmodSync(dir, 0o755)
const neg = join(dir, 'neg.onnx')
writeFileSync(neg, unaryOnnx('Neg', 6, { note: 'y = -x' }))
chmodSync(neg, 0o644)

test('a literal spec is checked at compile time: form, preset, parameters, the robot it drives, the world it needs', async () => {
  const cases: [string, RegExp, string?][] = [
    ['onnx("nope")', /unknown ONNX preset 'nope'; known presets: holosoma, microduck/],
    ['onnx("holosoma?speed=1")', /holosoma: unknown parameter 'speed'; known: algorithm, vx, vy, wz/],
    ['onnx("holosoma?vx=fast")', /holosoma\?vx=fast: expected a number/],
    ['onnx("holosoma?algorithm=dqn")', /algorithm must be one of fastsac, ppo, got 'dqn'/],
    ['onnx("holosoma")', /the holosoma preset drives unitree_g1, not so101/],
    ['onnx("holosoma")', /needs the base twist .* only a physics world has/, 'robot Arm = g1\n'],
    ['hub("not a repo")', /expected "owner\/repo"/],
    ['hub("a/b/../../etc/passwd")', /may not leave the repo/],
    ['remote("ftp://x")', /expected an http:\/\/, https:\/\/, ws:\/\/ or wss:\/\//],
  ]
  for (const [f, want, head] of cases) {
    const r = await runTin(prog(`  let r = arm.run(${f}, 1s, 10Hz)`, head))
    assert.equal(r.kind, 'compile', f)
    assert.match(r.error!, want, f)
  }
  // a program's own fn named hub is just a function
  assert.deepEqual(await lines(`${ARM}fn hub(x: string): int => 1\nfn main() { print(hub("a")) }\n`), ['1'])
})

test('preset specs parse like the reference: typed query values, unknown keys refused by name', () => {
  const p = splitPreset('holosoma?vx=0.5&algorithm=ppo')
  assert.ok(p && !('error' in p))
  assert.deepEqual(p.args, { algorithm: 'ppo', vx: 0.5, vy: 0, wz: 0 })
  assert.equal(splitPreset('so101'), undefined) // not a preset name: not this form
  assert.deepEqual(parseSpec('hub', 'lerobot/smolvla_base@abc123/model.onnx'), { k: 'hub', repo: 'lerobot/smolvla_base', revision: 'abc123', file: 'model.onnx' })
  assert.deepEqual(parseSpec('onnx', './walk.onnx'), { k: 'file', path: './walk.onnx' })
  // every preset's pins are complete: a file per choice, a SHA-256 per file, a commit
  for (const pr of PRESETS) {
    assert.match(pr.revision, /^[0-9a-f]{40}$/)
    for (const f of Object.values(pr.files)) assert.match(pr.sha256[f], /^[0-9a-f]{64}$/, f)
  }
})

test('the Hub allowlist has the reference hub.py semantics', () => {
  assert.deepEqual(allowedRepos(' Lerobot/ACT_so101 , pollen-robotics/* '), ['lerobot/act_so101', 'pollen-robotics/*'])
  assert.throws(() => allowedRepos('lerobot'), /not 'owner\/repo' or 'owner\/\*'/)
  assert.throws(() => allowedRepos('*'), /not 'owner\/repo'/) // never a wildcard for everything
  refuseUnlisted('LeRobot/act_so101', 'lerobot/act_so101')
  refuseUnlisted('pollen-robotics/anything', 'pollen-robotics/*')
  assert.throws(() => refuseUnlisted('evil/policy', ''), /TIN_POLICY_REPOS does not allow it \(now: none\).*TIN_POLICY_REPOS=evil\/policy/)
})

test('base-frame math matches the reference: gravity is [0, 0, -1] upright, rotated with the body', () => {
  assert.deepEqual(projectedGravity([1, 0, 0, 0]), [0, 0, -1])
  // 90° roll about x: world -z is body +y... the reference's quat_rotate_inverse
  const s = Math.SQRT1_2, g = projectedGravity([s, s, 0, 0])
  assert.ok(Math.abs(g[0]) < 1e-12 && Math.abs(g[1] + 1) < 1e-12 && Math.abs(g[2]) < 1e-12, String(g))
  assert.throws(() => quatRotateInverse([0, 0, 0, 0], [1, 0, 0]), /zero norm/)
})

test('holosoma: alphabetical terms, 100 inputs, gait clock frozen at (π, π) when standing, gains from the metadata', async () => {
  const g1 = ROBOTS.find((r) => r.id === 'unitree_g1')!
  const names = g1.joints.map((j) => j.name)
  const meta = { dof_names: JSON.stringify(names), kp: JSON.stringify(names.map(() => 40)), kd: JSON.stringify(names.map(() => 2)) }
  const seen: Float32Array[] = []
  const graph: Graph = { inputWidth: 100, async run(x) { seen.push(x); return new Float32Array(29).fill(1) } }
  const dflt = [-0.312, 0, 0, 0.669, -0.363, 0, -0.312, 0, 0, 0.669, -0.363, 0, 0, 0, 0, 0.2, 0.2, 0, 0.6, 0, 0, 0, 0.2, -0.2, 0, 0.6, 0, 0, 0]
  const obs = { q: Float64Array.from(dflt), qd: new Float64Array(29), base: { quat: [1, 0, 0, 0], ang: [0.4, 0, 0] }, period: 0.02, t: 0 }
  const stand = new Holosoma('h', graph, meta, g1, { vx: 0, vy: 0, wz: 0 })
  const out = await stand.act(obs)
  const v = seen[0]
  assert.equal(v.length, 100)
  assert.deepEqual(Array.from(v.slice(0, 29)), new Array(29).fill(0)) // actions: none yet
  assert.ok(Math.abs(v[29] - 0.1) < 1e-7) // base_ang_vel × 0.25
  assert.deepEqual(Array.from(v.slice(32, 35)), [0, 0, 0]) // command ang, lin
  assert.deepEqual(Array.from(v.slice(35, 37)), [-1, -1]) // cos(π, π): standing
  assert.deepEqual(Array.from(v.slice(37, 66)), new Array(29).fill(0)) // dof_pos − default
  assert.deepEqual(Array.from(v.slice(95, 98)), [0, 0, -1]) // projected gravity
  assert.ok(Math.abs(out[3] - (0.669 + 0.25)) < 1e-12) // default + 0.25 · action
  const walk = new Holosoma('h', graph, meta, g1, { vx: 0.5, vy: 0, wz: 0 })
  await walk.act(obs)
  assert.ok(Math.abs(seen[1][33] - 0.5) < 1e-7 && seen[1][35] !== -1) // command_lin_vel, the clock runs
  await assert.rejects(walk.act({ ...obs, base: undefined }), /needs the base twist/)
})

test('onnx("graph.onnx"): joint positions in (rad), one target per joint out, under tin run', { skip: !HAVE_ORT && 'onnxruntime-node is not installed' }, async () => {
  assert.deepEqual(onnxMetadata(unaryOnnx('Neg', 6, { a: 'b' })), { a: 'b' })
  const out = await lines(prog(`  arm.reach(Pose { shoulder_pan: 0.2rad, elbow_flex: -0.1rad }, 1s)
  let p = onnx("${neg}")
  print(p.show())
  let r = arm.run(p, 1s, 10Hz)
  print("{r.steps} {r.holds} {r.stoppedBy}")
  print(r.tape.actions[0].unwrap().get("shoulder_pan").unwrap().rad() < -0.19)`), { robots })
  assert.equal(out[0], `onnx("${neg}")`)
  assert.equal(out[1], '10 0 steps')
  assert.equal(out[2], 'true')
  // a graph of the wrong width is refused when it opens, naming both widths
  const wide = join(dir, 'wide.onnx')
  writeFileSync(wide, unaryOnnx('Neg', 7))
  const r = await runTin(prog(`  arm.run(onnx("${wide}"), 1s, 10Hz)`), { robots })
  assert.equal(r.kind, 'panic')
  assert.match(r.error!, /takes 7 inputs; this plain ONNX form feeds the 6 joint positions/)
})

test('a path built at run time loads only if no other user could have written it', { skip: (!HAVE_ORT && 'onnxruntime-node is not installed') || (process.platform === 'win32' && 'POSIX modes') }, async () => {
  const open = join(dir, 'open.onnx')
  writeFileSync(open, unaryOnnx('Neg', 6))
  chmodSync(open, 0o666)
  const body = (p: string) => prog(`  let path = "${p}".trim()\n  print(arm.run(onnx(path), 1s, 10Hz).steps)`)
  assert.deepEqual(await lines(body(neg), { robots }), ['10'])
  const r = await runTin(body(open), { robots })
  assert.equal(r.kind, 'panic')
  assert.match(r.error!, /no other user could have written it: .*open\.onnx is writable by group or others/)
  // the same file written as a literal is the developer's own choice
  assert.deepEqual(await lines(prog(`  print(arm.run(onnx("${open}"), 1s, 10Hz).steps)`), { robots }), ['10'])
})

test('remote("http://…"): one JSON observation per tick; actions refused (not clipped) by the gate', async () => {
  let asked = 0
  let body: any
  const srv = createServer((req, res) => {
    let data = ''
    req.on('data', (c) => (data += c))
    req.on('end', () => {
      body = JSON.parse(data)
      asked++
      const far = body.t > 0.45
      res.end(JSON.stringify(far ? { targets: { shoulder_pan: 99 } } : asked % 2 ? { targets: { elbow_flex: 0.3 } } : { hold: true }))
    })
  })
  await new Promise<void>((r) => srv.listen(0, '127.0.0.1', r))
  const url = `http://127.0.0.1:${(srv.address() as any).port}/act`
  try {
    const out = await lines(prog(`  let r = arm.run(remote("${url}"), 1s, 10Hz)
  print("{r.steps} {r.holds} {r.stoppedBy}")`), { robots })
    assert.match(out[0], /^5 2 fault: shoulder_pan target 99rad is outside its range/)
    assert.deepEqual(body.joints, ['shoulder_pan', 'shoulder_lift', 'elbow_flex', 'wrist_flex', 'wrist_roll', 'gripper'])
    assert.equal(body.robot, 'so101')
    assert.equal(body.hz, 10)
    assert.equal(body.base, null)
  } finally {
    srv.close()
  }
})

const policyCache = process.env.TIN_CACHE ? join(process.env.TIN_CACHE, 'policies') : join(homedir(), '.tin', 'cache', 'policies')
const robotCache = process.env.TIN_CACHE ? join(process.env.TIN_CACHE, 'robots') : join(homedir(), '.tin', 'cache', 'robots')
const H = PRESETS[0]
const holosomaCached = existsSync(join(policyCache, `hub/${H.repo}/${H.revision}/${H.files.fastsac}.${H.sha256[H.files.fastsac]}`))
const g1Cached = robotAssets('g1')!.files.every(([p, sha]) => existsSync(join(robotCache, robotAssets('g1')!.dir, `${p}.${sha}`)))
const HAVE_MJ = await import('@mujoco/mujoco').then(() => true, () => false)

test('holosoma walks the Menagerie G1 in MuJoCo: the reference gates (stand 10 s at 0.764 m; vx=0.5 → > 3 m)', {
  skip: !HAVE_ORT ? 'onnxruntime-node is not installed' : !HAVE_MJ ? '@mujoco/mujoco is not installed' : !holosomaCached || !g1Cached ? 'holosoma or G1 files not cached (run examples/policies/walk.tin once online)' : false,
}, async () => {
  const run = (vx: number) => lines(`robot Body = g1 { world: mujoco }
fn main() {
  var g1 = Body()
  let x0 = g1.base().unwrap().x
  var low = 9.0
  let r = g1.runUntil(onnx("holosoma?vx=${vx}"), 10s, 50Hz, o => {
    false
  })
  let b = g1.base().unwrap()
  print("{r.steps} {r.stoppedBy} {b.z} {b.x - x0}")
}
`, { robots })
  const [steps, why, z, dx] = (await run(0))[0].split(' ')
  assert.equal(`${steps} ${why}`, '500 steps')
  assert.ok(Math.abs(Number(z) - 0.764) < 0.03, z)
  assert.ok(Math.abs(Number(dx)) < 0.2, dx)
  const walk = (await run(0.5))[0].split(' ')
  assert.ok(Number(walk[2]) > 0.7 && Number(walk[3]) > 3.0, walk.join(' '))
})

test('a preset opened for the wrong robot or a missing world is refused when it opens (specs built at run time)', async () => {
  const fake = { loadGraph: async () => async () => ({ inputWidth: 100, run: async () => new Float32Array(29) }) }
  const so101 = ROBOTS.find((r) => r.id === 'so101')!
  await assert.rejects(openPolicy(fake, 'onnx', 'holosoma', true, so101, undefined), /drives unitree_g1, not so101/)
})

test('hub(): a LeRobot checkpoint is told apart by its files and runs only through the Python world', async () => {
  const so101 = ROBOTS.find((r) => r.id === 'so101')!
  const td = new TextEncoder()
  const fetch = async (url: string) => {
    if (url.includes('/revision/')) return td.encode(JSON.stringify({ sha: 'a'.repeat(40) }))
    if (url.includes('/tree/')) return td.encode(JSON.stringify([{ type: 'file', path: 'config.json', size: 9 }, { type: 'file', path: 'model.safetensors', size: 9, lfs: { oid: 'b'.repeat(64) } }]))
    throw new Error('unexpected ' + url)
  }
  await assert.rejects(openPolicy({ fetch }, 'hub', 'someone/act_so101', false, so101, undefined), /LeRobot \(PyTorch\) checkpoint, which runs only through the Python bridge: declare the robot with \{ world: py \}/)
  const node = { ...robots.policies!, fetch }
  await assert.rejects(openPolicy(node, 'hub', 'someone/act_so101', false, so101, undefined), /declare the robot with \{ world: py \}/)
  // named at run time and not allowed: refused before any download
  await assert.rejects(openPolicy({ ...node, env: () => '' }, 'hub', 'someone/act_so101', true, so101, undefined), /TIN_POLICY_REPOS does not allow it/)
  assert.deepEqual(parseSpec('hub', 'lerobot/smolvla_base?task=pick+up%20the cube&cameras=camera1,camera2'), { k: 'hub', repo: 'lerobot/smolvla_base', revision: undefined, file: undefined, task: 'pick up the cube', cameras: ['camera1', 'camera2'] })
  assert.match((parseSpec('hub', 'a/b?speed=1') as any).error, /unknown parameter 'speed'; known: task .*cameras/)
})

// LeRobot live: a Python with strands_robots[lerobot] (and smolvla) in TIN_TEST_LEROBOT_PYTHON; downloads ~1 GB once
const LEROBOT = process.env.TIN_TEST_LEROBOT_PYTHON
test('hub("lerobot/smolvla_base") drives the SO-101 in { world: py }: strands_robots loads, checks and runs it', { skip: !LEROBOT && 'set TIN_TEST_LEROBOT_PYTHON to a Python with strands_robots[lerobot]' }, async () => {
  const { execFileSync } = await import('node:child_process')
  const prog = join(dir, 'lr.tin')
  const run = (cams: string) => {
    writeFileSync(prog, `robot Arm = so101 { world: py }\nfn main() {\n  var arm = Arm()\n  let r = arm.run(hub("lerobot/smolvla_base?task=pick up the cube${cams}"), 1s, 10Hz)\n  print("{r.steps} {r.holds} {r.stoppedBy}")\n}\n`)
    try { return execFileSync(process.execPath, [join(import.meta.dirname, '../src/cli.ts'), 'run', prog], { encoding: 'utf8', env: { ...process.env, PYTHON: LEROBOT }, stdio: ['ignore', 'pipe', 'pipe'] }) } catch (e: any) { return String(e.stdout) + String(e.stderr) }
  }
  // the reference checks the checkpoint's requirements against the robot: no cameras → refused, naming them and the fix
  assert.match(run(''), /needs camera\(s\) \['camera1', 'camera2', 'camera3'\].*hub\("lerobot\/smolvla_base\?cameras=camera1,camera2,camera3"\)/s)
  assert.equal(run('&cameras=camera1,camera2,camera3').trim().split('\n').pop(), '10 0 steps')
})

// ── onnx("<file>.onnx") on hosts without JavaScript: the graph runs in Tin (std/nn), float32 in and out like onnxruntime ──
import { spawnSync } from 'node:child_process'
import { nativeAvailable } from '../src/native.ts'
import { wasmtime } from './selfhost-helpers.ts'

const tinBin = join(import.meta.dirname, '../bin/tin')
const cli = (args: string[]) => spawnSync(process.execPath, [tinBin, ...args], { encoding: 'utf8', timeout: 300000 })
const NOJS_PROG = (file: string, extra = '') => prog(`  arm.reach(Pose { shoulder_pan: 0.2rad, elbow_flex: -0.1rad }, 1s)
  let r = arm.run(onnx("${file}"), 1s, 10Hz)
  print("{r.steps} {r.holds} {r.stoppedBy}")
  print(r.final)${extra}`)

test('onnx("<file>.onnx") in WASI and native builds: the same run as tin run, bit for bit', { skip: !HAVE_ORT && 'onnxruntime-node is not installed' }, () => {
  const src = join(dir, 'nojs.tin')
  writeFileSync(src, NOJS_PROG(neg))
  const want = cli(['run', src])
  assert.equal(want.status, 0, want.stderr)
  assert.match(want.stdout, /^10 0 steps\n/)
  if (nativeAvailable()) {
    const exe = join(dir, 'nojs-native')
    const b = cli(['build', src, '--native', '-o', exe])
    assert.equal(b.status, 0, b.stderr)
    const got = spawnSync(exe, { encoding: 'utf8' })
    assert.equal(got.stdout, want.stdout)
  }
  if (wasmtime) {
    const wasm = join(dir, 'nojs.wasm')
    const b = cli(['build', src, '--target', 'wasi', '-o', wasm])
    assert.equal(b.status, 0, b.stderr)
    const got = spawnSync(wasmtime, [`--dir=${dir}::${dir}`, wasm], { encoding: 'utf8' })
    assert.equal(got.stdout, want.stdout, got.stderr)
  }
})

test('without JavaScript: hub(), remote(), a wrong width and run-time paths are refused when they open, saying what runs', { skip: !wasmtime && 'no wasmtime' }, () => {
  const cases: [string, RegExp][] = [
    [prog('  arm.run(onnx("' + join(dir, 'wide.onnx') + '"), 1s, 10Hz)'), /takes 7 inputs; this plain ONNX form feeds the 6 joint positions \(rad\)/],
    [prog('  let p = "' + neg + '".trim()\n  arm.run(onnx(p), 1s, 10Hz)'), /a model path built at run time needs tin run/],
    [prog('  arm.run(remote("http://127.0.0.1:9/act"), 1s, 10Hz)'), /remote\("http:\/\/127\.0\.0\.1:9\/act"\): a build for WASI or native runs onnx\("<file>\.onnx"\) and onnx\("holosoma"\) policies; microduck, hub\(\), remote\(\), agidiy\(\) and cosmos\(\) need tin run/],
    [prog('  arm.run(agidiy("agi-wfm/so101-ttt"), 1s, 15Hz)'), /agidiy\("agi-wfm\/so101-ttt"\): a build for WASI or native runs .* remote\(\), agidiy\(\) and cosmos\(\) need tin run/],
  ]
  writeFileSync(join(dir, 'wide.onnx'), unaryOnnx('Neg', 7))
  for (const [i, [src, want]] of cases.entries()) {
    const f = join(dir, `nojs-bad${i}.tin`)
    writeFileSync(f, src)
    const wasm = join(dir, `nojs-bad${i}.wasm`)
    const b = cli(['build', f, '--target', 'wasi', '-o', wasm])
    assert.equal(b.status, 0, b.stderr)
    const r = spawnSync(wasmtime!, [`--dir=${dir}::${dir}`, wasm], { encoding: 'utf8' })
    assert.notEqual(r.status, 0)
    assert.match(r.stderr, want)
  }
})

// the holosoma preset natively: std/nn + the native MuJoCo world's base twist and per-joint gains (robot_base 7..9,
// robot_set -2-2j/-3-2j); the G1 must walk where tin run's onnxruntime walks it
const HOLO_CACHED = existsSync(join(process.env.TIN_CACHE ? join(process.env.TIN_CACHE, 'policies') : join(homedir(), '.tin', 'cache', 'policies'), 'hub/nepyope/holosoma_locomotion'))
test('onnx("holosoma?vx=0.5") in a native build walks the G1 as tin run does (3.87 m in 10 s, within 1 mm)', { skip: (!HAVE_ORT || !nativeAvailable() || !HOLO_CACHED) && 'needs onnxruntime-node, a native toolchain with MuJoCo and the cached holosoma weights' }, () => {
  const src = join(dir, 'walk10.tin')
  writeFileSync(src, `robot Body = g1 { world: mujoco }
fn main() {
  var g1 = Body()
  let start = g1.base().unwrap()
  let r = g1.run(onnx("holosoma?vx=0.5"), 10s, 50Hz)
  let b = g1.base().unwrap()
  print("{r.steps} {r.stoppedBy} {b.x - start.x} {b.z}")
}
`)
  const parse = (out: string) => { const [n, by, dx, z] = out.trim().split(' '); return { n, by, dx: Number(dx), z: Number(z) } }
  const want = cli(['run', src])
  assert.equal(want.status, 0, want.stderr)
  const exe = join(dir, 'walk10-native')
  const b = cli(['build', src, '--native', '-o', exe])
  assert.equal(b.status, 0, b.stderr)
  const got = spawnSync(exe, { encoding: 'utf8', timeout: 120000 })
  assert.equal(got.status, 0, got.stderr)
  const w = parse(want.stdout), g = parse(got.stdout)
  assert.equal(g.n, '500'); assert.equal(g.by, 'steps')
  assert.ok(Math.abs(w.dx - 3.87) < 0.01, `tin run walked ${w.dx} m`)
  assert.ok(Math.abs(g.dx - w.dx) < 1e-3 && Math.abs(g.z - w.z) < 1e-3, `native ${g.dx} m / ${g.z} vs tin run ${w.dx} m / ${w.z}`)
})
