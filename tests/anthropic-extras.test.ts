// Prompt caching and extended thinking for Claude (applyAnthropicExtras in src/fetch-provider.ts),
// shared by the fetch provider and the SDK one. Scripted fetch; no network.

import { test } from 'node:test'
import assert from 'node:assert/strict'
import { applyAnthropicExtras, parseThinking } from '../src/fetch-provider.ts'
import { envModels } from '../src/env-models.ts'
import { lines } from './helpers.ts'

const E = { type: 'ephemeral' }

test('anthropic: cache points on the system prompt, the last tool and the latest user block', () => {
  const params: any = {
    system: 'sys',
    max_tokens: 100,
    tools: [{ name: 'a' }, { name: 'b' }],
    messages: [
      { role: 'user', content: [{ type: 'text', text: 'q' }] },
      { role: 'assistant', content: [{ type: 'thinking', thinking: 't', signature: 's' }, { type: 'tool_use', id: 'x', name: 'a', input: {} }] },
      { role: 'user', content: [{ type: 'tool_result', tool_use_id: 'x', content: '1' }] },
    ],
  }
  const before = JSON.stringify(params.messages)
  applyAnthropicExtras(params, {})
  assert.deepEqual(params.system, [{ type: 'text', text: 'sys', cache_control: E }])
  assert.deepEqual(params.tools, [{ name: 'a' }, { name: 'b', cache_control: E }])
  assert.deepEqual(params.messages[2].content[0].cache_control, E)
  // only one message point, and earlier turns (thinking blocks included) are left as they were
  assert.equal(params.messages[0].content[0].cache_control, undefined)
  assert.equal(JSON.stringify(params.messages[1]), JSON.stringify(JSON.parse(before)[1]))
  assert.equal(params.thinking, undefined)

  const off: any = { system: 'sys', max_tokens: 10, messages: [{ role: 'user', content: [{ type: 'text', text: 'q' }] }] }
  applyAnthropicExtras(off, { cache: false })
  assert.equal(off.system, 'sys')
  assert.equal(off.messages[0].content[0].cache_control, undefined)
})

test('anthropic: thinking is adaptive or a budget, and the budget leaves room for the answer', () => {
  const a: any = { max_tokens: 500, messages: [] }
  applyAnthropicExtras(a, { thinking: 'adaptive', cache: false })
  assert.deepEqual(a.thinking, { type: 'adaptive' })
  assert.equal(a.max_tokens, 500)
  const b: any = { max_tokens: 500, messages: [] }
  applyAnthropicExtras(b, { thinking: 4000, cache: false })
  assert.deepEqual(b.thinking, { type: 'enabled', budget_tokens: 4000 })
  assert.equal(b.max_tokens, 4000 + 1024)
  const c: any = { max_tokens: 32000, messages: [] }
  applyAnthropicExtras(c, { thinking: 4000, cache: false })
  assert.equal(c.max_tokens, 32000)
  assert.equal(parseThinking(undefined), undefined)
  assert.equal(parseThinking('off'), undefined)
  assert.equal(parseThinking('adaptive'), 'adaptive')
  assert.equal(parseThinking('8000'), 8000)
  assert.throws(() => parseThinking('100'), /at least 1024/)
})

test('anthropic: TIN_THINKING and TIN_PROMPT_CACHE reach the request', async () => {
  const bodies: any[] = []
  const fetch = (async (_url: string, init: any) => {
    bodies.push(JSON.parse(init.body))
    const ev = [
      { type: 'message_start', message: { usage: { input_tokens: 3, cache_read_input_tokens: 40, output_tokens: 0 } } },
      { type: 'content_block_start', index: 0, content_block: { type: 'thinking', thinking: '' } },
      { type: 'content_block_delta', index: 0, delta: { type: 'thinking_delta', thinking: 'hm' } },
      { type: 'content_block_stop', index: 0 },
      { type: 'content_block_start', index: 1, content_block: { type: 'text', text: '' } },
      { type: 'content_block_delta', index: 1, delta: { type: 'text_delta', text: 'hi' } },
      { type: 'content_block_stop', index: 1 },
      { type: 'message_delta', delta: { stop_reason: 'end_turn' }, usage: { output_tokens: 5 } },
    ]
    return new Response(ev.map((e) => `event: ${e.type}\ndata: ${JSON.stringify(e)}\n\n`).join(''), { status: 200, headers: { 'content-type': 'text/event-stream' } })
  }) as any
  const prog = 'agent A { model: "claude-opus-5-5", system: "s" }\nfn main() { print(A("q"))\nprint(A.tokens()) }\n'
  const vars: Record<string, string> = { ANTHROPIC_API_KEY: 'k', TIN_THINKING: 'adaptive' }
  const out = await lines(prog, { models: envModels((n) => vars[n], { fetch }) })
  // thinking text never reaches the reply; cached input tokens still count as input
  assert.deepEqual(out, ['hi', String(3 + 40 + 5)])
  assert.deepEqual(bodies[0].thinking, { type: 'adaptive' })
  assert.deepEqual(bodies[0].system[0].cache_control, E)
  const vars2: Record<string, string> = { ANTHROPIC_API_KEY: 'k', TIN_PROMPT_CACHE: 'off' }
  await lines(prog, { models: envModels((n) => vars2[n], { fetch }) })
  assert.equal(bodies[1].system, 's')
  assert.equal(bodies[1].thinking, undefined)
})
