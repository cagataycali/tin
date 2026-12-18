// `npm run test:live` must skip cleanly when no live model is set up (it never runs in `npm test`).
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'

test('test:live skips cleanly with no keys', () => {
  const out = execFileSync(process.execPath, ['scripts/live.mjs'], { env: { PATH: process.env.PATH ?? '' }, encoding: 'utf8' })
  assert.match(out, /no live model is set up.*skipping/)
})
