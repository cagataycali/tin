// @anthropic-ai/sdk 1.9.0: "streaming: reject characters that aren't JSON in streamed tool input". The SDK's
// lenient partial-JSON parser used to skip a comment or join `12 3` into 123, returning a value the text does not
// contain; now it rejects them. Tin never takes such a value on any Anthropic path. On the SDK path (`tin run`) the
// rest of the stream is lost with it, so the request fails. The provider written in Tin (TIN_PROVIDER=fetch, browser,
// WASI, native, bedrock-anthropic share AnthropicStream) reads to the end: the call comes back marked invalid with no
// input, and the agent loop answers it with an error (audit B25). Valid JSON split across deltas still parses. No network.
// Checked 2026-11-16: SDK 1.8.0 returned {"a":123} for '{"a": 12' + ' 3}'; 1.9.0 throws a plain AnthropicError, which the
// SDK path turns into a ModelError.

import { test } from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { fetchChat, ModelError } from '../src/fetch-provider.ts'
import { nodeModels } from '../src/providers.ts'

const root = new URL('..', import.meta.url).pathname

/** One tool_use message whose input arrives as these input_json_delta pieces. */
function toolStream(pieces: string[]): string {
  const ev: any[] = [
    { type: 'message_start', message: { id: 'msg_1', type: 'message', role: 'assistant', content: [], model: 'claude-haiku-5-5', stop_reason: null, stop_sequence: null, usage: { input_tokens: 5, output_tokens: 0 } } },
    { type: 'content_block_start', index: 0, content_block: { type: 'tool_use', id: 'toolu_1', name: 'add', input: {} } },
    ...pieces.map((p) => ({ type: 'content_block_delta', index: 0, delta: { type: 'input_json_delta', partial_json: p } })),
    { type: 'content_block_stop', index: 0 },
    { type: 'message_delta', delta: { stop_reason: 'tool_use' }, usage: { output_tokens: 7 } },
    { type: 'message_stop' },
  ]
  return ev.map((e) => `event: ${e.type}\ndata: ${JSON.stringify(e)}\n\n`).join('')
}

const sse = (pieces: string[]) => (async () => new Response(toolStream(pieces), { status: 200, headers: { 'content-type': 'text/event-stream', 'request-id': 'req_1' } })) as any

const req = { model: 'claude-haiku-5-5', system: '', messages: [{ role: 'user' as const, content: [{ type: 'text' as const, text: 'add' }] }], tools: [{ name: 'add', description: 'add', schema: { type: 'object', properties: { a: { type: 'integer' } } } }], maxTokens: 64 }

const BAD: [string, string[]][] = [
  ['numbers joined by a space', ['{"a": 12', ' 3}']],
  ['a comment', ['{"a": 1 /* x */', '}']],
  ['a bare word', ['{"a": 1, ', 'oops}']],
]
const GOOD: [string, string[], unknown][] = [
  ['valid JSON split mid-number', ['{"a": 1', '23}'], { a: 123 }],
  ['valid JSON split mid-string with an escape', ['{"s": "x\\', 'ny"}'], { s: 'x\ny' }],
]

// the SDK client reads its key and base URL from process.env
process.env.ANTHROPIC_API_KEY = 'sk-test'
process.env.ANTHROPIC_BASE_URL = 'http://127.0.0.1:9'

function sdkChat(fetch: any) {
  const r = nodeModels((n) => ({ ANTHROPIC_API_KEY: 'sk-test', ANTHROPIC_BASE_URL: 'http://127.0.0.1:9' } as any)[n], { fetch })('claude-haiku-5-5')!
  return r.chat
}
const tinChat = (fetch: any) => fetchChat({ apiKey: 'sk-test', baseUrl: 'http://127.0.0.1:9', browser: false, fetch, retries: 0 } as any)

test('stream tool input: the installed SDK is 1.9.0 or newer (the strictness this file checks)', () => {
  const v = JSON.parse(readFileSync(join(root, 'node_modules/@anthropic-ai/sdk/package.json'), 'utf8')).version
  const [maj, min] = v.split('.').map(Number)
  assert.ok(maj > 1 || (maj === 1 && min >= 9), `@anthropic-ai/sdk ${v} < 1.9.0`)
})

const MARKED = [{ type: 'tool_use', id: 'toolu_1', name: 'add', input: {}, invalid: true }]
for (const [what, pieces] of BAD) {
  test(`stream tool input: ${what} fails the call — SDK path`, async () => {
    await assert.rejects(sdkChat(sse(pieces))(req), (e: any) => {
      assert.ok(e instanceof ModelError, String(e))
      assert.match(e.message, /arguments for add were not valid JSON/)
      return true
    })
  })
  test(`stream tool input: ${what} marks the call invalid, with no value — Tin provider (fetch/WASI/native/bedrock-anthropic)`, async () => {
    const r = await tinChat(sse(pieces))(req)
    assert.deepEqual(r.content, MARKED)
    assert.equal(r.stop, 'tool_use')
    assert.doesNotMatch(JSON.stringify(r.raw), /123|oops/)
  })
}

for (const [what, pieces, input] of GOOD) {
  test(`stream tool input: ${what} parses — both paths`, async () => {
    for (const chat of [sdkChat(sse(pieces)), tinChat(sse(pieces))]) {
      const r = await chat(req)
      assert.deepEqual(r.content, [{ type: 'tool_use', id: 'toolu_1', name: 'add', input }])
      assert.equal(r.stop, 'tool_use')
    }
  })
}
