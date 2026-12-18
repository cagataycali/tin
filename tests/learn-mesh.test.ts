// Learn "Agents talk" (docs/src/pages/learn/talks.astro) on a real wire: its two programs under `tin run` over Zenoh on
// 127.0.0.1 print what the page shows (examples/learn/36-mesh/mesh.host.out, which tests/learn.test.ts checks in
// process), and `tin mesh ca | cert | whoami` print identity.out. ISOLATION as in tests/mesh-native-helpers.ts:
// scouting and gossip off, loopback only (sandboxed on macOS), a temporary HOME and identity. The wire tests are
// skipped without @diskette/dialtone in ~/.tin/mesh.
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { loadDialtone } from '../src/mesh-zenoh.ts'
import { freePort, home, isolated, root, tin, tinRun } from './mesh-native-helpers.ts'

const chapter = join(root, 'examples/learn/36-mesh')
const read = (f: string) => readFileSync(join(chapter, f), 'utf8')
const skip = (await loadDialtone()) ? false : '@diskette/dialtone is not in ~/.tin/mesh'

/** `tin mesh …` in a home of its own; the home is written ~ in what it prints. */
function meshCommand(at: string, ...args: string[]): string {
  const r = spawnSync(process.execPath, [tin, 'mesh', ...args], { env: { PATH: process.env.PATH!, HOME: at }, encoding: 'utf8' })
  assert.equal(r.status, 0, r.stderr)
  return r.stdout.replaceAll(at, '~')
}

test('tin mesh ca, cert and whoami print what the chapter shows', () => {
  const at = home()
  const out = [['ca'], ['cert', 'lab'], ['whoami']].map((a) => `$ tin mesh ${a.join(' ')}\n${meshCommand(at, ...a)}`).join('')
  assert.equal(out, read('identity.out'))
})

test('the chapter programs over loopback: signed asks are answered, an unsigned one is refused', { skip }, async () => {
  const at = home()
  meshCommand(at, 'ca')
  meshCommand(at, 'cert', 'lab')
  const signed = { TIN_MESH_IDENTITY: join(at, '.tin/mesh/identity') }
  const port = await freePort()
  const helper = tinRun(join(chapter, 'net/helper.tin'), isolated(port, undefined, signed))
  const ask = async (extra: Record<string, string>) => tinRun(join(chapter, 'net/asker.tin'), isolated(await freePort(), port, extra)).done
  try {
    const stranger = await ask({})
    const asker = await ask(signed)
    const served = await helper.done
    assert.equal(`--- helper\n${served.out}--- asker\n${asker.out}--- asker, no certificate\n${stranger.out}`, read('mesh.host.out'), served.err + asker.err + stranger.err)
  } finally {
    helper.child.kill('SIGKILL')
  }
})

for (const name of ['pubsub', 'pick']) {
  test(`${name}.tin prints the same over a real session as in the page`, { skip }, async () => {
    const r = await tinRun(join(chapter, name + '.tin'), isolated(await freePort())).done
    assert.equal(r.out, read(name + '.out'), r.err)
  })
}
