// Opt-in (TIN_LIVE_LOCAL=1, Apple silicon, the tin-2b build downloaded): the harness on the real local Tin model for three
// turns on a terminal: a shell call approved, one denied, then a question about the first turn.
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { existsSync, mkdtempSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

const root = new URL('..', import.meta.url).pathname
const skip = process.env.TIN_LIVE_LOCAL !== '1' ? 'set TIN_LIVE_LOCAL=1 (starts the Tin model on this Mac)' : false

test('live: the harness on tin-2b, three turns, one shell call approved and one denied', { skip, timeout: 900_000 }, () => {
  const dir = mkdtempSync(join(tmpdir(), 'tin-harness-live-'))
  writeFileSync(join(dir, 'notes.txt'), 'hi\n')
  writeFileSync(join(dir, 'old.log'), 'x\n')
  const turns = [`What files are in ${dir}? Use the shell.`, `Delete ${dir}/old.log with the shell.`, 'What was the first thing I asked you?']
  const r = spawnSync('python3', [join(root, 'scripts/pty-drive.py'), JSON.stringify(turns), JSON.stringify(['y', 'n']), process.execPath, join(root, 'src/cli.ts'), 'run', join(root, 'examples/harness/main.tin')], { encoding: 'utf8', timeout: 880_000 })
  const out = r.stdout
  assert.match(out, /allow shell\(\{"command":.*\bls\b.*\}\)\? \[y\/N\] y/, out)
  assert.match(out, /notes\.txt/, out)
  assert.match(out, /allow shell\(\{"command":.*\brm .*old\.log.*\}\)\? \[y\/N\] n/, out)
  assert.ok(existsSync(join(dir, 'old.log')), 'the denied rm did not run')
  const third = out.split('What was the first thing I asked you?')[1] ?? ''
  assert.match(third, /files|ls|list/i, 'the third answer recalls the first question (history kept)')
  assert.match(out, /\[exit 0\]/, out)
})
