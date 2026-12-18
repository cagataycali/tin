// A server's agent endpoints without JavaScript (src/wasi-endpoints.ts): GET /, GET/POST /agents/<Name> and
// POST /mcp under `wasmtime serve` and as a native executable, compared with tin serve (src/serve.ts).
// The one stated difference: no WebSocket endpoint is listed under wasmtime serve (wasi:http 0.2 has no upgrade).
// An event stream is the same bytes (its timing against a model that streams: tests/nojs-sse.test.ts).
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { spawn, spawnSync, type ChildProcess } from 'node:child_process'
import { mkdtempSync, readFileSync, writeFileSync } from 'node:fs'
import { createServer } from 'node:net'
import { homedir, tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { compile } from '../src/compiler.ts'
import { nativeAvailable } from '../src/native.ts'
import { createHandler, mcpCapabilities } from '../src/serve.ts'
import { compileWasiServer, WasiServeError } from '../src/wasi-serve.ts'

const root = join(dirname(fileURLToPath(import.meta.url)), '..')
const app = readFileSync(join(root, 'tests/fixtures/nojs-endpoints.tin'), 'utf8')
const wasmtime = [join(homedir(), '.wasmtime/bin/wasmtime'), 'wasmtime'].find((p) => spawnSync(p, ['--version']).status === 0)
const freePort = () => new Promise<number>((resolve) => {
  const s = createServer().listen(0, '127.0.0.1', () => {
    const p = (s.address() as { port: number }).port
    s.close(() => resolve(p))
  })
})
const ready = (p: ChildProcess, re: RegExp) => new Promise<void>((resolve, reject) => {
  let log = ''
  const seen = (d: Buffer) => ((log += d), re.test(log) && resolve())
  p.stdout!.on('data', seen)
  p.stderr!.on('data', seen)
  p.on('exit', () => reject(new Error(`the server exited: ${log}`)))
})

const json = { 'content-type': 'application/json' }
const rpc = (m: object) => JSON.stringify({ jsonrpc: '2.0', ...m })
const M = { 'io.modelcontextprotocol/protocolVersion': '2026-07-28', 'io.modelcontextprotocol/clientCapabilities': {} }
/** A 2026-07-28 request to /mcp with the headers that say what it is. */
const modern = (method: string, id: number, params: object, name?: string): [string, string, string, Record<string, string>][] =>
  [['POST', '/mcp', rpc({ id, method, params: { ...params, _meta: M } }), { ...json, 'mcp-protocol-version': '2026-07-28', 'mcp-method': method, ...(name ? { 'mcp-name': name } : {}) }]]
const cases: [string, string, string?, Record<string, string>?][] = [
  ['GET', '/'], ['GET', '/agents/Support'], ['GET', '/agents/Greeter'], ['GET', '/agents/Nobody'], ['GET', '/agents/9x'], ['DELETE', '/agents/Support'],
  ['POST', '/agents/Greeter', 'hello there'], ['POST', '/agents/Support', '{"prompt": "what does a teapot cost?"}', json],
  ['POST', '/agents/Greeter', '{"prompt": 1}', json], ['POST', '/agents/Greeter', '{nope', json], ['POST', '/agents/Greeter', '   '],
  ['POST', '/ask', 'via a route'], ['GET', '/hi'],
  ['GET', '/mcp'], ['PUT', '/mcp'], ['POST', '/mcp', '{bad'], ['POST', '/mcp', '[]'], ['POST', '/mcp', rpc({ method: 'notifications/initialized' })],
  ['POST', '/mcp', rpc({ id: 1, method: 'initialize', params: { protocolVersion: '2025-06-18' } })], ['POST', '/mcp', rpc({ id: 'a', method: 'initialize', params: { protocolVersion: '1999-01-01' } })],
  ['POST', '/mcp', rpc({ id: 2, method: 'ping' })], ['POST', '/mcp', rpc({ id: 3, method: 'tools/list' })],
  ['POST', '/mcp', rpc({ id: 4, method: 'tools/call', params: { name: 'Greeter', arguments: { prompt: 'hi from mcp' } } })],
  ['POST', '/mcp', rpc({ id: 5, method: 'tools/call', params: { name: 'Greeter', arguments: {} } })],
  ['POST', '/mcp', rpc({ id: 6, method: 'tools/call', params: { name: 'Ghost', arguments: { prompt: 'x' } } })],
  ['POST', '/mcp', rpc({ id: 7, method: 'resources/list' })],
  // the 2026-07-28 protocol: discover, _meta requests, the headers held to the body, the errors with their statuses
  ...modern('server/discover', 8, {}),
  ...modern('tools/list', 9, {}),
  ...modern('tools/call', 10, { name: 'Greeter', arguments: { prompt: 'hi, modern' } }, 'Greeter'),
  ...modern('tools/call', 11, { name: 'Greeter', arguments: { prompt: 'x' }, requestState: 'nope' }, 'Greeter'),
  ...modern('no/such', 12, {}),
  ...modern('tools/list', 13, { cursor: 'x' }),
  ['POST', '/mcp', rpc({ id: 14, method: 'tools/list', params: { _meta: M } }), { ...json, 'mcp-method': 'tools/list' }],
  ['POST', '/mcp', rpc({ id: 15, method: 'tools/list', params: { _meta: M } }), { ...json, 'mcp-protocol-version': '2026-07-28', 'mcp-method': 'tools/call' }],
  ['POST', '/mcp', rpc({ id: 16, method: 'tools/call', params: { name: 'Greeter', arguments: { prompt: 'x' }, _meta: M } }), { ...json, 'mcp-protocol-version': '2026-07-28', 'mcp-method': 'tools/call', 'mcp-name': '=?base64?R3JlZXRlcg==?=' }],
  ['POST', '/mcp', rpc({ id: 17, method: 'tools/call', params: { name: 'Greeter', arguments: { prompt: 'x' }, _meta: M } }), { ...json, 'mcp-protocol-version': '2026-07-28', 'mcp-method': 'tools/call', 'mcp-name': 'Support' }],
  ['POST', '/mcp', rpc({ id: 18, method: 'tools/list', params: { _meta: { ...M, 'io.modelcontextprotocol/protocolVersion': '1999-01-01' } } }), { ...json, 'mcp-protocol-version': '1999-01-01', 'mcp-method': 'tools/list' }],
  ['POST', '/mcp', rpc({ id: 19, method: 'tools/list', params: { _meta: { 'io.modelcontextprotocol/protocolVersion': '2026-07-28' } } }), { ...json, 'mcp-protocol-version': '2026-07-28', 'mcp-method': 'tools/list' }],
  ['POST', '/mcp', rpc({ id: 20, method: 'tools/list' }), { ...json, 'mcp-protocol-version': '1999-01-01' }],
  ['POST', '/mcp', rpc({ id: 21, method: 'tools/list' }), { ...json, origin: 'https://evil.example' }],
  ['POST', '/mcp', rpc({ id: 22, method: 'tools/list' }), { ...json, origin: 'http://localhost:6274' }],
  ['POST', '/mcp', rpc({ id: 23, method: 'subscriptions/listen', params: { _meta: M, notifications: {} } }), { ...json, 'mcp-protocol-version': '2026-07-28', 'mcp-method': 'subscriptions/listen' }],
  ['DELETE', '/mcp'],
  ['POST', '/mcp', rpc({ method: 'notifications/cancelled', params: { requestId: 1 } })],
  ['POST', '/mcp', rpc({ id: 24, result: {} })],
  // the JSON-RPC shape (src/mcp-server.ts shapeError): each is a 400 that says what is wrong, with the id when it is one
  ['POST', '/mcp', JSON.stringify({ id: 25, method: 'ping' })], ['POST', '/mcp', rpc({ jsonrpc: '1.0', id: 26, method: 'ping' })],
  ['POST', '/mcp', rpc({ id: true, method: 'ping' })], ['POST', '/mcp', rpc({ id: 1.5, method: 'ping' })], ['POST', '/mcp', rpc({ id: null, method: 'ping' })],
  ['POST', '/mcp', rpc({ id: 27 })], ['POST', '/mcp', rpc({ id: 28, method: 5 })], ['POST', '/mcp', rpc({ method: ['x'] })],
]

/** tin serve's answer without the WebSocket endpoints (wasi:http has none; the native server has them). */
const noWs = (text: string, type: string | null, ws = false, path = '') => {
  // (/mcp answers compact JSON-RPC, with no endpoints to strip)
  if (ws || path === '/mcp' || !type?.startsWith('application/json')) return text
  const v = JSON.parse(text)
  const strip = (a: any) => a?.endpoints && delete a.endpoints.ws
  strip(v)
  v.agents?.forEach(strip)
  return JSON.stringify(v, null, 2) + '\n'
}

async function compare(port: number, ws = false) {
  const c = compile(app, 'app.tin', { serve: true })
  // /mcp's tools carry hints from the capability analysis, as tin serve gives them (a build computes its own)
  const js = createHandler({ wasm: new WebAssembly.Module(c.wasm as BufferSource), log: () => {}, mcp: { capabilities: mcpCapabilities(c.capabilities) } })
  for (const [method, path, body, headers] of cases) {
    const want = await js.fetch(new Request(`http://x${path}`, { method, body, headers }))
    const got = await fetch(`http://127.0.0.1:${port}${path}`, { method, body, headers })
    const what = `${method} ${path} ${body ?? ''}`
    assert.equal(got.status, want.status, what)
    assert.equal(got.headers.get('content-type'), want.headers.get('content-type'), what)
    assert.equal(got.headers.get('allow'), want.headers.get('allow'), what)
    assert.equal(await got.text(), noWs(await want.text(), want.headers.get('content-type'), ws, path), what)
  }
  // an event stream: the same events as tin serve (tool and tool_result too), byte for byte, and the same headers
  const sse = { accept: 'text/event-stream' }
  for (const [agent, body] of [['Greeter', 'stream me'], ['Support', 'what does a "teapot" cost? use price']]) {
    const want = await js.fetch(new Request(`http://x/agents/${agent}`, { method: 'POST', body, headers: sse }))
    const got = await fetch(`http://127.0.0.1:${port}/agents/${agent}`, { method: 'POST', body, headers: sse })
    for (const h of ['content-type', 'cache-control', 'x-accel-buffering']) assert.equal(got.headers.get(h), want.headers.get(h), `${agent} ${h}`)
    const text = await got.text()
    assert.equal(text, await want.text(), agent)
    if (agent === 'Support') assert.match(text, /^event: tool\ndata: \{"name":"price","input":\{"item":"teapot"\}\}\n\nevent: tool_result\n/)
  }
}

test('agent endpoints compile for hosts without JS; voice agents with an endpoint are refused with the reason', () => {
  assert.ok(compileWasiServer(app, 'app.tin').wasm.length > 0)
  assert.throws(() => compileWasiServer('/// v\nvoice agent V { model: "mock" }\nserver S grants [net.listen, model] {\n  agents: [V]\n  get "/" (req) => "x"\n}\n', 'v.tin'), (e: unknown) => e instanceof WasiServeError && /voice agent V has an endpoint/.test(e.message))
})

test('agent endpoints under `wasmtime serve` answer like tin serve', { skip: wasmtime ? false : 'wasmtime is not installed' }, async () => {
  const dir = mkdtempSync(join(tmpdir(), 'tin-nojs-ep-'))
  writeFileSync(join(dir, 'app.tin'), app)
  const b = spawnSync(join(root, 'bin/tin'), ['build', join(dir, 'app.tin'), '--target', 'wasi', '-o', join(dir, 'app.wasm')], { encoding: 'utf8' })
  assert.equal(b.status, 0, b.stderr)
  const port = await freePort()
  const p = spawn(wasmtime!, ['serve', '-S', 'cli', '--addr', `127.0.0.1:${port}`, join(dir, 'app.wasm')], { stdio: ['ignore', 'pipe', 'pipe'] })
  try {
    await ready(p, /Serving HTTP/)
    await compare(port)
  } finally {
    p.kill()
  }
})

test('agent endpoints of a native executable answer like tin serve', { skip: nativeAvailable() ? false : 'wasm2c (wabt) is not installed' }, async () => {
  const dir = mkdtempSync(join(tmpdir(), 'tin-nojs-ep-'))
  writeFileSync(join(dir, 'app.tin'), app)
  const b = spawnSync(join(root, 'bin/tin'), ['build', join(dir, 'app.tin'), '--native', '-o', join(dir, 'app')], { encoding: 'utf8' })
  assert.equal(b.status, 0, b.stderr)
  const port = await freePort()
  const p = spawn(join(dir, 'app'), ['--port', String(port)], { stdio: ['ignore', 'pipe', 'pipe'] })
  try {
    await ready(p, /listening on/)
    await compare(port, true)
  } finally {
    p.kill()
  }
})

test('agents and no main or server: `tin build --target wasi` makes a server with no agent endpoint, as tin deploy does; with the agent listed it answers like tin serve', { skip: wasmtime ? false : 'wasmtime is not installed' }, async () => {
  const bare = '/// Says hello.\nagent Hi { model: "mock" }\n'
  const listed = `${bare}server App grants [net.listen, model] { agents: [Hi] }\n`
  const dir = mkdtempSync(join(tmpdir(), 'tin-nojs-ep-'))
  for (const [name, src, open] of [['only', bare, false], ['listed', listed, true]] as const) {
    writeFileSync(join(dir, `${name}.tin`), src)
    const b = spawnSync(join(root, 'bin/tin'), ['build', join(dir, `${name}.tin`), '--target', 'wasi', '-o', join(dir, `${name}.wasm`)], { encoding: 'utf8' })
    assert.equal(b.status, 0, b.stderr)
    assert.equal(/^note: no agent has an endpoint in this build/m.test(b.stderr), !open, b.stderr)
    // the same module a JavaScript host would get: a build, so only listed agents (src/server-check.ts listedOnly)
    const c = compile(src, `${name}.tin`, { serve: true, deployed: true })
    const js = createHandler({ wasm: new WebAssembly.Module(c.wasm as BufferSource), log: () => {}, mcp: { capabilities: mcpCapabilities(c.capabilities) } })
    const port = await freePort()
    const p = spawn(wasmtime!, ['serve', '-S', 'cli', '--addr', `127.0.0.1:${port}`, join(dir, `${name}.wasm`)], { stdio: ['ignore', 'pipe', 'pipe'] })
    try {
      await ready(p, /Serving HTTP/)
      for (const [method, path, body] of [['GET', '/'], ['GET', '/agents/Hi'], ['POST', '/agents/Hi', 'hello'], ['POST', '/mcp', rpc({ id: 1, method: 'tools/list' })]] as const) {
        const want = await js.fetch(new Request(`http://x${path}`, { method, body }))
        const got = await fetch(`http://127.0.0.1:${port}${path}`, { method, body })
        if (path.startsWith('/agents/')) assert.equal(got.status, open ? 200 : 404, `${name} ${path}`)
        // with nothing to offer, no host has a /mcp at all: the same 404 in the same words
        if (path === '/mcp' && !open) assert.equal(got.status, 404)
        assert.equal(got.status, want.status, `${name} ${path}`)
        assert.equal(await got.text(), noWs(await want.text(), want.headers.get('content-type'), false, path), `${name} ${path}`)
      }
    } finally {
      p.kill()
    }
  }
  // a file with neither agents nor main is still the same error
  writeFileSync(join(dir, 'none.tin'), 'fn x() {}\n')
  const none = spawnSync(join(root, 'bin/tin'), ['build', join(dir, 'none.tin'), '--target', 'wasi', '-o', join(dir, 'none.wasm')], { encoding: 'utf8' })
  assert.equal(none.status, 1)
  assert.match(none.stderr, /no `fn main\(\)` found/)
})
