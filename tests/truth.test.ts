// The truth table (docs/src/data/truth.json) is internal test data: one row per feature claim. These checks keep it honest:
// every row names how it was checked, every file it cites exists, and no page uses a hype word outside a measured table.

import { test } from 'node:test'
import assert from 'node:assert/strict'
import { existsSync, readFileSync, readdirSync, statSync } from 'node:fs'
import { join } from 'node:path'

const root = join(import.meta.dirname, '..')
const rows: { id: string; status: string; name: string; what: string; date: string; evidence: string; refs: string[]; limit?: string }[] =
  JSON.parse(readFileSync(join(root, 'docs/src/data/truth.json'), 'utf8'))

test('truth rows: unique ids, known status, a date and evidence on each', () => {
  const ids = new Set<string>()
  for (const r of rows) {
    assert.match(r.id, /^[a-z0-9-]+$/, r.id)
    assert.ok(!ids.has(r.id), `duplicate id ${r.id}`); ids.add(r.id)
    assert.ok(['works', 'partial', 'planned'].includes(r.status), `${r.id}: status ${r.status}`)
    assert.match(r.date, /^(\d{4}-\d{2}-\d{2}|—)$/, `${r.id}: date`)
    assert.ok(r.evidence.trim().length > 0, `${r.id}: no evidence`)
  }
})

test('truth rows: a row that says it works cites at least one file, and every cited file exists', () => {
  for (const r of rows) {
    if (r.status === 'works') assert.ok(r.refs.length > 0, `${r.id}: works, but cites no test, script or result file`)
    for (const ref of r.refs) {
      if (ref.includes('*')) continue
      assert.ok(existsSync(join(root, ref)), `${r.id}: cites ${ref}, which does not exist`)
    }
  }
})

// Banned unless a measured table proves it for that exact case. The benchmark page and its data
// library compute "fastest" per row from bench/results, so they are the measured-table context.
const banned = /\b(fastest|revolutionary|blazing(ly)?|lightning[- ]fast|game[- ]chang\w*|world[- ]class|best[- ]in[- ]class|unparalleled|insanely)\b/i
const measured = new Set(['docs/src/pages/bench.astro', 'docs/src/lib/bench.ts'])
const walk = (d: string): string[] => readdirSync(join(root, d)).flatMap((f) => {
  const p = `${d}/${f}`
  return statSync(join(root, p)).isDirectory() ? walk(p) : /\.(astro|html|md|ts|json)$/.test(f) ? [p] : []
})

test('no hype words on any page, the README or the truth table', () => {
  const files = ['README.md', ...walk('site/pages'), ...walk('docs/src/pages'), ...walk('docs/src/data')]
  const hits: string[] = []
  for (const f of files) {
    if (measured.has(f)) continue
    readFileSync(join(root, f), 'utf8').split('\n').forEach((line, i) => { if (banned.test(line)) hits.push(`${f}:${i + 1}: ${line.trim().slice(0, 120)}`) })
  }
  assert.deepEqual(hits, [])
})
