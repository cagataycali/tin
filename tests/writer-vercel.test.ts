// Writer (src/writer-provider.ts), the Vercel AI Gateway and the AI SDK language-model adapter
// (src/vercel-provider.ts). Scripted `fetch` and a scripted language model; no network.

import { test } from 'node:test'
import assert from 'node:assert/strict'
import { languageModelChat, languageModels, toAiSdkPrompt } from '../src/vercel-provider.ts'
import { nodeModels } from '../src/providers.ts'
import { lines, runTin } from './helpers.ts'

type Call = { url: string; headers: Record<string, string>; body: any }

function scriptedFetch(responses: any[][], calls: Call[] = []): typeof fetch {
  let i = 0
  return (async (url: string, init: any) => {
    calls.push({ url, headers: init.headers, body: JSON.parse(init.body) })
    const r = responses[Math.min(i++, responses.length - 1)]
    const text = r.map((c) => `data: ${JSON.stringify(c)}\n\n`).join('') + 'data: [DONE]\n\n'
    return new Response(text, { status: 200, headers: { 'content-type': 'text/event-stream' } })
  }) as any
}
const toolTurn = [{ choices: [{ index: 0, delta: { tool_calls: [{ index: 0, id: 'c1', function: { name: 'add', arguments: '{"a":2,"b":3}' } }] }, finish_reason: 'tool_calls' }] }]
const textTurn = [{ choices: [{ index: 0, delta: { content: 'Five.' }, finish_reason: 'stop' }], usage: { prompt_tokens: 7, completion_tokens: 2 } }]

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

test('writer: Palmyra over Writer\'s chat API, with "" for a tool-only assistant turn', async () => {
  const calls: Call[] = []
  const out = await lines(program('writer:palmyra-x5'), { models: nodeModels((n) => (n === 'WRITER_API_KEY' ? 'w-key' : undefined), { fetch: scriptedFetch([toolTurn, textTurn], calls) }) })
  assert.equal(out[0], '<Five.>Five.')
  assert.equal(calls[0].url, 'https://api.writer.com/v1/chat/completions')
  assert.equal(calls[0].headers.authorization, 'Bearer w-key')
  assert.equal(calls[0].body.model, 'palmyra-x5')
  assert.equal(calls[0].body.max_tokens, undefined) // no tokenBudget: no output limit is sent
  assert.equal(calls[1].body.messages[2].content, '')
  assert.equal(calls[1].body.messages[2].tool_calls[0].id, 'c1')
  const noKey = await runTin(program('writer:palmyra-x5'), { models: nodeModels(() => undefined) })
  assert.match(noKey.error!, /Calc: no model key: set WRITER_API_KEY/)
})

test('vercel: vercel:<creator>/<model> goes through the AI Gateway', async () => {
  const calls: Call[] = []
  const out = await lines(program('vercel:anthropic/claude-opus-5-5'), { models: nodeModels((n) => (n === 'AI_GATEWAY_API_KEY' ? 'gw-key' : undefined), { fetch: scriptedFetch([toolTurn, textTurn], calls) }) })
  assert.equal(out[0], '<Five.>Five.')
  assert.equal(calls[0].url, 'https://ai-gateway.vercel.sh/v1/chat/completions')
  assert.equal(calls[0].headers.authorization, 'Bearer gw-key')
  assert.equal(calls[0].body.model, 'anthropic/claude-opus-5-5')
  const oidc: Call[] = []
  await lines(program('vercel:openai/gpt-5.1'), { models: nodeModels((n) => (n === 'VERCEL_OIDC_TOKEN' ? 'oidc' : undefined), { fetch: scriptedFetch([textTurn], oidc) }) })
  assert.equal(oidc[0].headers.authorization, 'Bearer oidc')
  const noKey = await runTin(program('vercel:openai/gpt-5.1'), { models: nodeModels(() => undefined) })
  assert.match(noKey.error!, /no model key: set AI_GATEWAY_API_KEY/)
})

/** A scripted AI SDK language model: each call streams the next list of parts. */
function scriptedModel(turns: any[][], seen: any[] = []) {
  let i = 0
  return {
    specificationVersion: 'v3',
    modelId: 'scripted-1',
    async doStream(options: any) {
      seen.push(options)
      const parts = turns[Math.min(i++, turns.length - 1)]
      return { stream: new ReadableStream({ start(c) { for (const p of parts) c.enqueue(p); c.close() } }) }
    },
  }
}

test('vercel: any AI SDK language model (spec v3 or v2) runs the agent loop', async () => {
  const seen: any[] = []
  const v3 = scriptedModel(
    [
      [{ type: 'stream-start', warnings: [] }, { type: 'tool-input-start', id: 'tc', toolName: 'add' }, { type: 'tool-call', toolCallId: 'tc', toolName: 'add', input: '{"a":2,"b":3}' }, { type: 'finish', finishReason: { unified: 'tool-calls', raw: 'tool_use' }, usage: { inputTokens: { total: 10 }, outputTokens: { total: 3 } } }],
      [{ type: 'text-start', id: 't' }, { type: 'text-delta', id: 't', delta: 'It is ' }, { type: 'text-delta', id: 't', delta: '5.' }, { type: 'text-end', id: 't' }, { type: 'finish', finishReason: { unified: 'stop', raw: 'end_turn' }, usage: { inputTokens: { total: 20 }, outputTokens: { total: 2 } } }],
    ],
    seen,
  )
  const out = await lines(program('fast'), { models: languageModels({ fast: v3 }) })
  assert.equal(out[0], '<It is ><5.>It is 5.')
  assert.equal(out[1], String(10 + 3 + 20 + 2))
  assert.equal(seen[0].maxOutputTokens, undefined) // no tokenBudget: no output limit is sent
  assert.equal(seen[0].tools[0].name, 'add')
  assert.deepEqual(seen[0].tools[0].inputSchema.required, ['a', 'b'])
  assert.deepEqual(seen[1].prompt.slice(2), [
    { role: 'assistant', content: [{ type: 'tool-call', toolCallId: 'tc', toolName: 'add', input: { a: 2, b: 3 } }] },
    { role: 'tool', content: [{ type: 'tool-result', toolCallId: 'tc', toolName: 'add', output: { type: 'text', value: '5' } }] },
  ])
  // spec v2: finishReason is a string and usage numbers are plain
  const v2 = scriptedModel([[{ type: 'text-delta', id: 't', delta: 'cut' }, { type: 'finish', finishReason: 'length', usage: { inputTokens: 4, outputTokens: 5 } }]])
  const r = await languageModelChat(v2)({ model: 'x', system: '', messages: [{ role: 'user', content: [{ type: 'text', text: 'hi' }] }], tools: [], maxTokens: 5 })
  assert.equal(r.stop, 'max_tokens')
  assert.equal(r.inputTokens + r.outputTokens, 9)
  // failures
  const filter = scriptedModel([[{ type: 'finish', finishReason: { unified: 'content-filter' }, usage: {} }]])
  assert.equal((await languageModelChat(filter)({ model: 'x', system: '', messages: [{ role: 'user', content: [{ type: 'text', text: 'hi' }] }], tools: [], maxTokens: 5 })).stop, 'refusal')
  const err = scriptedModel([[{ type: 'error', error: new Error('upstream 500') }]])
  await assert.rejects(languageModelChat(err)({ model: 'x', system: '', messages: [{ role: 'user', content: [{ type: 'text', text: 'hi' }] }], tools: [], maxTokens: 5 }), /upstream 500/)
  const throws = { modelId: 'm', doStream: async () => { throw Object.assign(new Error('Unauthorized'), { statusCode: 401 }) } }
  await assert.rejects(languageModelChat(throws)({ model: 'x', system: '', messages: [], tools: [], maxTokens: 5 }), /model call failed: m \(401\): Unauthorized/)
  assert.equal(languageModels({ fast: v3 })('slow'), undefined)
})

test('vercel: tool errors become error-text results', () => {
  const p = toAiSdkPrompt('', [
    { role: 'assistant', content: [{ type: 'tool_use', id: 'a', name: 't', input: {} }] },
    { role: 'user', content: [{ type: 'tool_result', id: 'a', text: 'boom', isError: true }] },
  ])
  assert.deepEqual(p[1], { role: 'tool', content: [{ type: 'tool-result', toolCallId: 'a', toolName: 't', output: { type: 'error-text', value: 'boom' } }] })
})
