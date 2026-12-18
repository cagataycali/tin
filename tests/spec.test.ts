// docs/spec/ is the Tin language specification. This test keeps it honest against the compiler:
//
//   1. every keyword, operator, unit suffix, escape and every word the parser treats specially
//      (including the spellings from other languages it answers with a fix) is named in the spec
//      in `backticks`;
//   2. every production of the parser (a method of Parser in src/parser.ts) is a nonterminal
//      defined in the grammar (a line `name ::= ...` inside an ```ebnf block);
//   3. every ```tin block compiles (a block with no `fn main` compiles as a library), and every
//      ```tin-error block fails to compile — with the message given on its first line
//      (`// error: <text the message contains>`) when there is one.
//
// A new keyword or production in the parser without a word in the spec fails `npm test`.

import { test } from 'node:test'
import assert from 'node:assert/strict'
import { readdirSync, readFileSync } from 'node:fs'
import { join } from 'node:path'
import { KEYWORDS as LEX_KEYWORDS, OPS, DURATION_UNITS, FREQUENCY_UNITS, ANGLE_UNITS } from '../src/lexer.ts'
import { KEYWORDS as IDE_KEYWORDS } from '../src/analysis.ts'
import { AGENT_OPTS } from '../src/ast.ts'
import { compile } from '../src/compiler.ts'

const root = join(import.meta.dirname, '..')
const dir = join(root, 'docs/spec')
const chapters = readdirSync(dir).filter((f) => f.endsWith('.md')).sort()
const text = chapters.map((f) => readFileSync(join(dir, f), 'utf8')).join('\n')
const parserSrc = readFileSync(join(root, 'src/parser.ts'), 'utf8')

/** Everything written in `backticks` in the spec, and each word inside them. */
const ticked = new Set<string>()
for (const m of text.matchAll(/`([^`\n]+)`/g)) {
  ticked.add(m[1])
  for (const w of m[1].split(/[^A-Za-z0-9_]+/)) if (w) ticked.add(w)
}
for (const m of text.matchAll(/```(?:tin|tin-error|ebnf)\n([\s\S]*?)```/g)) {
  for (const w of m[1].split(/[^A-Za-z0-9_]+/)) if (w) ticked.add(w)
}

/** Words the parser compares a token's text against, outside of messages. */
function parserWords(): string[] {
  const out = new Set<string>()
  const word = /^[A-Za-z_][A-Za-z0-9_]*$/
  for (const m of parserSrc.matchAll(/\.text === '([^']+)'/g)) out.add(m[1])
  for (const m of parserSrc.matchAll(/\b(?:is|eat|expect)\('([^']+)'/g)) out.add(m[1])
  for (const m of parserSrc.matchAll(/\[((?:'[^']*',?\s*)+)\]\.includes\((?:w|nx|next|key|lang|this\.tok|prev|t)\.text\)/g)) {
    for (const w of m[1].matchAll(/'([^']*)'/g)) out.add(w[1])
  }
  // the route methods (`get: 'GET'`), ws options and ws handlers
  for (const m of parserSrc.matchAll(/const (?:METHODS|OPTIONS|POSITIONAL)\b[^=]*= ([^\n]*)/g)) {
    for (const w of m[1].matchAll(/([a-z][A-Za-z]*): '|'([a-z][A-Za-z]*)'/g)) out.add(w[1] ?? w[2])
  }
  for (const m of parserSrc.matchAll(/^      (open|message|close): \[\[/gm)) out.add(m[1])
  return [...out].filter((w) => word.test(w))
}

/** Parser methods that are productions of the grammar (the rest are helpers and habit checks). */
const HELPERS = new Set(['constructor', 'peek', 'is', 'eat', 'expect', 'ident', 'fieldName', 'noKeywordShorthand', 'fail', 'span', 'open', 'head', 'declHabit', 'arrowHabit', 'tryHabit', 'asHabit', 'shiftHabit', 'ifLetHabit', 'compoundHabit', 'operandText', 'lambdaAhead', 'forPattern', 'forNames', 'assignInCond', 'mapLiteral', 'endOfStatement', 'list', 'arrayItems', 'binary', 'unclosed', 'oneReading', 'bareCall', 'wholeStatement', 'startsEffect', 'walrus'])
const productions = [...parserSrc.matchAll(/^  ([a-z][A-Za-z]*)(?:<[^>]*>)?\([^)]*\)(?::[^{]*)? \{$/gm)].map((m) => m[1]).filter((n) => !HELPERS.has(n))

const missing = (want: Iterable<string>) => [...new Set(want)].filter((w) => !ticked.has(w)).sort()

test('spec: chapters exist', () => {
  assert.ok(chapters.length >= 8, `docs/spec has ${chapters.length} chapters`)
})

test('spec: every keyword is in the spec', () => {
  assert.deepEqual(missing([...LEX_KEYWORDS, ...IDE_KEYWORDS]), [])
})

test('spec: every operator and punctuation token is in the spec', () => {
  const ops = new Set<string>()
  for (const m of text.matchAll(/`([^`\n]+)`/g)) ops.add(m[1])
  assert.deepEqual(OPS.filter((o) => !ops.has(o)), [])
})

test('spec: every unit suffix and agent option is in the spec', () => {
  assert.deepEqual(missing([...DURATION_UNITS, ...FREQUENCY_UNITS, ...ANGLE_UNITS].map(([u]) => u)), [])
  assert.deepEqual(missing(AGENT_OPTS), [])
})

test('spec: every word the parser treats specially is in the spec', () => {
  const words = parserWords()
  assert.ok(words.length > 40, `found only ${words.length} parser words; the extraction broke`)
  assert.deepEqual(missing(words), [])
})

test('spec: every parser production is a nonterminal of the grammar', () => {
  assert.ok(productions.length > 15, `found only ${productions.length} productions; the extraction broke`)
  const defined = new Set<string>()
  for (const m of text.matchAll(/```ebnf\n([\s\S]*?)```/g)) for (const d of m[1].matchAll(/^([a-z][A-Za-z]*)\s*::=/gm)) defined.add(d[1])
  assert.deepEqual(productions.filter((p) => !defined.has(p)), [])
})

/** The tin and tin-error blocks of the spec, with where they are. */
const blocks: { kind: 'tin' | 'tin-error'; code: string; where: string }[] = []
for (const f of chapters) {
  const src = readFileSync(join(dir, f), 'utf8')
  for (const m of src.matchAll(/```(tin|tin-error)\n([\s\S]*?)```/g)) {
    const line = src.slice(0, m.index).split('\n').length
    blocks.push({ kind: m[1] as 'tin' | 'tin-error', code: m[2], where: `${f}:${line}` })
  }
}

const tryCompile = (code: string): string | undefined => {
  try {
    compile(code, 'spec.tin', /\bfn main\s*\(/.test(code) ? {} : { library: true })
    return undefined
  } catch (e) {
    return (e as Error).message
  }
}

test('spec: every ```tin example compiles', () => {
  const bad = blocks.filter((b) => b.kind === 'tin').map((b) => [b.where, tryCompile(b.code)]).filter(([, e]) => e !== undefined)
  assert.ok(blocks.length > 20, `only ${blocks.length} examples`)
  assert.deepEqual(bad, [])
})

test('spec: every ```tin-error example is refused, with its message', () => {
  const bad: string[] = []
  for (const b of blocks.filter((x) => x.kind === 'tin-error')) {
    const err = tryCompile(b.code)
    const want = /^\/\/ error: (.+)$/m.exec(b.code)?.[1].trim()
    if (err === undefined) bad.push(`${b.where}: compiled, but the spec says it is an error`)
    else if (want && !err.includes(want)) bad.push(`${b.where}: expected an error containing "${want}", got: ${err.split('\n')[0]}`)
  }
  assert.deepEqual(bad, [])
})

test('spec: the standard surface (13-std.md) matches the library source', async () => {
  const { render } = await import('../scripts/gen-spec-std.ts')
  const path = join(dir, '13-std.md')
  const now = readFileSync(path, 'utf8')
  assert.ok(render(now) === now, 'docs/spec/13-std.md is stale: run  node scripts/gen-spec-std.ts')
})
