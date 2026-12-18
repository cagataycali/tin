#!/usr/bin/env node
// Regenerates the tables in bench/README.md from bench/results/latest.json
// (between the BENCH:TABLE markers). Never type a number into the README by hand.
//   node bench/report.mjs [results.json]
import { readdirSync, readFileSync, writeFileSync } from 'node:fs'
import { join, dirname } from 'node:path'
import { fileURLToPath } from 'node:url'
import { footprint } from './footprint.mjs'

const here = dirname(fileURLToPath(import.meta.url))
const src = process.argv[2] && !process.argv[2].startsWith('--') ? process.argv[2] : join(here, 'results', 'latest.json')
const r = JSON.parse(readFileSync(src, 'utf8'))
const LANGS = [['tin', 'Tin'], ['js', 'JavaScript'], ['python', 'Python'], ['rust', 'Rust']]
const fmt = (ms) => (ms >= 1000 ? `${(ms / 1000).toFixed(2)} s` : `${ms.toFixed(ms < 10 ? 1 : 0)} ms`)
const ratio = (a, b) => (a / b >= 10 ? `${(a / b).toFixed(0)}×` : `${(a / b).toFixed(1)}×`)

const rows = []
rows.push(`Measured ${r.date.slice(0, 16).replace('T', ' ')} UTC on ${r.machine.cpu} (${r.machine.cores} cores, ${r.machine.memoryGB} GB), ${r.machine.os} ${r.machine.arch}${r.load ? `, load average ${r.load.start} at the start and ${r.load.end} at the end` : ''}.`)
rows.push(`Tin ${r.versions.tin} · Node ${r.versions.node} · Python ${r.versions.python} · rustc ${r.versions.rustc}${['go', 'zig', 'bun', 'deno', 'cc'].filter((k) => r.versions[k]).map((k) => ` · ${k} ${r.versions[k]}`).join('')}. ${r.method.runs} runs each after ${r.method.warmup} warm-up; median, with min–max below it.`)
if (r.method.order) {
  const spreads = r.programs.flatMap((p) => Object.values(p.run).map((x) => x.spread ?? 0))
  const noisy = r.programs.filter((p) => p.noisy).map((p) => p.name)
  rows.push(`Runs are interleaved (run 1 of every language, then run 2, ...). Largest spread (max / min) in any cell: ${(Math.max(...spreads) * 100).toFixed(0)}%. ${noisy.length ? `**Noisy** (spread above ${r.method.spread.match(/(\d+)%/)?.[1] ?? 15}% after the retries, read with care): ${noisy.join(', ')}.` : 'No program stayed above the spread limit.'}`)
  // A/A control (run.mjs --max-load): the tin-native executable and a byte-identical copy, timed as two lanes in the same
  // interleaved rounds. Their difference is what the machine's noise alone does to a median.
  const aa = r.programs.filter((p) => typeof p.aaControl === 'number')
  if (aa.length) {
    const bad = aa.filter((p) => Math.abs(p.aaControl) >= 0.03)
    const loads = aa.flatMap((p) => p.roundLoads ?? [])
    rows.push(`A/A control (the Tin native executable and a byte-identical copy, timed side by side in the same rounds): ${aa.length - bad.length} of ${aa.length} programs within 3%${bad.length ? ` (over: ${bad.map((p) => `${p.name} ${(p.aaControl * 100).toFixed(1)}%`).join(', ')})` : ''}, so differences under ~3% are noise.${loads.length ? ` Each round started at load ≤ ${Math.max(...loads)} (1-minute average; the run waits while it is higher).` : ''}`)
  }
}
// Every language side by side, each program normalized to C = 1.0, geometric mean per language
const ALL = [['c', 'C'], ['rust', 'Rust'], ['rust-checked', 'Rust (overflow checks)'], ['zig', 'Zig'], ['go', 'Go'], ['tin-native', 'Tin native'], ['tin-wasi', 'Tin WASI'], ['tin', 'Tin on Node'], ['bun', 'Bun'], ['js', 'Node JS'], ['deno', 'Deno'], ['python', 'Python']]
  .filter(([k]) => r.programs.some((p) => p.run[k]))
if (r.programs.some((p) => p.run.c)) {
  const work = r.programs.filter((p) => !p.baseline && p.run.c)
  // the averages leave out sort (Tin's is a radix sort, the others compare) and are given with and without hello
  // (startup only), as on /docs/bench
  const counted = r.programs.filter((p) => p.name !== 'sort' && p.run.c)
  const geo = (k, list) => {
    const xs = list.filter((p) => p.run[k]).map((p) => p.run[k].median / p.run.c.median)
    return xs.length ? { g: Math.exp(xs.reduce((a, x) => a + Math.log(x), 0) / xs.length), n: xs.length } : null
  }
  const x = (v) => (v >= 10 ? `${v.toFixed(0)}×` : `${v.toFixed(2)}×`)
  rows.push('')
  rows.push(`**All languages** (whole process, startup included; median ms, and below it the time relative to C = 1.00; lower is better)`)
  rows.push('')
  rows.push(`| program | ${ALL.map(([, l]) => l).join(' | ')} |`)
  rows.push(`|---|${ALL.map(() => '--:').join('|')}|`)
  for (const p of r.programs) {
    const best = Math.min(...ALL.map(([k]) => p.run[k]?.median ?? Infinity))
    const cells = ALL.map(([k]) => {
      const s = p.run[k]
      if (!s) return '—'
      const v = `${fmt(s.median)}${p.run.c ? `<br><sub>${x(s.median / p.run.c.median)}</sub>` : ''}`
      return s.median === best ? `**${v}**` : v
    })
    rows.push(`| ${p.name}${p.baseline ? ' (startup only)' : ''}${p.noisy ? ' ⚠ noisy' : ''} | ${cells.join(' | ')} |`)
  }
  for (const [label, list] of [['all but sort', counted], ['without sort and hello', counted.filter((p) => !p.baseline)]]) {
    rows.push(`| **geometric mean** (${list.length} programs: ${label}) | ${ALL.map(([k]) => { const g = geo(k, list); return g ? `**${x(g.g)}**${g.n < list.length ? `<br><sub>${g.n} programs</sub>` : ''}` : '—' }).join(' | ')} |`)
  }
  // the means are relative to C, so a program without a C version is in none of them: say which, and where it counts
  const noC = r.programs.filter((p) => !p.run.c).map((p) => p.name)
  if (noC.length) {
    const out = noC.map((n) => {
      const run = r.programs.find((q) => q.name === n).run
      const others = Object.entries(run).filter(([k]) => !k.startsWith('tin'))
      const [lang, st] = others.sort((a, b) => a[1].median - b[1].median)[0]
      return run['tin-native'] ? `${n} (Tin native takes ${x(run['tin-native'].median / st.median)} as long as the quickest other, ${ALL.find(([k]) => k === lang)[1]})` : n
    })
    rows.push('')
    rows.push(`The means cover only programs with a C version, so these are in none of them: ${out.join('; ')}. A column with fewer programs says so, and means over different programs do not compare directly.`)
  }
  // plain statements, generated: where native Tin is ahead of / behind each compiled language
  if (work.some((p) => p.run['tin-native'])) {
    rows.push('')
    for (const [k, l] of ALL.filter(([k]) => ['c', 'rust', 'zig', 'go'].includes(k))) {
      const both = work.filter((p) => p.run[k] && p.run['tin-native'])
      const ahead = both.filter((p) => p.run['tin-native'].median < p.run[k].median * 0.95).map((p) => p.name)
      const level = both.filter((p) => Math.abs(p.run['tin-native'].median / p.run[k].median - 1) <= 0.05).map((p) => p.name)
      const behind = both.filter((p) => p.run['tin-native'].median > p.run[k].median * 1.05).map((p) => `${p.name} (${x(p.run['tin-native'].median / p.run[k].median)})`)
      rows.push(`- Tin native vs ${l}, ${both.length} programs: ahead on ${ahead.length ? ahead.join(', ') : 'none'}; within 5% on ${level.length ? level.join(', ') : 'none'}; behind on ${behind.length ? behind.join(', ') : 'none'}.`)
    }
  }
}
rows.push('')
rows.push('**Run time** (whole process, startup included; lower is better)')
rows.push('')
rows.push(`| program | ${LANGS.map(([, l]) => l).join(' | ')} | Tin vs JS | Tin vs Python | Tin vs Rust |`)
rows.push(`|---|${LANGS.map(() => '--:').join('|')}|--:|--:|--:|`)
for (const p of r.programs) {
  const cells = LANGS.map(([k]) => {
    const s = p.run[k]
    if (!s) return '—'
    const best = Math.min(...LANGS.map(([q]) => p.run[q]?.median ?? Infinity))
    const v = `${fmt(s.median)}<br><sub>${fmt(s.min)}–${fmt(s.max)}</sub>`
    return s.median === best ? `**${v}**` : v
  })
  const t = p.run.tin.median
  const vs = (k) => {
    const o = p.run[k]?.median
    if (o == null) return '—'
    return t <= o ? `${ratio(o, t)} faster` : `${ratio(t, o)} slower`
  }
  rows.push(`| ${p.name}${p.baseline ? ' (startup only)' : ''}${p.noisy ? ' ⚠ noisy' : ''} | ${cells.join(' | ')} | ${vs('js')} | ${vs('python')} | ${vs('rust')} |`)
}
if (r.programs.some((p) => p.run.tin.inProcess)) {
  const work = (p, k) => p.run[k] && (p.run[k].inProcess ?? p.run[k])
  rows.push('')
  rows.push('**Work only** (the same runs timed inside the process: load, compile and run the program, without starting Node or Python; Rust† has no runtime to start, so its column repeats the whole-process time)')
  rows.push('')
  rows.push(`| program | ${LANGS.map(([k, l]) => (k === 'rust' ? `${l}†` : l)).join(' | ')} | Tin vs JS | Tin vs Python | Tin vs Rust |`)
  rows.push(`|---|${LANGS.map(() => '--:').join('|')}|--:|--:|--:|`)
  for (const p of r.programs) {
    if (p.baseline) continue
    const best = Math.min(...LANGS.map(([q]) => work(p, q)?.median ?? Infinity))
    const cells = LANGS.map(([k]) => {
      const s = work(p, k)
      if (!s) return '—'
      const v = `${fmt(s.median)}<br><sub>${fmt(s.min)}–${fmt(s.max)}</sub>`
      return s.median === best ? `**${v}**` : v
    })
    const t = work(p, 'tin').median
    const vs = (k) => {
      const o = work(p, k)?.median
      if (o == null) return '—'
      return t <= o ? `${ratio(o, t)} faster` : `${ratio(t, o)} slower`
    }
    rows.push(`| ${p.name}${p.noisy ? ' ⚠ noisy' : ''} | ${cells.join(' | ')} | ${vs('js')} | ${vs('python')} | ${vs('rust')} |`)
  }
}
rows.push('')
rows.push('**Peak memory** (max RSS over the runs in MiB, lower is better)')
rows.push('')
rows.push(`| program | ${LANGS.map(([, l]) => l).join(' | ')} |`)
rows.push(`|---|${LANGS.map(() => '--:').join('|')}|`)
for (const p of r.programs) rows.push(`| ${p.name} | ${LANGS.map(([k]) => (p.run[k]?.rssMB == null ? '—' : p.run[k].rssMB.toFixed(1))).join(' | ')} |`)
if (r.programs.some((p) => p.run['tin-wasi'] || p.run['tin-native'])) {
  // Tin without Node: tin build --target wasi under wasmtime, and tin build --native (wasm2c + cc)
  const cols = [['tin', 'Tin on Node'], ['tin-wasi', 'Tin WASI (wasmtime)'], ['tin-native', 'Tin native'], ['js', 'JavaScript'], ['rust', 'Rust']]
  const cell = (s, best) => (s ? (s.median === best ? `**${fmt(s.median)}**` : fmt(s.median)) + (s.rssMB != null ? `<br><sub>${s.rssMB.toFixed(1)} MiB</sub>` : '') : '—')
  rows.push('')
  rows.push(`**Tin without Node** (whole process, startup included, median; peak RSS below; wasmtime${r.versions.wasmtime ? ' ' + r.versions.wasmtime : ''} compiles the module on every run; — = the target refuses the program)`)
  rows.push('')
  rows.push(`| program | ${cols.map(([, l]) => l).join(' | ')} | native vs JS | native vs Rust |`)
  rows.push(`|---|${cols.map(() => '--:').join('|')}|--:|--:|`)
  for (const p of r.programs) {
    const best = Math.min(...cols.map(([k]) => p.run[k]?.median ?? Infinity))
    const n = p.run['tin-native']?.median
    const vs = (k) => (n == null || !p.run[k] ? '—' : n <= p.run[k].median ? `${ratio(p.run[k].median, n)} faster` : `${ratio(n, p.run[k].median)} slower`)
    rows.push(`| ${p.name} | ${cols.map(([k]) => cell(p.run[k], best)).join(' | ')} | ${vs('js')} | ${vs('rust')} |`)
  }
}
rows.push('')
// When rendering an old report on request, only include sizes it recorded itself.
const builds = src === join(here, 'results', 'latest.json') ? footprint(r, join(here, 'results')) : r
if (builds.method.size) {
  rows.push(`**File size in KiB** (built ${builds.date.slice(0, 10)}, Tin ${builds.versions.tin})`)
  rows.push('')
  rows.push('The first five columns are native executables. The Tin modules in the last two need a separate host. No extra stripping or compression. Shared libraries and hosts are excluded. A dash means no comparable file was built.')
  rows.push('')
  rows.push('| program | Tin | C | Rust | Zig | Go | Tin Wasm | Tin WASI |')
  rows.push('|---|--:|--:|--:|--:|--:|--:|--:|')
  for (const p of builds.programs) {
    const sizes = ['tin-native', 'c', 'rust', 'zig', 'go', 'tin', 'tin-wasi'].map(k => p.run[k]?.fileBytes)
    rows.push(`| ${p.name} | ${sizes.map(n => n == null ? '—' : (n / 1024).toFixed(1)).join(' | ')} |`)
  }
  rows.push('')
}
rows.push('**Compile time** (median wall time; Python and JavaScript have no separate compile step)')
rows.push('')
const CC = [['tin', '`tin build`'], ['rust', '`rustc -C opt-level=3`'], ['c', '`cc -O2`'], ['go', '`go build`'], ['zig', '`zig build-exe -O ReleaseFast`']].filter(([k]) => r.programs.some((p) => p.compile[k]))
rows.push(`| program | ${CC.map(([, l]) => l).join(' | ')} |`)
rows.push(`|---|${CC.map(() => '--:').join('|')}|`)
for (const p of r.programs) rows.push(`| ${p.name} | ${CC.map(([k]) => (p.compile[k] ? fmt(p.compile[k].median) : '—')).join(' | ')} |`)

// every recorded run on this kind of machine: how Tin's own numbers moved as the compiler changed
const history = readdirSync(join(here, 'results'))
  .filter((f) => /^\d{4}-\d\d-\d\dT\d{4}Z-.*\.json$/.test(f))
  .sort()
  .map((f) => JSON.parse(readFileSync(join(here, 'results', f), 'utf8')))
  .filter((h) => h.machine.cpu === r.machine.cpu)
if (history.length > 1) {
  const names = r.programs.map((p) => p.name)
  rows.push('')
  rows.push(`**Tin over time** (median run time of every recorded run on ${r.machine.cpu}; the other languages did not change, so the Tin vs JS ratio is in brackets)`)
  rows.push('')
  rows.push(`| run | Tin commit | ${names.join(' | ')} |`)
  rows.push(`|---|---|${names.map(() => '--:').join('|')}|`)
  for (const h of history) {
    const cell = (n) => {
      const p = h.programs.find((x) => x.name === n)
      return p ? `${fmt(p.run.tin.median)} <sub>(${(p.run.tin.median / p.run.js.median).toFixed(2)}×)</sub>` : '—'
    }
    rows.push(`| ${h.date.slice(0, 16).replace('T', ' ')} | ${h.versions.tin.replace(/^.*\((.*)\)$/, '$1')} | ${names.map(cell).join(' | ')} |`)
  }
}

const readme = join(here, 'README.md')
const text = readFileSync(readme, 'utf8')
const start = '<!-- BENCH:TABLE:START (generated by bench/report.mjs from results/latest.json; do not edit) -->'
const end = '<!-- BENCH:TABLE:END -->'
const a = text.indexOf(start)
const b = text.indexOf(end)
if (a < 0 || b < 0) throw new Error('bench/README.md is missing the BENCH:TABLE markers')
writeFileSync(readme, text.slice(0, a + start.length) + '\n' + rows.join('\n') + '\n' + text.slice(b))
console.log('updated bench/README.md')
