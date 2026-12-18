// agidiy("<model>"): agi.diy's served policies as a Tin Policy (src/robot-agidiy.ts). Offline: a local stand-in for
// api.agi.diy (tests/fixtures/agidiy-fake.mjs) speaks the REST lease and agi-wire/1; no test here spends anything.
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { existsSync } from 'node:fs'
import { homedir } from 'node:os'
import { join } from 'node:path'
import { lines, runTin } from './helpers.ts'
import { nodeRobotHost, nodePolicyHost } from '../src/robot-mujoco-node.ts'
import { ROBOTS } from '../src/robots.ts'
import { encodeJpeg } from '../src/jpeg.ts'
import { sceneNamed } from '../src/robot-scenes.ts'
import { ChunkQueue, decodeFrame, encodeFrame, parseAgidiySpec, unitMap, KNOWN } from '../src/robot-agidiy.ts'
// @ts-ignore a plain .mjs fixture
import { startFake, KEY } from './fixtures/agidiy-fake.mjs'

const HAVE_MUJOCO = await import('@mujoco/mujoco').then(() => true, () => false)
const so101 = ROBOTS.find((r) => r.id === 'so101')!
const ARM = 'robot Arm = so101\n'
const prog = (body: string, head = ARM) => `${head}\nfn main() {\n  var arm = Arm()\n${body}\n}\n`
const hostWith = (env: Record<string, string>, extra: object = {}) => {
  const base = nodeRobotHost()
  const ph = nodePolicyHost()
  return { ...base, policies: { ...ph, env: (n: string) => env[n], agidiy: { ...ph.agidiy, ...extra } } }
}

test('a literal agidiy() spec is checked at compile time: model form, parameters, the robot', async () => {
  const cases: [string, RegExp, string?][] = [
    ['agidiy("so101 ttt")', /expected an agi.diy model id like "agi-wfm\/so101-ttt" or "hf:owner\/repo\[@revision\]"/],
    ['agidiy("agi-wfm/so101-ttt?speed=1")', /unknown parameter 'speed'; known: task .*merge .*refill .*record .*max_tokens .*cameras/],
    ['agidiy("agi-wfm/so101-ttt?merge=rtc")', /merge is append .* or aligned .*got 'rtc'/],
    ['agidiy("agi-wfm/so101-ttt?refill=-1")', /refill is seconds from 0 to 10, got '-1'/],
    ['agidiy("agi-wfm/so101-ttt?refill=11")', /refill is seconds from 0 to 10, got '11'/],
    ['agidiy("agi-wfm/so101-ttt?record=yes")', /record is true or false/],
    ['agidiy("agi-wfm/so101-ttt?max_tokens=0")', /max_tokens is a whole number of tokens from 1 to 200000/],
    ['agidiy("agi-wfm/so101-ttt?cameras=front=top")', /cameras takes model:world pairs/],
    ['agidiy("agi-wfm/so101-ttt?task=a&task=b")', /'task' is given twice/],
    ['agidiy("agi-wfm/so101-ttt")', /agi.diy serves SO-101 policies; this program's robot is unitree_g1/, 'robot Body = g1\n'],
  ]
  for (const [f, want, head] of cases) {
    const r = await runTin(prog(`  let r = arm.run(${f}, 1s, 15Hz)`, head?.replace('Body', 'Arm')))
    assert.equal(r.kind, 'compile', f)
    assert.match(r.error!, want, f)
  }
  // a program's own fn named agidiy is just a function
  assert.deepEqual(await lines(`${ARM}fn agidiy(x: string): int => 1\nfn main() { print(agidiy("a")) }\n`), ['1'])
})

test('spec values: defaults, decoded task (only when it opens), camera map, hf: ids', () => {
  assert.deepEqual(parseAgidiySpec('agi-wfm/so101-ttt'), { model: 'agi-wfm/so101-ttt', task: '', refill: 0.75, record: true, maxTokens: 3200, cameras: {} })
  const s = parseAgidiySpec('hf:cagataydev/ttt-act-so101@main?task=pick+up%20the%20x&merge=aligned&refill=0&record=false&max_tokens=64&cameras=front:top,wrist:', true)
  assert.deepEqual(s, { model: 'hf:cagataydev/ttt-act-so101@main', task: 'pick up the x', refill: 0, record: false, maxTokens: 64, cameras: { front: 'top', wrist: '' }, merge: 'aligned' })
  assert.match((parseAgidiySpec('a/b?task=%E0%A4%A', true) as any).error, /not valid percent-encoding/)
  assert.match((parseAgidiySpec('a/b?task=' + 'x'.repeat(513), true) as any).error, /513 characters; agi.diy takes at most 512/)
  assert.ok(!('error' in parseAgidiySpec('a/b?task=' + 'x'.repeat(513)))) // compile time leaves the task to the open
})

test('units: the flagship rows are in the blue follower\'s calibration (agi.diy\'s own vector: pan 32.78 → 30°)', () => {
  const s = KNOWN[0].normPerDeg!
  const u = unitMap('so101-normalized-v1', so101, s)
  const rad = u.toRad([30 * s[0], -40 * s[1], 20 * s[2], 70 * s[3], 10 * s[4], 50])
  ;[30, -40, 20, 70, 10].forEach((d, i) => assert.ok(Math.abs((rad[i] * 180) / Math.PI - d) < 1e-9, `joint ${i}`))
  const g = so101.joints[5]
  assert.ok(Math.abs(rad[5] - (g.lo + 0.5 * (g.hi - g.lo))) < 1e-12, 'gripper: percent of its range')
  const back = u.toModel(rad)
  back.forEach((x, i) => assert.ok(Math.abs(x - [30 * s[0], -40 * s[1], 20 * s[2], 70 * s[3], 10 * s[4], 50][i]) < 1e-9))
  // without a calibration: the description's range onto −100…100 (0 is mid-range, ±100 the limits)
  const x = unitMap('so101-normalized-v1', so101)
  assert.deepEqual(x.toModel(so101.joints.map((j) => j.lo)).map((v) => Math.round(v)), [-100, -100, -100, -100, -100, 0])
  assert.deepEqual(x.toModel(so101.joints.map((j) => j.hi)).map((v) => Math.round(v)), [100, 100, 100, 100, 100, 100])
  // degrees + gripper percent
  const d = unitMap('so101-degrees-gripper-percent-v1', so101)
  assert.ok(Math.abs(d.toRad([90, 0, 0, 0, 0, 0])[0] - Math.PI / 2) < 1e-12)
  assert.throws(() => unitMap('so101-radians', so101), /does not map/)
  assert.throws(() => unitMap('so101-normalized-v1', ROBOTS.find((r) => r.id !== 'so101' && r.joints.length !== 6)!), /6-joint SO-101/)
})

test('the queue: append plays each chunk whole and in order; aligned drops the rows that elapsed and replaces the future', () => {
  const rows = (from: number, n: number) => Array.from({ length: n }, (_, i) => [from + i])
  const a = new ChunkQueue(15)
  assert.equal(a.drained, true)
  a.merge(rows(0, 4), 0, 'append')
  assert.deepEqual([a.take(1 / 15), a.take(1 / 15)], [[0], [1]])
  assert.equal(a.cursor, 2)
  a.merge(rows(100, 3), 2, 'append')
  const out = []
  while (!a.drained) out.push(a.take(1 / 15)![0])
  assert.deepEqual(out, [2, 3, 100, 101, 102])
  // aligned: asked at cursor 1, landed at cursor 3 → its first 2 rows are in the past
  const b = new ChunkQueue(15)
  b.merge(rows(0, 8), 0, 'aligned')
  b.take(1 / 15); b.take(1 / 15); b.take(1 / 15)
  b.merge(rows(100, 6), 1, 'aligned')
  const o2 = []
  while (!b.drained) o2.push(b.take(1 / 15)![0])
  assert.deepEqual(o2, [102, 103, 104, 105])
  // a faster run interpolates between rows: 30 Hz plays each 15 Hz row and the midpoint after it
  const c = new ChunkQueue(15)
  c.merge([[0], [10], [20]], 0, 'append')
  const o3 = []
  while (!c.drained) o3.push(c.take(1 / 30)![0])
  assert.deepEqual(o3, [0, 5, 10, 15, 20, 20])
  // a queue that ran dry restarts at the new chunk's first row
  c.merge([[7], [8]], c.cursor, 'append')
  assert.deepEqual(c.take(1 / 15), [7])
})

test('agi-wire/1 framing: u32 LE header length, JSON header space-padded to ×4, then the blobs', () => {
  const f = encodeFrame({ type: 'obs', a: 1 }, [new Uint8Array([1, 2, 3])])
  const hlen = new DataView(f.buffer).getUint32(0, true)
  assert.equal(hlen % 4, 0)
  const { header, body } = decodeFrame(f)
  assert.deepEqual(header, { type: 'obs', a: 1 })
  assert.deepEqual(Array.from(body), [1, 2, 3])
  assert.throws(() => decodeFrame(new Uint8Array([200, 0, 0, 0, 1])), /runs past its end/)
})

test('a run: lease → wire → chunks at 15 Hz, state in normalized units, cursor sent, lease ended, tokens counted', async () => {
  const fake = await startFake()
  const tape: any[] = []
  try {
    const robots = hostWith({ AGI_API_KEY: KEY, AGI_API_URL: fake.url }, { tape: (r: any) => tape.push(r) })
    const out = await lines(prog(`  let r = arm.run(agidiy("agi-wfm/so101-ttt?task=pick+up+the+x+piece"), 4s, 15Hz)
  print("{r.steps} {r.holds} {r.stoppedBy}")
  print("{r.final.at("elbow_flex").deg().fixed(1)}")`), { robots })
    assert.equal(out[0], '60 0 steps')
    // asked at 0, then with ≤ 0.75 s left: 32 rows, 21 played → ask at cursor 21; 53 → ask at 53 (3 asks for 60 ticks)
    assert.deepEqual(fake.log.obs.map((o: any) => o.cursor), [0, 21, 53])
    assert.equal(fake.log.obs[0].task, 'pick up the x piece')
    assert.equal(fake.log.obs[0].state.length, 6)
    assert.equal(fake.log.tokens, 96)
    assert.deepEqual(fake.log.leases[0], { model: 'agi-wfm/so101-ttt', ttl_s: 660, record: true })
    // the synthetic chunks ramp elbow_flex to 30 normalized by row 48 (calibrated: 30 / 1.0336 = 29.0°)
    assert.ok(Math.abs(Number(out[1]) - 30 / 1.0336) < 1.5, out[1])
    await new Promise((r) => setTimeout(r, 50))
    assert.deepEqual(fake.log.ended, ['ses_fake1'])
    assert.deepEqual(tape.map((r) => r.k), ['lease', 'hello', 'obs', 'chunk', 'obs', 'chunk', 'obs', 'chunk', 'end'])
    assert.equal(tape.at(-1).usd, 0.0096)
  } finally {
    await fake.close()
  }
})

test('refused, never clipped: a row outside the range faults the run; the spend cap stops before the next ask', async () => {
  const fake = await startFake({ target: [300, 0, 0, 0, 0, 0], units: 'so101-degrees-gripper-percent-v1', execution: 'sequential' })
  try {
    const robots = hostWith({ AGI_API_KEY: KEY, AGI_API_URL: fake.url })
    const out = await lines(prog(`  let r = arm.run(agidiy("agi-wfm/so101-ttt"), 3s, 15Hz)
  print("{r.stoppedBy}")`), { robots })
    assert.match(out[0], /^fault: shoulder_pan target .* is outside its range/)
  } finally {
    await fake.close()
  }
  const f2 = await startFake()
  try {
    const robots = hostWith({ AGI_API_KEY: KEY, AGI_API_URL: f2.url })
    const r = await runTin(prog(`  let r = arm.run(agidiy("agi-wfm/so101-ttt?max_tokens=40"), 4s, 15Hz)`), { robots })
    assert.equal(r.kind, 'panic')
    assert.match(r.error!, /^agidiy\("agi-wfm\/so101-ttt\?max_tokens=40"\): the spend cap of this run is 40 tokens \(\$0\.0040\); 32 are spent and the next chunk is 32/)
    assert.equal(f2.log.tokens, 32)
    await new Promise((res) => setTimeout(res, 50))
    assert.deepEqual(f2.log.ended, ['ses_fake1'], 'the lease ends on a fault too')
  } finally {
    await f2.close()
  }
})

test('no key, a bad key, no credits: errors name the fix and never print the key', async () => {
  const fake = await startFake()
  try {
    let r = await runTin(prog(`  arm.run(agidiy("agi-wfm/so101-ttt"), 1s, 15Hz)`), { robots: hostWith({ AGI_API_URL: fake.url }) })
    assert.match(r.error!, /^agidiy\("agi-wfm\/so101-ttt"\): needs an agi.diy API key: set AGI_API_KEY \(create one at https:\/\/api.agi.diy\/dashboard; on tin.ad: tin secrets set AGI_API_KEY\)/)
    const bad = 'agi_sk_live_SECRETSECRETSECRET'
    r = await runTin(prog(`  arm.run(agidiy("agi-wfm/so101-ttt"), 1s, 15Hz)`), { robots: hostWith({ AGI_API_KEY: bad, AGI_API_URL: fake.url }) })
    assert.match(r.error!, /unauthorized: .* set AGI_API_KEY to a key from https:\/\/api.agi.diy\/dashboard/)
    assert.ok(!r.error!.includes(bad))
  } finally {
    await fake.close()
  }
  const poor = await startFake({ refuse: { status: 402, body: { error: 'insufficient_credits', message: 'The grant is spent.' } } })
  try {
    const r = await runTin(prog(`  arm.run(agidiy("agi-wfm/so101-ttt"), 1s, 15Hz)`), { robots: hostWith({ AGI_API_KEY: KEY, AGI_API_URL: poor.url }) })
    assert.match(r.error!, /insufficient_credits: The grant is spent\. — the account has no tokens left/)
  } finally {
    await poor.close()
  }
})

test('a recorded tape replays: the same chunks give the same run, tick for tick', async () => {
  const first = await startFake()
  const tape: any[] = []
  const body = `  let r = arm.run(agidiy("agi-wfm/so101-ttt?merge=aligned"), 3s, 15Hz)
  print(r.tape.json().stringify())`
  let a: string[]
  try {
    a = await lines(prog(body), { robots: hostWith({ AGI_API_KEY: KEY, AGI_API_URL: first.url }, { tape: (r: any) => tape.push(r) }) })
  } finally {
    await first.close()
  }
  const again = await startFake({ tape })
  try {
    const b = await lines(prog(body), { robots: hostWith({ AGI_API_KEY: KEY, AGI_API_URL: again.url }) })
    assert.deepEqual(b, a)
    assert.equal(again.log.obs.length, tape.filter((r) => r.k === 'chunk').length)
  } finally {
    await again.close()
  }
})

test('the JPEG encoder: baseline, decodable, the frame it was given (sips decodes it on macOS)', { skip: process.platform !== 'darwin' && 'sips is macOS only' }, async () => {
  const { execFileSync } = await import('node:child_process')
  const { mkdtempSync, writeFileSync, readFileSync } = await import('node:fs')
  const { join } = await import('node:path')
  const { tmpdir } = await import('node:os')
  const w = 37, h = 21, rgba = new Uint8Array(w * h * 4)
  for (let y = 0; y < h; y++) for (let x = 0; x < w; x++) { const o = (y * w + x) * 4; rgba[o] = x * 6; rgba[o + 1] = y * 11; rgba[o + 2] = 200 - x * 3; rgba[o + 3] = 255 }
  const j = encodeJpeg({ w, h, rgba })
  assert.deepEqual([j[0], j[1], j.at(-2), j.at(-1)], [0xff, 0xd8, 0xff, 0xd9])
  assert.deepEqual(encodeJpeg({ w, h, rgba }), j, 'the same frame gives the same bytes')
  const d = mkdtempSync(join(tmpdir(), 'tin-jpeg-'))
  writeFileSync(join(d, 'a.jpg'), j)
  execFileSync('sips', ['-s', 'format', 'bmp', join(d, 'a.jpg'), '--out', join(d, 'a.bmp')], { stdio: 'ignore' })
  const b = readFileSync(join(d, 'a.bmp')), off = b.readUInt32LE(10), bw = b.readInt32LE(18), bh = b.readInt32LE(22), bpp = b.readUInt16LE(28) / 8
  assert.equal(bw, w)
  const stride = Math.ceil((w * bpp) / 4) * 4
  let se = 0
  for (let y = 0; y < h; y++) for (let x = 0; x < w; x++) {
    const row = bh < 0 ? y : h - 1 - y, o = off + row * stride + x * bpp, s = (y * w + x) * 4
    se += (b[o + 2] - rgba[s]) ** 2 + (b[o + 1] - rgba[s + 1]) ** 2 + (b[o] - rgba[s + 2]) ** 2
  }
  const psnr = 10 * Math.log10(255 ** 2 / (se / (w * h * 3)))
  assert.ok(psnr > 35, `PSNR ${psnr.toFixed(1)} dB`)
})

const sceneCached = sceneNamed('agi.diy/ttt-board')!.files.every(([p, sha]) => existsSync(join(process.env.TIN_CACHE ? join(process.env.TIN_CACHE, 'robots') : join(homedir(), '.tin', 'cache', 'robots'), `scenes/agi.diy/ttt-board/${p}.${sha}`)))
test('scene: "agi.diy/ttt-board": the board, the pieces and the top camera; agidiy() sends front (top) + wrist JPEGs', { skip: (!HAVE_MUJOCO || !sceneCached) && 'needs @mujoco/mujoco and the scene files in the cache (run once online)' }, async () => {
  const fake = await startFake()
  try {
    const head = 'robot Arm = so101 { world: mujoco, scene: "agi.diy/ttt-board" }\n'
    const out = await lines(prog(`  let im = arm.camera("top", 64, 48).unwrap()
  print("{im.w}x{im.h}")
  let r = arm.run(agidiy("agi-wfm/so101-ttt?task=pick+up+the+x+piece"), 1s, 15Hz)
  print("{r.steps} {r.stoppedBy}")`, head), { robots: hostWith({ AGI_API_KEY: KEY, AGI_API_URL: fake.url }) })
    assert.deepEqual(out, ['64x48', '15 steps'])
    const o = fake.log.obs[0]
    assert.deepEqual(o.images.map((i: any) => i.cam), ['front', 'wrist'])
    for (const b of o.imageBytes) assert.deepEqual([b[0], b[1], b.at(-2), b.at(-1)], [0xff, 0xd8, 0xff, 0xd9])
    // the start is the scene's home pose (degrees + gripper %), in the follower's calibrated units: pan 20° × 1.0927
    assert.ok(Math.abs(o.state[0] - 20 * 1.0927) < 0.01, String(o.state[0]))
  } finally {
    await fake.close()
  }
})

test('scene is checked at compile time: a literal, a known scene, its robot, world: mujoco; its cameras join the model\'s', async () => {
  const cases: [string, RegExp][] = [
    ['robot Arm = so101 { scene: "agi.diy/ttt-board" }', /'scene' is a field of a robot in world: mujoco/],
    ['robot Arm = so101 { world: mujoco, scene: "agi.diy/ttt-bord" }', /no scene 'agi.diy\/ttt-bord'/],
    ['robot Arm = so100 { world: mujoco, scene: "agi.diy/ttt-board" }', /the scene agi.diy\/ttt-board is built for so101, not so100/],
  ]
  for (const [head, want] of cases) {
    const r = await runTin(prog('  print(1)', head + '\n'))
    assert.equal(r.kind, 'compile', head)
    assert.match(r.error!, want, head)
  }
  const r = await runTin(prog('  arm.camera("tpo", 8, 8)', 'robot Arm = so101 { world: mujoco, scene: "agi.diy/ttt-board" }\n'))
  assert.match(r.error!, /has no camera 'tpo'/)
})

test('arm.body: a scene piece\'s position and the cell it rests on (agi.diy\'s rule: resting, within half a pitch, not in the pile)', { skip: (!HAVE_MUJOCO || !sceneCached) && 'needs @mujoco/mujoco and the scene files in the cache (run once online)' }, async () => {
  const { MujocoWorld } = await import('../src/robot-mujoco.ts')
  const { loadMujocoNode, nodeAssetStore } = await import('../src/robot-mujoco-node.ts')
  const mj = await loadMujocoNode()
  const w = await MujocoWorld.open(mj, so101, { store: nodeAssetStore(), scene: 'agi.diy/ttt-board' })
  try {
    const m = (w as any).model, d = (w as any).data
    const put = (name: string, x: number, y: number, z: number) => {
      const id = mj.mj_name2id(m, mj.mjtObj.mjOBJ_BODY.value, name), a = m.jnt_qposadr[m.body_jntadr[id]]
      d.qpos[a] = x; d.qpos[a + 1] = y; d.qpos[a + 2] = z
      mj.mj_forward(m, d)
    }
    // every piece starts in its pile; o0 starts 29 mm from the bottom left centre, inside its 42 mm reach, and is not on it
    for (const p of ['x0', 'x1', 'x2', 'x3', 'o0', 'o1', 'o2', 'o3']) assert.equal(w.body(p)!.cell, '', p)
    const c = sceneNamed('agi.diy/ttt-board')!.cells
    put('x0', c['top left'][0] + 0.02, c['top left'][1] - 0.01, 0.0005)
    assert.deepEqual(w.body('x0')!.cell, 'top left')
    put('x0', c['center'][0], c['center'][1], 0.05) // carried, not down yet
    assert.equal(w.body('x0')!.cell, '')
    put('x0', c['center'][0] + 0.043, c['center'][1], 0.0005) // past half a pitch
    assert.equal(w.body('x0')!.cell, '')
    assert.equal(w.body('nope'), undefined)
    // and in Tin: Robot.body reads the same through the robot_body host import
    const out = await lines(prog(`  for n in ["x0", "nope"] {
    match arm.body(n) {
      Some(b) => print("{b.name} {b.x.fixed(3)} {b.y.fixed(3)} {b.z.fixed(4)} {b.cell}")
      None => print("{n}: none")
    }
  }`, 'robot Arm = so101 { world: mujoco, scene: "agi.diy/ttt-board" }\n'), { robots: nodeRobotHost() })
    assert.deepEqual(out, ['x0 0.140 -0.232 0.0005 None', 'nope: none'])
  } finally {
    w.close()
  }
})

test('arm.body in the kinematic world is None; WASI and native refuse it by name', async () => {
  assert.deepEqual(await lines(prog('  print(arm.body("x0"))')), ['None'])
  const { compile } = await import('../src/compiler.ts')
  const { unsupportedOnWasi } = await import('../src/wasi.ts')
  const wasm = compile(prog('  print(arm.body("x0"))', 'robot Arm = so101 { world: mujoco, scene: "agi.diy/ttt-board" }\n'), 't.tin').wasm
  assert.ok(unsupportedOnWasi(wasm).some((r) => /scene bodies \(arm\.body\)/.test(JSON.stringify(r))))
})

test('arm.body() adds no common name to the standard library: a program may still call its robot Body (docs, examples/policies/walk.tin)', async () => {
  const { compile } = await import('../src/compiler.ts')
  const { readFileSync } = await import('node:fs')
  compile(readFileSync(join(import.meta.dirname, '../examples/policies/walk.tin'), 'utf8'), 'walk.tin')
  compile('robot Body = so101\nfn main() {\n  var b = Body()\n  print(b.body("x_1").isSome())\n}\n', 'b.tin')
})
