// SELFHOST stage 2: the Tin parser written in Tin (compiler/parser.tin) must build the same AST
// as src/parser.ts on the whole corpus, or fail with the same error (message, span, notes, fix).
// Both ASTs are printed as the same JSON: keys sorted, absent fields left out, spans as
// [start, end] in UTF-8 bytes, floats as `tin run` prints them, integers exact.

import { test } from 'node:test'
import assert from 'node:assert/strict'
import { parse } from '../src/parser.ts'
import { TinError } from '../src/errors.ts'
import { formatFloat } from '../src/runtime.ts'
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { spawnSync } from 'node:child_process'
import { byteAt, compileFile, firstDiff, lexFeed, namedCorpus, root, splitDumps, tinDumps, wasmtime } from './selfhost-helpers.ts'

const quote = (s: string) => JSON.stringify(s)

function intText(text: string): string {
  const d = text.replace(/_/g, '')
  return (/^0[xX]/.test(d) ? BigInt('0x' + d.slice(2)) : BigInt(d)).toString()
}

/** The JSON compiler/astjson.tin prints, made from a TS AST value. */
function ser(v: unknown, at: (n: number) => number, parent?: Record<string, unknown>, key?: string): string {
  // a span (key `span`, or any { s, e } such as grantsSpan); under `span` it may be a whole token
  if (key === 'span' || (v && typeof v === 'object' && !Array.isArray(v) && Object.keys(v).sort().join() === 'e,s')) {
    const s = v as { s: number; e: number }
    return `[${at(s.s)},${at(s.e)}]`
  }
  if (v === null || v === undefined) return 'null'
  if (typeof v === 'number') {
    if ((parent?.k === 'float' && key === 'v') || key === 'ms' || key === 'hz' || key === 'rad') return formatFloat(v)
    if (parent?.k === 'int' && key === 'v' && typeof parent.text === 'string') return intText(parent.text)
    return String(v)
  }
  if (typeof v === 'string') return quote(v)
  if (typeof v === 'boolean') return String(v)
  if (Array.isArray(v)) return '[' + v.map((x) => ser(x, at)).join(',') + ']'
  const o = v as Record<string, unknown>
  const keys = Object.keys(o).filter((k) => o[k] !== undefined).sort()
  return '{' + keys.map((k) => quote(k) + ':' + ser(o[k], at, o, k)).join(',') + '}'
}

export function tsParseDump(src: string): string {
  const at = byteAt(src)
  try {
    return parse(src).map((d) => ser(d, at)).join('\n')
  } catch (e) {
    if (!(e instanceof TinError)) throw e
    const out = [`E ${at(e.span.s)} ${at(e.span.e)} ${quote(e.message)}`]
    for (const n of e.notes) out.push(`N ${quote(n)}`)
    if (e.fix) out.push(`F ${at(e.fix.span.s)} ${at(e.fix.span.e)} ${quote(e.fix.text)} ${quote(e.fix.label)}`)
    return out.join('\n')
  }
}

function compareAll(named: [string, string][], got: string[]): void {
  let errors = 0
  const bad: string[] = []
  for (const [i, [name, src]] of named.entries()) {
    const want = tsParseDump(src)
    if (want.startsWith('E ')) errors++
    if (got[i] !== want) bad.push(firstDiff(name, got[i], want))
  }
  assert.equal(bad.length, 0, `${bad.length} of ${named.length} sources differ:\n${bad.slice(0, 5).join('\n')}`)
  assert.ok(errors > 100, `the corpus exercises parse errors too (${errors})`)
}

test('selfhost stage 2: the Tin parser matches src/parser.ts on the whole corpus', async () => {
  const named = namedCorpus()
  // a fresh instance per 1500 programs: one heap holding every AST of the corpus came within MBs of 2 GB
  const got: string[] = []
  for (let i = 0; i < named.length; i += 1500) got.push(...(await tinDumps('compiler/parse-main.tin', named.slice(i, i + 1500).map(([, s]) => s))))
  compareAll(named, got)
})

test('selfhost stage 2: the Tin parser built for WASI gives the same ASTs under wasmtime (no Node)', { skip: wasmtime ? false : 'wasmtime is not installed' }, () => {
  const named = namedCorpus()
  const dir = mkdtempSync(join(tmpdir(), 'tin-selfhost-'))
  try {
    const wasm = join(dir, 'parse.wasm')
    writeFileSync(wasm, compileFile(join(root, 'compiler/parse-main.tin'), true))
    // one instance per quarter of the corpus: the parser never frees between sources, and one
    // instance for the whole corpus grows past 2 GB of linear memory (a panic: integer overflow)
    const got: string[] = []
    const quarter = Math.ceil(named.length / 4)
    for (let i = 0; i < named.length; i += quarter) {
      const part = named.slice(i, i + quarter)
      const r = spawnSync(wasmtime!, ['run', wasm], { input: lexFeed(part.map(([, s]) => s)).join('\n') + '\n', encoding: 'utf8', maxBuffer: 1 << 28 })
      assert.equal(r.status, 0, r.stderr)
      got.push(...splitDumps(r.stdout))
    }
    compareAll(named, got)
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})
