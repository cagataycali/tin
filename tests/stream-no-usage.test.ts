// A server or proxy that reports no usage. Tin counts only what the provider reports, so such a reply is answered and
// counts 0 (or the part that was reported). The Anthropic SDK path threw "Cannot read properties of undefined (reading
// 'output_tokens')" from inside the SDK instead. No network.

import { test } from 'node:test'
import assert from 'node:assert/strict'
import { fetchChat } from '../src/fetch-provider.ts'
import { nodeModels } from '../src/providers.ts'

const env = { ANTHROPIC_API_KEY: 'test-key', ANTHROPIC_BASE_URL: 'http://127.0.0.1:9' }
// the SDK client reads its key and base URL from process.env
Object.assign(process.env, env)

/** A reply with a text and a tool call; start and delta are what message_start and message_delta say about usage. */
function reply(start: object, delta: object, finished = true): typeof fetch {
  const events: any[] = [
    { type: 'message_start', message: { id: 'msg_1', type: 'message', role: 'assistant', content: [], model: 'claude-haiku-5-5', stop_reason: null, stop_sequence: null, ...start } },
    { type: 'content_block_start', index: 0, content_block: { type: 'text', text: '' } },
    { type: 'content_block_delta', index: 0, delta: { type: 'text_delta', text: 'adding' } },
    { type: 'content_block_stop', index: 0 },
    { type: 'content_block_start', index: 1, content_block: { type: 'tool_use', id: 'toolu_1', name: 'add', input: {} } },
    { type: 'content_block_delta', index: 1, delta: { type: 'input_json_delta', partial_json: '{"a": 1' } },
    { type: 'content_block_delta', index: 1, delta: { type: 'input_json_delta', partial_json: '23}' } },
    { type: 'content_block_stop', index: 1 },
    ...(finished ? [{ type: 'message_delta', delta: { stop_reason: 'tool_use' }, ...delta }, { type: 'message_stop' }] : []),
  ]
  return (async () => new Response(events.map((e) => `event: ${e.type}\ndata: ${JSON.stringify(e)}\n\n`).join(''), { status: 200, headers: { 'content-type': 'text/event-stream' } })) as any
}

const req = { model: 'claude-haiku-5-5', system: '', messages: [{ role: 'user' as const, content: [{ type: 'text' as const, text: 'add' }] }], tools: [{ name: 'add', description: 'add', schema: { type: 'object', properties: { a: { type: 'integer' } } } }], maxTokens: 64 }
const sdk = (fetch: typeof fetch) => nodeModels((n) => (env as Record<string, string>)[n], { fetch })('claude-haiku-5-5')!.chat
const tin = (fetch: typeof fetch) => fetchChat({ apiKey: 'test-key', baseUrl: env.ANTHROPIC_BASE_URL, browser: false, fetch, retries: 0 })

const start = { usage: { input_tokens: 5, output_tokens: 1 } }
const delta = { usage: { output_tokens: 7 } }
const CASES: [string, object, object, number, number][] = [
  ['no usage at all', {}, {}, 0, 0],
  ['null usage', { usage: null }, { usage: null }, 0, 0],
  ['usage only at the end', {}, delta, 0, 7],
  ['usage only at the start', start, {}, 5, 1],
  ['usage in both', start, delta, 5, 7],
]

for (const [path, chat] of [['SDK path', sdk], ['Tin provider', tin]] as const) {
  for (const [what, s, d, input, output] of CASES) {
    test(`${what}: the reply is answered and counts what was reported (${path})`, async () => {
      let streamed = ''
      const r = await chat(reply(s, d))({ ...req, onText: (t) => (streamed += t) })
      assert.deepEqual(r.content, [{ type: 'text', text: 'adding' }, { type: 'tool_use', id: 'toolu_1', name: 'add', input: { a: 123 } }])
      assert.equal(r.stop, 'tool_use')
      assert.deepEqual([r.inputTokens, r.outputTokens], [input, output])
      assert.equal(streamed, 'adding')
    })
  }
  test(`a stream that stops before the end is still an error without usage (${path})`, async () => {
    await assert.rejects(chat(reply({}, {}, false))(req), /ended before the reply finished/)
  })
}
