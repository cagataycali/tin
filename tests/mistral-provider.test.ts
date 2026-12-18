// The Mistral provider (src/mistral-provider.ts): the OpenAI-shaped provider with Mistral's
// endpoint, id shape and chunked content. Scripted `fetch`, no network.

import { test } from 'node:test'
import assert from 'node:assert/strict'
import { mistralChat } from '../src/mistral-provider.ts'
import { shortId, toOpenAIMessages } from '../src/openai-provider.ts'
import { nodeModels } from '../src/providers.ts'
import { lines, runTin } from './helpers.ts'

type Call = { url: string; headers: Record<string, string>; body: any }

function sseBody(chunks: any[]): ReadableStream<Uint8Array> {
  const bytes = new TextEncoder().encode(chunks.map((c) => `data: ${JSON.stringify(c)}\n\n`).join('') + 'data: [DONE]\n\n')
  let i = 0
  return new ReadableStream({
    pull(c) {
      if (i >= bytes.length) return c.close()
      c.enqueue(bytes.slice(i, (i += 10)))
    },
  })
}
function scriptedFetch(responses: (any[] | { status: number; body: string })[], calls: Call[] = []): typeof fetch {
  let i = 0
  return (async (url: string, init: any) => {
    calls.push({ url, headers: init.headers, body: JSON.parse(init.body) })
    const r = responses[Math.min(i++, responses.length - 1)]
    if (Array.isArray(r)) return new Response(sseBody(r), { status: 200, headers: { 'content-type': 'text/event-stream' } })
    return new Response(r.body, { status: r.status })
  }) as any
}
const delta = (d: any, finish?: string, usage?: any) => ({ choices: [{ index: 0, delta: d, finish_reason: finish ?? null }], ...(usage ? { usage } : {}) })

const program = `
/// Add two integers.
tool fn add(a: int, b: int): int => a + b
agent Calc {
  model: "mistral:mistral-large-latest"
  system: "calc"
  tools: [add]
  on text(chunk) => write("<{chunk}>")
}
fn main() {
  print(Calc("add 2 and 3"))
  print(Calc.tokens())
}
`
const keyed = (fetch: typeof globalThis.fetch) => nodeModels((n) => ({ MISTRAL_API_KEY: 'm-key' } as any)[n], { fetch })

test('mistral: the agent loop runs end to end; tool results carry the name', async () => {
  const calls: Call[] = []
  const fetch = scriptedFetch(
    [
      [delta({ role: 'assistant', content: '' }), delta({ tool_calls: [{ id: 'Ab3dE6gH9', function: { name: 'add', arguments: '{"a": 2, "b": 3}' } }] }, 'tool_calls', { prompt_tokens: 11, completion_tokens: 4 })],
      // a reasoning model streams content as chunks; thinking is kept out of the reply
      [delta({ content: [{ type: 'thinking', thinking: [{ type: 'text', text: 'easy' }] }] }), delta({ content: [{ type: 'text', text: 'Five.' }] }), delta({}, 'stop', { prompt_tokens: 20, completion_tokens: 2 })],
    ],
    calls,
  )
  const out = await lines(program, { models: keyed(fetch) })
  assert.equal(out[0], '<Five.>Five.')
  assert.equal(out[1], String(11 + 4 + 20 + 2))
  const [first, second] = calls
  assert.equal(first.url, 'https://api.mistral.ai/v1/chat/completions')
  assert.equal(first.headers.authorization, 'Bearer m-key')
  assert.equal(first.body.model, 'mistral-large-latest')
  assert.equal(first.body.max_tokens, undefined) // no tokenBudget: no output limit is sent
  assert.equal(first.body.stream_options, undefined)
  assert.deepEqual(second.body.messages.slice(2), [
    { role: 'assistant', content: null, tool_calls: [{ id: 'Ab3dE6gH9', type: 'function', function: { name: 'add', arguments: '{"a":2,"b":3}' } }] },
    { role: 'tool', tool_call_id: 'Ab3dE6gH9', content: '5', name: 'add' },
  ])
})

test('mistral: ids from another provider are mapped to its 9-character shape, stably', () => {
  const id = shortId('toolu_01XyZ-long-anthropic-id')
  assert.match(id, /^[a-zA-Z0-9]{9}$/)
  assert.equal(shortId('toolu_01XyZ-long-anthropic-id'), id)
  assert.notEqual(shortId('toolu_02'), shortId('toolu_03'))
  assert.equal(shortId('Ab3dE6gH9'), 'Ab3dE6gH9')
  const msgs = toOpenAIMessages('', [
    { role: 'assistant', content: [{ type: 'tool_use', id: 'toolu_1', name: 't', input: {} }] },
    { role: 'user', content: [{ type: 'tool_result', id: 'toolu_1', text: 'x', isError: false }] },
  ], 'mistral')
  assert.equal(msgs[0].tool_calls[0].id, shortId('toolu_1'))
  assert.equal(msgs[1].tool_call_id, shortId('toolu_1'))
  // the plain OpenAI dialect leaves ids and tool messages alone
  const plain = toOpenAIMessages('', [
    { role: 'assistant', content: [{ type: 'tool_use', id: 'toolu_1', name: 't', input: {} }] },
    { role: 'user', content: [{ type: 'tool_result', id: 'toolu_1', text: 'x', isError: false }] },
  ])
  assert.deepEqual(plain[1], { role: 'tool', tool_call_id: 'toolu_1', content: 'x' })
})

test('mistral: no key, bad key, model_length and errors', async () => {
  const noKey = await runTin(program, { models: nodeModels(() => undefined) })
  assert.match(noKey.error!, /Calc: no model key: set MISTRAL_API_KEY/)
  const ask = { model: 'mistral-x', system: '', messages: [{ role: 'user' as const, content: [{ type: 'text' as const, text: 'hi' }] }], tools: [], maxTokens: 5 }
  await assert.rejects(mistralChat({ apiKey: 'bad', fetch: scriptedFetch([{ status: 401, body: '{"message":"Unauthorized","request_id":"r"}' }]) })(ask), /mistral did not accept the key for mistral-x \(401\): Unauthorized/)
  await assert.rejects(mistralChat({ apiKey: 'k', fetch: scriptedFetch([{ status: 400, body: '{"object":"error","message":"Invalid model: mistral-x","type":"invalid_model"}' }]) })(ask), /mistral has no model 'mistral-x' \(400\): Invalid model: mistral-x/)
  const long = await mistralChat({ apiKey: 'k', fetch: scriptedFetch([[delta({ content: 'and th' }, 'model_length')]]) })(ask)
  assert.equal(long.stop, 'max_tokens')
  await assert.rejects(mistralChat({ apiKey: 'k', fetch: scriptedFetch([[delta({ content: 'x' }, 'error')]]) })(ask), /stopped the reply with an error/)
})
