// SELFHOST stage 1: the Tin lexer written in Tin (compiler/lexer.tin) must produce the same
// tokens as src/lexer.ts on the whole corpus: every .tin file in the repo, the prelude, a fixed
// slice of fuzzer mutations and the edge cases below. Same kinds, text, positions, newline
// flags, values, docs, string parts and format specs; for a lexing error, the same message,
// span, notes and fix. Positions are compared in UTF-8 bytes (the TS lexer counts UTF-16 units).

import { test } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { homedir, tmpdir } from 'node:os'
import { join, relative } from 'node:path'
import { execFileSync, spawnSync } from 'node:child_process'
import { tokenize } from '../src/lexer.ts'
import type { Token } from '../src/lexer.ts'
import { TinError } from '../src/errors.ts'
import { byteAt, compileFile, firstDiff, lexFeed, namedCorpus, splitDumps, tinDumps, tinFiles, wasmtime } from './selfhost-helpers.ts'
import { formatFloat, instantiate } from '../src/runtime.ts'
import { PRELUDE } from '../src/prelude.ts'
import { format } from '../src/fmt.ts'
import { corpus, mutate, rng } from '../scripts/fuzz.ts'

const root = join(import.meta.dirname, '..')

const quote = (s: string) => JSON.stringify(s)

function tsValue(t: Token): string {
  switch (t.kind) {
    case 'int': {
      const digits = t.text.replace(/_/g, '')
      return (/^0[xX]/.test(digits) ? BigInt('0x' + digits.slice(2)) : BigInt(digits)).toString()
    }
    case 'char':
      return String(t.value)
    case 'float':
    case 'duration':
    case 'frequency':
    case 'angle':
      return formatFloat(t.value!)
    default:
      return ''
  }
}

function dumpTs(toks: Token[], at: (n: number) => number, ind: string, out: string[]): void {
  for (const t of toks) {
    let line = `${ind}T ${t.kind} ${at(t.s)} ${at(t.e)} ${t.nl ? 1 : 0} ${quote(t.text)}`
    const v = tsValue(t)
    if (v !== '') line += ` v=${v}`
    if (t.doc !== undefined) line += ` doc=${quote(t.doc)}`
    out.push(line)
    t.parts?.forEach((p, i) => {
      if (typeof p === 'string') out.push(`${ind}  P ${quote(p)}`)
      else {
        const sp = t.specs?.[i]
        out.push(`${ind}  H${sp ? ` spec ${at(sp.s)} ${at(sp.e)} ${quote(sp.text)}` : ''}`)
        dumpTs(p, at, ind + '    ', out)
        out.push(`${ind}  /H`)
      }
    })
  }
}

/** What compiler/lexer.tin's lexDump prints for this source, computed with the TS lexer. */
export function tsLexDump(src: string): string {
  const at = byteAt(src)
  const out: string[] = []
  try {
    dumpTs(tokenize(src), at, '', out)
  } catch (e) {
    if (!(e instanceof TinError)) throw e
    out.push(`E ${at(e.span.s)} ${at(e.span.e)} ${quote(e.message)}`)
    for (const n of e.notes) out.push(`N ${quote(n)}`)
    if (e.fix) out.push(`F ${at(e.fix.span.s)} ${at(e.fix.span.e)} ${quote(e.fix.text)} ${quote(e.fix.label)}`)
  }
  return out.join('\n')
}

/** Run the Tin lexer on many sources in one instance; returns one dump per source. */
const tinLexDumps = (srcs: string[]) => tinDumps('compiler/lex-main.tin', srcs)

function compareAll(named: [string, string][], got: string[]): void {
  let errors = 0
  for (const [i, [name, src]] of named.entries()) {
    const want = tsLexDump(src)
    if (want.startsWith('E ')) errors++
    if (got[i] !== want) {
      const a = (got[i] ?? '<missing>').split('\n')
      const b = want.split('\n')
      let d = 0
      while (d < a.length && a[d] === b[d]) d++
      assert.fail(`${name}: token streams differ at line ${d + 1}\n  tin: ${a[d]}\n  ts:  ${b[d]}`)
    }
  }
  assert.ok(errors > 50, `the corpus exercises lexing errors too (${errors})`)
}

test('selfhost: compiler/unicode.tin matches this node', () => {
  execFileSync(process.execPath, [join(root, 'scripts/selfhost-unicode.mjs'), '--check'])
})

test('selfhost stage 1: the Tin lexer matches src/lexer.ts on the whole corpus', async () => {
  const named = namedCorpus()
  assert.ok(tinFiles().length > 300, `corpus has ${tinFiles().length} .tin files`)
  compareAll(named, await tinLexDumps(named.map(([, s]) => s)))
})

test('selfhost stage 1: the Tin lexer built for WASI gives the same tokens under wasmtime (no Node)', { skip: wasmtime ? false : 'wasmtime is not installed' }, () => {
  const named = namedCorpus()
  const dir = mkdtempSync(join(tmpdir(), 'tin-selfhost-'))
  try {
    const wasm = join(dir, 'lex.wasm')
    writeFileSync(wasm, compileFile(join(root, 'compiler/lex-main.tin'), true))
    const r = spawnSync(wasmtime!, ['run', wasm], { input: lexFeed(named.map(([, s]) => s)).join('\n') + '\n', encoding: 'utf8', maxBuffer: 1 << 28 })
    assert.equal(r.status, 0, r.stderr)
    compareAll(named, splitDumps(r.stdout))
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('selfhost: compiler/*.tin is tin fmt clean', () => {
  for (const f of readdirSync(join(root, 'compiler')).filter((n) => n.endsWith('.tin'))) {
    const src = readFileSync(join(root, 'compiler', f), 'utf8')
    assert.equal(format(src), src, `compiler/${f} is not formatted: run tin fmt compiler/${f}`)
  }
})
