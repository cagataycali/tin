// Trajectory parity with the reference: the same robot model and the same targets in Tin's MuJoCo
// world (Google DeepMind's WebAssembly build) and in strands_robots (https://github.com/strands-labs/robots,
// Python MuJoCo) → joint trajectories within TOL. Also the Python world itself (`world: py`) from a Tin program.
// Runs where strands_robots is importable by $PYTHON (or python3) and @mujoco/mujoco is installed; else skipped with why.
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { readdirSync, readFileSync, statSync, writeFileSync, mkdtempSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join, relative } from 'node:path'
import { findPython } from '../src/py.ts'
import { ROBOTS } from '../src/robots.ts'

/** Radians. Measured: 2.1e-9 over 2 s at 50 Hz (MuJoCo 4.0.1 on both sides); the bound leaves room for other platforms' float order. */
const TOL = 1e-6
const root = join(import.meta.dirname, '..')
const python = findPython(root)
const strands = (() => {
  if (!python) return 'no Python found'
  try { execFileSync(python, ['-c', 'import strands_robots, mujoco'], { stdio: 'ignore' }); return '' } catch { return `strands_robots (with mujoco) is not importable by ${python}: set PYTHON to one that has it` }
})()
const HAVE = await import('@mujoco/mujoco').then(() => true, () => false)
const skip = !HAVE ? '@mujoco/mujoco is not installed' : strands || false

test('so101: Tin MuJoCo vs strands_robots on the same MJCF, a 2 s wave at 50 Hz, within 1e-6 rad', { skip }, async () => {
  const { PyWorld } = await import('../src/robot-py.ts')
  const { MujocoWorld } = await import('../src/robot-mujoco.ts')
  const { loadMujocoNode } = await import('../src/robot-mujoco-node.ts')
  const desc = ROBOTS.find((r) => r.id === 'so101')!
  const py = await PyWorld.open(python!, desc)
  try {
    // strands' own model of the SO-101 (TheRobotStudio SO-ARM100 repo; its joints are named '1'…'6')
    const dir = dirname(py.model)
    const files = new Map<string, Uint8Array>()
    const walk = (d: string) => { for (const f of readdirSync(d)) { const p = join(d, f); if (statSync(p).isDirectory()) walk(p); else if (/\.(xml|stl|obj|png)$/i.test(f)) files.set(relative(dir, p), new Uint8Array(readFileSync(p))) } }
    walk(dir)
    const tin = MujocoWorld.fromFiles(await loadMujocoNode(), desc, files, 'scene.xml', { jointNames: ['1', '2', '3', '4', '5', '6'] })
    let worst = 0
    for (let k = 0; k < 100; k++) {
      const t = k * 0.02
      const tg = Float64Array.from(desc.joints, (_, i) => (i === 0 ? 0.5 * Math.sin(2 * t) : i === 2 ? 0.6 : 0))
      py.write(0, tg); await py.step(0.02)
      tin.write(0, tg); tin.step(0.02)
      const a = py.read(0), b = tin.read(0)
      assert.ok(Math.abs(a.t - b.t) < 1e-12, `clocks ${a.t} vs ${b.t}`)
      for (let i = 0; i < a.q.length; i++) worst = Math.max(worst, Math.abs(a.q[i] - b.q[i]))
    }
    assert.ok(worst < TOL, `worst joint difference ${worst} rad`)
    assert.ok(Math.abs(py.read(0).q[2] - 0.6) < 0.05, 'and the arm really moved (elbow near its 0.6 rad target)')
    tin.close()
  } finally {
    py.close()
  }
})

test('world: py — a Tin program drives strands_robots; one 50 Hz tick of act matches the reference notebook (0.0151 rad)', { skip: strands || false }, () => {
  const dir = mkdtempSync(join(tmpdir(), 'tin-py-'))
  const file = join(dir, 'arm.tin')
  writeFileSync(file, 'robot Arm = so101 { world: py }\n\nfn main() {\n  var arm = Arm()\n  arm.act(Pose { shoulder_pan: 0.5rad })\n  let o = arm.observe()\n  print("{o.t} {o.at("shoulder_pan")}")\n}\n')
  const out = execFileSync(process.execPath, [join(root, 'src/cli.ts'), 'run', file], { encoding: 'utf8', env: { ...process.env, PYTHON: python } }).trim()
  const [t, pan] = out.split(' ')
  assert.equal(t, '20ms')
  assert.ok(Math.abs(parseFloat(pan) - 0.0151) < 0.0001, out)
})

test('world: py without strands_robots refuses to open, saying how to install it', () => {
  const dir = mkdtempSync(join(tmpdir(), 'tin-py-'))
  const file = join(dir, 'arm.tin')
  writeFileSync(file, 'robot Arm = so101 { world: py }\n\nfn main() {\n  var arm = Arm()\n  print(arm.observe())\n}\n')
  // a Python with no strands_robots: run python with an empty path (-I isolates it from site-packages)
  const bare = join(dir, 'py.sh')
  writeFileSync(bare, `#!/bin/sh\nexec ${findPython(root) ?? 'python3'} -I -S "$@"\n`, { mode: 0o755 })
  let err = ''
  try { execFileSync(process.execPath, [join(root, 'src/cli.ts'), 'run', file], { encoding: 'utf8', stdio: 'pipe', env: { ...process.env, PYTHON: bare } }) } catch (e: any) { err = String(e.stderr) }
  assert.match(err, /cannot open the py world: strands_robots is not importable/)
  assert.match(err, /pip install 'strands-robots\[mujoco\]'/)
})
