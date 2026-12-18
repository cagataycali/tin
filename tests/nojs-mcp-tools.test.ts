// A server's own tool fns on /mcp without JavaScript (src/wasi-endpoints.ts servedTools, compiler/serve.tin): listed
// beside its agents with the schema a model sees and hints from what each can reach, called through the agents' dispatch
// (arguments decoded to the parameter types, one it does not take refused, a panic answered as the call's error), under
// `wasmtime serve` and as a native executable, compared with tin serve (src/serve.ts) answer by answer; and tinc writes
// the same router and runtime text the TypeScript compiler writes.
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { spawn, spawnSync, type ChildProcess } from 'node:child_process'
import { mkdtempSync, writeFileSync } from 'node:fs'
import { createServer } from 'node:net'
import { homedir, tmpdir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import { compile } from '../src/compiler.ts'
import { nativeAvailable } from '../src/native.ts'
import { createHandler, mcpCapabilities } from '../src/serve.ts'
import { noJsLast } from '../src/wasi-agents.ts'
import { compileWasiServer } from '../src/wasi-serve.ts'
import { shimDataEnd, shimTableEnd } from '../src/wasi.ts'
import { nativeTinc } from './tinc-native.ts'

const root = join(import.meta.dirname, '..')
const wasmtime = [join(homedir(), '.wasmtime/bin/wasmtime'), 'wasmtime'].find((p) => spawnSync(p, ['--version']).status === 0)

const APP = `type Point = { x: int, y: int }

/// The local time in a city (a toy clock).
tool fn clock(city: string): string => "12:00 in {city}"

/// Add two integers.
tool fn add(a: int, b: int): int => a + b

/// A point from its coordinates. The rest of the doc is not the title.
tool fn point(x: int, y: int): Point => Point { x, y }

/// Divide, refusing zero.
tool fn divide(a: int, b: int): Result<int, string> => if b == 0 { Err("no dividing by zero") } else { Ok(a / b) }

/// Greet someone, by name when one is given.
tool fn greet(name: Option<string>): string => match name {
  Some(n) => "hi {n}"
  None => "hi"
}

/// Fails when asked to.
tool fn boom(why: string): string {
  if why.len > 0 { panic(why) }
  "fine"
}

/// Says hello.
agent Greeter { model: "mock" }

server Kit grants [net.listen(8080), model] {
  agents: [Greeter]
  tools: [clock, add, point, divide, greet, boom]
  get "/hi" (req) => "hi"
}
`
/** Only tool fns: no agent anywhere, so the agent runtime comes along for the dispatch alone. */
const BARE = `/// The local time in a city (a toy clock).
tool fn clock(city: string): string => "12:00 in {city}"

server Clock grants [net.listen(8080)] {
  tools: [clock]
  get "/" (req) => "hello"
}
`

const freePort = () => new Promise<number>((done) => {
  const s = createServer().listen(0, '127.0.0.1', () => {
    const p = (s.address() as { port: number }).port
    s.close(() => done(p))
  })
})
const ready = (p: ChildProcess, re: RegExp) => new Promise<void>((done, fail) => {
  let log = ''
  const seen = (d: Buffer) => ((log += d), re.test(log) && done())
  p.stdout!.on('data', seen)
  p.stderr!.on('data', seen)
  p.on('exit', () => fail(new Error(`the server exited: ${log}`)))
})

const json = { 'content-type': 'application/json' }
const rpc = (m: object) => JSON.stringify({ jsonrpc: '2.0', ...m })
const call = (id: number, name: string, args?: unknown) => rpc({ id, method: 'tools/call', params: args === undefined ? { name } : { name, arguments: args } })
const M = { 'io.modelcontextprotocol/protocolVersion': '2026-07-28', 'io.modelcontextprotocol/clientCapabilities': {} }
const modern = (method: string, id: number, params: object, name?: string): [string, string, string, Record<string, string>] =>
  ['POST', '/mcp', rpc({ id, method, params: { ...params, _meta: M } }), { ...json, 'mcp-protocol-version': '2026-07-28', 'mcp-method': method, ...(name ? { 'mcp-name': name } : {}) }]
const cases: [string, string, string?, Record<string, string>?][] = [
  ['GET', '/'],
  ['POST', '/mcp', rpc({ id: 1, method: 'initialize', params: { protocolVersion: '2025-06-18' } })],
  ['POST', '/mcp', rpc({ id: 2, method: 'tools/list' })],
  ['POST', '/mcp', call(3, 'clock', { city: 'Oslo' })],
  ['POST', '/mcp', call(4, 'add', { a: 2, b: 3 })],
  ['POST', '/mcp', call(5, 'add', { a: '2', b: 3 })],
  ['POST', '/mcp', call(6, 'add', { a: 1 })],
  ['POST', '/mcp', call(7, 'add', { a: 1, b: 2, c: 3, d: 4 })],
  ['POST', '/mcp', call(8, 'add', { a: 1, b: 2, c: 3 })],
  ['POST', '/mcp', call(9, 'add', [1, 2])],
  ['POST', '/mcp', call(10, 'add', null)],
  ['POST', '/mcp', call(11, 'add')],
  ['POST', '/mcp', call(12, 'add', 'a=1')],
  ['POST', '/mcp', call(13, 'point', { x: 1, y: 2 })],
  ['POST', '/mcp', call(14, 'divide', { a: 6, b: 0 })],
  ['POST', '/mcp', call(15, 'divide', { a: 6, b: 3 })],
  ['POST', '/mcp', call(16, 'greet', {})],
  ['POST', '/mcp', call(17, 'greet', { name: 'Ada' })],
  ['POST', '/mcp', call(18, 'boom', { why: 'bang' })],
  ['POST', '/mcp', call(19, 'boom', { why: '' })],
  ['POST', '/mcp', call(20, 'Greeter', { prompt: 'hi from mcp' })],
  ['POST', '/mcp', call(21, 'Ghost', {})],
  ['POST', '/mcp', call(22, 'add', { 2: 'x', b: 1, 1: 'y', a: 1 })],
  // the same key twice: the last value, as JSON.parse reads it
  ['POST', '/mcp', '{"jsonrpc":"2.0","id":23,"method":"tools/call","params":{"name":"add","arguments":{"a":1,"b":2,"a":5}}}'],
  modern('tools/list', 24, {}),
  modern('tools/call', 25, { name: 'add', arguments: { a: 40, b: 2 } }, 'add'),
  modern('tools/call', 26, { name: 'divide', arguments: { a: 1, b: 0 } }, 'divide'),
  modern('tools/call', 27, { name: 'add', arguments: { a: 1, b: 2 }, requestState: 'nope' }, 'add'),
]

/** tin serve's answer without the WebSocket endpoints (wasi:http has none; the native server has them). */
const noWs = (text: string, type: string | null, ws: boolean, path: string) => {
  if (ws || path === '/mcp' || !type?.startsWith('application/json')) return text
  const v = JSON.parse(text)
  const strip = (a: any) => a?.endpoints && delete a.endpoints.ws
  strip(v)
  v.agents?.forEach(strip)
  return JSON.stringify(v, null, 2) + '\n'
}

async function compare(src: string, port: number, ws: boolean, only?: typeof cases) {
  const c = compile(src, 'app.tin', { serve: true })
  const js = createHandler({ wasm: new WebAssembly.Module(c.wasm as BufferSource), log: () => {}, mcp: { capabilities: mcpCapabilities(c.capabilities) } })
  for (const [method, path, body, headers] of only ?? cases) {
    const want = await js.fetch(new Request(`http://x${path}`, { method, body, headers: headers ?? json }))
    const got = await fetch(`http://127.0.0.1:${port}${path}`, { method, body, headers: headers ?? json })
    const what = `${method} ${path} ${body ?? ''}`
    assert.equal(got.status, want.status, what)
    assert.equal(got.headers.get('content-type'), want.headers.get('content-type'), what)
    assert.equal(await got.text(), noWs(await want.text(), want.headers.get('content-type'), ws, path), what)
  }
}

/** The calls a built server answers itself, checked by value (what the comparison holds both hosts to). */
async function spot(port: number) {
  const post = async (body: string) => (await (await fetch(`http://127.0.0.1:${port}/mcp`, { method: 'POST', body, headers: json })).json()).result
  const list = (await post(rpc({ id: 1, method: 'tools/list' }))).tools
  assert.deepEqual(list.map((t: any) => t.name), ['Greeter', 'clock', 'add', 'point', 'divide', 'greet', 'boom'])
  assert.equal(list[3].title, 'A point from its coordinates')
  assert.deepEqual(list[5].inputSchema.required, [])
  assert.deepEqual(await post(call(2, 'add', { a: 2, b: 3 })), { content: [{ type: 'text', text: '5' }], isError: false })
  assert.deepEqual(await post(call(3, 'divide', { a: 1, b: 0 })), { content: [{ type: 'text', text: 'no dividing by zero' }], isError: true })
  assert.match((await post(call(4, 'boom', { why: 'bang' }))).content[0].text, /^Error: bang/)
  assert.equal((await post(call(5, 'add', { a: 1, b: 2, c: 3 }))).content[0].text, "Error: unknown argument 'c' (add takes: a, b)")
}

async function serveWasm(src: string, run: (port: number) => Promise<void>) {
  const dir = mkdtempSync(join(tmpdir(), 'tin-mcp-tools-'))
  writeFileSync(join(dir, 'app.tin'), src)
  const b = spawnSync(join(root, 'bin/tin'), ['build', join(dir, 'app.tin'), '--target', 'wasi', '-o', join(dir, 'app.wasm')], { encoding: 'utf8' })
  assert.equal(b.status, 0, b.stderr)
  const port = await freePort()
  const p = spawn(wasmtime!, ['serve', '-S', 'cli', '--addr', `127.0.0.1:${port}`, join(dir, 'app.wasm')], { stdio: ['ignore', 'pipe', 'pipe'] })
  try {
    await ready(p, /Serving HTTP/)
    await run(port)
  } finally {
    p.kill()
  }
}

async function serveNative(src: string, run: (port: number) => Promise<void>) {
  const dir = mkdtempSync(join(tmpdir(), 'tin-mcp-tools-'))
  writeFileSync(join(dir, 'app.tin'), src)
  const b = spawnSync(join(root, 'bin/tin'), ['build', join(dir, 'app.tin'), '--native', '-o', join(dir, 'app')], { encoding: 'utf8' })
  assert.equal(b.status, 0, b.stderr)
  const port = await freePort()
  const p = spawn(join(dir, 'app'), ['--port', String(port)], { stdio: ['ignore', 'pipe', 'pipe'] })
  try {
    await ready(p, /listening on/)
    await run(port)
  } finally {
    p.kill()
  }
}

const bareCases: typeof cases = [['GET', '/'], ['POST', '/mcp', rpc({ id: 1, method: 'tools/list' })], ['POST', '/mcp', call(2, 'clock', { city: 'Oslo' })], ['POST', '/mcp', call(3, 'clock', { town: 'Oslo' })], ['GET', '/agents/Clock']]

test('a server\'s tool fns on /mcp under `wasmtime serve` answer like tin serve, with agents and without', { skip: wasmtime ? false : 'wasmtime is not installed' }, async () => {
  await serveWasm(APP, async (port) => {
    await compare(APP, port, false)
    await spot(port)
  })
  await serveWasm(BARE, (port) => compare(BARE, port, false, bareCases))
})

test('a server\'s tool fns on /mcp of a native executable answer like tin serve, with agents and without', { skip: nativeAvailable() ? false : 'wasm2c (wabt) is not installed' }, async () => {
  await serveNative(APP, async (port) => {
    await compare(APP, port, true)
    await spot(port)
  })
  await serveNative(BARE, (port) => compare(BARE, port, true, bareCases))
})

test('tinc build --native writes the router and dispatch tin build writes for a server\'s tool fns', { skip: nativeAvailable() ? false : 'wasm2c (wabt) is not installed', timeout: 600_000 }, () => {
  const t = nativeTinc()
  const d = mkdtempSync(join(tmpdir(), 'tinc-mcp-tools-'))
  for (const [name, src] of [['app.tin', APP], ['bare.tin', BARE]]) {
    const f = join(d, name)
    writeFileSync(f, src)
    compileWasiServer(src, f, { dataStart: shimDataEnd('abiserve'), tableStart: shimTableEnd('abiserve'), backtrace: true, deployed: true, sourceDir: dirname(resolve(f)) }, true)
    const want = noJsLast.serve + '\n' + noJsLast.source + '\n'
    const r = spawnSync(t.exe, ['build', name, '--native', '-o', name + '.exe'], { cwd: d, encoding: 'utf8', env: { ...t.env, PWD: d, TINC_DUMP_NOJS: '1' }, timeout: 300000 })
    assert.equal(r.status, 0, r.stderr.slice(-2000))
    assert.ok(r.stderr.startsWith(want), name)
  }
})
