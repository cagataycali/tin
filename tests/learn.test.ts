// "Learn Tin today" (docs/src/pages/learn): every snippet and task solution in
// examples/learn/ must compile and print exactly its .out (or, for name.fails.tin,
// be rejected with exactly its .err). The docs build runs the same check.
// Write the expected files on purpose with:  LEARN_UPDATE=1 node --test tests/learn.test.ts

import { test } from 'node:test'
import assert from 'node:assert/strict'
import { existsSync, readdirSync, readFileSync, writeFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { runSnippet } from '../docs/src/lib/learn-run.ts'

const dir = join(dirname(fileURLToPath(import.meta.url)), '..', 'examples', 'learn')
const update = !!process.env.LEARN_UPDATE

const names: string[] = []
for (const ch of existsSync(dir) ? readdirSync(dir).sort() : []) {
  if (!/^\d\d-/.test(ch)) continue
  for (const f of readdirSync(join(dir, ch)).sort()) if (f.endsWith('.tin')) names.push(`${ch}/${f.replace(/\.tin$/, '')}`)
}

for (const name of names) {
  test(`learn ${name}`, async () => {
    const src = readFileSync(join(dir, name + '.tin'), 'utf8')
    const expPath = join(dir, name + (name.endsWith('.fails') ? '.err' : '.out'))
    const lookup = (n: string) => (existsSync(join(dir, n + '.tin')) ? readFileSync(join(dir, n + '.tin'), 'utf8') : undefined)
    if (update) {
      // record what it does now; runSnippet below still checks it compiles/fails/panics as named
      const r = await runSnippet({ name, src, expected: '\u0000', lookup }).catch((e: Error) => e)
      const m = r instanceof Error ? /--- actual ---\n([\s\S]*)$/.exec(r.message) : null
      if (!m) throw r instanceof Error ? r : new Error(`learn: ${name} unexpectedly matched a NUL expectation`)
      const text = m[1]
      writeFileSync(expPath, text.trimEnd() + '\n')
    }
    const expected = existsSync(expPath) ? readFileSync(expPath, 'utf8') : undefined
    await runSnippet({ name, src, expected, lookup })
  })
}

test('every task has a checked solution', () => {
  for (const name of names) {
    const m = /^(.*\/task-\d+)(\.fails)?$/.exec(name)
    if (m) assert.ok(['', '.test', '.tools', '.caps', '.serve'].some((k) => names.includes(`${m[1]}.solution${k}`)), `${name} has no ${m[1]}.solution.tin`)
  }
})

test('a name.tin and name.test.tin pair is the same program', () => {
  for (const name of names) {
    if (!name.endsWith('.test') || !names.includes(name.slice(0, -5))) continue
    assert.equal(readFileSync(join(dir, name + '.tin'), 'utf8'), readFileSync(join(dir, name.slice(0, -5) + '.tin'), 'utf8'), `${name}.tin and ${name.slice(0, -5)}.tin differ`)
  }
})

// Chapter 27 shows what `tin new hello` writes. Keep that copy identical to the scaffold.
test('examples/learn/27-cli/new-project.tin is what `tin new hello` writes', async () => {
  const { scaffold } = await import('../src/scaffold.ts')
  const { mkdtempSync } = await import('node:fs')
  const { tmpdir } = await import('node:os')
  const at = join(mkdtempSync(join(tmpdir(), 'tin-learn-')), 'hello')
  scaffold(at)
  assert.equal(readFileSync(join(dir, '27-cli/new-project.tin'), 'utf8'), readFileSync(join(at, 'main.tin'), 'utf8'), 'regenerate it: tin new /tmp/x/hello && cp /tmp/x/hello/main.tin examples/learn/27-cli/new-project.tin')
})

// Learners copy these files, so they should already be in `tin fmt` style
// (27-cli/messy.tin is the one exception: it is the "before" of the tin fmt section).
test('every learn snippet is formatted', async () => {
  const { format } = await import('../src/fmt.ts')
  for (const name of names) {
    if (name === '27-cli/messy') continue
    const src = readFileSync(join(dir, name + '.tin'), 'utf8')
    assert.equal(format(src), src, `examples/learn/${name}.tin is not formatted: run tin fmt on it`)
  }
})

// Chapter 28's JavaScript hosts are run too: `name.host.mjs` must print `name.host.out`.
for (const ch of existsSync(dir) ? readdirSync(dir).sort() : []) {
  for (const f of readdirSync(join(dir, ch)).sort()) {
    if (!f.endsWith('.host.mjs')) continue
    const name = `${ch}/${f.replace(/\.mjs$/, '')}`
    test(`learn host: ${name}.mjs`, async () => {
      const { runHost } = await import('../docs/src/lib/learn-run.ts')
      await runHost(name)
    })
  }
}
