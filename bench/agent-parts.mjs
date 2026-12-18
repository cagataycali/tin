// Where the `agent` row's time goes (bench/README "agent"). Two numbers, both reproducible:
//   1. Tin's offline mock model alone: 100k calls in the bench's shape (prompt -> tool call, tool
//      result -> answer), with its token estimate and schema-driven tool input.
//   2. The agent program with Tin's runtime but the hand-written JavaScript loop's model
//      (bench/programs/agent/main.js mockModel, copied below), plugged in as a model provider:
//      what Tin's agent loop costs when the model does no more than the JS one.
//   node bench/agent-parts.mjs
const { readFileSync } = process.getBuiltinModule('node:fs')
import { load } from '../bin/load.mjs'

const { mockChat } = await load('models')
const { compile } = await load('compiler')
const { instantiate } = await load('runtime')
const median = (xs) => [...xs].sort((a, b) => a - b)[xs.length >> 1]

// 1. the mock alone
const tools = [{ name: 'add', description: 'Add two integers.', schema: { type: 'object', properties: { a: { type: 'integer' }, b: { type: 'integer' } }, required: ['a', 'b'], additionalProperties: false } }]
const mockAlone = () => {
  const t0 = performance.now()
  for (let i = 0; i < 50000; i++) {
    const messages = [{ role: 'user', content: [{ type: 'text', text: `add ${i} and 1` }] }]
    const r1 = mockChat({ model: 'mock', system: 'You are a calculator. Use the tools.', messages, tools, maxTokens: 32000 })
    messages.push({ role: 'assistant', content: r1.content }, { role: 'user', content: [{ type: 'tool_result', id: r1.content[0].id, text: String(i + 1), isError: false }] })
    mockChat({ model: 'mock', system: 'You are a calculator. Use the tools.', messages, tools, maxTokens: 32000 })
  }
  return performance.now() - t0
}

// 2. the JS loop's model as a provider (same steps as main.js mockModel)
const plainModel = (req) => {
  const last = req.messages[req.messages.length - 1].content
  const results = last.filter((b) => b.type === 'tool_result')
  if (results.length) return { content: [{ type: 'text', text: 'mock: ' + results.map((r) => r.text).join('; ') }], stop: 'end', inputTokens: 0, outputTokens: 0 }
  const prompt = last.filter((b) => b.type === 'text').map((b) => b.text).join('\n')
  const named = req.tools.filter((t) => prompt.toLowerCase().includes(t.name))
  const nums = (prompt.match(/-?\d+(\.\d+)?/g) ?? []).map(Number)
  const calls = (named.length ? named : req.tools.slice(0, 1)).map((t, i) => ({
    type: 'tool_use', id: `mock_${i}`, name: t.name,
    input: Object.fromEntries(t.schema.required.map((k) => [k, Math.round(nums.shift() ?? 0)])),
  }))
  return { content: calls, stop: 'tool_use', inputTokens: 0, outputTokens: 0 }
}
const src = readFileSync(new URL('./programs/agent/main.tin', import.meta.url), 'utf8').replace('model: "mock"', 'model: "plain"')
const { wasm } = compile(src)
const withPlainModel = async () => {
  let out = ''
  const inst = await instantiate(wasm, { write: (t) => (out += t), models: (name) => (name === 'plain' ? { chat: plainModel, model: 'plain' } : undefined) })
  const t0 = performance.now()
  await inst.run()
  const ms = performance.now() - t0
  if (!out.includes('checksum 1250025000')) throw new Error('unexpected output: ' + out)
  return ms
}

/** Median ms of 5 runs each: the mock alone, and the agent program with the JS loop's model. */
export async function agentParts() {
  const a = [], b = []
  for (let i = 0; i < 5; i++) {
    a.push(mockAlone())
    b.push(await withPlainModel())
  }
  const r = (v) => Math.round(v * 10) / 10
  return { mockModelAloneMs: r(median(a)), tinRuntimeWithJsModelMs: r(median(b)), runs: 5 }
}

if (process.argv[1] && import.meta.url.endsWith(process.argv[1].split('/').pop())) {
  const p = await agentParts()
  console.log(`Tin's mock model alone, 100k calls: ${p.mockModelAloneMs} ms (median of 5)`)
  console.log(`agent program, Tin runtime + the JS loop's model: ${p.tinRuntimeWithJsModelMs} ms (median of 5)`)
}
