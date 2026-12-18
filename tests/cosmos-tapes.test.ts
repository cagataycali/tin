// examples/cosmos replay offline from tapes recorded live on a Jetson AGX Thor: dream.tin (std/world → an MP4), then
// watch.tin asked about that very MP4 (cosmos:edge-reasoner). No network, no model.
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { copyFileSync, mkdtempSync, statSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'

const root = join(dirname(fileURLToPath(import.meta.url)), '..')
const tin = join(root, 'bin/tin')

test('examples/cosmos: dream.tin makes its MP4 and watch.tin describes it, from tapes', () => {
  const dir = mkdtempSync(join(tmpdir(), 'tin-cosmos-tapes-'))
  for (const f of ['dream.tin', 'watch.tin']) copyFileSync(join(root, 'examples/cosmos', f), join(dir, f))
  const run = (f: string, tape: string, env: Record<string, string> = {}) => execFileSync(tin, ['run', f, '--replay', join(root, 'tests/tapes', tape)], { cwd: dir, encoding: 'utf8', env: { ...process.env, ...env } })
  assert.equal(run('dream.tin', 'cosmos-dream.json').trim(), '320x192, 49 frames, 3.0625 s, 301437 bytes')
  assert.equal(statSync(join(dir, 'dream.mp4')).size, 301437)
  assert.match(run('watch.tin', 'cosmos-watch.json', { COSMOS_CLIP: join(dir, 'dream.mp4') }).trim(), /^Two robotic arms are seen picking up objects from a bowl\.$/)
})
