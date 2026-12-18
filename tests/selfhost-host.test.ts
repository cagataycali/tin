// compiler/host.tin is generated from src/host.ts: it must not go stale.
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { hostTable } from '../scripts/gen-host-table.ts'

test('compiler/host.tin matches src/host.ts (node scripts/gen-host-table.ts rewrites it)', () => {
  assert.equal(readFileSync(new URL('../compiler/host.tin', import.meta.url), 'utf8'), hostTable())
})
