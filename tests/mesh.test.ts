// std/mesh (M1): the surface, the in-process mesh, capabilities, taint, tapes and the named errors on WASI/native.
// The Zenoh hosts are tested separately (they need a network); this file runs everywhere `npm test` does.
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { compile } from '../src/compiler.ts'
import { bundle } from '../src/modules.ts'
import { instantiate } from '../src/runtime.ts'
import type { RuntimeOptions } from '../src/runtime.ts'
import { emptyTape } from '../src/tape.ts'
import { MemFabric, memMesh, keyMatches, checkMeshKey } from '../src/mesh-host.ts'
import { linkWasi, WasiLinkError } from '../src/wasi.ts'

const dir = mkdtempSync(join(tmpdir(), 'tin-mesh-'))
const build = (src: string) => {
  const j = bundle(join(dir, 'main.tin'), 'import "std/mesh"\n' + src)
  return compile(j.src, join(dir, 'main.tin'), { segments: j.segments })
}
async function run(src: string, opts: RuntimeOptions = {}): Promise<string> {
  let out = ''
  const instance = await instantiate(build(src).wasm, { write: (t) => (out += t), compile, ...opts })
  await instance.run()
  return out
}

const fabric = () => {
  const f = new MemFabric()
  f.serve('helper', async (t) => `helper heard: ${t}`, { tools: ['lookup'], model: 'tin (mock)' })
  f.serve('slow', () => new Promise((r) => setTimeout(() => r('late'), 300)))
  return f
}

test('peers() lists who is on the mesh, ask() gets an answer', async () => {
  const out = await run(`fn main() {
  match mesh.peers() { Ok(ps) => for p in ps { print("{p.id} {p.fabric} {p.tools.len}") }
    Err(e) => print("err {e}") }
  match mesh.ask("helper", "hi") { Ok(a) => print(a)
    Err(e) => print("err {e}") }
}`, { mesh: memMesh(fabric()) })
  assert.equal(out, 'helper mem 1\nslow mem 0\nhelper heard: hi\n')
})

test('ask() errors: no such peer, a bad id, a timeout', async () => {
  const out = await run(`fn main() {
  for who in ["nobody", "x/**", "slow"] {
    match mesh.askWithin(who, "hi", 50ms) { Ok(a) => print(a)
      Err(e) => print(e) }
  }
}`, { mesh: memMesh(fabric()) })
  assert.equal(out, 'mesh: no peer nobody\nmesh: peer id "x/**" must be letters, digits or _ . : -\nmesh: slow did not answer within 50 ms\n')
})

test('publish and subscribe: wildcards, a timeout is None, a bad key is an Err', async () => {
  const out = await run(`fn main() {
  let s = mesh.subscribe("lab/*/temp")
  mesh.publish("lab/a/temp", Num(21.5)).unwrap()
  mesh.publish("lab/a/hum", Num(40.0)).unwrap()
  mesh.publish("lab/b/temp", Str("hot")).unwrap()
  for i in 0..3 {
    match s.next(20ms) { Ok(Some(j)) => print(j.stringify())
      Ok(None) => print("none")
      Err(e) => print(e) }
  }
  for k in ["lab/*", "strands/lab/@estop", "tiny/cmd/x", "strands/lab/arm1/rpc/act"] {
    match mesh.publish(k, Null) { Ok(_) => print("?")
      Err(e) => print(e) }
  }
  match mesh.subscribe("a b").next(10ms) { Ok(_) => print("?")
    Err(e) => print(e) }
}`, { mesh: memMesh() })
  assert.equal(out, '21.5\n"hot"\nnone\nmesh: cannot publish on a wildcard key lab/*\nmesh: key segment "@estop" must be letters, digits or _ . : - (or * / **)\nmesh: tiny/… belongs to the mesh itself; use mesh.ask, mesh.estop or a robot in world: mesh instead of publish\nmesh: strands/… belongs to the mesh itself; use mesh.ask, mesh.estop or a robot in world: mesh instead of publish\nmesh: key segment "a b" must be letters, digits or _ . : - (or * / **)\n')
})

test('estop reaches the fabric', async () => {
  const f = new MemFabric()
  const out = await run(`fn main() { print(mesh.estop("lab", "device(*)").unwrap()) }`, { mesh: memMesh(f) })
  assert.equal(out, 'true\n')
  assert.deepEqual(f.estops, [{ tenant: 'lab', selector: 'device(*)' }])
})

test('a host without a mesh: every call is an Err that says so', async () => {
  const out = await run(`fn main() { match mesh.peers() { Ok(_) => print("?")
  Err(e) => print(e) } }`)
  assert.match(out, /^mesh: this host has no mesh/)
})

test('record, then replay with no mesh at all: the same output', async () => {
  const src = `fn main() {
  print(mesh.ask("helper", "one").unwrap())
  let s = mesh.subscribe("t")
  mesh.publish("t", Num(1.0)).unwrap()
  print(s.next(20ms).unwrap().unwrap().stringify())
  print(mesh.peers().unwrap().len)
}`
  const tape = emptyTape()
  const live = await run(src, { mesh: memMesh(fabric()), record: tape })
  assert.equal(live, 'helper heard: one\n1\n2\n')
  assert.ok(tape.mesh && tape.mesh.length === 5)
  assert.equal(await run(src, { replay: tape }), live)
})

test('caps: a program that uses the mesh needs `mesh`', () => {
  const { capabilities } = build(`fn main() { print(mesh.ask("helper", "hi").unwrap()) }`)
  const r = capabilities.report()
  assert.ok(r.main?.includes('mesh'), JSON.stringify(r.main))
})

test("taint: a peer's answer, a sample or a peer list may not reach an extern fn unapproved", () => {
  const head = `import js "./m.mjs" { extern fn run(cmd: string): string }\n`
  for (const body of [
    'print(run(mesh.ask("helper", "what should I run?").unwrap()))',
    'match mesh.subscribe("cmd").next(1s) { Ok(Some(j)) => print(run(j.stringify()))\n _ => print("") }',
    'print(run(mesh.peers().unwrap()[0].id))',
  ]) {
    assert.throws(() => build(head + `fn main() {\n${body}\n}`), /in main: a value from the mesh chooses what extern fn run gets without anyone approving it/, body)
  }
  // the program's own constants after matching an answer are clean
  build(head + `fn main() { if mesh.ask("helper", "ok?").unwrap() == "yes" { print(run("ls")) } }`)
})

test('WASI and native name the mesh instead of failing to link', () => {
  const wasm = build(`fn main() { print(mesh.peers().unwrap().len) }`).wasm
  assert.throws(() => linkWasi(wasm), (e: Error) => e instanceof WasiLinkError && /the mesh \(std\/mesh\)/.test(e.message))
})

test('key expressions', () => {
  assert.ok(keyMatches('a/*/c', 'a/b/c'))
  assert.ok(!keyMatches('a/*/c', 'a/b/d/c'))
  assert.ok(keyMatches('a/**', 'a'))
  assert.ok(keyMatches('a/**/c', 'a/b/d/c'))
  assert.ok(!keyMatches('tiny/@presence', 'tiny/x'))
  assert.equal(checkMeshKey('tiny/presence/my-laptop-e4a5de'), null)
  assert.match(checkMeshKey('a//b')!, /segment ""/)
  // No exponential blow-up on stacked **
  const t0 = Date.now()
  assert.ok(!keyMatches(Array(30).fill('**').join('/') + '/x', Array(40).fill('a').join('/')))
  assert.ok(Date.now() - t0 < 200)
})

test('B2: subscribe refuses the fabrics own keys (the first next() is the Err); publish keys may not come from the mesh', async () => {
  const out = await run(`fn main() {
  for k in ["tiny/response/**", "strands/lab/@estop", "**", "*", "*/cmd/*", "*/**", "*/presence/*"] {
    match mesh.subscribe(k).next(10ms) { Ok(_) => print("?")
      Err(e) => print(e) }
  }
}`, { mesh: memMesh() })
  assert.equal(out, [
    'mesh: tiny/… belongs to the mesh itself; use mesh.peers(), mesh.ask, mesh.events or a robot in world: mesh instead of subscribe',
    'mesh: key segment "@estop" must be letters, digits or _ . : - (or * / **)',
    ...['**', '*', '*', '*', '*'].map((w) => `mesh: a wildcard first segment (${w}) would include the mesh's own keys (tiny/…, devduck/…, strands/…, tin/…); use mesh.peers(), mesh.ask, mesh.events or a robot in world: mesh instead of subscribe`),
  ].join('\n') + '\n')
  assert.throws(() => build(`fn main() { match mesh.subscribe("lab/x").next(1s) { Ok(Some(j)) => print(mesh.publish("lab/" + j.stringify(), Null).isOk())
 _ => print("") } }`), /in main: a value from the mesh chooses the key of a mesh publish without anyone approving it/)
  // the value may come from the mesh, the key is the program's own
  build(`fn main() { match mesh.subscribe("lab/in").next(1s) { Ok(Some(j)) => print(mesh.publish("lab/out", j).isOk())
 _ => print("") } }`)
})

test('mesh taint is request taint too: not the URL of a fetch, not a file path', () => {
  assert.throws(() => build(`fn main() { let u = mesh.ask("helper", "where?").unwrap()\n print(fetch(u).isOk()) }`), /in main: a value from the mesh chooses the URL of fetch without anyone approving it/)
  assert.throws(() => build(`fn main() { match mesh.subscribe("files").next(1s) { Ok(Some(j)) => print(readFile(j.stringify()).isOk())\n _ => print("") } }`), /in main: a value from the mesh chooses a file path without anyone approving it/)
  assert.throws(() => build(`fn main() { print(writeFile(mesh.peers().unwrap()[0].id, "x").isOk()) }`), /in main: a value from the mesh chooses a file path without anyone approving it/)
  // cleaned the way a request is: encodeUri for a URL part; the answer as file contents is fine
  build(`fn main() { let q = mesh.ask("helper", "what?").unwrap()\n print(fetch("https://example.com/s?q={encodeUri(q)}").isOk())\n print(writeFile("answer.txt", q).isOk()) }`)
})

test('B6: a server reaches the mesh only with the mesh grant (no crash without it)', () => {
  const srv = (grants: string) => `server Api grants [${grants}] {\n  get "/peers" (req) => "{mesh.peers().unwrap().len}"\n}\n`
  assert.throws(() => build(srv('net.listen(8080)')), (e: Error) => /the handler of GET \/peers needs 'mesh', which server 'Api' does not grant/.test(e.message) && /join the LAN mesh/.test(e.message) && !/Cannot read properties/.test(e.message))
  build(srv('net.listen(8080), mesh'))
})

test('ServeGate: repeats dropped, hops past the cap refused in tiny\'s words, a global unsigned bucket, per-sender buckets, in-flight cap', async () => {
  const { ServeGate } = await import('../src/mesh-host.ts')
  let t = 0
  const g = new ServeGate(() => t)
  assert.equal(g.admit('a', 't1', 1), null)
  assert.equal(g.admit('a', 't1', 1), 'drop')
  assert.match(g.admit('a', 't2', 2)!, /^mesh hop limit reached \(hop 2 > TINY_MESH_MAX_HOPS 1\)/)
  // the per-sender burst is 5: t1 took one, t2 (refused for its hops) took none
  for (const turn of ['t3', 't4', 't5']) { assert.equal(g.admit('a', turn, 1), null); g.done() }
  g.done()
  // the global unsigned burst (5) is shared: fresh ids do not get fresh capacity
  assert.equal(g.admit('b', 'x1', 1), null); g.done()
  assert.match(g.admit('c', 'x2', 1)!, /rate limited: this agent takes at most 30 unsigned asks a minute/)
  t += 60_000
  const g2 = new ServeGate(() => t, { unsignedBurst: 100, perPeerBurst: 100, inFlight: 2 })
  assert.equal(g2.admit('a', '1', 1), null); assert.equal(g2.admit('a', '2', 1), null)
  assert.match(g2.admit('a', '3', 1)!, /busy: 2 asks/)
})

const SERVER = `fn main() {
  match mesh.serveOpen("helper") {
    Ok(s) => {
      for i in 0..2 {
        match s.next(2s) {
          Ok(Some(a)) => if a.text == "no" { s.refuse(a, "I don't do that").unwrap() } else { s.reply(a, "HELPER: " + a.text.upper() + " (from {a.from}, hop {a.hop})").unwrap() }
          Ok(None) => print("none")
          Err(e) => print(e)
        }
      }
      print("served")
    }
    Err(e) => print(e)
  }
}`

test('serveOpen: a peer asks the Tin agent and gets its answer, or its refusal', async () => {
  const f = new MemFabric()
  const done = run(SERVER, { mesh: memMesh(f), env: (n) => (n === 'TIN_MESH_TRUSTED' ? '1' : undefined) })
  while (!f.agents.has('helper')) await new Promise((r) => setTimeout(r, 5))
  const helper = f.agents.get('helper')!
  assert.equal(await helper.answer('hello', 'tiny-mini', 1), 'HELPER: HELLO (from tiny-mini, hop 1)')
  await assert.rejects(helper.answer('no', 'tiny-mini', 1), /mesh: helper: I don't do that/)
  assert.equal(await done, 'served\n')
})

test('serveOpen needs a vouched network, and an open agent may not relay', async () => {
  assert.match(await run(SERVER, { mesh: memMesh() }), /^mesh: serveOpen answers unsigned asks from anyone on the network; run with TIN_MESH_TRUSTED=1/)
  const out = await run(`fn main() {
  let s = mesh.serveOpen("relay").unwrap()
  match mesh.ask("helper", "hi") { Ok(_) => print("?")
    Err(e) => print(e) }
  match mesh.publish("lab/x", Null) { Ok(_) => print("?")
    Err(e) => print(e) }
}`, { mesh: memMesh(fabric()), env: (n) => (n === 'TIN_MESH_TRUSTED' ? '1' : undefined) })
  assert.equal(out, 'mesh: this program answers unsigned asks (serveOpen), so it may not ask or publish on the mesh itself\n'.repeat(2))
})

test('an incoming ask is mesh taint; serving shows as mesh.serve in caps', () => {
  assert.throws(() => build(`fn main() { let s = mesh.serveOpen("h").unwrap()\n match s.next(1s) { Ok(Some(a)) => print(fetch(a.text).isOk())\n _ => print("") } }`), /in main: a value from the mesh chooses the URL of fetch/)
  const r = build(`fn main() { let s = mesh.serveOpen("h").unwrap()\n match s.next(1s) { Ok(Some(a)) => s.reply(a, "ok").unwrap()\n _ => false } }`).capabilities.report()
  assert.ok(r.main?.includes('mesh.serve'), JSON.stringify(r.main))
})

test('an ask nobody answers is refused after TIN_MESH_ANSWER_MS and frees its slot (no permanent busy)', async () => {
  process.env.TIN_MESH_ANSWER_MS = '60'
  try {
    const f = new MemFabric()
    const m = memMesh(f)
    await m.serve!('slowpoke', true)
    const agent = f.agents.get('slowpoke')!
    const four = [1, 2, 3, 4].map((i) => agent.answer(`q${i}`, `p${i}`, 1))
    for (const p of four) await assert.rejects(p, /mesh: slowpoke: no answer within 60 ms/)
    // the slots are free again: the next ask is admitted (it expires the same way, rather than "busy")
    await assert.rejects(agent.answer('q5', 'p5', 1), /no answer within 60 ms/)
  } finally {
    delete process.env.TIN_MESH_ANSWER_MS
  }
})

test('robots on the mesh: devices, observe, act (robot.move), estop latches; a pose from a model, a tool parameter or a peer is refused', async () => {
  const f = new MemFabric()
  let latched = false
  const moves: unknown[] = []
  f.mount('lab', 'arm1', 'robot_arm', (name, args) => {
    if (name === 'observe') return { names: ['a', 'b'], positions: [0.25, -0.5] }
    if (name === 'estop') { latched = true; return null }
    if (name === 'act') { if (latched) throw new Error('EStopped: e-stop is engaged'); moves.push(args); return { ok: true } }
  })
  const src = `fn main() {
  for d in mesh.devices("lab").unwrap() { print("{d.id} {d.kind}") }
  let o = mesh.observe("lab", "arm1").unwrap()
  let p = o.field("positions").items()
  // a number read out of the device goes through parseFloat, like a number out of a request
  let pose = Obj([("a", Num(parseFloat(p[0].stringify()).unwrap())), ("b", Num(0.1))])
  print(mesh.act("lab", "arm1", pose, 2).unwrap().stringify())
  mesh.estop("lab", "device(*)").unwrap()
  match mesh.act("lab", "arm1", pose, 2) { Ok(_) => print("?")
    Err(e) => print(e) }
}`
  assert.equal(await run(src, { mesh: memMesh(f) }), 'arm1 robot_arm\n{"ok":true}\nEStopped: e-stop is engaged\n')
  assert.deepEqual(moves, [{ action: { a: 0.25, b: 0.1 }, steps: 2 }])
  assert.ok(build(src).capabilities.report().main?.includes('robot.move'))
  // a model's reply, a tool's parameter, a peer's Json: none may become the action
  const agent = 'agent Planner { model: "mock" }\n'
  assert.throws(() => build(agent + `fn main() { print(mesh.act("lab", "arm1", parseJson(Planner.ask("pose?")).unwrap(), 1).isOk()) }`), /in main: a value from a model's reply moves a robot outside arm.ask and arm.drive/)
  assert.throws(() => build(`/// move\ntool fn mv(pose: string): bool => mesh.act("lab", "arm1", parseJson(pose).unwrap(), 1).isOk()\nagent A { model: "mock"\n tools: [mv] }\nfn main() { print(A.ask("x")) }`), /tool 'mv' lets the model choose a robot pose outside arm.ask and arm.drive/)
  assert.throws(() => build(`fn main() { let o = mesh.observe("lab", "arm2").unwrap()\n print(mesh.act("lab", "arm1", o.field("positions"), 1).isOk()) }`), /in main: a value from the mesh chooses a robot pose outside arm.ask and arm.drive/)
})

test('ServeGate: signed asks skip the shared unsigned bucket; the operator can raise the limits', async () => {
  const { ServeGate } = await import('../src/mesh-host.ts')
  const g = new ServeGate(() => 0, { inFlight: 100 })
  for (let i = 0; i < 5; i++) assert.equal(g.admit(`u${i}`, 't', 1), null)
  assert.match(g.admit('u9', 't', 1)!, /unsigned asks a minute/)
  assert.equal(g.admit('mini', 's1', 1, false, true), null) // a signed sender still has its own 5
  process.env.TIN_MESH_UNSIGNED_PER_MIN = '600'
  try {
    const g2 = new ServeGate(() => 0, { inFlight: 100 })
    for (let i = 0; i < 50; i++) assert.equal(g2.admit(`u${i}`, 't', 1), null, String(i))
  } finally {
    delete process.env.TIN_MESH_UNSIGNED_PER_MIN
  }
})
