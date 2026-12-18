// A native hub catches a ws handler's panic, ends that connection and drops its data, in a process that goes on
// serving everyone else. So a handler's append to a field or an item of that data must not be left half done when a
// later piece panics: the field would keep the string the append had moved out of, and the drop would free it twice
// (the hub died and every client was dropped; review of the integration). Both compilers, plain and with freed memory
// poisoned. Only 127.0.0.1.

import { after, test } from 'node:test'
import assert from 'node:assert/strict'
import { spawn, spawnSync } from 'node:child_process'
import { mkdtempSync, realpathSync, writeFileSync } from 'node:fs'
import { createServer } from 'node:net'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { nativeAvailable } from '../src/native.ts'

const root = join(import.meta.dirname, '..')
const skip = nativeAvailable() ? false : 'wasm2c (wabt) is not installed'
const dir = realpathSync(mkdtempSync(join(tmpdir(), 'tin-ws-append-')))
const nodeTin = join(root, 'bin/tin')
const freePort = () => new Promise<number>((r) => { const s = createServer().listen(0, '127.0.0.1', () => { const p = (s.address() as { port: number }).port; s.close(() => r(p)) }) })
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms))
const started: string[] = []
after(() => { for (const exe of started) spawnSync('pkill', ['-f', exe]) })

// every way a connection's data is appended to in place: a field, a field `+=`, a field of an item of a field, an item
// of the data itself, an item `+=`. The word after the first space is the last piece: without it, the piece panics
const LONG = '|0123456789012345678901234567890123456789012345678901234567890123456789'
const append: Record<string, [string, string, string]> = {
  field: ['Log', 'Log { text: "start-{c.id}", rows: [Row { text: "row" }] }', `s.text = s.text + "${LONG}" + words[1]\n          c.send("{s.text.len}").or(0)`],
  plus: ['Log', 'Log { text: "start-{c.id}", rows: [Row { text: "row" }] }', `s.text += "${LONG}" + words[1]\n          c.send("{s.text.len}").or(0)`],
  nested: ['Log', 'Log { text: "start-{c.id}", rows: [Row { text: "row" }] }', `s.rows[0].text = s.rows[0].text + "${LONG}" + words[1]\n          c.send("{s.rows[0].text.len}").or(0)`],
  item: ['string[]', '["start-{c.id}"]', `s[0] = s[0] + "${LONG}" + words[1]\n          c.send("{s[0].len}").or(0)`],
  itemplus: ['string[]', '["start-{c.id}"]', `s[0] += "${LONG}"\n          s[0] += "${LONG}" + words[1]\n          c.send("{s[0].len}").or(0)`],
}
const SERVER = `type Row = { text: string }
type Log = { text: string, rows: Row[] }
server P grants [net.listen] {
${Object.entries(append).map(([name, [type, made, body]]) => `  ws "/${name}" {
    open(c): ${type} => ${made}
    message(c, m, s: inout ${type}) {
      match m {
        WsText(t) => {
          let words = t.split(" ")
          ${body}
        }
        _ => {}
      }
    }
  }`).join('\n')}
}
`

let tinc = ''
function nativeTin(): string {
  if (tinc) return tinc
  if (process.env.TIN_TEST_TINC) return (tinc = process.env.TIN_TEST_TINC)
  tinc = join(dir, 'tinc')
  const b = spawnSync(nodeTin, ['build', 'compiler/tinc.tin', '--native', '-o', tinc], { cwd: root, encoding: 'utf8' })
  assert.equal(b.status, 0, b.stderr)
  return tinc
}

type Client = { ws: WebSocket; got: string[]; closed: Promise<number> }
const open = (url: string) => new Promise<Client>((res, rej) => {
  const ws = new WebSocket(url)
  const got: string[] = []
  const closed = new Promise<number>((r) => (ws.onclose = (e) => r(e.code)))
  const late = setTimeout(() => rej(new Error(`${url}: no connection after 20 s`)), 20_000)
  ws.onmessage = (e) => got.push(String(e.data))
  ws.onopen = () => (clearTimeout(late), res({ ws, got, closed }))
  ws.onerror = () => (clearTimeout(late), rej(new Error(`${url}: connect failed`)))
})
/** The n-th answer of a client, waiting for it. */
const answer = async (c: Client, n: number) => {
  for (let i = 0; i < 500 && c.got.length < n; i++) await sleep(20)
  return c.got[n - 1]
}

for (const compiler of ['tin', 'tinc'] as const) {
  for (const poison of [false, true]) {
    test(`${compiler} build --native${poison ? ', poisoned' : ''}: a panic after an append began, to a field or an item of a connection's data, ends that connection only`, { skip, timeout: 600_000 }, async () => {
      const file = join(dir, 'p.tin')
      writeFileSync(file, SERVER)
      const exe = join(dir, `p-${compiler}${poison ? '-poison' : ''}`)
      const b = compiler === 'tin'
        ? spawnSync(nodeTin, ['build', file, '--native', '-o', exe], { encoding: 'utf8', env: { ...process.env, ...(poison ? { TIN_POISON: '1' } : {}) } })
        : spawnSync(nativeTin(), ['build', file, '--native', '-o', exe, ...(poison ? ['--poison'] : [])], { cwd: root, encoding: 'utf8', env: { ...process.env, PWD: root, TINC_AS: 'tin' } })
      assert.equal(b.status, 0, b.stderr)
      const port = await freePort()
      const child = spawn(exe, ['--port', String(port)], { stdio: ['ignore', 'pipe', 'pipe'], env: { ...process.env, TIN_MESH_SCOUTING: 'off' } })
      started.push(exe)
      let log = ''
      child.stdout.on('data', (d) => (log += d))
      child.stderr.on('data', (d) => (log += d))
      try {
        for (let i = 0; i < 1500 && !/listening/.test(log); i++) await sleep(20)
        assert.match(log, /listening/, `the server did not start: ${log}`)
        for (const name of Object.keys(append)) {
          const url = `ws://127.0.0.1:${port}/${name}`
          const keepers = await Promise.all(Array.from({ length: 3 }, () => open(url)))
          for (const k of keepers) k.ws.send('a b')
          const first = await Promise.all(keepers.map((k) => answer(k, 1)))
          for (const a of first) assert.match(String(a), /^\d+$/, `${name}: ${log}`)
          // several connections, each panicking after its append began
          for (let round = 0; round < 3; round++) {
            const bad = await open(url)
            bad.ws.send('x')
            assert.equal(await bad.closed, 1011, `${name}: ${log}`)
          }
          const fresh = await open(url)
          fresh.ws.send('a b')
          // (the string's length: the data it began with, which holds the connection's number, and one round of appends)
          assert.ok(Number(await answer(fresh, 1)) > LONG.length, `${name}: a new connection: ${log}`)
          // the others' data is as they left it: one more round grows it by exactly what is appended
          for (const k of keepers) k.ws.send('a bb')
          const rounds = name === 'itemplus' ? 2 : 1
          for (const [i, k] of keepers.entries()) assert.equal(await answer(k, 2), String(Number(first[i]) + rounds * LONG.length + 2), `${name}: a connection that was there: ${log}`)
          for (const c of [...keepers, fresh]) c.ws.close()
        }
        assert.equal((log.match(/ws: panic: index 1 is out of bounds/g) ?? []).length, 3 * Object.keys(append).length, log)
        assert.doesNotMatch(log, /runtime error|unreachable|out of memory/, log)
      } finally {
        child.kill()
        spawnSync('pkill', ['-f', exe])
      }
    })
  }
}
