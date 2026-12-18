// Does V8 optimise the event counter differently if the first map needs a hash table?
//   node bench/experiments/map-order.mjs [compiler checkout] [odd rounds] > order.json
// Two fresh processes run identical Wasm bytes and differ only in which key pattern
// goes first. A third repeats the original order to measure noise. TRACE=1 also writes
// separate, untimed V8 inlining decisions for the event loop to stderr.
import { execFileSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { arch, cpus, loadavg, platform, tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { checkedResults } from '../std/check.mjs'
import { Reader } from '../../src/wasm-read.ts'

const root = join(import.meta.dirname, '../..')
const compiler = resolve(process.argv[2] || root)
const rounds = Number(process.argv[3] || 9)
if (!Number.isSafeInteger(rounds) || rounds < 3 || rounds % 2 === 0) throw new Error('use an odd number of rounds, at least three')
const src = readFileSync(join(root, 'bench/std/variants.tin'), 'utf8')
const rows = src.match(/^  events\("events\.(consecutive|strided)",.*$/gm)
if (rows?.length !== 2 || !rows[0].includes('events.consecutive') || !rows[1].includes('events.strided') ||
    !src.includes(rows.join('\n'))) throw new Error('expected consecutive then strided events in variants.tin')
const variant = src.replace(rows.join('\n'), `  if env("TIN_MAP_FIRST") == "strided" {
  ${rows[1]}
  ${rows[0]}
  } else {
  ${rows[0]}
  ${rows[1]}
  }`)

const dir = mkdtempSync(join(tmpdir(), 'tin-map-order-'))
try {
  const file = join(dir, 'order.tin')
  const wasm = join(dir, 'order.wasm')
  writeFileSync(file, variant)
  execFileSync(join(compiler, 'bin/tin'), ['build', file, '-o', wasm], { cwd: compiler })
  const bytes = readFileSync(wasm)
  const runner = join(root, 'bench/tin-run.mjs')
  const run = (first, flags = []) => execFileSync(process.execPath, [...flags, runner, wasm], {
    env: { ...process.env, TIN_MAP_FIRST: first }, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'],
  })
  const date = new Date().toISOString()
  const lanes = ['consecutive', 'strided', 'control']
  const samples = []
  const load = []
  for (let i = 0; i < rounds; i++) {
    load.push(loadavg()[0])
    for (const lane of i % 2 ? [...lanes].reverse() : lanes) {
      const first = lane === 'control' ? 'consecutive' : lane
      const output = run(first)
      if (!output.startsWith('events.' + first + '\t')) throw new Error('unexpected order for ' + lane)
      samples.push([lane + i, output])
    }
  }
  const results = {}
  for (const [name, row] of Object.entries(checkedResults(samples))) {
    const times = {}
    for (const lane of lanes) {
      const runs = Array.from({ length: rounds }, (_, i) => row[lane + i].ns)
      times[lane] = { median: runs.toSorted((a, b) => a - b)[rounds >> 1], runs }
    }
    results[name] = { check: row.control0.check, times }
  }
  if (process.env.TRACE === '1') {
    const section = WebAssembly.Module.customSections(new WebAssembly.Module(bytes), 'name')[0]
    const reader = new Reader(new Uint8Array(section))
    const names = []
    while (!reader.done()) {
      const id = reader.byte()
      const part = new Reader(reader.bytes(reader.u32()))
      if (id !== 1) continue
      for (let n = part.u32(); n > 0; n--) {
        const index = part.u32()
        names[index] = part.name()
      }
    }
    for (const first of lanes.slice(0, 2)) {
      console.error(first + ' first')
      for (const line of run(first, ['--trace-wasm-inlining']).split('\n')) {
        const m = line.match(/^\[function (\d+): in function (\d+), considering .*?to function (\d+) /)
        if (m && names[m[1]]?.startsWith('events$') && names[m[3]] === '__mix') console.error(names[m[2]], '→ __mix', line)
      }
    }
  }
  const git = (...args) => execFileSync('git', args, { cwd: compiler, encoding: 'utf8' }).trim()
  const revision = git('rev-parse', 'HEAD') + (git('status', '--porcelain', '--', 'src', 'std', 'bin') ? '+dirty' : '')
  const method = 'Nanoseconds per operation. Best of three in a fresh Node process per lane, alternating lane order. Control repeats consecutive first. One compiled module for all lanes.'
  console.log(JSON.stringify({ date, revision, node: process.version, cpu: cpus()[0]?.model, arch: arch(), platform: platform(),
    sha256: createHash('sha256').update(bytes).digest('hex'), rounds, load, method, results }, null, 2))
} finally {
  rmSync(dir, { recursive: true, force: true })
}
