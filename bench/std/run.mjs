#!/usr/bin/env node
// The standard library benchmark: bench/std/main.tin natively and under `tin run`, bench/std/main.mjs on Node and Bun.
//   node bench/std/run.mjs [--only=json] [--out=file.json]
// A full run (no --only) writes bench/results/std-<date>-<machine>.json and the table between the BENCH:STD markers in
// bench/README.md.
// Every workload prints its nanoseconds per operation (best of 3 inside the process) and a check of the work; a row
// whose checks differ between lanes is refused (✗), not compared. One machine, one run: differences under ~10% are noise.
// The Tin it names is the commit, +dirty when anything outside bench/ differs from it (the benchmark itself may).
import { spawnSync } from 'node:child_process'
import { mkdtempSync, readFileSync, writeFileSync } from 'node:fs'
import { tmpdir, cpus, platform, arch, loadavg } from 'node:os'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { machineLabel } from '../machine.mjs'

const here = dirname(fileURLToPath(import.meta.url))
const root = join(here, '..', '..')
const args = Object.fromEntries(process.argv.slice(2).map((a) => a.replace(/^--/, '').split('=')).map(([k, v]) => [k, v ?? true]))
const env = { ...process.env, ...(args.only ? { ONLY: String(args.only) } : {}) }
const tin = join(root, 'bin', 'tin')
const which = (cmd) => { const r = spawnSync('sh', ['-c', `command -v ${cmd}`], { encoding: 'utf8' }); return r.status === 0 ? r.stdout.trim() : undefined }
const dir = mkdtempSync(join(tmpdir(), 'tin-std-'))
const exe = join(dir, 'std')
const b = spawnSync(process.execPath, [tin, 'build', join(here, 'main.tin'), '--native', '-o', exe], { encoding: 'utf8' })
const lanes = [
  ['Tin native', b.status === 0 ? [exe, []] : undefined],
  ['tin run', [process.execPath, [tin, 'run', join(here, 'main.tin')]]],
  ['Node', [process.execPath, [join(here, 'main.mjs')]]],
  ['Bun', which('bun') ? [which('bun'), [join(here, 'main.mjs')]] : undefined],
].filter(([, c]) => c)
if (b.status !== 0) console.error(`bench/std: no native lane (${b.stderr.trim().split('\n')[0]})`)
const results = {}
for (const [lane, [cmd, a]] of lanes) {
  const r = spawnSync(cmd, a, { env, encoding: 'utf8', maxBuffer: 1 << 24 })
  if (r.status !== 0) { console.error(`${lane}: exit ${r.status}\n${r.stderr.slice(-500)}`); continue }
  for (const line of r.stdout.trim().split('\n')) {
    const [name, ns, check] = line.split('\t')
    ;(results[name] ??= {})[lane] = { ns: Number(ns), check }
  }
}
const names = Object.keys(results)
const fmt = (ns) => (ns >= 1e6 ? `${(ns / 1e6).toFixed(2)} ms` : ns >= 1e3 ? `${(ns / 1e3).toFixed(1)} µs` : `${ns.toFixed(ns < 10 ? 1 : 0)} ns`)
const head = ['workload', ...lanes.map(([l]) => l), 'native vs best JS']
const rows = [head, head.map(() => '---')]
for (const n of names) {
  const r = results[n]
  const checks = new Set(Object.values(r).map((x) => x.check))
  const same = checks.size === 1
  const js = ['Node', 'Bun'].map((l) => r[l]?.ns).filter((x) => x !== undefined)
  const best = js.length ? Math.min(...js) : undefined
  const nat = r['Tin native']?.ns
  rows.push([n, ...lanes.map(([l]) => (r[l] ? fmt(r[l].ns) : '—')), !same ? `✗ checks differ: ${[...checks].join(' / ')}` : nat !== undefined && best ? `${(nat / best).toFixed(2)}×` : '—'])
}
console.log(rows.map((r) => `| ${r.join(' | ')} |`).join('\n'))
const git = (a) => spawnSync('git', a, { cwd: root, encoding: 'utf8' }).stdout.trim()
const bun = which('bun') ? spawnSync(which('bun'), ['--version'], { encoding: 'utf8' }).stdout.trim() : undefined
const out = { date: new Date().toISOString(), machine: { cpu: cpus()[0]?.model, cores: cpus().length, platform: platform(), arch: arch() }, load: Math.round(loadavg()[0] * 100) / 100, versions: { tin: git(['rev-parse', '--short', 'HEAD']) + (git(['status', '--porcelain', '--untracked-files=no', '--', '.', ':!bench']) ? '+dirty' : ''), node: process.version, ...(bun ? { bun } : {}) }, lanes: lanes.map(([l]) => l), results }
const file = args.out ? String(args.out) : args.only ? undefined : join(root, 'bench', 'results', `std-${out.date.slice(0, 10)}-${machineLabel()}.json`)
if (file) writeFileSync(file, JSON.stringify(out, null, 2) + '\n')
if (!args.only && !args.out) {
  const readme = join(root, 'bench', 'README.md')
  const text = readFileSync(readme, 'utf8')
  const a = text.indexOf('<!-- BENCH:STD:START')
  const b = text.indexOf('<!-- BENCH:STD:END -->')
  if (a >= 0 && b > a) {
    const start = text.indexOf('\n', a) + 1
    const note = `Measured ${out.date.slice(0, 16).replace('T', ' ')} UTC on ${out.machine.cpu} (${out.machine.cores} cores), load ${out.load}; Tin ${out.versions.tin}, Node ${out.versions.node}${bun ? `, Bun ${bun}` : ''}. Time per operation, best of 3 runs inside each process (no startup); lower is better.`
    writeFileSync(readme, text.slice(0, start) + note + '\n\n' + rows.map((r) => `| ${r.join(' | ')} |`).join('\n') + '\n' + text.slice(b))
  }
}
