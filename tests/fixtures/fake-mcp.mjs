// A tiny MCP server for tests: stdio, newline-delimited JSON-RPC, no network, no SDK.
// Tools: add(a, b) -> number (text), weather(city) -> structured {city, tempC, sky}, fail() -> isError.
import { createInterface } from 'node:readline'

const tools = [
  { name: 'add', description: 'Add two integers', inputSchema: { type: 'object', properties: { a: { type: 'integer' }, b: { type: 'integer' } }, required: ['a', 'b'] } },
  {
    name: 'weather',
    description: 'The weather in a city',
    inputSchema: { type: 'object', properties: { city: { type: 'string' } }, required: ['city'] },
    outputSchema: { type: 'object', properties: { city: { type: 'string' }, tempC: { type: 'number' }, sky: { type: 'string' } }, required: ['city', 'tempC', 'sky'] },
  },
  { name: 'fail', description: 'Always fails', inputSchema: { type: 'object', properties: {} } },
  { name: 'echo_env', description: 'An environment variable of the server', inputSchema: { type: 'object', properties: { name: { type: 'string' } }, required: ['name'] } },
]
const send = (m) => process.stdout.write(JSON.stringify(m) + '\n')
process.stdout.write('this server logs a line to stdout before speaking JSON-RPC\n')
for await (const line of createInterface({ input: process.stdin })) {
  const m = JSON.parse(line)
  if (m.id === undefined) continue
  if (m.method === 'initialize') send({ jsonrpc: '2.0', id: m.id, result: { protocolVersion: m.params.protocolVersion, capabilities: { tools: {} }, serverInfo: { name: 'fake', version: '1' } } })
  else if (m.method === 'tools/list') {
    // two pages, to exercise nextCursor
    if (!m.params?.cursor) send({ jsonrpc: '2.0', id: m.id, result: { tools: tools.slice(0, 2), nextCursor: 'p2' } })
    else send({ jsonrpc: '2.0', id: m.id, result: { tools: tools.slice(2) } })
  } else if (m.method === 'tools/call') {
    const { name, arguments: a } = m.params
    const text = (t, isError = false) => send({ jsonrpc: '2.0', id: m.id, result: { content: [{ type: 'text', text: t }], isError } })
    if (name === 'add') text(String(a.a + a.b))
    else if (name === 'weather') {
      const v = { city: a.city, tempC: a.city === 'Oslo' ? -3.5 : 21, sky: 'clear' }
      send({ jsonrpc: '2.0', id: m.id, result: { content: [{ type: 'text', text: JSON.stringify(v) }], structuredContent: v } })
    } else if (name === 'fail') text('the fake server always fails here', true)
    else if (name === 'echo_env') text(process.env[a.name] ?? '')
    else send({ jsonrpc: '2.0', id: m.id, error: { code: -32602, message: `unknown tool ${name}` } })
  } else send({ jsonrpc: '2.0', id: m.id, error: { code: -32601, message: 'method not found' } })
}
