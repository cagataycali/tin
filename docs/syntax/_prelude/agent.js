// Offline stand-in for the Anthropic JS SDK client (same call shape as client.messages.create),
// with the same behaviour as Tin's model: "mock" (see agent.py). Prepended to agent snippets.
const approve = async (tool, input) => true // stand-in for a person saying yes
const client = {
  messages: {
    async create({ tools, messages }) {
      const last = messages.at(-1).content
      if (Array.isArray(last) && last.some((b) => b.type === 'tool_result')) {
        return { content: [{ type: 'text', text: 'mock: ' + last.map((b) => b.content).join('; ') }], stop_reason: 'end_turn' }
      }
      const prompt = typeof last === 'string' ? last : last.map((b) => b.text ?? '').join(' ')
      const tool = tools.find((t) => prompt.toLowerCase().includes(t.name.toLowerCase())) ?? tools[0]
      const nums = (prompt.match(/-?\d+/g) ?? []).map(Number)
      const words = [...prompt.matchAll(/'([^']*)'/g)].map((m) => m[1])
      const input = {}
      for (const k of tool.input_schema.required) {
        input[k] = tool.input_schema.properties[k].type === 'integer' ? (nums.shift() ?? 0) : (words.shift() ?? '')
      }
      return { content: [{ type: 'tool_use', id: 'mock_0', name: tool.name, input }], stop_reason: 'tool_use' }
    },
  },
}
