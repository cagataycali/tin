// Collect the Tin programs embedded in tests/*.test.ts for the self-hosted compiler's corpus:
// run the test suite with tokenize() wrapped (scripts/selfhost/collect-hook.mjs), keep each
// distinct source that is not already a corpus file, and write tests/fixtures/selfhost-embedded.jsonl.
// The selfhost tests and the fuzz test are left out (the corpus has its own fuzz slice), and so is
// tests/certify.test.ts, which checks a quarter of this file itself: collected, those programs would come back
// every time, and an entry no test makes any more (an old copy of the compiler) would never leave.
//
//   node scripts/selfhost-collect.mjs     (several minutes: it runs the suite; rerun after adding tests)

import { execFileSync } from 'node:child_process'
import { readdirSync, readFileSync, realpathSync, rmSync, writeFileSync, existsSync } from 'node:fs'
import { join } from 'node:path'
import { tmpdir } from 'node:os'

const root = join(import.meta.dirname, '..')
const raw = join(tmpdir(), `tin-collect-${process.pid}.jsonl`)
const tests = readdirSync(join(root, 'tests')).filter((f) => f.endsWith('.test.ts') && !f.startsWith('selfhost-') && f !== 'fuzz.test.ts' && f !== 'certify.test.ts').map((f) => join('tests', f))
try {
  execFileSync(process.execPath, ['--import', './scripts/selfhost/collect-hook.mjs', '--test', ...tests], { cwd: root, env: { ...process.env, TIN_COLLECT: raw }, stdio: 'ignore' })
} catch {
  console.error('selfhost-collect: some tests failed; collecting what ran')
}
const { namedCorpus } = await import('../tests/selfhost-helpers.ts')
const have = new Set(namedCorpus({ embedded: false }).map(([, s]) => s))
const seen = new Set()
const out = []
for (const line of existsSync(raw) ? readFileSync(raw, 'utf8').split('\n') : []) {
  if (!line) continue
  // the corpus is committed: no path of the machine that collected it
  const s = JSON.parse(line).replaceAll(root + '/', '').replaceAll(realpathSync(tmpdir()) + '/', '/tmp/').replaceAll(tmpdir() + '/', '/tmp/')
  if (have.has(s) || seen.has(s)) continue
  seen.add(s)
  out.push(s)
}
rmSync(raw, { force: true })
out.sort()
writeFileSync(join(root, 'tests/fixtures/selfhost-embedded.jsonl'), out.map((s) => JSON.stringify(s)).join('\n') + '\n')
console.log(`selfhost-collect: ${out.length} embedded programs from ${tests.length} test files`)
