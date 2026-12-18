// `x = x + a + b` on a string var left by a piece after the first (`?`, return, break, continue) leaves x as it was
// (src/checker.ts piecesFirst, compiler/check.tin). tests/poison.test.ts runs the same program with freed memory poisoned.

import { test } from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { lines } from './helpers.ts'

test('an append left half way leaves its variable as it was', async () => {
  assert.deepEqual(await lines(readFileSync(new URL('poison/append-left-early.tin', import.meta.url), 'utf8')), [
    'None',
    'Some("T:0123456789012345678901234567890123456789012345678901234567890123456789!")',
    'left',
    'head:0123456789012345678901234567890123456789012345678901234567890123456789!',
    'L:0123456789012345678901234567890123456789012345678901234567890123456789end',
    'B:0123456789012345678901234567890123456789012345678901234567890123456789001234567890123456789012345678901234567890123456789012345678901234567891',
    '[8, 24, 40, 56, 72, 88, 104, 120]',
  ])
})
