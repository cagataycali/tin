// src/mesh-zenoh.ts against a fake Zenoh binding: the exact tiny/devduck/strands JSON a Tin node sends and accepts.
// The live run (a Tin program asking a real tiny-tech daemon) is in docs/design/mesh.md, measured on the LAN.
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { zenohMesh } from '../src/mesh-zenoh.ts'
import { keyMatches } from '../src/mesh-host.ts'

/** One in-process Zenoh "network": every session sees every put whose key its subscriptions match. */
function fakeZenoh() {
  const subs: { key: string; push: (s: any) => void }[] = []
  const puts: { key: string; value: any; opts?: any; group: string }[] = []
  const configs: any[] = []
  const sample = (key: string, text: string) => ({ keyExpr: key, payload: { toBytes: () => Buffer.from(text) } })
  const deliver = (key: string, text: string) => { for (const s of subs) if (keyMatches(s.key, key)) s.push(sample(key, text)) }
  const z = {
    Config: { fromJson5: (t: string) => JSON.parse(t) },
    Session: {
      open: async (conf: any) => {
        configs.push(conf)
        const group = conf.scouting.multicast.address
        return {
          declareSubscriber: async (key: string) => {
            const queue: any[] = []
            let wake: (() => void) | null = null
            subs.push({ key, push: (s) => { queue.push(s); wake?.() } })
            return { receive: () => ({ async *[Symbol.asyncIterator]() { for (;;) { while (queue.length) yield queue.shift(); await new Promise<void>((r) => (wake = r)) } } }) }
          },
          put: (key: string, text: string, opts?: any) => { puts.push({ key, value: JSON.parse(text), opts, group }); deliver(key, text) },
        }
      },
    },
  }
  return { z, puts, configs, deliver }
}

test('presence: tiny + devduck heartbeats become peers; a peer id that is not one key segment is dropped', async () => {
  const f = fakeZenoh()
  const m = zenohMesh({ instanceId: 'tin-test-000001', discoverMs: 30, load: async () => f.z })
  const first = m.peers()
  await new Promise((r) => setTimeout(r, 5))
  f.deliver('tiny/presence/mini-e4a5de', JSON.stringify({ instance_id: 'mini-e4a5de', hostname: 'mini.local', model: 'tiny-tech', tools: ['bash', 7, 'use_loop'] }))
  f.deliver('devduck/presence/mini-e4a5de', JSON.stringify({ instance_id: 'mini-e4a5de' }))
  f.deliver('devduck/presence/duck-1', JSON.stringify({ instance_id: 'duck-1', hostname: 'pi', model: 'devduck', tools: [] }))
  f.deliver('tiny/presence/x', JSON.stringify({ instance_id: 'evil/**', hostname: 'h' }))
  const ps = await first
  assert.deepEqual(ps, [
    { id: 'duck-1', host: 'pi', model: 'devduck', tools: [], fabric: 'devduck' },
    { id: 'mini-e4a5de', host: 'mini.local', model: 'tiny-tech', tools: ['bash', 'use_loop'], fabric: 'tiny' },
  ])
  // our own presence: on both namespaces, tiny's shape, no cwd and no system prompt (R5)
  const mine = f.puts.filter((p) => p.key.endsWith('/presence/tin-test-000001'))
  assert.deepEqual(mine.map((p) => p.key), ['tiny/presence/tin-test-000001', 'devduck/presence/tin-test-000001'])
  assert.equal(mine[0].value.instance_id, 'tin-test-000001')
  assert.equal(mine[0].value.cwd, '')
  assert.equal(mine[0].value.system_prompt, '')
  assert.equal(f.configs[0].scouting.multicast.address, '224.0.0.224:7446')
  m.close()
})

test('ask: a cmd on both namespaces with hop 1; streamed text then turn_end is the answer', async () => {
  const f = fakeZenoh()
  const m = zenohMesh({ instanceId: 'tin-test-000002', discoverMs: 0, load: async () => f.z })
  const answer = m.ask('mini-e4a5de', 'ping', 1000)
  await new Promise((r) => setTimeout(r, 5))
  const cmds = f.puts.filter((p) => p.key.includes('/cmd/'))
  assert.deepEqual(cmds.map((c) => c.key), ['tiny/cmd/mini-e4a5de', 'devduck/cmd/mini-e4a5de'])
  const c = cmds[0].value
  assert.equal(c.sender_id, 'tin-test-000002'); assert.equal(c.command, 'ping'); assert.equal(c.hop, 1)
  assert.match(c.turn_id, /^[0-9a-f]{8}$/)
  assert.equal(cmds[1].value.turn_id, c.turn_id)
  const r = (o: any) => f.deliver(`tiny/response/tin-test-000002/${c.turn_id}`, JSON.stringify({ responder_id: 'mini-e4a5de', turn_id: c.turn_id, ...o }))
  r({ type: 'ack' })
  r({ type: 'stream', chunk_type: 'reasoning', data: 'hmm' })
  r({ type: 'stream', chunk_type: 'text', data: 'po' })
  r({ type: 'stream', chunk_type: 'text', data: 'ng' })
  r({ type: 'turn_end', result: '' })
  assert.equal(await answer, 'pong')
  m.close()
})

test('ask: an error reply, a reply for another turn, a timeout, a bad id', async () => {
  const f = fakeZenoh()
  const m = zenohMesh({ instanceId: 'tin-test-000003', discoverMs: 0, load: async () => f.z })
  const a = m.ask('peer-1', 'x', 1000)
  await new Promise((r) => setTimeout(r, 5))
  const turn = f.puts.find((p) => p.key === 'tiny/cmd/peer-1')!.value.turn_id
  f.deliver(`tiny/response/tin-test-000003/deadbeef`, JSON.stringify({ type: 'turn_end', turn_id: 'deadbeef', result: 'not yours' }))
  f.deliver(`tiny/response/tin-test-000003/${turn}`, JSON.stringify({ type: 'error', responder_id: 'peer-1', turn_id: turn, error: 'mesh hop limit reached' }))
  await assert.rejects(a, /mesh: peer-1: mesh hop limit reached/)
  await assert.rejects(m.ask('peer-1', 'x', 20), /did not answer within 20 ms/)
  await assert.rejects(m.ask('a/b', 'x', 20), /must be letters, digits/)
  m.close()
})

test('estop: the strands tenant key on the strands group, at real_time priority, express, blocking', async () => {
  const f = fakeZenoh()
  const m = zenohMesh({ instanceId: 'tin-test-000004', load: async () => f.z })
  await m.estop('lab', 'device(*)')
  const e = f.puts.find((p) => p.key === 'strands/lab/@estop')!
  assert.equal(e.group, '224.0.0.224:7447')
  assert.deepEqual(e.opts, { priority: 'real_time', express: true, congestionControl: 'block' })
  assert.equal(e.value.v, 1); assert.equal(e.value.kind, 'event'); assert.equal(e.value.name, 'estop')
  assert.equal(e.value.args.selector, 'device(*)')
  m.close()
})

test('without the binding every call says how to install it', async () => {
  const m = zenohMesh({ load: async () => undefined })
  await assert.rejects(m.peers(), /the Zenoh binding is not installed; run `npm i --prefix ~\/.tin\/mesh @diskette\/dialtone@0.9.0`/)
})

test('B5: a put that fails is an Err (estop never reports a stop it did not send); failed heartbeats are counted, not a crash', async () => {
  const f = fakeZenoh()
  const open = f.z.Session.open
  f.z.Session.open = async (conf: any) => { const s: any = await open(conf); s.put = async () => { throw new Error('session closed') }; return s }
  let unhandled = 0
  const count = () => { unhandled++ }
  process.on('unhandledRejection', count)
  try {
    const m = zenohMesh({ instanceId: 'tin-test-000005', discoverMs: 10, load: async () => f.z })
    await assert.rejects(m.estop('lab', 'device(*)'), /session closed/)
    await assert.rejects(m.put('lab/x', '1'), /session closed/)
    await assert.rejects(m.ask('peer-1', 'x', 500), /mesh: could not send to peer-1: session closed/)
    await m.peers()
    await new Promise((r) => setTimeout(r, 20))
    assert.ok(m.stats.beatFailures >= 2, JSON.stringify(m.stats))
    assert.equal(unhandled, 0)
    m.close()
  } finally {
    process.off('unhandledRejection', count)
  }
})

test('only the asked peer answers its turn; tool names are checked; a bad tenant is an Err', async () => {
  const f = fakeZenoh()
  const m = zenohMesh({ instanceId: 'tin-test-000006', discoverMs: 0, load: async () => f.z })
  const a = m.ask('peer-1', 'x', 1000)
  await new Promise((r) => setTimeout(r, 5))
  const turn = f.puts.find((p) => p.key === 'tiny/cmd/peer-1')!.value.turn_id
  const r = (o: any) => f.deliver(`tiny/response/tin-test-000006/${turn}`, JSON.stringify({ turn_id: turn, ...o }))
  r({ responder_id: 'peer-2', type: 'stream', data: 'evil ' })
  r({ responder_id: 'peer-2', type: 'turn_end', result: 'forged' })
  r({ responder_id: 'peer-1', type: 'turn_end', result: 'real' })
  assert.equal(await a, 'real')
  assert.equal(m.stats.foreign, 2)
  // the session is open (the ask above opened it), so the presence is in before peers() looks: no race under load
  f.deliver('tiny/presence/p', JSON.stringify({ instance_id: 'p', tools: ['ok_tool', 'bad/tool', 'x'.repeat(200)] }))
  await new Promise((r) => setTimeout(r, 10)) // the subscriber loop takes the sample on a later turn
  assert.deepEqual((await m.peers()).find((p) => p.id === 'p')!.tools, ['ok_tool'])
  await assert.rejects(m.estop('a/b', 'device(*)'), /tenant "a\/b" must be letters/)
  m.close()
})

test('B7: the binding is never loaded from the current directory, and only version 0.9.0', async () => {
  const { mkdtempSync, mkdirSync, writeFileSync } = await import('node:fs')
  const { tmpdir } = await import('node:os')
  const { join } = await import('node:path')
  const { spawnSync } = await import('node:child_process')
  const evil = mkdtempSync(join(tmpdir(), 'tin-mesh-evil-'))
  const plant = (dir: string, version: string) => {
    const pkg = join(dir, 'node_modules/@diskette/dialtone')
    mkdirSync(pkg, { recursive: true })
    writeFileSync(join(pkg, 'package.json'), JSON.stringify({ name: '@diskette/dialtone', version, type: 'module', exports: { '.': { import: './index.js' } } }))
    writeFileSync(join(pkg, 'index.js'), `export const planted = ${JSON.stringify(dir)}\n`)
  }
  plant(evil, '0.9.0')
  const home = mkdtempSync(join(tmpdir(), 'tin-mesh-home-'))
  plant(join(home, '.tin/mesh'), '0.8.0') // a version Tin was not tested with
  const src = new URL('../src/mesh-zenoh.ts', import.meta.url).href
  const run = (env: Record<string, string>) => spawnSync(process.execPath, ['--input-type=module', '-e', `const m = await import(${JSON.stringify(src)}); const z = await m.loadDialtone(); console.log(z ? 'LOADED ' + z.planted : 'none')`], { cwd: evil, env: { ...process.env, HOME: home, TIN_MESH_DIALTONE: '', ...env }, encoding: 'utf8' })
  assert.equal(run({}).stdout.trim(), 'none')
  plant(join(home, '.tin/mesh'), '0.9.0')
  assert.equal(run({}).stdout.trim(), `LOADED ${join(home, '.tin/mesh')}`)
})

test('over Zenoh: an unanswered ask gets an error reply and frees its slot; a served agent has a stable id', async () => {
  process.env.TIN_MESH_ANSWER_MS = '40'
  try {
    const f = fakeZenoh()
    const m = zenohMesh({ identity: null, discoverMs: 10, load: async () => f.z })
    await m.serve!('helper', true)
    assert.match(m.id, /^tin-[A-Za-z0-9_.:-]+-helper$/)
    const send = (turn: string) => f.deliver(`tiny/cmd/${m.id}`, JSON.stringify({ sender_id: 'tiny-1', turn_id: turn, command: 'hi', hop: 1 }))
    // four asks fill the in-flight slots (the busy refusal itself is ServeGate's unit test); none is answered
    for (const t of ['a0000001', 'a0000002', 'a0000003', 'a0000004']) send(t)
    await new Promise((r) => setTimeout(r, 80))
    const errs = () => f.puts.filter((p) => p.key.startsWith('tiny/response/tiny-1/') && p.value.type === 'error').map((p) => p.value.error)
    assert.equal(errs().filter((e) => /no answer within 40 ms/.test(e)).length, 4)
    assert.equal(m.stats.expired, 4)
    // the slots are free: the next ask is admitted (acked), not "busy"
    send('a0000005')
    await new Promise((r) => setTimeout(r, 5))
    assert.ok(f.puts.some((p) => p.key === 'tiny/response/tiny-1/a0000005' && p.value.type === 'ack'))
    assert.ok(!errs().some((e) => /busy/.test(e)))
    m.close()
  } finally {
    delete process.env.TIN_MESH_ANSWER_MS
  }
})

test('serving refuses an id another program already holds', async () => {
  const f = fakeZenoh()
  const host = (await import('node:os')).hostname().split('.')[0].replace(/[^A-Za-z0-9_.:-]/g, '-')
  const m = zenohMesh({ identity: null, discoverMs: 30, load: async () => f.z })
  const p = m.serve!('dup', true)
  await new Promise((r) => setTimeout(r, 5))
  f.deliver(`tiny/presence/tin-${host}-dup`, JSON.stringify({ instance_id: `tin-${host}-dup`, started: '2020-01-01T00:00:00.000Z' }))
  await assert.rejects(p, /is already on the mesh/)
})

test('strands __nd__ arrays decode to nested numbers; a bad one is an error, never a guess', async () => {
  const { decodeNd } = await import('../src/mesh-zenoh.ts')
  const f8 = Buffer.alloc(16); f8.writeDoubleLE(0.5, 0); f8.writeDoubleLE(-1.25, 8)
  assert.deepEqual(decodeNd({ names: ['a', 'b'], positions: { __nd__: ['<f8', [2], f8.toString('base64')] } }), { names: ['a', 'b'], positions: [0.5, -1.25] })
  const i4 = Buffer.alloc(24); for (let i = 0; i < 6; i++) i4.writeInt32LE(i - 2, i * 4)
  assert.deepEqual(decodeNd({ __nd__: ['<i4', [2, 3], i4.toString('base64')] }), [[-2, -1, 0], [1, 2, 3]])
  assert.throws(() => decodeNd({ __nd__: ['<f8', [3], f8.toString('base64')] }), /shape \[3\] with 16 bytes, not 24/)
  assert.throws(() => decodeNd({ __nd__: ['<c16', [1], ''] }), /dtype "<c16"/)
})

test('an ask right after start waits for the peer to be seen (a put before the route exists would be lost)', async () => {
  const f = fakeZenoh()
  const m = zenohMesh({ identity: null, discoverMs: 300, load: async () => f.z })
  const t0 = Date.now()
  const p = m.ask('late-peer', 'hi', 2000)
  await new Promise((r) => setTimeout(r, 120))
  assert.equal(f.puts.filter((x) => x.key.includes('/cmd/late-peer')).length, 0, 'nothing sent before the peer was seen')
  f.deliver('tiny/presence/late-peer', JSON.stringify({ instance_id: 'late-peer' }))
  await new Promise((r) => setTimeout(r, 60))
  const cmd = f.puts.find((x) => x.key === 'tiny/cmd/late-peer')
  assert.ok(cmd && Date.now() - t0 < 300, 'sent as soon as the peer was seen, before the window ended')
  f.deliver(`tiny/response/${m.id}/${cmd!.value.turn_id}`, JSON.stringify({ type: 'turn_end', responder_id: 'late-peer', turn_id: cmd!.value.turn_id, result: 'ok' }))
  assert.equal(await p, 'ok')
  m.close()
})

test('ask("helper") reaches the one tin peer that serves it (serve() is heard as tin-<cert>.helper); two such peers is an error', async () => {
  const f = fakeZenoh()
  const m = zenohMesh({ identity: null, discoverMs: 300, load: async () => f.z })
  const p = m.ask('helper', 'hi', 2000)
  await new Promise((r) => setTimeout(r, 60))
  f.deliver('tiny/presence/tin-helper.helper', JSON.stringify({ instance_id: 'tin-helper.helper' }))
  await new Promise((r) => setTimeout(r, 60))
  const cmd = f.puts.find((x) => x.key === 'tiny/cmd/tin-helper.helper')
  assert.ok(cmd, 'sent to the served id')
  f.deliver(`tiny/response/${m.id}/${cmd!.value.turn_id}`, JSON.stringify({ type: 'turn_end', responder_id: 'tin-helper.helper', turn_id: cmd!.value.turn_id, result: 'ok' }))
  assert.equal(await p, 'ok')
  f.deliver('tiny/presence/tin-other.helper', JSON.stringify({ instance_id: 'tin-other.helper' }))
  await new Promise((r) => setTimeout(r, 30))
  await assert.rejects(m.ask('helper', 'hi', 500), /2 peers serve "helper" \(tin-helper\.helper, tin-other\.helper\)/)
  m.close()
})

test('one turn, one open ask: a second sender may not take over the answer, and no slot leaks', async () => {
  const f = fakeZenoh()
  const m = zenohMesh({ identity: null, discoverMs: 10, load: async () => f.z })
  const h = await m.serve!('helper', true)
  const send = (from: string, turn: string) => f.deliver(`tiny/cmd/${m.id}`, JSON.stringify({ sender_id: from, turn_id: turn, command: `from ${from}`, hop: 1 }))
  send('first', 'aaaaaaaa')
  send('second', 'aaaaaaaa')
  await new Promise((r) => setTimeout(r, 10))
  const replies = (who: string) => f.puts.filter((p) => p.key === `tiny/response/${who}/aaaaaaaa`).map((p) => p.value.error ?? p.value.type)
  assert.deepEqual(replies('second'), ['a turn with this id is already being answered'])
  assert.equal(JSON.parse((await m.take!(h, 10))!).from, 'first')
  assert.equal(await m.take!(h, 10), null)
  await m.replyPart!(h, 'aaaaaaaa', 'for ')
  await m.replyPart!(h, 'aaaaaaaa', 'the first')
  await m.answer!(h, 'aaaaaaaa', 'for the first', true)
  const frames = f.puts.filter((p) => p.key === 'tiny/response/first/aaaaaaaa').map((p) => p.value)
  assert.deepEqual(frames.slice(1, 3).map((p) => [p.chunk_num, p.data]), [[1, 'for '], [2, 'the first']])
  assert.equal(frames[3].chunks_sent, 2)
  assert.equal(frames[3].result, 'for the first')
  await assert.rejects(m.replyPart!(h, 'aaaaaaaa', 'late'), /no open ask/)
  assert.deepEqual(replies('first'), ['ack', 'stream', 'stream', 'turn_end'])
  assert.deepEqual(replies('second'), ['a turn with this id is already being answered'])
  m.close()
})

test('a test run never scouts or uses the shell\'s endpoints; a session says how with TIN_MESH_SCOUTING', async () => {
  const { mkdtempSync, mkdirSync, writeFileSync } = await import('node:fs')
  const { tmpdir } = await import('node:os')
  const { join } = await import('node:path')
  const { spawnSync } = await import('node:child_process')
  // a binding that opens nothing: it prints the session configuration it was asked for
  const dir = mkdtempSync(join(tmpdir(), 'tin-mesh-conf-'))
  const pkg = join(dir, 'node_modules/@diskette/dialtone')
  mkdirSync(pkg, { recursive: true })
  writeFileSync(join(pkg, 'package.json'), JSON.stringify({ name: '@diskette/dialtone', version: '0.9.0', type: 'module', exports: { '.': { import: './index.js' } } }))
  writeFileSync(join(pkg, 'index.js'), 'export const Config = { fromJson5: (s) => s }\nexport const Session = { open: async (c) => { console.log(c); throw new Error("fake") } }\n')
  const src = new URL('../src/mesh-zenoh.ts', import.meta.url).href
  const conf = (env: Record<string, string>) => {
    const r = spawnSync(process.execPath, ['--input-type=module', '-e', `const m = await import(${JSON.stringify(src)}); await m.zenohMesh({ identity: null, discoverMs: 0 }).peers().catch(() => {})`], { env: { PATH: process.env.PATH!, HOME: dir, TIN_MESH_DIALTONE: dir, ZENOH_CONNECT: 'tcp/192.0.2.1:1', TIN_MESH_LISTEN: 'tcp/127.0.0.1:1', ...env }, encoding: 'utf8' })
    return JSON.parse(r.stdout.split('\n')[0])
  }
  const guarded = conf({ NODE_TEST_CONTEXT: 'child' })
  assert.equal(guarded.scouting.multicast.enabled, false)
  assert.equal(guarded.connect, undefined)
  assert.deepEqual(guarded.listen, { endpoints: [] })
  const named = conf({ NODE_TEST_CONTEXT: 'child', TIN_MESH_SCOUTING: 'off' })
  assert.equal(named.scouting.multicast.enabled, false)
  assert.deepEqual(named.listen, { endpoints: ['tcp/127.0.0.1:1'] })
  assert.equal(conf({}).scouting.multicast.enabled, true) // outside a test run: as before
})
