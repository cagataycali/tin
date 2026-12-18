// No tracked file may carry git conflict markers (main once shipped a rebase's markers in the parity matrix).
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'

test('no tracked file carries git conflict markers', () => {
  let out = ''
  try {
    out = execFileSync('git', ['grep', '-nE', '^(<<<<<<< |>>>>>>> [0-9a-f]{7}|>>>>>>> HEAD)', '--', '.', ':!docs/node_modules', ':!tests/conflict-markers.test.ts'], { encoding: 'utf8' })
  } catch (e: any) {
    if (e.status === 1) return // git grep: no match
    throw e
  }
  assert.fail('conflict markers found:\n' + out.split('\n').slice(0, 20).join('\n'))
})
