// The same ONNX policy in Tin and in strands_robots (https://github.com/strands-labs/robots): Tin runs holosoma on
// the G1 in MuJoCo and traces every tick (TIN_POLICY_TRACE); scripts/policy-compare.py feeds the same observations,
// in order, to the reference's own HolosomaPolicy (onnxruntime for Python) and reports the largest action difference.
// Measured 2026-11-16: 0 rad over 500 ticks (bit-identical: onnxruntime-node 1.31.1 vs onnxruntime 1.32.0, CPU).
// Runs where $PYTHON (or a .venv / python3) has strands_robots + onnxruntime and the files are cached; else skipped.
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { existsSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs'
import { homedir, tmpdir } from 'node:os'
import { join } from 'node:path'
import { findPython } from '../src/py.ts'
import { PRESETS } from '../src/robot-policy.ts'
import { robotAssets } from '../src/robot-assets-load.ts'

const TOL = 1e-5 // radians; float32 graph outputs, room for another platform's kernels
const root = join(import.meta.dirname, '..')
const python = findPython(root)
const cache = (k: string) => process.env.TIN_CACHE ? join(process.env.TIN_CACHE, k) : join(homedir(), '.tin', 'cache', k)
const H = PRESETS.find((p) => p.name === 'holosoma')!
const g1 = robotAssets('g1')!
const why = (() => {
  if (!python) return 'no Python found'
  try { execFileSync(python, ['-c', 'import strands_robots.policy, onnxruntime, huggingface_hub'], { stdio: 'ignore' }) } catch { return `strands_robots with onnxruntime is not importable by ${python} (pip install 'strands-robots[onnx]')` }
  if (!existsSync(join(cache('policies'), `hub/${H.repo}/${H.revision}/${H.files.fastsac}.${H.sha256[H.files.fastsac]}`))) return 'holosoma not cached (run examples/policies/walk.tin once online)'
  if (!g1.files.every(([p, sha]) => existsSync(join(cache('robots'), g1.dir, `${p}.${sha}`)))) return 'G1 files not cached'
  return ''
})()
const HAVE = await Promise.all([import('onnxruntime-node'), import('@mujoco/mujoco')]).then(() => true, () => false)

test('holosoma vx=0.5 on the G1: Tin\'s actions equal strands_robots\' on the same 500 observations (within 1e-5 rad)', { skip: !HAVE ? 'onnxruntime-node or @mujoco/mujoco is not installed' : why || false }, () => {
  const dir = mkdtempSync(join(tmpdir(), 'tin-compare-'))
  const prog = join(dir, 'walk.tin'), trace = join(dir, 'trace.jsonl')
  writeFileSync(prog, 'robot Body = g1 { world: mujoco }\nfn main() {\n  var g1 = Body()\n  print(g1.run(onnx("holosoma?vx=0.5"), 10s, 50Hz).steps)\n}\n')
  const out = execFileSync(process.execPath, [join(root, 'src/cli.ts'), 'run', prog], { encoding: 'utf8', env: { ...process.env, TIN_POLICY_TRACE: trace } })
  assert.equal(out.trim(), '500')
  assert.equal(readFileSync(trace, 'utf8').trim().split('\n').length, 500)
  const res = JSON.parse(execFileSync(python!, [join(root, 'scripts/policy-compare.py'), 'holosoma?vx=0.5', trace], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] }).trim().split('\n').pop()!)
  assert.equal(res.ticks, 500)
  assert.equal(res.reference, 'HolosomaPolicy')
  assert.ok(res.max_abs_diff_rad <= TOL, JSON.stringify(res))
})
