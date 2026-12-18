// `m[key] = value` and `m[key] += value` where the value changes what the key is read from: the key runs first, as
// written, and the map gets that key (src/checker.ts keyBeforeValue, compiler/check.tin). tests/poison.test.ts runs the
// same program with freed memory poisoned.

import { test } from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { lines } from './helpers.ts'

test('a map assignment whose value changes its key stores under the key as it was', async () => {
  assert.deepEqual(await lines(readFileSync(new URL('poison/map-key-changed.tin', import.meta.url), 'utf8')), [
    '{"key": 1} 74 8',
    '{"key": 1} 74 8',
    '{"key": 1, "key2": 2} 74 74 8',
    '[3, 3] [1, 12] 8',
    '{"key": 1} 74 8',
    '{"key": 6, "other": 100} other {"key": "v0+!"} 74 74 8',
    '{"key": 1} 8',
    '1',
    '{K { a: "key", n: 1 }: 1} 2 8',
    '{"outer": {"inner": 3}} {"key": 4} 5 76 76 8',
  ])
})
