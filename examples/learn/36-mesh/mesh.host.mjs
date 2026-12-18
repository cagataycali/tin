// Runs the chapter's two programs (net/helper.tin and net/asker.tin) on one mesh inside this process, and prints what
// each wrote. The mesh code and the signatures are the real ones (src/mesh-zenoh.ts); only the wire is replaced by a
// list in memory, so nothing touches the network. tests/learn-mesh.test.ts runs the same programs over loopback.
// Run it from the repo root: node examples/learn/36-mesh/mesh.host.mjs
import { mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { compile } from '../../../src/compiler.ts'
import { bundle } from '../../../src/modules.ts'
import { instantiate } from '../../../src/runtime.ts'
import { keyMatches } from '../../../src/mesh-host.ts'
import { loadIdentity } from '../../../src/mesh-identity.ts'
import { issue, makeCa } from '../../../src/mesh-pki.ts'
import { zenohMesh } from '../../../src/mesh-zenoh.ts'

// the wire: every subscriber whose key matches gets what is put; a serving agent's last heartbeat is kept for latecomers
const subs = []
const heartbeats = new Map()
const sample = (key, text) => ({ keyExpr: key, payload: { toBytes: () => Buffer.from(text) } })
const wire = {
  Config: { fromJson5: (text) => JSON.parse(text) },
  Session: {
    open: async () => ({
      declareSubscriber: async (key) => {
        const queue = []
        let wake = () => {}
        const push = (k, t) => { if (keyMatches(key, k)) { queue.push(sample(k, t)); wake() } }
        subs.push(push)
        for (const [k, t] of heartbeats) push(k, t)
        return { receive: () => ({ async *[Symbol.asyncIterator]() { for (;;) { while (queue.length) yield queue.shift(); await new Promise((r) => (wake = r)) } } }) }
      },
      put: async (key, text) => {
        if (key.includes('/presence/') && JSON.parse(text).tools.length) heartbeats.set(key, text)
        for (const push of subs) push(key, text)
      },
    }),
  },
}

// what `tin mesh ca` and `tin mesh cert lab` make, in a temporary folder
const dir = mkdtempSync(join(tmpdir(), 'tin-learn-mesh-'))
const identity = loadIdentity(issue(makeCa(join(dir, 'ca')), 'lab', join(dir, 'identity')))

async function start(name, who) {
  const file = new URL(`./net/${name}.tin`, import.meta.url).pathname
  const program = bundle(file, readFileSync(file, 'utf8'))
  const mesh = zenohMesh({ identity: who, discoverMs: 300, scouting: false, load: async () => wire })
  const run = { out: '' }
  const instance = await instantiate(compile(program.src, `${name}.tin`, { segments: program.segments }).wasm, { write: (t) => (run.out += t), compile, mesh })
  run.done = instance.run()
  return run
}

const helper = await start('helper', identity)
while (!heartbeats.size) await new Promise((r) => setTimeout(r, 5))
const stranger = await start('asker', null) // no certificate
await stranger.done
const asker = await start('asker', identity)
await Promise.all([asker.done, helper.done])
rmSync(dir, { recursive: true, force: true })
process.stdout.write(`--- helper\n${helper.out}--- asker\n${asker.out}--- asker, no certificate\n${stranger.out}`)
process.exit(0)
