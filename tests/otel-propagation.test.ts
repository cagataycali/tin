// W3C trace context through Tin: a `server` request is a SERVER span that continues
// the caller's traceparent; agent spans are its children; fetch()/http() from Tin code and the providers
// written in Tin (tin-models.ts bridge) send the current span as traceparent; SSE responses end their span
// when the stream ends; 5xx marks the span; no telemetry = no header added.

import { test } from 'node:test'
import assert from 'node:assert/strict'
import { compile } from '../src/compiler.ts'
import { createHandler } from '../src/serve.ts'
import { MemoryExporter, SimpleProcessor, Tracer, parseTraceparent } from '../src/otel.ts'
import type { ReadableSpan, Telemetry } from '../src/otel.ts'
import { runTin } from './helpers.ts'
import { tinChat } from '../src/tin-models.ts'

function memTel(): { tel: Telemetry; mem: MemoryExporter } {
  const mem = new MemoryExporter()
  const p = new SimpleProcessor(mem)
  const tracer = new Tracer(p, { attrs: {} })
  p.tracer = tracer
  return { mem, tel: { tracer, captureContent: false, flush: () => p.flush(), shutdown: () => p.shutdown() } }
}
const CALLER = '00-4bf92f3577b34da6a3ce929d0e0e4736-00f067aa0ba902b7-01'
const byName = (s: ReadableSpan[], n: string) => s.find((x) => x.name === n)!

const APP = `
/// Answers support questions.
agent Support { model: "mock" }
server Api grants [net.listen(8080), net.fetch, model] {
  get "/hello/:name" (req) => "hi {req.params.at("name")}"
  post "/ask" (req) { Support(req.body) }
  get "/up" => match fetch("https://upstream.test/x") { Ok(b) => b, Err(e) => e }
  get "/boom" => { let xs = [1]; "{xs[3]}" }
}`

function app(tel: Telemetry, seen: Request[] = []) {
  const { wasm } = compile(APP, 'app.tin')
  const fetch = (async (url: string, init: RequestInit) => {
    seen.push(new Request(url, init))
    return new Response('upstream ok')
  }) as typeof globalThis.fetch
  return createHandler({ wasm: new WebAssembly.Module(wasm), log: () => {}, telemetry: tel, runtime: { fetch } })
}

test('a server request continues the caller trace: SERVER span named by route, agent spans beneath it', async () => {
  const { tel, mem } = memTel()
  const h = app(tel)
  const r = await h.fetch(new Request('http://tin.test/ask', { method: 'POST', body: 'tea?', headers: { traceparent: CALLER, tracestate: 'k=v', 'user-agent': 'curl/8' } }))
  assert.equal(await r.text(), 'mock: tea?')
  await tel.flush()
  const server = byName(mem.spans, 'POST /ask')
  assert.equal(server.kind, 2)
  assert.equal(server.ctx.traceId, '4bf92f3577b34da6a3ce929d0e0e4736')
  assert.equal(server.parentSpanId, '00f067aa0ba902b7')
  assert.equal(server.ctx.traceState, 'k=v')
  assert.deepEqual(
    [server.attrs['http.request.method'], server.attrs['http.route'], server.attrs['url.path'], server.attrs['http.response.status_code'], server.attrs['user_agent.original']],
    ['POST', '/ask', '/ask', 200, 'curl/8'],
  )
  const agent = byName(mem.spans, 'invoke_agent Support')
  assert.equal(agent.parentSpanId, server.ctx.spanId)
  assert.equal(agent.ctx.traceId, server.ctx.traceId)
  // a route with a parameter is named by its pattern, not the path (low cardinality)
  await h.fetch(new Request('http://tin.test/hello/ada'))
  await tel.flush()
  const hello = byName(mem.spans, 'GET /hello/:name')
  assert.equal(hello.attrs['url.path'], '/hello/ada')
  assert.equal(hello.parentSpanId, undefined) // no traceparent: a new trace
})

test('fetch() from a route carries the request span as traceparent; a 500 marks the span', async () => {
  const { tel, mem } = memTel()
  const seen: Request[] = []
  const h = app(tel, seen)
  const r = await h.fetch(new Request('http://tin.test/up', { headers: { traceparent: CALLER } }))
  assert.equal(await r.text(), 'upstream ok')
  await tel.flush()
  const server = byName(mem.spans, 'GET /up')
  const sent = parseTraceparent(seen[0].headers.get('traceparent'))!
  assert.equal(sent.traceId, server.ctx.traceId)
  assert.equal(sent.spanId, server.ctx.spanId)
  const boom = await h.fetch(new Request('http://tin.test/boom'))
  assert.equal(boom.status, 500)
  await tel.flush()
  const b = byName(mem.spans, 'GET /boom')
  assert.equal(b.status.code, 2)
  assert.equal(b.attrs['error.type'], '500')
  // 404s are not server errors
  await h.fetch(new Request('http://tin.test/nope'))
  await tel.flush()
  const nope = mem.spans.find((s) => s.attrs['url.path'] === '/nope')!
  assert.equal(nope.name, 'GET')
  assert.equal(nope.status.code, 0)
})

test('an SSE agent endpoint ends its span when the stream ends, and hands the flush to waitUntil', async () => {
  const { tel, mem } = memTel()
  const h = app(tel)
  const waits: Promise<unknown>[] = []
  const r = await h.fetch(new Request('http://tin.test/agents/Support', { method: 'POST', body: JSON.stringify({ prompt: 'hi' }), headers: { accept: 'text/event-stream', 'content-type': 'application/json' } }), {}, { waitUntil: (p) => waits.push(p) })
  assert.match(r.headers.get('content-type')!, /event-stream/)
  assert.equal(mem.spans.find((s) => s.name === 'POST /agents/Support'), undefined) // still streaming
  const text = await r.text()
  assert.match(text, /done/)
  await Promise.all(waits)
  assert.equal(waits.length, 1)
  const span = byName(mem.spans, 'POST /agents/Support')
  assert.equal(span.attrs['http.route'], '/agents/Support')
  assert.ok(byName(mem.spans, 'invoke_agent Support').parentSpanId === span.ctx.spanId)
})

test('http() inside an agent tool sends the execute_tool span; with no telemetry no traceparent is added', async () => {
  const src = `
/// Look something up.
tool fn look(q: string): string => match fetch("https://api.test/lookup") { Ok(b) => b, Err(e) => e }
agent A {
  model: "mock"
  tools: [look]
}
fn main() { print(A("look \\"x\\"")) }`
  const seen: Request[] = []
  const fetch = (async (url: string, init: RequestInit) => (seen.push(new Request(url, init)), new Response('found'))) as typeof globalThis.fetch
  const { tel, mem } = memTel()
  const r = await runTin(src, { telemetry: tel, fetch })
  assert.equal(r.error, undefined, r.error)
  await tel.flush()
  const tool = byName(mem.spans, 'execute_tool look')
  assert.equal(parseTraceparent(seen[0].headers.get('traceparent'))!.spanId, tool.ctx.spanId)
  seen.length = 0
  await runTin(src, { fetch })
  assert.equal(seen[0].headers.get('traceparent'), null)
})

test('a provider written in Tin sends the chat span as traceparent on its model request', async () => {
  const seen: Request[] = []
  const fetch = (async (url: string, init: RequestInit) => {
    seen.push(new Request(url, init))
    const sse = [
      `event: message_start\ndata: {"type":"message_start","message":{"id":"msg_1","model":"claude-x","usage":{"input_tokens":3,"output_tokens":0}}}`,
      `event: content_block_start\ndata: {"type":"content_block_start","index":0,"content_block":{"type":"text","text":""}}`,
      `event: content_block_delta\ndata: {"type":"content_block_delta","index":0,"delta":{"type":"text_delta","text":"hi"}}`,
      `event: content_block_stop\ndata: {"type":"content_block_stop","index":0}`,
      `event: message_delta\ndata: {"type":"message_delta","delta":{"stop_reason":"end_turn"},"usage":{"output_tokens":1}}`,
      `event: message_stop\ndata: {"type":"message_stop"}`,
    ].join('\n\n') + '\n\n'
    return new Response(sse, { headers: { 'content-type': 'text/event-stream' } })
  }) as typeof globalThis.fetch
  const chat = tinChat('anthropic', { apiKey: 'k', baseUrl: 'https://api.anthropic.test' }, { fetch })
  const { tel, mem } = memTel()
  const r = await runTin(`agent A { model: "anthropic:claude-x" }\nfn main() { print(A("hello")) }`, { telemetry: tel, models: () => ({ chat, model: 'claude-x' }) })
  assert.equal(r.out, 'hi\n', r.error)
  await tel.flush()
  const span = byName(mem.spans, 'chat claude-x')
  assert.equal(parseTraceparent(seen[0].headers.get('traceparent'))!.spanId, span.ctx.spanId)
  assert.equal(span.attrs['gen_ai.request.stream'], true) // B1: the Tin providers always stream
})

test('telemetry: on a server adds attributes to request spans and samples new traces; constants only', async () => {
  const { tel, mem } = memTel()
  const src = `
agent A { model: "mock" }
server Api grants [net.listen, model] {
  telemetry: { attributes: { "deployment.environment.name": "prod", team: "core" }, sample: 0 }
  get "/x" => "x"
}`
  const { wasm } = compile(src, 'app.tin')
  const h = createHandler({ wasm: new WebAssembly.Module(wasm), log: () => {}, telemetry: tel })
  await h.fetch(new Request('http://tin.test/x'))
  await tel.flush()
  assert.equal(mem.spans.length, 0) // sample: 0 drops new traces
  await h.fetch(new Request('http://tin.test/x', { headers: { traceparent: CALLER } }))
  await tel.flush()
  const s = byName(mem.spans, 'GET /x') // a sampled caller wins
  assert.equal(s.attrs['deployment.environment.name'], 'prod')
  assert.equal(s.attrs.team, 'core')
  assert.throws(() => compile(src.replace('"core"', 'env("TEAM")'), 'app.tin'), /a server takes constant values/)
  assert.throws(() => compile(src.replace('sample: 0', 'content: true'), 'app.tin'), /telemetry.content is set per agent/)
})

test('telemetry: on an agent adds attributes, samples its new traces, overrides content capture; providers never see it', async () => {
  const seen: any[] = []
  const chat = (async (req: any) => (seen.push(req), { content: [{ type: 'text', text: 'ok' }], stop: 'end', inputTokens: 1, outputTokens: 1 })) as any
  const { tel, mem } = memTel()
  const r = await runTin(
    `agent A {
  model: "anthropic:claude-x"
  effort: high
  telemetry: { attributes: { team: "billing", tier: env("TIER") }, content: true }
}
agent Q {
  model: "anthropic:claude-x"
  telemetry: { sample: 0 }
}
fn main() { print(A("hi")); print(Q("hey")) }`,
    { telemetry: tel, models: () => ({ chat, model: 'claude-x' }), env: (n) => (n === 'TIER' ? 'gold' : undefined) },
  )
  assert.equal(r.out, 'ok\nok\n', r.error)
  await tel.flush()
  const a = byName(mem.spans, 'invoke_agent A')
  assert.deepEqual([a.attrs.team, a.attrs.tier], ['billing', 'gold'])
  assert.ok(a.attrs['gen_ai.input.messages']) // content: true without the env var
  assert.equal(mem.spans.find((s) => s.name === 'invoke_agent Q'), undefined)
  assert.deepEqual(seen[0].options, { effort: 'high' })
  assert.equal(seen[1].options, undefined)
  assert.throws(() => compile(`agent A {\n  model: "mock"\n  telemetry: { sample: 2 }\n}\nfn main() {}`, 'a.tin'), /telemetry.sample: expected a number from 0 to 1/)
  assert.throws(() => compile(`agent A {\n  model: "mock"\n  telemetry: { color: "red" }\n}\nfn main() {}`, 'a.tin'), /telemetry: unknown field 'color'/)
})
