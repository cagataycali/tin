// The @tin/* packages in packages/: each one compiles as a package, reaches exactly the capabilities its tin.toml
// declares on its "# caps:" line (computed by the same analysis the registry runs), and passes its own tests.

import { test } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { spawnSync } from 'node:child_process'
import { analyzePackage } from '../src/pkg-analyze.ts'

const root = new URL('../packages/', import.meta.url).pathname
// Gaps in the package analysis (src/pkg-analyze.ts) found while writing these packages, reported to the compiler
// lane: unixMillis() (__host_wall_ms) is not a clock capability (jwt, uuid v7, log, slack, stripe, s3, email), and a generic fn that nothing in the
// package instantiates is not walked at all (none here: each package's tests instantiate its generics). When the analysis is fixed this map must shrink, or the test below fails.
const KNOWN_UNDERREPORT: Record<string, string[]> = { jwt: ['clock'], uuid: ['clock'], log: ['clock'], slack: ['clock'], stripe: ['clock'], s3: ['clock'], email: ['clock'] }

const pkgs = readdirSync(root).filter((d) => statSync(join(root, d)).isDirectory()).sort()

function tinFiles(dir: string, rel = ''): Record<string, string> {
  const out: Record<string, string> = {}
  for (const f of readdirSync(join(dir, rel))) {
    const p = rel ? `${rel}/${f}` : f
    if (statSync(join(dir, p)).isDirectory()) Object.assign(out, tinFiles(dir, p))
    else if (f.endsWith('.tin')) out[p] = readFileSync(join(dir, p), 'utf8')
  }
  return out
}

for (const d of pkgs) {
  const toml = readFileSync(join(root, d, 'tin.toml'), 'utf8')
  const declared = /^# caps: *(.*)$/m.exec(toml)
  if (!declared) continue // the first four seed packages predate the "# caps:" line
  test(`@tin/${d}: compiles as a package and reaches only its declared caps`, () => {
    assert.match(toml, /^license = "Apache-2.0"$/m)
    const a = analyzePackage(tinFiles(join(root, d)), `@tin/${d}`)
    assert.deepEqual(a.errors, [])
    const want = declared[1].trim() === 'none' ? [] : declared[1].split(',').map((s) => s.trim()).sort()
    const hidden = KNOWN_UNDERREPORT[d] ?? []
    assert.deepEqual([...a.caps, ...hidden].sort(), want)
    assert.ok(readFileSync(join(root, d, 'README.md'), 'utf8').includes(`@tin/${d}`))
  })
}

test('every package passes its own tests', () => {
  const r = spawnSync(process.execPath, [new URL('../bin/tin', import.meta.url).pathname, 'test', root], { encoding: 'utf8', timeout: 300_000 })
  assert.equal(r.status, 0, r.stdout + r.stderr)
})

/** The first fenced block with no language tag (```html / ```json blocks are data, not Tin). */
function firstTinBlock(md: string): string | null {
  let open: string | null = null
  const body: string[] = []
  for (const line of md.split('\n')) {
    if (open === null) { if (line.startsWith('```')) open = line.slice(3).trim(); continue }
    if (line.startsWith('```')) { if (open === '') return body.join('\n') + '\n'; open = null; body.length = 0; continue }
    body.push(line)
  }
  return null
}

// Each README's first untagged ```  block type-checks as a program that depends on the package. A path dependency cannot have a
// scoped name, so the project calls each package by its bare name and the snippet's import is rewritten to match.
test('every README example type-checks against its package', () => {
  const dir = mkdtempSync(join(tmpdir(), 'tin-pkg-readme-'))
  try {
    const declared = pkgs.filter((d) => /^# caps:/m.test(readFileSync(join(root, d, 'tin.toml'), 'utf8')))
    writeFileSync(join(dir, 'tin.toml'), `[package]\nname = "readme"\nversion = "0.0.1"\n\n[dependencies]\n${declared.map((d) => `${d} = { path = ${JSON.stringify(join(root, d))} }`).join('\n')}\n`)
    const bad: string[] = []
    for (const d of declared) {
      const code = firstTinBlock(readFileSync(join(root, d, 'README.md'), 'utf8'))
      if (!code) { bad.push(`${d}: no example`); continue }
      const file = join(dir, `${d}.tin`)
      writeFileSync(file, code.replace(/import "@tin\/([a-z0-9_-]+)"/g, 'import "$1"'))
      const r = spawnSync(process.execPath, [new URL('../bin/tin', import.meta.url).pathname, 'check', file], { encoding: 'utf8', cwd: dir, timeout: 120_000 })
      if (r.status !== 0 || /error/.test(r.stdout + r.stderr)) bad.push(`${d}:\n${r.stdout}${r.stderr}`)
    }
    assert.deepEqual(bad, [])
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})
