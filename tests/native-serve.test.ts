// A `server` built with `tin build --native`: one executable that listens (PORT, else the net.listen grant's
// port) and answers each request on a fresh instance in a pool of worker processes (src/native/abi.c + tinhost.c),
// routed by the same Tin code as `wasmtime serve` (src/wasi-serve.ts). Compared with tin serve (src/serve.ts).
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { spawn, spawnSync } from 'node:child_process'
import { mkdtempSync, readFileSync, writeFileSync } from 'node:fs'
import { createServer as createHttpServer } from 'node:http'
import { createServer } from 'node:net'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { compile } from '../src/compiler.ts'
import { nativeAvailable } from '../src/native.ts'
import { createHandler } from '../src/serve.ts'

const root = join(dirname(fileURLToPath(import.meta.url)), '..')
const app = readFileSync(join(root, 'tests/fixtures/wasi-server.tin'), 'utf8')
const skip = nativeAvailable() ? false : 'wasm2c (wabt) is not installed'
const freePort = () => new Promise<number>((resolve) => {
  const s = createServer().listen(0, '127.0.0.1', () => {
    const p = (s.address() as { port: number }).port
    s.close(() => resolve(p))
  })
})

test('a native server answers like tin serve (status, content-type, allow, body), no extra libraries', { skip }, async () => {
  const dir = mkdtempSync(join(tmpdir(), 'tin-native-serve-'))
  const file = join(dir, 'app.tin')
  writeFileSync(file, app)
  const exe = join(dir, 'app')
  const b = spawnSync(join(root, 'bin/tin'), ['build', file, '--native', '-o', exe], { encoding: 'utf8' })
  assert.equal(b.status, 0, b.stderr)
  if (process.platform === 'darwin') {
    const libs = spawnSync('otool', ['-L', exe], { encoding: 'utf8' }).stdout.split('\n').slice(1).map((l) => l.trim().split(' ')[0]).filter(Boolean)
    assert.deepEqual(libs, ['/usr/lib/libSystem.B.dylib'])
  }
  const js = createHandler({ wasm: new WebAssembly.Module(compile(app, 'app.tin', { serve: true }).wasm as BufferSource), log: () => {} })
  const port = await freePort()
  // --port wins over $PORT (as with tin serve)
  const p = spawn(exe, ['--port', String(port)], { env: { ...process.env, PORT: '1' }, stdio: ['ignore', 'pipe', 'pipe'] })
  try {
    await new Promise<void>((resolve, reject) => {
      let log = ''
      p.stderr.on('data', (d) => ((log += d), /listening on/.test(log) && resolve()))
      p.on('exit', () => reject(new Error(`the server exited: ${log}`)))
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
    // a big body: over the limit is 413, as tin serve says
    const big = await fetch(`http://127.0.0.1:${port}/echo`, { method: 'POST', body: 'x'.repeat(1 << 21) })
    assert.equal(big.status, 413)
  } finally {
    // an unknown argument is refused, not ignored
    const bad = spawnSync(exe, ['--prot', '1'], { encoding: 'utf8' })
    assert.equal(bad.status, 2)
    assert.match(bad.stderr, /unknown argument '--prot'/)
    p.kill()
  }
})

// A head that two HTTP parsers could read differently (a proxy in front and this server) is how requests are smuggled:
// the native server refuses it as Node's parser does under tin serve (src/native/tinhost.c reject_head)
test('a native server refuses smuggling-shaped and malformed heads with 400, and an over-long head with 431', { skip }, async () => {
  const { connect } = await import('node:net')
  const dir = mkdtempSync(join(tmpdir(), 'tin-native-strict-'))
  const file = join(dir, 'app.tin')
  writeFileSync(file, app)
  const exe = join(dir, 'app')
  const b = spawnSync(join(root, 'bin/tin'), ['build', file, '--native', '-o', exe], { encoding: 'utf8' })
  assert.equal(b.status, 0, b.stderr)
  const port = await freePort()
  const p = spawn(exe, ['--port', String(port)], { stdio: ['ignore', 'pipe', 'pipe'] })
  const raw = (text: string) => new Promise<string>((resolve) => {
    const s = connect(port, '127.0.0.1')
    let got = ''
    s.on('data', (d) => (got += d.toString('latin1')))
    s.on('close', () => resolve(got))
    s.on('error', () => resolve(got || '<reset>'))
    s.on('connect', () => s.write(text))
    setTimeout(() => s.destroy(), 3000)
  })
  try {
    await new Promise<void>((resolve, reject) => {
      let log = ''
      p.stderr.on('data', (d) => ((log += d), /listening on/.test(log) && resolve()))
      p.on('exit', () => reject(new Error(`the server exited: ${log}`)))
    })
    const status = async (text: string) => (await raw(text)).split('\r\n')[0]
    const H = 'POST /echo HTTP/1.1\r\nHost: x\r\n'
    assert.equal(await status(`${H}Content-Length: 4\r\nTransfer-Encoding: chunked\r\n\r\n0\r\n\r\nGET /smuggled HTTP/1.1\r\nHost: x\r\n\r\n`), 'HTTP/1.1 400 Bad Request')
    assert.equal(await status(`${H}Content-Length: 5\r\nContent-Length: 30\r\n\r\nhello`), 'HTTP/1.1 400 Bad Request')
    assert.equal(await status(`${H}Content-Length: -5\r\n\r\n`), 'HTTP/1.1 400 Bad Request')
    assert.equal(await status(`${H}Transfer-Encoding: gzip, chunked\r\n\r\n0\r\n\r\n`), 'HTTP/1.1 400 Bad Request')
    assert.equal(await status(`${H}Transfer-Encoding: chunked\r\n\r\nZZ\r\nabc\r\n0\r\n\r\n`), 'HTTP/1.1 400 Bad Request')
    assert.equal(await status('GET / HTTP/1.1\r\nHost: x\r\nbroken header\r\n\r\n'), 'HTTP/1.1 400 Bad Request')
    assert.equal(await status('GET / HTTP/1.1\r\nHost: x\r\nX-A: a\r\n  folded\r\n\r\n'), 'HTTP/1.1 400 Bad Request')
    assert.equal(await status('GET / HTTP/1.1\r\nHost : x\r\n\r\n'), 'HTTP/1.1 400 Bad Request')
    assert.equal(await status('GET / HTTP/1.1\nHost: x\n\n'), 'HTTP/1.1 400 Bad Request')
    assert.equal(await status('GET /no\0pe HTTP/1.1\r\nHost: x\r\n\r\n'), 'HTTP/1.1 400 Bad Request')
    assert.equal(await status(`GET / HTTP/1.1\r\nHost: x\r\nX-Big: ${'a'.repeat(70000)}\r\n\r\n`), 'HTTP/1.1 431 Request Header Fields Too Large')
    // what is well formed still works: a chunked body, and one length said twice the same
    const chunked = await raw(`${H}X-Key: k1\r\nTransfer-Encoding: chunked\r\nConnection: close\r\n\r\n4\r\nwire\r\n0\r\n\r\n`)
    assert.match(chunked, /^HTTP\/1\.1 200 OK[\s\S]*POST k1 wire/)
    const twice = await raw(`${H}X-Key: k1\r\nContent-Length: 5\r\nContent-Length: 5\r\nConnection: close\r\n\r\nhello`)
    assert.match(twice, /^HTTP\/1\.1 200 OK[\s\S]*POST k1 hello/)
  } finally {
    p.kill()
  }
})

test("a native server's agents send their request options, and a question that fails is a 500 with the reason", { skip }, async () => {
  const dir = mkdtempSync(join(tmpdir(), 'tin-native-serve-'))
  const file = join(dir, 'app.tin'), exe = join(dir, 'app')
  writeFileSync(file, `agent A {
  model: "ollama:offline"
  temperature: 0.25
  body: { keep_alive: "7m" }
}
agent Plain { model: "ollama:offline" }
agent Wrong {
  model: "ollama:offline"
  effort: low
}
server S grants [net.listen(8080), model, env] {
  post "/ask" (req) => A(req.body)
  post "/with" (req) => A.with { temperature: 0.75 }(req.body)
  agents: [A, Plain, Wrong]
}
`)
  const b = spawnSync(join(root, 'bin/tin'), ['build', file, '--native', '-o', exe], { encoding: 'utf8' })
  assert.equal(b.status, 0, b.stderr)
  const got: { options?: { temperature?: number }; keep_alive?: string }[] = []
  const model = createHttpServer(async (req, res) => {
    let text = ''
    for await (const c of req) text += c
    got.push(JSON.parse(text))
    res.writeHead(200, { 'content-type': 'application/x-ndjson' })
    res.end(JSON.stringify({ model: 'offline', message: { role: 'assistant', content: 'hi' }, done: true }) + '\n')
  })
  await new Promise<void>((ready) => model.listen(0, '127.0.0.1', ready))
  const port = await freePort()
  const p = spawn(exe, ['--port', String(port)], { env: { ...process.env, OLLAMA_HOST: `http://127.0.0.1:${(model.address() as { port: number }).port}` }, stdio: ['ignore', 'pipe', 'pipe'] })
  try {
    await new Promise<void>((resolve, reject) => {
      let log = ''
      p.stderr.on('data', (d) => ((log += d), /listening on/.test(log) && resolve()))
      p.on('exit', () => reject(new Error(`the server exited: ${log}`)))
    })
    for (const path of ['/agents/A', '/ask', '/with', '/agents/Plain']) {
      const r = await fetch(`http://127.0.0.1:${port}${path}`, { method: 'POST', body: 'hello' })
      const text = await r.text()
      assert.equal(r.status, 200, `${path}: ${text}`)
      assert.match(text, /hi/, path)
    }
    // a question that fails is the request's 500 with the reason, never an empty 204: an option this provider does not
    // have, then a model that cannot be reached
    const failed = async (path: string) => {
      const r = await fetch(`http://127.0.0.1:${port}${path}`, { method: 'POST', body: 'hello' })
      return [r.status, r.headers.get('content-type'), (await r.json() as { error: string }).error] as const
    }
    const [status, type, why] = await failed('/agents/Wrong')
    assert.deepEqual([status, type], [500, 'application/json; charset=utf-8'])
    assert.match(why, /^panic: Wrong: ollama has no 'effort' option/)
    model.close()
    model.closeAllConnections()
    for (const path of ['/agents/A', '/ask']) {
      const [status, , why] = await failed(path)
      assert.equal(status, 500)
      assert.match(why, /^panic: A: model call failed: could not reach ollama/, path)
    }
    assert.deepEqual(got.map((g) => [g.options?.temperature, g.keep_alive]), [[0.25, '7m'], [0.25, '7m'], [0.75, '7m'], [undefined, undefined]])
  } finally {
    p.kill()
    model.close()
    model.closeAllConnections()
  }
})
