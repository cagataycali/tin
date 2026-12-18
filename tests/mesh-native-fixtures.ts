// What the two device tests of std/mesh share (mesh-native-devices*.test.ts): a scripted strands device mesh on
// loopback, the program that reads and moves it, and one mesh CA.
//
// A device is listed by its liveliness token, and dialtone undeclares a token when its JavaScript object is garbage
// collected: the tokens are held until close(). (Dropped, the list was empty whenever the collector had run, while the
// queryable, which close() holds, still answered.) devices() collects on purpose, so a token nobody holds fails here.
import { spawnSync } from 'node:child_process'
import { join } from 'node:path'
import v8 from 'node:v8'
import vm from 'node:vm'
import { loadIdentity, type Identity } from '../src/mesh-identity.ts'
import { issue, makeCa } from '../src/mesh-pki.ts'
import { build, dir, fakePeer, freePort, isolated, native, skipPeer, source, start, tinRun } from './mesh-native-helpers.ts'

type Host = 'native' | 'tin run'
export const HOSTS: Host[] = ['native', 'tin run']
export const skip = skipPeer || (spawnSync('openssl', ['version']).status !== 0 ? 'openssl is not installed' : false)
export const run = (who: Host, name: string, text: string, env: Record<string, string>): ReturnType<typeof start> => (who === 'native' ? native(build(name, text), env) : tinRun(source(name, text), env))

// one mesh CA with robot (serves arm*), alice and bob; another CA with its own alice
export const pki = (() => {
  if (skip) return undefined
  const at = (n: string) => join(dir, 'pki', n)
  makeCa(at('ca'))
  makeCa(at('other-ca'), 'other-ca')
  issue(at('ca'), 'robot', at('robot'), ['arm*'])
  issue(at('ca'), 'alice', at('alice'))
  issue(at('ca'), 'bob', at('bob'))
  issue(at('other-ca'), 'alice', at('stranger'))
  return { at, load: (n: string) => loadIdentity(at(n)) }
})()
export const as = (name: string) => ({ TIN_MESH_IDENTITY: pki!.at(name) })

export const robotEnv = async (port: number, extra: Record<string, string> = {}) => isolated(await freePort(), undefined, { TIN_MESH_STRANDS_CONNECT: `tcp/127.0.0.1:${port}`, ...extra })

const f64 = (...xs: number[]) => { const b = Buffer.alloc(xs.length * 8); xs.forEach((x, i) => b.writeDoubleLE(x, i * 8)); return b.toString('base64') }

/** A garbage collection now. dialtone undeclares what nobody holds when its object is collected: the device is gone. */
async function collect() {
  v8.setFlagsFromString('--expose-gc')
  const gc = vm.runInNewContext('gc') as () => void
  for (let i = 0; i < 3; i++) {
    gc()
    await new Promise((r) => setTimeout(r, 50))
  }
}

/** Scripted strands devices in `tenant`: arm1 answers well after forged replies, arm2 is odd, ghost has no manifest, mute never answers. */
export async function devices(tenant: string, signer?: { name: string; seals: (name: string) => Identity }) {
  const f = await fakePeer()
  const s = f.session
  const asked: { key: string; request: any; raw: string }[] = []
  const tokens: { undeclare(): void }[] = []
  const present = async (key: string) => tokens.push(await s.liveliness().declareToken(key))
  for (const id of ['arm1', 'arm2', 'ghost', 'mute']) await present(`strands/${tenant}/@presence/${id}`)
  // declared last, in a tenant of its own that nothing here answers: a program that sees it is connected and can see
  // the four above (ROBOTS waits for it)
  await present(`strands/${tenant}-ready/@presence/probe`)
  const q = await s.declareQueryable(`strands/${tenant}/**`)
  ;(async () => {
    try {
      for await (const query of q.receive()) {
        const key = String(query.keyExpr)
        const [, , device, what, name] = key.split('/')
        const raw = query.payload ? Buffer.from(query.payload.toBytes()).toString() : ''
        const request = raw ? JSON.parse(raw) : undefined
        asked.push({ key, request, raw })
        const reply = async (v: any, who = signer?.name) => { await query.reply(key, JSON.stringify(who ? signer!.seals(who).seal(v) : v)) }
        const answer = (result: unknown, more: object = {}) => ({ v: 1, device_id: device, ...(request ? { seq: request.seq } : {}), result, ...more })
        if (device === 'mute' || (device === 'ghost')) continue
        if (what === 'manifest') await reply(answer({ device_type: device === 'arm1' ? 'so101' : 5 }))
        else if (name === 'observe' && device === 'arm1') {
          await reply(answer({ wrong: 'seq' }, { seq: request.seq + 1 }))
          await reply(answer({ wrong: 'device' }, { device_id: 'arm2' }))
          await reply(answer({ wrong: 'version' }, { v: 2 }))
          if (signer) {
            await query.reply(key, JSON.stringify(answer({ wrong: 'unsigned' })))
            await reply(answer({ wrong: 'serves nothing' }), 'alice')
            await reply(answer({ wrong: 'another CA' }), 'stranger')
          }
          await reply(answer({ joints: ['a', 'b'], positions: { __nd__: ['<f8', [2], f64(0.5, -1.25)] }, grid: { __nd__: ['<f8', [2, 2], f64(1, 2, 3, 1e-7)] }, big: 1e21, '2': 'two', '1': 'one' }))
        } else if (name === 'describe') await reply({ v: 1, device_id: device, seq: request.seq, kind: 'error', error: { type: 'ValueError', message: `no ${device} to describe` } })
        else if (name === 'act') await reply(answer({ got: request.args, nested: [1.5, null, true] }))
        else if (name === 'observe') await query.replyErr('busy')
      }
    } catch {}
  })()
  // so that something nobody holds fails here every time, not only when the collector happens to run
  await collect()
  return { ...f, asked, async close() { q.undeclare(); for (const t of tokens) t.undeclare(); await f.close() } }
}

export const ROBOTS = `fn show(r: Result<Json, string>) {
  match r { Ok(j) => print(j.stringify())
    Err(e) => print(e) }
}
/// An opening session waits at most 500 ms (zenoh's scouting delay) for the endpoint it was given, so on a loaded machine
/// the first call can come before the peer: wait until it is there (the probe's tenant is its own, so waiting asks the
/// scripted devices nothing).
fn connected(t: string) {
  for _ in 0..200 {
    match mesh.devices(t + "-ready") { Ok(ds) => if ds.len > 0 { return }
      Err(_) => {} }
    sleep(100ms)
  }
}
fn main() {
  let t = env("T")
  connected(t)
  match mesh.devices(t) { Ok(ds) => for d in ds { print("device {d.id} [{d.kind}]") }
    Err(e) => print(e) }
  show(mesh.observe(t, "arm1"))
  show(mesh.describe(t, "arm1"))
  show(mesh.act(t, "arm1", Obj([("shoulder", Num(0.25)), ("grip", Num(1.0)), ("note", Str("é"))]), 3))
  show(mesh.observe(t, "arm2"))
  show(mesh.observe(t, "mute"))
  show(mesh.observe(t, "a/b"))
  show(mesh.observe("a b", "arm1"))
  match mesh.devices("a/b") { Ok(_) => print("?")
    Err(e) => print(e) }
}`
