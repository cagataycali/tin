// spawn inside a server without JavaScript: the request runs as the shim's first task (wasi-shim/src/lib.rs
// serve_request), so a handler can spawn, await, wait `within` a time and sleep, and its response goes out when it
// returns while tasks it left running finish on the instance, as with tin serve. Native and `wasmtime serve`
// answer every route the way tin serve does.
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { spawn, spawnSync } from 'node:child_process'
import { mkdtempSync, writeFileSync } from 'node:fs'
import { homedir, tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { nativeAvailable } from '../src/native.ts'

const root = join(dirname(fileURLToPath(import.meta.url)), '..')
const tin = join(root, 'bin/tin')
const dir = mkdtempSync(join(tmpdir(), 'tin-serve-tasks-'))
const wasmtime = [join(homedir(), '.wasmtime/bin/wasmtime'), 'wasmtime'].find((p) => spawnSync(p, ['--version']).status === 0)

const program = `fn work(n: int): int {
  sleep(5ms)
  n * 2
}

fn slow(): string {
  sleep(300ms)
  "late"
}

server App grants [net.listen] {
  get "/sum" () => {
    let ts = [spawn work(1), spawn work(2), spawn work(3)]
    var t = 0
    for x in ts { t += await x }
    "sum {t}"
  }
  get "/within/:ms" (req) => match (spawn slow()).within(parseInt(req.params["ms"]).or(0) * 1ms) {
    Some(s) => s,
    None => "too slow",
  }
  get "/left" () => {
    let t = spawn slow()
    "answered before the task ends"
  }
  get "/nested" () => {
    let outer = spawn (() => {
      let inner = spawn work(10)
      await inner + 1
    })()
    "nested {await outer}"
  }
  get "/plain" () => "plain"
}
`
const paths = ['/sum', '/within/1', '/within/2000', '/left', '/nested', '/plain']
const wait = (ms: number) => new Promise((r) => setTimeout(r, ms))

async function answers(cmd: string, args: string[], port: number): Promise<{ answers: string[]; leftMs: number }> {
  const p = spawn(cmd, args, { env: { ...process.env, PORT: String(port) }, stdio: ['ignore', 'pipe', 'pipe'] })
  let log = ''
  p.stderr.on('data', (d) => (log += d))
  try {
    for (let i = 0; i < 200; i++) {
      if (await fetch(`http://127.0.0.1:${port}/plain`).then((r) => r.text().then(() => true), () => false)) break
      await wait(50)
    }
    const out: string[] = []
    let leftMs = 0
    for (const path of paths) {
      const t0 = Date.now()
      const r = await fetch(`http://127.0.0.1:${port}${path}`)
      out.push(`${path} ${r.status} ${await r.text()}`)
      if (path === '/left') leftMs = Date.now() - t0
    }
    return { answers: out, leftMs }
  } finally {
    p.kill()
  }
}

test('a handler that spawns answers on WASI and native as on tin serve', { skip: !nativeAvailable() && 'wasm2c (wabt) is not installed' }, async () => {
  const f = join(dir, 'app.tin')
  writeFileSync(f, program)
  const want = await answers(tin, ['serve', f, '--port', '7841'], 7841)
  assert.deepEqual(want.answers, ['/sum 200 sum 12', '/within/1 200 too slow', '/within/2000 200 late', '/left 200 answered before the task ends', '/nested 200 nested 21', '/plain 200 plain'])
  const exe = join(dir, 'app')
  const b = spawnSync(tin, ['build', f, '--native', '-o', exe], { encoding: 'utf8' })
  assert.equal(b.status, 0, b.stderr)
  const native = await answers(exe, ['--port', '7842'], 7842)
  assert.deepEqual(native.answers, want.answers)
  // the response does not wait for the task it left running (300 ms)
  assert.ok(native.leftMs < 250, `/left took ${native.leftMs} ms`)
  if (wasmtime) {
    const wasm = join(dir, 'app.wasm')
    const w = spawnSync(tin, ['build', f, '--target', 'wasi', '-o', wasm], { encoding: 'utf8' })
    assert.equal(w.status, 0, w.stderr)
    assert.deepEqual((await answers(wasmtime, ['serve', '-S', 'cli', '--addr', '127.0.0.1:7843', wasm], 7843)).answers, want.answers)
  }
})
