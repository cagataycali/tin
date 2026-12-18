// Agent-loop overhead: N prompts, each one model call -> one tool call -> one model call.
// A hand-written loop with the same steps as Tin's runtime and its offline "mock" model:
// the model reads numbers from the prompt, asks for a tool by name with JSON input,
// the loop runs the tool and sends the result back, the model answers with text.

const TOOLS = {
  add: {
    fn: ({ a, b }) => a + b,
    schema: { type: 'object', properties: { a: { type: 'integer' }, b: { type: 'integer' } }, required: ['a', 'b'] },
  },
}

async function mockModel(messages, tools) {
  const last = messages[messages.length - 1].content
  const results = last.filter((b) => b.type === 'tool_result')
  if (results.length) return { content: [{ type: 'text', text: 'mock: ' + results.map((r) => r.text).join('; ') }], stop: 'end' }
  const prompt = last.filter((b) => b.type === 'text').map((b) => b.text).join('\n')
  const names = Object.keys(tools)
  const named = names.filter((n) => prompt.toLowerCase().includes(n))
  const nums = (prompt.match(/-?\d+(\.\d+)?/g) ?? []).map(Number)
  const calls = (named.length ? named : names.slice(0, 1)).map((name, i) => ({
    type: 'tool_use',
    id: `mock_${i}`,
    name,
    input: Object.fromEntries(tools[name].schema.required.map((k) => [k, Math.round(nums.shift() ?? 0)])),
  }))
  return { content: calls, stop: 'tool_use' }
}

async function runAgent(history, prompt, maxTurns = 20) {
  history.push({ role: 'user', content: [{ type: 'text', text: prompt }] })
  for (let turn = 0; turn < maxTurns; turn++) {
    const reply = await mockModel(history, TOOLS)
    history.push({ role: 'assistant', content: reply.content })
    if (reply.stop !== 'tool_use') return reply.content.filter((b) => b.type === 'text').map((b) => b.text).join('')
    const results = []
    for (const call of reply.content) {
      const args = JSON.parse(JSON.stringify(call.input)) // the wire format
      const out = await TOOLS[call.name].fn(args)
      results.push({ type: 'tool_result', id: call.id, text: JSON.stringify(out) })
    }
    history.push({ role: 'user', content: results })
  }
  throw new Error('did not finish')
}

const n = 50000
let total = 0
for (let i = 0; i < n; i++) {
  const reply = await runAgent([], `add ${i} and 1`)
  total += parseInt(reply.slice(6))
}
console.log(`${n} agent runs, ${n} tool calls, checksum ${total}`)
