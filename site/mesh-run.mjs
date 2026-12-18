// What the home page's mesh story says, produced by running its programs (site/snippets/mesh-*.tin: a laptop, a sensor,
// a simulated arm and a stranger) on one mesh inside this process: the mesh code, the certificates and the checks are the real ones (src/mesh-zenoh.ts, mesh-identity.ts);
// only the wire is a list in memory (as in examples/learn/36-mesh/mesh.host.mjs), so nothing touches the network.
// The result is committed as site/data/mesh-scene.json; tests/site.test.ts runs this again and compares.
//   node site/mesh-run.mjs [--write]
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { compile } from '../src/compiler.ts'
import { bundle } from '../src/modules.ts'
import { instantiate } from '../src/runtime.ts'
import { keyMatches } from '../src/mesh-host.ts'
import { loadIdentity } from '../src/mesh-identity.ts'
import { issue, makeCa } from '../src/mesh-pki.ts'
import { zenohMesh } from '../src/mesh-zenoh.ts'

export async function scene() {
  const subs = [], heartbeats = new Map(), refusals = []
  let declared = 0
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
          if (key.startsWith('lab/')) declared++
          for (const [k, t] of heartbeats) push(k, t)
          return { receive: () => ({ async *[Symbol.asyncIterator]() { for (;;) { while (queue.length) yield queue.shift(); await new Promise((r) => (wake = r)) } } }) }
        },
        put: async (key, text) => {
          if (key.includes('/presence/') && JSON.parse(text).tools.length) heartbeats.set(key, text)
          if (key.includes('/response/')) { const d = JSON.parse(text); if (d.type === 'error') refusals.push(d.error) }
          for (const push of subs) push(key, text)
        },
      }),
    },
  }
  const dir = mkdtempSync(join(tmpdir(), 'tin-mesh-scene-'))
  try {
    // your authority, with an identity for each program that you invite; the stranger has none
    const ca = makeCa(join(dir, 'ca'))
    const id = (name) => loadIdentity(issue(ca, name, join(dir, name)))
    const start = async (name, identity) => {
      const file = new URL(`./snippets/${name}.tin`, import.meta.url).pathname
      const program = bundle(file, readFileSync(file, 'utf8'))
      const mesh = zenohMesh({ identity, discoverMs: 300, scouting: false, load: async () => wire })
      const run = { out: '' }
      const instance = await instantiate(compile(program.src, `${name}.tin`, { segments: program.segments }).wasm, { write: (t) => (run.out += t), compile, mesh })
      run.done = instance.run()
      return run
    }
    const until = async (ok) => { for (let i = 0; !ok(); i++) { if (i > 2000) throw new Error('site/mesh-run: the scene did not get there'); await new Promise((r) => setTimeout(r, 5)) } }
    const lines = (run) => run.out.trimEnd().split('\n')

    const sensor = await start('mesh-sensor', id('sensor'))
    const arm = await start('mesh-arm', id('arm'))
    await until(() => heartbeats.size >= 2)
    // not invited: turned away before the arm's program sees anything
    const stranger = await start('mesh-stranger', null)
    await stranger.done
    const laptop = await start('mesh-laptop', id('laptop'))
    await Promise.all([laptop.done, sensor.done, arm.done])
    return { laptop: lines(laptop), arm: lines(arm), stranger: lines(stranger), refusals: [...new Set(refusals)] }
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
}

if (process.argv[1] === new URL(import.meta.url).pathname) {
  const said = JSON.stringify(await scene(), null, 2) + '\n'
  if (process.argv.includes('--write')) writeFileSync(new URL('./data/mesh-scene.json', import.meta.url), said)
  process.stdout.write(said)
  process.exit(0)
}
