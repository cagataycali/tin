// NET gate: 1,000 WebSocket clients on one `tin serve` process, pub/sub fan-out, the server's memory flat across rounds.
// The server is a child process so its RSS is its own (ps), not the test's.
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { spawn, execFileSync } from 'node:child_process'
import { mkdtempSync, writeFileSync } from 'node:fs'
import { createServer } from 'node:net'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

const tin = join(import.meta.dirname, '..', 'bin', 'tin')
const CLIENTS = 1000
const ROUNDS = Number(process.env.FANOUT_ROUNDS ?? 30)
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

const freePort = () => new Promise<number>((r) => { const s = createServer().listen(0, '127.0.0.1', () => { const p = (s.address() as { port: number }).port; s.close(() => r(p)) }) })
const rssKiB = (pid: number) => Number(execFileSync('ps', ['-o', 'rss=', '-p', String(pid)]).toString().trim())
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms))

test(`${CLIENTS} clients: every published message reaches every client; server RSS flat over ${ROUNDS} rounds`, { timeout: 240_000 }, async () => {
  const dir = mkdtempSync(join(tmpdir(), 'tin-fanout-'))
  writeFileSync(join(dir, 'main.tin'), SRC)
  const port = await freePort()
  const child = spawn(tin, ['serve', join(dir, 'main.tin'), '--port', String(port)], { stdio: ['ignore', 'pipe', 'pipe'] })
  let out = ''
  child.stdout.on('data', (d) => (out += d))
  child.stderr.on('data', (d) => (out += d))
  try {
    for (let i = 0; i < 300; i++) {
      try { if ((await fetch(`http://127.0.0.1:${port}/healthz`)).ok) break } catch {}
      await sleep(100)
    }
    const counts = new Array(CLIENTS).fill(0)
    const socks: WebSocket[] = []
    for (let i = 0; i < CLIENTS; i += 100) {
      await Promise.all(Array.from({ length: 100 }, (_, k) => new Promise<void>((res, rej) => {
        const ws = new WebSocket(`ws://127.0.0.1:${port}/fan`)
        ws.onopen = () => res()
        ws.onerror = () => rej(new Error(`client ${i + k} failed: ${out}`))
        ws.onmessage = () => void counts[i + k]++
        socks.push(ws)
      })))
    }
    await sleep(300) // every open handler subscribed
    const rss: number[] = []
    for (let r = 0; r < ROUNDS; r++) {
      const queued = Number(await (await fetch(`http://127.0.0.1:${port}/pub`, { method: 'POST', body: `round ${r}` })).text())
      assert.equal(queued, CLIENTS * PER_ROUND, `round ${r}`)
      const want = (r + 1) * PER_ROUND
      for (let t = 0; t < 600 && counts.some((c) => c < want); t++) await sleep(25)
      assert.ok(counts.every((c) => c === want), `round ${r}: min ${Math.min(...counts)} of ${want}`)
      rss.push(rssKiB(child.pid!))
    }
    // a client-sent message fans out too (c.publish: everyone but the sender)
    socks[0].send('from client 0')
    const want = ROUNDS * PER_ROUND
    for (let t = 0; t < 400 && counts.slice(1).some((c) => c < want + 1); t++) await sleep(25)
    assert.equal(counts[0], want)
    assert.ok(counts.slice(1).every((c) => c === want + 1))
    // flat: the last rounds hold no more than the first measured ones (+8 MiB for GC timing)
    const early = Math.max(...rss.slice(8, 11))
    const late = Math.max(...rss.slice(-3))
    console.log(`server RSS KiB per round: ${rss.join(' ')}`)
    assert.ok(late - early < 8 * 1024, `RSS grew from ${early} to ${late} KiB: ${rss.join(' ')}`)
    socks.forEach((s) => s.close())
  } finally {
    child.kill()
  }
})
