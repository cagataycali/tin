// The landing-page showcases under examples/showcase/: each compiles everywhere, and each replays from its tape
// (no model, no network) to the golden output when the host can run it. see-decide-move needs MuJoCo, which runs
// as WebAssembly with JSPI (Node 24+), and the Menagerie SO-101 files in ~/.tin/cache/robots.
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { existsSync, readFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { homedir } from 'node:os'
import { fileURLToPath } from 'node:url'
import { compile } from '../src/compiler.ts'
import { runTin } from './helpers.ts'

const root = join(dirname(fileURLToPath(import.meta.url)), '..')
const src = readFileSync(join(root, 'examples/showcase/see-decide-move.tin'), 'utf8')

test('showcase see-decide-move compiles', () => {
  compile(src, 'see-decide-move.tin')
})

const jspi = typeof (WebAssembly as any).Suspending === 'function'
const cached = existsSync(join(homedir(), '.tin/cache/robots/robotstudio_so101'))
const skip = !jspi ? 'no WebAssembly JSPI (Node 24+)' : !cached ? 'Menagerie so101 not cached' : false

test('showcase see-decide-move replays from its tape: the agent sees both cameras, drives, the gate passes each step', { skip }, async () => {
  const { nodeRobotHost } = await import('../src/robot-mujoco-node.ts')
  const replay = JSON.parse(readFileSync(join(root, 'tests/tapes/showcase-see-decide-move.json'), 'utf8'))
  const r = await runTin(src, { robots: nodeRobotHost(), replay, approve: async () => true } as any)
  assert.equal(r.error, undefined, r.error)
  assert.equal(r.out, readFileSync(join(root, 'tests/expected/showcase-see-decide-move.out'), 'utf8'))
})
