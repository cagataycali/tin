// The providers written in Tin send exactly the request bodies the TypeScript providers sent.
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { ollamaChat, toOllamaMessages } from '../src/ollama-provider.ts'
import { llamaApiChat } from '../src/llamaapi-provider.ts'
import { toOpenAIMessages } from '../src/openai-provider.ts'

const history = [
  { role: 'user' as const, content: [{ type: 'text' as const, text: 'q "ü"' }] },
  { role: 'assistant' as const, content: [{ type: 'tool_use' as const, id: 'c1', name: 'add', input: { a: 1 } }] },
  { role: 'user' as const, content: [{ type: 'tool_result' as const, id: 'c1', text: 'bad', isError: true }, { type: 'tool_result' as const, id: 'zz', text: 'ok' }, { type: 'text' as const, text: 'go' }] },
  { role: 'assistant' as const, content: [{ type: 'text' as const, text: 'a' }, { type: 'text' as const, text: 'b' }] },
]
const tool = { name: 'add', description: 'Add.', schema: { type: 'object' } }
const reqs = [{ model: 'm', system: '', messages: history, tools: [], maxTokens: 30 }, { model: 'm2', system: 'sys', messages: history, tools: [tool], maxTokens: 30 }]
const capture = (answer: string, ctype: string) => {
  const bodies: string[] = []
  const fetch = (async (_u: string, init: any) => {
    bodies.push(init.body)
    return new Response(answer, { status: 200, headers: { 'content-type': ctype } })
  }) as any
  return { bodies, fetch }
}

test('ollama in Tin: request bodies are byte-identical; made-up call ids are unique and process-wide', async () => {
  const ids = new Set<string>()
  for (const extra of [{}, { options: { temperature: 0, num_predict: 5 }, think: 'low' as const, keepAlive: '5m' }, { think: false }]) {
    for (const req of reqs) {
      const { bodies, fetch } = capture('{"message":{"content":"hi","tool_calls":[{"function":{"name":"add","arguments":{"a":1}}}]}}\n{"done":true,"done_reason":"stop","prompt_eval_count":3,"eval_count":2}\n', 'application/x-ndjson')
      const r = await ollamaChat({ fetch, ...extra })(req as any)
      const want: Record<string, unknown> = { model: req.model, messages: toOllamaMessages(req.system, req.messages as any), stream: true, options: { num_predict: req.maxTokens, ...(extra as any).options } }
      if ((extra as any).think !== undefined) want.think = (extra as any).think
      if ((extra as any).keepAlive) want.keep_alive = (extra as any).keepAlive
      if (req.tools.length) want.tools = req.tools.map((t) => ({ type: 'function', function: { name: t.name, description: t.description, parameters: t.schema } }))
      assert.equal(bodies[0], JSON.stringify(want))
      assert.equal(r.content[0].type === 'text' && r.content[0].text, 'hi')
      const call = r.content[1]
      assert.ok(call.type === 'tool_use' && /^ollama_\d+$/.test(call.id) && !ids.has(call.id))
      if (call.type === 'tool_use') ids.add(call.id)
    }
  }
})

test('llamaapi in Tin: request bodies are byte-identical (null content sent as "")', async () => {
  for (const params of [undefined, { temperature: 0.1, max_completion_tokens: 3 }]) {
    for (const req of reqs) {
      const { bodies, fetch } = capture('data: {"event":{"event_type":"complete","delta":{"type":"text","text":"ok"},"stop_reason":"stop"}}\n\ndata: [DONE]\n\n', 'text/event-stream')
      const r = await llamaApiChat({ apiKey: 'k', fetch, params })(req as any)
      const messages = toOpenAIMessages(req.system, req.messages as any).map((m: any) => (m.content === null ? { ...m, content: '' } : m))
      const want: Record<string, unknown> = { model: req.model, messages, stream: true, max_completion_tokens: req.maxTokens, ...params }
      if (req.tools.length) want.tools = req.tools.map((t) => ({ type: 'function', function: { name: t.name, description: t.description, parameters: t.schema } }))
      assert.equal(bodies[0], JSON.stringify(want))
      assert.deepEqual(r.content, [{ type: 'text', text: 'ok' }])
    }
  }
})
