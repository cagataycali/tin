// Starting the local model server: tin looks for it often enough that a server that is ready is used at once
// (it looked every 500 ms, so each cold start waited a quarter of a second for nothing). No real server and no
// network: a stand-in `mlx_lm.server` that only sleeps, a scripted fetch, and a HOME of its own.

import { test } from 'node:test'
import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

const root = new URL('..', import.meta.url).pathname
const here = process.platform === 'darwin' && process.arch === 'arm64'

test('a started model server is noticed within a fraction of a second', { skip: here ? false : 'the Tin model server is started on Apple silicon only' }, () => {
  const home = mkdtempSync(join(tmpdir(), 'tin-model-start-'))
  const bin = join(home, 'bin')
  mkdirSync(bin)
  writeFileSync(join(bin, 'mlx_lm.server'), '#!/bin/sh\nexec sleep 20\n')
  chmodSync(join(bin, 'mlx_lm.server'), 0o755)
  // the server "answers" from the eighth look on; the script prints the time between the looks
  const script = `
    import { ensureServer } from './src/local-model-node.ts'
    const at = []
    const fetch = async () => { at.push(Date.now()); if (at.length < 8) throw new Error('connection refused'); return new Response('{}') }
    await ensureServer((n) => (n === 'TIN_LIVE_LOCAL' ? '1' : undefined), 'stand-in', { fetch, log: () => {} })
    console.log(JSON.stringify(at.slice(1).map((t, i) => t - at[i])))
  `
  const out = execFileSync(process.execPath, ['--input-type=module', '-e', script], { cwd: root, encoding: 'utf8', env: { PATH: `${bin}:/usr/bin:/bin`, HOME: home }, timeout: 30_000 })
  try {
    process.kill(-Number(readFileSync(join(home, '.tin', 'models', 'server.pid'), 'utf8')), 'SIGTERM')
  } catch {}
  const gaps: number[] = JSON.parse(out)
  assert.equal(gaps.length, 7)
  const median = [...gaps].sort((a, b) => a - b)[3]
  assert.ok(median < 300, `looked every ${median} ms (${gaps.join(', ')})`)
})
