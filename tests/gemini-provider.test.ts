// The Gemini provider (src/gemini-provider.ts), driven by a scripted `fetch` that answers
// with the streamGenerateContent SSE stream. No test touches the network.

import { test } from 'node:test'
import assert from 'node:assert/strict'
import { geminiChat, toGeminiContents } from '../src/gemini-provider.ts'
import { nodeModels } from '../src/providers.ts'
import { lines, runTin } from './helpers.ts'

type Call = { url: string; headers: Record<string, string>; body: any }

function sseBody(chunks: any[], size = 13): ReadableStream<Uint8Array> {
  const bytes = new TextEncoder().encode(chunks.map((c) => `data: ${JSON.stringify(c)}\r\n\r\n`).join(''))
  let i = 0
  return new ReadableStream({
    pull(c) {
      if (i >= bytes.length) return c.close()
      c.enqueue(bytes.slice(i, (i += size)))
    },
  })
}
const chunk = (parts: any[], finishReason?: string, usage?: any) => ({ candidates: [{ content: { role: 'model', parts }, ...(finishReason ? { finishReason } : {}) }], ...(usage ? { usageMetadata: usage } : {}) })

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
  model: "gemini:gemini-3-pro"
  system: "calc"
  tools: [add]
  on text(chunk) => write("<{chunk}>")
}
fn main() {
  print(Calc("add 2 and 3"))
  print(Calc.tokens())
}
`
const keyed = (fetch: typeof globalThis.fetch, env: Record<string, string> = { GEMINI_API_KEY: 'g-key' }) => nodeModels((n) => env[n], { fetch })
const ask = (text: string) => ({ model: 'gemini-x', system: '', messages: [{ role: 'user' as const, content: [{ type: 'text' as const, text }] }], tools: [], maxTokens: 10 })

test('gemini: the agent loop runs end to end; thought signatures go back unchanged', async () => {
  const calls: Call[] = []
  const fetch = scriptedFetch(
    [
      [chunk([{ text: 'thinking', thought: true }]), chunk([{ functionCall: { name: 'add', args: { a: 2, b: 3 } }, thoughtSignature: 'c2ln' }], 'STOP', { promptTokenCount: 40, candidatesTokenCount: 6, thoughtsTokenCount: 4 })],
      [chunk([{ text: 'The ' }]), chunk([{ text: 'sum is 5.' }], 'STOP', { promptTokenCount: 50, candidatesTokenCount: 5 })],
    ],
    calls,
  )
  const out = await lines(program, { models: keyed(fetch) })
  assert.equal(out[0], '<The ><sum is 5.>The sum is 5.')
  assert.equal(out[1], String(40 + 10 + 50 + 5))
  const [first, second] = calls
  assert.equal(first.url, 'https://generativelanguage.googleapis.com/v1beta/models/gemini-3-pro:streamGenerateContent?alt=sse')
  assert.equal(first.headers['x-goog-api-key'], 'g-key')
  assert.deepEqual(first.body.systemInstruction, { parts: [{ text: 'calc' }] })
  assert.equal(first.body.generationConfig.maxOutputTokens, undefined) // no tokenBudget: no output limit is sent
  assert.deepEqual(first.body.contents, [{ role: 'user', parts: [{ text: 'add 2 and 3' }] }])
  const fn = first.body.tools[0].functionDeclarations[0]
  assert.equal(fn.name, 'add')
  assert.deepEqual(fn.parametersJsonSchema.required, ['a', 'b'])
  assert.deepEqual(second.body.contents.slice(1), [
    { role: 'model', parts: [{ text: 'thinking', thought: true }, { functionCall: { name: 'add', args: { a: 2, b: 3 } }, thoughtSignature: 'c2ln' }] },
    { role: 'user', parts: [{ functionResponse: { name: 'add', response: { result: '5' } } }] },
  ])
})

test('gemini: base URL, GOOGLE_API_KEY, stop reasons, blocks and errors', async () => {
  const calls: Call[] = []
  await lines(program.replace('tools: [add]', 'tools: []'), { models: keyed(scriptedFetch([[chunk([{ text: 'hi' }], 'STOP')]], calls), { GOOGLE_API_KEY: 'gg', GEMINI_BASE_URL: 'https://proxy.example/v1beta/' }) })
  assert.equal(calls[0].url, 'https://proxy.example/v1beta/models/gemini-3-pro:streamGenerateContent?alt=sse')
  assert.equal(calls[0].headers['x-goog-api-key'], 'gg')
  assert.equal(calls[0].body.tools, undefined)

  const cut = await runTin(program, { models: keyed(scriptedFetch([[chunk([{ text: 'and th' }], 'MAX_TOKENS')]])) })
  assert.match(cut.error!, /ran out of output tokens/)
  const safety = await runTin(program, { models: keyed(scriptedFetch([[chunk([], 'SAFETY')]])) })
  assert.match(safety.error!, /declined this request \(safety\)/)
  const blocked = await geminiChat({ apiKey: 'k', fetch: scriptedFetch([[{ promptFeedback: { blockReason: 'PROHIBITED_CONTENT' } }]]) })(ask('x'))
  assert.equal(blocked.stop, 'refusal')
  assert.equal(blocked.detail, 'PROHIBITED_CONTENT')
  await assert.rejects(geminiChat({ apiKey: 'k', fetch: scriptedFetch([[chunk([], 'MALFORMED_FUNCTION_CALL')]]) })(ask('x')), /malformed function call/)

  const noKey = await runTin(program, { models: nodeModels(() => undefined) })
  assert.match(noKey.error!, /Calc: no model key: set GEMINI_API_KEY/)
  const badKey = geminiChat({ apiKey: 'bad', fetch: scriptedFetch([{ status: 400, body: '{"error":{"code":400,"message":"API key not valid. Please pass a valid API key.","status":"INVALID_ARGUMENT"}}' }]) })
  await assert.rejects(badKey(ask('x')), /gemini did not accept the key for gemini-x \(400\): API key not valid/)
  const missing = geminiChat({ apiKey: 'k', fetch: scriptedFetch([{ status: 404, body: '{"error":{"message":"models/gemini-x is not found"}}' }]) })
  await assert.rejects(missing(ask('x')), /gemini has no model 'gemini-x' \(404\)/)
  const retried: Call[] = []
  const r = await geminiChat({ apiKey: 'k', retryDelay: 0, fetch: scriptedFetch([{ status: 503, body: '{}' }, [chunk([{ text: 'ok' }], 'STOP')]], retried) })(ask('x'))
  assert.equal(retried.length, 2)
  assert.deepEqual(r.content, [{ type: 'text', text: 'ok' }])
})

test('gemini: a conversation from another provider maps onto contents', () => {
  assert.deepEqual(
    toGeminiContents([
      { role: 'user', content: [{ type: 'text', text: 'q' }] },
      { role: 'assistant', content: [{ type: 'text', text: 'ok' }, { type: 'tool_use', id: 'toolu_1', name: 't', input: { x: 1 } }], raw: [{ type: 'text', text: 'ok' }] },
      { role: 'user', content: [{ type: 'tool_result', id: 'toolu_1', text: 'boom', isError: true }, { type: 'text', text: 'again' }] },
    ]),
    [
      { role: 'user', parts: [{ text: 'q' }] },
      { role: 'model', parts: [{ text: 'ok' }, { functionCall: { name: 't', args: { x: 1 } } }] },
      { role: 'user', parts: [{ functionResponse: { name: 't', response: { error: 'boom' } } }, { text: 'again' }] },
    ],
  )
})

test('gemini in Tin: the request body and URL are the ones the TypeScript provider sent; made-up call ids are unique', async () => {
  const history = [
    { role: 'user' as const, content: [{ type: 'text' as const, text: 'q "ü"' }] },
    { role: 'assistant' as const, content: [{ type: 'text' as const, text: '' }, { type: 'tool_use' as const, id: 'c1', name: 'add', input: { a: 1 } }] },
    { role: 'user' as const, content: [{ type: 'tool_result' as const, id: 'c1', text: 'bad', isError: true }, { type: 'tool_result' as const, id: 'zz', text: 'ok' }] },
    { role: 'assistant' as const, content: [], raw: { gemini: [{ text: 'hm', thought: true, thoughtSignature: 'sig' }] } },
    { role: 'assistant' as const, content: [] },
  ]
  const tool = { name: 'add', description: 'Add.', schema: { type: 'object' } }
  const seen = new Set<string>()
  for (const generationConfig of [undefined, { temperature: 0.2, maxOutputTokens: 7 }]) {
    for (const req of [{ model: 'models/gemini-2.5-flash', system: '', messages: history, tools: [], maxTokens: 30 }, { model: 'gemini-2.5-pro', system: 'sys', messages: history, tools: [tool], maxTokens: 30 }]) {
      const sent: { url: string; body: string }[] = []
      const fetch = (async (url: string, init: any) => {
        sent.push({ url, body: init.body })
        return new Response('data: {"candidates":[{"content":{"parts":[{"functionCall":{"name":"add","args":{}}},{"functionCall":{"name":"add"}}]},"finishReason":"STOP"}]}\n\n', { status: 200, headers: { 'content-type': 'text/event-stream' } })
      }) as any
      const [a, b] = await Promise.all([geminiChat({ apiKey: 'k', fetch, generationConfig })(req as any), geminiChat({ apiKey: 'k', fetch, generationConfig })(req as any)])
      for (const r of [a, b]) for (const c of r.content) if (c.type === 'tool_use') {
        assert.ok(!seen.has(c.id), c.id)
        seen.add(c.id)
      }
      const model = req.model.replace(/^models\//, '')
      const want: Record<string, unknown> = { contents: toGeminiContents(req.messages as any), generationConfig: { maxOutputTokens: req.maxTokens, ...generationConfig } }
      if (req.system) want.systemInstruction = { parts: [{ text: req.system }] }
      if (req.tools.length) want.tools = [{ functionDeclarations: req.tools.map((t) => ({ name: t.name, description: t.description, parametersJsonSchema: t.schema })) }]
      assert.equal(sent[0].url, `https://generativelanguage.googleapis.com/v1beta/models/${encodeURIComponent(model)}:streamGenerateContent?alt=sse`)
      assert.equal(sent[0].body, JSON.stringify(want))
    }
  }
})

test('vertex: express key, GOOGLE_GENAI_USE_VERTEXAI, project + OAuth token, and the hints', async () => {
  const run = async (model: string, env: Record<string, string>) => {
    const calls: Call[] = []
    const r = await runTin(program.replace('gemini:gemini-3-pro', model).replace('tools: [add]', 'tools: []'), { models: keyed(scriptedFetch([[chunk([{ text: 'hi' }], 'STOP')]], calls), env) })
    return { calls, r }
  }
  // express: an API key on the global endpoint, GOOGLE_API_KEY first
  let { calls } = await run('vertex:gemini-3.5-flash', { GOOGLE_API_KEY: 'vx', GEMINI_API_KEY: 'g' })
  assert.equal(calls[0].url, 'https://aiplatform.googleapis.com/v1/publishers/google/models/gemini-3.5-flash:streamGenerateContent?alt=sse')
  assert.equal(calls[0].headers['x-goog-api-key'], 'vx')
  ;({ calls } = await run('vertex:gemini-3.5-flash', { VERTEX_API_KEY: 'vk', GOOGLE_API_KEY: 'vx' }))
  assert.equal(calls[0].headers['x-goog-api-key'], 'vk')
  // the google-genai switch turns gemini: names into Vertex
  ;({ calls } = await run('gemini:gemini-3.5-flash', { GEMINI_API_KEY: 'g', GOOGLE_GENAI_USE_VERTEXAI: 'true' }))
  assert.match(calls[0].url, /^https:\/\/aiplatform\.googleapis\.com\/v1\/publishers\/google\/models\//)
  // project + location + OAuth token: the regional endpoint, a bearer header and no key header
  ;({ calls } = await run('vertex:gemini-3.5-flash', { GOOGLE_CLOUD_PROJECT: 'p1', GOOGLE_CLOUD_LOCATION: 'europe-west4', GOOGLE_OAUTH_ACCESS_TOKEN: 'ya29.t' }))
  assert.equal(calls[0].url, 'https://europe-west4-aiplatform.googleapis.com/v1/projects/p1/locations/europe-west4/publishers/google/models/gemini-3.5-flash:streamGenerateContent?alt=sse')
  assert.equal(calls[0].headers.authorization, 'Bearer ya29.t')
  assert.equal(calls[0].headers['x-goog-api-key'], undefined)
  ;({ calls } = await run('vertex:gemini-3.5-flash', { GOOGLE_CLOUD_PROJECT: 'p1', GOOGLE_CLOUD_LOCATION: 'global', GOOGLE_OAUTH_ACCESS_TOKEN: 't' }))
  assert.equal(calls[0].url.split('/models/')[0], 'https://aiplatform.googleapis.com/v1/projects/p1/locations/global/publishers/google')
  const noToken = await run('vertex:gemini-3.5-flash', { GOOGLE_CLOUD_PROJECT: 'p1' })
  assert.match(noToken.r.error!, /needs an OAuth access token: set GOOGLE_OAUTH_ACCESS_TOKEN/)
  const noKey = await run('vertex:gemini-3.5-flash', {})
  assert.match(noKey.r.error!, /set VERTEX_API_KEY \(a Vertex AI express key\)/)

  // a Vertex express key sent to the Gemini API: the message says what to write instead
  const blocked = '{"error":{"code":403,"message":"Requests to this API generativelanguage.googleapis.com method google.ai.generativelanguage.v1beta.GenerativeService.StreamGenerateContent are blocked.","status":"PERMISSION_DENIED"}}'
  await assert.rejects(geminiChat({ apiKey: 'AQ.x', retries: 0, fetch: scriptedFetch([{ status: 403, body: blocked }]) })(ask('x')), (e: any) => /looks like a Vertex AI express key: name the model vertex:<model>/.test(e.message) && !/check your API key/.test(e.message))
  // a model Vertex does not serve: the ids that answer
  const notFound = '{"error":{"code":404,"message":"Publisher model `projects/1/locations/us-east4/publishers/google/models/gemini-x` was not found","status":"NOT_FOUND"}}'
  await assert.rejects(geminiChat({ apiKey: 'k', baseUrl: 'https://aiplatform.googleapis.com/v1/publishers/google', fetch: scriptedFetch([{ status: 404, body: notFound }]) })(ask('x')), /vertex has no model 'gemini-x' \(404\).*models that answer on Vertex AI: gemini-3\.5-flash/)
})

test('gemini request options: effort → thinkingLevel, output: json → responseJsonSchema, serverTools, parts, toolChoice, usage', async () => {
  const src = `
/// Add.
tool fn add(a: int, b: int): int => a + b
type City = { name: string }
agent A { model: "gemini:gemini-3.5-flash", tools: [add], effort: low, toolChoice: none, serverTools: { webSearch: {}, codeExecution: {}, webFetch: {} } }
agent T { model: "gemini:gemini-3.5-flash", output: json }
fn main() {
  print(A([text("what is this"), image("\\u{89}PNG".bytes(), "image/png"), pdfUrl("https://x.example/a.pdf"), audio("RIFF".bytes(), "audio/wav"), document("notes")]))
  let r = A.lastReply()
  print("{r.usage.input} {r.usage.output} {r.usage.thinking} {r.usage.cacheRead} {r.id} {r.stopReason}")
  let c: City = T.ask("capital of France")
  print(c.name)
}
`
  const calls: Call[] = []
  const usage = { promptTokenCount: 30, candidatesTokenCount: 5, thoughtsTokenCount: 7, cachedContentTokenCount: 20 }
  const out = await lines(src, { models: keyed(scriptedFetch([[{ ...chunk([{ text: 'a cat' }], 'STOP', usage), responseId: 'resp-1' }], [chunk([{ text: '{"name":"Paris"}' }], 'STOP')]], calls)) })
  assert.deepEqual(out, ['a cat', '30 12 7 20 resp-1 stop', 'Paris'])
  const a = calls[0].body
  assert.deepEqual(a.generationConfig.thinkingConfig, { thinkingLevel: 'low' })
  assert.deepEqual(a.toolConfig, { functionCallingConfig: { mode: 'NONE' } })
  assert.deepEqual(a.tools.slice(1), [{ googleSearch: {} }, { codeExecution: {} }, { urlContext: {} }])
  const parts = a.contents[0].parts
  assert.deepEqual(parts[1], { inlineData: { mimeType: 'image/png', data: Buffer.from('\u0089PNG').toString('base64') } })
  assert.deepEqual(parts[2], { fileData: { mimeType: 'application/pdf', fileUri: 'https://x.example/a.pdf' } })
  assert.equal(parts[3].inlineData.mimeType, 'audio/wav')
  assert.deepEqual(parts[4], { text: 'notes' })
  const t = calls[1].body.generationConfig
  assert.equal(t.responseMimeType, 'application/json')
  assert.equal(t.responseJsonSchema.properties.name.type, 'string')
  assert.equal(calls[1].body.tools, undefined)
})

test('gemini serverTools: only Google\'s three, with no settings', async () => {
  const bad = await runTin('agent A { model: "gemini:gemini-3.5-flash", serverTools: { webSearch: { maxUses: 2 } } }\nfn main() { print(A("x")) }\n', { models: keyed(scriptedFetch([])) })
  assert.match(bad.error!, /serverTools.webSearch: gemini takes no settings here/)
  const other = await runTin('agent A { model: "vertex:gemini-3.5-flash", serverTools: { toolSearch: { kind: regex } } }\nfn main() { print(A("x")) }\n', { models: keyed(scriptedFetch([])) })
  assert.match(other.error!, /vertex has webSearch \(Google Search\), codeExecution and webFetch \(URL context\), not toolSearch/)
})
