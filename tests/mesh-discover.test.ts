// std/mesh's one view of the mesh (discover: the agents, then the devices a strands-robots selector picks), and LeRobot
// remote policies over Zenoh (lerobot("zenoh://…"), through strands_robots).
// On the in-process mesh (memMesh): nothing leaves the process.
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { bundle } from '../src/modules.ts'
import { compile, CompileError } from '../src/compiler.ts'
import { instantiate } from '../src/runtime.ts'
import { MemFabric, memMesh } from '../src/mesh-host.ts'
import { parseSpec } from '../src/robot-policy.ts'

const dir = mkdtempSync(join(tmpdir(), 'tin-mesh-discover-'))
function start(src: string, f: MemFabric, extra: Record<string, unknown> = {}) {
  const got = { out: '', err: '' }
  const done = (async () => {
    const j = bundle(join(dir, 'main.tin'), src)
    const instance = await instantiate(compile(j.src, join(dir, 'main.tin'), { segments: j.segments }).wasm, { write: (t: string) => (got.out += t), writeErr: (t: string) => (got.err += t), mesh: memMesh(f), ...extra } as any)
    await instance.run()
  })()
  return { got, done }
}

test('mesh.discover lists the agents, then the devices a strands-robots selector picks', async () => {
  const f = new MemFabric()
  f.serve('helper', async (t) => `ok ${t}`)
  f.mount('lab', 'arm1', 'so101', () => null)
  f.mount('lab', 'arm2', 'so101', () => null)
  f.mount('lab', 'dog1', 'unitree_go2', () => null)
  const p = start(`import "std/mesh"
fn main() {
  for sel in ["device(*)", "device(type:so101)", "dog1"] {
    var names: string[] = []
    for e in mesh.discover("lab", sel).unwrap() {
      names.push(match e { AgentEntry { peer } => "agent {peer.id}", DeviceEntry { device } => "device {device.id} {device.kind}" })
    }
    print(names.join(", "))
  }
  match mesh.discover("lab", "device(type)") {
    Ok(_) => print("ok"),
    Err(e) => print(e),
  }
}`, f)
  await p.done
  assert.equal(p.got.out, [
    'agent helper, device arm1 so101, device arm2 so101, device dog1 unitree_go2',
    'agent helper, device arm1 so101, device arm2 so101',
    'agent helper, device dog1 unitree_go2',
    'bad selector "device(type)": expected device(<key>:<value>[,<key>:<value>...]) or device(*)',
    '',
  ].join('\n'))
})

test('lerobot("zenoh://host:port/<deployment>") names a LeRobot policy server deployment, for a robot in world: py', () => {
  assert.deepEqual(parseSpec('lerobot', 'zenoh://gpu-box:7447/so101-act'), { k: 'lerobot', spec: 'zenoh://gpu-box:7447/so101-act' })
  assert.deepEqual(parseSpec('lerobot', 'http://gpu-box/x'), { error: 'lerobot("http://gpu-box/x"): expected zenoh://host[:port]/<deployment>[?cameras=wrist:640x480,…], a LeRobot policy server\'s deployment (lerobot-policy-server)' })
  const err = (src: string) => {
    try { compile(src) } catch (e) { if (e instanceof CompileError) return e.diagnostic.message; throw e }
    throw new Error('compiled')
  }
  assert.equal(err('robot Arm = so101\nfn main() {\n  var a = Arm()\n  a.run(lerobot("zenoh://h:7447/d"), 1s, 30Hz)\n}'), 'lerobot("…") runs through strands_robots and LeRobot\'s own client; this program\'s robot is not in world: py')
  assert.equal(err('robot Arm = so101 { world: py }\nfn main() {\n  var a = Arm()\n  a.run(lerobot("zenoh:/h"), 1s, 30Hz)\n}'), 'lerobot("zenoh:/h"): expected zenoh://host[:port]/<deployment>[?cameras=wrist:640x480,…], a LeRobot policy server\'s deployment (lerobot-policy-server)')
  compile('robot Arm = so101 { world: py }\nfn main() {\n  var a = Arm()\n  a.run(lerobot("zenoh://gpu-box:7447/so101-act"), 1s, 30Hz)\n}')
})
