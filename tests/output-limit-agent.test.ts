// The output limit an agent's request carries, for each provider: with a tokenBudget, what is left of it; without one,
// no limit field at all, so the model gives the default. The Messages API requires the field and carries the model's own
// maximum. No number of Tin's goes out. Scripted fetch; the native cases use a server on 127.0.0.1.

import { test } from 'node:test'
import assert from 'node:assert/strict'
import { execFile } from 'node:child_process'
import { mkdtempSync, writeFileSync } from 'node:fs'
import { createServer } from 'node:http'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { promisify } from 'node:util'
import { openaiChat } from '../src/openai-provider.ts'
import { responsesChat } from '../src/openai-responses.ts'
import { llamaApiChat } from '../src/llamaapi-provider.ts'
import { litellmChat } from '../src/litellm-provider.ts'
import { llamacppChat } from '../src/llamacpp-provider.ts'
import { mistralChat } from '../src/mistral-provider.ts'
import { writerChat } from '../src/writer-provider.ts'
import { gatewayChat, languageModelChat } from '../src/vercel-provider.ts'
import { cosmosChat } from '../src/cosmos-provider.ts'
import { tinLocalChat } from '../src/local-model.ts'
import { fetchChat } from '../src/fetch-provider.ts'
import { geminiChat } from '../src/gemini-provider.ts'
import { ollamaChat } from '../src/ollama-provider.ts'
import { bedrockChat } from '../src/bedrock-provider.ts'
import { nativeAvailable } from '../src/native.ts'
import type { Chat } from '../src/models.ts'
import { lines } from './helpers.ts'

const program = (model: string, budget: string) => `agent A { model: "${model}"${budget} }
fn main() {
  match A.try("hi") {
    Ok(s) => print("ok {s}")
    Err(e) => print("err")
  }
}
`

type Make = (fetch: typeof globalThis.fetch) => Chat
const o = { apiKey: 'test-key', baseUrl: 'http://127.0.0.1:9/v1', retries: 0 }
const none = [undefined, 500, 900000]
/** name, provider, where the limit goes, and what goes out without a budget, under 500 and under 900000 */
const PROVIDERS: [string, Make, string, (number | undefined)[], string?][] = [
  ['openai (api.openai.com)', (fetch) => openaiChat({ apiKey: 'test-key', retries: 0, fetch }), 'max_completion_tokens', none],
  ['openai (compatible server)', (fetch) => openaiChat({ ...o, fetch }), 'max_tokens', none],
  ['openai-responses', (fetch) => responsesChat({ ...o, fetch }), 'max_output_tokens', none],
  ['llamaapi', (fetch) => llamaApiChat({ ...o, fetch }), 'max_completion_tokens', none],
  ['litellm', (fetch) => litellmChat({ ...o, fetch }), 'max_tokens', none],
  ['llamacpp', (fetch) => llamacppChat({ ...o, fetch }), 'max_tokens', none],
  ['mistral', (fetch) => mistralChat({ ...o, fetch }), 'max_tokens', none],
  ['writer', (fetch) => writerChat({ ...o, fetch }), 'max_tokens', none],
  ['vercel AI Gateway', (fetch) => gatewayChat({ ...o, fetch }), 'max_tokens', none],
  ['cosmos', (fetch) => cosmosChat({ ...o, fetch }), 'max_tokens', none],
  ['the local Tin model', (fetch) => tinLocalChat(() => undefined, fetch), 'max_tokens', none],
  ['gemini', (fetch) => geminiChat({ ...o, fetch }), 'generationConfig.maxOutputTokens', none],
  ['ollama', (fetch) => ollamaChat({ ...o, fetch }), 'options.num_predict', none],
  ['bedrock Converse', (fetch) => bedrockChat({ ...o, fetch }), 'inferenceConfig.maxTokens', none, 'us.amazon.nova-lite-v1:0'],
  ['anthropic', (fetch) => fetchChat({ ...o, browser: false, fetch }), 'max_tokens', [128000, 500, 128000], 'claude-haiku-5-5'],
]
const BUDGETS = ['', ', tokenBudget: 500', ', tokenBudget: 900000']

for (const [name, make, field, want, model] of PROVIDERS) {
  test(`${name}: what is left of a tokenBudget is sent, and without one ${want[0] === undefined ? 'no limit' : "the model's maximum"}`, async () => {
    const sent: unknown[] = []
    for (const budget of BUDGETS) {
      const fetch = (async (_url: string, init: any) => {
        const body = JSON.parse(typeof init.body === 'string' ? init.body : new TextDecoder().decode(init.body))
        sent.push(field.split('.').reduce((o, k) => o?.[k], body))
        return new Response('{"error":{"message":"stop here"}}', { status: 400 })
      }) as unknown as typeof globalThis.fetch
      await lines(program('x', budget), { models: () => ({ chat: make(fetch), model: model ?? 'm' }) })
    }
    assert.deepEqual(sent, want)
  })
}

test('an AI SDK language model: maxOutputTokens is set when a tokenBudget is', async () => {
  const sent: unknown[] = []
  const model = { specificationVersion: 'v3', modelId: 'm', doStream: async (options: any) => { sent.push(options.maxOutputTokens); throw new Error('stop here') } }
  for (const budget of BUDGETS) await lines(program('x', budget), { models: () => ({ chat: languageModelChat(model as any), model: 'm' }) })
  assert.deepEqual(sent, none)
})

const sse = (res: any, events: any[]) => {
  res.writeHead(200, { 'content-type': 'text/event-stream' })
  res.end(events.map((e) => `event: ${e.type}
data: ${JSON.stringify(e)}

`).join(''))
}
const reply = (stop: string, written: number) => [
  { type: 'message_start', message: { id: 'msg_1', type: 'message', role: 'assistant', content: [], model: 'x', stop_reason: null, stop_sequence: null, usage: { input_tokens: 1, output_tokens: 1 } } },
  { type: 'content_block_start', index: 0, content_block: { type: 'text', text: '' } },
  { type: 'content_block_delta', index: 0, delta: { type: 'text_delta', text: 'hello' } },
  { type: 'content_block_stop', index: 0 },
  { type: 'message_delta', delta: { stop_reason: stop }, usage: { output_tokens: written } },
  { type: 'message_stop' },
]

async function native(run: (build: (name: string, source: string) => Promise<(env: Record<string, string>) => Promise<string>>, url: string) => Promise<void>, handle: (req: any, body: string, res: any) => void) {
  const server = createServer((req, res) => {
    let body = ''
    req.on('data', (d) => (body += d))
    req.on('end', () => handle(req, body, res))
  })
  await new Promise<void>((ok) => server.listen(0, '127.0.0.1', () => ok()))
  try {
    const dir = mkdtempSync(join(tmpdir(), 'tin-limit-'))
    await run(async (name, source) => {
      writeFileSync(join(dir, `${name}.tin`), source)
      await promisify(execFile)(process.execPath, [new URL('../bin/tin', import.meta.url).pathname, 'build', join(dir, `${name}.tin`), '--native', '-o', join(dir, name)])
      return async (env) => (await promisify(execFile)(join(dir, name), [], { env: { TIN_MESH_SCOUTING: 'off', ...env } })).stdout
    }, `http://127.0.0.1:${(server.address() as any).port}`)
  } finally {
    server.close()
  }
}

test('native executables: the same limits', { skip: !nativeAvailable() && 'needs wasm2c' }, async () => {
  const seen: unknown[] = []
  await native(async (build, url) => {
    for (const [name, model, want] of [['openai', 'openai:m', none], ['tin', 'tin:0.8b', none], ['claude', 'anthropic:claude-haiku-5-5', [128000, 500, 128000]]] as const) {
      seen.length = 0
      for (const [i, budget] of BUDGETS.entries()) {
        const run = await build(`${name}${i}`, program(model, budget))
        await run({ OPENAI_API_KEY: 'test-key', OPENAI_BASE_URL: `${url}/v1`, TIN_LOCAL_URL: `${url}/v1`, ANTHROPIC_API_KEY: 'test-key', ANTHROPIC_BASE_URL: url })
      }
      assert.deepEqual(seen, [...want], name)
    }
  }, (_req, body, res) => (seen.push(JSON.parse(body).max_tokens), res.writeHead(400, { 'content-type': 'application/json' }), res.end('{"error":{"message":"stop here"}}')))
})

test('native executables: a model the table lacks is asked about once per question; one nobody knows goes without a limit', { skip: !nativeAvailable() && 'needs wasm2c' }, async () => {
  const seen: unknown[] = []
  let required = false
  await native(async (build, url) => {
    const env = { ANTHROPIC_API_KEY: 'test-key', ANTHROPIC_BASE_URL: url }
    // two questions of two turns each (a tool call, then the answer)
    const twice = (model: string) => `tool fn ping(): string => "pong"\nagent A { model: "anthropic:${model}", tools: [ping] }\nfn main() {\n  print(A("one"))\n  print(A("two"))\n}\n`
    const once = (agent: string) => `agent A { ${agent} }\nfn main() {\n  match A.try("one") {\n    Ok(s) => print(s)\n    Err(e) => print("{e}")\n  }\n}\n`
    const known = await build('known', twice('claude-unlisted'))
    assert.equal(await known(env), 'hello\nhello\n')
    const asked = (model: string, sent: unknown) => [`GET /v1/models/${model}`, sent, sent, `GET /v1/models/${model}`, sent, sent]
    assert.deepEqual(seen, asked('claude-unlisted', 12345))
    seen.length = 0
    const nobody = await build('nobody', twice('claude-nobody'))
    assert.equal(await nobody(env), 'hello\nhello\n')
    assert.deepEqual(seen, asked('claude-nobody', 'none'))
    seen.length = 0
    required = true
    const refused = await build('refused', once('model: "anthropic:claude-nobody"'))
    assert.match(await refused(env), /max_tokens: Field required[\s\S]*does not know how many output tokens 'claude-nobody' can write[\s\S]*body: \{ max_tokens: N \}/)
    seen.length = 0
    required = false
    const written = await build('written', once('model: "anthropic:claude-nobody", body: { max_tokens: 99 }'))
    assert.equal(await written(env), 'hello\n')
    assert.deepEqual(seen, [99])
  }, (req, body, res) => {
    if (req.method === 'GET') {
      seen.push(`GET ${req.url}`)
      const found = req.url.endsWith('claude-unlisted')
      res.writeHead(found ? 200 : 404, { 'content-type': 'application/json' })
      return res.end(found ? '{"id":"claude-unlisted","type":"model","max_tokens":12345}' : '{"error":{"message":"not found"}}')
    }
    seen.push(JSON.parse(body).max_tokens ?? 'none')
    if (required) return res.writeHead(400, { 'content-type': 'application/json' }), res.end('{"type":"error","error":{"type":"invalid_request_error","message":"max_tokens: Field required"}}')
    const turn = JSON.parse(body).messages.at(-1).content
    const answered = Array.isArray(turn) && turn.some((b: any) => b.type === 'tool_result')
    if (!body.includes('"ping"') || answered) return sse(res, reply('end_turn', 2))
    sse(res, [
      reply('tool_use', 2)[0],
      { type: 'content_block_start', index: 0, content_block: { type: 'tool_use', id: 'toolu_1', name: 'ping', input: {} } },
      { type: 'content_block_stop', index: 0 },
      { type: 'message_delta', delta: { stop_reason: 'tool_use' }, usage: { output_tokens: 2 } },
      { type: 'message_stop' },
    ])
  })
})

test("native executables: a reply cut short of the budget is the model's Cut; one cut at it is OverBudget", { skip: !nativeAvailable() && 'needs wasm2c' }, async () => {
  let written = 0
  await native(async (build, url) => {
    const source = (budget: number) => `agent A { model: "anthropic:claude-haiku-5-5", tokenBudget: ${budget} }\nfn main() {\n  match A.try("one") {\n    Ok(s) => print(s)\n    Err(e) => print("{e}")\n  }\n}\n`
    for (const [name, budget, out, expected] of [['model', 900000, 16, 'Cut'], ['budget', 500, 500, 'OverBudget(500)']] as const) {
      written = out
      const run = await build(name, source(budget))
      assert.equal(await run({ ANTHROPIC_API_KEY: 'test-key', ANTHROPIC_BASE_URL: url }), `${expected}\n`)
    }
  }, (_req, _body, res) => sse(res, reply('max_tokens', written)))
})
