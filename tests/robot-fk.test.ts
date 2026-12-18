// Robot.fk against MuJoCo: tests/fixtures/fk-mujoco.json holds 200 random joint positions per arm and the tool frame
// mj_kinematics computed for them (scripts/robot-chains.ts). Tin's chain must land within 1e-6 m and 1e-6 rad.
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { robotDesc } from '../src/robots.ts'
import { runTin } from './helpers.ts'

const fixture = JSON.parse(readFileSync(new URL('./fixtures/fk-mujoco.json', import.meta.url), 'utf8'))
// a rotation matrix (MuJoCo row-major xmat) → quaternion [w, x, y, z]
function quatOf(m: number[]): number[] {
  const [a, b, c, d, e, f, g, h, i] = m
  const t = a + e + i
  let q: number[]
  if (t > 0) { const s = Math.sqrt(t + 1) * 2; q = [s / 4, (h - f) / s, (c - g) / s, (d - b) / s] }
  else if (a > e && a > i) { const s = Math.sqrt(1 + a - e - i) * 2; q = [(h - f) / s, s / 4, (b + d) / s, (c + g) / s] }
  else if (e > i) { const s = Math.sqrt(1 + e - a - i) * 2; q = [(c - g) / s, (b + d) / s, s / 4, (f + h) / s] }
  else { const s = Math.sqrt(1 + i - a - e) * 2; q = [(d - b) / s, (c + g) / s, (f + h) / s, s / 4] }
  return q
}
const fmt = (x: number) => (Number.isInteger(x) ? x.toFixed(1) : String(x))

for (const id of Object.keys(fixture)) {
  test(`Robot.fk ${id}: 200 random poses match MuJoCo to 1e-6`, async () => {
    const desc = robotDesc(id)!
    const cases = fixture[id] as { q: number[], pos: number[], mat: number[] }[]
    const poses = cases.map((c) => `Pose { ${desc.joints.map((j, i) => `${j.name}: ${fmt(c.q[i])}rad`).join(', ')} }`)
    const src = `robot Arm = ${id}\nfn main() {\n  let a = Arm()\n${poses.map((p) => `  let t = a.fk(${p}).unwrap()\n  print("{t.pos[0]} {t.pos[1]} {t.pos[2]} {t.quat[0]} {t.quat[1]} {t.quat[2]} {t.quat[3]}")`).join('\n')}\n}\n`
    const r = await runTin(src)
    assert.equal(r.error, undefined)
    const rows = r.out.trim().split('\n').map((l) => l.split(' ').map(Number))
    assert.equal(rows.length, cases.length)
    let worstP = 0, worstR = 0
    rows.forEach((row, k) => {
      const want = cases[k]
      for (let i = 0; i < 3; i++) worstP = Math.max(worstP, Math.abs(row[i] - want.pos[i]))
      const qw = quatOf(want.mat), dot = Math.abs(row[3] * qw[0] + row[4] * qw[1] + row[5] * qw[2] + row[6] * qw[3])
      worstR = Math.max(worstR, 2 * Math.acos(Math.min(1, dot)))
    })
    assert.ok(worstP < 1e-6, `position off by ${worstP} m`)
    assert.ok(worstR < 1e-6, `rotation off by ${worstR} rad`)
  })
}

for (const id of Object.keys(fixture)) {
  test(`Robot.ik ${id}: 25 MuJoCo tool frames are reached again to 1e-6 (inside the limits)`, async () => {
    const desc = robotDesc(id)!
    const cases = (fixture[id] as { q: number[], pos: number[], mat: number[] }[]).slice(0, 25)
    const src = `robot Arm = ${id}\nfn main() {\n  let a = Arm()\n` + cases.map((c) => {
      const q = quatOf(c.mat)
      return `  let g = Transform { pos: [${c.pos.map(fmt).join(', ')}], quat: [${q.map(fmt).join(', ')}] }
  match a.ik(g) {
    Ok(p) => {
      let d = a.fk(p).unwrap().distance(g)
      var inside = true
      for j in a.joints { match p.get(j.name) { Some(x) => if x < j.lo || x > j.hi { inside = false }, None => {} } }
      print("{d.0} {d.1} {inside}")
    }
    Err(e) => print("err {e}"),
  }`
    }).join('\n') + '\n}\n'
    const r = await runTin(src)
    assert.equal(r.error, undefined)
    const rows = r.out.trim().split('\n')
    assert.equal(rows.length, cases.length)
    for (const row of rows) {
      assert.doesNotMatch(row, /^err/)
      const [dp, dr, inside] = row.split(' ')
      assert.ok(Number(dp) < 1e-6 && Number(dr) < 1e-6, row)
      assert.equal(inside, 'true')
    }
  })
}

test('Robot.ik: an unreachable point is an Err that says how close it got; an arm without a chain says so', async () => {
  const r = await runTin(`robot Arm = ur5e\nfn main() {\n  let a = Arm()\n  print(a.ikPoint(3.0, 0.0, 0.0))\n}\n`)
  assert.match(r.out, /Err\("ik: no joint positions within the limits reach that point \(closest is \d+\.\d+ mm away\)"\)/)
  const g = await runTin(`robot Dog = unitree_go2\nfn main() {\n  let a = Dog()\n  print(a.endEffector())\n}\n`)
  assert.match(g.out, /unitree_go2 has no kinematic chain in Tin yet/)
})
