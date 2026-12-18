#!/usr/bin/env node
// Run the same workload file with two local Tin checkouts. Alternate the order across
// rounds, time a second copy of the new native executable as a noise check, and keep
// every measurement. Usage: node bench/std/compare.mjs ../tin-before [rounds] [out.json] [after|before] [main.tin|variants.tin]
// Select before to repeat the original suite, whose smaller module can change native inlining.
import { execFileSync, spawnSync } from 'node:child_process'
import { copyFileSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { arch, cpus, loadavg, platform, release, tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { checkedResults } from './check.mjs'
import { machineLabel } from '../machine.mjs'

const [base, count = '5', out, workload = 'after', fileName = 'main.tin'] = process.argv.slice(2)
const rounds = Number(count)
if (!base || !Number.isSafeInteger(rounds) || rounds < 3 || rounds % 2 !== 1) {
  throw new Error('give a baseline checkout and an odd number of rounds (at least 3)')
}
const root = join(import.meta.dirname, '..', '..')
if (!['after', 'before'].includes(workload)) throw new Error('select the after or before workload')
if (!['main.tin', 'variants.tin'].includes(fileName)) throw new Error('select main.tin or variants.tin')
const program = join(workload === 'before' ? resolve(base) : root, 'bench/std', fileName)
const run = (cwd, cmd, args) => execFileSync(cmd, args, { cwd, encoding: 'utf8', env: { ...process.env, ONLY: '' } }).trimEnd()
const versions = { node: process.version, cc: run(root, process.env.CC || 'cc', ['--version']).split('\n')[0] }
const machine = { cpu: cpus()[0]?.model, cores: cpus().length, platform: platform(), arch: arch(), release: release() }
const scratch = mkdtempSync(join(tmpdir(), 'tin-compare-'))
try {
  const lanes = []
  for (const [tag, cwd] of [['before', resolve(base)], ['after', root]]) {
    const cli = join(cwd, 'bin/tin')
    versions[tag] = run(cwd, 'git', ['rev-parse', 'HEAD']) + (run(cwd, 'git', ['status', '--porcelain', '--', 'src', 'std', 'bin']) ? '+dirty' : '')
    const exe = join(scratch, tag)
    run(cwd, cli, ['build', program, '--native', '-o', exe])
    lanes.push([tag, () => run(cwd, exe, [])], [tag + 'Run', () => run(cwd, cli, ['run', program])])
    if (tag === 'after') {
      const copy = join(scratch, 'control')
      copyFileSync(exe, copy)
      lanes.push(['control', () => run(cwd, copy, [])])
    }
  }
  const date = new Date().toISOString()
  const load = []
  const outputs = []
  for (let i = 0; i < rounds; i++) {
    load.push(loadavg()[0])
    for (const [key, measure] of i % 2 ? [...lanes].reverse() : lanes) outputs.push([key + i, measure()])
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
    const tinRun = round(times.beforeRun.median / times.afterRun.median)
    const control = round(times.control.median / times.after.median)
    results[name] = { check: row.before0.check, native, tinRun, control, times }
    console.log(`${name}\t${native}x native\t${tinRun}x tin run\t${control}x control`)
  }
  // macOS reports process-wide hardware counters with time -l. Isolate the JSON and map
  // workloads whose original estimates were in cycles and instructions, including startup.
  const counters = {}
  if (platform() === 'darwin') {
    for (const name of ['json.parse', 'json.stringify', 'json.field', 'map.string', 'map.urls']) {
      if (!results[name]) continue
      const samples = { before: [], after: [] }
      for (let i = 0; i < rounds; i++) {
        for (const tag of i % 2 ? ['after', 'before'] : ['before', 'after']) {
          const r = spawnSync('/usr/bin/time', ['-l', join(scratch, tag)], {
            cwd: root, encoding: 'utf8', env: { ...process.env, LC_ALL: 'C', ONLY: name },
          })
          if (r.status !== 0) throw new Error(r.stderr || String(r.error))
          const measured = checkedResults([[tag, r.stdout]])
          if (measured[name]?.[tag].check !== results[name].check) throw new Error(name + ': counter run disagreed')
          const instructions = Number(/(\d+)\s+instructions retired/.exec(r.stderr)?.[1])
          const cycles = Number(/(\d+)\s+cycles elapsed/.exec(r.stderr)?.[1])
          if (instructions && cycles) samples[tag].push({ instructions, cycles })
        }
      }
      if (samples.before.length === rounds && samples.after.length === rounds) counters[name] = samples
    }
  }
  const method = `Times are ns/op, best of 3 per process. Speedups divide the baseline median by the new median. Control divides a second copy of the new native binary by the first. Both builds use the same ${fileName} from the ${workload} checkout. Optional native process counters include setup and all three timed iterations.`
  const suite = fileName === 'variants.tin' ? 'variants' : 'std'
  const file = out || join(root, 'bench/results', `compare-${suite}-${date.slice(0, 10)}-${machineLabel()}.json`)
  writeFileSync(file, JSON.stringify({ date, versions, machine, rounds, load, method, results, counters }, null, 2) + '\n')
  console.log('wrote ' + file)
} finally {
  rmSync(scratch, { recursive: true, force: true })
}
