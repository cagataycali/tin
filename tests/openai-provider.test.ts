// The OpenAI Chat Completions provider (src/openai-provider.ts), also used for any
// OpenAI-compatible server through a base URL. Driven by a scripted `fetch` that answers
// with server-sent events, so no test touches the network.

import { test } from 'node:test'
import assert from 'node:assert/strict'
import { openaiChat, toOpenAIMessages } from '../src/openai-provider.ts'
import { ModelError } from '../src/fetch-provider.ts'
import { nodeModels } from '../src/providers.ts'
import { splitModel } from '../src/model-names.ts'
import { lines, runTin } from './helpers.ts'

type Call = { url: string; headers: Record<string, string>; body: any }
type Scripted = any[] | { status: number; body: string; type?: string }

/** An SSE body of `data:` lines, ending with [DONE], split into awkward chunks. */
function sseBody(chunks: any[], size = 9): ReadableStream<Uint8Array> {
  const text = chunks.map((c) => `data: ${JSON.stringify(c)}\n\n`).join('') + 'data: [DONE]\n\n'
  const bytes = new TextEncoder().encode(text)
  let i = 0
  return new ReadableStream({
    pull(c) {
      if (i >= bytes.length) return c.close()
      c.enqueue(bytes.slice(i, (i += size)))
    },
  })
}

/** One assistant turn as Chat Completions stream chunks. */
function completion(text: string, toolCalls: { id: string; name: string; args: any }[], finish: string, usage = { prompt_tokens: 20, completion_tokens: 7 }): any[] {
  const ch: any[] = [{ choices: [{ index: 0, delta: { role: 'assistant', content: '' } }] }]
  for (const piece of text.match(/.{1,3}/gs) ?? []) ch.push({ choices: [{ index: 0, delta: { content: piece } }] })
  toolCalls.forEach((t, index) => {
    const json = JSON.stringify(t.args)
    ch.push({ choices: [{ index: 0, delta: { tool_calls: [{ index, id: t.id, type: 'function', function: { name: t.name, arguments: '' } }] } }] })
    ch.push({ choices: [{ index: 0, delta: { tool_calls: [{ index, function: { arguments: json.slice(0, 4) } }] } }] })
    ch.push({ choices: [{ index: 0, delta: { tool_calls: [{ index, function: { arguments: json.slice(4) } }] } }] })
  })
  ch.push({ choices: [{ index: 0, delta: {}, finish_reason: finish }] })
  ch.push({ choices: [], usage })
  return ch
}

function scriptedFetch(responses: Scripted[], calls: Call[] = []): typeof fetch {
  let i = 0
  return (async (url: string, init: any) => {
    calls.push({ url, headers: init.headers, body: JSON.parse(init.body) })
    const r = responses[Math.min(i++, responses.length - 1)]
    if (Array.isArray(r)) return new Response(sseBody(r), { status: 200, headers: { 'content-type': 'text/event-stream' } })
    return new Response(r.body, { status: r.status, headers: { 'content-type': r.type ?? 'application/json' } })
  }) as any
}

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

const ask = (text: string) => ({ model: 'm', system: '', messages: [{ role: 'user' as const, content: [{ type: 'text' as const, text }] }], tools: [], maxTokens: 10 })

test('openai: the agent loop runs end to end over streamed Chat Completions', async () => {
  const calls: Call[] = []
  const fetch = scriptedFetch([completion('', [{ id: 'call_1', name: 'add', args: { a: 2, b: 3 } }], 'tool_calls'), completion('The sum is 5.', [], 'stop')], calls)
  const env: Record<string, string> = { OPENAI_API_KEY: 'sk-test', OPENAI_API: 'chat' }
  const out = await lines(program('openai:gpt-5.1'), { models: nodeModels((n) => env[n], { fetch }) })
  assert.equal(out[0], '<The>< su><m i><s 5><.>The sum is 5.')
  assert.equal(out[1], String(2 * (20 + 7)))
  assert.equal(calls.length, 2)
  const [first, second] = calls
  assert.equal(first.url, 'https://api.openai.com/v1/chat/completions')
  assert.equal(first.headers.authorization, 'Bearer sk-test')
  assert.equal(first.body.model, 'gpt-5.1')
  assert.equal(first.body.stream, true)
  assert.deepEqual(first.body.stream_options, { include_usage: true })
  assert.equal(first.body.max_completion_tokens, undefined) // no tokenBudget: no output limit is sent
  assert.equal(first.body.max_tokens, undefined)
  assert.deepEqual(first.body.messages[0], { role: 'system', content: 'calc' })
  assert.equal(first.body.tools[0].type, 'function')
  assert.equal(first.body.tools[0].function.name, 'add')
  assert.deepEqual(first.body.tools[0].function.parameters.required, ['a', 'b'])
  // the tool call goes back as an assistant tool_calls message, the result as a `tool` message
  const msgs = second.body.messages
  assert.deepEqual(msgs[2], { role: 'assistant', content: null, tool_calls: [{ id: 'call_1', type: 'function', function: { name: 'add', arguments: '{"a":2,"b":3}' } }] })
  assert.deepEqual(msgs[3], { role: 'tool', tool_call_id: 'call_1', content: '5' })
})

test('openai: a custom base URL reaches any OpenAI-compatible server, with its own headers', async () => {
  const calls: Call[] = []
  const fetch = scriptedFetch([completion('hi', [], 'stop')], calls)
  const env: Record<string, string> = { OPENAI_BASE_URL: 'http://localhost:8000/v1/', OPENAI_HEADERS: '{"api-key":"az-1","x-title":"tin"}' }
  const out = await lines(program('openai:Qwen/Qwen3-8B'), { models: nodeModels((n) => env[n], { fetch }) })
  assert.equal(out[0], '<hi>hi')
  const [c] = calls
  assert.equal(c.url, 'http://localhost:8000/v1/chat/completions')
  assert.equal(c.body.model, 'Qwen/Qwen3-8B')
  // no key: a local server gets no Authorization header, and the plain max_tokens field
  assert.equal(c.headers.authorization, undefined)
  assert.equal(c.headers['api-key'], 'az-1')
  assert.equal(c.headers['x-title'], 'tin')
  assert.equal(c.body.max_tokens, undefined) // no tokenBudget: no output limit is sent
  assert.equal(c.body.max_completion_tokens, undefined)
  // a full endpoint URL is used as given
  const calls2: Call[] = []
  await openaiChat({ baseUrl: 'https://gw.example/openai/chat/completions', fetch: scriptedFetch([completion('x', [], 'stop')], calls2) })(ask('hi'))
  assert.equal(calls2[0].url, 'https://gw.example/openai/chat/completions')
})

test('openai: model names split on the first colon only for known providers', () => {
  assert.deepEqual(splitModel('openai:gpt-5.1'), { provider: 'openai', model: 'gpt-5.1' })
  assert.deepEqual(splitModel('openai:org/model:tag'), { provider: 'openai', model: 'org/model:tag' })
  assert.deepEqual(splitModel('anthropic:claude-opus-5-5'), { provider: 'anthropic', model: 'claude-opus-5-5' })
  assert.deepEqual(splitModel('claude-opus-5-5'), { model: 'claude-opus-5-5' })
  assert.deepEqual(splitModel('nope:thing'), { model: 'nope:thing' })
  const r = nodeModels(() => undefined)
  assert.equal(r('nope:thing'), undefined)
  assert.equal(r('anthropic:claude-opus-5-5')?.model, 'claude-opus-5-5')
  assert.equal(r('openai:gpt-5.1')?.model, 'gpt-5.1')
})

test('openai: errors are explained per case, and 429/5xx are retried', async () => {
  const noKey = await runTin(program('openai:gpt-5.1'), { models: nodeModels(() => undefined) })
  assert.equal(noKey.kind, 'panic')
  assert.match(noKey.error!, /Calc: no model key: set OPENAI_API_KEY/)

  const calls: Call[] = []
  const chat = openaiChat({ apiKey: 'k', retryDelay: 0, fetch: scriptedFetch([{ status: 503, body: '{}' }, { status: 429, body: '{}' }, completion('ok', [], 'stop')], calls) })
  const res = await chat(ask('hi'))
  assert.equal(calls.length, 3)
  assert.deepEqual(res.content, [{ type: 'text', text: 'ok' }])
  assert.equal(res.stop, 'end')
  assert.equal(res.inputTokens, 20)

  const bad = openaiChat({ apiKey: 'bad', fetch: scriptedFetch([{ status: 401, body: '{"error":{"message":"Incorrect API key provided"}}' }]) })
  await assert.rejects(bad(ask('hi')), (e: any) => e instanceof ModelError && e.status === 401 && /openai did not accept the key for m \(401\): Incorrect API key provided — check your API key/.test(e.message))
  const missing = openaiChat({ apiKey: 'k', fetch: scriptedFetch([{ status: 404, body: '{"error":{"message":"The model `m` does not exist"}}' }]) })
  await assert.rejects(missing(ask('hi')), /openai has no model 'm' \(404\)/)
  const limited = openaiChat({ apiKey: 'k', retries: 0, fetch: scriptedFetch([{ status: 429, body: '{"error":{"message":"slow down"}}' }]) })
  await assert.rejects(limited(ask('hi')), /rate limited the request.*slow down/)
  const offline = openaiChat({ baseUrl: 'http://localhost:1234/v1', retries: 1, retryDelay: 0, fetch: (async () => { throw new TypeError('fetch failed') }) as any })
  await assert.rejects(offline(ask('hi')), /could not reach openai at http:\/\/localhost:1234\/v1\/chat\/completions \(fetch failed\)/)
  const midStream = openaiChat({ apiKey: 'k', fetch: scriptedFetch([[{ error: { message: 'server exploded' } }]]) })
  await assert.rejects(midStream(ask('hi')), /server exploded/)
})

test('openai: stop reasons, refusals and a server that ignores streaming', async () => {
  const cut = await runTin(program('openai:gpt-5.1'), { models: nodeModels((n) => ({ OPENAI_API_KEY: 'k', OPENAI_API: 'chat' } as Record<string, string>)[n], { fetch: scriptedFetch([completion('and th', [], 'length')]) }) })
  assert.match(cut.error!, /ran out of output tokens/)
  const filtered = await openaiChat({ apiKey: 'k', fetch: scriptedFetch([completion('', [], 'content_filter')]) })(ask('hi'))
  assert.equal(filtered.stop, 'refusal')
  const refusal = [{ choices: [{ index: 0, delta: { refusal: "I can't help with that." } }] }, { choices: [{ index: 0, delta: {}, finish_reason: 'stop' }] }]
  const refused = await runTin(program('openai:gpt-5.1'), { models: nodeModels((n) => ({ OPENAI_API_KEY: 'k', OPENAI_API: 'chat' } as Record<string, string>)[n], { fetch: scriptedFetch([refusal]) }) })
  assert.match(refused.error!, /declined this request \(I can't help with that.\)/)
  // a non-streamed JSON answer is read as well
  const plain = { choices: [{ message: { content: 'hello', tool_calls: [{ id: 'c9', type: 'function', function: { name: 'add', arguments: '{"a":1,"b":2}' } }] }, finish_reason: 'tool_calls' }], usage: { prompt_tokens: 3, completion_tokens: 4 } }
  const texts: string[] = []
  const r = await openaiChat({ apiKey: 'k', fetch: scriptedFetch([{ status: 200, body: JSON.stringify(plain) }]) })({ ...ask('hi'), onText: (t) => texts.push(t) })
  assert.deepEqual(r.content, [{ type: 'text', text: 'hello' }, { type: 'tool_use', id: 'c9', name: 'add', input: { a: 1, b: 2 } }])
  assert.equal(r.stop, 'tool_use')
  assert.deepEqual(texts, ['hello'])
  assert.equal(r.outputTokens, 4)
  // bad tool arguments: the call is marked invalid, with no input (the agent loop answers it with an error)
  const broken = [{ choices: [{ index: 0, delta: { tool_calls: [{ index: 0, id: 'x', function: { name: 'add', arguments: '{"a":' } }] }, finish_reason: 'tool_calls' }] }]
  const unread = await openaiChat({ apiKey: 'k', fetch: scriptedFetch([broken]) })(ask('hi'))
  assert.deepEqual(unread.content, [{ type: 'tool_use', id: 'x', name: 'add', input: {}, invalid: true }])
})

test('openai: the conversation maps onto Chat Completions messages', () => {
  const msgs = toOpenAIMessages('sys', [
    { role: 'user', content: [{ type: 'text', text: 'q' }] },
    { role: 'assistant', content: [{ type: 'text', text: 'let me' }, { type: 'tool_use', id: 'a', name: 't', input: { x: 1 } }, { type: 'tool_use', id: 'b', name: 't', input: {} }] },
    { role: 'user', content: [{ type: 'tool_result', id: 'a', text: '1', isError: false }, { type: 'tool_result', id: 'b', text: 'boom', isError: true }, { type: 'text', text: 'and now?' }] },
  ])
  assert.deepEqual(msgs, [
    { role: 'system', content: 'sys' },
    { role: 'user', content: 'q' },
    { role: 'assistant', content: 'let me', tool_calls: [{ id: 'a', type: 'function', function: { name: 't', arguments: '{"x":1}' } }, { id: 'b', type: 'function', function: { name: 't', arguments: '{}' } }] },
    { role: 'tool', tool_call_id: 'a', content: '1' },
    { role: 'tool', tool_call_id: 'b', content: 'Error: boom' },
    { role: 'user', content: 'and now?' },
  ])
})

test('openai: an out-of-quota 429 fails at once instead of retrying', async () => {
  const calls: Call[] = []
  const chat = openaiChat({ apiKey: 'k', retryDelay: 0, fetch: scriptedFetch([{ status: 429, body: '{"error":{"message":"You have no credits remaining.","code":"insufficient_quota"}}' }], calls) })
  await assert.rejects(chat(ask('hi')), /openai refused the request: the account is out of quota or credits: You have no credits remaining/)
  assert.equal(calls.length, 1)
})

// Found live (agenttest): an OpenAI-compatible server running gpt-oss streams its thinking as
// `<reasoning>…</reasoning>` inside the reply text, so the agent's answer started with its reasoning.
test('openai: inline <reasoning>/<think> blocks are not part of the reply, even split across chunks', async () => {
  const texts: string[] = []
  const r = await openaiChat({ apiKey: 'k', fetch: scriptedFetch([completion('<reasoning>The user says banana.</reasoning><reasoning> Caps.</reasoning>BANANA', [], 'stop')]) })({ ...ask('hi'), onText: (t) => texts.push(t) })
  assert.deepEqual(r.content, [{ type: 'text', text: 'BANANA' }])
  assert.equal(texts.join(''), 'BANANA')
  const plain = { choices: [{ message: { content: '<think>hmm</think>\nhello' }, finish_reason: 'stop' }] }
  const p = await openaiChat({ apiKey: 'k', fetch: scriptedFetch([{ status: 200, body: JSON.stringify(plain) }]) })(ask('hi'))
  assert.deepEqual(p.content, [{ type: 'text', text: '\nhello' }])
  // every split point of the tags: the reply streamed one character per delta
  const byChar = (text: string) => [...[...text].map((c) => ({ choices: [{ index: 0, delta: { content: c } }] })), { choices: [{ index: 0, delta: {}, finish_reason: 'stop' }] }]
  const reply = async (text: string) => (await openaiChat({ apiKey: 'k', fetch: scriptedFetch([byChar(text)]) })(ask('hi'))).content
  assert.deepEqual(await reply('<think>a</think>x < y <b>'), [{ type: 'text', text: 'x < y <b>' }])
  // an unclosed block is dropped; text that only looks like a tag start is kept
  assert.deepEqual(await reply('ok <thi'), [{ type: 'text', text: 'ok <thi' }])
  assert.deepEqual((await reply('<think>never closed')).filter((b) => b.type === 'text' && b.text), [])
})

// Found live (agenttest): a panicking tool's result already reads "Error: index 9 is out of bounds…",
// and the provider prefixed it again, so the model saw "Error: Error: …".
test('openai: a failed tool result gets one Error: prefix, never two', () => {
  const msgs = toOpenAIMessages('', [
    { role: 'assistant', content: [{ type: 'tool_use', id: 'a', name: 't', input: {} }] },
    { role: 'user', content: [{ type: 'tool_result', id: 'a', text: 'Error: index 9 is out of bounds', isError: true }] },
  ])
  assert.equal(msgs[1].content, 'Error: index 9 is out of bounds')
})

// Found live (agenttest): gpt-oss called "stock<|channel|>commentary" and got "Unknown tool".
test('openai: chat-format tokens leaked into a tool name are cut off', async () => {
  const leaked = completion('', [{ id: 'c1', name: 'add<|channel|>commentary', args: { a: 2, b: 3 } }], 'tool_calls')
  const out = await runTin(program('openai:gpt-oss'), { models: nodeModels((n) => ({ OPENAI_API_KEY: 'k', OPENAI_API: 'chat' } as Record<string, string>)[n], { fetch: scriptedFetch([leaked, completion('5', [], 'stop')]) }) })
  assert.equal(out.error, undefined)
  assert.match(out.out, /5/)
})

// Found live (agenttest): a reasoning model ended its turn with thinking only, and the agent
// answered "" as if that were a reply. It is asked again, then fails with NoAnswer.
test('agents: an empty final reply is asked again, then is NoAnswer', async () => {
  const calls: Call[] = []
  const env = (n: string) => ({ OPENAI_API_KEY: 'k', OPENAI_API: 'chat' } as Record<string, string>)[n]
  const ok = await runTin(program('openai:m'), { models: nodeModels(env, { fetch: scriptedFetch([completion('<think>hm</think>', [], 'stop'), completion('5', [], 'stop')], calls) }) })
  assert.equal(ok.error, undefined)
  assert.match(ok.out, /^<5>5\n/)
  assert.match(JSON.stringify(calls[1].body.messages), /Your last reply was empty/)
  const never = `agent Mute { model: "openai:m" }\nfn main() {\n  match Mute.try("hi") {\n    Ok(s) => print("ok [{s}]")\n    Err(e) => print("err {e}")\n  }\n}\n`
  const r = await runTin(never, { models: nodeModels(env, { fetch: scriptedFetch([completion('', [], 'stop')]) }) })
  assert.match(r.out, /err NoAnswer/)
})

// Found live (agenttest): with a token budget set, a reply cut at what was left of the budget said
// "the model ran out of output tokens" (Cut). It is the agent's budget: OverBudget, and says so.
test('agents: a reply cut by the agent token budget is OverBudget, not Cut', async () => {
  const env = (n: string) => ({ OPENAI_API_KEY: 'k', OPENAI_API: 'chat' } as Record<string, string>)[n]
  const src = `agent Tight { model: "openai:m", tokenBudget: 50 }\nfn main() {\n  match Tight.try("hi") {\n    Ok(s) => print("ok {s}")\n    Err(e) => print("err {e}")\n  }\n}\n`
  const r = await runTin(src, { models: nodeModels(env, { fetch: scriptedFetch([completion('and th', [], 'length', { prompt_tokens: 20, completion_tokens: 50 })]) }) })
  assert.match(r.out, /err OverBudget\(50\)/)
})

// Found live (agenttest): gpt-oss answered {"type":"Rect","width":2,"height":3} for Rect { w, h }, and the
// retry message only said "answer.w: expected a number, got nothing". It now names both sides.
test('agents: a typed reply with misnamed fields is told the right names', async () => {
  const calls: Call[] = []
  const env = (n: string) => ({ OPENAI_API_KEY: 'k', OPENAI_API: 'chat' } as Record<string, string>)[n]
  const src = `type Box = { w: float, h: float }\nagent A { model: "openai:m" }\nfn main() {\n  let b: Box = A("a 2 by 3 box")\n  print("{b.w} {b.h}")\n}\n`
  const fetch = scriptedFetch([completion('', [{ id: 'c1', name: 'answer', args: { width: 2, height: 3 } }], 'tool_calls'), completion('', [{ id: 'c2', name: 'answer', args: { w: 2, h: 3 } }], 'tool_calls')], calls)
  const r = await runTin(src, { models: nodeModels(env, { fetch }) })
  assert.equal(r.error, undefined)
  assert.match(r.out, /^2.0 3.0\n/)
  const retry = calls[1].body.messages.at(-1).content
  assert.match(retry, /missing fields "w", "h"; got unknown fields "width", "height" instead/)
})

// Found live (agenttest case 9): a bad model id answered "openai answered 400: The provided model
// identifier is invalid." without naming it; a dropped connection said only "terminated"; and a
// stream that just stopped was taken as the whole reply.
test('openai: a bad model is named, a cut stream is an error, an early end is not an answer', async () => {
  await assert.rejects(openaiChat({ apiKey: 'k', fetch: scriptedFetch([{ status: 400, body: JSON.stringify({ error: { message: 'The provided model identifier is invalid.' } }) }]) })(ask('hi')), /has no model 'm' \(400\)/)
  const dropping = (async () => {
    let n = 0
    const body = new ReadableStream({
      pull(c) {
        if (n++ === 0) return c.enqueue(new TextEncoder().encode(`data: ${JSON.stringify({ choices: [{ index: 0, delta: { content: 'Ye' } }] })}\n\n`))
        c.error(new TypeError('terminated'))
      },
    })
    return new Response(body, { status: 200, headers: { 'content-type': 'text/event-stream' } })
  }) as any
  await assert.rejects(openaiChat({ apiKey: 'k', fetch: dropping })(ask('hi')), /the connection closed mid-reply \(terminated\)/)
  const early = [{ choices: [{ index: 0, delta: { content: 'Ye' } }] }]
  const stopping = (async () => new Response(`data: ${JSON.stringify(early[0])}\n\n`, { status: 200, headers: { 'content-type': 'text/event-stream' } })) as any
  await assert.rejects(openaiChat({ apiKey: 'k', fetch: stopping })(ask('hi')), /the stream ended before the reply finished/)
})

// Found live (agenttest case 7): in the playground, a server without CORS headers failed with only
// "could not reach openai at … (Failed to fetch)". In a page, the message now says it is likely CORS.
test('openai: an unreachable server in a browser points at CORS', async () => {
  const failing = (async () => { throw new TypeError('Failed to fetch') }) as any
  const g = globalThis as any
  g.document = {}
  try {
    await assert.rejects(openaiChat({ apiKey: 'k', baseUrl: 'https://llm.example.test/v1', fetch: failing, retries: 0 })(ask('hi')), /network error reaching llm\.example\.test\)\. In a browser this is usually CORS/)
  } finally {
    delete g.document
  }
  await assert.rejects(openaiChat({ apiKey: 'k', baseUrl: 'https://llm.example.test/v1', fetch: failing, retries: 0 })(ask('hi')), (e: any) => !/CORS/.test(e.message))
})

test('openai (Chat Completions): output: json sends response_format json_schema (strict); the reply text is the typed answer', async () => {
  const bodies: any[] = []
  const fetch = (async (_u: string, init: any) => {
    bodies.push(JSON.parse(init.body))
    const chunk = { choices: [{ index: 0, delta: { content: '{"name":"Rome","population":2800000}' }, finish_reason: 'stop' }] }
    return new Response(`data: ${JSON.stringify(chunk)}\n\ndata: [DONE]\n\n`, { status: 200, headers: { 'content-type': 'text/event-stream' } })
  }) as any
  const out = await lines(`type City = { name: string, population: int }\nagent A {\n  model: "openai:gpt-5.4-nano"\n  output: json\n}\nfn main() {\n  let c: City = A.ask("capital of Italy")\n  print("{c.name} {c.population}")\n}\n`, { models: nodeModels((n) => ({ OPENAI_API_KEY: 'k', OPENAI_BASE_URL: 'http://compat.local/v1' } as Record<string, string>)[n], { fetch }) })
  assert.deepEqual(out, ['Rome 2800000'])
  assert.equal(bodies[0].response_format.type, 'json_schema')
  assert.equal(bodies[0].response_format.json_schema.strict, true)
  assert.deepEqual(Object.keys(bodies[0].response_format.json_schema.schema.properties), ['name', 'population'])
})
