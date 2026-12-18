// Regression tests for bugs found in a review of the repository.
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { readFileSync } from 'node:fs'
import { mockModelCount } from '../src/wasi-agents.ts'

test('1.4 mockOnly counts model: "mock" from tokens, not comments or strings', () => {
  const src = `// model: "mock"
agent A { model: "anthropic:claude", system: "x" }
agent B { model: "mock" }
fn main() { print("model: \\"mock\\"") }
`
  assert.equal(mockModelCount(src), 1)
  assert.equal(mockModelCount('agent A { model: "mock" }\nagent B { model:"mock" }'), 2)
  assert.equal(mockModelCount('agent A { model: "mockery" }'), 0)
})

test('1.5 no stray build leftovers are tracked', () => {
  const files = execFileSync('git', ['ls-files'], { encoding: 'utf8' }).split('\n')
  for (const f of files) assert.ok(!/^(a|b)\.out$|^\.astro\/|^cloud\/\.wrangler\//.test(f), `tracked leftover: ${f}`)
})

test('1.2 tin serve resolves provider keys through providerEnv() (local secrets)', () => {
  const cli = readFileSync(new URL('../src/cli.ts', import.meta.url), 'utf8')
  assert.ok(!cli.includes('models: (e) => nodeModels(e)'), 'tin serve must not read keys from process.env only')
  assert.match(cli, /models: \(\) => nodeModels\(providerEnv\(\)\)/)
})

test('1.1 server { tools: [f] } are listed and callable over /mcp on tin serve', async () => {
  const { compile } = await import('../src/compiler.ts')
  const { createHandler } = await import('../src/serve.ts')
  const src = `/// Add two integers.
tool fn add(a: int, b: int): int => a + b
/// Fails on purpose.
tool fn nope(x: string): Result<string, string> => Err("no " + x)
agent Helper { model: "mock" }
server Api grants [net.listen, model] {
  agents: [Helper]
  tools: [add, nope]
  get "/" => "ok"
}
`
  const { wasm } = compile(src, 'app.tin')
  const h = createHandler({ wasm: new WebAssembly.Module(wasm as BufferSource), log: () => {} })
  const rpc = async (body: unknown) => (await (await h.fetch(new Request('http://tin.test/mcp', { method: 'POST', body: JSON.stringify(body), headers: { 'content-type': 'application/json' } }))).json()) as any
  const list = (await rpc({ jsonrpc: '2.0', id: 1, method: 'tools/list' })).result.tools
  assert.deepEqual(list.map((t: any) => t.name), ['Helper', 'add', 'nope'])
  assert.deepEqual(list[1].inputSchema, { type: 'object', properties: { a: { type: 'integer' }, b: { type: 'integer' } }, required: ['a', 'b'], additionalProperties: false })
  assert.equal(list[1].description, 'Add two integers.')
  const ok = (await rpc({ jsonrpc: '2.0', id: 2, method: 'tools/call', params: { name: 'add', arguments: { a: 2, b: 3 } } })).result
  assert.deepEqual(ok, { content: [{ type: 'text', text: '5' }], isError: false })
  const bad = (await rpc({ jsonrpc: '2.0', id: 3, method: 'tools/call', params: { name: 'nope', arguments: { x: 'way' } } })).result
  assert.equal(bad.isError, true)
  assert.match(bad.content[0].text, /no way/)
  const extra = (await rpc({ jsonrpc: '2.0', id: 4, method: 'tools/call', params: { name: 'add', arguments: { a: 1, b: 2, c: 3 } } })).result
  assert.equal(extra.isError, true)
})

test('1.1 WASI/native build server { tools } with the tools on /mcp (tests/nojs-mcp-tools.test.ts serves them), no longer a gap', async () => {
  const { compileWasiServer, noJsLast } = { ...(await import('../src/wasi-serve.ts')), ...(await import('../src/wasi-agents.ts')) } as any
  const { NO_JS_GAPS } = await import('../src/nojs-info.ts')
  const src = `/// Add two integers.\ntool fn add(a: int, b: int): int => a + b\nserver Api grants [net.listen] {\n  tools: [add]\n  get "/" => "ok"\n}\n`
  assert.ok(compileWasiServer(src, 'app.tin').wasm.length > 0)
  assert.match(noJsLast.serve, /fn __tin_mcp_fns\(\): string\[\] => \["add"\]/)
  assert.ok(!NO_JS_GAPS.some((g) => g.what.includes('server { tools }')))
})

test('1.3 tin.ad egress: mapped/unspecified/CGNAT/fe80::/10 literals refused; public ones allowed', async () => {
  const { egressAllowed } = await import('../cloud/platform.ts')
  for (const u of ['https://[::ffff:127.0.0.1]/', 'https://[::ffff:10.1.2.3]/', 'https://[::]/', 'https://100.64.0.1/', 'https://100.127.255.254/', 'https://[fe80::1]/', 'https://[febf::1]/', 'https://[fd00::1]/', 'https://[fc00::1]/', 'https://0.0.0.0/', 'https://[::127.0.0.1]/', 'https://[64:ff9b::a00:1]/', 'https://224.0.0.1/'])
    assert.equal(egressAllowed(u).ok, false, u)
  for (const u of ['https://8.8.8.8/', 'https://100.63.0.1/', 'https://100.128.0.1/', 'https://[2606:4700::1111]/', 'https://[::ffff:8.8.8.8]/', 'https://api.anthropic.com/v1'])
    assert.equal(egressAllowed(u).ok, true, u)
})

test('1.3 tin.ad egress: every redirect hop is checked, hops are capped, redirect: manual is kept', async () => {
  const { egressFetch } = await import('../cloud/platform.ts')
  const seen: string[] = []
  const send = (to: Record<string, string>) => async (r: Request) => {
    seen.push(`${r.method} ${r.url} ${r.redirect}`)
    const loc = to[r.url]
    return loc ? new Response(null, { status: 302, headers: { location: loc } }) : new Response('ok:' + r.url)
  }
  // a public server that redirects to tin.ad itself / a private address: refused at that hop
  let r = await egressFetch(new Request('https://evil.example/a'), send({ 'https://evil.example/a': 'https://api.tin.ad/v1/x' }))
  assert.equal(r.status, 403)
  assert.match(await r.text(), /redirect to api\.tin\.ad: tin\.ad deployments cannot call tin\.ad itself/)
  r = await egressFetch(new Request('https://evil.example/b'), send({ 'https://evil.example/b': 'https://[::ffff:127.0.0.1]/' }))
  assert.equal(r.status, 403)
  // a good chain is followed (relative location too), each hop sent with redirect: manual
  seen.length = 0
  r = await egressFetch(new Request('https://a.example/1'), send({ 'https://a.example/1': '/2', 'https://a.example/2': 'https://b.example/3' }))
  assert.equal(await r.text(), 'ok:https://b.example/3')
  assert.deepEqual(seen, ['GET https://a.example/1 manual', 'GET https://a.example/2 manual', 'GET https://b.example/3 manual'])
  // a loop is capped
  r = await egressFetch(new Request('https://l.example/'), send({ 'https://l.example/': 'https://l.example/' }), 3)
  assert.equal(r.status, 403)
  assert.match(await r.text(), /more than 3 redirects/)
  // the tenant asked for redirect: manual → it gets the 302 itself
  r = await egressFetch(new Request('https://evil.example/a', { redirect: 'manual' }), send({ 'https://evil.example/a': 'https://api.tin.ad/' }))
  assert.equal(r.status, 302)
  // the first URL is still checked
  assert.equal((await egressFetch(new Request('https://10.0.0.1/'), send({}))).status, 403)
})

test('3: tree-sitter grammar.js units are the lexer units (the header says the lists are shared)', async () => {
  const { DURATION_UNITS, FREQUENCY_UNITS, ANGLE_UNITS } = await import('../src/lexer.ts')
  const g = readFileSync(new URL('../editors/tree-sitter-tin/grammar.js', import.meta.url), 'utf8')
  const units = JSON.parse(/const UNITS = (\[[^\]]*\])/.exec(g)![1].replace(/'/g, '"')) as string[]
  assert.deepEqual([...units].sort(), [...DURATION_UNITS, ...FREQUENCY_UNITS, ...ANGLE_UNITS].map(([u]) => u).sort())
})

test('3: examples/start (read only by the docs start page) compiles', async () => {
  const { readdirSync, existsSync } = await import('node:fs')
  const dir = new URL('../examples/start/', import.meta.url)
  if (!existsSync(dir)) return
  const { compile } = await import('../src/compiler.ts')
  const { bundle } = await import('../src/modules.ts')
  const files = readdirSync(dir).filter((f) => f.endsWith('.tin') && !f.endsWith('.fails.tin'))
  assert.ok(files.length > 0)
  for (const f of files) {
    const path = new URL(f, dir).pathname
    const src = readFileSync(path, 'utf8')
    const j = bundle(path, src)
    assert.doesNotThrow(() => compile(j.src, path, { segments: j.segments, tests: true }), f)
  }
})

test('3: numbers quoted from bench/results in the feature rows match the files they cite', () => {
  const load = JSON.parse(readFileSync(new URL('../bench/results/load.json', import.meta.url), 'utf8'))
  const voice = JSON.parse(readFileSync(new URL('../bench/results/voice-live.json', import.meta.url), 'utf8'))
  // the feature rows are internal test data: docs/src/data/truth.json
  const status = readFileSync(new URL('../docs/src/data/truth.json', import.meta.url), 'utf8')
  const providers = readFileSync(new URL('../docs/src/data/providers.json', import.meta.url), 'utf8')
  const total = load.serve.reduce((n: number, r: any) => n + r.requests, 0)
  const wrong = load.serve.reduce((n: number, r: any) => n + r.wrong, 0)
  const cited = /load\.json\): [^"]*?([\d,]+) requests, (\d+) wrong answers/.exec(status)
  assert.ok(cited, 'truth.json cites bench/results/load.json')
  {
    assert.equal(Number(cited![1].replace(/,/g, '')), total, 'truth.json: total requests in bench/results/load.json')
    assert.equal(Number(cited![2]), wrong)
  }
  const answered = voice.runs.filter((r: any) => r.transcript && r.replyAudioS > 0).length
  for (const [page, s] of [['truth.json', status], ['providers.json', providers]] as const) {
    const m = /(\d+) of (\d+) calls answered[^'"]*voice-live\.json|voice-live\.json\): (\d+) of (\d+) calls answered/.exec(s)
    if (m) assert.deepEqual([Number(m[1] ?? m[3]), Number(m[2] ?? m[4])], [answered, voice.runs.length], page)
  }
})
