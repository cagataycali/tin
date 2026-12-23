// The Feetech STS3215 bus (src/robot-feetech-bus.ts) against the reference driver's own bus on the reference's own fake
// wire (tests/fixtures/feetech-ref.py): the same operations write the same bytes and read the same values. Then the
// emulator's faults (src/robot-feetech-emu.ts): a silent servo is named by its own ID, a corrupt reply is retried, an
// echoing adapter is learned, line noise ahead of a reply is skipped, a line of zeros is refused after MAX_SLIDE bytes.
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { existsSync } from 'node:fs'
import { homedir } from 'node:os'
import { join } from 'node:path'
import { execFileSync } from 'node:child_process'
import { checksum, decodeSm, encodeSm, FeetechBus, frame, parseStatus, PING, ProtocolError, REG_GOAL_POSITION, REG_HOMING_OFFSET, REG_LOCK, REG_PRESENT_POSITION, word, type Serial } from '../src/robot-feetech-bus.ts'
import { Sts3215Bus } from '../src/robot-feetech-emu.ts'
import { FeetechDriver, parseCalibration, roundHalfEven, Slew } from '../src/robot-feetech-driver.ts'

const hex = (b: Uint8Array) => Buffer.from(b).toString('hex')
const IDS = [1, 2, 3, 4, 5, 6]

/** The ops of tests/fixtures/feetech-ref.py, on our bus. */
function run(wire: Sts3215Bus) {
  const bus = new FeetechBus('/dev/fake', wire)
  const out: unknown[] = []
  out.push([1, 2, 3, 4, 5, 6, 9].map((i) => bus.ping(i)))
  out.push(hex(bus.read(1, REG_PRESENT_POSITION, 2)))
  bus.write(2, REG_LOCK, [0])
  bus.write(2, REG_HOMING_OFFSET, encodeSm(-5, 11))
  bus.write(2, REG_LOCK, [1])
  out.push(Object.fromEntries([...bus.syncRead(REG_PRESENT_POSITION, 2, IDS)].map(([k, v]) => [String(k), hex(v)])))
  bus.torque(IDS, true)
  bus.syncWrite(REG_GOAL_POSITION, 2, IDS.map((i) => [i, word(1000 + 100 * i)]))
  out.push(Object.fromEntries([...bus.syncRead(REG_PRESENT_POSITION, 6, IDS, 2)].map(([k, v]) => [String(k), hex(v)])))
  out.push(decodeSm(bus.read(2, REG_HOMING_OFFSET, 2), 11))
  return { frames: wire.frames.map(hex), results: out, echoes: bus.echoes ?? null }
}

test('the codec: frames, checksums, sign-magnitude words (the reference\'s test_protocol_codec cases)', () => {
  assert.equal(hex(frame(1, PING)), 'ffff010201fb')
  assert.equal(decodeSm(word(0x8064), 15), -100)
  assert.equal(decodeSm(word(100), 15), 100)
  assert.deepEqual(encodeSm(-5, 11), word(0x805))
  assert.deepEqual(encodeSm(5, 11), word(5))
  assert.deepEqual(encodeSm(-99999, 11), word(0x800 | 0x7ff), 'clamped to the magnitude bits')
  assert.throws(() => parseStatus(Buffer.from('ffff01020000', 'hex'), 1, 0), /checksum/)
  assert.throws(() => parseStatus(Buffer.from('ffff020200fb', 'hex'), 1, 0), /expected 1/)
  assert.equal(checksum([1, 2, 1]), 0xfb)
})

const py = process.env.TIN_STRANDS_PYTHON ?? join(homedir(), '.tin', 'strands-venv/bin/python')
const ref = process.env.TIN_ROBOTS_REF ?? join(homedir(), '.tin', 'ref-robots') // a strands-labs/robots checkout
test('byte for byte the reference bus: plain and echoing adapters (when the reference checkout and venv exist)', { skip: !(existsSync(py) && existsSync(ref)) && 'no strands_robots checkout/venv: set TIN_STRANDS_PYTHON and TIN_ROBOTS_REF' }, () => {
  const want = JSON.parse(execFileSync(py, [join(import.meta.dirname, 'fixtures/feetech-ref.py'), ref], { encoding: 'utf8' }))
  assert.deepEqual(run(new Sts3215Bus()), want.plain)
  assert.deepEqual(run(new Sts3215Bus(IDS, { echo: true })), want.echo)
  assert.equal(want.echo.echoes, true)
})

test('a silent servo is the one named, and a silent middle servo costs no timeout', () => {
  for (const [quiet, named] of [[[3], '[3]'], [[2, 5], '[2, 5]'], [[1], '[1]'], [[6], '[6]']] as const) {
    for (const echo of [false, true]) {
      const wire = new Sts3215Bus(IDS, { silent: [...quiet], echo })
      const bus = new FeetechBus('/dev/fake', wire)
      bus.ping(1)
      assert.throws(() => bus.syncRead(REG_PRESENT_POSITION, 2, IDS), new RegExp(`no reply from servo\\(s\\) \\${named.slice(0, -1)}\\] \\(got ${6 - quiet.length} of 6\\)`))
    }
  }
  const wire = new Sts3215Bus(IDS, { silent: [3] })
  assert.throws(() => new FeetechBus('/dev/fake', wire).syncRead(REG_PRESENT_POSITION, 2, IDS), /\[3\]/)
  assert.equal(wire.waited, 0, 'servo 6 answered last: nothing was asked for that never came')
  // silent once: the retry reads it
  const once = new Sts3215Bus(IDS, { silent: [4], silentTimes: 1 })
  assert.equal(new FeetechBus('/dev/fake', once).syncRead(REG_PRESENT_POSITION, 2, IDS, 2).size, 6)
})

test('a corrupt reply is retried, line noise ahead of a reply is skipped, a line of zeros is refused', () => {
  const wire = new Sts3215Bus(IDS, { corrupt: new Map([[2, 1]]) })
  const bus = new FeetechBus('/dev/fake', wire)
  assert.equal(bus.syncRead(REG_PRESENT_POSITION, 2, IDS, 2).size, 6)
  assert.throws(() => new FeetechBus('/dev/fake', new Sts3215Bus(IDS, { corrupt: new Map([[2, 9]]) })).syncRead(REG_PRESENT_POSITION, 2, IDS, 2), /servo 2: bad checksum/)
  const noisy = new FeetechBus('/dev/fake', new Sts3215Bus(IDS, { noise: 20 }))
  assert.equal(noisy.ping(1), true)
  assert.equal(hex(noisy.read(1, REG_PRESENT_POSITION, 2)), '0008')
  // a UART break: zeros forever; the bus stops looking after MAX_SLIDE bytes instead of spinning
  let asked = 0
  const zeros: Serial = { write() {}, resetInput() {}, close() {}, read: (n) => { asked += n; return new Uint8Array(n) } }
  assert.equal(new FeetechBus('/dev/zero', zeros).ping(1), false)
  assert.equal(asked, 4 + 64)
})

test('a reply from a servo nobody asked is refused, not filed', () => {
  // a seventh device answers after servo 2, though nobody asked it (the reference's Stranger)
  const s = new Sts3215Bus(IDS)
  const w = s.write.bind(s)
  s.write = (d) => { w(d); if (d[4] === 0x82) s.rx.splice(16, 0, ...[0xff, 0xff, 9, 4, 0, 0, 8, (~(9 + 4 + 8)) & 0xff]) }
  assert.throws(() => new FeetechBus('/dev/fake', s).syncRead(REG_PRESENT_POSITION, 2, IDS), (e: Error) => e instanceof ProtocolError && /servo 9, which was not asked/.test(e.message))
})

// tests/test_drivers.py CAL: every joint 1024..3072, wrist_roll reversed, a gripper of 1376 counts
const NAMES = ['shoulder_pan', 'shoulder_lift', 'elbow_flex', 'wrist_flex', 'wrist_roll', 'gripper']
const CAL = Object.fromEntries(NAMES.map((n, i) => [n, { id: i + 1, drive_mode: n === 'wrist_roll' ? 1 : 0, homing_offset: 0, range_min: 1024, range_max: n === 'gripper' ? 2400 : 3072 }]))

test('byte for byte the reference driver: calibrated writes, reads and the hold (when the reference exists)', { skip: !(existsSync(py) && existsSync(ref)) && 'no strands_robots checkout/venv: set TIN_STRANDS_PYTHON and TIN_ROBOTS_REF' }, () => {
  const want = JSON.parse(execFileSync(py, [join(import.meta.dirname, 'fixtures/feetech-ref.py'), ref], { encoding: 'utf8' })).driver
  const joints = NAMES.map((name) => ({ name, lo: want.limits[name][0], hi: want.limits[name][1] }))
  const wire = new Sts3215Bus()
  const d = new FeetechDriver(new FeetechBus('/dev/fake', wire), joints, { calibration: parseCalibration(CAL, 'CAL', new Map(joints.map((j) => [j.name, [j.lo, j.hi]]))), maxSpeed: null })
  const reads: number[][] = []
  for (const t of [[0, 0, 0, 0, 0, 0], [0.3, -0.5, 1.0, -1.2, 2.0, 0.8], [1.9, -1.7, -1.6, 1.6, -2.7, -0.17]]) {
    d.write(Float64Array.from(t))
    reads.push(Array.from(d.read().q, (x) => Math.round(x * 1e12) / 1e12))
  }
  d.hold()
  d.close()
  assert.deepEqual(wire.frames.map(hex), want.frames)
  for (const [k, r] of reads.entries()) r.forEach((x, i) => assert.ok(Math.abs(x - want.reads[k][i]) < 1e-11, `read ${k} joint ${i}: ${x} vs ${want.reads[k][i]}`))
  assert.equal(wire.closed, true)
})

test('calibration files are checked like the reference checks them', () => {
  const lim = new Map(NAMES.map((n) => [n, [-1.9, 1.9] as [number, number]]))
  assert.throws(() => parseCalibration({ shoulder_pan: { ...CAL.shoulder_pan, range_max: 1024 } }, 'f.json', lim), /range_min=1024 must be < range_max=1024/)
  assert.throws(() => parseCalibration({ shoulder_pan: { ...CAL.shoulder_pan, range_max: 5000 } }, 'f.json', lim), /calibration f.json: joint 'shoulder_pan' has range_max=5000 \(allowed 0..4095\)/)
  assert.throws(() => parseCalibration({ shoulder_pan: { ...CAL.shoulder_pan, homing_offset: 3000 } }, 'f.json', lim), /homing_offset=3000 \(allowed -2047..2047\)/)
  assert.throws(() => parseCalibration({ shoulder_pan: { ...CAL.shoulder_pan, range_min: 0, range_max: 4095 } }, 'f.json', new Map([['shoulder_pan', [-0.5, 0.5]]])), /spans 0..4095 counts, 6.28x what its limits/)
  assert.throws(() => parseCalibration({ shoulder_pan: { id: 1 } }, 'f.json', lim), /no integer drive_mode/)
  assert.deepEqual([roundHalfEven(2.5), roundHalfEven(3.5), roundHalfEven(-2.5), roundHalfEven(2.4)], [2, 4, -2, 2])
})

test('the speed cap: a far goal becomes a ramp from the last goal, a hold is never capped (slew.py rules)', () => {
  let now = 0
  const s = new Slew(2.0, () => now)
  let reads = 0
  s.seen(Float64Array.from([0]))
  now = 0.1
  assert.deepEqual(Array.from(s.apply(Float64Array.from([1]), () => reads++)), [0.2], '2 rad/s for 0.1 s')
  now = 0.15
  assert.ok(Math.abs(s.apply(Float64Array.from([1]), () => reads++)[0] - 0.3) < 1e-12)
  now = 10
  assert.deepEqual(Array.from(s.apply(Float64Array.from([5]), () => reads++)), [1.3], 'never more than half a second of travel')
  s.reset(Float64Array.from([-3]))
  now = 10.001
  assert.ok(Math.abs(s.apply(Float64Array.from([-3.1]), () => reads++)[0] + 3.01) < 1e-12, 'from the hold, at least one bus period (5 ms)')
  assert.equal(s.count, 4)
  assert.equal(reads, 0)
  const fresh = new Slew(2.0, () => 0)
  fresh.apply(Float64Array.from([1]), () => { reads++; fresh.seen(Float64Array.from([0])) })
  assert.equal(reads, 1, 'no anchor: one read first')
  assert.throws(() => new Slew(0), /max_speed must be > 0/)
})

// ── the world: `robot Arm = so101 { world: feetech, port: "emulator" }` ──
import { spawnSync } from 'node:child_process'
import { mkdtempSync, readFileSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { compile, CompileError } from '../src/compiler.ts'
import { runTin } from './helpers.ts'

const tinBin = join(import.meta.dirname, '../bin/tin')
const cerr = (src: string) => {
  try {
    compile(src)
  } catch (e) {
    if (e instanceof CompileError) return e.diagnostic
    throw e
  }
}
/** `tin run --yes` on a program in its own process, with the feetech thread's log; killed after `ms` */
function tinRun(src: string, ms = 20000) {
  const dir = mkdtempSync(join(tmpdir(), 'tin-ft-'))
  writeFileSync(join(dir, 'p.tin'), src)
  const log = join(dir, 'ft.log')
  const r = spawnSync(process.execPath, [tinBin, 'run', '--yes', join(dir, 'p.tin')], { encoding: 'utf8', timeout: ms, env: { ...process.env, TIN_FEETECH_LOG: log } })
  let lines: [number, string, number?][] = []
  try { lines = readFileSync(log, 'utf8').trim().split('\n').map((l) => { const [t, w, q] = l.split(' '); return [Number(t), w, q === undefined ? undefined : Number(q)] }) } catch {}
  return { out: r.stdout, err: r.stderr, killed: r.signal !== null, log: lines }
}
const HEAD = 'robot Arm = so101 { world: feetech, port: "emulator" }\n'

test('a feetech robot: port and calibration are checked at compile time', () => {
  assert.match(cerr('robot Arm = so101 { world: feetech }\nfn main() { }\n')!.message, /Arm is in world: feetech, which needs the arm's serial port/)
  assert.match(cerr('robot Arm = so101 { port: "/dev/x" }\nfn main() { }\n')!.message, /'port' is a field of a robot in world: feetech/)
  assert.match(cerr('robot Arm = panda { world: feetech, port: "/dev/x" }\nfn main() { }\n')!.message, /the feetech world drives an SO-101; Arm is panda/)
  assert.match(cerr('robot Arm = so101 { world: feetech, port: 3 }\nfn main() { }\n')!.message, /a robot's port is a plain string literal/)
  assert.equal(cerr(HEAD + 'fn main() { }\n'), undefined)
})

test('opening real hardware is approved by the operator first; without an approver it panics before any motor moves', async () => {
  const r = await runTin(HEAD + 'fn main() {\n  var arm = Arm()\n  print("opened")\n}\n')
  assert.equal(r.kind, 'panic')
  assert.match(r.error!, /Arm: opening the arm on emulator was not approved \(tin run --yes approves it\)/)
  assert.equal(r.out, '')
})

test('on the emulator: reach, wait and a paced run move the arm, gated, on the wall clock', async () => {
  const { nodeRobotHost } = await import('../src/robot-mujoco-node.ts')
  const inner = nodeRobotHost()
  const opened: any[] = []
  const host = { ...inner, open: async (k: string, w: string) => { const x = await inner.open(k, w); opened.push(x); return x } }
  const asked: string[] = []
  const r = await runTin(HEAD + `fn main() {
  var arm = Arm()
  print(arm.world)
  arm.safe("shoulder_pan", -0.2rad, 0.2rad)
  let t0 = now()
  arm.reach(Pose { shoulder_pan: 0.5rad, elbow_flex: -0.4rad }, 200ms)
  arm.wait(100ms)
  print(now() - t0 >= 300ms)
  print("{arm.observe().at("shoulder_pan").rad()} {arm.observe().at("elbow_flex").rad()}")
  let r = arm.run(policy(o => Some(Pose { gripper: 0.5rad })), 400ms, 50Hz)
  print("{r.steps} {r.stoppedBy} {r.seconds}")
}
`, { robots: host, approve: async (tool: string, input: unknown) => { asked.push(`${tool} ${JSON.stringify(input)}`); return true } } as any)
  try {
    assert.equal(r.error, undefined, r.error)
    const out = r.out.trim().split('\n')
    assert.deepEqual(out.slice(0, 2), ['feetech', 'true'])
    const [pan, elbow] = out[2].split(' ').map(Number)
    // the gate clipped the pan to the safe bound; one count is 2π/4096 rad uncalibrated
    assert.ok(Math.abs(pan - 0.2) < 2 * Math.PI / 4096, `pan ${pan}`)
    assert.ok(Math.abs(elbow + 0.4) < 2 * Math.PI / 4096, `elbow ${elbow}`)
    assert.equal(out[3], '20 steps 400ms')
    assert.equal(asked.length, 1)
    assert.match(asked[0], /^robotHardware .*open Arm \(so101\) on emulator: real motors move under this program/)
    // every write reached the bus: torque on once, then a goal per period
    const frames = await opened[0].frames()
    assert.equal(frames.filter((f: string) => f.startsWith('fffffe10832801')).length, 1, 'torque on once')
    assert.ok(frames.filter((f: string) => f.startsWith('fffffe16832a02')).length >= 10 + 5 + 20)
  } finally {
    for (const w of opened) w.close()
  }
})

test('the hardware watchdog holds the arm on its own thread while the program is stuck', () => {
  // a policy that sleeps 1 s: the hold comes within the timeout + one tick of the last write, not when the call returns
  const a = tinRun(HEAD + 'fn main() {\n  var arm = Arm()\n  arm.watchdog(100ms)\n  let r = arm.run(policy(o => { if o.t > 40ms && o.t < 70ms { sleep(1s) }; Some(Pose { shoulder_pan: 0.1rad }) }), 500ms, 50Hz)\n  print("{r.steps} {r.stoppedBy}")\n}\n')
  assert.match(a.out, /^3 fault: watchdog: \d+(\.\d+)?m?s without a command \(timeout 100ms\) at tick 3/)
  const hold = a.log.findIndex(([, w]) => w === 'hold')
  assert.ok(hold > 0, a.log.join('\n'))
  const quiet = a.log[hold][0] - a.log[hold - 1][0]
  // (the thread's timer counts whole milliseconds, so it can be up to 1 ms early)
  assert.ok(quiet >= 99 && quiet < 100 + 20 + 40, `held ${quiet} ms after the last write`)
  assert.match(a.err, /tin: feetech: watchdog: no command for [\d.]+ms \(timeout 100\.0ms\), the arm was held/)
  // a policy that never returns: the program is killed, the arm was held long before
  const b = tinRun(HEAD + 'fn main() {\n  var arm = Arm()\n  arm.watchdog(100ms)\n  let r = arm.run(policy(o => { if o.t > 40ms { var x = 0\n while true { x = 1 - x } }; Some(Pose { shoulder_pan: 0.1rad }) }), 500ms, 50Hz)\n  print(r.steps)\n}\n', 2500)
  assert.equal(b.killed, true)
  const h = b.log.findIndex(([, w]) => w === 'hold')
  assert.ok(h > 0, b.log.join('\n'))
  assert.ok(b.log[h][0] - b.log[h - 1][0] < 100 + 20 + 40)
  // the default on hardware: 250 ms, on from the start
  const c = tinRun(HEAD + 'fn main() {\n  var arm = Arm()\n  arm.act(Pose { shoulder_pan: 0.1rad })\n  sleep(600ms)\n  print("done")\n}\n')
  assert.equal(c.out.trim(), 'done')
  const ch = c.log.findIndex(([, w]) => w === 'hold')
  assert.ok(ch > 0 && Math.abs(c.log[ch][0] - c.log[ch - 1][0] - 250) < 20, c.log.join('\n'))
})

test('calibration: a LeRobot file maps counts over the reference\'s hardware limits; a bad one stops the open', () => {
  const dir = mkdtempSync(join(tmpdir(), 'tin-cal-'))
  writeFileSync(join(dir, 'arm.json'), JSON.stringify(CAL))
  // the emulator's servos start at 2048 counts: the middle of each 1024..3072 span (wrist_roll reversed)
  const a = tinRun(`robot Arm = so101 { world: feetech, port: "emulator", calibration: "${join(dir, 'arm.json')}" }\nfn main() {\n  let o = Arm().observe()\n  print("{o.at("shoulder_pan").rad()} {o.at("elbow_flex").rad()} {o.at("gripper").rad()}")\n}\n`)
  const [pan, elbow, grip] = a.out.trim().split(' ').map(Number)
  assert.ok(Math.abs(pan - (-1.9198621771937616 + 1.9198621771937634) / 2) < 1e-12, a.out + a.err)
  assert.ok(Math.abs(elbow - (-1.7453292519943295 + 1.5707963267948966) / 2) < 1e-12)
  assert.ok(Math.abs(grip - (-0.17453292519943295 + (2048 - 1024) / 1376 * (1.7453292519943295 + 0.17453292519943295))) < 1e-12)
  assert.doesNotMatch(a.err, /no calibration/)
  writeFileSync(join(dir, 'bad.json'), JSON.stringify({ ...CAL, elbow_flex: { ...CAL.elbow_flex, range_max: 9000 } }))
  const b = tinRun(`robot Arm = so101 { world: feetech, port: "emulator", calibration: "${join(dir, 'bad.json')}" }\nfn main() {\n  let o = Arm().observe()\n}\n`)
  assert.match(b.err, /Arm: cannot open the feetech world: feetech on emulator: calibration .*bad\.json: joint 'elbow_flex' has range_max=9000 \(allowed 0\.\.4095\)/)
})

test('feetech is refused by --native builds and handed off to Node by native tinc run', () => {
  const dir = mkdtempSync(join(tmpdir(), 'tin-ft-native-'))
  const file = join(dir, 'p.tin')
  writeFileSync(file, HEAD + 'fn main() {\n  let o = Arm().observe()\n  print(o.at("gripper").rad())\n}\n')
  const jsBuild = spawnSync(process.execPath, [tinBin, 'build', file, '--native', '-o', join(dir, 'out')], { encoding: 'utf8' })
  assert.equal(jsBuild.status, 1)
  assert.match(jsBuild.stderr, /--target wasi and --native do not support world: feetech yet; use `tin run`/)

  const nativeBin = process.env.TIN_SUITE_COMPILER
  if (nativeBin && existsSync(nativeBin)) {
    const natBuild = spawnSync(nativeBin, ['build', file, '--native', '-o', join(dir, 'out2')], { encoding: 'utf8' })
    assert.equal(natBuild.status, 1)
    assert.match(natBuild.stderr, /--target wasi and --native do not support world: feetech yet; use `tin run`/)

    const noNode = spawnSync(nativeBin, ['run', '--yes', file], { encoding: 'utf8', env: { ...process.env, TIN_NODE_TIN: '' } })
    assert.notEqual(noNode.status, 0)
    assert.match(noNode.stderr, /world: feetech:.*needs Node 24/)

    const handedOff = spawnSync(nativeBin, ['run', '--yes', file], { encoding: 'utf8', env: { ...process.env, TIN_NODE_TIN: tinBin } })
    assert.equal(handedOff.status, 0, handedOff.stderr)
    assert.match(handedOff.stdout.trim(), /^-?\d+(\.\d+)?$/)
  }
})

import { lineSetup } from '../src/robot-feetech-tty.ts'

test('the line: stty sets the speed; above 230400 baud on macOS, where it fails, a raw stty then IOSSIOSPEED', () => {
  const raw = ['raw', '-echo', 'clocal', 'cread']
  const [plain, mac] = lineSetup(1_000_000, 'darwin')
  assert.deepEqual(plain, [['stty', ['1000000', ...raw]]])
  assert.deepEqual(mac.map(([cmd]) => cmd), ['stty', '/usr/bin/perl'])
  assert.deepEqual(mac[0][1], raw)
  assert.equal(mac[1][1].at(-1), '1000000')
  assert.match(mac[1][1][1], /ioctl\(STDIN, 0x80085402,/)
  assert.deepEqual(lineSetup(115_200, 'darwin'), [[['stty', ['115200', ...raw]]]])
  assert.deepEqual(lineSetup(230_400, 'darwin'), [[['stty', ['230400', ...raw]]]])
  assert.deepEqual(lineSetup(1_000_000, 'linux'), [[['stty', ['1000000', ...raw]]]])
})

test('macOS: the IOSSIOSPEED call reaches ioctl and names the failure on a stdin that is no serial port', { skip: process.platform !== 'darwin' && 'macOS only' }, () => {
  const [, [, [cmd, args]]] = lineSetup(1_000_000, 'darwin')
  const r = spawnSync(cmd, args, { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] })
  assert.notEqual(r.status, 0)
  assert.match(r.stderr, /^IOSSIOSPEED: \S/)
})
