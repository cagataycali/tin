// The llama.cpp provider (src/llamacpp-provider.ts), against a tiny local HTTP server that
// speaks llama-server's /v1/chat/completions (SSE). Nothing leaves the machine.

import { test } from 'node:test'
import assert from 'node:assert/strict'
import { createServer } from 'node:http'
import { llamacppBase, llamacppChat } from '../src/llamacpp-provider.ts'
import { nodeModels } from '../src/providers.ts'
import { lines, runTin } from './helpers.ts'

type Reply = { status?: number; chunks?: any[]; body?: string }

async function mockLlamaServer(replies: Reply[]) {
  const seen: { path: string; headers: any; body: any }[] = []
  let i = 0
  const server = createServer((req, res) => {
    let data = ''
    req.on('data', (c) => (data += c))
    req.on('end', () => {
      seen.push({ path: `${req.method} ${req.url}`, headers: req.headers, body: JSON.parse(data || '{}') })
      const r = replies[Math.min(i++, replies.length - 1)]
      if (r.status && r.status !== 200) {
        res.writeHead(r.status, { 'content-type': 'application/json' })
        return res.end(r.body ?? '{}')
      }
      res.writeHead(200, { 'content-type': 'text/event-stream' })
      for (const c of r.chunks ?? []) res.write(`data: ${JSON.stringify(c)}\n\n`)
      res.end('data: [DONE]\n\n')
    })
  })
  await new Promise<void>((ok) => server.listen(0, '127.0.0.1', ok))
  const url = `http://127.0.0.1:${(server.address() as any).port}`
  return { url, seen, close: () => new Promise<void>((ok) => server.close(() => ok())) }
}
const delta = (d: any, finish: string | null = null, usage?: any) => ({ choices: [{ index: 0, delta: d, finish_reason: finish }], ...(usage ? { usage } : {}) })

const program = `
/// Add two integers.
tool fn add(a: int, b: int): int => a + b
agent Calc {
  model: "llamacpp:qwen3-8b"
  system: "calc"
  tools: [add]
  on text(chunk) => write("<{chunk}>")
}
fn main() {
  print(Calc("add 2 and 3"))
  print(Calc.tokens())
}
`

test('llamacpp: the agent loop runs end to end against a local llama-server', async () => {
  const srv = await mockLlamaServer([
    { chunks: [delta({ reasoning_content: 'add them' }), delta({ tool_calls: [{ index: 0, id: 'abc', type: 'function', function: { name: 'add', arguments: '{"a":2,"b":3}' } }] }), delta({}, 'tool_calls', { prompt_tokens: 9, completion_tokens: 5 })] },
    { chunks: [delta({ content: 'Five' }), delta({}, 'stop', { prompt_tokens: 20, completion_tokens: 1 })] },
  ])
  try {
    const out = await lines(program, { models: nodeModels((n) => (n === 'LLAMACPP_BASE_URL' ? srv.url : undefined)) })
    assert.equal(out[0], '<Five>Five')
    assert.equal(out[1], String(9 + 5 + 20 + 1))
    assert.deepEqual(srv.seen.map((s) => s.path), ['POST /v1/chat/completions', 'POST /v1/chat/completions'])
    const first = srv.seen[0]
    assert.equal(first.headers.authorization, undefined)
    assert.equal(first.body.model, 'qwen3-8b')
    assert.equal(first.body.max_tokens, undefined) // no tokenBudget: no output limit is sent
    assert.equal(srv.seen[1].body.messages[3].role, 'tool')
  } finally {
    await srv.close()
  }
})

test('llamacpp: hints for --jinja, context size and a server that is not running', async () => {
  const srv = await mockLlamaServer([
    { status: 500, body: '{"error":{"code":500,"message":"tools param requires --jinja flag","type":"server_error"}}' },
    { status: 400, body: '{"error":{"code":400,"message":"the request exceeds the available context size, try increasing it","type":"exceed_context_size_error"}}' },
    { chunks: [delta({ content: 'hi' }), delta({}, 'stop')] },
  ])
  const ask = (tools: any[] = []) => ({ model: '', system: '', messages: [{ role: 'user' as const, content: [{ type: 'text' as const, text: 'hi' }] }], tools, maxTokens: 5 })
  try {
    const chat = llamacppChat({ baseUrl: srv.url + '/v1/', retries: 0 })
    await assert.rejects(chat(ask([{ name: 't', description: '', schema: { type: 'object' } }])), /requires --jinja flag — tool calls need llama-server started with --jinja/)
    await assert.rejects(chat(ask()), /exceeds the available context size.*start llama-server with a larger -c/)
    const r = await chat(ask())
    assert.deepEqual(r.content, [{ type: 'text', text: 'hi' }])
    assert.equal(srv.seen[2].body.model, 'default')
  } finally {
    await srv.close()
  }
  const down = await runTin(program, { models: nodeModels((n) => (n === 'LLAMACPP_BASE_URL' ? srv.url : undefined)) })
  assert.match(down.error!, /could not reach llama\.cpp at http:\/\/127\.0\.0\.1:\d+\/v1\/chat\/completions .*is llama-server running\? Start it with `llama-server -m model\.gguf --jinja`/)
  assert.equal(llamacppBase(), 'http://localhost:8080/v1')
  assert.equal(llamacppBase('http://gpu:9000/v1'), 'http://gpu:9000/v1')
})
