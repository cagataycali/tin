// node bench/experiments/why/time.mjs <runs> <max load> <exe>... : interleaved wall-time medians of executables (no
// arguments), each round waiting until the 1-minute load is at most <max load>; the first exe is the baseline.
import { spawnSync } from 'node:child_process'
import { loadavg } from 'node:os'
const n = +process.argv[2], max = +process.argv[3], bins = process.argv.slice(4), t = Object.fromEntries(bins.map(b => [b, []]))
const sleep = (ms) => Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms)
for (const b of bins) spawnSync(b, [], { stdio: 'ignore' })
const loads = []
for (let r = 0; r < n; r++) {
  while (loadavg()[0] > max) sleep(5000)
  loads.push(loadavg()[0])
  for (const b of (r % 2 ? [...bins].reverse() : bins)) { const s = process.hrtime.bigint(); spawnSync(b, [], { stdio: 'ignore' }); t[b].push(Number(process.hrtime.bigint() - s) / 1e6) }
}
const med = a => { const s = [...a].sort((x, y) => x - y); return s[s.length >> 1] }
const base = med(t[bins[0]])
for (const b of bins) console.log(b.padEnd(24), med(t[b]).toFixed(1).padStart(8), ((med(t[b]) / base - 1) * 100).toFixed(1).padStart(6) + '%')
console.log('load', Math.min(...loads).toFixed(1), '-', Math.max(...loads).toFixed(1))
