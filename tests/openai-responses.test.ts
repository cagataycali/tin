// The OpenAI Responses API provider (src/openai-responses.ts), driven by a scripted `fetch`
// that answers with the Responses event stream. No test touches the network.

import { test } from 'node:test'
import assert from 'node:assert/strict'
import { responsesChat, toResponsesInput } from '../src/openai-responses.ts'
import { nodeModels } from '../src/providers.ts'
import { lines, runTin } from './helpers.ts'

type Call = { url: string; headers: Record<string, string>; body: any }

function sseBody(events: any[], size = 11): ReadableStream<Uint8Array> {
  const text = events.map((e) => `event: ${e.type}\ndata: ${JSON.stringify(e)}\n\n`).join('')
  const bytes = new TextEncoder().encode(text)
  let i = 0
  return new ReadableStream({
    pull(c) {
      if (i >= bytes.length) return c.close()
      c.enqueue(bytes.slice(i, (i += size)))
    },
  })
}

type Item = { reasoning?: string } | { text: string } | { call: string; name: string; args: any } | { refusal: string }

/** One response as the event stream the Responses API sends. */
function response(items: Item[], o: { status?: string; reason?: string; usage?: any } = {}): any[] {
  const ev: any[] = [{ type: 'response.created', response: { id: 'resp_1', status: 'in_progress' } }]
  const output: any[] = []
  items.forEach((it, output_index) => {
    let item: any
    if ('reasoning' in it) item = { id: `rs_${output_index}`, type: 'reasoning', summary: [], encrypted_content: 'enc-' + it.reasoning }
    else if ('text' in it) {
      item = { id: `msg_${output_index}`, type: 'message', role: 'assistant', status: 'completed', content: [{ type: 'output_text', text: it.text, annotations: [] }] }
      ev.push({ type: 'response.output_item.added', output_index, item: { ...item, content: [] } })
      for (const delta of it.text.match(/.{1,3}/gs) ?? []) ev.push({ type: 'response.output_text.delta', output_index, content_index: 0, delta })
    } else if ('refusal' in it) item = { id: `msg_${output_index}`, type: 'message', role: 'assistant', content: [{ type: 'refusal', refusal: it.refusal }] }
    else {
      const args = JSON.stringify(it.args)
      item = { id: `fc_${output_index}`, type: 'function_call', status: 'completed', call_id: it.call, name: it.name, arguments: args }
      ev.push({ type: 'response.output_item.added', output_index, item: { ...item, arguments: '' } })
      ev.push({ type: 'response.function_call_arguments.delta', output_index, item_id: item.id, delta: args.slice(0, 3) })
      ev.push({ type: 'response.function_call_arguments.done', output_index, item_id: item.id, arguments: args })
    }
    ev.push({ type: 'response.output_item.done', output_index, item })
    output.push(item)
  })
  const status = o.status ?? 'completed'
  const final = { id: 'resp_1', status, output, usage: o.usage ?? { input_tokens: 30, output_tokens: 5 }, incomplete_details: o.reason ? { reason: o.reason } : null }
  ev.push({ type: status === 'incomplete' ? 'response.incomplete' : 'response.completed', response: final })
  return ev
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

const program = `
/// Add two integers.
tool fn add(a: int, b: int): int => a + b
agent Calc {
  model: "openai-responses:gpt-5.1"
  system: "calc"
  tools: [add]
  on text(chunk) => write("<{chunk}>")
}
fn main() {
  print(Calc("add 2 and 3"))
  print(Calc.tokens())
}
`
const keyed = (fetch: typeof globalThis.fetch, more: Record<string, string> = {}) => {
  const env: Record<string, string> = { OPENAI_API_KEY: 'sk-r', ...more }
  return nodeModels((n) => env[n], { fetch })
}
const ask = (text: string) => ({ model: 'm', system: '', messages: [{ role: 'user' as const, content: [{ type: 'text' as const, text }] }], tools: [], maxTokens: 10 })

test('openai-responses: the agent loop runs end to end, reasoning items go back unchanged', async () => {
  const calls: Call[] = []
  const fetch = scriptedFetch([response([{ reasoning: 'r1' }, { call: 'call_7', name: 'add', args: { a: 2, b: 3 } }]), response([{ text: 'It is 5.' }])], calls)
  const out = await lines(program, { models: keyed(fetch) })
  assert.equal(out[0], '<It ><is ><5.>It is 5.')
  assert.equal(out[1], String(2 * 35))
  const [first, second] = calls
  assert.equal(first.url, 'https://api.openai.com/v1/responses')
  assert.equal(first.headers.authorization, 'Bearer sk-r')
  assert.equal(first.body.model, 'gpt-5.1')
  assert.equal(first.body.instructions, 'calc')
  assert.equal(first.body.store, false)
  assert.equal(first.body.stream, true)
  assert.deepEqual(first.body.include, ['reasoning.encrypted_content'])
  assert.equal(first.body.max_output_tokens, undefined) // no tokenBudget: no output limit is sent
  assert.deepEqual(first.body.input, [{ role: 'user', content: [{ type: 'input_text', text: 'add 2 and 3' }] }])
  assert.deepEqual(first.body.tools[0], { type: 'function', name: 'add', description: 'Add two integers.', parameters: first.body.tools[0].parameters })
  assert.deepEqual(second.body.input.slice(1), [
    { id: 'rs_0', type: 'reasoning', summary: [], encrypted_content: 'enc-r1' },
    { type: 'function_call', call_id: 'call_7', name: 'add', arguments: '{"a":2,"b":3}' },
    { type: 'function_call_output', call_id: 'call_7', output: '5' },
  ])
})

test('openai-responses: base URL, headers, cut-off, refusal and errors', async () => {
  const calls: Call[] = []
  const out = await lines(program.replace('tools: [add]', 'tools: []'), { models: nodeModels((n) => ({ OPENAI_BASE_URL: 'http://localhost:9000/v1', OPENAI_HEADERS: '{"x-a":"1"}' } as any)[n], { fetch: scriptedFetch([response([{ text: 'hi' }])], calls) }) })
  assert.equal(out[0], '<hi>hi')
  assert.equal(calls[0].url, 'http://localhost:9000/v1/responses')
  assert.equal(calls[0].headers.authorization, undefined)
  assert.equal(calls[0].headers['x-a'], '1')

  const cut = await runTin(program, { models: keyed(scriptedFetch([response([{ text: 'and th' }], { status: 'incomplete', reason: 'max_output_tokens' })])) })
  assert.match(cut.error!, /ran out of output tokens/)
  const refused = await runTin(program, { models: keyed(scriptedFetch([response([{ refusal: 'No.' }])])) })
  assert.match(refused.error!, /declined this request \(No\.\)/)
  const filtered = await responsesChat({ apiKey: 'k', fetch: scriptedFetch([response([], { status: 'incomplete', reason: 'content_filter' })]) })(ask('x'))
  assert.equal(filtered.stop, 'refusal')

  const noKey = await runTin(program, { models: nodeModels(() => undefined) })
  assert.match(noKey.error!, /Calc: no model key: set OPENAI_API_KEY/)
  const bad = responsesChat({ apiKey: 'k', fetch: scriptedFetch([{ status: 401, body: '{"error":{"message":"bad key"}}' }]) })
  await assert.rejects(bad(ask('x')), /openai did not accept the key for m \(401\): bad key/)
  const failed = responsesChat({ apiKey: 'k', fetch: scriptedFetch([[{ type: 'response.failed', response: { error: { message: 'server_error' } } }]]) })
  await assert.rejects(failed(ask('x')), /openai: server_error/)
  const short = responsesChat({ apiKey: 'k', fetch: scriptedFetch([[{ type: 'response.created', response: {} }]]) })
  await assert.rejects(short(ask('x')), /stream ended before the response was complete/)
  const broken = responsesChat({ apiKey: 'k', fetch: scriptedFetch([[{ type: 'response.completed', response: { output: [{ type: 'function_call', call_id: 'c', name: 'add', arguments: '{"a"' }] } }]]) })
  // bad tool arguments: the call is marked invalid, with no input (the agent loop answers it with an error)
  assert.deepEqual((await broken(ask('x'))).content, [{ type: 'tool_use', id: 'c', name: 'add', input: {}, invalid: true }])
})

test('openai-responses: a conversation from another provider maps onto input items', () => {
  assert.deepEqual(
    toResponsesInput([
      { role: 'user', content: [{ type: 'text', text: 'q' }] },
      { role: 'assistant', content: [{ type: 'text', text: 'ok' }, { type: 'tool_use', id: 'a', name: 't', input: { x: 1 } }], raw: [{ type: 'text', text: 'ok' }] },
      { role: 'user', content: [{ type: 'tool_result', id: 'a', text: 'no', isError: true }] },
    ]),
    [
      { role: 'user', content: [{ type: 'input_text', text: 'q' }] },
      { role: 'assistant', content: 'ok' },
      { type: 'function_call', call_id: 'a', name: 't', arguments: '{"x":1}' },
      { type: 'function_call_output', call_id: 'a', output: 'Error: no' },
    ],
  )
})

test('openai-responses in Tin: the request body is the one the TypeScript provider sent (input items, params, instructions, tools)', async () => {
  const history = [
    { role: 'user' as const, content: [{ type: 'text' as const, text: 'q "ü"' }] },
    { role: 'assistant' as const, content: [{ type: 'text' as const, text: 'let me' }, { type: 'tool_use' as const, id: 'c1', name: 'add', input: { a: 1 } }] },
    { role: 'user' as const, content: [{ type: 'tool_result' as const, id: 'c1', text: 'bad', isError: true }, { type: 'text' as const, text: 'and' }] },
    { role: 'assistant' as const, content: [], raw: { responses: [{ type: 'reasoning', encrypted_content: 'xx', summary: [], id: 'rs_1' }] } },
  ]
  const tool = { name: 'add', description: 'Add.', schema: { type: 'object' } }
  for (const params of [undefined, { temperature: 0.5, max_output_tokens: 9 }, { tools: [{ type: 'web_search' }] }]) {
    for (const req of [{ model: 'gpt-5', system: '', messages: history, tools: [], maxTokens: 30 }, { model: 'o4', system: 'sys', messages: history, tools: [tool], maxTokens: 30 }]) {
      const bodies: string[] = []
      const fetch = (async (_u: string, init: any) => {
        bodies.push(init.body)
        return new Response('data: {"type":"response.completed","response":{"output":[]}}\n\n', { status: 200, headers: { 'content-type': 'text/event-stream' } })
      }) as any
      await responsesChat({ apiKey: 'k', fetch, params })(req as any)
      const want: Record<string, unknown> = { model: req.model, input: toResponsesInput(req.messages as any), stream: true, store: false, include: ['reasoning.encrypted_content'], max_output_tokens: req.maxTokens, ...params }
      if (req.system) want.instructions = req.system
      if (req.tools.length) want.tools = [...((params?.tools as any[]) ?? []), ...req.tools.map((t) => ({ type: 'function', name: t.name, description: t.description, parameters: t.schema }))]
      assert.equal(bodies[0], JSON.stringify(want))
    }
  }
})

test('openai-responses: output: json sends text.format json_schema (strict) and the reply text is the typed answer', async () => {
  const calls: Call[] = []
  const fetch = scriptedFetch([response([{ text: '{"name":"Paris","population":2100000}' }])], calls)
  const out = await lines(`type City = { name: string, population: int }\nagent A {\n  model: "openai-responses:gpt-5.4-nano"\n  output: json\n}\nfn main() {\n  let c: City = A.ask("capital of France")\n  print("{c.name} {c.population}")\n}\n`, { models: keyed(fetch) })
  assert.deepEqual(out, ['Paris 2100000'])
  const f = calls[0].body.text.format
  assert.equal(f.type, 'json_schema')
  assert.equal(f.name, 'answer')
  assert.equal(f.strict, true)
  assert.deepEqual(Object.keys(f.schema.properties), ['name', 'population'])
  // no answer tool when the API itself shapes the reply
  assert.equal(calls[0].body.tools, undefined)
})

test('openai-responses: usage details reach A.lastReply() (reasoning, cached tokens, id, model, stop reason)', async () => {
  const fetch = (async () => new Response(sseBody([{ type: 'response.completed', response: { id: 'resp_9', model: 'gpt-5.4-nano-2026', status: 'completed', output: [{ type: 'message', content: [{ type: 'output_text', text: 'ok' }] }], usage: { input_tokens: 40, input_tokens_details: { cached_tokens: 32 }, output_tokens: 12, output_tokens_details: { reasoning_tokens: 8 } } } }]), { status: 200 })) as any
  const out = await lines(`agent A { model: "openai-responses:gpt-5.4-nano" }\nfn main() {\n  print(A("hi"))\n  let r = A.lastReply()\n  print("{r.id} {r.model} {r.stopReason} {r.usage.input} {r.usage.output} {r.usage.cacheRead} {r.usage.thinking}")\n}\n`, { models: keyed(fetch) })
  assert.deepEqual(out, ['ok', 'resp_9 gpt-5.4-nano-2026 completed 40 12 32 8'])
})

test('openai-responses: effort takes OpenAI\'s words (none … xhigh, and max for gpt-6.3-astra); the API says which a model takes', async () => {
  for (const [e, want] of [['xhigh', 'xhigh'], ['low', 'low'], ['max', 'max']] as const) {
    const calls: Call[] = []
    await lines(`agent A {\n  model: "openai-responses:gpt-6.3-astra"\n  effort: ${e}\n}\nfn main() { print(A("hi")) }\n`, { models: keyed(scriptedFetch([response([{ text: 'ok' }])], calls)) })
    assert.deepEqual(calls[0].body.reasoning, { effort: want })
  }
  // a model without max: the API's own words (as measured on gpt-6.3-astra for none)
  const r = await runTin(`agent A {\n  model: "openai-responses:gpt-5.4-nano"\n  effort: max\n}\nfn main() { print(A("hi")) }\n`, { models: keyed(scriptedFetch([{ status: 400, body: '{"error":{"message":"Unsupported value: \'max\' is not supported with the \'gpt-5.4-nano\' model. Supported values are: \'none\', \'low\', \'medium\', \'high\', and \'xhigh\'."}}' }])) })
  assert.match(String(r.error), /Supported values are: 'none', 'low', 'medium', 'high', and 'xhigh'/)
})

test('a forced toolChoice holds for the first call of a question only, then the model is free (auto)', async () => {
  const calls: Call[] = []
  const fetch = scriptedFetch([response([{ call: 'c1', name: 'add', args: { a: 1, b: 2 } }]), response([{ text: 'It is 3.' }])], calls)
  const out = await lines(`/// Add.\ntool fn add(a: int, b: int): int => a + b\nagent A {\n  model: "openai-responses:gpt-5.4-nano"\n  tools: [add]\n  toolChoice: add\n}\nfn main() {\n  print(A("1+2"))\n  print(A("again"))\n}\n`, { models: keyed(fetch) })
  assert.equal(out[0], 'It is 3.')
  assert.deepEqual(calls[0].body.tool_choice, { type: 'function', name: 'add' })
  assert.equal(calls[1].body.tool_choice, 'auto')
  // the next question is forced again
  assert.deepEqual(calls[2].body.tool_choice, { type: 'function', name: 'add' })
})

test('openai:<model> with only a key goes to the Responses API; OPENAI_API=chat or another base URL keeps Chat Completions', async () => {
  const urls: string[] = []
  const f = (async (url: string) => {
    urls.push(url)
    return url.endsWith('/responses')
      ? new Response(sseBody(response([{ text: 'ok' }])), { status: 200 })
      : new Response('data: {"choices":[{"index":0,"delta":{"content":"ok"},"finish_reason":"stop"}]}\n\ndata: [DONE]\n\n', { status: 200 })
  }) as any
  const prog = `agent A { model: "openai:gpt-5.4-nano" }\nfn main() { print(A("hi")) }\n`
  for (const more of [{}, { OPENAI_API: 'chat' }, { OPENAI_BASE_URL: 'http://compat.test/v1' }]) assert.deepEqual(await lines(prog, { models: keyed(f, more) }), ['ok'])
  assert.deepEqual(urls, ['https://api.openai.com/v1/responses', 'https://api.openai.com/v1/chat/completions', 'http://compat.test/v1/chat/completions'])
})

test('serverTools on OpenAI: webSearch → web_search, codeExecution → code_interpreter, fileSearch + imageGeneration as they are; citations and images come back', async () => {
  const calls: Call[] = []
  const cited = [
    { type: 'response.output_item.done', output_index: 0, item: { id: 'ws_1', type: 'web_search_call', status: 'completed', action: { type: 'search', query: 'tin' } } },
    { type: 'response.output_item.done', output_index: 1, item: { id: 'ig_1', type: 'image_generation_call', status: 'completed', result: 'iVBORw0KGgo=' } },
    { type: 'response.output_text.delta', output_index: 2, delta: 'Tin is a language.' },
    { type: 'response.completed', response: { id: 'r', status: 'completed', output: [
      { id: 'ws_1', type: 'web_search_call', status: 'completed', action: { type: 'search', query: 'tin' } },
      { id: 'ig_1', type: 'image_generation_call', status: 'completed', result: 'iVBORw0KGgo=' },
      { id: 'm', type: 'message', content: [{ type: 'output_text', text: 'Tin is a language.', annotations: [{ type: 'url_citation', url: 'https://tin.ad', title: 'Tin', start_index: 0, end_index: 3 }] }] },
    ], usage: { input_tokens: 1, output_tokens: 1 } } },
  ]
  const fetch = (async (url: string, init: any) => {
    calls.push({ url, headers: init.headers, body: JSON.parse(init.body) })
    return new Response(sseBody(cited), { status: 200 })
  }) as any
  const out = await lines(`agent A {\n  model: "openai:gpt-5.4-mini"\n  serverTools: {\n    webSearch: { allowedDomains: ["tin.ad"], userLocation: { country: "US" } }\n    codeExecution: {}\n    fileSearch: { vectorStores: ["vs_1"], maxResults: 3 }\n    imageGeneration: { quality: "low", size: "1024x1024" }\n  }\n}\nfn main() {\n  print(A("what is tin?"))\n  let r = A.lastReply()\n  print(r.citations.items()[0].field("url").asStr().or(""))\n  print(r.extra.field("images").items().len)\n}\n`, { models: keyed(fetch) })
  assert.deepEqual(out, ['Tin is a language.', 'https://tin.ad', '1'])
  assert.deepEqual(calls[0].body.tools, [
    { type: 'web_search', filters: { allowed_domains: ['tin.ad'] }, user_location: { type: 'approximate', country: 'US' } },
    { type: 'code_interpreter', container: { type: 'auto' } },
    { type: 'file_search', vector_store_ids: ['vs_1'], max_num_results: 3 },
    { type: 'image_generation', quality: 'low', size: '1024x1024' },
  ])
  // what OpenAI has no equivalent for is an error, not dropped
  const r = await runTin(`agent A {\n  model: "openai:gpt-5.4-mini"\n  serverTools: { webFetch: {} }\n}\nfn main() { print(A("hi")) }\n`, { models: keyed(fetch) })
  assert.match(r.error!, /serverTools.webFetch: OpenAI has no such built-in tool[\s\S]*OpenAI's: webSearch, codeExecution, fileSearch, imageGeneration/)
  const m = await runTin(`agent A {\n  model: "openai:gpt-5.4-mini"\n  serverTools: { webSearch: { maxUses: 2 } }\n}\nfn main() { print(A("hi")) }\n`, { models: keyed(fetch) })
  assert.match(m.error!, /web search has no maxUses/)
  // and the Anthropic API refuses OpenAI's own
  const a = await runTin(`agent A {\n  model: "claude-haiku-5-5"\n  serverTools: { fileSearch: { vectorStores: ["vs_1"] } }\n}\nfn main() { print(A("hi")) }\n`, { models: nodeModels((n) => ({ ANTHROPIC_API_KEY: 'k' } as Record<string, string>)[n], { fetch }) })
  assert.match(a.error!, /serverTools.fileSearch is OpenAI's \(the Responses API\), not the Anthropic API's/)
})

test('openai: image and document parts become input_image / input_file in order; other part kinds are an error', async () => {
  const calls: Call[] = []
  const out = await lines(`fn main() {\n  print(A([text("look"), image(bytesOf([1, 2, 3]), "image/png"), imageUrl("https://e.x/a.png"), imageFile("file_1"), pdfUrl("https://e.x/d.pdf"), document("notes")]))\n}\nagent A { model: "openai:gpt-5.4-nano" }\n`, { models: keyed(scriptedFetch([response([{ text: 'seen' }])], calls)) })
  assert.deepEqual(out, ['seen'])
  assert.deepEqual(calls[0].body.input, [{ role: 'user', content: [
    { type: 'input_text', text: 'look' },
    { type: 'input_image', image_url: 'data:image/png;base64,AQID' },
    { type: 'input_image', image_url: 'https://e.x/a.png' },
    { type: 'input_image', file_id: 'file_1' },
    { type: 'input_file', file_url: 'https://e.x/d.pdf' },
    { type: 'input_text', text: 'notes' },
  ] }])
})
