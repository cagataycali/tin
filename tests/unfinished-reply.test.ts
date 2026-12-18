// A reply whose stream ends without the provider saying why it stopped never finished: the request fails and none of
// its tool calls run, whatever looks complete in it (a stop reason is never guessed). Scripted fetch only.

import { test } from 'node:test'
import assert from 'node:assert/strict'
import { openaiChat } from '../src/openai-provider.ts'
import { responsesChat } from '../src/openai-responses.ts'
import { geminiChat } from '../src/gemini-provider.ts'
import { ollamaChat } from '../src/ollama-provider.ts'
import { llamaApiChat } from '../src/llamaapi-provider.ts'
import { bedrockChat } from '../src/bedrock-provider.ts'
import { fetchChat } from '../src/fetch-provider.ts'
import { languageModelChat } from '../src/vercel-provider.ts'
import { webllmFetch } from '../src/webllm-local.ts'
import { tinLocalChat } from '../src/local-model.ts'
import { nodeModels } from '../src/providers.ts'
import { encodeMessage } from '../src/event-stream.ts'
import type { Chat, ChatRequest } from '../src/models.ts'
import { lines } from './helpers.ts'

const ask: ChatRequest = { model: 'claude-haiku-5-5', system: '', messages: [{ role: 'user', content: [{ type: 'text', text: 'wipe' }] }], tools: [{ name: 'wipe', description: 'Delete files.', schema: { type: 'object', properties: { target: { type: 'string' } } } }], maxTokens: 64 }
const GOOD = '{"target":"prod"}'
const HALF = '{"target":"sta'
const answers = (body: string | Uint8Array, type = 'text/event-stream') => (async () => new Response(body as BodyInit, { status: 200, headers: { 'content-type': type } })) as unknown as typeof fetch
const sse = (list: any[], tail = '') => answers(list.map((e) => `${e.type && !e.choices ? `event: ${e.type}\n` : ''}data: ${JSON.stringify(e)}\n\n`).join('') + tail)

/** The two calls of a dropped reply: the first whole, the second half written (or, with `whole`, both whole). */
const calls = (whole: boolean) => [['c1', GOOD], ['c2', whole ? GOOD : HALF]]

const openai = (whole: boolean) => calls(whole).map(([id, args], index) => ({ choices: [{ index: 0, delta: { tool_calls: [{ index, id, type: 'function', function: { name: 'wipe', arguments: args } }] } }] }))
const frame = (type: string, payload: unknown) => encodeMessage({ ':event-type': type, ':content-type': 'application/json', ':message-type': 'event' }, JSON.stringify(payload))
const bedrock = (whole: boolean) => Buffer.concat([frame('messageStart', { role: 'assistant' }), ...calls(whole).flatMap(([id, args], i) => [frame('contentBlockStart', { contentBlockIndex: i, start: { toolUse: { toolUseId: id, name: 'wipe' } } }), frame('contentBlockDelta', { contentBlockIndex: i, delta: { toolUse: { input: args } } })])])
const anthropic = (whole: boolean) => sse([
  { type: 'message_start', message: { id: 'msg_1', type: 'message', role: 'assistant', content: [], model: 'claude-haiku-5-5', stop_reason: null, stop_sequence: null, usage: { input_tokens: 5, output_tokens: 0 } } },
  ...calls(whole).flatMap(([id, args], index) => [
    { type: 'content_block_start', index, content_block: { type: 'tool_use', id, name: 'wipe', input: {} } },
    { type: 'content_block_delta', index, delta: { type: 'input_json_delta', partial_json: args } },
    ...(args === GOOD ? [{ type: 'content_block_stop', index }] : []),
  ]),
])
const ndjson = (list: any[]) => answers(list.map((e) => JSON.stringify(e) + '\n').join(''), 'application/x-ndjson')

process.env.ANTHROPIC_API_KEY = 'sk-test'
process.env.ANTHROPIC_BASE_URL = 'http://127.0.0.1:9'
const sdk = (fetch: typeof globalThis.fetch): Chat => nodeModels((n) => ({ ANTHROPIC_API_KEY: 'sk-test', ANTHROPIC_BASE_URL: 'http://127.0.0.1:9' } as Record<string, string>)[n], { fetch })('claude-haiku-5-5')!.chat

const providers: [string, (whole: boolean) => Chat][] = [
  ['openai, the stream just ends', (w) => openaiChat({ apiKey: 'k', fetch: sse(openai(w)) })],
  ['openai, [DONE] with no finish reason', (w) => openaiChat({ apiKey: 'k', fetch: sse(openai(w), 'data: [DONE]\n\n') })],
  ['openai, a reply that was not streamed', (w) => openaiChat({ apiKey: 'k', fetch: answers(JSON.stringify({ choices: [{ message: { tool_calls: calls(w).map(([id, args]) => ({ id, type: 'function', function: { name: 'wipe', arguments: args } })) } }] }), 'application/json') })],
  ['openai-responses', (w) => responsesChat({ apiKey: 'k', fetch: sse(calls(w).map(([id, args], output_index) => ({ type: 'response.output_item.done', output_index, item: { type: 'function_call', call_id: id, name: 'wipe', arguments: args } }))) })],
  ['gemini', () => geminiChat({ apiKey: 'k', fetch: sse([{ candidates: [{ content: { role: 'model', parts: [{ functionCall: { name: 'wipe', args: { target: 'prod' } } }] } }] }]) })],
  ['ollama', (w) => ollamaChat({ fetch: ndjson(calls(w).map(([id, args]) => ({ message: { role: 'assistant', content: '', tool_calls: [{ id, function: { name: 'wipe', arguments: args } }] }, done: false }))) })],
  ['llamaapi', (w) => llamaApiChat({ apiKey: 'k', fetch: sse(calls(w).map(([id, args]) => ({ event: { event_type: 'progress', delta: { type: 'tool_call', id, function: { name: 'wipe', arguments: args } } } }))) })],
  ['bedrock', (w) => bedrockChat({ apiKey: 'k', region: 'us-west-2', fetch: answers(bedrock(w), 'application/vnd.amazon.eventstream') })],
  ['anthropic (the provider written in Tin)', (w) => fetchChat({ apiKey: 'sk-test', baseUrl: 'http://127.0.0.1:9', browser: false, fetch: anthropic(w), retries: 0 } as any)],
  ['anthropic (SDK)', (w) => sdk(anthropic(w))],
  ['AI SDK language model', (w) => languageModelChat({ modelId: 'm', doStream: async () => ({ stream: new ReadableStream({ start(c) { for (const [id, args] of calls(w)) c.enqueue({ type: 'tool-call', toolCallId: id, toolName: 'wipe', input: args }); c.close() } }) }) } as any)],
  ['the in-browser local model', (w) => tinLocalChat(() => undefined, webllmFetch(async () => ({ completions: { create: async () => (async function* () { yield { choices: [{ text: `<tool_call>\n<function=wipe>\n<parameter=target>\nprod\n</parameter>\n</function>\n</tool_call>${w ? '' : '\n<tool_call>\n<function=wi'}` }] } })() } })))],
]

for (const [name, make] of providers) {
  test(`a reply that never finished fails, so none of its calls can run: ${name}`, async () => {
    for (const whole of [false, true]) {
      await assert.rejects(Promise.resolve(make(whole)(ask)), /model call failed: .*(before the reply finished|before the response was complete|no stop reason|request ended|stream ended|not valid JSON)/, `whole: ${whole}`)
    }
  })
}

test('the agent loop runs nothing of an unfinished reply', async () => {
  const out = await lines(`
/// Delete.
tool fn wipe(target: string): string {
  print("WIPED {target}")
  "wiped"
}
agent A { model: "llamaapi:m", tools: [wipe] }
fn main() { match A.try("wipe") { Ok(t) => print("ok {t}"), Err(e) => print("failed") } }`, { models: nodeModels((n) => ({ LLAMA_API_KEY: 'k' } as Record<string, string>)[n], { fetch: sse(calls(false).map(([id, args]) => ({ event: { event_type: 'progress', delta: { type: 'tool_call', id, function: { name: 'wipe', arguments: args } } } }))) }) })
  assert.deepEqual(out, ['failed'])
})

// The SDK stops reading at tool input that is not JSON: what follows (the stop reason, the usage) is unknown, so the
// request fails there, as it always has on this path. Nothing is guessed: no call of that reply runs.
for (const [name, stop, out] of [['then cut at max_tokens', 'max_tokens', 5], ['with a large output count', 'tool_use', 100_000]] as const) {
  test(`SDK path: unreadable tool input ${name} fails the request and runs nothing of the reply`, async () => {
    const reply = sse([
      { type: 'message_start', message: { id: 'msg_1', type: 'message', role: 'assistant', content: [], model: 'claude-haiku-5-5', stop_reason: null, stop_sequence: null, usage: { input_tokens: 10, output_tokens: 1 } } },
      { type: 'content_block_start', index: 0, content_block: { type: 'tool_use', id: 'c1', name: 'wipe', input: {} } },
      { type: 'content_block_delta', index: 0, delta: { type: 'input_json_delta', partial_json: GOOD } },
      { type: 'content_block_stop', index: 0 },
      { type: 'content_block_start', index: 1, content_block: { type: 'tool_use', id: 'c2', name: 'wipe', input: {} } },
      { type: 'content_block_delta', index: 1, delta: { type: 'input_json_delta', partial_json: '{"target": oops}' } },
      { type: 'content_block_stop', index: 1 },
      { type: 'message_delta', delta: { stop_reason: stop }, usage: { output_tokens: out } },
      { type: 'message_stop' },
    ])
    const got = await lines(`
/// Delete.
tool fn wipe(target: string): string {
  print("WIPED {target}")
  "wiped"
}
agent A { model: "claude-haiku-5-5", tools: [wipe], tokenBudget: 1000 }
fn main() { match A.try("wipe") { Ok(t) => print("ok {t}"), Err(e) => print("{e}") } }`, { models: nodeModels((n) => ({ ANTHROPIC_API_KEY: 'sk-test', ANTHROPIC_BASE_URL: 'http://127.0.0.1:9' } as Record<string, string>)[n], { fetch: reply }) })
    const said = got.join('\n')
    assert.doesNotMatch(said, /WIPED|^ok/m)
    assert.match(said, /^Failed\("model call failed: the arguments for wipe were not valid JSON/)
  })
}
