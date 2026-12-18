// A live run as a regression fixture: tests/live/02-tools.tin was run against a real model
// (Claude Haiku 4.5, 2026-11-16) with its tape recorded. Replaying it needs no network and no key,
// and must give the same output: every tool, the parallel calls, the Err recovery, the panicking
// tool, the enum argument, the multi-step loop and the turn cap, exactly as the model did them.
// Re-record: TIN_LIVE_SAVE_TAPES=<dir> npm run test:live -- 02, then copy <dir>/<target>-02-tools.json.
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { runTin } from './helpers.ts'

const root = new URL('..', import.meta.url).pathname
const src = readFileSync(root + 'tests/live/02-tools.tin', 'utf8')
const tape = JSON.parse(readFileSync(root + 'tests/tapes/live-02-tools.json', 'utf8'))

test('live tape: the recorded real-model run of tests/live/02-tools.tin replays offline', async () => {
  const r = await runTin(src, { replay: tape })
  assert.equal(r.error, undefined)
  assert.equal(r.out, readFileSync(root + 'tests/tapes/live-02-tools.out', 'utf8'))
  assert.doesNotMatch(r.out, /^not ok/m)
  assert.match(r.out, /^ok tools\.maxturns$/m)
  assert.equal(r.out.split('\n').filter((l) => l.startsWith('call Par weather')).length, 2)
})
