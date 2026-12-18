// Benchmark data for the site. Everything comes from bench/results/latest.json, written by `npm run bench`.
// Nothing here is typed by hand: if the JSON changes, /bench and the race change with it.
// Decisions: /bench/ is two tables. The first compares languages: every recorded program but `agent`, Tin's native
// executable next to the other languages, whole-process medians, the quickest of each row marked whoever it is. The
// second, directly under it, is `agent`: no other language there has an agent construct (their loops are written by
// hand), so it is its own block, with every run that was measured. The method, memory, build times and averages live in
// the results file and bench/README.md, which the page links.
import { existsSync, readFileSync } from 'node:fs'
import { fileURLToPath } from 'node:url'

// the repo root: from this file in a test, from docs/ in the build (where import.meta.url points into the bundle)
const here = fileURLToPath(new URL('../../../', import.meta.url))
export const root = existsSync(`${here}bench/results/latest.json`) ? here : `${process.cwd()}/../`
export const resultsText = readFileSync(root + 'bench/results/latest.json', 'utf8')
export const results = JSON.parse(resultsText)

export interface Stat { median: number; min: number; max: number; runs: number[]; rssMB?: number; spread?: number }
export interface Program { name: string; title: string; baseline?: boolean; noisy?: boolean; output: string; run: Record<string, Stat>; compile: Record<string, Stat> }
export const programs: Program[] = results.programs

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
  if (has('sort')) notes.push({ name: 'sort', text: `Tin sorts int[] by radix and the others compare${has('sortby') ? '; sortby is the same job with a comparison function in every language' : ''}.` })
  for (const p of list.filter((p) => p.noisy)) notes.push({ name: p.name, text: 'Runs varied more than 15%; read with care.' })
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
/** the agent block: every measured run of the agent program; one this list cannot name stops the build */
export function agentRows(list: Program[] = programs): Cell[] {
  const p = list.find((p) => p.name === AGENT)
  if (!p) throw new Error('docs: the results have no agent program; the benchmark page shows it')
  const unnamed = Object.keys(p.run).filter((id) => !agentRunners.some((r) => r.id === id))
  if (unnamed.length) throw new Error(`docs: the agent block has no name for ${unnamed.join(', ')} (lib/bench.ts)`)
  const best = Math.min(...Object.values(p.run).map((s) => s.median))
  return agentRunners.filter((r) => p.run[r.id]).map((r) => ({ ...r, text: cell(p.run[r.id].median), best: p.run[r.id].median === best }))
}

/** every other recorded program, none left out; a language with no version of one has an empty cell */
export function table(list: Program[] = programs): { name: string; note: number; cells: Cell[] }[] {
  const notes = notesFor(list)
  return list.filter((p) => p.name !== AGENT).map((p) => {
    const best = Math.min(...columns.map((c) => p.run[c.id]?.median ?? Infinity))
    return {
      name: p.name,
      note: notes.findIndex((n) => n.name === p.name) + 1,
      cells: columns.map((c) => ({ ...c, text: p.run[c.id] ? cell(p.run[c.id].median) : '—', best: p.run[c.id]?.median === best })),
    }
  })
}

export const m = results.machine
export const when = results.date.slice(0, 10)
