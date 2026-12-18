// envModels (src/env-models.ts): every fetch provider from environment-style variables, with
// routing. What the playground passes as `models`. Scripted fetch; no network.

import { test } from 'node:test'
import assert from 'node:assert/strict'
import { envModels, PROVIDER_ENV } from '../src/env-models.ts'
import { PROVIDERS } from '../src/model-names.ts'
import { lines } from './helpers.ts'
import { providerInfo } from '../src/provider-info.ts'

test('envModels: each provider resolves, Claude goes over fetch with the browser header, chains work', async () => {
  const seen: { url: string; headers: any }[] = []
  const fetch = (async (url: string, init: any) => {
    seen.push({ url, headers: init.headers })
    if (url.includes('anthropic')) return new Response('{"error":{"message":"nope"}}', { status: 401 })
    const body = 'data: {"choices":[{"index":0,"delta":{"content":"ok"},"finish_reason":"stop"}]}\n\ndata: [DONE]\n\n'
    return new Response(body, { status: 200, headers: { 'content-type': 'text/event-stream' } })
  }) as any
  const vars: Record<string, string> = { ANTHROPIC_API_KEY: 'a', OPENAI_API_KEY: 'o', OPENAI_BASE_URL: 'https://x.test/v1' }
  const models = envModels((n) => vars[n], { fetch })
  for (const p of PROVIDERS) assert.ok(models(p === "anthropic" ? "anthropic:claude-x" : p === "tin" ? "tin:0.8b" : `${p}:some-model`), p)
  assert.deepEqual(Object.keys(PROVIDER_ENV).sort(), PROVIDERS.filter((p) => p !== 'anthropic').sort())
  const out = await lines(`agent A { model: "claude-opus-5-5 | openai:m" }\nfn main() { print(A("hi")) }\n`, { models })
  assert.deepEqual(out, ['ok'])
  assert.equal(seen[0].url, 'https://api.anthropic.com/v1/messages')
  assert.equal(seen[0].headers['anthropic-dangerous-direct-browser-access'], 'true')
  assert.equal(seen.at(-1)!.url, 'https://x.test/v1/chat/completions')
  // an agent with no model uses TIN_MODEL
  const viaDefault = envModels((n) => ({ ...vars, TIN_MODEL: 'openai:m' } as any)[n], { fetch })
  assert.equal(viaDefault('')?.model, 'm')
})

test('provider-info: the docs table names exactly the providers Tin resolves, with their variables', () => {
  assert.deepEqual(providerInfo.map((p) => p.prefix).sort(), [...PROVIDERS].sort())
  for (const p of providerInfo) {
    if (p.prefix === 'anthropic') continue
    const cfg = PROVIDER_ENV[p.prefix as keyof typeof PROVIDER_ENV]
    if (cfg.key) assert.ok(p.env.includes(cfg.key), `${p.prefix} docs miss ${cfg.key}`) // the local Tin model needs no key
    assert.ok(p.env.includes(cfg.base!), `${p.prefix} docs miss ${cfg.base}`)
  }
})
