// tree-sitter-tin (editors/tree-sitter-tin): every .tin file in the repo parses with 0 ERROR / MISSING nodes, the
// corpus tests pass, the generated parser is fresh, and every editor's queries compile against the grammar.
// Needs the pinned CLI: `npm --prefix editors/tree-sitter-tin ci` (the test says so and skips without it).

import { test } from 'node:test'
import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { existsSync, readdirSync, readFileSync, statSync, mkdtempSync, cpSync, rmSync } from 'node:fs'
import { join, relative } from 'node:path'
import { tmpdir } from 'node:os'

const root = join(import.meta.dirname, '..')
const dir = join(root, 'editors/tree-sitter-tin')
const cli = join(dir, 'node_modules/.bin/tree-sitter')
const skip = existsSync(cli) ? false : 'tree-sitter CLI not installed: npm --prefix editors/tree-sitter-tin ci'
const ts = (args: string[], cwd = dir) => execFileSync(cli, args, { cwd, encoding: 'utf8', maxBuffer: 1 << 26, env: { ...process.env, TREE_SITTER_DIR: join(dir, '.ts-config') } })

function tinFiles(d: string, out: string[] = []): string[] {
  for (const name of readdirSync(d)) {
    if (name === 'node_modules' || name.startsWith('.') || name === 'dist') continue
    const p = join(d, name)
    if (statSync(p).isDirectory()) tinFiles(p, out)
    // *.fails.tin are the Learn pages' programs that must NOT compile, and tests/diag/*.tin the diagnostics' (its runtime/
    // programs compile): both are allowed to be broken
    else if (name.endsWith('.tin') && !name.endsWith('.fails.tin') && !d.endsWith(join('tests', 'diag'))) out.push(p)
  }
  return out
}

test('tree-sitter-tin: every .tin file parses with 0 ERROR and 0 MISSING nodes', { skip }, () => {
  const files = ['examples', 'std', 'compiler', 'site', 'docs/syntax', 'tests'].filter((d) => existsSync(join(root, d))).flatMap((d) => tinFiles(join(root, d)))
  assert.ok(files.filter((f) => f.includes('/examples/')).length > 280, 'examples/ not found')
  let out = ''
  try {
    out = ts(['parse', '--quiet', ...files])
  } catch (e) {
    out = String((e as { stdout?: string }).stdout ?? e)
  }
  const bad = out.split('\n').filter((l) => /ERROR|MISSING/.test(l)).map((l) => relative(dir, l.split(/\s/)[0]) + ' ' + (/\((ERROR|MISSING)[^)]*\)/.exec(l)?.[0] ?? ''))
  assert.deepEqual(bad, [], `${bad.length} of ${files.length} files have parse errors`)
})

test('tree-sitter-tin: corpus tests pass', { skip }, () => {
  const out = ts(['test'])
  assert.match(out, /successful parses: (\d+); failed parses: 0/)
})

test('tree-sitter-tin: src/parser.c is generated from grammar.js', { skip }, () => {
  const tmp = mkdtempSync(join(tmpdir(), 'ts-tin-'))
  try {
    for (const f of ['grammar.js', 'package.json', 'tree-sitter.json']) cpSync(join(dir, f), join(tmp, f))
    ts(['generate'], tmp)
    assert.equal(readFileSync(join(tmp, 'src/grammar.json'), 'utf8'), readFileSync(join(dir, 'src/grammar.json'), 'utf8'), 'run: cd editors/tree-sitter-tin && npx tree-sitter generate')
    assert.equal(readFileSync(join(tmp, 'src/parser.c'), 'utf8'), readFileSync(join(dir, 'src/parser.c'), 'utf8'))
  } finally {
    rmSync(tmp, { recursive: true, force: true })
  }
})

test('tree-sitter-tin: the queries of every editor compile against the grammar', { skip }, () => {
  const sample = join(root, 'tests/fixtures/highlight/tour.tin')
  const queries = [
    'editors/tree-sitter-tin/queries', 'editors/nvim/queries/tin', 'editors/helix/runtime/queries/tin', 'editors/zed/languages/tin',
  ].flatMap((d) => readdirSync(join(root, d)).filter((f) => f.endsWith('.scm')).map((f) => join(root, d, f)))
  assert.ok(queries.length >= 10)
  for (const q of queries) assert.doesNotThrow(() => ts(['query', q, sample]), relative(root, q))
})

test('tree-sitter-tin: highlights name every keyword of the grammar source', { skip }, async () => {
  const G = await import('../editors/grammar/tin.grammar.mjs')
  const hl = readFileSync(join(dir, 'queries/highlights.scm'), 'utf8')
  const grammar = readFileSync(join(dir, 'grammar.js'), 'utf8')
  const words = [...Object.values(G.keywords).flat(), ...G.contextual.map((c: { word: string }) => c.word)]
  for (const w of words) {
    assert.ok(grammar.includes(`'${w}'`), `grammar.js never mentions '${w}'`)
    if (!['true', 'false', 'break', 'continue'].includes(w)) assert.ok(hl.includes(`"${w}"`), `highlights.scm does not colour '${w}'`)
  }
})
