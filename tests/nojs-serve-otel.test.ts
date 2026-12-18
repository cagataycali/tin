// A server without JavaScript makes the same request spans as tin serve (src/serve.ts fetch): every request a SERVER
// span named for its route, continuing a caller's traceparent, with the server's telemetry attributes, the HTTP
// attributes and status, ERROR for 5xx; the agent endpoint's spans nest inside it. Console exporter, compared line by
// line with ids and durations normalised: native executable and `wasmtime serve` against tin serve.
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
const dir = mkdtempSync(join(tmpdir(), 'tin-serve-otel-'))
const wasmtime = [join(homedir(), '.wasmtime/bin/wasmtime'), 'wasmtime'].find((p) => spawnSync(p, ['--version']).status === 0)

const program = `type P = { x: int }

agent Helper { model: "mock" }

server App grants [net.listen, model] {
  telemetry: { attributes: { "deployment.environment": "test" } }
  agents: [Helper]
  get "/hello/:name" (req) => "hi {req.params["name"]}"
  get "/p" () => P { x: 1 }
  get "/boom" () => Response { status: 503, headers: mapOf([("x-a", "1")]), body: "down" }
  post "/echo" (req) => req.body
}
`
const TP = '0af7651916cd43dd8448eb211c80319c'
const requests: [string, string, Record<string, string>, string?][] = [
  ['GET', '/hello/ada', { 'user-agent': 'probe/1' }],
  ['GET', '/hello/bob', { traceparent: `00-${TP}-b7ad6b7169203331-01` }],
  ['GET', '/hello/cy', { traceparent: `00-${TP}-b7ad6b7169203331-00` }],
  ['GET', '/hello/dee', { traceparent: '00-00000000000000000000000000000000-b7ad6b7169203331-01' }],
  ['GET', '/p', {}],
  ['GET', '/boom', {}],
  ['GET', '/nope', {}],
  ['POST', '/p', {}],
  ['POST', '/echo', {}, 'x'],
  ['HEAD', '/p', {}],
  ['GET', '/healthz', {}],
  ['POST', '/agents/Helper', { 'content-type': 'application/json' }, '{"prompt": "hello"}'],
]

const wait = (ms: number) => new Promise((r) => setTimeout(r, ms))

/** Start the server, send every request in order, stop it: the [otel] lines, normalised. */
async function spans(cmd: string, args: string[], port: number): Promise<string[]> {
  const env = { ...process.env, OTEL_TRACES_EXPORTER: 'console', OTEL_BSP_SCHEDULE_DELAY: '20', PORT: String(port) }
  const p = spawn(cmd, args, { env, stdio: ['ignore', 'pipe', 'pipe'] })
  let log = ''
  p.stdout.on('data', (d) => (log += d))
  p.stderr.on('data', (d) => (log += d))
  try {
    for (let i = 0; i < 200; i++) {
      if (await fetch(`http://127.0.0.1:${port}/healthz`, { method: 'OPTIONS' }).then(() => true, () => false)) break
      await wait(50)
    }
    await wait(200)
    log = ''
    for (const [method, path, headers, body] of requests) {
      const r = await fetch(`http://127.0.0.1:${port}${path}`, { method, headers, body })
      await r.text()
      await wait(60)
    }
    await wait(300)
  } finally {
    p.kill()
  }
  // [otel] <trace8> <span>[ ← <parent>] name 1.2ms ...: the caller's trace and span stay recognisable, other ids don't
  // (wasmtime serve prefixes each instance's stderr with "stderr [n] :: ")
  return log.split('\n').map((l) => l.replace(/^stderr \[\d+\] :: /, '')).filter((l) => l.startsWith('[otel] ')).map((l) =>
    l.replace(/^\[otel\] (\w{8}) \w{16}(?: ← (\w{16}))?/, (_, t, par) => `[otel] ${t === TP.slice(0, 8) ? 'CALLER' : 'trace'}${par ? ` ← ${par === 'b7ad6b7169203331' ? 'CALLER' : 'parent'}` : ''}`)
      .replace(/ \d+\.\dms/, ''))
    // the agent's own spans: compared by name and nesting (their attributes are src/wasi-otel.ts's, see /ref/telemetry)
    .map((l) => (/ (invoke_agent|chat) /.test(l) ? l.replace(/^(\[otel\] [^ ]+(?: ← [^ ]+)? (?:invoke_agent|chat) \w+).*$/, '$1') : l))
}

test('request spans without JS: the same names, parents, attributes and status as tin serve', { skip: !nativeAvailable() && 'wasm2c (wabt) is not installed' }, async () => {
  const f = join(dir, 'app.tin')
  writeFileSync(f, program)
  const exe = join(dir, 'app')
  const b = spawnSync(tin, ['build', f, '--native', '-o', exe], { encoding: 'utf8' })
  assert.equal(b.status, 0, b.stderr)
  const want = await spans(tin, ['serve', f, '--port', '7811'], 7811)
  // OPTIONS for readiness made no span: the first line is the first request
  assert.match(want[0], /^\[otel\] trace GET \/hello\/:name deployment\.environment="test" http\.request\.method="GET" url\.path="\/hello\/ada"/)
  assert.ok(want.some((l) => l.startsWith('[otel] CALLER ← CALLER GET /hello/:name')), 'traceparent continued')
  assert.ok(!want.some((l) => l.includes('/hello/cy')), 'an unsampled caller: no span')
  assert.ok(want.some((l) => /GET \/boom ERROR "" .*error\.type="503"/.test(l)))
  assert.ok(want.some((l) => l.includes('← parent invoke_agent Helper')), 'the agent span nests in the request span')
  assert.deepEqual(await spans(exe, ['--port', '7812'], 7812), want)
  if (wasmtime) {
    const wasm = join(dir, 'app.wasm')
    const w = spawnSync(tin, ['build', f, '--target', 'wasi', '-o', wasm], { encoding: 'utf8' })
    assert.equal(w.status, 0, w.stderr)
    assert.deepEqual(await spans(wasmtime, ['serve', '-S', 'cli', '--env', 'OTEL_TRACES_EXPORTER=console', '--addr', '127.0.0.1:7813', wasm], 7813), want)
  }
})
