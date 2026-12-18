// Benchmark data for the site. Until the next release includes file sizes, use the
// files from the December 18 build. Its timings were noisy, so keep release times and RSS.
// Nothing here is typed by hand: if the JSON changes, /bench and the race change with it.
// Time is the whole process. Peak memory includes the runtime. File size counts only the
// built file. The agent loop has its own table because the other implementations are handwritten.
import { existsSync, readFileSync } from 'node:fs'
import { footprint } from '../../../bench/footprint.mjs'
import { fileURLToPath } from 'node:url'

// the repo root: from this file in a test, from docs/ in the build (where import.meta.url points into the bundle)
const here = fileURLToPath(new URL('../../../', import.meta.url))
export const root = existsSync(`${here}bench/results/latest.json`) ? here : `${process.cwd()}/../`
export const resultsText = readFileSync(root + 'bench/results/latest.json', 'utf8')
export const results = JSON.parse(resultsText)

export interface Stat { median: number; min: number; max: number; runs: number[]; rssMB?: number | null; fileBytes?: number; spread?: number }
export interface Program { name: string; title: string; baseline?: boolean; noisy?: boolean; output: string; run: Record<string, Stat>; compile: Record<string, Stat> }
export const programs: Program[] = results.programs
export const builds = footprint(results, root + 'bench/results')
export const filePrograms: Program[] = builds.programs
export const built = builds.date.slice(0, 10)

/** the columns of the table, Tin first */
export const columns = [
  { id: 'tin-native', name: 'Tin' }, { id: 'c', name: 'C' }, { id: 'rust', name: 'Rust' }, { id: 'zig', name: 'Zig' }, { id: 'go', name: 'Go' },
  { id: 'js', name: 'Node' }, { id: 'bun', name: 'Bun' }, { id: 'deno', name: 'Deno' }, { id: 'python', name: 'Python' },
]

/** a time with its unit (the race) */
export const ms = (v: number) => (v >= 1000 ? `${(v / 1000).toFixed(2)} s` : v >= 10 ? `${v.toFixed(0)} ms` : `${v.toFixed(1)} ms`)
/** a time in the table, whose heading says milliseconds */
export const cell = (v: number) => (v >= 100 ? v.toFixed(0) : v.toFixed(1))

/** what a reader needs to know before comparing a row (shown under the table) */
export function notesFor(list: Program[] = programs): { name: string; text: string }[] {
  const has = (n: string) => list.some((p) => p.name === n)
  const notes: { name: string; text: string }[] = []
  if (has('sort')) notes.push({ name: 'sort', text: `Tin uses radix sort for int[]. The other implementations compare pairs${has('sortby') ? '. For a comparison function in every language, see sortby' : ''}.` })
  for (const p of list.filter((p) => p.noisy)) notes.push({ name: p.name, text: 'Runs varied by more than 15%. Treat small differences with care.' })
  return notes
}

export interface Cell { id: string; name: string; text: string; best: boolean }
/** the program that has its own block (agentRows) */
export const AGENT = 'agent'
/** every run the agent block can show, by its name in the results */
export const agentRunners = [
  { id: 'tin-native', name: 'Tin, native' }, { id: 'tin', name: 'Tin on Node' }, { id: 'tin-wasi', name: 'Tin, WASI' },
  { id: 'rust', name: 'Rust' }, { id: 'rust-checked', name: 'Rust, overflow checks' }, { id: 'js', name: 'Node' }, { id: 'bun', name: 'Bun' }, { id: 'deno', name: 'Deno' }, { id: 'python', name: 'Python' },
]
export type Metric = 'median' | 'rssMB' | 'fileBytes'
export const sizeColumns = [
  ...columns.filter(c => ['tin-native', 'c', 'rust', 'zig', 'go'].includes(c.id)), { id: 'tin', name: 'Wasm' }, { id: 'tin-wasi', name: 'WASI' },
]

/** Compare the files as built, including the agent loop when both have a build.
 * Missing runners and Wasm modules never enter the denominator. */
export function smallerFiles(list: Program[] = filePrograms) {
  return columns.filter(c => ['c', 'rust', 'zig', 'go'].includes(c.id)).flatMap(c => {
    const both = list.filter(p => p.run['tin-native']?.fileBytes != null && p.run[c.id]?.fileBytes != null)
    const smaller = both.filter(p => p.run['tin-native'].fileBytes! < p.run[c.id].fileBytes!).length
    return both.length ? [{ name: c.name, smaller, total: both.length }] : []
  })
}

/** RSS is recorded in MiB. File sizes are byte counts. Missing measurements stay blank,
 * including when an entire metric is missing. Never mark a dash as a winner. */
function cells(p: Program, runners: typeof columns, metric: Metric): Cell[] {
  const value = (id: string) => p.run[id]?.[metric] ?? Infinity
  const comparable = (id: string) => metric !== 'fileBytes' || (id !== 'tin' && id !== 'tin-wasi')
  const best = Math.min(...runners.filter(r => comparable(r.id)).map(r => value(r.id)))
  return runners.map(r => {
    const n = value(r.id)
    const text = !Number.isFinite(n) ? '—' : metric === 'median' ? cell(n)
      : metric === 'rssMB' ? n.toFixed(1) : (n / 1024).toLocaleString('en-US', { maximumFractionDigits: 1 })
    return { ...r, text, best: Number.isFinite(n) && comparable(r.id) && n === best }
  })
}

/** Every measured run of the agent program. One this list cannot name stops the build. */
export function agentRows(list: Program[] = programs, metric: Metric = 'median'): Cell[] {
  const p = list.find((p) => p.name === AGENT)
  if (!p) throw new Error('docs: the results have no agent program; the benchmark page shows it')
  const unnamed = Object.keys(p.run).filter((id) => !agentRunners.some((r) => r.id === id))
  if (unnamed.length) throw new Error(`docs: the agent block has no name for ${unnamed.join(', ')} (lib/bench.ts)`)
  return cells(p, agentRunners.filter(r => p.run[r.id]), metric)
}

/** Every other recorded program, including the cases with no equivalent in one language. */
export function table(list: Program[] = programs, metric: Metric = 'median'): { name: string; note: number; cells: Cell[] }[] {
  // The notes below all three tables describe the release run. Build timings are separate.
  const notes = notesFor(metric === 'fileBytes' ? programs : list)
  return list.filter(p => p.name !== AGENT).map(p => ({
    name: p.name,
    note: notes.findIndex(n => n.name === p.name) + 1,
    cells: cells(p, metric === 'fileBytes' ? sizeColumns : columns, metric),
  }))
}

export const m = results.machine
export const when = results.date.slice(0, 10)
