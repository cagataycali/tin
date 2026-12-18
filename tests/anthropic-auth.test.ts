// How a Claude call is signed and addressed (src/providers.ts, src/env-models.ts): the runtime's own environment,
// a key or a token, any id after `anthropic:`, and the trace headers. A scripted fetch: no network, no key.
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { nodeModels } from '../src/providers.ts'
import { envModels } from '../src/env-models.ts'
import type { ChatContext, ChatRequest, ModelResolver } from '../src/models.ts'

type Sent = { url: string; headers: Headers; body: any }

function recorder() {
  const sent: Sent[] = []
  const fetch = (async (url: any, init: any) => {
    sent.push({ url: String(url), headers: new Headers(init?.headers ?? {}), body: JSON.parse(init?.body ?? 'null') })
    return new Response(JSON.stringify({ type: 'error', error: { type: 'authentication_error', message: 'scripted' } }), { status: 401, headers: { 'content-type': 'application/json' } })
  }) as typeof globalThis.fetch
  return { sent, fetch }
}

const paths: [string, Record<string, string>, (env: (n: string) => string | undefined, f: typeof fetch) => ModelResolver][] = [
  ['the SDK', {}, (env, fetch) => nodeModels(env, { fetch })],
  ['TIN_PROVIDER=fetch', { TIN_PROVIDER: 'fetch' }, (env, fetch) => nodeModels(env, { fetch })],
  ['a browser host', {}, (env, fetch) => envModels(env, { fetch, browser: true })],
]

async function ask(models: ModelResolver, name: string, extra: Partial<ChatRequest> = {}, ctx?: ChatContext): Promise<string> {
  const r = models(name)
  if (!r) return `no provider for ${name}`
  try {
    await r.chat({ model: r.model, system: '', messages: [{ role: 'user', content: [{ type: 'text', text: 'hi' }] }], tools: [], maxTokens: 16, ...extra }, ctx)
    return 'answered'
  } catch (e) {
    return (e as Error).message
  }
}

/** The credential on the wire, however the path sends it. */
const credential = (s: Sent) => s.headers.get('x-api-key') ?? s.headers.get('authorization')?.replace(/^Bearer /, '')

const kinds: [string, Partial<ChatRequest>][] = [['a plain request', {}], ['a request with options', { options: { effort: 'low' } }]]

for (const [path, base, make] of paths) {
  for (const [kind, extra] of kinds) {
    for (const [what, vars, want] of [
      ['the key', { ANTHROPIC_API_KEY: 'test-key' }, 'test-key'],
      ['a token alone', { ANTHROPIC_AUTH_TOKEN: 'test-token' }, 'test-token'],
      ['a token beside an empty key', { ANTHROPIC_API_KEY: '', ANTHROPIC_AUTH_TOKEN: 'test-token' }, 'test-token'],
      ['the key when both are set', { ANTHROPIC_API_KEY: 'test-key', ANTHROPIC_AUTH_TOKEN: 'test-token' }, 'test-key'],
    ] as const) {
      test(`${path}, ${kind}: ${what} is what gets sent`, async () => {
        const { sent, fetch } = recorder()
        const env: Record<string, string> = { ...base, ...vars }
        const out = await ask(make((n) => env[n], fetch), 'claude-haiku-5-5', extra)
        assert.match(out, /not authorised/, out)
        assert.equal(credential(sent[0]), want)
        assert.equal(sent[0].url.startsWith('https://api.anthropic.com/v1/messages'), true, sent[0].url)
      })
    }

    test(`${path}, ${kind}: no key and no token says so and sends nothing`, async () => {
      const { sent, fetch } = recorder()
      assert.match(await ask(make((n) => base[n], fetch), 'claude-haiku-5-5', extra), /no model key/)
      assert.equal(sent.length, 0)
    })

    test(`${path}, ${kind}: ANTHROPIC_BASE_URL is where it goes`, async () => {
      const { sent, fetch } = recorder()
      const env: Record<string, string> = { ...base, ANTHROPIC_API_KEY: 'k', ANTHROPIC_BASE_URL: 'http://stand-in.invalid' }
      await ask(make((n) => env[n], fetch), 'claude-haiku-5-5', extra)
      assert.equal(sent[0].url.startsWith('http://stand-in.invalid/v1/messages'), true, sent[0].url)
    })
  }

  test(`${path}: an id after anthropic: goes to the API as written; a bare unknown name does not`, async () => {
    const { sent, fetch } = recorder()
    const env: Record<string, string> = { ...base, ANTHROPIC_API_KEY: 'k' }
    const models = make((n) => env[n], fetch)
    assert.match(await ask(models, 'anthropic:no-such-model'), /no-such-model/)
    // the Models API is asked first how much a model the table does not have can write (std/models/anthropic.tin)
    assert.equal(sent[0].url.endsWith('/v1/models/no-such-model'), true, sent[0].url)
    assert.equal(sent[1].body.model, 'no-such-model')
    assert.equal(await ask(models, 'gpt-5'), 'no provider for gpt-5')
  })
}

for (const [kind, extra] of kinds) {
  test(`the chat span's trace context is sent with ${kind}`, async () => {
    const { sent, fetch } = recorder()
    const traceparent = `00-${'a'.repeat(32)}-${'b'.repeat(16)}-01`
    await ask(nodeModels((n) => (n === 'ANTHROPIC_API_KEY' ? 'k' : undefined), { fetch }), 'claude-haiku-5-5', extra, { traceparent })
    assert.equal(sent[0].headers.get('traceparent'), traceparent)
  })
}
