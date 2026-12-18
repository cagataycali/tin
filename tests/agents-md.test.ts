// AGENTS.md (the guide for agents working on Tin) and README.md must stay true:
// every repo path AGENTS.md names exists, every `npm run` script it names is in a package.json,
// CLAUDE.md imports it, and the generated blocks of README.md are current (scripts/readme.mjs --check).

import { test } from 'node:test'
import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { existsSync, readFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'

const root = join(dirname(fileURLToPath(import.meta.url)), '..')
const guide = readFileSync(join(root, 'AGENTS.md'), 'utf8')
const TOP = /^(src|tests|docs|scripts|bench|editors|examples|bin|wasi-shim|\.github)\//

test('AGENTS.md: every repo path it names exists', () => {
  const missing: string[] = []
  for (const [, code] of guide.matchAll(/`([^`\n]+)`/g)) {
    for (const word of code.split(/[\s,()]+/)) {
      const p = word.replace(/[.:;]+$/, '').replace(/^\.\//, '')
      if (!TOP.test(p) || /[<>*…{}|[]|NN|\/x\./.test(p)) continue // placeholders: <name>, NN-chapter, x.json
      if (!existsSync(join(root, p))) missing.push(p)
    }
  }
  assert.deepEqual(missing, [])
})

test('AGENTS.md: every npm script it names exists', () => {
  const root_ = JSON.parse(readFileSync(join(root, 'package.json'), 'utf8')).scripts
  const docs = JSON.parse(readFileSync(join(root, 'docs/package.json'), 'utf8')).scripts
  for (const [line] of guide.matchAll(/npm (?:--prefix docs )?run [\w:-]+/g)) {
    const name = line.split(' ').pop()!
    assert.ok(line.includes('--prefix docs') ? name in docs : name in root_, `AGENTS.md names ${line}, which is not a script`)
  }
})

test('CLAUDE.md imports AGENTS.md', () => {
  assert.match(readFileSync(join(root, 'CLAUDE.md'), 'utf8'), /^@AGENTS\.md\n/)
})

test('README.md generated blocks are current (node scripts/readme.mjs), and so are its pictures (scripts/readme-assets.mjs)', () => {
  execFileSync(process.execPath, [join(root, 'scripts/readme.mjs'), '--check'], { cwd: root, stdio: 'pipe' })
  execFileSync(process.execPath, [join(root, 'scripts/readme-assets.mjs'), '--check'], { cwd: root, stdio: 'pipe' })
})

test('AGENTS.md: every tracked src/ compiler/ std/ cloud/ site/ file is named or matched by a listed pattern', () => {
  const named = new Set<string>()
  const globs: RegExp[] = []
  for (const [, code] of guide.matchAll(/`([^`\n]+)`/g)) {
    for (const w of code.split(/[\s,()]+/)) {
      const p = w.replace(/[.:;]+$/, '')
      if (p.includes('*')) globs.push(new RegExp('^' + p.replace(/[.+^${}()|[\]\\]/g, '\\$&').replace(/\*/g, '[^/]*') + '$'))
      else named.add(p)
    }
  }
  const files = execFileSync('git', ['ls-files', 'src', 'compiler', 'std', 'cloud', 'site'], { cwd: root, encoding: 'utf8' }).trim().split('\n')
  const missing = files.filter((f) => !named.has(f) && !globs.some((g) => g.test(f)))
  assert.deepEqual(missing, [], 'add these to the file map in AGENTS.md (or a pattern that covers them)')
})
