// Alternate before/after order and run an extra copy of the new binary as a control.
// Both the checkout comparison and the runner for cross-compiled binaries check the
// same outputs. No result is returned unless all lanes agree on every workload.
import { loadavg } from 'node:os'
import { checkedResults } from './check.mjs'

export function measure(lanes, rounds) {
  if (!Number.isSafeInteger(rounds) || rounds < 3 || rounds % 2 !== 1) throw new Error('expected an odd number of rounds (at least 3)')
  const date = new Date().toISOString()
  const load = []
  const outputs = []
  for (let i = 0; i < rounds; i++) {
    load.push(loadavg()[0])
    for (const [key, run] of i % 2 ? [...lanes].reverse() : lanes) outputs.push([key + i, run()])
    console.error(`round ${i + 1}/${rounds}, load ${load[i].toFixed(1)}`)
  }
  const results = {}
  const round = (x) => Number(x.toFixed(3))
  for (const [name, row] of Object.entries(checkedResults(outputs))) {
    const times = {}
    for (const [key] of lanes) {
      const runs = Array.from({ length: rounds }, (_, i) => row[key + i].ns)
      times[key] = { median: [...runs].sort((a, b) => a - b)[rounds >> 1], min: Math.min(...runs), max: Math.max(...runs), runs }
    }
    const native = round(times.before.median / times.after.median)
    const tinRun = times.beforeRun ? round(times.beforeRun.median / times.afterRun.median) : undefined
    const control = round(times.control.median / times.after.median)
    results[name] = { check: row.before0.check, native, tinRun, control, times }
  }
  return { date, load, results }
}
