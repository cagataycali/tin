// An OpenAI-compatible model that answers at once, for measuring what an agent runtime costs around the model.
//   node mock-model.mjs <port>      POST /v1/chat/completions (JSON, or SSE when the request says stream: true)
// The agent's shape, the same for every client: the first call asks for the tool `clock` with {"city": <the last word
// of the user's message>}; a call whose last message is the tool's result answers "It is <result>." Every reply is
// checked by the clients, so a runtime that skips a step fails instead of looking fast. GET /stats: calls so far.
import http from 'node:http'

let calls = 0, toolCalls = 0
const reply = (body) => {
  const msgs = body.messages ?? []
  const last = msgs.at(-1) ?? {}
  calls++
  if (last.role === 'tool') {
    const text = typeof last.content === 'string' ? last.content : (last.content ?? []).map((p) => p.text ?? '').join('')
    return { content: `It is ${text}.`, finish: 'stop' }
  }
  const user = [...msgs].reverse().find((m) => m.role === 'user')
  const said = typeof user?.content === 'string' ? user.content : (user?.content ?? []).map((p) => p.text ?? '').join(' ')
  const city = said.trim().split(/\s+/).at(-1)?.replace(/[^\p{L}]/gu, '') || 'Paris'
  toolCalls++
  return { tool: { id: `call_${calls}`, name: 'clock', args: JSON.stringify({ city }) }, finish: 'tool_calls' }
}
const usage = { prompt_tokens: 20, completion_tokens: 8, total_tokens: 28 }

http.createServer((req, res) => {
  if (req.method === 'GET' && req.url === '/stats') { res.end(JSON.stringify({ calls, toolCalls })); return }
  if (req.method === 'POST' && req.url === '/stats/reset') { calls = 0; toolCalls = 0; res.end('{}'); return }
  let raw = ''
  req.on('data', (d) => (raw += d))
  req.on('end', () => {
    let body
    try { body = JSON.parse(raw) } catch { res.writeHead(400); res.end('{"error":{"message":"bad json"}}'); return }
    const r = reply(body)
    const id = `chatcmpl-${calls}`, model = body.model ?? 'mock', created = 1765600000
    if (body.stream) {
      res.writeHead(200, { 'content-type': 'text/event-stream', 'cache-control': 'no-cache' })
      const ev = (o) => res.write(`data: ${JSON.stringify({ id, object: 'chat.completion.chunk', created, model, ...o })}\n\n`)
      if (r.tool) {
        ev({ choices: [{ index: 0, delta: { role: 'assistant', tool_calls: [{ index: 0, id: r.tool.id, type: 'function', function: { name: r.tool.name, arguments: r.tool.args } }] }, finish_reason: null }] })
      } else {
        ev({ choices: [{ index: 0, delta: { role: 'assistant', content: r.content }, finish_reason: null }] })
      }
      ev({ choices: [{ index: 0, delta: {}, finish_reason: r.finish }] })
      ev({ choices: [], usage })
      res.end('data: [DONE]\n\n')
      return
    }
    const message = r.tool
      ? { role: 'assistant', content: null, tool_calls: [{ id: r.tool.id, type: 'function', function: { name: r.tool.name, arguments: r.tool.args } }] }
      : { role: 'assistant', content: r.content }
    res.writeHead(200, { 'content-type': 'application/json' })
    res.end(JSON.stringify({ id, object: 'chat.completion', created, model, choices: [{ index: 0, message, finish_reason: r.finish }], usage }))
  })
}).listen(Number(process.argv[2] ?? 18900), '127.0.0.1', () => console.error(`mock model on ${process.argv[2] ?? 18900}`))
