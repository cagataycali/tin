// A model request nobody waits for is given up: stopping the asking task aborts it at the provider (through the
// providers written in Tin, the SDK, the AI SDK and routing), and the agent can be asked again at once.

import { test } from 'node:test'
import assert from 'node:assert/strict'
import { createServer } from 'node:http'
import { compile } from '../src/compiler.ts'
import { instantiate } from '../src/runtime.ts'
import { openaiChat } from '../src/openai-provider.ts'
import { geminiChat } from '../src/gemini-provider.ts'
import { ollamaChat } from '../src/ollama-provider.ts'
import { bedrockChat } from '../src/bedrock-provider.ts'
import { responsesChat } from '../src/openai-responses.ts'
import { llamaApiChat } from '../src/llamaapi-provider.ts'
import { litellmChat } from '../src/litellm-provider.ts'
import { llamacppChat } from '../src/llamacpp-provider.ts'
import { cosmosChat } from '../src/cosmos-provider.ts'
import { fetchChat } from '../src/fetch-provider.ts'
import { languageModelChat } from '../src/vercel-provider.ts'
import { nodeModels } from '../src/providers.ts'
import { routing } from '../src/routing.ts'
import type { Chat, ChatRequest, ChatResponse, ModelResolver } from '../src/models.ts'
import { lines } from './helpers.ts'

const wait = (ms: number) => new Promise((r) => setTimeout(r, ms))
const ask: ChatRequest = { model: 'm', system: '', messages: [{ role: 'user', content: [{ type: 'text', text: 'q' }] }], tools: [], maxTokens: 10 }
const said = (text: string): ChatResponse => ({ content: [{ type: 'text', text }], stop: 'end', inputTokens: 1, outputTokens: 1 })

/** A fetch that never answers; counts the requests whose signal was aborted. */
function hung() {
  const h = { calls: 0, aborted: 0, fetch: undefined as unknown as typeof fetch }
  h.fetch = ((_url: unknown, init?: RequestInit) =>
    new Promise<Response>((_, reject) => {
      h.calls++
      const give = () => (h.aborted++, reject(new DOMException('This operation was aborted', 'AbortError')))
      if (init?.signal?.aborted) return give()
      init?.signal?.addEventListener('abort', give, { once: true })
    })) as typeof fetch
  return h
}

process.env.ANTHROPIC_API_KEY = 'sk-test'
process.env.ANTHROPIC_BASE_URL = 'http://127.0.0.1:9'

const providers: [string, (f: typeof fetch) => Chat][] = [
  ['openai', (f) => openaiChat({ apiKey: 'k', fetch: f })],
  ['openai-responses', (f) => responsesChat({ apiKey: 'k', fetch: f })],
  ['gemini', (f) => geminiChat({ apiKey: 'k', fetch: f })],
  ['ollama', (f) => ollamaChat({ fetch: f })],
  ['llamaapi', (f) => llamaApiChat({ apiKey: 'k', fetch: f })],
  ['bedrock', (f) => bedrockChat({ apiKey: 'k', region: 'us-west-2', fetch: f })],
  ['litellm', (f) => litellmChat({ fetch: f })],
  ['llama.cpp', (f) => llamacppChat({ fetch: f })],
  ['cosmos', (f) => cosmosChat({ fetch: f })],
  ['anthropic (Tin)', (f) => fetchChat({ apiKey: 'sk-test', baseUrl: 'http://127.0.0.1:9', browser: false, fetch: f })],
  ['anthropic (SDK)', (f) => nodeModels((n) => ({ ANTHROPIC_API_KEY: 'sk-test', ANTHROPIC_BASE_URL: 'http://127.0.0.1:9' } as Record<string, string>)[n], { fetch: f })('claude-haiku-5-5')!.chat],
]

for (const [name, make] of providers) {
  test(`aborting a request aborts its fetch, and it is not retried: ${name}`, async () => {
    const h = hung()
    const chat = make(h.fetch)
    // cosmos asks the server for its model first: name one, so the request under test is the chat call
    const request = new AbortController()
    const r = Promise.resolve(chat({ ...ask, model: name === 'cosmos' ? 'cosmos3-edge-reasoner' : name === 'bedrock' ? 'us.amazon.nova-micro-v1:0' : name === 'anthropic (SDK)' ? 'claude-haiku-5-5' : 'm' }, { signal: request.signal }))
    r.catch(() => {})
    while (!h.calls) await wait(5)
    request.abort()
    await assert.rejects(r)
    await wait(700)
    assert.deepEqual([h.calls, h.aborted], [1, 1])
  })
}

test('aborting a request reaches an AI SDK language model', async () => {
  let seen: AbortSignal | undefined
  const chat = languageModelChat({ modelId: 'm', doStream: async (o: { abortSignal?: AbortSignal }) => ((seen = o.abortSignal), { stream: new ReadableStream({ start: (c) => (c.enqueue({ type: 'finish', finishReason: 'stop' }), c.close()) }) }) } as never)
  const request = new AbortController()
  await chat(ask, { signal: request.signal })
  assert.equal(seen, request.signal)
})

test('a request given up does not fall back to the next model, nor ask the classifier\'s candidate', async () => {
  for (const wanted of ['a:x | b:y', 'route(by: a:x; one: b:y; two: c:z)']) {
    const asked: string[] = []
    const base: ModelResolver = (name) => ({ model: name, chat: (_req, ctx) => new Promise((_, reject) => (asked.push(name), ctx?.signal?.addEventListener('abort', () => reject(new Error('aborted'))))) })
    const request = new AbortController()
    const r = Promise.resolve(routing(base)(wanted)!.chat(ask, { signal: request.signal }))
    r.catch(() => {})
    await wait(10)
    request.abort()
    await assert.rejects(r)
    assert.deepEqual(asked, ['a:x'])
  }
})

const WITHIN = `
agent A { model: "x" }
fn main() {
  let t = spawn A.ask("slow")
  match t.within(30ms) { Some(s) => print(s), None => print("timed out") }
  t.stop()
  print(A("fast"))
}`

for (const heeds of [true, false]) {
  test(`stopping a task aborts its model request and frees the agent at once (the provider ${heeds ? 'honours' : 'ignores'} the signal)`, async () => {
    let aborted = 0
    const chat: Chat = (req, ctx) => {
      const prompt = req.messages.at(-1)!.content.at(-1) as { text: string }
      if (prompt.text === 'fast') return said('quick')
      return new Promise((_, reject) => ctx!.signal!.addEventListener('abort', () => (aborted++, heeds && reject(new Error('aborted')))))
    }
    const out = await lines(WITHIN, { models: () => ({ chat, model: 'x' }) })
    assert.deepEqual(out, ['timed out', 'quick'])
    assert.equal(aborted, 1)
  })
}

test('stopping a task closes the connection of a real provider', async () => {
  let closed = 0
  let open = 0
  const server = createServer((req) => {
    open++
    req.socket.on('close', () => closed++)
  })
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', r))
  const port = (server.address() as { port: number }).port
  try {
    const out = await lines(WITHIN.replace('print(A("fast"))', 'print("on")').replace('30ms', '600ms').replace('model: "x"', 'model: "openai:fake"'), { models: nodeModels((n) => ({ OPENAI_BASE_URL: `http://127.0.0.1:${port}/v1`, OPENAI_API_KEY: 'test-key', OPENAI_API: 'chat' } as Record<string, string>)[n]) })
    assert.deepEqual(out, ['timed out', 'on'])
    assert.equal(open, 1)
    for (let i = 0; i < 100 && !closed; i++) await wait(10)
    assert.equal(closed, 1)
  } finally {
    server.close()
    server.closeAllConnections()
  }
})

test('Instance.stop() ends a call in progress even if the model ignores its signal', async () => {
  const wasm = compile('agent A { model: "x" }\nfn main() {}', 'a.tin').wasm
  let signal: AbortSignal | undefined
  const instance = await instantiate(wasm, { models: () => ({ model: 'x', chat: (_r, ctx) => ((signal = ctx!.signal), new Promise<never>(() => {})) }) })
  const r = instance.askAgent('A', 'hello')
  await wait(5)
  instance.stop()
  await assert.rejects(r)
  assert.equal(signal!.aborted, true)
  await assert.rejects(instance.askAgent('A', 'again'))
})

test('recording keeps the reply of a request whose task was stopped, as before', async () => {
  const chat: Chat = async (req) => (await wait((req.messages.at(-1)!.content.at(-1) as { text: string }).text === 'slow' ? 40 : 1), said('r'))
  const record = { version: 1 as const, model: [], fetch: [], input: [], random: [] }
  await lines(WITHIN.replace('30ms', '5ms'), { models: () => ({ chat, model: 'x' }), record })
  assert.equal(record.model.length, 2)
})

const TIMED = `
agent A { model: "x" }
fn main() {
  match A.try("hello") { Ok(s) => print(s), Err(e) => print("{e}") }
  print(A.turns())
  print(A("again"))
}`

/** The first request never gets an answer; the ones after it do. */
function once() {
  const o = { calls: 0, aborted: 0, models: undefined as unknown as ModelResolver }
  const chat: Chat = (_req, ctx) => (++o.calls > 1 ? said('late but fine') : new Promise(() => ctx!.signal!.addEventListener('abort', () => o.aborted++)))
  o.models = () => ({ chat, model: 'x' })
  return o
}

test('a model that never answers fails the question after the model timeout, and the agent goes on', async () => {
  const o = once()
  const out = await lines(TIMED, { models: o.models, modelTimeoutMs: 50 })
  assert.deepEqual(out, ['Failed("model call failed: no reply within 0.05 s (set TIN_MODEL_TIMEOUT to wait longer)")', '1', 'late but fine'])
  assert.equal(o.aborted, 1)
})

test('TIN_MODEL_TIMEOUT sets the model timeout in seconds', async () => {
  const o = once()
  const out = await lines(TIMED, { models: o.models, env: (n) => (n === 'TIN_MODEL_TIMEOUT' ? '0.05' : undefined) })
  assert.match(out[0], /no reply within 0\.05 s/)
})

test('without one, a request may take 10 minutes; 0 means no limit', async (t) => {
  for (const [env, fails] of [[undefined, true], ['0', false], ['nonsense', true]] as const) {
    const timers: number[] = []
    const real = globalThis.setTimeout
    t.mock.method(globalThis, 'setTimeout', ((f: () => void, ms: number, ...rest: unknown[]) => (timers.push(ms), real(f, ms === 600_000 ? 20 : ms, ...(rest as []))))  as typeof setTimeout)
    let done: ((r: ChatResponse) => void) | undefined
    const chat: Chat = () => new Promise((r) => (done = r))
    const run = lines(TIMED.replace('  print(A("again"))\n', ''), { models: () => ({ chat, model: 'x' }), env: (n) => (n === 'TIN_MODEL_TIMEOUT' ? env : undefined) })
    await new Promise((r) => real(r, 60))
    done!(said('answered'))
    const out = await run
    assert.equal(timers.includes(600_000), fails)
    assert.equal(out[0].startsWith('Failed("model call failed: no reply within 600 s'), fails, String(env))
    t.mock.restoreAll()
  }
})
