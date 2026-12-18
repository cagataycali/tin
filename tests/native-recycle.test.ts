// A native server worker keeps one memory mapping for all its requests (src/native/wasm-rt-mem.c): before the next
// request's instance takes it, every byte up to the top of Tin's heap is zeroed and a grown part goes back. No request
// can tell: with ONE worker, a run of requests (arrays of many sizes, one that grows memory past its first pages, a
// panic, tasks that sleep) answers exactly as tin serve's fresh instances do, and a fresh array never holds a leftover.
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { spawn, spawnSync } from 'node:child_process'
import { mkdtempSync, writeFileSync } from 'node:fs'
import { createServer } from 'node:net'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { nativeAvailable } from '../src/native.ts'
import { compile } from '../src/compiler.ts'
import { createHandler } from '../src/serve.ts'

const root = join(dirname(fileURLToPath(import.meta.url)), '..')
const skip = nativeAvailable() ? false : 'wasm2c (wabt) is not installed'
const freePort = () => new Promise<number>((resolve) => {
  const s = createServer().listen(0, '127.0.0.1', () => {
    const p = (s.address() as { port: number }).port
    s.close(() => resolve(p))
  })
})

const SRC = `fn nap(i: int): int {
  sleep(1ms)
  i * 2
}
server S grants [net.listen(8080)] {
  get "/fill/:n" (req) => {
    let n = parseInt(req.params.getOr("n", "0")).or(0)
    var xs: int[] = []
    for i in 0..n { xs.push(i * 7 % 13) }
    var s = 0
    for x in xs { s += x }
    "sum {s} of {xs.len}"
  }
  get "/big" (req) => {
    var xs: int[] = []
    for i in 0..300000 { xs.push(i) }
    "big {xs.len}"
  }
  get "/boom" (req) => {
    let xs = [1, 2]
    "never {xs[5]}"
  }
  get "/seen" (req) => {
    var xs: int[] = filled(4096, 0)
    var nonzero = 0
    for x in xs { if x != 0 { nonzero += 1 } }
    let s = "x".repeat(3000)
    var odd = 0
    for i in 0..s.len { if s.byteAt(i) != 120 { odd += 1 } }
    "nonzero {nonzero} {odd}"
  }
  get "/tasks" (req) => {
    let jobs = range(0, 50).map(i => spawn nap(i))
    var s = 0
    for j in jobs { s += await j }
    "tasks {s}"
  }
}
`

test('one native worker answers a run of requests as fresh instances do: recycled memory leaves nothing behind', { skip }, async () => {
  const dir = mkdtempSync(join(tmpdir(), 'tin-recycle-'))
  const file = join(dir, 'app.tin')
  writeFileSync(file, SRC)
  const exe = join(dir, 'app')
  const b = spawnSync(join(root, 'bin/tin'), ['build', file, '--native', '-o', exe], { encoding: 'utf8' })
  assert.equal(b.status, 0, b.stderr)
  const paths: string[] = []
  for (let i = 0; i < 60; i++) paths.push(['/fill/' + (i * 37) % 900, '/seen', '/boom', '/big', '/tasks', '/fill/3', '/seen'][i % 7])
  // what fresh instances answer (tin serve's handler, nothing kept)
  const wasm = compile(SRC, 'app.tin', { serve: true }).wasm
  const h = createHandler({ wasm: new WebAssembly.Module(wasm as BufferSource), log: () => {} })
  const want: string[] = []
  for (const p of paths) {
    const r = await h.fetch(new Request(`http://x${p}`))
    want.push(`${r.status} ${r.status === 200 ? await r.text() : ''}`)
  }
  const port = await freePort()
  const server = spawn(exe, ['--port', String(port)], { env: { ...process.env, TIN_SERVE_PROCS: '1', TIN_SERVE_MAX: '1' }, stdio: ['ignore', 'pipe', 'pipe'] })
  try {
    await new Promise<void>((resolve, reject) => {
      let log = ''
      server.stderr.on('data', (d) => ((log += d), /listening on/.test(log) && resolve()))
      server.on('exit', () => reject(new Error(`the server exited: ${log}`)))
    })
    const got: string[] = []
    for (const p of paths) {
      const r = await fetch(`http://127.0.0.1:${port}${p}`)
      got.push(`${r.status} ${r.status === 200 ? await r.text() : (await r.arrayBuffer(), '')}`)
    }
    assert.deepEqual(got, want)
    assert.ok(got.filter((a) => a.startsWith('200 nonzero')).every((a) => a === '200 nonzero 0 0'), 'no leftover bytes reach a new array or string')
  } finally {
    server.kill('SIGKILL')
    spawnSync('pkill', ['-KILL', '-f', exe])
  }
})
