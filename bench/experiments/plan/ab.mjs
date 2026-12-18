// ab.mjs <runs> <maxload> label=cmd::arg::arg ... : interleaved wall-time medians of programs, for a before/after with
// an A/A control. The first label is the base; every output must equal its output; a round waits while the 1-minute
// load is above maxload; the order alternates. It does not check power or other jobs: do that first (bench/PLAN.md).
import { spawnSync } from 'node:child_process'
import { loadavg } from 'node:os'
const [n, max, ...specs] = process.argv.slice(2)
const lanes = specs.map((s) => { const i = s.indexOf('='); const [cmd, ...args] = s.slice(i + 1).split('::'); return { label: s.slice(0, i), cmd, args, t: [] } })
const sleep = (ms) => Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms)
const run = (l) => { const s = process.hrtime.bigint(); const r = spawnSync(l.cmd, l.args, { encoding: 'utf8', maxBuffer: 1 << 28 }); const ms = Number(process.hrtime.bigint() - s) / 1e6; if (r.status !== 0) throw new Error(l.label + ' failed ' + r.stderr); return { ms, out: r.stdout } }
const first = lanes.map((l) => run(l).out)
if (new Set(first).size !== 1) console.log('OUTPUTS DIFFER', first)
const loads = []
for (let r = 0; r < +n; r++) {
  while (loadavg()[0] > +max) sleep(10000)
  loads.push(loadavg()[0])
  for (const l of r % 2 ? [...lanes].reverse() : lanes) { const x = run(l); if (x.out !== first[0]) throw new Error(l.label + ' output changed'); l.t.push(x.ms) }
}
const med = (a) => { const s = [...a].sort((x, y) => x - y); return s[s.length >> 1] }
const base = med(lanes[0].t)
for (const l of lanes) console.log(l.label.padEnd(14), med(l.t).toFixed(1).padStart(8), 'ms', ((med(l.t) / base - 1) * 100).toFixed(1).padStart(7) + '%', ` min ${Math.min(...l.t).toFixed(1)} max ${Math.max(...l.t).toFixed(1)}`)
console.log(`n=${n} load ${Math.min(...loads).toFixed(1)}-${Math.max(...loads).toFixed(1)} same output: ${new Set(first).size === 1}`)
