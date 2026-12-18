// bench/load.mjs (the sustained load test behind /status "Servers and request taint", numbers in
// bench/results/load.json) kept runnable: 2 s at 8 connections against tin serve bench/load/app.tin, where a
// panicking route runs among the others and every other answer (and each SSE reply's own prompt) must be right.
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { fileURLToPath } from 'node:url'

test('bench/load.mjs: concurrent mixed load on tin serve, panics isolated, 0 wrong answers', () => {
  const out = execFileSync(process.execPath, ['bench/load.mjs', '--seconds', '2', '--conns', '8'], { cwd: fileURLToPath(new URL('..', import.meta.url)), encoding: 'utf8', timeout: 60000 })
  const r = JSON.parse(out.trim().split('\n').pop()!)
  assert.ok(r.requests > 50, `only ${r.requests} requests`)
  assert.equal(r.wrong, 0, JSON.stringify(r.routes))
  for (const k of ['ok', 'big', 'boom', 'sse']) assert.ok(r.routes[k]?.n > 0, `route ${k} was exercised`)
})
