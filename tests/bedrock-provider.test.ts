// The Bedrock provider (src/bedrock-provider.ts), its event-stream decoder and SigV4 signer,
// driven by a scripted `fetch` that answers with ConverseStream's binary event stream.
// No test touches the network.

import { test } from 'node:test'
import assert from 'node:assert/strict'
import { bedrockChat, converseBody, toConverseMessages, arnRegion } from '../src/bedrock-provider.ts'
import { crc32, decodeMessage, encodeMessage, eventStream } from '../src/event-stream.ts'
import { signV4 } from '../src/aws-sign.ts'
import { nodeModels } from '../src/providers.ts'
import { lines } from './helpers.ts'

type Call = { url: string; headers: Record<string, string>; body: any }

const ev = (type: string, payload: any) => encodeMessage({ ':event-type': type, ':content-type': 'application/json', ':message-type': 'event' }, JSON.stringify(payload))
const exc = (kind: string, message: string) => encodeMessage({ ':exception-type': kind, ':content-type': 'application/json', ':message-type': 'exception' }, JSON.stringify({ message }))
function concat(parts: Uint8Array[]): Uint8Array {
  const out = new Uint8Array(parts.reduce((n, p) => n + p.length, 0))
  let i = 0
  for (const p of parts) out.set(p, (i += p.length) - p.length)
  return out
}
function streamOf(bytes: Uint8Array, size = 7): ReadableStream<Uint8Array> {
  let i = 0
  return new ReadableStream({
    pull(c) {
      if (i >= bytes.length) return c.close()
      c.enqueue(bytes.slice(i, (i += size)))
    },
  })
}
/** A whole streamed reply: text pieces, then optional tool calls, then stop + usage. */
function reply(o: { text?: string[]; tools?: { id: string; name: string; json: string[] }[]; reasoning?: { text: string; signature: string }; stop?: string; usage?: any }): Uint8Array {
  const m: Uint8Array[] = [ev('messageStart', { role: 'assistant' })]
  let idx = 0
  if (o.reasoning) {
    m.push(ev('contentBlockDelta', { contentBlockIndex: idx, delta: { reasoningContent: { text: o.reasoning.text } } }))
    m.push(ev('contentBlockDelta', { contentBlockIndex: idx, delta: { reasoningContent: { signature: o.reasoning.signature } } }))
    m.push(ev('contentBlockStop', { contentBlockIndex: idx++ }))
  }
  if (o.text) {
    for (const t of o.text) m.push(ev('contentBlockDelta', { contentBlockIndex: idx, delta: { text: t } }))
    m.push(ev('contentBlockStop', { contentBlockIndex: idx++ }))
  }
  for (const t of o.tools ?? []) {
    m.push(ev('contentBlockStart', { contentBlockIndex: idx, start: { toolUse: { toolUseId: t.id, name: t.name } } }))
    for (const j of t.json) m.push(ev('contentBlockDelta', { contentBlockIndex: idx, delta: { toolUse: { input: j } } }))
    m.push(ev('contentBlockStop', { contentBlockIndex: idx++ }))
  }
  m.push(ev('messageStop', { stopReason: o.stop ?? (o.tools?.length ? 'tool_use' : 'end_turn') }))
  m.push(ev('metadata', { usage: o.usage ?? { inputTokens: 10, outputTokens: 5 }, metrics: { latencyMs: 100 } }))
  return concat(m)
}
type Answer = Uint8Array | { status: number; body: string; kind?: string }
function scriptedFetch(answers: Answer[], calls: Call[] = []): typeof fetch {
  let i = 0
  return (async (url: string, init: any) => {
    calls.push({ url, headers: init.headers, body: JSON.parse(init.body) })
    const a = answers[Math.min(i++, answers.length - 1)]
    if (a instanceof Uint8Array) return new Response(streamOf(a), { status: 200, headers: { 'content-type': 'application/vnd.amazon.eventstream' } })
    return new Response(a.body, { status: a.status, headers: a.kind ? { 'x-amzn-errortype': `${a.kind}:http://internal.amazon.com/coral/com.amazon.bedrock/` } : {} })
  }) as any
}
const ask = (model: string, text = 'hi') => ({ model, system: '', messages: [{ role: 'user' as const, content: [{ type: 'text' as const, text }] }], tools: [], maxTokens: 10 })
const HAIKU = 'us.anthropic.claude-haiku-4-5-20251001-v1:0'

// ---- event stream

test('event stream: messages round-trip through any chunking, with both CRCs checked', async () => {
  assert.equal(crc32(new TextEncoder().encode('123456789')), 0xcbf43926)
  const bytes = concat([ev('a', { x: 1 }), ev('b', { y: 'ü' })])
  for (const size of [1, 3, 64, bytes.length]) {
    const got: any[] = []
    for await (const m of eventStream(streamOf(bytes, size))) got.push([m.headers[':event-type'], JSON.parse(new TextDecoder().decode(m.payload))])
    assert.deepEqual(got, [['a', { x: 1 }], ['b', { y: 'ü' }]])
  }
  const bad = ev('a', { x: 1 })
  bad[bad.length - 6] ^= 1
  assert.throws(() => decodeMessage(bad), /message checksum/)
  const badPrelude = ev('a', {})
  badPrelude[9] ^= 1
  assert.throws(() => decodeMessage(badPrelude), /prelude checksum/)
  await assert.rejects(async () => {
    for await (const _ of eventStream(streamOf(bytes.slice(0, bytes.length - 3)))) void _
  }, /ended inside a message/)
})

// ---- SigV4

test('sigv4: matches the AWS get-vanilla test vector', async () => {
  const h = await signV4(
    { method: 'GET', url: 'https://example.amazonaws.com/', headers: {}, body: '' },
    { accessKeyId: 'AKIDEXAMPLE', secretAccessKey: 'wJalrXUtnFEMI/K7MDENG+bPxRfiCYEXAMPLEKEY' },
    { region: 'us-east-1', service: 'service' },
    new Date('2015-08-30T12:36:00Z'),
    { contentSha256Header: false },
  )
  assert.equal(h.authorization, 'AWS4-HMAC-SHA256 Credential=AKIDEXAMPLE/20150830/us-east-1/service/aws4_request, SignedHeaders=host;x-amz-date, Signature=5fa00fa31553b73ebf1942676e86291e8372ff2a2260956d9b8aae1d763fbf31')
})

test('bedrock: access keys sign with SigV4 (session token included); the model id is encoded in the path', async () => {
  const calls: Call[] = []
  const chat = bedrockChat({ credentials: { accessKeyId: 'AKID', secretAccessKey: 'SECRET', sessionToken: 'TOKEN' }, region: 'eu-central-1', fetch: scriptedFetch([reply({ text: ['ok'] })], calls) })
  const r = await chat(ask(HAIKU))
  assert.equal(r.content[0].type === 'text' && r.content[0].text, 'ok')
  assert.equal(calls[0].url, `https://bedrock-runtime.eu-central-1.amazonaws.com/model/${encodeURIComponent(HAIKU)}/converse-stream`)
  assert.match(calls[0].headers.authorization, /^AWS4-HMAC-SHA256 Credential=AKID\/\d{8}\/eu-central-1\/bedrock\/aws4_request, SignedHeaders=accept;content-type;host;x-amz-content-sha256;x-amz-date;x-amz-security-token, Signature=[0-9a-f]{64}$/)
  assert.equal(calls[0].headers['x-amz-security-token'], 'TOKEN')
  assert.equal(calls[0].headers.host, undefined)
})

// ---- the agent loop

const program = `
/// Add two integers.
tool fn add(a: int, b: int): int => a + b
agent Calc {
  model: "bedrock:${HAIKU}"
  system: "calc"
  tools: [add]
  on text(chunk) => write("<{chunk}>")
}
fn main() {
  print(Calc("add 2 and 3"))
  print(Calc.tokens())
}
`
const keyed = (fetch: typeof globalThis.fetch, env: Record<string, string> = { AWS_BEARER_TOKEN_BEDROCK: 'br-key' }) => nodeModels((n) => env[n], { fetch })

test('bedrock: the agent loop runs end to end over the event stream, with tools, cache points and usage', async () => {
  const calls: Call[] = []
  const fetch = scriptedFetch(
    [
      reply({ text: ['Let me add.'], tools: [{ id: 'tu1', name: 'add', json: ['{"a":', ' 2, "b": 3}'] }], usage: { inputTokens: 30, outputTokens: 6, cacheReadInputTokens: 0, cacheWriteInputTokens: 100 } }),
      reply({ text: ['The ', 'sum is 5.'], usage: { inputTokens: 5, outputTokens: 5, cacheReadInputTokens: 140 } }),
    ],
    calls,
  )
  const out = await lines(program, { models: keyed(fetch, { AWS_BEARER_TOKEN_BEDROCK: 'br-key', AWS_REGION: 'us-east-1' }) })
  assert.deepEqual(out, ['<Let me add.><The ><sum is 5.>The sum is 5.', String(30 + 100 + 6 + 5 + 140 + 5)])
  assert.equal(calls.length, 2)
  assert.equal(calls[0].headers.authorization, 'Bearer br-key')
  assert.match(calls[0].url, /^https:\/\/bedrock-runtime\.us-east-1\.amazonaws\.com\/model\//)
  const b0 = calls[0].body
  assert.deepEqual(b0.system, [{ text: 'calc' }, { cachePoint: { type: 'default' } }])
  assert.equal(b0.toolConfig.tools[0].toolSpec.name, 'add')
  assert.equal(b0.toolConfig.tools[0].toolSpec.inputSchema.json.type, 'object')
  assert.deepEqual(b0.toolConfig.tools.at(-1), { cachePoint: { type: 'default' } })
  assert.deepEqual(b0.messages[0].content.at(-1), { cachePoint: { type: 'default' } })
  const b1 = calls[1].body
  assert.deepEqual(b1.messages[1], { role: 'assistant', content: [{ text: 'Let me add.' }, { toolUse: { toolUseId: 'tu1', name: 'add', input: { a: 2, b: 3 } } }] })
  assert.deepEqual(b1.messages[2].content[0], { toolResult: { toolUseId: 'tu1', content: [{ text: '5' }], status: 'success' } })
  assert.deepEqual(b1.messages[2].content.at(-1), { cachePoint: { type: 'default' } })
  // only the latest user turn carries a cache point
  assert.equal(b1.messages[0].content.some((b: any) => b.cachePoint), false)
})

test('bedrock: TIN_PROMPT_CACHE=off sends no cache points; models without caching get none', () => {
  const req = { ...ask(HAIKU), system: 's', tools: [{ name: 't', description: 'd', schema: { type: 'object' } }] }
  assert.doesNotMatch(JSON.stringify(converseBody(req, { cache: false })), /cachePoint/)
  assert.doesNotMatch(JSON.stringify(converseBody({ ...req, model: 'meta.llama3-70b-instruct-v1:0' })), /cachePoint/)
})

test('bedrock: Nova takes cache points only directly after text (not after tools or a toolResult)', () => {
  const tools = [{ name: 't', description: 'd', schema: { type: 'object' } }]
  const b = converseBody({ ...ask('us.amazon.nova-lite-v1:0'), system: 's', tools }) as any
  assert.deepEqual(b.system.at(-1), { cachePoint: { type: 'default' } })
  assert.equal(b.toolConfig.tools.some((t: any) => t.cachePoint), false)
  assert.deepEqual(b.messages[0].content.at(-1), { cachePoint: { type: 'default' } })
  const after = converseBody({
    model: 'us.amazon.nova-lite-v1:0', system: '', tools, maxTokens: 10,
    messages: [
      { role: 'user', content: [{ type: 'text', text: 'go' }] },
      { role: 'assistant', content: [{ type: 'tool_use', id: 'x', name: 't', input: {} }] },
      { role: 'user', content: [{ type: 'tool_result', id: 'x', text: 'r', isError: true }] },
    ],
  }) as any
  assert.deepEqual(after.messages[2].content, [{ toolResult: { toolUseId: 'x', content: [{ text: 'r' }], status: 'error' } }])
})

test('bedrock: Converse refuses attachments before sending, including in the request converter', async () => {
  const req = { ...ask(HAIKU), messages: [{ role: 'user' as const, content: [{ type: 'part' as const, block: { type: 'search_result' } }] }] }
  const calls: Call[] = []
  const chat = bedrockChat({ apiKey: 'test', fetch: scriptedFetch([reply({ text: ['unexpected'] })], calls) })
  const why = /bedrock \(Converse\) takes text questions here: a search result part needs an anthropic: or bedrock-anthropic: model/
  await assert.rejects(async () => chat(req), why)
  assert.equal(calls.length, 0)
  assert.throws(() => converseBody(req), why)
})

test('bedrock: toolResult status only for models documented to take it; empty text dropped; same-side turns joined', () => {
  const msgs = toConverseMessages(
    [
      { role: 'user', content: [{ type: 'text', text: 'a' }] },
      { role: 'user', content: [{ type: 'text', text: '' }, { type: 'text', text: 'b' }] },
      { role: 'assistant', content: [{ type: 'tool_use', id: 'x', name: 't', input: {} }] },
      { role: 'user', content: [{ type: 'tool_result', id: 'x', text: 'r', isError: false }] },
    ],
    'writer.palmyra-x5-v1:0',
  )
  assert.deepEqual(msgs[0], { role: 'user', content: [{ text: 'a' }, { text: 'b' }] })
  assert.deepEqual(msgs[2].content[0], { toolResult: { toolUseId: 'x', content: [{ text: 'r' }] } })
})

test('bedrock: reasoning (with its signature) goes back unchanged to Claude, and is dropped for other models', async () => {
  const chat = bedrockChat({ apiKey: 'k', fetch: scriptedFetch([reply({ reasoning: { text: 'hmm', signature: 'c2ln' }, text: ['4'] })]) })
  const r = await chat(ask(HAIKU))
  assert.deepEqual(r.content, [{ type: 'text', text: '4' }])
  const history = [{ role: 'user' as const, content: [{ type: 'text' as const, text: 'q' }] }, { role: 'assistant' as const, content: r.content, raw: r.raw }]
  assert.deepEqual(toConverseMessages(history, HAIKU)[1].content, [{ reasoningContent: { reasoningText: { text: 'hmm', signature: 'c2ln' } } }, { text: '4' }])
  assert.deepEqual(toConverseMessages(history, 'us.meta.llama4-scout-17b-instruct-v1:0')[1].content, [{ text: '4' }])
})

test('bedrock: TIN_THINKING turns on Claude thinking and raises maxTokens above the budget', () => {
  const b = converseBody(ask(HAIKU), { thinking: 2048 }) as any
  assert.deepEqual(b.additionalModelRequestFields, { thinking: { type: 'enabled', budget_tokens: 2048 } })
  assert.ok(b.inferenceConfig.maxTokens > 2048)
  assert.equal((converseBody(ask('us.amazon.nova-lite-v1:0'), { thinking: 2048 }) as any).additionalModelRequestFields, undefined)
})

test('bedrock: stop reasons', async () => {
  const stop = async (s: string) => (await bedrockChat({ apiKey: 'k', fetch: scriptedFetch([reply({ text: ['x'], stop: s })]) })(ask(HAIKU)))
  assert.equal((await stop('max_tokens')).stop, 'max_tokens')
  assert.equal((await stop('model_context_window_exceeded')).stop, 'context') // its own stop: the agent fails with Cut, saying the context is full
  assert.equal((await stop('end_turn')).stop, 'end')
  assert.equal((await stop('stop_sequence')).stop, 'end')
  const g = await stop('guardrail_intervened')
  assert.equal(g.stop, 'refusal')
  assert.equal(g.detail, 'guardrail intervened')
})

// ---- errors

test('bedrock: no credentials is a clear error, and the call is never made', async () => {
  const calls: Call[] = []
  await assert.rejects(lines(program, { models: keyed(scriptedFetch([reply({ text: ['x'] })], calls), {}) }), /no Bedrock credentials: set AWS_BEARER_TOKEN_BEDROCK/)
  assert.equal(calls.length, 0)
})

test('bedrock: 403 model access, 403 bad key, invalid model id and on-demand errors read clearly and are not retried', async () => {
  const fail = async (a: Answer, model = HAIKU) => {
    const calls: Call[] = []
    const e: any = await bedrockChat({ apiKey: 'k', retryDelay: 1, fetch: scriptedFetch([a], calls) })(ask(model)).catch((e) => e)
    assert.equal(calls.length, 1)
    return String(e.message)
  }
  assert.match(await fail({ status: 403, kind: 'AccessDeniedException', body: '{"message":"You don\'t have access to the model with the specified model ID."}' }), /no access to 'us\.anthropic.*' in us-west-2\. Enable the model in the Bedrock console/)
  assert.match(await fail({ status: 403, kind: 'AccessDeniedException', body: '{"message":"Authentication failed: Please make sure your API Key is valid."}' }), /not authorised for .* \(403\): the Bedrock API key \(AWS_BEARER_TOKEN_BEDROCK\) was refused/)
  assert.match(await fail({ status: 400, kind: 'ValidationException', body: '{"message":"The provided model identifier is invalid."}' }, 'nope'), /'nope' is not a Bedrock model id in us-west-2/)
  assert.match(await fail({ status: 400, kind: 'ValidationException', body: '{"message":"Invocation of model ID anthropic.claude-haiku-4-5-20251001-v1:0 with on-demand throughput isn’t supported."}' }, 'anthropic.claude-haiku-4-5-20251001-v1:0'), /use its inference profile instead, e\.g\. bedrock:us\.anthropic\.claude-haiku/)
  assert.match(await fail({ status: 400, kind: 'ValidationException', body: '{"message":"maxTokens must be >= 1"}' }), /Bedrock rejected the request for .*: maxTokens must be >= 1/)
})

test('bedrock: throttling is retried, then reported', async () => {
  const calls: Call[] = []
  const t = { status: 429, kind: 'ThrottlingException', body: '{"message":"Too many requests, please wait before trying again."}' }
  const r = await bedrockChat({ apiKey: 'k', retryDelay: 1, fetch: scriptedFetch([t, t, reply({ text: ['ok'] })], calls) })(ask(HAIKU))
  assert.equal(calls.length, 3)
  assert.equal(r.stop, 'end')
  await assert.rejects(bedrockChat({ apiKey: 'k', retries: 1, retryDelay: 1, fetch: scriptedFetch([t]) })(ask(HAIKU)), /Bedrock is throttling requests .* even after retries/)
})

test('bedrock: an exception inside the stream, and a network failure, are clear errors', async () => {
  const mid = concat([ev('messageStart', { role: 'assistant' }), exc('throttlingException', 'slow down')])
  await assert.rejects(bedrockChat({ apiKey: 'k', fetch: scriptedFetch([mid]) })(ask(HAIKU)), /Bedrock is throttling .* slow down/)
  const down = (async () => {
    throw new TypeError('fetch failed')
  }) as any
  await assert.rejects(bedrockChat({ apiKey: 'k', retries: 0, fetch: down })(ask(HAIKU)), /could not reach Bedrock at https:\/\/bedrock-runtime\.us-west-2\.amazonaws\.com \(fetch failed; in a browser this is usually CORS\)/)
})

test('bedrock: region comes from AWS_REGION, then AWS_DEFAULT_REGION, then an ARN, then us-west-2; BEDROCK_BASE_URL overrides the host', async () => {
  const url = async (env: Record<string, string>, model = HAIKU) => {
    const calls: Call[] = []
    const r = keyed(scriptedFetch([reply({ text: ['x'] })], calls), { AWS_BEARER_TOKEN_BEDROCK: 'k', ...env })('bedrock:' + model)!
    await r.chat({ ...ask(r.model) })
    return calls[0].url
  }
  assert.match(await url({ AWS_REGION: 'ap-south-1', AWS_DEFAULT_REGION: 'eu-west-1' }), /bedrock-runtime\.ap-south-1\./)
  assert.match(await url({ AWS_DEFAULT_REGION: 'eu-west-1' }), /bedrock-runtime\.eu-west-1\./)
  assert.match(await url({}), /bedrock-runtime\.us-west-2\./)
  const arn = 'arn:aws:bedrock:eu-north-1:123456789012:inference-profile/eu.anthropic.claude-haiku-4-5-20251001-v1:0'
  assert.equal(arnRegion(arn), 'eu-north-1')
  assert.match(await url({}, arn), /bedrock-runtime\.eu-north-1\.amazonaws\.com\/model\/arn%3Aaws%3Abedrock/)
  assert.match(await url({ BEDROCK_BASE_URL: 'http://localhost:9999/' }), /^http:\/\/localhost:9999\/model\//)
})

test('bedrock: a model with a smaller output limit is retried once at that limit, and remembered', async () => {
  const calls: Call[] = []
  const tooBig = { status: 400, kind: 'ValidationException', body: '{"message":"The maximum tokens you requested exceeds the model limit of 10000. Try again with a maximum tokens value that is lower than 10000."}' }
  const chat = bedrockChat({ apiKey: 'k', fetch: scriptedFetch([tooBig, reply({ text: ['a'] }), reply({ text: ['b'] })], calls) })
  await chat({ ...ask('us.amazon.nova-lite-v1:0'), maxTokens: 16000 })
  await chat({ ...ask('us.amazon.nova-lite-v1:0'), maxTokens: 16000 })
  assert.deepEqual(calls.map((c) => c.body.inferenceConfig.maxTokens), [16000, 10000, 10000])
  // and a second refusal is reported, not looped on
  const again = await bedrockChat({ apiKey: 'k', fetch: scriptedFetch([tooBig]) })(ask(HAIKU)).catch((e) => e)
  assert.match(again.message, /Bedrock rejected the request .* model limit of 10000/)
})

// Found live (agenttest, examples/learn/17-typed-replies/small.tin): typed calls use the `answer`
// tool, then a plain call on the same agent sends no tools, and Converse rejects the history.
test('bedrock: tools used earlier but not offered now are declared as stubs', () => {
  const history = [
    { role: 'user' as const, content: [{ type: 'text' as const, text: 'legs?' }] },
    { role: 'assistant' as const, content: [{ type: 'tool_use' as const, id: 't1', name: 'answer', input: { value: 8 } }] },
    { role: 'user' as const, content: [{ type: 'tool_result' as const, id: 't1', text: 'Answer accepted.', isError: false }, { type: 'text' as const, text: 'one word for happy' }] },
  ]
  const plain: any = converseBody({ model: 'us.anthropic.claude-haiku-4-5', system: '', messages: history, tools: [], maxTokens: 10 }, { cache: false })
  assert.deepEqual(plain.toolConfig.tools.map((t: any) => t.toolSpec.name), ['answer'])
  const other: any = converseBody({ model: 'us.anthropic.claude-haiku-4-5', system: '', messages: history, tools: [{ name: 'add', description: 'Add', schema: { type: 'object' } }], maxTokens: 10 }, { cache: false })
  assert.deepEqual(other.toolConfig.tools.map((t: any) => t.toolSpec.name), ['add', 'answer'])
  const none: any = converseBody({ model: 'us.anthropic.claude-haiku-4-5', system: '', messages: history.slice(0, 1), tools: [], maxTokens: 10 }, { cache: false })
  assert.equal(none.toolConfig, undefined)
})

test('bedrock in Tin: the request body is byte-identical to converseBody for every shape (tools, stubs, cache points, reasoning, thinking, joins)', async () => {
  const NOVA = 'us.amazon.nova-lite-v1:0'
  const tool = { name: 'add', description: 'Add.', schema: { type: 'object', properties: { a: { type: 'integer' } } } }
  const history = [
    { role: 'user' as const, content: [{ type: 'text' as const, text: 'q' }] },
    { role: 'assistant' as const, content: [{ type: 'tool_use' as const, id: 't1', name: 'gone', input: { x: 1 } }], raw: { converse: [{ reasoningContent: { reasoningText: { text: 'hm', signature: 'sig' } } }, { text: '' }, { toolUse: { toolUseId: 't1', name: 'gone', input: { x: 1 } } }] } },
    { role: 'user' as const, content: [{ type: 'tool_result' as const, id: 't1', text: '', isError: true }] },
    { role: 'user' as const, content: [{ type: 'text' as const, text: 'ünïcode "q" \n' }] },
    { role: 'assistant' as const, content: [] },
  ]
  const reqs = [
    { ...ask(HAIKU), system: 'be brief' },
    { ...ask(NOVA), system: 'sys', tools: [tool] },
    { model: HAIKU, system: 's', messages: history, tools: [tool], maxTokens: 50 },
    { model: NOVA, system: '', messages: history, tools: [], maxTokens: 50 },
    { model: 'meta.llama3-70b', system: 's', messages: history, tools: [], maxTokens: 50 },
  ]
  for (const opts of [{}, { cache: false }, { thinking: 2048 as const, additionalFields: { top_k: 5 } }, { thinking: 'adaptive' as const }]) {
    for (const req of reqs) {
      const bodies: string[] = []
      const fetch = (async (_url: string, init: any) => {
        bodies.push(init.body)
        return new Response(streamOf(reply({ text: ['ok'] })), { status: 200 })
      }) as any
      await bedrockChat({ apiKey: 'k', fetch, ...opts })(req as any)
      assert.equal(bodies[0], JSON.stringify(converseBody(req as any, opts as any)), `${req.model} ${JSON.stringify(opts)}`)
    }
  }
})

test('bedrock in Tin: SigV4 headers equal src/aws-sign.ts for the same time', async () => {
  const { modelsSource } = await import('../src/tin-models.ts')
  const src = modelsSource().replace(/\nfn main\(\) \{\}\n?$/, '\n') + `
fn main() {
  let hs = signV4("POST", "https://bedrock-runtime.eu-central-1.amazonaws.com/model/us.anthropic.claude-haiku-4-5-20251001-v1%3A0/converse-stream", [("content-type", "application/json"), ("accept", "application/vnd.amazon.eventstream")], "body ünï", "AKID", "SECRET", "TOKEN", "eu-central-1", "bedrock", "20261115T120000Z")
  for h in hs { print("{h.0}={h.1}") }
}`
  const out = await lines(src)
  const ts = await signV4({ method: 'POST', url: 'https://bedrock-runtime.eu-central-1.amazonaws.com/model/us.anthropic.claude-haiku-4-5-20251001-v1%3A0/converse-stream', headers: { 'content-type': 'application/json', accept: 'application/vnd.amazon.eventstream' }, body: 'body ünï' }, { accessKeyId: 'AKID', secretAccessKey: 'SECRET', sessionToken: 'TOKEN' }, { region: 'eu-central-1', service: 'bedrock' }, new Date('2026-11-15T12:00:00Z'))
  delete ts.host
  assert.deepEqual(out, Object.entries(ts).map(([k, v]) => `${k}=${v}`))
})

test('bedrock in Tin: amzDate from the wall clock matches aws-sign.ts amzDate across dates (leap years, month ends, 1970, 2100)', async () => {
  const { amzDate: tsAmz } = await import('../src/aws-sign.ts')
  const { modelsSource } = await import('../src/tin-models.ts')
  const ms = [0, 951782400000, 951868799999, 1709164800000, 1794810747123, 4107542399000, 4107542400000, Date.now()]
  const src = modelsSource().replace(/\nfn main\(\) \{\}\n?$/, '\n') + `\nfn main() {\n${ms.map((m) => `  print(amzDate(${m}.0))`).join('\n')}\n  print(unixMillis() > 1.7e12)\n}`
  assert.deepEqual(await lines(src), [...ms.map((m) => tsAmz(new Date(m))), 'true'])
})
