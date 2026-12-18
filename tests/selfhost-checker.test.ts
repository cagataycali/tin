// SELFHOST stage 3: compiler/check.tin (the checker in Tin) against src/checker.ts on the whole corpus.
// For each program the TS checker either builds a Program (dumped by tests/selfhost-ir.ts) or throws its
// first error; the Tin checker must print the same text. It is a port in progress: a program that uses
// something it does not have yet prints `U <what>` and counts as not covered. Every covered program must
// be identical, and the covered share may only grow (MIN_COVERED).

import { test } from 'node:test'
import assert from 'node:assert/strict'
import { PRELUDE } from '../src/prelude.ts'
import { tsCheckDump } from './selfhost-ir.ts'
import { firstDiff, namedCorpus, tinDumps, LIBS } from './selfhost-helpers.ts'

/**
 * Raise this as the port grows: corpus programs the Tin checker covers, not counting the fuzz slice (its mutants
 * are seeded from the example list, so adding an example changes which exist).
 */
// (the corpus includes fuzz mutations of the examples, so a new example moves the count a little either way)
const MIN_COVERED = 1703
const BATCH = 200

test('selfhost stage 3: the Tin checker matches src/checker.ts on every corpus program it covers', async (t) => {
  const named = namedCorpus().filter(([, s]) => tsCheckDump(s) !== 'P')
  // a fresh instance per batch: one instance's heap does not hold the IR of thousands of programs
  const got: string[] = []
  // batches of at most BATCH programs and about 80 KB of source: the checker copies its state as it goes, so the compiler's
  // own files and the robot programs are heavy, and past 2 GB of heap its address arithmetic overflows (200 KB batches did)
  for (let i = 0; i < named.length; ) {
    let j = i, bytes = 0
    while (j < named.length && j - i < BATCH && (j === i || bytes + named[j][1].length < 80_000)) bytes += named[j++][1].length
    got.push(...(await tinDumps('compiler/check-main.tin', [...LIBS, ...named.slice(i, j).map(([, s]) => s)])))
    i = j
  }
  let covered = 0
  let stable = 0
  let valid = 0
  const why = new Map<string, number>()
  const bad: string[] = []
  for (const [i, [name, src]] of named.entries()) {
    const mine = got[i]
    if (mine?.startsWith('U ')) {
      why.set(mine, (why.get(mine) ?? 0) + 1)
      continue
    }
    const want = tsCheckDump(src)
    if (mine !== want) bad.push(firstDiff(name, mine, want))
    else {
      covered++
      if (!name.startsWith('<fuzz')) stable++
      if (!want.startsWith('E ')) valid++
    }
  }
  const top = [...why.entries()].sort((a, b) => b[1] - a[1]).slice(0, 12).map(([w, n]) => `${n} ${w}`)
  t.diagnostic(`covered ${covered} of ${named.length} programs (${((100 * covered) / named.length).toFixed(1)}%), ${valid} of them valid, ${stable} outside the fuzz slice; next gaps:\n${top.join('\n')}`)
  assert.equal(bad.length, 0, `${bad.length} covered programs differ:\n${bad.slice(0, 5).join('\n')}`)
  assert.ok(stable >= MIN_COVERED, `coverage fell: ${stable} < ${MIN_COVERED} (outside the fuzz slice)`)
})

test('selfhost stage 3: the Tin checker checks the self-hosted compiler itself (every compiler/*-main.tin, bundled) exactly as src/checker.ts does', async () => {
  const { readFileSync } = await import('node:fs')
  const { bundle } = await import('../src/modules.ts')
  const files = ['lex-main', 'parse-main', 'regex-main', 'check-main'].map((n) => `compiler/${n}.tin`)
  const srcs = files.map((f) => bundle(f, readFileSync(f, 'utf8')).src)
  const got = await tinDumps('compiler/check-main.tin', [...LIBS, ...srcs])
  for (const [i, f] of files.entries()) {
    const want = tsCheckDump(srcs[i])
    assert.ok(!want.startsWith('E '), `${f} does not check: ${want.slice(0, 200)}`)
    assert.equal(got[i], want, firstDiff(f, got[i], want))
  }
})
