// The output limit. maxTokens 0 on a request means nothing set one, and then Tin sends no limit of its own: the model
// gives the default. The Messages API requires the field, so it carries the model's own maximum (the model table, else
// the API's model list), never a number Tin picked. A limit from a tokenBudget is sent as it is, and left out again
// only when the provider says it is more than the model writes. No network.

import { test } from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { tinChat, type TinProvider } from '../src/tin-models.ts'
import { fetchChat } from '../src/fetch-provider.ts'
import { nodeModels } from '../src/providers.ts'
import { converseBody } from '../src/bedrock-provider.ts'
import { cosmosChat } from '../src/cosmos-provider.ts'
import { languageModelChat } from '../src/vercel-provider.ts'
import { tinLocalChat } from '../src/local-model.ts'
import { webllmFetch } from '../src/webllm-local.ts'
import { ANTHROPIC_MODELS } from '../src/anthropic-models.ts'
import { limitsTin } from '../scripts/anthropic-limits-tin.mjs'

const ask = (model: string, maxTokens: number) => ({ model, system: '', maxTokens, tools: [], messages: [{ role: 'user' as const, content: [{ type: 'text' as const, text: 'hi' }] }] })
const bodyOf = (init: any) => JSON.parse(typeof init.body === 'string' ? init.body : new TextDecoder().decode(init.body))
const refuse = (message: string, status = 400) => new Response(JSON.stringify({ error: { message } }), { status })

/** A server that records what it is sent and answers each request with answer(n). */
function server(answer: (n: number) => Response = () => refuse('stop here'), models: Record<string, number> = {}) {
  const posts: any[] = []
  const asked: string[] = []
  const fetch = (async (url: any, init: any) => {
    const u = String(url?.url ?? url)
    if ((init?.method ?? url?.method) === 'GET') {
      asked.push(u)
      const id = decodeURIComponent(u.split('/models/')[1] ?? '').split('?')[0]
      return models[id] ? new Response(JSON.stringify({ id, type: 'model', max_tokens: models[id] }), { status: 200, headers: { 'content-type': 'application/json' } }) : refuse('not found', 404)
    }
    posts.push(bodyOf(init))
    return answer(posts.length - 1)
  }) as unknown as typeof globalThis.fetch
  return { fetch, posts, asked }
}

async function sent(provider: TinProvider, options: Record<string, unknown>, maxTokens: number, model = 'm'): Promise<any> {
  const s = server()
  await tinChat(provider, { apiKey: 'test-key', baseUrl: 'http://127.0.0.1:9', retries: 0, ...options }, { fetch: s.fetch })(ask(model, maxTokens)).catch(() => {})
  assert.ok(s.posts[0], `${provider} sent a request`)
  return s.posts[0]
}

/** The providers whose API does not need a limit: name, options, where the limit goes, model. */
const OPTIONAL: [TinProvider, Record<string, unknown>, string, string?][] = [
  ['openai', {}, 'max_tokens'],
  ['openai', { maxTokensField: 'max_completion_tokens' }, 'max_completion_tokens'],
  ['openai-responses', {}, 'max_output_tokens'],
  ['llamaapi', {}, 'max_completion_tokens'],
  ['gemini', {}, 'generationConfig.maxOutputTokens'],
  ['ollama', {}, 'options.num_predict'],
  ['bedrock', {}, 'inferenceConfig.maxTokens', 'us.amazon.nova-lite-v1:0'],
]
const at = (b: any, path: string) => path.split('.').reduce((o, k) => o?.[k], b)

for (const [provider, options, field, model] of OPTIONAL) {
  test(`${provider} ${field}: no limit is sent unless one is set`, async () => {
    assert.equal(at(await sent(provider, options, 0, model), field), undefined)
    assert.equal(at(await sent(provider, options, 700, model), field), 700)
  })
}

test('bedrock Converse: no inferenceConfig at all without a limit, in the body Tin builds and in TypeScript', async () => {
  const model = 'us.amazon.nova-lite-v1:0'
  assert.equal('inferenceConfig' in (await sent('bedrock', {}, 0, model)), false)
  assert.equal('inferenceConfig' in (converseBody(ask(model, 0) as any, {} as any) as any), false)
  assert.deepEqual((converseBody(ask(model, 700) as any, {} as any) as any).inferenceConfig, { maxTokens: 700 })
})

// OpenAI-compatible APIs, Responses, Llama API and Gemini refuse a limit above the model's own
const REFUSALS: [TinProvider, string, string][] = [
  ['openai', 'max_tokens', 'max_tokens is too large: 900000. This model supports at most 16384 completion tokens, whereas you provided 900000.'],
  ['openai', 'max_tokens', "'max_tokens' or 'max_completion_tokens' is too large: 900000. This model's maximum context length is 8192 tokens."],
  ['openai-responses', 'max_output_tokens', "Invalid 'max_output_tokens': integer above maximum value. Expected a value <= 128000, but got 900000 instead."],
  ['llamaapi', 'max_completion_tokens', 'max_completion_tokens must be less than or equal to 8192'],
  ['gemini', 'generationConfig.maxOutputTokens', 'Unable to submit request because it has a maxOutputTokens value of 900000 but the supported range is from 1 (inclusive) to 65537 (exclusive).'],
]
for (const [provider, field, message] of REFUSALS) {
  test(`${provider}: a budget above what the model writes is left out and the request sent once more: ${message.slice(0, 50)}`, async () => {
    const s = server((n) => refuse(n === 0 ? message : 'stop here'))
    await assert.rejects(tinChat(provider, { apiKey: 'test-key', baseUrl: 'http://127.0.0.1:9', retries: 0 }, { fetch: s.fetch })(ask('m', 900000)), /stop here/)
    assert.equal(s.posts.length, 2)
    assert.equal(at(s.posts[0], field), 900000)
    assert.equal(at(s.posts[1], field), undefined)
  })
  test(`${provider}: nothing is sent twice when no limit was set, or the refusal is about something else`, async () => {
    for (const [maxTokens, said] of [[0, message], [900000, 'max_tokens must be at least 16'], [900000, 'the prompt is too large']] as [number, string][]) {
      const s = server(() => refuse(said))
      await assert.rejects(tinChat(provider, { apiKey: 'test-key', baseUrl: 'http://127.0.0.1:9', retries: 0 }, { fetch: s.fetch })(ask('m', maxTokens)))
      assert.equal(s.posts.length, 1, `${maxTokens} ${said}`)
    }
  })
}

test('a limit the program wrote in body: is not taken out', async () => {
  const s = server(() => refuse('max_tokens is too large: 900000'))
  await assert.rejects(tinChat('openai', { apiKey: 'test-key', baseUrl: 'http://127.0.0.1:9', retries: 0 }, { fetch: s.fetch })({ ...ask('m', 500), options: { body: { max_tokens: 900000 } } } as any))
  assert.equal(s.posts.length, 1)
  assert.equal(s.posts[0].max_tokens, 900000)
})

// ── the Messages API ────────────────────────────────────────────────────

Object.assign(process.env, { ANTHROPIC_API_KEY: 'test-key', ANTHROPIC_BASE_URL: 'http://127.0.0.1:9' })
const env = (n: string) => process.env[n]
const PATHS: [string, (f: typeof fetch, model: string) => ReturnType<typeof fetchChat>][] = [
  ['Tin provider', (fetch) => fetchChat({ apiKey: 'test-key', baseUrl: 'http://127.0.0.1:9', browser: false, fetch, retries: 0 })],
  ['SDK path', (fetch, model) => nodeModels(env, { fetch })(model)!.chat],
]

const ok = (stop: unknown = 'end_turn') => {
  const events: any[] = [
    { type: 'message_start', message: { id: 'msg_1', type: 'message', role: 'assistant', content: [], model: 'x', stop_reason: null, stop_sequence: null, usage: { input_tokens: 1, output_tokens: 1 } } },
    { type: 'content_block_start', index: 0, content_block: { type: 'text', text: '' } },
    { type: 'content_block_delta', index: 0, delta: { type: 'text_delta', text: 'hello' } },
    { type: 'content_block_stop', index: 0 },
    { type: 'message_delta', delta: { stop_reason: typeof stop === 'string' ? stop : 'end_turn' }, usage: { output_tokens: 2 } },
    { type: 'message_stop' },
  ]
  return new Response(events.map((e) => `event: ${e.type}\ndata: ${JSON.stringify(e)}\n\n`).join(''), { status: 200, headers: { 'content-type': 'text/event-stream' } })
}

for (const [path, chat] of PATHS) {
  test(`Anthropic (${path}): the model's own maximum, or the budget when that is less`, async () => {
    for (const [model, budget, expected] of [
      ['claude-haiku-5-5', 0, ANTHROPIC_MODELS['claude-haiku-5-5'].maxTokens],
      ['claude-haiku-4-5-20251001', 0, 64000],
      ['claude-haiku-4-5', 0, 64000],
      ['claude-haiku-5-5', 700, 700],
      ['claude-haiku-4-5', 900000, 64000],
    ] as [string, number, number][]) {
      const s = server(ok)
      await chat(s.fetch, model)(ask(model, budget))
      assert.equal(s.posts[0].max_tokens, expected, `${model} ${budget}`)
      assert.deepEqual(s.asked, [], 'the table has it: nothing is asked')
    }
  })

  test(`Anthropic (${path}): a model the table does not have is asked about once`, async () => {
    const model = `claude-unlisted-${path.length}`
    const s = server(ok, { [model]: 12345 })
    const c = chat(s.fetch, model)
    const first = await c(ask(model, 0))
    await c(ask(model, 0))
    await c(ask(model, 90000))
    await c(ask(model, 12))
    assert.deepEqual(s.posts.map((p) => p.max_tokens), [12345, 12345, 12345, 12])
    assert.equal(s.asked.length, 1)
    assert.match(s.asked[0], new RegExp(`/v1/models/${model}`))
    assert.equal('maxTokensLimit' in (first as object), false)
  })

  test(`Anthropic (${path}): a model nobody knows takes the budget, else goes without a limit, and a refusal says what to write`, async () => {
    const model = `claude-nobody-${path.length}`
    // a proxy that has its own default answers
    const filled = server(ok)
    const c = chat(filled.fetch, model)
    await c(ask(model, 640))
    await c(ask(model, 0))
    assert.deepEqual(filled.posts.map((p) => ('max_tokens' in p ? p.max_tokens : 'none')), [640, 'none'])
    // an API that requires the field refuses
    const s = server(() => refuse('max_tokens: Field required'))
    await assert.rejects(chat(s.fetch, model)(ask(model, 0)), new RegExp(`max_tokens: Field required[\\s\\S]*does not know how many output tokens '${model}' can write[\\s\\S]*body: \\{ max_tokens: N \\}`))
    assert.equal(s.posts.length, 1)
    assert.equal('max_tokens' in s.posts[0], false, 'nothing is sent with a guessed number')
    // any other refusal is said as it is
    const other = server(() => refuse('model: not found', 404))
    await assert.rejects(chat(other.fetch, model)(ask(model, 0)), (e: Error) => /was not found/.test(e.message) && !/max_tokens/.test(e.message))
  })

  test(`Anthropic (${path}): "the API has none to give" is remembered; a failed question is asked again`, async () => {
    const none = server(ok)
    const c = chat(none.fetch, `claude-none-${path.length}`)
    await c(ask(`claude-none-${path.length}`, 0))
    await c(ask(`claude-none-${path.length}`, 0))
    assert.equal(none.asked.length, 1, '404 is an answer')
    let gets = 0
    const flaky = (async (url: any, init: any) => ((init?.method ?? url?.method) === 'GET' ? (gets++, refuse('overloaded', 503)) : ok())) as unknown as typeof globalThis.fetch
    const f = chat(flaky, `claude-flaky-${path.length}`)
    await f(ask(`claude-flaky-${path.length}`, 5))
    const first = gets
    await f(ask(`claude-flaky-${path.length}`, 5))
    assert.ok(first > 0 && gets > first, `${first} then ${gets}`)
  })

  // the model's maximum may be more than what is left of the context window: the API then stops there and says so
  test(`Anthropic (${path}): a reply that filled the context window is not a finished reply`, async () => {
    const full = server(() => ok('model_context_window_exceeded'))
    const r = await chat(full.fetch, 'claude-haiku-5-5')(ask('claude-haiku-5-5', 0))
    assert.deepEqual([r.stop, r.detail], ['context', "the conversation filled the model's context window"])
  })

  test(`Anthropic (${path}): thinking without a known limit adds none`, async () => {
    const model = `claude-nobody-thinks-${path.length}`
    const s = server(ok)
    await chat(s.fetch, model)({ ...ask(model, 0), options: { thinking: { type: 'enabled', budget: 2048 } } } as any)
    assert.equal('max_tokens' in s.posts[0], false)
  })
}

test('Anthropic: the agent\'s body: { max_tokens } is what is sent, for any model', async () => {
  for (const model of ['claude-haiku-5-5', 'claude-nobody-body']) {
    const s = server(ok)
    await fetchChat({ apiKey: 'test-key', baseUrl: 'http://127.0.0.1:9', browser: false, fetch: s.fetch, retries: 0 })({ ...ask(model, 0), options: { body: { max_tokens: 77 } } } as any)
    assert.equal(s.posts[0].max_tokens, 77)
    assert.deepEqual(s.asked, [])
  }
})

test('bedrock-anthropic: the model\'s maximum under any form of its id, and the budget when less', async () => {
  const keys = { AWS_BEARER_TOKEN_BEDROCK: 'test-key', BEDROCK_BASE_URL: 'http://127.0.0.1:9' } as Record<string, string>
  for (const [model, budget, expected] of [['us.anthropic.claude-haiku-4-5-20251001-v1:0', 0, 64000], ['global.anthropic.claude-haiku-5-5', 0, ANTHROPIC_MODELS['claude-haiku-5-5'].maxTokens], ['us.anthropic.claude-haiku-4-5-20251001-v1:0', 300, 300]] as [string, number, number][]) {
    const s = server()
    await nodeModels((n) => keys[n], { fetch: s.fetch })(`bedrock-anthropic:${model}`)!.chat(ask(model, budget)).catch(() => {})
    assert.equal(s.posts[0]?.max_tokens, expected, `${model} ${budget}`)
  }
})

test('the Tin copy of the model table is current (npm run models:anthropic)', () => {
  assert.equal(readFileSync(new URL('../std/models/limits.tin', import.meta.url), 'utf8'), limitsTin(ANTHROPIC_MODELS))
})

// ── local models, cosmos, the AI SDK ────────────────────────────────────

test('the local Tin model: no limit is sent, to its server or to the in-tab engine, unless one is set', async () => {
  const model = 'cagataydev/tin-0.8b-4bit'
  const limits: unknown[] = []
  const http = server()
  const tab = webllmFetch(async () => ({ completions: { create: async (r: Record<string, unknown>) => (limits.push('max_tokens' in r ? r.max_tokens : 'none'), (async function* () {})()) } }))
  for (const fetch of [http.fetch, tab]) for (const maxTokens of [0, 700]) await tinLocalChat(() => undefined, fetch)(ask(model, maxTokens)).catch(() => {})
  assert.deepEqual(http.posts.map((p) => ('max_tokens' in p ? p.max_tokens : 'none')), ['none', 700])
  assert.deepEqual(limits, ['none', 700])
})

test('cosmos: no limit unless one is set, and a set one is not cut to a Tin number', async () => {
  const s = server()
  for (const maxTokens of [0, 700, 50000]) await cosmosChat({ fetch: s.fetch, baseUrl: 'http://127.0.0.1:9' })(ask('cosmos3-edge-reasoner', maxTokens)).catch(() => {})
  assert.deepEqual(s.posts.map((p) => ('max_tokens' in p ? p.max_tokens : 'none')), ['none', 700, 50000])
})

test('an AI SDK model is given maxOutputTokens only when a limit is set', async () => {
  const given: unknown[] = []
  const model = { specificationVersion: 'v3', provider: 'test', modelId: 'm', doStream: async (o: Record<string, unknown>) => (given.push('maxOutputTokens' in o ? o.maxOutputTokens : 'none'), Promise.reject(new Error('stop here'))) }
  for (const maxTokens of [0, 700]) await languageModelChat(model as any)(ask('m', maxTokens)).catch(() => {})
  assert.deepEqual(given, ['none', 700])
})
