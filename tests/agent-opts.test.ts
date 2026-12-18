// Agent request options (src/agent-opts.ts → agent_opts → req.options → std/models/anthropic.tin): what reaches the
// wire for each option, and the compile errors for options that can't work. Scripted fetch; no network.

import { test } from 'node:test'
import assert from 'node:assert/strict'
import { compile } from '../src/compiler.ts'
import { fetchModels } from '../src/fetch-provider.ts'
import { lines } from './helpers.ts'

type Call = { url: string; headers: Record<string, string>; body: any }

function sse(events: any[]): ReadableStream<Uint8Array> {
  const bytes = new TextEncoder().encode(events.map((e) => `event: ${e.type}\ndata: ${JSON.stringify(e)}\n\n`).join(''))
  return new ReadableStream({ start(c) { c.enqueue(bytes); c.close() } })
}

const reply = (text: string, stop = 'end_turn') => [
  { type: 'message_start', message: { id: 'm', usage: { input_tokens: 5, output_tokens: 0 } } },
  { type: 'content_block_start', index: 0, content_block: { type: 'text', text: '' } },
  { type: 'content_block_delta', index: 0, delta: { type: 'text_delta', text } },
  { type: 'content_block_stop', index: 0 },
  { type: 'message_delta', delta: { stop_reason: stop }, usage: { output_tokens: 3 } },
  { type: 'message_stop' },
]

function capture(calls: Call[]): typeof fetch {
  return (async (url: string, init: any) => {
    const headers: Record<string, string> = {}
    for (const [k, v] of Object.entries(init.headers as Record<string, string>)) headers[k] = v
    calls.push({ url, headers, body: JSON.parse(init.body) })
    return new Response(sse(reply('ok')), { status: 200, headers: { 'content-type': 'text/event-stream' } })
  }) as any
}

async function wire(decl: string, env: Record<string, string> = {}): Promise<Call> {
  const calls: Call[] = []
  const src = `/// Look a word up.\ntool fn lookup(q: string): string => q\n${decl}\nfn main() { print(A("hi")) }\n`
  const out = await lines(src, { models: fetchModels({ apiKey: 'k', fetch: capture(calls) }), env: (k: string) => env[k] ?? '' } as any)
  assert.equal(out[0], 'ok')
  assert.equal(calls.length, 1)
  return calls[0]
}

test('agent options: every Messages option reaches the request', async () => {
  const c = await wire(`agent A {
  model: "claude-sonnet-4-6"
  tokenBudget: 3000
  thinking: budget(2000)
  thinkingDisplay: omitted
  interleaved: true
  effort: high
  stop: ["END", "STOP"]
  toolChoice: auto
  parallelTools: false
  cache: { ttl: 1h }
  headers: { "x-trace": "t-1", "anthropic-beta": "context-1m-2025-08-07" }
  betas: ["fast-mode-2026-02-01"]
  metadata: { userId: "u-7" }
  serviceTier: standardOnly
  speed: fast
  inferenceGeo: "us"
  body: { container: "c-1", context_management: { edits: [] } }
  tools: [lookup]
}`)
  const b = c.body
  assert.deepEqual(b.thinking, { type: 'enabled', budget_tokens: 2000, display: 'omitted' })
  assert.deepEqual(b.output_config, { effort: 'high' })
  assert.deepEqual(b.stop_sequences, ['END', 'STOP'])
  assert.deepEqual(b.tool_choice, { type: 'auto', disable_parallel_tool_use: true })
  assert.deepEqual(b.system, undefined)
  assert.deepEqual(b.tools.at(-1).cache_control, { type: 'ephemeral', ttl: '1h' })
  assert.deepEqual(b.messages.at(-1).content.at(-1).cache_control, { type: 'ephemeral', ttl: '1h' })
  assert.deepEqual(b.metadata, { user_id: 'u-7' })
  assert.equal(b.service_tier, 'standard_only')
  assert.equal(b.speed, 'fast')
  assert.equal(b.inference_geo, 'us')
  assert.equal(b.container, 'c-1')
  assert.deepEqual(b.context_management, { edits: [] })
  assert.equal(b.temperature, undefined)
  assert.equal(c.headers['x-trace'], 't-1')
  // betas from betas:, interleaved and headers: in one header, no duplicates
  assert.equal(c.headers['anthropic-beta'], 'context-1m-2025-08-07,interleaved-thinking-2025-05-14,fast-mode-2026-02-01')
  assert.equal(c.headers['x-api-key'], 'k')
})

test('agent options: run-time values, adaptive thinking, cache off, auto + no parallel tools', async () => {
  const c = await wire(`agent A {
  model: "claude-sonnet-4-6"
  thinking: adaptive
  cache: off
  parallelTools: false
  headers: { "X-Trace": env("TRACE") }
  metadata: { userId: env("USER_ID") }
  stop: [env("STOP")]
  tools: [lookup]
}`, { TRACE: 'abc', USER_ID: 'u9', STOP: '##' })
  assert.deepEqual(c.body.thinking, { type: 'adaptive' })
  assert.deepEqual(c.body.tool_choice, { type: 'auto', disable_parallel_tool_use: true })
  assert.equal(JSON.stringify(c.body).includes('cache_control'), false)
  assert.equal(c.headers['X-Trace'], 'abc')
  assert.deepEqual(c.body.metadata, { user_id: 'u9' })
  assert.deepEqual(c.body.stop_sequences, ['##'])
})

test('agent options: headers replace the defaults in any case, body is merged last', async () => {
  const c = await wire(`agent A {
  model: "claude-haiku-4-5"
  thinking: off
  headers: { "Anthropic-Version": "2026-10-21" }
  body: { max_tokens: 77, metadata: { user_id: "b" } }
}`)
  assert.equal(c.headers['Anthropic-Version'], '2026-10-21')
  assert.equal(c.headers['anthropic-version'], undefined)
  assert.equal(c.body.max_tokens, 77)
  assert.deepEqual(c.body.thinking, { type: 'disabled' })
  assert.deepEqual(c.body.metadata, { user_id: 'b' })
})

const err = (body: string) => {
  try {
    compile(`/// Look.\ntool fn lookup(q: string): string => q\nagent A {\n${body}\n  tools: [lookup]\n}\nfn main() { print(A("hi")) }\n`)
  } catch (e: any) {
    return e.message as string
  }
  return 'compiled'
}

test('agent options: compile errors say what to write', () => {
  assert.match(err('thinking: sometimes'), /thinking: expected adaptive, betweenTools, off, budget\(tokens\)/)
  assert.match(err('thinking: budget(100)'), /at least 1024/)
  assert.match(err('effort: extreme'), /effort: expected none, minimal, low, medium, high, xhigh, max/)
  // the right word in quotes: say so, and the fix drops the quotes
  assert.match(err('effort: "low"'), /effort: low is a word here, not a string[^]*write it without quotes: effort: low/)
  assert.match(err('effort: "extreme"'), /effort: expected none, minimal, low/)
  assert.match(err('model: "anthropic:claude-haiku-4-5"\n  temperature: 0.2'), /removed temperature, top_p and top_k/)
  assert.match(err('model: "claude-haiku-4-5"\n  topP: 0.9'), /removed temperature, top_p and top_k/)
  assert.match(err('toolChoice: search'), /'search' is not auto, any, none or one of this agent's tools/)
  assert.match(err('model: "claude-haiku-4-5"\n  thinking: adaptive\n  toolChoice: any'), /cannot be combined with thinking/)
  assert.match(err('cache: { ttl: 2min }'), /ttl is 5min or 1h/)
  assert.match(err('headers: { "bad header": "x" }'), /not a valid header name/)
  assert.match(err('headers: { "Content-Type": "x" }'), /set by the HTTP client/)
  assert.match(err('effort: low\n  effort: high'), /'effort' is given twice/)
  assert.match(err('thinkingDisplay: omitted'), /needs thinking/)
  assert.match(err('metadata: { user: "x" }'), /unknown field 'user'/)
  assert.match(err('stop: "END"'), /expected a list of strings|expected a string/)
  assert.match(err('sampling: 3'), /unknown agent field 'sampling'/)
  assert.equal(err('temperature: 0.2\n  topK: 5'), 'compiled')
})

// ── the other providers: headers + body everywhere, the rest mapped or refused ─────────────────────

import { nodeModels } from '../src/providers.ts'
import { runTin } from './helpers.ts'

async function sent(model: string, opts: string, env: Record<string, string>): Promise<{ call: Call; error?: string }> {
  const calls: Call[] = []
  const fetch = (async (url: string, init: any) => {
    const headers: Record<string, string> = {}
    const h = init.headers
    if (h instanceof Headers) h.forEach((v, k) => (headers[k] = v))
    else for (const [k, v] of Array.isArray(h) ? h : Object.entries(h)) headers[k] = v as string
    calls.push({ url, headers, body: JSON.parse(typeof init.body === 'string' ? init.body : new TextDecoder().decode(init.body)) })
    return new Response('{"error":{"message":"captured"}}', { status: 400 })
  }) as any
  const src = `/// Look a word up.\ntool fn lookup(q: string): string => q\nagent A {\n  model: "${model}"\n${opts}\n  tools: [lookup]\n}\nfn main() { print(A("hi")) }\n`
  const r = await runTin(src, { models: nodeModels((n) => env[n], { fetch }) })
  return { call: calls[0], error: calls.length ? undefined : r.error }
}

const COMMON = '  temperature: 0.3\n  stop: ["END"]\n  toolChoice: lookup\n  parallelTools: false\n  headers: { "x-trace": "t" }\n  body: { seed: 7 }'

test('agent options: OpenAI-compatible, Gemini, Ollama and Bedrock send headers + body and map the rest', async () => {
  const oa = (await sent('openai:gpt-x', COMMON, { OPENAI_API_KEY: 'k', OPENAI_API: 'chat' })).call
  assert.equal(oa.headers['x-trace'], 't')
  assert.equal(oa.body.seed, 7)
  assert.equal(oa.body.temperature, 0.3)
  assert.deepEqual(oa.body.stop, ['END'])
  assert.deepEqual(oa.body.tool_choice, { type: 'function', function: { name: 'lookup' } })
  assert.equal(oa.body.parallel_tool_calls, false)

  const ge = (await sent('gemini:gemini-x', COMMON.replace('  parallelTools: false\n', '') + '\n  thinking: budget(2048)', { GEMINI_API_KEY: 'k' })).call
  assert.equal(ge.headers['x-trace'], 't')
  assert.equal(ge.body.seed, 7)
  assert.equal(ge.body.generationConfig.temperature, 0.3)
  assert.deepEqual(ge.body.generationConfig.stopSequences, ['END'])
  assert.deepEqual(ge.body.generationConfig.thinkingConfig, { thinkingBudget: 2048, includeThoughts: true })
  assert.deepEqual(ge.body.toolConfig, { functionCallingConfig: { mode: 'ANY', allowedFunctionNames: ['lookup'] } })

  const br = (await sent('bedrock:us.anthropic.claude-haiku-4-5-20251001-v1:0', COMMON.replace('  parallelTools: false\n', '').replace('toolChoice: lookup', 'toolChoice: auto') + '\n  thinking: budget(2048)\n  betas: ["context-1m-2025-08-07"]', { AWS_BEARER_TOKEN_BEDROCK: 'k' })).call
  assert.equal(br.headers['x-trace'], 't')
  assert.equal(br.body.seed, 7)
  assert.equal(br.body.inferenceConfig.temperature, 0.3)
  assert.deepEqual(br.body.inferenceConfig.stopSequences, ['END'])
  assert.deepEqual(br.body.toolConfig.toolChoice, { auto: {} })
  assert.deepEqual(br.body.additionalModelRequestFields.thinking, { type: 'enabled', budget_tokens: 2048 })
  assert.deepEqual(br.body.additionalModelRequestFields.anthropic_beta, ['context-1m-2025-08-07'])
})

test('agent options: an option a provider has no equivalent for fails the call, it is never dropped', async () => {
  const r = await runTin(`agent A {\n  model: "openai:gpt-x"\n  topK: 5\n}\nfn main() { print(A("hi")) }\n`, { models: nodeModels((n) => ({ OPENAI_API_KEY: 'k', OPENAI_API: 'chat' } as Record<string, string>)[n], { fetch: (async () => new Response('', { status: 500 })) as any }) })
  assert.match(r.error ?? '', /openai has no 'topK' option/)
  const b = await runTin(`agent A {\n  model: "bedrock:amazon.nova-lite-v1:0"\n  thinking: adaptive\n}\nfn main() { print(A("hi")) }\n`, { models: nodeModels((n) => ({ AWS_BEARER_TOKEN_BEDROCK: 'k' })[n], { fetch: (async () => new Response('', { status: 500 })) as any }) })
  assert.match(b.error ?? '', /bedrock has no 'thinking' option/)
})

// ── bedrock-anthropic: the Messages API on Bedrock (InvokeModelWithResponseStream) ──────────────────

import { readFileSync } from 'node:fs'
import { nodeFs } from '../src/fs-node.ts'

test('bedrock-anthropic: the Messages body with anthropic_version, betas in the body, the model in the URL', async () => {
  const { call } = await sent('bedrock-anthropic:us.anthropic.claude-haiku-4-5-20251001-v1:0', '  tokenBudget: 5000\n  thinking: budget(2048)\n  interleaved: true\n  effort: low\n  stop: ["END"]\n  headers: { "x-trace": "t", "anthropic-beta": "context-1m-2025-08-07" }', { AWS_BEARER_TOKEN_BEDROCK: 'k' })
  assert.match(call.url, /\/model\/us\.anthropic\.claude-haiku-4-5-20251001-v1%3A0\/invoke-with-response-stream$/)
  assert.equal(call.headers['authorization'], 'Bearer k')
  assert.equal(call.headers['x-trace'], 't')
  assert.equal(call.headers['anthropic-beta'], undefined)
  const b = call.body
  assert.equal(b.anthropic_version, 'bedrock-2023-05-31')
  assert.equal(b.model, undefined)
  assert.equal(b.stream, undefined)
  assert.deepEqual(b.anthropic_beta, ['interleaved-thinking-2025-05-14', 'context-1m-2025-08-07'])
  assert.deepEqual(b.thinking, { type: 'enabled', budget_tokens: 2048 })
  assert.deepEqual(b.output_config, { effort: 'low' })
  assert.deepEqual(b.stop_sequences, ['END'])
  assert.equal(b.tools[0].name, 'lookup')
})

test('bedrock-anthropic: a recorded live run (thinking + interleaved + a tool) replays, signatures kept in the tape', async () => {
  const src = readFileSync(new URL('./live/aparity/thinking-tool.tin', import.meta.url), 'utf8')
  const tape = JSON.parse(readFileSync(new URL('./tapes/aparity-thinking-tool.json', import.meta.url), 'utf8'))
  assert.ok(tape.model[0].response.raw.some((b: any) => b.type === 'thinking' && b.signature.length > 20))
  const out = await lines(src, { replay: tape })
  assert.match(out[0], /391/)
})

// ── what a reply reports: A.lastReply(), stop reasons, retry-after, request ids ────────────────────

function sseOf(events: any[]): Response {
  return new Response(sse(events), { status: 200, headers: { 'content-type': 'text/event-stream' } })
}

const msg = (o: { stop: string; seq?: string; text?: string; usage?: any }) => [
  { type: 'message_start', message: { id: 'msg_1', model: 'claude-haiku-4-5-20251001', usage: o.usage ?? { input_tokens: 5, cache_read_input_tokens: 100, cache_creation_input_tokens: 7, cache_creation: { ephemeral_5m_input_tokens: 0, ephemeral_1h_input_tokens: 7 }, output_tokens: 0, service_tier: 'standard' } } },
  { type: 'content_block_start', index: 0, content_block: { type: 'text', text: '' } },
  { type: 'content_block_delta', index: 0, delta: { type: 'text_delta', text: o.text ?? '1 2 3' } },
  { type: 'content_block_stop', index: 0 },
  { type: 'message_delta', delta: { stop_reason: o.stop, stop_sequence: o.seq ?? null }, usage: { output_tokens: 4, server_tool_use: { web_search_requests: 0 } } },
  { type: 'message_stop' },
]

test('A.lastReply(): the id, model, stop reason, stop sequence and the usage breakdown of the last call', async () => {
  const fetch = (async () => sseOf(msg({ stop: 'stop_sequence', seq: '4' }))) as any
  const out = await lines(`agent A {\n  model: "claude-haiku-4-5"\n  stop: ["4"]\n}\nfn main() {\n  print(A("count"))\n  let r = A.lastReply()\n  print("{r.id} {r.model} {r.stop} {r.stopReason} {r.stopSequence} {r.usage.input} {r.usage.cacheRead} {r.usage.cacheWrite} {r.usage.output}")\n  print(r.raw.field("cache_creation").field("ephemeral_1h_input_tokens").asInt().or(0))\n  print(r.raw.field("service_tier").asStr().or(""))\n}\n`, { models: fetchModels({ apiKey: 'k', fetch }) })
  assert.deepEqual(out, ['1 2 3', 'msg_1 claude-haiku-4-5-20251001 end stop_sequence 4 112 100 7 4', '7', 'standard'])
})

test('stop reasons: model_context_window_exceeded fails with Cut and says why; compaction continues like pause_turn', async () => {
  const one = (async () => sseOf(msg({ stop: 'model_context_window_exceeded' }))) as any
  const r = await lines(`agent A { model: "claude-haiku-4-5" }\nfn main() {\n  match A.try("x") {\n    Err(Cut) => print("cut"),\n    _ => print("other"),\n  }\n  print(A.lastReply().stopReason)\n}\n`, { models: fetchModels({ apiKey: 'k', fetch: one }) })
  assert.deepEqual(r, ['cut', 'model_context_window_exceeded'])
  let n = 0
  const two = (async () => sseOf(msg(n++ === 0 ? { stop: 'compaction', text: 'part one, ' } : { stop: 'end_turn', text: 'part two' }))) as any
  const c = await lines(`agent A { model: "claude-haiku-4-5" }\nfn main() { print(A("x")) }\n`, { models: fetchModels({ apiKey: 'k', fetch: two }) })
  assert.deepEqual(c, ['part one, part two'])
})

test('errors: retry-after is honoured, the request id is in the message, A.lastReply() has the status', async () => {
  const calls: number[] = []
  const fetch = (async () => {
    calls.push(Date.now())
    return new Response('{"type":"error","error":{"type":"overloaded_error","message":"Overloaded"}}', { status: 529, headers: { 'retry-after-ms': '30', 'request-id': 'req_abc' } })
  }) as any
  const out = await lines(`agent A { model: "claude-haiku-4-5" }\nfn main() {\n  match A.try("x") {\n    Err(Failed(m)) => print(m),\n    _ => print("?"),\n  }\n  let r = A.lastReply()\n  print("{r.status}")\n}\n`, { models: fetchModels({ apiKey: 'k', fetch, retryDelay: 5000 } as any) })
  assert.match(out[0], /overloaded/)
  assert.match(out[0], /request req_abc/)
  assert.equal(out[1], '529')
  // waited the server's 30 ms between tries, not the 5 s backoff
  assert.ok(calls.length >= 2 && calls[calls.length - 1] - calls[0] < 3000, `${calls.length} calls`)
})

// ── questions with parts: images, documents, search results; citations back ───────────────────────

test('A.ask(parts): images, documents and search results go out as Messages content blocks', async () => {
  const calls: Call[] = []
  await lines(`agent A { model: "claude-haiku-4-5" }\nfn main() {\n  print(A([text("look"), image("PNG".bytes(), "image/png"), imageUrl("https://e.x/a.png"), pdfUrl("https://e.x/a.pdf"), document("Body.").titled("T").context("ctx").cited(), documentChunks(["a", "b"]), searchResult("https://e.x", "Found", ["one"]).cited().cached(1h), imageFile("file_1")]))\n}\n`, { models: fetchModels({ apiKey: 'k', fetch: capture(calls) }) })
  const content = calls[0].body.messages[0].content
  assert.deepEqual(content.map((b: any) => b.type), ['text', 'image', 'image', 'document', 'document', 'document', 'search_result', 'image'])
  assert.deepEqual(content[1].source, { type: 'base64', media_type: 'image/png', data: 'UE5H' })
  assert.deepEqual(content[3].source, { type: 'url', url: 'https://e.x/a.pdf' })
  assert.deepEqual(content[4], { type: 'document', source: { type: 'text', media_type: 'text/plain', data: 'Body.' }, title: 'T', context: 'ctx', citations: { enabled: true } })
  assert.deepEqual(content[5].source, { type: 'content', content: [{ type: 'text', text: 'a' }, { type: 'text', text: 'b' }] })
  assert.deepEqual(content[6], { type: 'search_result', source: 'https://e.x', title: 'Found', content: [{ type: 'text', text: 'one' }], citations: { enabled: true }, cache_control: { type: 'ephemeral', ttl: '1h' } })
  // the automatic breakpoint goes on the last block of the question
  assert.deepEqual(content[7], { type: 'image', source: { type: 'file', file_id: 'file_1' }, cache_control: { type: 'ephemeral' } })
})

test('A.ask(parts): a text-only provider refuses an image, it is not dropped', async () => {
  const r = await runTin(`agent A { model: "ollama:llava" }\nfn main() { print(A([text("look"), imageUrl("https://e.x/a.png")])) }\n`, { models: nodeModels((n) => ({ OLLAMA_HOST: 'http://127.0.0.1:9' })[n], { fetch: (async () => new Response('', { status: 500 })) as any }) })
  assert.match(r.error ?? '', /takes text questions here: a image part needs an anthropic: or bedrock-anthropic: model/)
})

test('A.ask(parts): a recorded live run (an image, then a cited document) replays; citations reach A.lastReply()', async () => {
  const src = readFileSync(new URL('./live/aparity/parts-citations.tin', import.meta.url), 'utf8')
  const tape = JSON.parse(readFileSync(new URL('./tapes/aparity-parts-citations.json', import.meta.url), 'utf8'))
  const out = await lines(src, { replay: tape, fs: nodeFs })
  assert.match(out[0], /red/i)
  assert.match(out[1], /15 November 2026/)
  assert.equal(out[2], 'citations: 1')
  assert.match(out[3], /^"char_location" "The Tin compiler was first committed/)
})

test('usage: input_tokens in message_delta (server tools send cumulative usage there) keeps the cached part in the total', async () => {
  // live shape (claude-haiku-5-5 + web_fetch, 2026-11-16): the delta's input_tokens is the uncached part only;
  // before this fix the total became that part (6) and the cached input vanished
  const ev = msg({ stop: 'end_turn' })
  ev[4] = { type: 'message_delta', delta: { stop_reason: 'end_turn', stop_sequence: null }, usage: { input_tokens: 6, cache_read_input_tokens: 2000, cache_creation_input_tokens: 30, output_tokens: 9, server_tool_use: { web_fetch_requests: 1 } } }
  const fetch = (async () => sseOf(ev)) as any
  const out = await lines(`agent A {\n  model: "claude-haiku-4-5"\n  stop: ["9"]\n}\nfn main() {\n  print(A("x"))\n  let r = A.lastReply()\n  print("{r.usage.input} {r.usage.cacheRead} {r.usage.cacheWrite} {r.usage.output}")\n}\n`, { models: fetchModels({ apiKey: 'k', fetch }) })
  assert.deepEqual(out, ['1 2 3', '2036 2000 30 9'])
})

// ── structured outputs, tool fields, server-placed caching, beta request objects, compaction ─────────

test('output: json — a typed reply through output_config.format, the answer is the reply text', async () => {
  const calls: Call[] = []
  const fetch = (async (url: string, init: any) => {
    calls.push({ url, headers: init.headers, body: JSON.parse(init.body) })
    return new Response(sse(reply('{"name":"Ankara","population":5000000}')), { status: 200 })
  }) as any
  const out = await lines(`type City = { name: string, population: int }\nagent A {\n  model: "claude-haiku-4-5"\n  output: json\n}\nfn main() {\n  let c: City = A.ask("capital")\n  print("{c.name} {c.population}")\n}\n`, { models: fetchModels({ apiKey: 'k', fetch }) })
  assert.deepEqual(out, ['Ankara 5000000'])
  const b = calls[0].body
  assert.equal(b.output_config.format.type, 'json_schema')
  assert.deepEqual(Object.keys(b.output_config.format.schema.properties), ['name', 'population'])
  assert.equal(b.tools, undefined)
  assert.equal(JSON.stringify(b.system ?? '').includes('answer'), false)
})

test('output: json — a recorded live run (Haiku 4.5 on bedrock-anthropic) replays', async () => {
  const src = readFileSync(new URL('./live/aparity/structured.tin', import.meta.url), 'utf8')
  const tape = JSON.parse(readFileSync(new URL('./tapes/aparity-structured.json', import.meta.url), 'utf8'))
  assert.deepEqual(await lines(src, { replay: tape }), ['Istanbul true', 'end_turn'])
})

test('toolFields, strictTools, cache: server and the beta request objects reach the request', async () => {
  const c = await wire(`agent A {
  model: "claude-haiku-4-5"
  strictTools: true
  toolFields: { lookup: { defer_loading: true, input_examples: [Obj([("q", Str("tin"))])], allowed_callers: ["direct"], eager_input_streaming: true } }
  cache: { ttl: 1h, server: true }
  compaction: { type: "summarize" }
  contextManagement: { edits: [] }
  fallbacks: { models: ["claude-sonnet-5"] }
  thread: { id: "t1" }
  diagnostics: { previous_message_id: "msg_0" }
  taskBudget: { total: 10000 }
  fallbackCreditToken: "fct"
  tools: [lookup]
}`)
  const b = c.body
  const t = b.tools[0]
  assert.equal(t.strict, true)
  assert.equal(t.defer_loading, true)
  assert.deepEqual(t.input_examples, [{ q: 'tin' }])
  assert.deepEqual(t.allowed_callers, ['direct'])
  assert.equal(t.eager_input_streaming, true)
  assert.deepEqual(b.cache_control, { type: 'ephemeral', ttl: '1h' })
  assert.equal(JSON.stringify(b.messages).includes('cache_control'), false)
  assert.equal(t.cache_control, undefined)
  assert.deepEqual(b.compaction, { type: 'summarize' })
  assert.deepEqual(b.context_management, { edits: [] })
  assert.deepEqual(b.fallbacks, { models: ['claude-sonnet-5'] })
  assert.deepEqual(b.thread, { id: 't1' })
  assert.deepEqual(b.diagnostics, { previous_message_id: 'msg_0' })
  assert.deepEqual(b.output_config, { task_budget: { total: 10000 } })
  assert.equal(b.fallback_credit_token, 'fct')
})

test('compile errors for the new options', () => {
  assert.match(err('toolFields: { search: { strict: true } }'), /'search' is not one of this agent's tools/)
  assert.match(err('toolFields: { lookup: { strictly: true } }'), /unknown field 'strictly'/)
  assert.match(err('output: yaml'), /output: expected json, tool/)
  assert.match(err('cache: { server: true, size: 3 }'), /unknown setting 'size'/)
})

test('compaction: the block streams in (compaction_delta) and goes back unchanged; extra message fields reach lastReply', async () => {
  const calls: Call[] = []
  let n = 0
  const fetch = (async (url: string, init: any) => {
    calls.push({ url, headers: init.headers, body: JSON.parse(init.body) })
    const first = [
      { type: 'message_start', message: { id: 'm1', usage: { input_tokens: 5, output_tokens: 0 }, context_management: { applied_edits: [] } } },
      { type: 'content_block_start', index: 0, content_block: { type: 'compaction', content: null } },
      { type: 'content_block_delta', index: 0, delta: { type: 'compaction_delta', content: 'summary so far', encrypted_content: 'enc' } },
      { type: 'content_block_stop', index: 0 },
      { type: 'message_delta', delta: { stop_reason: 'compaction' }, usage: { output_tokens: 3 } },
      { type: 'message_stop' },
    ]
    return new Response(sse(n++ === 0 ? first : reply('done')), { status: 200 })
  }) as any
  const out = await lines(`agent A { model: "claude-haiku-4-5" }\nfn main() {\n  print(A("go"))\n  print(A.lastReply().stopReason)\n}\n`, { models: fetchModels({ apiKey: 'k', fetch }) })
  assert.deepEqual(out, ['done', 'end_turn'])
  assert.deepEqual(calls[1].body.messages[1].content[0], { type: 'compaction', content: 'summary so far', encrypted_content: 'enc' })
})

test('parts: containerUpload, toolAddition and toolRemoval are content blocks', async () => {
  const calls: Call[] = []
  await lines(`agent A { model: "claude-haiku-4-5" }\nfn main() { print(A([containerUpload("file_9"), toolAddition(Obj([("type", Str("tool_reference")), ("name", Str("x"))])), toolRemoval(Obj([("type", Str("tool_reference")), ("name", Str("y"))])), text("go")])) }\n`, { models: fetchModels({ apiKey: 'k', fetch: capture(calls) }) })
  assert.deepEqual(calls[0].body.messages[0].content.slice(0, 3), [{ type: 'container_upload', file_id: 'file_9' }, { type: 'tool_addition', tool: { type: 'tool_reference', name: 'x' } }, { type: 'tool_removal', tool: { type: 'tool_reference', name: 'y' } }])
})

// ── per-call options: A.with { ... } ──────────────────────────────────────────────────────────────

test('A.with { ... }: options for the next question only, over the declaration\'s', async () => {
  const calls: Call[] = []
  await lines(`agent A {\n  model: "claude-sonnet-4-6"\n  effort: high\n  headers: { "x-a": "1" }\n}\nfn main() {\n  print(A.with { effort: low, stop: ["END"] }.ask("one"))\n  print(A("two"))\n  let r: Result<string, AgentError> = A.with { thinking: off }.try("three")\n  print(r.unwrap())\n}\n`, { models: fetchModels({ apiKey: 'k', fetch: capture(calls) }) })
  assert.equal(calls.length, 3)
  assert.deepEqual(calls[0].body.output_config, { effort: 'low' })
  assert.deepEqual(calls[0].body.stop_sequences, ['END'])
  assert.equal(calls[0].headers['x-a'], '1')
  assert.deepEqual(calls[1].body.output_config, { effort: 'high' })
  assert.equal(calls[1].body.stop_sequences, undefined)
  assert.deepEqual(calls[2].body.thinking, { type: 'disabled' })
})

test('A.with: compile errors', () => {
  const e = (body: string) => {
    try {
      compile(`agent A { model: "claude-sonnet-4-6" }\nfn main() { print(${body}.ask("x")) }\n`)
    } catch (x: any) {
      return x.message as string
    }
    return 'compiled'
  }
  assert.match(e('A.with { model: "mock" }'), /with sets request options only/)
  assert.match(e('A.with { effort: extreme }'), /effort: expected none, minimal, low, medium, high, xhigh, max/)
  assert.match(e('A.with { temperature: 0.1 }'), /removed temperature/)
  assert.equal(e('A.with { effort: low }'), 'compiled')
})

test('A.with: a recorded live run (thinking budget, then one question with thinking off and a stop) replays', async () => {
  const src = readFileSync(new URL('./live/aparity/with.tin', import.meta.url), 'utf8')
  const tape = JSON.parse(readFileSync(new URL('./tapes/aparity-with.json', import.meta.url), 'utf8'))
  const out = await lines(src, { replay: tape })
  assert.match(out.at(-1)!, /^stop_sequence: \d+ in, \d+ out/)
})

test('billing_policy (SDK 1.10.0, beta user-profiles-billing-2026-10-01) passes through body: with the user profile header', async () => {
  const c = await wire(`agent A {
  model: "claude-haiku-4-5"
  betas: ["user-profiles-billing-2026-10-01"]
  headers: { "anthropic-user-profile-id": "up_1" }
  body: { billing_policy: { type: "billing_policy", bill_to: "user_profile" } }
  tools: [lookup]
}`)
  assert.deepEqual(c.body.billing_policy, { type: 'billing_policy', bill_to: 'user_profile' })
  assert.equal(c.headers['anthropic-user-profile-id'], 'up_1')
  assert.match(c.headers['anthropic-beta'], /user-profiles-billing-2026-10-01/)
})
