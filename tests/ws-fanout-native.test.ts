// NET gate on a native server: 1,000 WebSocket clients, pub/sub fan-out through the hub process, every message to
// every client, the server's memory (all its processes) flat across rounds. The same program as tests/ws-fanout.test.ts.
import { after, test } from 'node:test'
import assert from 'node:assert/strict'
import { spawn, spawnSync, execFileSync } from 'node:child_process'
import { mkdtempSync, writeFileSync } from 'node:fs'
import { createServer } from 'node:net'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { nativeAvailable } from '../src/native.ts'

const tin = join(import.meta.dirname, '..', 'bin', 'tin')
const CLIENTS = 1000
const ROUNDS = 30
const PER_ROUND = 20
const SRC = `server Fan grants [net.listen] {
  ws "/fan" {
    open(c) { c.subscribe("all").or(0); {} }
    message(c, m) { match m { WsText(t) => { c.publish("all", WsText(t)); {} }, _ => {} } }
  }
  post "/pub" (req) => {
    var n = 0
    for i in 0..${PER_ROUND} { n = n + wsPublish("all", WsText("{req.body} #{i} {"x".repeat(80)}")) }
    "{n}"
  }
}
`
// the server is killed when the file ends, also after a timeout (the test's finally does not run then)
let exePath = ''
after(() => { if (exePath) spawnSync('pkill', ['-f', exePath]) })
const freePort = () => new Promise<number>((r) => { const s = createServer().listen(0, '127.0.0.1', () => { const p = (s.address() as { port: number }).port; s.close(() => r(p)) }) })
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms))

test(`native: ${CLIENTS} clients, every published message reaches every client, server RSS flat over ${ROUNDS} rounds`, { skip: nativeAvailable() ? false : 'wasm2c (wabt) is not installed', timeout: 300_000 }, async () => {
  const dir = mkdtempSync(join(tmpdir(), 'tin-fanout-native-'))
  writeFileSync(join(dir, 'main.tin'), SRC)
  const exe = join(dir, 'fan')
  exePath = exe
  const b = spawnSync(tin, ['build', join(dir, 'main.tin'), '--native', '-o', exe], { encoding: 'utf8' })
  assert.equal(b.status, 0, b.stderr)
  const port = await freePort()
  const child = spawn(exe, ['--port', String(port)], { stdio: ['ignore', 'pipe', 'pipe'] })
  let out = ''
  child.stdout.on('data', (d) => (out += d))
  child.stderr.on('data', (d) => (out += d))
  const rss = () => execFileSync('pgrep', ['-f', exe]).toString().trim().split('\n').map(Number).reduce((a, p) => { try { return a + Number(execFileSync('ps', ['-o', 'rss=', '-p', String(p)]).toString().trim()) / 1024 } catch { return a } }, 0)
  try {
    // a loaded machine (the full suite runs every file at once) can take seconds to start it
    for (let i = 0; i < 1500 && !/listening/.test(out); i++) await sleep(20)
    assert.match(out, /listening/, `the server did not start: ${out}`)
    const counts = new Array(CLIENTS).fill(0)
    const socks: WebSocket[] = []
    for (let i = 0; i < CLIENTS; i += 50) {
      await Promise.all(Array.from({ length: 50 }, (_, k) => new Promise<void>((res, rej) => {
        const ws = new WebSocket(`ws://127.0.0.1:${port}/fan`)
        ws.onopen = () => res()
        ws.onerror = () => rej(new Error(`client ${i + k} failed: ${out}`))
        ws.onmessage = () => void counts[i + k]++
        socks.push(ws)
      })))
    }
    await sleep(500)
    const seen: number[] = []
    for (let r = 0; r < ROUNDS; r++) {
      const queued = Number(await (await fetch(`http://127.0.0.1:${port}/pub`, { method: 'POST', body: `round ${r}` })).text())
      assert.equal(queued, CLIENTS * PER_ROUND, `round ${r}`)
      const want = (r + 1) * PER_ROUND
      for (let t = 0; t < 600 && counts.some((c) => c < want); t++) await sleep(25)
      assert.ok(counts.every((c) => c === want), `round ${r}: min ${Math.min(...counts)} of ${want}`)
      seen.push(rss())
    }
    socks[0].send('from client 0')
    const want = ROUNDS * PER_ROUND
    for (let t = 0; t < 400 && counts.slice(1).some((c) => c < want + 1); t++) await sleep(25)
    assert.equal(counts[0], want)
    assert.ok(counts.slice(1).every((c) => c === want + 1))
    console.log(`native server RSS MiB per round (parent + hub + request children): ${seen.map((x) => x.toFixed(0)).join(' ')}`)
    assert.ok(Math.max(...seen.slice(-3)) - Math.max(...seen.slice(8, 11)) < 8, seen.join(' '))
    socks.forEach((s) => s.close())
  } finally {
    child.kill()
    spawnSync('pkill', ['-f', exe])
  }
})
