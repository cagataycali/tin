// What the tests of native std/mesh share: how a program is built and run where it can reach nothing but this test, and
// a scripted peer.
//
// ISOLATION: real agents and robots may be on this machine's mesh. Every session has multicast scouting and gossip off
// and listens and connects on 127.0.0.1 only, with its own HOME; on macOS the programs also run in a sandbox that
// allows no network but loopback. A program sends nothing before peers() lists exactly what the test started.
import assert from 'node:assert/strict'
import { spawn, spawnSync } from 'node:child_process'
import { mkdtempSync, writeFileSync } from 'node:fs'
import { createServer } from 'node:net'
import { homedir, tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { findMbedtls, findZenoh, nativeAvailable } from '../src/native.ts'
import { loadDialtone } from '../src/mesh-zenoh.ts'

export const root = join(dirname(fileURLToPath(import.meta.url)), '..')
export const tin = join(root, 'bin/tin')
export const dir = mkdtempSync(join(tmpdir(), 'tin-mesh-native-'))
const dialtoneDir = join(homedir(), '.tin/mesh')
export const skip = !nativeAvailable() ? 'wasm2c (wabt) is not installed' : !findZenoh() ? 'zenoh-c is not installed (sh scripts/install-native.sh zenoh)' : !findMbedtls() ? 'Mbed TLS is not installed (sh scripts/install-native.sh tls)' : false
const dialtone = skip ? undefined : await loadDialtone()
export const skipPeer = skip || (!dialtone ? '@diskette/dialtone is not in ~/.tin/mesh' : false)

const LOOPBACK_ONLY = '(version 1)(allow default)(deny network*)(allow network-bind (local ip "localhost:*"))(allow network-inbound (local ip "localhost:*"))(allow network-outbound (remote ip "localhost:*"))'

export const freePort = () => new Promise<number>((done) => {
  const s = createServer().listen(0, '127.0.0.1', () => { const p = (s.address() as { port: number }).port; s.close(() => done(p)) })
})
export const home = () => mkdtempSync(join(dir, 'home-'))

/** The whole environment of a mesh program: nothing inherited, so no identity, endpoint or key of this machine. */
export const isolated = (listen: number, connect?: number, extra: Record<string, string> = {}): Record<string, string> => ({
  PATH: `${dirname(process.execPath)}:/usr/bin:/bin`,
  HOME: home(),
  TIN_MESH_SCOUTING: 'off',
  TIN_MESH_LISTEN: `tcp/127.0.0.1:${listen}`,
  ...(connect ? { TIN_MESH_CONNECT: `tcp/127.0.0.1:${connect}` } : {}),
  TIN_MESH_DISCOVER_MS: '7000',
  TIN_MESH_DIALTONE: dialtoneDir,
  ...extra,
})

export function start(cmd: string, args: string[], env: Record<string, string>) {
  const boxed = process.platform === 'darwin'
  const child = spawn(boxed ? '/usr/bin/sandbox-exec' : cmd, boxed ? ['-p', LOOPBACK_ONLY, cmd, ...args] : args, { env, cwd: dir, stdio: ['ignore', 'pipe', 'pipe'] })
  const got = { out: '', err: '', status: null as number | null }
  child.stdout.on('data', (d) => (got.out += d))
  child.stderr.on('data', (d) => (got.err += d))
  const kill = setTimeout(() => child.kill('SIGKILL'), 90_000)
  const done = new Promise<typeof got>((resolve) => child.on('close', (status) => { clearTimeout(kill); got.status = status; resolve(got) }))
  return { child, got, done }
}
export const native = (exe: string, env: Record<string, string>) => start(exe, [], env)
export const tinRun = (file: string, env: Record<string, string>) => start(process.execPath, [join(root, 'bin/tin'), 'run', '--no-env-file', file], env)

export const source = (name: string, text: string) => {
  const f = join(dir, name + '.tin')
  writeFileSync(f, 'import "std/mesh"\n' + text)
  return f
}
const built = new Map<string, string>()
export function build(name: string, text: string): string {
  let exe = built.get(name)
  if (exe) return exe
  const f = source(name, text)
  exe = join(dir, name)
  const r = spawnSync(tin, ['build', f, '--native', '-o', exe], { encoding: 'utf8' })
  assert.equal(r.status, 0, r.stderr)
  built.set(name, exe)
  return exe
}

// ── a scripted peer, in this process ────────────────────────────────────────

export async function fakePeer() {
  const port = await freePort()
  const z: any = dialtone
  const session = await z.Session.open(z.Config.fromJson5(JSON.stringify({ mode: 'peer', scouting: { multicast: { enabled: false }, gossip: { enabled: false } }, listen: { endpoints: [`tcp/127.0.0.1:${port}`] } })))
  const heard: { key: string; value: any; raw: string; qos: unknown[] }[] = []
  const subs: any[] = []
  let on: (key: string, value: any) => void = () => {}
  // a chunk that starts with @ matches only when it is written out
  for (const k of ['tiny/**', 'devduck/**', 'strands/**', 'strands/*/@estop', 'lab/**']) {
    const sub = await session.declareSubscriber(k)
    subs.push(sub)
    ;(async () => {
      try {
        for await (const x of sub.receive()) {
          const key = String(x.keyExpr)
          if (beats.has(key)) continue // our own
          const raw = Buffer.from(x.payload.toBytes()).toString()
          let value: any
          try { value = JSON.parse(raw) } catch { continue }
          heard.push({ key, value, raw, qos: [x.priority, x.express, x.congestionControl] })
          on(key, value)
        }
      } catch {}
    })()
  }
  const beats = new Map<string, string>()
  const timer = setInterval(() => { for (const [k, v] of beats) session.put(k, v) }, 200)
  return {
    port,
    heard,
    session,
    put: (key: string, v: unknown, how?: object) => session.put(key, typeof v === 'string' || Buffer.isBuffer(v) ? v : JSON.stringify(v), how),
    /** a presence heartbeat, repeated */
    beat: (id: string, more: object = {}, ns = 'tiny') => beats.set(`${ns}/presence/${id}`, JSON.stringify({ instance_id: id, ...more })),
    rawBeat: (key: string, text: string) => beats.set(key, text),
    on: (f: typeof on) => (on = f),
    async close() {
      clearInterval(timer)
      for (const s of subs) s.undeclare()
      await session.close()
    },
  }
}
