// Camera images in Tin (src/robot-prelude.ts Image, Robot.camera / Robot.look; the robot_camera host import):
// a frame is w × h RGB bytes from the world's renderer, a PNG writer in Tin, names checked at compile time.
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { existsSync, mkdtempSync, readFileSync } from 'node:fs'
import { join } from 'node:path'
import { homedir, tmpdir } from 'node:os'
import { crc32, inflateSync } from 'node:zlib'
import { compile, CompileError } from '../src/compiler.ts'
import { unsupportedOnWasi } from '../src/wasi.ts'
import { ROBOTS } from '../src/robots.ts'
import type { World } from '../src/robot-world.ts'
import { nodeFs } from '../src/fs-node.ts'
import { runTin } from './helpers.ts'

const err = (src: string) => {
  try {
    compile(src)
  } catch (e) {
    if (e instanceof CompileError) return e.diagnostic
    throw e
  }
}
const imports = (src: string) => WebAssembly.Module.imports(new WebAssembly.Module(compile(src).wasm as BufferSource)).map((i) => i.name)

/** A world that draws a known picture: pixel (x, y) = (x, y, x ^ y), alpha 255; it records what it was asked. */
function fakeHost(opts: { render?: boolean, size?: (w: number, h: number) => [number, number] } = {}) {
  const asked: string[] = []
  const so101 = ROBOTS.find((r) => r.id === 'so101')!
  const n = so101.joints.length
  const world: World = {
    name: 'mujoco', paced: false,
    add: () => 0,
    read: () => ({ t: 0, q: new Float64Array(n), qd: new Float64Array(n) }),
    write: () => {}, step: () => {}, now: () => 0, remove: () => {}, close: () => {},
  }
  if (opts.render !== false) {
    world.render = (camera, w = 320, h = 240) => {
      asked.push(`${camera ?? '(free)'} ${w}x${h}`)
      const [fw, fh] = opts.size ? opts.size(w, h) : [w, h]
      const rgba = new Uint8Array(fw * fh * 4)
      for (let y = 0; y < fh; y++) for (let x = 0; x < fw; x++) rgba.set([x & 255, y & 255, (x ^ y) & 255, 255], (y * fw + x) * 4)
      return { w: fw, h: fh, rgba }
    }
  }
  return { asked, host: { open: async () => world } }
}

/** Every chunk of a PNG, its CRC checked, and the inflated pixel rows. */
function readPng(b: Uint8Array) {
  assert.deepEqual([...b.subarray(0, 8)], [137, 80, 78, 71, 13, 10, 26, 10])
  const dv = new DataView(b.buffer, b.byteOffset, b.byteLength)
  const chunks: string[] = []
  let idat = Buffer.alloc(0)
  let w = 0, h = 0
  for (let i = 8; i < b.length;) {
    const n = dv.getUint32(i)
    const type = Buffer.from(b.subarray(i + 4, i + 8)).toString('latin1')
    const data = b.subarray(i + 8, i + 8 + n)
    assert.equal(crc32(b.subarray(i + 4, i + 8 + n)) >>> 0, dv.getUint32(i + 8 + n), `${type} crc`)
    if (type === 'IHDR') { w = dv.getUint32(i + 8); h = dv.getUint32(i + 12); assert.deepEqual([...data.subarray(8)], [8, 2, 0, 0, 0]) }
    if (type === 'IDAT') idat = Buffer.concat([idat, data])
    chunks.push(type)
    i += 12 + n
  }
  return { w, h, chunks, raw: inflateSync(idat) } // inflate checks the Adler-32 too
}

test('arm.camera: a frame of RGB bytes, rows from the top, with at(x, y), show and a valid PNG', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'tin-cam-'))
  const png = join(dir, 'f.png')
  const { asked, host } = fakeHost()
  const r = await runTin(`robot Arm = so101 { world: mujoco }
fn main() {
  let arm = Arm()
  match arm.camera("wrist_cam", 300, 250) {
    Ok(im) => {
      print(im)
      print(im.rgb.len)
      let p = im.at(299, 249)
      print("{p.r} {p.g} {p.b}")
      print(im.save("${png}"))
    }
    Err(e) => print("error: {e}")
  }
  match arm.camera("free", 2, 1) {
    Ok(im) => print(im.png().len)
    Err(e) => print("error: {e}")
  }
}
`, { robots: host, fs: nodeFs } as any)
  assert.equal(r.error, undefined, r.error)
  const out = r.out.trim().split('\n')
  assert.deepEqual(out.slice(0, 3), ['wrist_cam 300×250', String(300 * 250 * 3), `${299 & 255} ${249} ${(299 ^ 249) & 255}`])
  assert.deepEqual(asked, ['wrist_cam 300x250', '(free) 2x1'], 'free is the world\'s own free camera')
  const file = readFileSync(png)
  assert.equal(out[3], `Ok(${file.length})`)
  // 250 rows of 901 bytes = 225,250 bytes: four stored deflate blocks (65,535 at most each)
  const p = readPng(file)
  assert.deepEqual([p.w, p.h, p.chunks], [300, 250, ['IHDR', 'IDAT', 'IEND']])
  assert.equal(p.raw.length, 250 * 901)
  for (const [x, y] of [[0, 0], [17, 3], [299, 0], [0, 249], [255, 200], [299, 249]]) {
    const at = y * 901 + 1 + x * 3
    assert.equal(p.raw[y * 901], 0, 'filter: none')
    assert.deepEqual([...p.raw.subarray(at, at + 3)], [x & 255, y & 255, (x ^ y) & 255], `pixel ${x},${y}`)
  }
  assert.equal(out[4], String(8 + 25 + 12 + (2 + 5 + 7 + 4) + 12), 'a 2×1 PNG: one block of one 7-byte row')
})

test('arm.look: every observation of a run carries a frame from each camera, and look([]) stops it', async () => {
  const { asked, host } = fakeHost()
  const r = await runTin(`robot Arm = so101 { world: mujoco }
fn main() {
  var arm = Arm()
  print(arm.observe().images.len)
  arm.look(["wrist_cam", "free"], 4, 3)
  let r = arm.run(policy(o => {
    let im = o.image("free").unwrap()
    print("{o.images.len} {o.images[0]} {im.at(3, 2).b} {o.image("nope").isNone()}")
    Some(Pose { shoulder_pan: 0.1rad })
  }), 40ms, 50Hz)
  print(r.final)
  arm.look([], 0, 0)
  print(arm.observe().images.len)
}
`, { robots: host } as any)
  assert.equal(r.error, undefined, r.error)
  const out = r.out.trim().split('\n')
  assert.equal(out[0], '0')
  assert.deepEqual(out.slice(1, 3), ['2 wrist_cam 4×3 1 true', '2 wrist_cam 4×3 1 true'])
  assert.match(out[3], /^t=40ms shoulder_pan: .*, wrist_cam 4×3, free 4×3$/)
  assert.equal(out[4], '0')
  // look() checks each camera once, then 2 ticks + the final observation draw both
  assert.equal(asked.length, 2 + 3 * 2)
})

test('a camera the world cannot draw is an Err (camera) or a panic (look), with the reason', async () => {
  const a = await runTin(`robot Arm = so101 { world: mujoco }
fn main() {
  let arm = Arm()
  for size in [[0, 4], [4, 5000]] {
    match arm.camera("free", size[0], size[1]) {
      Ok(_) => print("ok")
      Err(e) => print(e)
    }
  }
  match arm.camera("free", 4, 4) {
    Ok(_) => print("ok")
    Err(e) => print(e)
  }
  var b = Arm()
  b.look(["free"], 4, 4)
}
`, { robots: fakeHost({ render: false }).host } as any)
  assert.deepEqual(a.out.trim().split('\n'), [
    'a camera frame is 1 to 4096 pixels on each side, got 0×4',
    'a camera frame is 1 to 4096 pixels on each side, got 4×5000',
    'the mujoco world draws no camera frames',
  ])
  assert.equal(a.kind, 'panic')
  assert.match(a.error!, /look: camera 'free': the mujoco world draws no camera frames/)
  const b = await runTin('robot Arm = so101 { world: mujoco }\nfn main() {\n  match Arm().camera("free", 4, 4) {\n    Ok(_) => print("ok")\n    Err(e) => print(e)\n  }\n}\n', { robots: fakeHost({ size: () => [2, 2] }).host } as any)
  assert.equal(b.out.trim(), 'the mujoco world drew 2×2, not 4×4')
})

test('camera names are checked at compile time; the kinematic world has no camera', () => {
  const kin = err('robot Arm = so101\nfn main() {\n  let a = Arm()\n  print(a.camera("free", 8, 8))\n}\n')!
  assert.equal(kin.message, 'Arm is in the built-in kinematic world, which has no geometry to draw, so it has no camera')
  assert.match(kin.notes.join(), /robot Arm = so101 \{ world: mujoco \}/)
  const typo = err('robot Arm = so101 { world: mujoco }\nfn main() {\n  let a = Arm()\n  print(a.camera("wrist_cm", 8, 8))\n}\n')!
  assert.equal(typo.message, "Arm (so101) has no camera 'wrist_cm'")
  assert.equal(typo.fix?.text, '"wrist_cam"')
  assert.match(typo.notes.join(), /its model has wrist_cam; "free" frames the whole robot/)
  const dog = err('robot Dog = go2 { world: mujoco }\nfn main() {\n  var d = Dog()\n  d.look(["free", "front"], 8, 8)\n}\n')!
  assert.equal(dog.message, "Dog (unitree_go2) has no camera 'front'")
  assert.match(dog.notes.join(), /its model names no camera/)
  // a name computed at run time, and world: py (strands_robots' own model), are checked when the frame is drawn
  assert.equal(err('robot Arm = so101 { world: mujoco }\nfn main() {\n  let a = Arm()\n  let c = "wr" + "ist"\n  print(a.camera(c, 8, 8).isOk())\n}\n'), undefined)
  assert.equal(err('robot Arm = so101 { world: py }\nfn main() {\n  let a = Arm()\n  print(a.camera("top", 8, 8).isOk())\n}\n'), undefined)
  // the registry has each model's cameras (scripts/robots.mjs reads them from the MJCF)
  assert.deepEqual(ROBOTS.find((r) => r.id === 'so101')!.cameras, ['wrist_cam'])
  assert.ok(ROBOTS.find((r) => r.id === 'stretch3')!.cameras.includes('d405_rgb'))
})

test('only a program that draws imports robot_camera; WASI and native refuse it by name', () => {
  const plain = 'robot Arm = so101 { world: mujoco }\nfn main() {\n  var a = Arm()\n  let r = a.run(policy(o => Some(Pose { gripper: 0.1rad })), 40ms, 50Hz)\n  print(r.final)\n}\n'
  assert.ok(!imports(plain).includes('robot_camera'), 'observe() without look() never reaches the camera')
  const draws = 'robot Arm = so101 { world: mujoco }\nfn main() {\n  var a = Arm()\n  a.look(["free"], 8, 8)\n}\n'
  assert.ok(imports(draws).includes('robot_camera'))
  assert.ok(unsupportedOnWasi(compile(draws).wasm).some((r) => /robot camera images \(arm\.camera, arm\.look\)/.test(JSON.stringify(r))))
})

const cached = existsSync(join(homedir(), '.tin/cache/robots/robotstudio_so101'))
test('in MuJoCo the frame is the world renderer\'s, byte for byte (when the Menagerie files are cached)', { skip: !cached && 'Menagerie so101 not cached' }, async () => {
  const { nodeRobotHost } = await import('../src/robot-mujoco-node.ts')
  const host = nodeRobotHost()
  const r = await runTin(`robot Arm = so101 { world: mujoco }
fn main() {
  let arm = Arm()
  for c in ["wrist_cam", "free"] {
    let im = arm.camera(c, 48, 32).unwrap()
    print(im.rgb.hex())
  }
}
`, { robots: host } as any)
  assert.equal(r.error, undefined, r.error)
  const got = r.out.trim().split('\n')
  const w = await host.open('so101', 'mujoco')
  for (const [i, cam] of (['wrist_cam', undefined] as const).entries()) {
    const f = await w.render!(cam, 48, 32)
    const rgb = Buffer.alloc(48 * 32 * 3)
    for (let p = 0; p < 48 * 32; p++) rgb.set(f.rgba.subarray(p * 4, p * 4 + 3), p * 3)
    assert.equal(got[i], rgb.toString('hex'), `${cam ?? 'free'}`)
    assert.ok(new Set(rgb).size > 8, 'not a blank frame')
  }
  w.close()
})

const py = process.env.TIN_STRANDS_PYTHON ?? join(homedir(), '.tin', 'strands-venv/bin/python')
test('world: py draws through strands_robots (when its venv exists)', { skip: !existsSync(py) && 'no strands_robots venv: set TIN_STRANDS_PYTHON' }, async () => {
  const { nodeRobotHost } = await import('../src/robot-mujoco-node.ts')
  const prev = process.env.PYTHON
  process.env.PYTHON = py
  // the run leaves its world open (tin run exits the process); close the Python child here
  const inner = nodeRobotHost()
  const opened: World[] = []
  const host = { ...inner, open: async (k: string, w: string) => { const x = await inner.open(k, w); opened.push(x); return x } }
  try {
    const r = await runTin(`robot Arm = so101 { world: py }
fn main() {
  var arm = Arm()
  let im = arm.camera("free", 40, 30).unwrap()
  var lit = 0
  for y in 0..im.h {
    for x in 0..im.w {
      let p = im.at(x, y)
      if p.r + p.g + p.b > 30 { lit += 1 }
    }
  }
  print("{im} {im.rgb.len} {lit > 100}")
  match arm.camera("nope", 8, 8) {
    Ok(_) => print("ok")
    Err(e) => print(e)
  }
  arm.look(["free"], 8, 6)
  print(arm.observe().images[0])
}
`, { robots: host } as any)
    assert.equal(r.error, undefined, r.error)
    const out = r.out.trim().split('\n')
    assert.equal(out[0], `free 40×30 ${40 * 30 * 3} true`)
    assert.match(out[1], /strands_robots' so101 has no camera 'nope' \(it has .*"free" frames the whole robot\)/)
    assert.equal(out[2], 'free 8×6')
  } finally {
    for (const w of opened) w.close()
    if (prev === undefined) delete process.env.PYTHON
    else process.env.PYTHON = prev
  }
})

test('arm.drive with arm.look: each turn the agent gets the cameras\' frames as PNG images with the joints', async () => {
  const { host } = fakeHost()
  const seen: any[] = []
  const replies = [{ targets: [{ joint: 'shoulder_pan', rad: 0.2 }], seconds: 0.1, done: false, note: '' }, { targets: [], seconds: 0, done: true, note: 'saw it' }]
  let i = 0
  const models = () => ({
    model: 'scripted',
    chat: async (req: any) => {
      seen.push(structuredClone({ ...req, onText: undefined }))
      return { content: [{ type: 'tool_use', id: `a${i}`, name: 'answer', input: replies[Math.min(i++, replies.length - 1)] }], stop: 'tool_use', inputTokens: 1, outputTokens: 1 }
    },
  })
  const src = (look: string) => `robot Arm = so101 { world: mujoco }
agent Driver { model: "x" }
fn main() {
  var arm = Arm()
  ${look}
  let d = arm.drive(Driver, "point at the cube", 3)
  print("{d.turns} {d.moved + d.refused} {d.done} {d.notes}")
}
`
  const r = await runTin(src('arm.look(["wrist_cam"], 4, 3)'), { robots: host, models, approve: async () => true } as any)
  assert.equal(r.error, undefined, r.error)
  // (the fake world never moves, so the gate may refuse the move; either way it was one command)
  assert.equal(r.out.trim(), '2 1 true ["saw it"]')
  const last = (q: any) => q.messages.filter((m: any) => m.role === 'user').at(-1).content
  assert.equal(seen.length, 2)
  for (const q of seen) {
    const c = last(q)
    assert.ok(Array.isArray(c), 'the question is a list of parts')
    // (a MessagePart travels as the content block it becomes; turn 2 also carries the answer tool's result)
    const blocks = c.map((x: any) => (x.type === 'part' ? x.block : x))
    const txt = blocks.find((x: any) => x.type === 'text'), img = blocks.find((x: any) => x.type === 'image')
    assert.match(txt.text, /Attached: what the robot's cameras see now: wrist_cam \(4×3\)\./)
    assert.equal(img.source.media_type, 'image/png')
    const png = Buffer.from(img.source.data, 'base64')
    assert.deepEqual([...png.subarray(0, 4)], [137, 80, 78, 71])
  }
  // without look the question stays one text, as before
  seen.length = 0; i = 0
  const n = await runTin(src(''), { robots: host, models, approve: async () => true } as any)
  assert.equal(n.error, undefined, n.error)
  assert.ok(!JSON.stringify(last(seen[0])).includes('"image"'))
})
