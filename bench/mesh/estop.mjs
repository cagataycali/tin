// E-stop latency under load: a real strands_robots sim SO-101 (tests/mesh/peer_robot.py, state at 50 Hz),
// a flood session doing observe + act back to back, and stops sent through Tin's own path (zenohMesh().estop, which is
// what std/mesh's mesh.estop calls). Latency = estop() call → the device's `hold` line on its stdout (pipe included).
// Arms, interleaved stop by stop in a shuffled order per round: QOS (real_time/express/block, design §6),
// QOS2 (a second identical host: the A/A noise) and DEFAULT (session QoS). After each stop the device is resumed.
//   node bench/mesh/estop.mjs [n per arm = 1000] [python with strands_robots] <strands-labs/robots checkout>
// The checkout can also come from $TIN_ROBOTS_REF.
import { spawn } from 'node:child_process'
import { join } from 'node:path'
import { loadDialtone, zenohMesh } from '../../src/mesh-zenoh.ts'

const n = Number(process.argv[2] ?? 1000)
const py = process.argv[3] ?? 'python3'
const robots = process.argv[4] ?? process.env.TIN_ROBOTS_REF
if (!robots) throw new Error('give the strands-labs/robots checkout: argument 3, or TIN_ROBOTS_REF')
const T = 'tinbench', D = 'arm1'
const z = await loadDialtone()
if (!z) throw new Error('no dialtone in ~/.tin/mesh')
const dev = spawn(py, [join(robots, 'tests/mesh/peer_robot.py'), 'zenoh://', T, D, '50', '500'], { stdio: ['ignore', 'pipe', 'pipe'] })
let wake = null, buf = ''
await new Promise((r) => dev.stdout.on('data', (d) => { buf += d; let i; while ((i = buf.indexOf('\n')) >= 0) { const l = buf.slice(0, i); buf = buf.slice(i + 1); if (l === 'ready') r(); if (l.startsWith('hold')) wake?.(performance.now()) } }))
const arms = { QOS: zenohMesh({ identity: null }), QOS2: zenohMesh({ identity: null }), DEFAULT: zenohMesh({ identity: null, estopQos: false }) }
const ctl = arms.QOS // its rpc path (Tin's own) resumes the device and runs the flood's twin session below
const flood = zenohMesh({ identity: null })
await Promise.all(Object.values(arms).map((m) => m.estop('warm-up', 'device(none)')))
await new Promise((r) => setTimeout(r, 1500))
const o = JSON.parse(await ctl.rpc(T, D, 'observe', '{}', 2000))
const pose = JSON.stringify({ action: Object.fromEntries(o.names.map((nm) => [nm, 0])), steps: 1 })
let flooding = true, floodOps = 0
;(async () => { while (flooding) { try { await flood.rpc(T, D, 'observe', '{}', 2000); await flood.rpc(T, D, 'act', pose, 2000) } catch {} floodOps += 2 } })()
const lat = { QOS: [], QOS2: [], DEFAULT: [] }
let lost = 0
for (let i = 0; i < n; i++) {
  const order = Object.keys(arms).sort(() => Math.random() - 0.5)
  for (const arm of order) {
    const got = new Promise((r) => { wake = r })
    const t0 = performance.now()
    await arms[arm].estop(T, 'device(*)')
    const t1 = await Promise.race([got, new Promise((r) => setTimeout(() => r(NaN), 2000))])
    if (Number.isFinite(t1)) lat[arm].push(t1 - t0); else lost++
    wake = null
    try { await ctl.rpc(T, D, 'resume', JSON.stringify({ approved_by: 'bench' }), 2000) } catch {}
    await new Promise((r) => setTimeout(r, 15))
  }
}
flooding = false
const pct = (xs, p) => xs[Math.ceil((p / 100) * xs.length) - 1]
const out = { n_per_arm: n, lost, flood_ops: floodOps, host: 'loopback (one machine)', path: 'zenohMesh().estop (Tin) → strands/{tenant}/@estop → peer_robot.py hold' }
for (const [arm, xs] of Object.entries(lat)) {
  xs.sort((a, b) => a - b)
  out[arm] = { landed: xs.length, p50_ms: +pct(xs, 50).toFixed(3), p90_ms: +pct(xs, 90).toFixed(3), p99_ms: +pct(xs, 99).toFixed(3), max_ms: +xs.at(-1).toFixed(3) }
}
console.log(JSON.stringify(out, null, 1))
dev.kill()
process.exit(0)
