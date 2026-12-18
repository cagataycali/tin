// app.tin's doors on the usual Node stack: Express for routes, ws for WebSockets, the AI SDK for the agent and its
// tool, zod for the tool's schema, the MCP SDK for /mcp. Written the way each library's own docs show it.
import express from 'express'
import { createServer } from 'node:http'
import { WebSocketServer } from 'ws'
import { generateText, tool, stepCountIs } from 'ai'
import { createOpenAI } from '@ai-sdk/openai'
import { z } from 'zod'
import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js'
import { StreamableHTTPServerTransport } from '@modelcontextprotocol/sdk/server/streamableHttp.js'

// the tool and the agent
const clock = (city) => `12:00 in ${city}`
const tools = {
  clock: tool({
    description: 'The local time in a city (a toy clock).',
    inputSchema: z.object({ city: z.string() }),
    execute: async ({ city }) => clock(city),
  }),
}
const openai = createOpenAI({ baseURL: process.env.OPENAI_BASE_URL, apiKey: process.env.OPENAI_API_KEY ?? 'none' })
const helper = async (prompt) => {
  const r = await generateText({ model: openai.chat('mock'), system: 'Answers in text.', prompt, tools, stopWhen: stepCountIs(4) })
  return { text: r.text, turns: r.steps.length, tokens: r.totalUsage?.totalTokens ?? 0 }
}

// routes
const app = express()
app.get('/', (req, res) => res.type('text/plain').send('hello'))
app.get('/hello/:name', (req, res) => res.type('text/plain').send(`hi ${req.params.name}`))
app.get('/json', (req, res) => res.json({ name: 'tin', n: 42, tags: ['a', 'b'] }))
app.post('/ask', express.text({ type: '*/*' }), async (req, res, next) => {
  try { res.type('text/plain').send((await helper(req.body)).text) } catch (e) { next(e) }
})
app.post('/agents/Helper', express.json(), async (req, res, next) => {
  try { res.json(await helper(String(req.body?.prompt ?? ''))) } catch (e) { next(e) }
})

// MCP: the tool and the agent as tools, stateless (a server and a transport per request, as the SDK's docs show)
const mcpServer = () => {
  const s = new McpServer({ name: 'app', version: '1.0.0' })
  s.registerTool('clock', { description: 'The local time in a city (a toy clock).', inputSchema: { city: z.string() } },
    async ({ city }) => ({ content: [{ type: 'text', text: clock(city) }] }))
  s.registerTool('Helper', { description: 'Answers in text.', inputSchema: { prompt: z.string() } },
    async ({ prompt }) => ({ content: [{ type: 'text', text: (await helper(prompt)).text }] }))
  return s
}
app.post('/mcp', express.json(), async (req, res) => {
  const server = mcpServer()
  const transport = new StreamableHTTPServerTransport({ sessionIdGenerator: undefined, enableJsonResponse: true })
  res.on('close', () => { transport.close(); server.close() })
  await server.connect(transport)
  await transport.handleRequest(req, res, req.body)
})

// WebSockets: /echo keeps a count per connection; /chat sends each text message to the agent
const http = createServer(app)
const echo = new WebSocketServer({ noServer: true })
const chat = new WebSocketServer({ noServer: true })
echo.on('connection', (ws) => {
  let n = 0
  ws.on('message', (data, isBinary) => { n += 1; ws.send(data, { binary: isBinary }) })
})
chat.on('connection', (ws) => {
  ws.on('message', async (data) => {
    try { ws.send((await helper(String(data))).text) } catch (e) { ws.send(`error: ${e.message}`) }
  })
})
http.on('upgrade', (req, socket, head) => {
  const path = new URL(req.url, 'http://x').pathname
  const wss = path === '/echo' ? echo : path === '/chat' ? chat : undefined
  if (!wss) { socket.destroy(); return }
  wss.handleUpgrade(req, socket, head, (ws) => wss.emit('connection', ws, req))
})

const port = Number(process.env.PORT ?? 8787)
http.listen(port, () => console.error(`listening on http://localhost:${port}`))
