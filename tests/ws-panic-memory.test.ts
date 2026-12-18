// NET-B3 gate: handler panics must not grow a server without bound. All ws connections of a server share one instance,
// and what a panicking task allocated stays in it; past WS_PANIC_BUDGET panics (or WS_MEMORY_BUDGET bytes) the instance is
// retired: new connections get a fresh one, the old one is let go when its last connection ends (src/serve.ts retire).
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { spawn, execFileSync } from 'node:child_process'
import { mkdtempSync, writeFileSync } from 'node:fs'
import { createServer } from 'node:net'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

const tin = join(import.meta.dirname, '..', 'bin', 'tin')
const SRC = `server P grants [net.listen] {
  ws "/p" {
    message(c, m) {
      match m {
        WsText(t) => if t == "boom" {
          var big: string[] = []
          for i in 0..64 { big.push("x".repeat(1024)) }
          let xs: int[] = []
          print("{big.len} {xs[5]}")
        } else { c.send("ok {t}").or(0) }
        _ => {}
      }
    }
  }
}
`
const freePort = () => new Promise<number>((r) => { const s = createServer().listen(0, '127.0.0.1', () => { const p = (s.address() as { port: number }).port; s.close(() => r(p)) }) })
const rssMiB = (pid: number) => Number(execFileSync('ps', ['-o', 'rss=', '-p', String(pid)]).toString().trim()) / 1024
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms))
const open1 = (url: string) => new Promise<WebSocket>((res, rej) => { const ws = new WebSocket(url); ws.onopen = () => res(ws); ws.onerror = () => rej(new Error('ws')) })
// under a loaded machine (npm test runs files in parallel) a connect can be refused: try again
const open = async (url: string): Promise<WebSocket> => {
  for (let i = 0; ; i++) {
    try { return await open1(url) } catch (e) { if (i >= 4) throw e; await sleep(50 * (i + 1)) }
  }
}

test('4,000 panicking connections: server RSS bounded, a long-lived client keeps working, nobody else is closed', { timeout: 240_000 }, async () => {
  const dir = mkdtempSync(join(tmpdir(), 'tin-wspanic-'))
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
    const url = `ws://127.0.0.1:${port}/p`
    const keeper = await open(url)
    let keeperClosed = false
    keeper.onclose = () => (keeperClosed = true)
    const replies: string[] = []
    keeper.onmessage = (e) => replies.push(String(e.data))
    const rss: number[] = []
    for (let round = 0; round < 20; round++) {
      for (const half of [0, 1]) await Promise.all(Array.from({ length: 100 }, async () => { void half
        const ws = await open(url)
        const code = await new Promise<number>((r) => { ws.onclose = (e) => r(e.code); ws.send('boom') })
        assert.equal(code, 1011)
      }))
      keeper.send(`r${round}`)
      for (let t = 0; t < 200 && replies.length < round + 1; t++) await sleep(10)
      assert.equal(replies.at(-1), `ok r${round}`)
      rss.push(rssMiB(child.pid!))
    }
    console.log(`server RSS MiB every 200 panics: ${rss.map((x) => x.toFixed(0)).join(' ')}`)
    assert.equal(keeperClosed, false)
    assert.doesNotMatch(out, /1012 service restart/)
    // unbounded, this is +244 MiB per 1,000 panics; bounded, the last rounds stay near the first ones
    // (retired instances go at the next GCs, so RSS saw-tooths; unbounded it climbs ~+135 MiB per 1,000 here, to ~700)
    assert.ok(Math.max(...rss) - rss[0] < 300, rss.join(' '))
    assert.ok(Math.max(...rss.slice(-3)) - Math.max(...rss.slice(0, 3)) < 100, rss.join(' '))
    keeper.close()
  } finally {
    child.kill()
  }
})
