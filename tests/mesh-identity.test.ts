// Mesh identities (M3): Tin's CA and certificates are strands-robots' format, signatures are strands' canonical JSON,
// and a served agent answers only signed, fresh asks from ids their signer owns (docs/design/mesh.md §4).
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { mkdtempSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { makeCa, issue } from '../src/mesh-pki.ts'
import { canonical, loadIdentity, Freshness, Unverified } from '../src/mesh-identity.ts'
import { zenohMesh } from '../src/mesh-zenoh.ts'
import { keyMatches } from '../src/mesh-host.ts'

const hasSsl = spawnSync('openssl', ['version']).status === 0
const dir = mkdtempSync(join(tmpdir(), 'tin-mesh-pki-'))
const pki = hasSsl ? (() => {
  makeCa(join(dir, 'ca'))
  issue(join(dir, 'ca'), 'mini', join(dir, 'mini'))
  issue(join(dir, 'ca'), 'book', join(dir, 'book'), ['arm-*'])
  issue(join(dir, 'ca'), 'lab', join(dir, 'lab'))
  issue(join(dir, 'ca'), 'lab-arm', join(dir, 'lab-arm'))
  makeCa(join(dir, 'other-ca'))
  issue(join(dir, 'other-ca'), 'stranger', join(dir, 'stranger'))
  return { mini: loadIdentity(join(dir, 'mini')), book: loadIdentity(join(dir, 'book')), stranger: loadIdentity(join(dir, 'stranger')), lab: loadIdentity(join(dir, 'lab')), labArm: loadIdentity(join(dir, 'lab-arm')) }
})() : undefined

test('canonical JSON is Python json.dumps(sort_keys=True, separators=(",", ":")) and leaves sig out', () => {
  assert.equal(canonical({ b: 1, a: [true, null, 'é'], sig: { x: 1 }, c: { z: 1.5, y: 'x' } }), '{"a":[true,null,"\\u00e9"],"b":1,"c":{"y":"x","z":1.5}}')
})

test('a CA, certificates (CN, strands-serves SANs), seal and verify', { skip: !hasSsl && 'openssl is not installed' }, () => {
  const { mini, book, stranger } = pki!
  assert.equal(mini.name, 'mini'); assert.deepEqual(mini.serves, [])
  assert.deepEqual(book.serves, ['arm-*'])
  const env = mini.seal({ sender_id: 'tin-mini-000001', turn_id: 'abcd0123', command: 'hi', hop: 1, timestamp: 1 })
  assert.equal(book.verify(env).name, 'mini')
  assert.throws(() => book.verify({ ...env, command: 'rm -rf' }), /signature by "mini" does not hold/)
  assert.throws(() => book.verify({ sender_id: 'x' }), /not signed/)
  assert.throws(() => book.verify(stranger.seal({ a: 1 })), /stranger was not issued by this mesh's CA/)
})

test('Freshness: off the clock, a repeat, then fine after a new turn', () => {
  let now = 1_000_000
  const f = new Freshness(() => now)
  f.admit('mini|tin-mini-1|t1', now / 1000)
  assert.throws(() => f.admit('mini|tin-mini-1|t1', now / 1000), (e: Error) => e instanceof Unverified && /already answered/.test(e.message))
  assert.throws(() => f.admit('mini|tin-mini-1|t2', now / 1000 - 31), /31.0 s off this machine's clock/)
  f.admit('mini|tin-mini-1|t2', now / 1000 + 29)
})

/** A shared fake Zenoh (same as tests/mesh-zenoh.test.ts, kept small). */
function fakeZenoh() {
  const subs: { key: string; push: (s: any) => void }[] = []
  const puts: { key: string; value: any }[] = []
  const deliver = (key: string, text: string) => { for (const s of subs) if (keyMatches(s.key, key)) s.push({ keyExpr: key, payload: { toBytes: () => Buffer.from(text) } }) }
  const z = {
    Config: { fromJson5: (t: string) => JSON.parse(t) },
    Session: { open: async () => ({
      declareSubscriber: async (key: string) => {
        const q: any[] = []; let wake: (() => void) | null = null
        subs.push({ key, push: (s) => { q.push(s); wake?.() } })
        return { receive: () => ({ async *[Symbol.asyncIterator]() { for (;;) { while (q.length) yield q.shift(); await new Promise<void>((r) => (wake = r)) } } }) }
      },
      put: async (key: string, text: string) => { puts.push({ key, value: JSON.parse(text) }); deliver(key, text) },
    }) },
  }
  return { z, puts, deliver }
}

test('signed serving end to end: a signed ask is answered with a signed reply; unsigned, foreign-CA, replayed and borrowed ids are refused', { skip: !hasSsl && 'openssl is not installed' }, async () => {
  const { mini, book, stranger } = pki!
  const f = fakeZenoh()
  const server = zenohMesh({ identity: book, load: async () => f.z })
  const client = zenohMesh({ identity: mini, discoverMs: 0, load: async () => f.z })
  assert.match(server.id, /^tin-book\.[0-9a-f]{6}$/)
  assert.match(client.id, /^tin-mini\.[0-9a-f]{6}$/)
  const h = await server.serve!('helper', false)
  const answering = (async () => { for (;;) { const a = await server.take!(h, 2000); if (!a) return; const ask = JSON.parse(a); if (ask.text === 'second') await new Promise((r) => setTimeout(r, 60)); await server.answer!(h, ask.turn, `signed by ${ask.by}: ${ask.text}`, true) } })()
  assert.equal(await client.ask(server.id, 'hello', 2000), 'signed by mini: hello')
  // every reply the server sent is signed by book
  const replies = f.puts.filter((p) => p.key.startsWith(`tiny/response/${client.id}/`))
  assert.ok(replies.length >= 3 && replies.every((r) => book.verify(r.value).name === 'book'))
  const errorFor = async (cmd: any) => {
    f.deliver(`tiny/cmd/${server.id}`, JSON.stringify(cmd))
    await new Promise((r) => setTimeout(r, 10))
    return f.puts.filter((p) => p.key === `tiny/response/${cmd.sender_id}/${cmd.turn_id}` && p.value.type === 'error').map((p) => p.value.error)[0]
  }
  const base = (turn: string, sender = client.id) => ({ sender_id: sender, turn_id: turn, command: 'x', hop: 1, timestamp: Date.now() / 1000 })
  assert.match(await errorFor(base('aa000001')), /^Unverified: the envelope is not signed/)
  assert.match(await errorFor(stranger.seal(base('aa000002', 'tin-stranger-000001'))), /^Unverified: stranger was not issued by this mesh's CA/)
  const signed = mini.seal(base('aa000003'))
  f.deliver(`tiny/cmd/${server.id}`, JSON.stringify(signed))
  await new Promise((r) => setTimeout(r, 10))
  // the same signed envelope again: ServeGate drops the exact repeat silently; with a new turn but an old time, Freshness refuses
  assert.match(await errorFor(mini.seal({ ...base('aa000004'), timestamp: Date.now() / 1000 - 60 })), /off this machine's clock/)
  assert.match(await errorFor(mini.seal(base('aa000005', 'tin-book.ffffff'))), /^Unverified: mini signed an ask for tin-book.ffffff, which is not its own/)
  // B8: a cert name is a whole segment before the dot: `lab` cannot speak for `lab-arm`, nor for an unsigned-style id
  const { lab } = pki!
  assert.match(await errorFor(lab.seal(base('aa000006', 'tin-lab-arm.123456'))), /^Unverified: lab signed an ask for tin-lab-arm.123456, which is not its own/)
  assert.match(await errorFor(lab.seal(base('aa000007', 'tin-lab-123456'))), /^Unverified: lab signed an ask for tin-lab-123456, which is not its own/)
  // and its own id is fine: tin-lab.<anything>
  f.deliver(`tiny/cmd/${server.id}`, JSON.stringify(lab.seal(base('aa000008', 'tin-lab.x1'))))
  await new Promise((r) => setTimeout(r, 10))
  assert.ok(f.puts.some((p) => p.key === 'tiny/response/tin-lab.x1/aa000008' && p.value.type === 'ack'))
  // an unsigned forged reply to a signed ask is dropped, the real one wins
  const p = client.ask(server.id, 'second', 2000)
  await new Promise((r) => setTimeout(r, 5))
  const turn = f.puts.filter((x) => x.key === `tiny/cmd/${server.id}`).at(-1)!.value.turn_id
  f.deliver(`tiny/response/${client.id}/${turn}`, JSON.stringify({ type: 'turn_end', responder_id: server.id, turn_id: turn, result: 'FORGED' }))
  assert.equal(await p, 'signed by mini: second')
  assert.ok(client.stats.foreign >= 1)
  server.close(); client.close()
  void answering
})

test('serve() without an identity says how to get one', async () => {
  const m = zenohMesh({ identity: null, load: async () => fakeZenoh().z })
  await assert.rejects(m.serve!('h', false), /no mesh identity: make one with `tin mesh cert NAME`/)
})

test('floats are hashed as Python writes them, and a verify reads numbers as their text said', async () => {
  const { pyFloat, parseKeepNumbers } = await import('../src/mesh-identity.ts')
  for (const [x, py] of [[1, '1.0'], [0.5, '0.5'], [1e-7, '1e-07'], [1.5e16, '1.5e+16'], [123456789.125, '123456789.125'], [0.0001, '0.0001'], [-2.5e-5, '-2.5e-05'], [1e16, '1e+16'], [0, '0.0']] as const) assert.equal(pyFloat(x), py, String(x))
  assert.equal(canonical(parseKeepNumbers('{"t":1.0,"seq":1,"q":[1e-7,2.50]}') as any), '{"q":[1e-07,2.5],"seq":1,"t":1.0}')
})

test('signed asks are rate-limited per certificate, not per id (one cert minting ids gets no fresh capacity)', { skip: !hasSsl && 'openssl is not installed' }, async () => {
  const { mini, book } = pki!
  const f = fakeZenoh()
  const server = zenohMesh({ identity: book, load: async () => f.z })
  await server.serve!('limited', false)
  const ask = (i: number) => f.deliver(`tiny/cmd/${server.id}`, JSON.stringify(mini.seal({ sender_id: `tin-mini.id${i}`, turn_id: `bb${String(i).padStart(6, '0')}`, command: 'x', hop: 1, timestamp: Date.now() / 1000 })))
  for (let i = 0; i < 12; i++) ask(i)
  await new Promise((r) => setTimeout(r, 30))
  const kinds = (i: number) => f.puts.filter((p) => p.key === `tiny/response/tin-mini.id${i}/bb${String(i).padStart(6, '0')}`).map((p) => p.value.type === 'error' ? p.value.error : p.value.type)
  // per-cert burst 5, in-flight 4: four acked, then busy or rate limited, never fresh capacity per new id
  const acked = [...Array(12).keys()].filter((i) => kinds(i).includes('ack')).length
  assert.ok(acked <= 5, `acked ${acked}`)
  assert.ok([...Array(12).keys()].some((i) => kinds(i).some((k) => /rate limited: at most 20 asks a minute from mini/.test(k))), JSON.stringify([...Array(12).keys()].map(kinds)))
  server.close()
})
