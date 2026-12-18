// The in-tab Tin model (src/webllm-local.ts): the prompt must be byte-identical to the model's own chat template, and
// tool calls must round-trip through the openai provider exactly as with mlx_lm.server.
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { parseQwen35Calls, renderQwen35, webllmFetch } from '../src/webllm-local.ts'
import { tinLocalChat } from '../src/local-model.ts'

// expected prompts: tools/webmodel/gen_template_fixtures.py (HF apply_chat_template on tin-0.8b's chat_template.jinja)
const FX = JSON.parse(readFileSync(new URL('./fixtures/qwen35-template.json', import.meta.url), 'utf8'))

for (const [name, c] of Object.entries<any>(FX)) {
  test(`renderQwen35 matches the HF chat template: ${name}`, () => {
    assert.equal(renderQwen35(c.messages, c.tools), c.prompt)
  })
}

const TOOLS = FX['tools-system'].tools

test('parseQwen35Calls: text before the call, typed arguments from the schema', () => {
  const r = parseQwen35Calls('Adding.\n\n<tool_call>\n<function=add>\n<parameter=a>\n2\n</parameter>\n<parameter=b>\n3.5\n</parameter>\n</function>\n</tool_call>\n<tool_call>\n<function=shell>\n<parameter=cmd>\n42\n</parameter>\n</function>\n</tool_call>', TOOLS)
  assert.equal(r.content, 'Adding.')
  assert.deepEqual(r.calls, [{ name: 'add', arguments: { a: 2, b: 3.5 } }, { name: 'shell', arguments: { cmd: '42' } }])
})

test('parseQwen35Calls: no call is just text; an unclosed call (max tokens) still parses', () => {
  assert.deepEqual(parseQwen35Calls('I am Tin.', TOOLS), { content: 'I am Tin.', calls: [] })
  assert.deepEqual(parseQwen35Calls('<tool_call>\n<function=shell>\n<parameter=cmd>\nls\n</parameter>\n', TOOLS).calls, [{ name: 'shell', arguments: { cmd: 'ls' } }])
})

/** A stand-in engine that streams a fixed reply in small pieces and records the prompt it got. */
function fakeEngine(reply: string, seen: string[]) {
  return async () => ({
    completions: {
      async create(req: any) {
        seen.push(req.prompt)
        return (async function* () {
          for (let i = 0; i < reply.length; i += 3) yield { choices: [{ text: reply.slice(i, i + 3), finish_reason: i + 3 >= reply.length ? 'stop' : null }] }
          yield { choices: [], usage: { prompt_tokens: 11, completion_tokens: 7 } }
        })()
      },
    },
  })
}

test('webllmFetch + tinLocalChat: streamed text, then a tool call the agent loop can run', async () => {
  const seen: string[] = []
  const chat = tinLocalChat(() => undefined, webllmFetch(fakeEngine('Let me run it.\n<tool_call>\n<function=shell>\n<parameter=cmd>\nls -la\n</parameter>\n</function>\n</tool_call>', seen)))
  let streamed = ''
  const r = await chat({
    model: 'tin-0.8b', system: 'S', maxTokens: 64, onText: (t) => (streamed += t),
    messages: [{ role: 'user', content: [{ type: 'text', text: 'list files' }] }],
    tools: [{ name: 'shell', description: 'Run a shell command', schema: TOOLS[1].function.parameters }],
  })
  assert.equal(r.stop, 'tool_use')
  assert.equal(streamed.trim(), 'Let me run it.')
  assert.ok(!streamed.includes('<tool_call'), 'the call markup never reaches on text')
  const call = r.content.find((b) => b.type === 'tool_use') as any
  assert.deepEqual([call.name, call.input], ['shell', { cmd: 'ls -la' }])
  assert.equal(r.inputTokens, 11)
  assert.match(seen[0], /^<\|im_start\|>system\n# Tools\n[\s\S]*"name": "shell"/)
  assert.ok(seen[0].endsWith('<|im_start|>user\nlist files<|im_end|>\n<|im_start|>assistant\n<think>\n\n</think>\n\n'))
})

test('webllmFetch + tinLocalChat: a plain answer ends the turn', async () => {
  const chat = tinLocalChat(() => undefined, webllmFetch(fakeEngine("I'm Tin.", [])))
  const r = await chat({ model: 'tin-0.8b', system: '', maxTokens: 16, messages: [{ role: 'user', content: [{ type: 'text', text: 'who?' }] }], tools: [] })
  assert.equal(r.stop, 'end')
  assert.deepEqual(r.content, [{ type: 'text', text: "I'm Tin." }])
})
