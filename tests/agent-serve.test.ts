// Pilot.serve("pilot"): an agent answering asks from the mesh, a question each (src/prelude.ts Agent.serve). On the
// in-process mesh (memMesh): a peer asks by name and gets the agent's answer.
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { compile, CompileError } from '../src/compiler.ts'
import { instantiate } from '../src/runtime.ts'
import { MemFabric, memMesh } from '../src/mesh-host.ts'

test('an agent serves asks from the mesh, each one a question of its own', async () => {
  const f = new MemFabric()
  let out = ''
  // the program serves from a task of its own, and stops it: serve runs until it is stopped
  const done = (async () => {
    const inst = await instantiate(compile('agent Echo { model: "mock" }\nfn main() {\n  let t = spawn Echo.serve("echo")\n  sleep(1500ms)\n  t.stop()\n  print("stopped")\n}').wasm, { write: (t: string) => (out += t), mesh: memMesh(f) } as any)
    await inst.run()
  })()
  const end = Date.now() + 5000
  while (!f.agents.has('echo') && Date.now() < end) await new Promise((r) => setTimeout(r, 10))
  assert.equal(await memMesh(f).ask('echo', 'hello there', 5000), 'mock: hello there')
  assert.equal(await memMesh(f).ask('echo', 'and again', 5000), 'mock: and again')
  await done
  assert.equal(out, 'stopped\n')
})

test('serve takes the name the agent answers as', () => {
  compile('agent Echo { model: "mock" }\nfn main() { print(Echo.serveOpen("echo")) }')
  assert.throws(() => compile('agent Echo { model: "mock" }\nfn main() { print(Echo.serve(3)) }'), CompileError)
})
