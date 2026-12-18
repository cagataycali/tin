// A `server` for hosts without JavaScript (src/wasi-serve.ts): the router + response encoding compiled into the module.
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { compileWasiServer, WasiServeError } from '../src/wasi-serve.ts'
import { parseModule } from '../src/wasi.ts'

const root = join(dirname(fileURLToPath(import.meta.url)), '..')
const app = readFileSync(join(root, 'tests/fixtures/wasi-server.tin'), 'utf8')

test('a server compiles with __tin_serve exported (router, Request, JSON of structs/arrays/Option/enums/Result)', () => {
  const r = compileWasiServer(app, 'app.tin')
  assert.equal(r.meta.server?.routes.length, 12)
  assert.ok(parseModule(r.wasm).exports.some((e) => e.name === '__tin_serve'))
})

test('what WASI cannot serve yet is refused with the reason', () => {
  assert.throws(() => compileWasiServer('agent A { model: "mock" }\nvoice agent V { model: "mock" }\nserver S grants [net.listen, model] {\n  ws "/v" = V\n}\n', 'v.tin'), (e: unknown) => e instanceof WasiServeError && /WebSocket/.test(e.message))
  // agents and no server: their endpoints (tests/nojs-endpoints.test.ts)
  assert.ok(compileWasiServer('/// d\nagent A { model: "mock" }\n', 'a.tin').wasm.length > 0)
})

// ── the component under `wasmtime serve`, against the JS server (src/serve.ts) on the same program ──
import { spawn, spawnSync } from 'node:child_process'
import { mkdtempSync, writeFileSync } from 'node:fs'
import { homedir, tmpdir } from 'node:os'
import { createServer } from 'node:net'
import { compile } from '../src/compiler.ts'
import { createHandler } from '../src/serve.ts'

const wasmtime = [join(homedir(), '.wasmtime/bin/wasmtime'), 'wasmtime'].find((p) => spawnSync(p, ['--version']).status === 0)
const freePort = () => new Promise<number>((resolve) => {
  const s = createServer().listen(0, '127.0.0.1', () => {
    const p = (s.address() as { port: number }).port
    s.close(() => resolve(p))
  })
})

test('a server under `wasmtime serve` answers like tin serve (status, content-type, allow, body)', { skip: wasmtime ? false : 'wasmtime is not installed' }, async () => {
  const dir = mkdtempSync(join(tmpdir(), 'tin-wasi-serve-'))
  const file = join(dir, 'app.tin')
  writeFileSync(file, app)
  const out = join(dir, 'app.wasm')
  const b = spawnSync(join(root, 'bin/tin'), ['build', file, '--target', 'wasi', '-o', out], { encoding: 'utf8' })
  assert.equal(b.status, 0, b.stderr)
  const js = createHandler({ wasm: new WebAssembly.Module(compile(app, 'app.tin', { serve: true }).wasm as BufferSource), log: () => {} })
  const port = await freePort()
  const p = spawn(wasmtime!, ['serve', '-S', 'cli', '--addr', `127.0.0.1:${port}`, out], { stdio: ['ignore', 'pipe', 'pipe'] })
  try {
    await new Promise<void>((resolve, reject) => {
      let log = ''
      const seen = (d: Buffer) => ((log += d), /Serving HTTP/.test(log) && resolve())
      p.stdout.on('data', seen)
      p.stderr.on('data', seen)
      p.on('exit', () => reject(new Error(`wasmtime serve exited: ${log}`)))
    })
    const bin = new Uint8Array([0xff, 0xfe, 0, 0x61, 0xc3, 0x28, 0x89, 0x50, 0x4e, 0x47])
    const cases: [string, string, (string | Uint8Array)?, Record<string, string>?][] = [
      ['GET', '/'], ['GET', '/hello/ada%20l?x=1+2'], ['GET', '/hello/b?y=2'], ['GET', '/pet'], ['GET', '/mood'], ['GET', '/r/21'], ['GET', '/r/x'],
      ['GET', '/teapot'], ['GET', '/nope'], ['GET', '/healthz'], ['POST', '/echo', 'the body', { 'x-key': 'k1' }], ['PUT', '/hello/x'], ['DELETE', '/hello/x'], ['HEAD', '/'], ['GET', '/boom'], ['GET', '/'],
      ['POST', '/bin', bin], ['POST', '/binlen', bin], ['POST', '/bin'], ['GET', '/cookie', undefined, { cookie: 'a=1; sid=xyz' }], ['GET', '/cookie'],
    ]
    for (const [method, path, body, headers] of cases) {
      const want = await js.fetch(new Request(`http://x${path}`, { method, body, headers }))
      const got = await fetch(`http://127.0.0.1:${port}${path}`, { method, body, headers })
      const what = `${method} ${path}`
      assert.equal(got.status, want.status, what)
      assert.equal(got.headers.get('content-type'), want.headers.get('content-type'), what)
      assert.equal(got.headers.get('allow'), want.headers.get('allow'), what)
      assert.deepEqual(got.headers.getSetCookie(), want.headers.getSetCookie(), what)
      // as bytes: /bin answers with what it was sent (Request.bodyBytes → respondBytes)
      assert.deepEqual(Buffer.from(await got.arrayBuffer()), method === 'HEAD' ? Buffer.alloc(0) : Buffer.from(await want.arrayBuffer()), what)
    }
  } finally {
    p.kill()
  }
})
