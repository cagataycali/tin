// The TextMate grammar in editors/vscode must stay in step with the lexer.

import { test } from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { KEYWORDS } from '../src/lexer.ts'

const root = join(import.meta.dirname, '..')
const grammar = JSON.parse(readFileSync(join(root, 'editors/vscode/syntaxes/tin.tmLanguage.json'), 'utf8'))

function patterns(node: any, out: string[] = []): string[] {
  if (node && typeof node === 'object') {
    for (const key of ['match', 'begin', 'end']) if (typeof node[key] === 'string') out.push(node[key])
    for (const v of Object.values(node)) patterns(v, out)
  }
  return out
}

test('grammar: every pattern is a valid regular expression', () => {
  const all = patterns(grammar)
  assert.ok(all.length > 20)
  for (const p of all) assert.doesNotThrow(() => new RegExp(p), p)
})

test('grammar source: the hard keywords are exactly the lexer\'s', async () => {
  const G = await import('../editors/grammar/tin.grammar.mjs')
  assert.deepEqual(Object.values(G.keywords).flat().sort(), [...KEYWORDS].sort())
})

test('grammar source: units and operators are exactly the lexer\'s', async () => {
  const G = await import('../editors/grammar/tin.grammar.mjs')
  const { DURATION_UNITS, FREQUENCY_UNITS, ANGLE_UNITS, OPS } = await import('../src/lexer.ts')
  assert.deepEqual(G.units.duration, DURATION_UNITS.map(([u]) => u))
  assert.deepEqual(G.units.frequency, FREQUENCY_UNITS.map(([u]) => u))
  assert.deepEqual(G.units.angle, ANGLE_UNITS.map(([u]) => u))
  const punct = new Set(['(', ')', '{', '}', '[', ']', ',', ':', ';', '.'])
  assert.deepEqual([...G.operators].sort(), OPS.filter((o) => !punct.has(o)).sort())
})

test('grammar source: every contextual keyword is one the parser reads', async () => {
  const G = await import('../editors/grammar/tin.grammar.mjs')
  // (`import ... as ns` is read by the bundler, src/bundle.ts: the browser-safe half of src/modules.ts)
  const parser = ['src/parser.ts', 'src/modules.ts', 'src/bundle.ts'].map((f) => readFileSync(join(root, f), 'utf8')).join('')
  for (const { word } of G.contextual) assert.ok(parser.includes(`'${word}'`) || parser.includes(`${word}:`) || parser.includes(`+${word}[`), `parser never reads '${word}'`)
})

test('generated grammars are up to date with editors/grammar/tin.grammar.mjs', async () => {
  const { outputs } = await import('../scripts/gen-grammar.mjs')
  for (const [file, text] of Object.entries(outputs() as Record<string, string>))
    assert.equal(readFileSync(join(root, file), 'utf8'), text, `${file} is stale: run node scripts/gen-grammar.mjs`)
})

test('vscode extension: manifest points at the grammar and language config', () => {
  const pkg = JSON.parse(readFileSync(join(root, 'editors/vscode/package.json'), 'utf8'))
  assert.equal(pkg.contributes.grammars[0].scopeName, grammar.scopeName)
  for (const p of [pkg.contributes.grammars[0].path, pkg.contributes.languages[0].configuration, pkg.contributes.snippets[0].path])
    JSON.parse(readFileSync(join(root, 'editors/vscode', p), 'utf8'))
})

test('a match arm may be an assignment: Some(n) => total += n', async () => {
  const { lines, main } = await import('./helpers.ts')
  assert.deepEqual(await lines(main('var t = 0\nvar s = ""\nfor o in [Some(2), None, Some(5)] {\n  match o { Some(n) => t += n, None => s = s + "-" }\n}\nlet last = match t { 7 => "seven", _ => "other" }\nprint("{t} {s} {last}")')), ['7 - seven'])
})
