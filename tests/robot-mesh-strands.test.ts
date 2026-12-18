// The mesh against strands-robots itself, both ways: a simulated SO-101 mounted by strands_robots.Mesh on loopback,
// driven by a Tin program as a typed Robot<Far> (`world: mesh`); and a Tin program's robot served as a device
// (`mesh: "tenant/id"`), driven by strands-robots' own client. Runs where $PYTHON (or python3) imports strands_robots with its mesh extra
// (`pip install 'strands-robots[mesh,mujoco]'`, Python 3.12) and @diskette/dialtone is in ~/.tin/mesh; else skipped
// with why. Both sides listen on 127.0.0.1 only with scouting off, and run in the loopback-only sandbox on macOS:
// a real robot on this network is never reached.
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { execFileSync, spawn } from 'node:child_process'
import { existsSync, mkdtempSync, writeFileSync } from 'node:fs'
import { homedir, tmpdir } from 'node:os'
import { join } from 'node:path'
import { findPython } from '../src/py.ts'
import { findMbedtls, findZenoh } from '../src/native.ts'

const root = join(import.meta.dirname, '..')
const python = findPython(root)
const strands = (() => {
  if (!python) return 'no Python found'
  try { execFileSync(python, ['-c', 'import strands_robots.mesh, zenoh, mujoco'], { stdio: 'ignore' }); return '' } catch { return `strands_robots with its mesh and mujoco extras is not importable by ${python}: set PYTHON to one that has it` }
})()
const dialtone = existsSync(join(homedir(), '.tin/mesh/node_modules/@diskette/dialtone')) ? '' : '@diskette/dialtone is not in ~/.tin/mesh'
const skip = strands || dialtone || false
const dir = mkdtempSync(join(tmpdir(), 'tin-mesh-strands-'))
const LOOPBACK_ONLY = '(version 1)(allow default)(deny network*)(allow network-bind (local ip "localhost:*"))(allow network-inbound (local ip "localhost:*"))(allow network-outbound (remote ip "localhost:*"))'

function run(cmd: string, args: string[], env: Record<string, string>) {
  const boxed = process.platform === 'darwin'
  const child = spawn(boxed ? '/usr/bin/sandbox-exec' : cmd, boxed ? ['-p', LOOPBACK_ONLY, cmd, ...args] : args, { env: { ...process.env, ...env }, cwd: dir, stdio: ['ignore', 'pipe', 'pipe'] })
  const got = { out: '', err: '' }
  child.stdout.on('data', (d) => (got.out += d))
  child.stderr.on('data', (d) => (got.err += d))
  const done = new Promise<number | null>((r) => child.on('close', r))
  const kill = setTimeout(() => child.kill('SIGKILL'), 90_000)
  done.then(() => clearTimeout(kill))
  return { child, got, done, until: async (re: RegExp, ms = 60_000) => { const end = Date.now() + ms; while (!re.test(got.out) && Date.now() < end) await new Promise((r) => setTimeout(r, 50)); return re.test(got.out) } }
}

const DEVICE = `
import sys, time
from strands_robots import Robot, Mesh
m = Mesh(f"zenoh://?listen=tcp/127.0.0.1:{sys.argv[1]}", tenant="tintest")
arm = Robot("so101", id="arm1")
m.mount(arm)
print("MOUNTED", flush=True)
end = time.time() + 60
while time.time() < end and not arm.estopped:
    time.sleep(0.1)
print("ESTOPPED", arm.estopped, round(float(arm.observe(images=False).joints.positions[0]), 3), flush=True)
m.close()
`

test('a strands-robots device is a typed Tin robot: observe, reach, its own events, and an estop that latches the device', { skip, timeout: 120_000 }, async () => {
  const port = 21000 + Math.floor(Math.random() * 20000)
  writeFileSync(join(dir, 'device.py'), DEVICE)
  const dev = run(python!, [join(dir, 'device.py'), String(port)], {})
  try {
    assert.ok(await dev.until(/MOUNTED/), `the device did not mount:\n${dev.got.err}`)
    writeFileSync(join(dir, 'far.tin'), `robot Far = so101 { world: mesh, device: "tintest/arm1" }
fn main() {
  var far = Far()
  let ev = far.events()
  match ev.within(1ms) { _ => {} }
  print("open {far.world} {far.observe().joints.len}")
  far.reach(Pose { shoulder_pan: 20deg }, 1s)
  print(far.observe().get("shoulder_pan").unwrap() > 10deg)
  // the device's own state samples arrive as events, and so does the e-stop it latches
  var state = false
  for i in 0..30 {
    match ev.within(100ms) { Ok(Some(RobotState(o))) => { state = o.get("shoulder_pan").unwrap() > 10deg }, _ => {} }
    if state { break }
  }
  far.estop()
  print(far.stopped())
  var stop = false
  for i in 0..30 {
    match ev.within(100ms) { Ok(Some(RobotEStop { engaged, by })) => { stop = engaged }, _ => {} }
    if stop { break }
  }
  print("{state} {stop}")
}
`)
    const tin = run(process.execPath, [join(root, 'bin/tin'), 'run', '--yes', '--no-env-file', join(dir, 'far.tin')], { TIN_MESH_SCOUTING: 'off', TIN_MESH_STRANDS_CONNECT: `tcp/127.0.0.1:${port}`, TIN_MESH_LISTEN: `tcp/127.0.0.1:${port + 1}` })
    assert.equal(await tin.done, 0, tin.got.err)
    assert.equal(tin.got.out, 'open mesh 6\ntrue\ntrue\ntrue true\n')
    // the device's own latch is engaged, and it is where the Tin program moved it
    assert.ok(await dev.until(/ESTOPPED/, 10_000), dev.got.out + dev.got.err)
    const m = /ESTOPPED (\w+) ([-\d.]+)/.exec(dev.got.out)!
    assert.equal(m[1], 'True')
    assert.ok(Number(m[2]) > 0.17, dev.got.out)
  } finally {
    dev.child.kill()
  }
})

// the other way round: a robot of a Tin program served on the mesh (`mesh: "tintest/arm2"`), driven by strands-robots'
// own client: discovered, observed, moved through the Tin robot's gate, refused, a skill run, e-stopped
const CLIENT = `
import sys
from strands_robots import Mesh
m = Mesh(f"zenoh://?connect=tcp/127.0.0.1:{sys.argv[1]}", tenant="tintest")
found = m.discover("device(*)", min_count=1, timeout=20)
print("FOUND", [(d.id, d.device_type, list(d.manifest.get("skills", []))) for d in found], flush=True)
print("OBS", list(m.invoke("arm2", "observe", timeout=5).joints.names)[:2], flush=True)
print("ACT", round(float(m.invoke("arm2", "act", action={"shoulder_pan": 0.3}, seconds=0.5, timeout=8).joints.positions[0]), 1), flush=True)
try:
    m.invoke("arm2", "act", action={"shoulder_pan": 9.0}, seconds=0.5, timeout=8)
except Exception as e:
    print("REFUSED", type(e).__name__, str(e), flush=True)
print("SKILL", m.invoke("arm2", "skill", name="wave", seconds=0.5, timeout=5), flush=True)
m.invoke("arm2", "estop", timeout=5)
print("LOCKOUT", m.invoke("arm2", "lockout", timeout=5)["engaged"], flush=True)
m.close()
`

test('a Tin robot served on the mesh is a strands-robots device: discovered, observed, moved through its gate, e-stopped', { skip, timeout: 120_000 }, async () => {
  const port = 21000 + Math.floor(Math.random() * 20000)
  writeFileSync(join(dir, 'served.tin'), `fn wave(): Policy => sequence([step(Pose { shoulder_pan: 20deg }, 200ms), step(Pose { shoulder_pan: 0deg }, 200ms)])
robot Arm = so101 { mesh: "tintest/arm2", skills: [wave] }
fn main() {
  var arm = Arm()
  print("serving")
  arm.serveFor(40s)
}
`)
  writeFileSync(join(dir, 'client.py'), CLIENT)
  const tin = run(process.execPath, [join(root, 'bin/tin'), 'run', '--yes', '--no-env-file', join(dir, 'served.tin')], { TIN_MESH_SCOUTING: 'off', TIN_MESH_STRANDS_LISTEN: `tcp/127.0.0.1:${port}`, TIN_MESH_LISTEN: `tcp/127.0.0.1:${port + 1}` })
  try {
    assert.ok(await tin.until(/serving/), tin.got.err)
    const py = run(python!, [join(dir, 'client.py'), String(port)], {})
    assert.equal(await py.done, 0, py.got.err)
    assert.equal(py.got.out, [
      "FOUND [('arm2', 'so101', ['wave'])]",
      "OBS ['shoulder_pan', 'shoulder_lift']",
      'ACT 0.3',
      'REFUSED RequestRefused shoulder_pan target 9rad is outside its range -1.91986rad..1.91986rad',
      "SKILL {'name': 'wave', 'started': True}",
      'LOCKOUT True',
      '',
    ].join('\n'))
  } finally {
    tin.child.kill()
  }
})

// the same device driven by a NATIVE executable: the mesh world is the prelude's (std/mesh's rpcs), the same on every
// host, and a program whose robots are all on the mesh links no MuJoCo
const zenohMissing = findZenoh() && findMbedtls() ? '' : 'zenoh-c or Mbed TLS is not installed (sh scripts/install-native.sh zenoh tls)'

test('a native executable drives a strands-robots device as a typed robot, with no MuJoCo linked', { skip: skip || zenohMissing || false, timeout: 300_000 }, async () => {
  const port = 21000 + Math.floor(Math.random() * 20000)
  writeFileSync(join(dir, 'device.py'), DEVICE)
  writeFileSync(join(dir, 'farn.tin'), `robot Far = so101 { world: mesh, device: "tintest/arm1" }
fn main() {
  var far = Far()
  print("open {far.world} {far.observe().joints.len}")
  far.reach(Pose { shoulder_pan: 20deg }, 1s)
  print(far.observe().get("shoulder_pan").unwrap() > 10deg)
  let ev = far.events()
  var state = false
  for i in 0..30 {
    match ev.within(100ms) { Ok(Some(RobotState(o))) => { state = o.get("shoulder_pan").unwrap() > 10deg }, _ => {} }
    if state { break }
  }
  far.estop()
  print("{state} {far.stopped()}")
}
`)
  execFileSync(process.execPath, [join(root, 'bin/tin'), 'build', '--native', join(dir, 'farn.tin'), '-o', join(dir, 'farn')], { env: { ...process.env, TIN_MUJOCO: join(dir, 'no-mujoco') }, stdio: 'pipe' })
  const dev = run(python!, [join(dir, 'device.py'), String(port)], {})
  try {
    assert.ok(await dev.until(/MOUNTED/), `the device did not mount:\n${dev.got.err}`)
    const far = run(join(dir, 'farn'), [], { TIN_APPROVE: 'all', TIN_MESH_SCOUTING: 'off', TIN_MESH_STRANDS_CONNECT: `tcp/127.0.0.1:${port}`, TIN_MESH_LISTEN: `tcp/127.0.0.1:${port + 1}` })
    assert.equal(await far.done, 0, far.got.err)
    assert.equal(far.got.out, 'open mesh 6\ntrue\ntrue true\n')
    assert.ok(await dev.until(/ESTOPPED True/, 10_000), dev.got.out + dev.got.err)
  } finally {
    dev.child.kill()
  }
})

test('a native executable serves its robot as a strands-robots device, as tin run does', { skip: skip || zenohMissing || false, timeout: 300_000 }, async () => {
  const port = 21000 + Math.floor(Math.random() * 20000)
  writeFileSync(join(dir, 'servedn.tin'), `fn wave(): Policy => sequence([step(Pose { shoulder_pan: 20deg }, 200ms), step(Pose { shoulder_pan: 0deg }, 200ms)])
robot Arm = so101 { mesh: "tintest/arm2", skills: [wave] }
fn main() {
  var arm = Arm()
  print("serving")
  arm.serveFor(12s)
  print("end {arm.stopped()}")
}
`)
  writeFileSync(join(dir, 'client.py'), CLIENT)
  execFileSync(process.execPath, [join(root, 'bin/tin'), 'build', '--native', join(dir, 'servedn.tin'), '-o', join(dir, 'servedn')], { stdio: 'pipe' })
  const tin = run(join(dir, 'servedn'), [], { TIN_APPROVE: 'all', TIN_MESH_SCOUTING: 'off', TIN_MESH_STRANDS_LISTEN: `tcp/127.0.0.1:${port}`, TIN_MESH_LISTEN: `tcp/127.0.0.1:${port + 1}` })
  try {
    assert.ok(await tin.until(/serving/), tin.got.err)
    const py = run(python!, [join(dir, 'client.py'), String(port)], {})
    assert.equal(await py.done, 0, py.got.err)
    assert.equal(py.got.out, [
      "FOUND [('arm2', 'so101', ['wave'])]",
      "OBS ['shoulder_pan', 'shoulder_lift']",
      'ACT 0.3',
      'REFUSED RequestRefused shoulder_pan target 9rad is outside its range -1.91986rad..1.91986rad',
      "SKILL {'name': 'wave', 'started': True}",
      'LOCKOUT True',
      '',
    ].join('\n'))
    assert.equal(await tin.done, 0, tin.got.err)
    assert.equal(tin.got.out, 'serving\nend true\n')
  } finally {
    tin.child.kill()
  }
})
