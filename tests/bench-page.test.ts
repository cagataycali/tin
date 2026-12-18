// The benchmark page (docs/src/lib/bench.ts, docs/src/pages/bench.astro): every recorded program is on it, whoever wins
// the row, the agent loop in its own block with every measured run, and every number comes from the results or the matching build report.
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync, readdirSync } from 'node:fs'
import { agentRows, cell, columns, notesFor, programs, results, table, filePrograms, sizeColumns, smallerFiles } from '../docs/src/lib/bench.ts'
import { footprint } from '../bench/footprint.mjs'
import { fileURLToPath } from 'node:url'
import type { Program } from '../docs/src/lib/bench.ts'

const prog = (name: string, times: Record<string, number>, noisy?: boolean): Program => ({
  name, title: name, output: '', compile: {}, noisy,
  run: Object.fromEntries(Object.entries(times).map(([k, v]) => [k, { median: v, min: v, max: v, runs: [v] }])),
})
const page = readFileSync(new URL('../docs/src/pages/bench.astro', import.meta.url), 'utf8')

test('every recorded program but agent is a row, in order, with Tin native and the eight other languages', () => {
  const rows = table()
  const others = programs.filter((p) => p.name !== 'agent')
  assert.deepEqual(rows.map((r) => r.name), results.programs.map((p: Program) => p.name).filter((n: string) => n !== 'agent'))
  // the programs of bench/programs are all recorded: one cannot drop off the page by dropping out of a results file
  assert.deepEqual(programs.map((p) => p.name).sort(), readdirSync(new URL('../bench/programs', import.meta.url)).filter((n) => !n.startsWith('.')).sort())
  assert.deepEqual(columns.map((c) => c.id), ['tin-native', 'c', 'rust', 'zig', 'go', 'js', 'bun', 'deno', 'python'])
  rows.forEach((r, i) => r.cells.forEach((c) => {
    const run = others[i].run[c.id]
    assert.equal(c.text, run ? cell(run.median) : '—', `${r.name} ${c.id}`)
  }))
  // every program has a Tin time: a row without one would hide how Tin does
  for (const p of programs) assert.ok(p.run['tin-native'], `${p.name} has no Tin native time`)
  assert.doesNotMatch(page, /rows\.(filter|slice)|table\(\)\.(filter|slice)/)
})

test('the quickest of a row is marked whoever it is, and a loss stays a row', () => {
  const [lost, won] = table([prog('a', { 'tin-native': 400, rust: 30, js: 70 }), prog('b', { 'tin-native': 3, c: 9 })])
  assert.deepEqual(lost.cells.filter((c) => c.best).map((c) => c.id), ['rust'])
  assert.deepEqual(won.cells.filter((c) => c.best).map((c) => c.id), ['tin-native'])
  assert.deepEqual([lost.cells[0].text, lost.cells[1].text, won.cells[0].text], ['400', '—', '3.0'])
})

test('the agent block shows every measured run of the agent program, under the table', () => {
  const agent = programs.find((p) => p.name === 'agent')
  assert.ok(agent, 'the results have no agent program')
  const rows = agentRows()
  assert.deepEqual(rows.map((r) => r.id).sort(), Object.keys(agent.run).sort())
  for (const id of ['tin-native', 'rust', 'js', 'bun', 'deno', 'python']) assert.ok(agent.run[id], `the agent program has no ${id} time`)
  for (const r of rows) assert.equal(r.text, cell(agent.run[r.id].median), r.id)
  assert.throws(() => agentRows([prog('x', {})]), /no agent program/)
  assert.throws(() => agentRows([prog('agent', { 'tin-native': 1, cobol: 1 })]), /no name for cobol/)
  assert.ok(page.includes('<table ') && page.indexOf('id="agent"') > page.indexOf('<table '), 'the block is under the table')
  assert.match(page, /agent\.map\(/)
  assert.doesNotMatch(page, /agent(Rows\(\))?\.(filter|slice)/)
})

test('what the agent block says is what the runs and the programs show (when it stops being so, change the words)', () => {
  const agent = programs.find((p) => p.name === 'agent')!
  assert.match(page, /Native Tin is slower than all of them but Python\./)
  const hand = Object.keys(agent.run).filter((id) => !id.startsWith('tin'))
  for (const id of hand) {
    if (id === 'python') assert.ok(agent.run['tin-native'].median < agent.run[id].median, 'native Tin is no longer faster than python')
    else assert.ok(agent.run['tin-native'].median > agent.run[id].median, `native Tin is no longer slower than ${id}`)
  }
  assert.match(page, /Rust, Python and JavaScript have no agent construct/)
  const sources = readdirSync(new URL('../bench/programs/agent', import.meta.url)).sort()
  assert.deepEqual(sources, ['main.js', 'main.py', 'main.rs', 'main.tin'])
  // the runtime the native executable carries: typed tool input, errors back to the model, a token budget
  const runtime = readFileSync(new URL('../src/wasi-agents.ts', import.meta.url), 'utf8')
  for (const does of ['match ${decoder(p.type)}(input.field(', 'let m = __catch(__tin_tc', '__host_agent_ctl(7, h, res.2 + res.3, 0)', '"OverBudget"']) assert.ok(runtime.includes(does), does)
})

test('the rows that are not like for like, or noisy, say so', () => {
  const list = [prog('sort', { 'tin-native': 1 }), prog('sortby', { 'tin-native': 1 }), prog('agent', { 'tin-native': 1, rust: 1 }), prog('x', { 'tin-native': 1 }, true)]
  assert.deepEqual(table(list).map((r) => [r.name, r.note]), [['sort', 1], ['sortby', 0], ['x', 2]])
  const [sort, noisy] = notesFor(list)
  assert.match(sort.text, /radix.*sortby/)
  assert.match(page, /offline stand-in model/)
  assert.match(noisy.text, /varied/)
  assert.doesNotMatch(notesFor([list[0]])[0].text, /sortby/)
})

test('the page types no measured number, and links the method and the raw results', () => {
  assert.doesNotMatch(page, /\b\d+(\.\d+)?\s?(ms\b|×)/)
  for (const f of ['bench/method.txt', 'bench/results.json', 'bench/files.json']) assert.ok(page.includes(f), f)
})

test('memory and file size keep every row and compare only native files for the smallest executable', () => {
  const memory = table(programs, 'rssMB')
  const sizes = table(filePrograms, 'fileBytes')
  assert.deepEqual(memory.map(r => r.name), table().map(r => r.name))
  assert.deepEqual(sizes.map(r => [r.name, r.note]), memory.map(r => [r.name, r.note]))
  for (const r of sizes) {
    const p = filePrograms.find(p => p.name === r.name)!
    assert.deepEqual(r.cells.map(c => c.id), sizeColumns.map(c => c.id))
    assert.ok((p.run['tin-native'].fileBytes ?? 0) > 0)
    for (const c of r.cells) {
      const bytes = p.run[c.id]?.fileBytes
      assert.equal(c.text, bytes == null ? '—' : (bytes / 1024).toLocaleString('en-US', { maximumFractionDigits: 1 }))
    }
  }
  const sample = prog('sample', { 'tin-native': 5, c: 8, tin: 2, js: 7 })
  sample.run['tin-native'].fileBytes = 8192
  sample.run.tin.fileBytes = 128
  sample.run.c.fileBytes = 2048
  sample.run['tin-native'].rssMB = 1.5
  sample.run.c.rssMB = 2
  sample.run.js.rssMB = null
  assert.deepEqual(table([sample], 'fileBytes')[0].cells.filter(c => c.best).map(c => c.id), ['c'])
  assert.deepEqual(table([sample], 'rssMB')[0].cells.filter(c => c.best).map(c => c.id), ['tin-native'])
  assert.ok(table([prog('x', {})], 'rssMB')[0].cells.every(c => !c.best && c.text === '—'))
})

test('file sizes belong to the same outputs and hardware as the time and memory views', () => {
  const dir = fileURLToPath(new URL('../bench/results/', import.meta.url))
  const release = JSON.parse(readFileSync(new URL('../bench/results/2026-12-15T0420Z-darwin-m5-pro.json', import.meta.url), 'utf8'))
  const builds = footprint(release, dir)
  assert.equal(footprint(builds, dir), builds)
  const changed = structuredClone(release)
  changed.programs[0].output += 'different'
  assert.throws(() => footprint(changed, dir), /rebuild/)
  changed.programs = release.programs
  changed.machine.arch = 'other'
  assert.throws(() => footprint(changed, dir), /rebuild/)
})

test('the file comparison counts ties and losses in the denominator, and skips absent builds', () => {
  const list = ['a', 'b', 'agent', 'd'].map(name => prog(name, { 'tin-native': 0, c: 0, tin: 0 }))
  list.forEach((p, i) => {
    p.run['tin-native'].fileBytes = 20
    p.run.tin.fileBytes = 1
    p.run.c.fileBytes = [10, 20, 30][i]
  })
  assert.deepEqual(smallerFiles(list), [{ name: 'C', smaller: 1, total: 3 }])
})
