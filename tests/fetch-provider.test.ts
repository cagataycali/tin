// The fetch-based provider (src/fetch-provider.ts): the one a browser uses to call
// Claude with the user's own key. Driven by a scripted `fetch` that answers with
// server-sent events, so no test touches the network.

import { test } from 'node:test'
import assert from 'node:assert/strict'
import { fetchChat, fetchModels, ModelError, toParams } from '../src/fetch-provider.ts'
import type { Message } from '../src/models.ts'
import { lines, runTin } from './helpers.ts'

type Call = { url: string; headers: Record<string, string>; body: any }

/** An SSE body from a list of events, split into awkward chunks to test the parser. */
function sseBody(events: any[], chunk = 7): ReadableStream<Uint8Array> {
  const text = events.map((e) => `event: ${e.type}\ndata: ${JSON.stringify(e)}\n\n`).join('')
  const bytes = new TextEncoder().encode(text)
  let i = 0
  return new ReadableStream({
    pull(c) {
      if (i >= bytes.length) return c.close()
      c.enqueue(bytes.slice(i, (i += chunk)))
    },
  })
}

/** One assistant message as the stream of events the Messages API sends. */
function message(blocks: any[], stop: string, usage = { input_tokens: 12, output_tokens: 0 }): any[] {
  const ev: any[] = [{ type: 'message_start', message: { id: 'm', usage } }]
  blocks.forEach((b, index) => {
    if (b.type === 'text') {
      ev.push({ type: 'content_block_start', index, content_block: { type: 'text', text: '' } })
      for (const piece of b.text.match(/.{1,4}/gs) ?? []) ev.push({ type: 'content_block_delta', index, delta: { type: 'text_delta', text: piece } })
    } else if (b.type === 'tool_use') {
      ev.push({ type: 'content_block_start', index, content_block: { type: 'tool_use', id: b.id, name: b.name, input: {} } })
      const json = JSON.stringify(b.input)
      ev.push({ type: 'content_block_delta', index, delta: { type: 'input_json_delta', partial_json: json.slice(0, 3) } })
      ev.push({ type: 'content_block_delta', index, delta: { type: 'input_json_delta', partial_json: json.slice(3) } })
    } else if (b.type === 'thinking') {
      ev.push({ type: 'content_block_start', index, content_block: { type: 'thinking', thinking: '' } })
      ev.push({ type: 'content_block_delta', index, delta: { type: 'thinking_delta', thinking: b.thinking } })
      ev.push({ type: 'content_block_delta', index, delta: { type: 'signature_delta', signature: 'sig' } })
    }
    ev.push({ type: 'content_block_stop', index })
  })
  ev.push({ type: 'message_delta', delta: { stop_reason: stop }, usage: { output_tokens: 9 } })
  ev.push({ type: 'message_stop' })
  return ev
}

/** A fetch that answers each call with the next scripted response. */
function scriptedFetch(responses: (any[] | { status: number; body: string })[], calls: Call[] = []): typeof fetch {
  let i = 0
  return (async (url: string, init: any) => {
    calls.push({ url, headers: init.headers, body: JSON.parse(init.body) })
    const r = responses[Math.min(i++, responses.length - 1)]
    if (Array.isArray(r)) return new Response(sseBody(r), { status: 200, headers: { 'content-type': 'text/event-stream' } })
    return new Response(r.body, { status: r.status })
  }) as any
}

const CALC = `
/// Add two integers.
tool fn add(a: int, b: int): int => a + b
agent Calc {
  model: "claude-opus-5-5"
  system: "calc"
  tools: [add]
  on text(chunk) => write("<{chunk}>")
}
fn main() {
  print(Calc("add 2 and 3"))
  print(Calc.tokens())
}
`

test('Messages conversion keeps attachments and actual tool results in a follow-up turn', async () => {
  const image = { type: 'image', source: { type: 'base64', media_type: 'image/png', data: 'UE5H' } }
  const doc = { type: 'document', source: { type: 'text', media_type: 'text/plain', data: 'Receipt' } }
  const messages: Message[] = [
    { role: 'user', content: [{ type: 'text', text: 'How much?' }, { type: 'part', block: image }, { type: 'part', block: doc }] },
    { role: 'assistant', content: [{ type: 'tool_use', id: 'p', name: 'price', input: {} }] },
    { role: 'user', content: [{ type: 'tool_result', id: 'p', text: '5', isError: false }] },
  ]
  const calls: Call[] = []
  const chat = fetchChat({ apiKey: 'test', cache: false, fetch: scriptedFetch([message([{ type: 'text', text: '5' }], 'end_turn')], calls) })
  await chat({ model: 'claude-haiku-4-5', system: '', maxTokens: 10, tools: [], messages })
  const params = toParams(messages)
  assert.deepEqual(params, calls[0].body.messages)
  assert.deepEqual(params[0].content, [{ type: 'text', text: 'How much?' }, image, doc])
  assert.deepEqual(params[2].content, [{ type: 'tool_result', tool_use_id: 'p', content: '5', is_error: false }])
})

test('fetch provider: the agent loop runs end to end over a streamed Messages API', async () => {
  const calls: Call[] = []
  const fetch = scriptedFetch(
    [
      message([{ type: 'thinking', thinking: 'hmm' }, { type: 'tool_use', id: 't1', name: 'add', input: { a: 2, b: 3 } }], 'tool_use'),
      message([{ type: 'text', text: 'The sum is 5.' }], 'end_turn'),
    ],
    calls,
  )
  const out = await lines(CALC, { models: fetchModels({ apiKey: 'sk-test', fetch }) })
  // streamed text reached `on text` in pieces, then the answer was printed
  assert.equal(out[0], '<The ><sum ><is 5><.>The sum is 5.')
  assert.equal(out[1], String(2 * (12 + 9)))
  assert.equal(calls.length, 2)
  const [first, second] = calls
  assert.equal(first.url, 'https://api.anthropic.com/v1/messages')
  assert.equal(first.headers['x-api-key'], 'sk-test')
  assert.equal(first.headers['anthropic-version'], '2026-10-21')
  assert.equal(first.headers['anthropic-dangerous-direct-browser-access'], 'true')
  assert.equal(first.body.model, 'claude-opus-5-5')
  assert.equal(first.body.stream, true)
  assert.deepEqual(first.body.system, [{ type: 'text', text: 'calc', cache_control: { type: 'ephemeral' } }])
  assert.equal(first.body.tools[0].name, 'add')
  assert.deepEqual(first.body.tools[0].input_schema.required, ['a', 'b'])
  // the assistant turn goes back unchanged, thinking block and signature included
  const assistant = second.body.messages[1]
  assert.equal(assistant.role, 'assistant')
  assert.deepEqual(assistant.content[0], { type: 'thinking', thinking: 'hmm', signature: 'sig' })
  assert.deepEqual(assistant.content[1], { type: 'tool_use', id: 't1', name: 'add', input: { a: 2, b: 3 } })
  assert.deepEqual(second.body.messages[2].content[0], { type: 'tool_result', tool_use_id: 't1', content: '5', is_error: false, cache_control: { type: 'ephemeral' } })
})

test('fetch provider: errors are explained, and 429/5xx are retried', async () => {
  const calls: Call[] = []
  const chat = fetchChat({
    apiKey: 'k',
    retryDelay: 0,
    fetch: scriptedFetch([{ status: 529, body: '{}' }, { status: 429, body: '{}' }, message([{ type: 'text', text: 'ok' }], 'end_turn')], calls),
  })
  const res = await chat({ model: 'claude-opus-5-5', system: '', messages: [{ role: 'user', content: [{ type: 'text', text: 'hi' }] }], tools: [], maxTokens: 10 })
  assert.equal(calls.length, 3)
  assert.deepEqual(res.content, [{ type: 'text', text: 'ok' }])
  assert.equal(res.stop, 'end')

  const denied = fetchChat({ apiKey: 'bad', fetch: scriptedFetch([{ status: 401, body: '{"error":{"message":"invalid x-api-key"}}' }]) })
  await assert.rejects(denied({ model: 'claude-opus-5-5', system: '', messages: [], tools: [], maxTokens: 1 }), (e: any) => e instanceof ModelError && e.status === 401 && /not authorised.*API key/.test(e.message))

  const offline = fetchChat({ apiKey: 'k', retries: 1, retryDelay: 0, fetch: (async () => { throw new TypeError('Failed to fetch') }) as any })
  await assert.rejects(offline({ model: 'claude-opus-5-5', system: '', messages: [], tools: [], maxTokens: 1 }), /could not reach the API \(network error reaching api\.anthropic\.com\)/)

  // inside a program, a provider failure is a panic that names the agent's model call
  const r = await runTin(CALC, { models: fetchModels({ apiKey: 'bad', fetch: scriptedFetch([{ status: 404, body: '{}' }]) }) })
  assert.equal(r.kind, 'panic')
  assert.match(r.error!, /model 'claude-opus-5-5' was not found/)
})

test('fetch provider: refusals and cut-off replies reach the agent loop', async () => {
  const refused = await runTin(CALC, { models: fetchModels({ apiKey: 'k', fetch: scriptedFetch([message([], 'refusal')]) }) })
  assert.match(refused.error!, /declined this request/)
  const cut = await runTin(CALC, { models: fetchModels({ apiKey: 'k', fetch: scriptedFetch([message([{ type: 'text', text: 'and th' }], 'max_tokens')]) }) })
  assert.match(cut.error!, /ran out of output tokens/)
})

test('fetch provider: model names, base URL and the browser header', async () => {
  const calls: Call[] = []
  const fetch = scriptedFetch([message([{ type: 'text', text: 'hi' }], 'end_turn')], calls)
  const resolve = fetchModels({ apiKey: 'k', fetch, baseUrl: 'https://proxy.example/', browser: false, defaultModel: 'claude-sonnet-5-5' })
  assert.equal(resolve('')!.model, 'claude-sonnet-5-5')
  assert.equal(resolve('us.anthropic.claude-opus-5-5')!.model, 'claude-opus-5-5')
  assert.equal(resolve('gpt-9'), undefined)
  await resolve('claude-opus-5-5')!.chat({ model: 'claude-opus-5-5', system: '', messages: [], tools: [], maxTokens: 1 })
  assert.equal(calls[0].url, 'https://proxy.example/v1/messages')
  assert.equal(calls[0].headers['anthropic-dangerous-direct-browser-access'], undefined)
})

test('fetch provider: TIN_PROVIDER=fetch routes the CLI resolver through it, no SDK needed', async () => {
  const { nodeModels } = await import('../src/providers.ts')
  const env: Record<string, string> = { TIN_PROVIDER: 'fetch', ANTHROPIC_API_KEY: 'sk-env', ANTHROPIC_BASE_URL: 'http://127.0.0.1:9' }
  const r = nodeModels((n) => env[n])('anthropic.claude-opus-5-5')!
  assert.equal(r.model, 'claude-opus-5-5')
  const calls: Call[] = []
  const real = globalThis.fetch
  globalThis.fetch = scriptedFetch([message([{ type: 'text', text: 'hi' }], 'end_turn')], calls)
  try {
    const res = await r.chat({ model: r.model, system: '', messages: [], tools: [], maxTokens: 1 })
    assert.deepEqual(res.content, [{ type: 'text', text: 'hi' }])
  } finally {
    globalThis.fetch = real
  }
  assert.equal(calls[0].url, 'http://127.0.0.1:9/v1/messages')
  assert.equal(calls[0].headers['x-api-key'], 'sk-env')
})

test('examples/host/run.ts: a 25-line host runs a mock agent program', async () => {
  const { execFileSync } = await import('node:child_process')
  const env = { ...process.env }
  delete env.ANTHROPIC_API_KEY
  const out = execFileSync(process.execPath, ['examples/host/run.ts', 'examples/agents/01-tools.tin'], { encoding: 'utf8', env })
  assert.ok(out.length > 0)
  assert.doesNotMatch(out, /panic/)
})

test('no key: an agent call says how to get one or run offline, before anything is sent', async () => {
  const calls: Call[] = []
  const r = await runTin(CALC, { models: fetchModels({ apiKey: '', fetch: scriptedFetch([], calls) }) })
  assert.equal(r.kind, 'panic')
  assert.match(r.error!, /^Calc: no model key: set ANTHROPIC_API_KEY, or run offline/)
  assert.equal(calls.length, 0)
})

test('CLI resolver: provider-prefixed names map to plain Claude names; others are unknown', async () => {
  const { nodeModels } = await import('../src/providers.ts')
  const resolve = nodeModels(() => undefined)
  assert.equal(resolve('us.anthropic.claude-opus-5-5')!.model, 'claude-opus-5-5')
  // no name: the Tin model on this machine (src/local-model.ts), not Claude. A named server: on a machine without the
  // downloaded model the CLI would answer with the mock instead (tests/tin-model-fallback.test.ts)
  const local = nodeModels((n) => (n === 'TIN_LOCAL_URL' ? 'http://127.0.0.1:9/v1' : undefined))
  assert.equal(local('')!.model, 'cagataydev/tin-2b-v3-4bit')
  assert.equal(resolve('gpt-9'), undefined)
})
