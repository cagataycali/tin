// The model providers written in Tin (std/models/*.tin), through the bridge the TypeScript
// hosts use (src/tin-models.ts). The wire-format tests are tests/fetch-provider.test.ts and
// tests/anthropic-extras.test.ts: fetchChat is the Tin provider now.

import { test } from 'node:test'
import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { tinChat } from '../src/tin-models.ts'
import { ModelError } from '../src/fetch-provider.ts'

test('src/std-sources.ts is generated from std/**/*.tin and current', () => {
  execFileSync(process.execPath, ['scripts/std.mjs', '--check'], { cwd: new URL('..', import.meta.url) })
})

const events = (crlf: boolean) => {
  const nl = crlf ? '\r\n' : '\n'
  const ev = (d: object) => `event: x${nl}data: ${JSON.stringify(d)}${nl}${nl}`
  return [
    ': a comment line' + nl + nl,
    ev({ type: 'message_start', message: { usage: { input_tokens: 3, cache_creation_input_tokens: 4, output_tokens: 1 } } }),
    ev({ type: 'content_block_start', index: 0, content_block: { type: 'text', text: '' } }),
    ev({ type: 'content_block_delta', index: 0, delta: { type: 'text_delta', text: 'añ€😀 ' } }),
    ev({ type: 'content_block_delta', index: 0, delta: { type: 'text_delta', text: 'done' } }),
    ev({ type: 'message_delta', delta: { stop_reason: 'max_tokens' }, usage: { output_tokens: 9 } }),
  ].join('')
}

/** A fetch whose body arrives in pieces of n bytes, cutting through characters and line ends. */
const pieces = (text: string, n: number) => (async () => {
  const b = new TextEncoder().encode(text)
  return new Response(new ReadableStream({ start(c) { for (let i = 0; i < b.length; i += n) c.enqueue(b.slice(i, i + n)); c.close() } }))
}) as unknown as typeof fetch

const req = { model: 'claude-x', system: '', maxTokens: 50, tools: [], messages: [{ role: 'user' as const, content: [{ type: 'text' as const, text: 'hi' }] }] }

test('tin anthropic: SSE split anywhere (1..9 bytes, CRLF or LF) gives the same answer and stream', async () => {
  for (const crlf of [false, true]) {
    for (const n of [1, 2, 3, 5, 9, 4096]) {
      let streamed = ''
      const r = await tinChat('anthropic', { apiKey: 'k', retries: 0 }, { fetch: pieces(events(crlf), n) })({ ...req, onText: (t) => (streamed += t) })
      assert.equal(streamed, 'añ€😀 done', `n=${n} crlf=${crlf}`)
      assert.deepEqual(r, { content: [{ type: 'text', text: 'añ€😀 done' }], raw: [{ type: 'text', text: 'añ€😀 done' }], stop: 'max_tokens', stopReason: 'max_tokens', usage: { input_tokens: 3, cache_creation_input_tokens: 4, output_tokens: 9 }, cacheReadTokens: 0, cacheWriteTokens: 4, inputTokens: 7, outputTokens: 9, streamed: true })
    }
  }
})

test('tin anthropic: concurrent calls keep their streams apart', async () => {
  const chat = tinChat('anthropic', { apiKey: 'k' }, { fetch: pieces(events(false), 3) })
  const outs = ['', '', '', '']
  await Promise.all(outs.map((_, i) => chat({ ...req, onText: (t) => (outs[i] += t) })))
  assert.deepEqual(outs, Array(4).fill('añ€😀 done'))
})

test('tin anthropic: a stream error event and a cut connection are ModelErrors', async () => {
  const bad = `event: error\ndata: {"type":"error","error":{"message":"Overloaded"}}\n\n`
  await assert.rejects(tinChat('anthropic', { apiKey: 'k' }, { fetch: pieces(bad, 4) })(req), (e: any) => e instanceof ModelError && e.message === 'model call failed: Overloaded')
  const cut = (async () => new Response(new ReadableStream({ start(c) { c.enqueue(new TextEncoder().encode('data: {"type":"mess')); c.error(new Error('terminated')) } }))) as unknown as typeof fetch
  await assert.rejects(tinChat('anthropic', { apiKey: 'k' }, { fetch: cut })(req), /the connection closed mid-reply \(terminated\)/)
})
