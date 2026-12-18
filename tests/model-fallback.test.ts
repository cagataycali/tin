// Server-side fallback (src/providers.ts): a Claude model that can decline a request is asked with a fallback on every
// path nodeModels() takes. Any request option (effort: …) used to switch to the provider written in Tin and drop it.
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { nodeModels } from '../src/providers.ts'
import { lines } from './helpers.ts'

type Call = { headers: Record<string, string>; body: any }

const events = [
  { type: 'message_start', message: { id: 'm', type: 'message', role: 'assistant', model: 'claude-sonnet-5-5', content: [], stop_reason: null, usage: { input_tokens: 5, output_tokens: 0 } } },
  { type: 'content_block_start', index: 0, content_block: { type: 'text', text: '' } },
  { type: 'content_block_delta', index: 0, delta: { type: 'text_delta', text: 'ok' } },
  { type: 'content_block_stop', index: 0 },
  { type: 'message_delta', delta: { stop_reason: 'end_turn' }, usage: { output_tokens: 3 } },
  { type: 'message_stop' },
]

async function wire(options: string, env: Record<string, string> = {}, ask = 'A("hi")', model = 'claude-sonnet-5-5'): Promise<Call> {
  const calls: Call[] = []
  const fetch = (async (_url: any, init: any) => {
    const headers = Object.fromEntries([...new Headers(init.headers)])
    calls.push({ headers, body: JSON.parse(String(init.body)) })
    const text = events.map((e) => `event: ${e.type}\ndata: ${JSON.stringify(e)}\n\n`).join('')
    return new Response(text, { status: 200, headers: { 'content-type': 'text/event-stream' } })
  }) as typeof globalThis.fetch
  const vars: Record<string, string> = { ANTHROPIC_API_KEY: 'test-key', ...env }
  const src = `agent A {\n  model: "${model}"\n  ${options}\n}\nfn main() { print(${ask}) }\n`
  const out = await lines(src, { models: nodeModels((k) => vars[k], { fetch }), env: (k: string) => vars[k] ?? '' } as any)
  assert.equal(out[0], 'ok')
  assert.equal(calls.length, 1)
  return calls[0]
}

const BETA = 'server-side-fallback-2026-07-01'
const hasFallback = (c: Call) => {
  assert.equal(c.body.fallbacks, 'default')
  assert.deepEqual(c.headers['anthropic-beta'].split(',').filter((b) => b.startsWith('server-side-fallback')), [BETA])
}

test('a plain request has the server-side fallback', async () => hasFallback(await wire('')))

test('a request option keeps it', async () => {
  const c = await wire('effort: high')
  assert.equal(c.body.output_config.effort, 'high')
  hasFallback(c)
})

test("the agent's other betas are sent beside it", async () => {
  const c = await wire('betas: ["context-1m-2025-08-07"]')
  hasFallback(c)
  assert.ok(c.headers['anthropic-beta'].includes('context-1m-2025-08-07'))
})

test('a question with parts keeps it', async () => hasFallback(await wire('', {}, 'A.ask([document("tin")])')))

test('TIN_PROVIDER=fetch has it too', async () => {
  hasFallback(await wire('', { TIN_PROVIDER: 'fetch' }))
  hasFallback(await wire('effort: low', { TIN_PROVIDER: 'fetch' }))
})

test("an agent's own fallbacks, or its own fallback beta, are left as written", async () => {
  const own = await wire('fallbacks: { models: ["claude-sonnet-5"] }')
  assert.deepEqual(own.body.fallbacks, { models: ['claude-sonnet-5'] })
  assert.ok(!(own.headers['anthropic-beta'] ?? '').includes(BETA))
  const body = await wire('body: { fallbacks: [] }')
  assert.deepEqual(body.body.fallbacks, [])
  const beta = await wire('betas: ["server-side-fallback-2026-06-01"]')
  assert.equal(beta.body.fallbacks, undefined)
  assert.equal(beta.headers['anthropic-beta'], 'server-side-fallback-2026-06-01')
  const header = await wire('headers: { "anthropic-beta": "server-side-fallback-2026-06-01" }')
  assert.equal(header.body.fallbacks, undefined)
})

test('a model without a fallback gets none, with options or without', async () => {
  for (const [options, env] of [['', {}], ['stop: ["END"]', {}], ['', { TIN_PROVIDER: 'fetch' }]] as const) {
    const c = await wire(options, env, 'A("hi")', 'claude-haiku-4-5')
    assert.equal(c.body.fallbacks, undefined)
    assert.ok(!(c.headers['anthropic-beta'] ?? '').includes('server-side-fallback'))
  }
})
