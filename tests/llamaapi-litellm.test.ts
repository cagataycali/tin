// The Llama API provider (src/llamaapi-provider.ts, native event stream) and the LiteLLM proxy
// provider (src/litellm-provider.ts). Scripted `fetch` and a local mock proxy; no network.

import { test } from 'node:test'
import assert from 'node:assert/strict'
import { createServer } from 'node:http'
import { llamaApiChat } from '../src/llamaapi-provider.ts'
import { nodeModels } from '../src/providers.ts'
import { lines, runTin } from './helpers.ts'

type Call = { url: string; headers: Record<string, string>; body: any }

function sseBody(events: any[]): ReadableStream<Uint8Array> {
  const bytes = new TextEncoder().encode(events.map((e) => `data: ${JSON.stringify(e)}\n\n`).join(''))
  let i = 0
  return new ReadableStream({
    pull(c) {
      if (i >= bytes.length) return c.close()
      c.enqueue(bytes.slice(i, (i += 8)))
    },
  })
}
function scriptedFetch(responses: (any[] | { status: number; body: string })[], calls: Call[] = []): typeof fetch {
  let i = 0
  return (async (url: string, init: any) => {
    calls.push({ url, headers: init.headers, body: JSON.parse(init.body) })
    const r = responses[Math.min(i++, responses.length - 1)]
    if (Array.isArray(r)) return new Response(sseBody(r), { status: 200, headers: { 'content-type': 'text/event-stream' } })
    return new Response(r.body, { status: r.status })
  }) as any
}
const ev = (event_type: string, delta: any, extra: any = {}) => ({ event: { event_type, delta, ...extra } })
const metrics = (p: number, c: number) => ({ event: { event_type: 'metrics', metrics: [{ metric: 'num_prompt_tokens', value: p }, { metric: 'num_completion_tokens', value: c }, { metric: 'num_total_tokens', value: p + c }] } })

const program = (model: string) => `
/// Add two integers.
tool fn add(a: int, b: int): int => a + b
agent Calc {
  model: "${model}"
  system: "calc"
  tools: [add]
  on text(chunk) => write("<{chunk}>")
}
fn main() {
  print(Calc("add 2 and 3"))
  print(Calc.tokens())
}
`

test('llamaapi: the agent loop runs end to end over the native event stream', async () => {
  const calls: Call[] = []
  const fetch = scriptedFetch(
    [
      [ev('start', { type: 'text', text: '' }), ev('progress', { type: 'tool_call', id: 'tc_1', function: { name: 'add', arguments: '{"a":2,' } }), ev('progress', { type: 'tool_call', function: { arguments: '"b":3}' } }), ev('complete', { type: 'text', text: '' }, { stop_reason: 'tool_calls' }), metrics(14, 8)],
      [ev('start', { type: 'text', text: '' }), ev('progress', { type: 'text', text: 'It is ' }), ev('progress', { type: 'text', text: '5.' }), ev('complete', { type: 'text', text: '' }, { stop_reason: 'stop' }), metrics(30, 4)],
    ],
    calls,
  )
  const out = await lines(program('llamaapi:Llama-4-Maverick-17B-128E-Instruct-FP8'), { models: nodeModels((n) => (n === 'LLAMA_API_KEY' ? 'll-key' : undefined), { fetch }) })
  assert.equal(out[0], '<It is ><5.>It is 5.')
  assert.equal(out[1], String(14 + 8 + 30 + 4))
  const [first, second] = calls
  assert.equal(first.url, 'https://api.llama.com/v1/chat/completions')
  assert.equal(first.headers.authorization, 'Bearer ll-key')
  assert.equal(first.body.model, 'Llama-4-Maverick-17B-128E-Instruct-FP8')
  assert.equal(first.body.max_completion_tokens, undefined) // no tokenBudget: no output limit is sent
  assert.equal(first.body.tools[0].function.name, 'add')
  assert.deepEqual(second.body.messages.slice(2), [
    { role: 'assistant', content: '', tool_calls: [{ id: 'tc_1', type: 'function', function: { name: 'add', arguments: '{"a":2,"b":3}' } }] },
    { role: 'tool', tool_call_id: 'tc_1', content: '5' },
  ])
})

test('llamaapi: no key, bad key, cut-off', async () => {
  const noKey = await runTin(program('llamaapi:m'), { models: nodeModels(() => undefined) })
  assert.match(noKey.error!, /Calc: no model key: set LLAMA_API_KEY/)
  const ask = { model: 'm', system: '', messages: [{ role: 'user' as const, content: [{ type: 'text' as const, text: 'hi' }] }], tools: [], maxTokens: 5 }
  await assert.rejects(llamaApiChat({ apiKey: 'bad', fetch: scriptedFetch([{ status: 401, body: '{"detail":"Invalid API key"}' }]) })(ask), /llama api did not accept the key for m \(401\): Invalid API key/)
  const cut = await llamaApiChat({ apiKey: 'k', fetch: scriptedFetch([[ev('progress', { type: 'text', text: 'and th' }), ev('complete', { type: 'text', text: '' }, { stop_reason: 'length' })]]) })(ask)
  assert.equal(cut.stop, 'max_tokens')
  assert.deepEqual(cut.content, [{ type: 'text', text: 'and th' }])
})

test('litellm: routes through a local proxy with its key; a proxy that is down says how to start it', async () => {
  const seen: { path: string; auth?: string; body: any }[] = []
  const replies = [
    [{ choices: [{ index: 0, delta: { tool_calls: [{ index: 0, id: 'call_x', function: { name: 'add', arguments: '{"a":2,"b":3}' } }] }, finish_reason: 'tool_calls' }] }],
    [{ choices: [{ index: 0, delta: { content: 'five' }, finish_reason: 'stop' }], usage: { prompt_tokens: 3, completion_tokens: 1 } }],
  ]
  const server = createServer((req, res) => {
    let data = ''
    req.on('data', (c) => (data += c))
    req.on('end', () => {
      seen.push({ path: `${req.method} ${req.url}`, auth: req.headers.authorization, body: JSON.parse(data) })
      res.writeHead(200, { 'content-type': 'text/event-stream' })
      for (const c of replies[Math.min(seen.length - 1, 1)]) res.write(`data: ${JSON.stringify(c)}\n\n`)
      res.end('data: [DONE]\n\n')
    })
  })
  await new Promise<void>((ok) => server.listen(0, '127.0.0.1', ok))
  const url = `http://127.0.0.1:${(server.address() as any).port}`
  const env: Record<string, string> = { LITELLM_BASE_URL: url, LITELLM_API_KEY: 'sk-litellm-master' }
  try {
    const out = await lines(program('litellm:anthropic/claude-opus-5-5'), { models: nodeModels((n) => env[n]) })
    assert.equal(out[0], '<five>five')
    assert.deepEqual(seen.map((s) => s.path), ['POST /chat/completions', 'POST /chat/completions'])
    assert.equal(seen[0].auth, 'Bearer sk-litellm-master')
    assert.equal(seen[0].body.model, 'anthropic/claude-opus-5-5')
    assert.equal(seen[0].body.max_tokens, undefined) // no tokenBudget: no output limit is sent
  } finally {
    await new Promise<void>((ok) => server.close(() => ok()))
  }
  const down = await runTin(program('litellm:gpt-4o'), { models: nodeModels((n) => env[n]) })
  assert.match(down.error!, /could not reach litellm at .*is the LiteLLM proxy running\? Start it with `litellm --config config.yaml`/)
})
