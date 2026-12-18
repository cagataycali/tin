// Collect the Tin programs embedded in tests/*.test.ts for the self-hosted compiler's corpus:
// run the test suite with tokenize() wrapped (scripts/selfhost/collect-hook.mjs), keep each
// distinct source that is not already a corpus file, and write tests/fixtures/selfhost-embedded.jsonl.
// The selfhost tests and the fuzz test are left out (the corpus has its own fuzz slice), and so is
// tests/certify.test.ts, which checks a quarter of this file itself: collected, those programs would come back
// every time, and an entry no test makes any more (an old copy of the compiler) would never leave.
//
//   node scripts/selfhost-collect.mjs     (several minutes: it runs the suite; rerun after adding tests)

import { execFileSync } from 'node:child_process'
import { readdirSync, readFileSync, realpathSync, rmSync, writeFileSync, mkdtempSync } from 'node:fs'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { collectTest } from './selfhost/collect-hook.mjs'

const root = join(import.meta.dirname, '..')
const dir = mkdtempSync(join(tmpdir(), 'tin-collect-'))
const raw = join(dir, 'programs.jsonl')
const tests = readdirSync(join(root, 'tests')).filter(collectTest)
try {
  // Run the full suite once, with the same native compiler and offline setup as npm test.
  // The hook only collects the requested files, so checking the old corpus never feeds it back in.
  execFileSync('npm', ['test', '--', '--import=./scripts/selfhost/collect-hook.mjs'], {
    cwd: root, env: { ...process.env, TIN_COLLECT: raw }, stdio: 'inherit',
  })
} catch {
  console.error('selfhost-collect: tests failed, leaving the committed corpus alone')
  rmSync(dir, { recursive: true, force: true })
  process.exit(1)
}
const { namedCorpus } = await import('../tests/selfhost-helpers.ts')
const have = new Set(namedCorpus({ embedded: false }).map(([, s]) => s))
const seen = new Set()
const out = []
for (const line of readFileSync(raw, 'utf8').split('\n')) {
  if (!line) continue
  // the corpus is committed: no path of the machine that collected it
  const s = JSON.parse(line).replaceAll(root + '/', '').replaceAll(realpathSync(tmpdir()) + '/', '/tmp/').replaceAll(tmpdir() + '/', '/tmp/')
  if (have.has(s) || seen.has(s)) continue
  seen.add(s)
  out.push(s)
}
rmSync(dir, { recursive: true, force: true })
if (!out.length) throw new Error('selfhost-collect: no programs collected')
out.sort()
writeFileSync(join(root, 'tests/fixtures/selfhost-embedded.jsonl'), out.map((s) => JSON.stringify(s)).join('\n') + '\n')
console.log(`selfhost-collect: ${out.length} embedded programs from ${tests.length} test files`)
