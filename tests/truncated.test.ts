// A reply cut at the output token limit runs no tool call, whatever the provider: its tool calls may be half written
// (an argument missing means None to an Option parameter), so "cut" wins over "has tool calls" in every provider.
// Scripted fetch only; nothing touches the network.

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
import { nodeModels } from '../src/providers.ts'
import { webllmFetch } from '../src/webllm-local.ts'
import { tinLocalChat } from '../src/local-model.ts'
import { encodeMessage } from '../src/event-stream.ts'
import type { Chat, ChatRequest } from '../src/models.ts'
import { lines } from './helpers.ts'

const ask: ChatRequest = { model: 'm', system: '', messages: [{ role: 'user', content: [{ type: 'text', text: 'purge' }] }], tools: [{ name: 'purge', description: 'Delete files.', schema: { type: 'object', properties: { prefix: { type: 'string' } } } }], maxTokens: 10 }

const answers = (body: string | Uint8Array, type = 'text/event-stream') => (async () => new Response(body as BodyInit, { status: 200, headers: { 'content-type': type } })) as unknown as typeof fetch
const sse = (events: any[]) => answers(events.map((e) => `${e.type && !e.choices ? `event: ${e.type}\n` : ''}data: ${JSON.stringify(e)}\n\n`).join(''))

const openaiCut = (finish: string, args = '') => sse([
  { choices: [{ index: 0, delta: { tool_calls: [{ index: 0, id: 'c1', type: 'function', function: { name: 'purge', arguments: args } }] } }] },
  { choices: [{ index: 0, delta: {}, finish_reason: finish }] },
])
const openaiPlain = answers(JSON.stringify({ choices: [{ message: { tool_calls: [{ id: 'c1', type: 'function', function: { name: 'purge', arguments: '{}' } }] }, finish_reason: 'length' }] }), 'application/json')

const responsesCut = sse([{ type: 'response.incomplete', response: { status: 'incomplete', incomplete_details: { reason: 'max_output_tokens' }, output: [{ type: 'function_call', call_id: 'c1', name: 'purge', arguments: '{}' }] } }])

const geminiCut = sse([{ candidates: [{ content: { role: 'model', parts: [{ functionCall: { name: 'purge', args: {} } }] }, finishReason: 'MAX_TOKENS' }] }])

const ndjson = (events: any[]) => answers(events.map((e) => JSON.stringify(e) + '\n').join(''), 'application/x-ndjson')
const ollamaCut = ndjson([
  { message: { role: 'assistant', content: '', tool_calls: [{ function: { name: 'purge', arguments: {} } }] }, done: false },
  { message: { role: 'assistant', content: '' }, done: true, done_reason: 'length' },
])

const llamaCut = sse([
  { event: { event_type: 'progress', delta: { type: 'tool_call', id: 'c1', function: { name: 'purge', arguments: '{}' } } } },
  { event: { event_type: 'complete', delta: { type: 'text', text: '' }, stop_reason: 'length' } },
])

const frame = (type: string, payload: unknown) => encodeMessage({ ':event-type': type, ':content-type': 'application/json', ':message-type': 'event' }, JSON.stringify(payload))
const bedrockStop = (stopReason: string) => {
  const parts = [
    frame('messageStart', { role: 'assistant' }),
    frame('contentBlockStart', { contentBlockIndex: 0, start: { toolUse: { toolUseId: 'c1', name: 'purge' } } }),
    frame('contentBlockStop', { contentBlockIndex: 0 }),
    frame('messageStop', { stopReason }),
    frame('metadata', { usage: { inputTokens: 1, outputTokens: 1 } }),
  ]
  return answers(Buffer.concat(parts), 'application/vnd.amazon.eventstream')
}

const anthropicCut = sse([
  { type: 'message_start', message: { id: 'msg_1', type: 'message', role: 'assistant', content: [], model: 'claude-haiku-5-5', stop_reason: null, stop_sequence: null, usage: { input_tokens: 5, output_tokens: 0 } } },
  { type: 'content_block_start', index: 0, content_block: { type: 'tool_use', id: 'c1', name: 'purge', input: {} } },
  { type: 'content_block_stop', index: 0 },
  { type: 'message_delta', delta: { stop_reason: 'max_tokens' }, usage: { output_tokens: 7 } },
  { type: 'message_stop' },
])

const aiSdk = languageModelChat({
  modelId: 'm',
  doStream: async () => ({ stream: new ReadableStream({ start(c) { c.enqueue({ type: 'tool-call', toolCallId: 'c1', toolName: 'purge', input: '{}' }); c.enqueue({ type: 'finish', finishReason: 'length' }); c.close() } }) }),
} as any)

const sdk = (fetch: typeof globalThis.fetch): Chat => nodeModels((n) => ({ ANTHROPIC_API_KEY: 'sk-test', ANTHROPIC_BASE_URL: 'http://127.0.0.1:9' } as Record<string, string>)[n], { fetch })('claude-haiku-5-5')!.chat
process.env.ANTHROPIC_API_KEY = 'sk-test'
process.env.ANTHROPIC_BASE_URL = 'http://127.0.0.1:9'

const cases: [string, Chat][] = [
  ['openai, finish length', openaiChat({ apiKey: 'k', fetch: openaiCut('length') })],
  ['mistral, finish model_length', openaiChat({ apiKey: 'k', fetch: openaiCut('model_length', '{}') })],
  ['openai, a reply that was not streamed', openaiChat({ apiKey: 'k', fetch: openaiPlain })],
  ['openai-responses', responsesChat({ apiKey: 'k', fetch: responsesCut })],
  ['gemini', geminiChat({ apiKey: 'k', fetch: geminiCut })],
  ['ollama', ollamaChat({ fetch: ollamaCut })],
  ['llamaapi', llamaApiChat({ apiKey: 'k', fetch: llamaCut })],
  ['bedrock', bedrockChat({ apiKey: 'k', region: 'us-west-2', fetch: bedrockStop('max_tokens') })],
  ['anthropic (the provider written in Tin)', fetchChat({ apiKey: 'sk-test', baseUrl: 'http://127.0.0.1:9', browser: false, fetch: anthropicCut, retries: 0 } as any)],
  ['anthropic (SDK)', sdk(anthropicCut)],
  ['AI SDK language model', aiSdk],
  ['the in-browser local model', tinLocalChat(() => undefined, webllmFetch(async () => ({ completions: { create: async () => (async function* () { yield { choices: [{ text: '<tool_call>\n<function=purge>\n</function>\n</tool_call>\n<tool_call>\n<function=pur', finish_reason: 'length' }] } })() } })))],
]

for (const [name, chat] of cases) {
  test(`a cut reply is max_tokens although it holds a tool call: ${name}`, async () => {
    const r = await chat(ask)
    assert.equal(r.stop, 'max_tokens')
  })
}

test('bedrock: a full context window wins over the tool call too', async () => {
  const r = await bedrockChat({ apiKey: 'k', region: 'us-west-2', fetch: bedrockStop('model_context_window_exceeded') })(ask)
  assert.equal(r.stop, 'context')
})

test('the agent loop: the tool of a cut reply does not run, and the question is Cut', async () => {
  const out = await lines(`
/// Delete files.
tool fn purge(prefix: Option<string>): string {
  print("PURGED {prefix}")
  "purged"
}
agent A { model: "openai:fake", tools: [purge] }
fn main() { match A.try("purge") { Ok(t) => print(t), Err(e) => print("{e}") } }`, { models: nodeModels((n) => ({ OPENAI_API_KEY: 'k', OPENAI_API: 'chat' } as Record<string, string>)[n], { fetch: openaiCut('length') }) })
  assert.deepEqual(out, ['Cut'])
})
