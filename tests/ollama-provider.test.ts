// The Ollama provider (src/ollama-provider.ts), against a tiny local HTTP server that speaks
// Ollama's /api/chat (NDJSON stream). Nothing leaves the machine.

import { test } from 'node:test'
import assert from 'node:assert/strict'
import { createServer, type Server } from 'node:http'
import { ollamaChat, ollamaUrl, toOllamaMessages } from '../src/ollama-provider.ts'
import { nodeModels } from '../src/providers.ts'
import { lines, runTin } from './helpers.ts'

type Reply = { status?: number; lines?: any[]; body?: string }

/** A mock Ollama: answers each POST /api/chat with the next scripted reply, recording requests. */
async function mockOllama(replies: Reply[]): Promise<{ host: string; bodies: any[]; paths: string[]; close: () => Promise<void> }> {
  const bodies: any[] = []
  const paths: string[] = []
  let i = 0
  const server: Server = createServer((req, res) => {
    let data = ''
    req.on('data', (c) => (data += c))
    req.on('end', async () => {
      paths.push(`${req.method} ${req.url}`)
      bodies.push(JSON.parse(data || '{}'))
      const r = replies[Math.min(i++, replies.length - 1)]
      if (r.status && r.status !== 200) {
        res.writeHead(r.status, { 'content-type': 'application/json' })
        return res.end(r.body ?? '{}')
      }
      res.writeHead(200, { 'content-type': 'application/x-ndjson' })
      for (const l of r.lines ?? []) {
        res.write(JSON.stringify(l) + '\n')
        await new Promise((ok) => setImmediate(ok))
      }
      res.end()
    })
  })
  await new Promise<void>((ok) => server.listen(0, '127.0.0.1', ok))
  const port = (server.address() as any).port
  return { host: `127.0.0.1:${port}`, bodies, paths, close: () => new Promise((ok) => server.close(() => ok())) }
}

const msg = (content: string, extra: any = {}) => ({ model: 'm', message: { role: 'assistant', content, ...extra }, done: false })
const done = (reason = 'stop', prompt = 15, out = 6) => ({ model: 'm', message: { role: 'assistant', content: '' }, done: true, done_reason: reason, prompt_eval_count: prompt, eval_count: out })

const program = `
/// Add two integers.
tool fn add(a: int, b: int): int => a + b
agent Calc {
  model: "ollama:llama3.2:3b"
  system: "calc"
  tools: [add]
  on text(chunk) => write("<{chunk}>")
}
fn main() {
  print(Calc("add 2 and 3"))
  print(Calc.tokens())
}
`

test('ollama: the agent loop runs end to end against a local server', async () => {
  const srv = await mockOllama([
    { lines: [msg('', { thinking: 'hm', tool_calls: [{ function: { name: 'add', arguments: { a: 2, b: 3 } } }] }), done('stop', 15, 6)] },
    { lines: [msg('It '), msg('is 5.'), done('stop', 30, 3)] },
  ])
  try {
    const out = await lines(program, { models: nodeModels((n) => (n === 'OLLAMA_HOST' ? srv.host : undefined)) })
    assert.equal(out[0], '<It ><is 5.>It is 5.')
    assert.equal(out[1], String(15 + 6 + 30 + 3))
    assert.deepEqual(srv.paths, ['POST /api/chat', 'POST /api/chat'])
    const [first, second] = srv.bodies
    assert.equal(first.model, 'llama3.2:3b')
    assert.equal(first.stream, true)
    assert.equal(first.options.num_predict, undefined) // no tokenBudget: no output limit is sent
    assert.deepEqual(first.messages[0], { role: 'system', content: 'calc' })
    assert.equal(first.tools[0].function.name, 'add')
    assert.deepEqual(second.messages.slice(2), [
      { role: 'assistant', content: '', tool_calls: [{ function: { name: 'add', arguments: { a: 2, b: 3 } } }] },
      { role: 'tool', tool_name: 'add', content: '5' },
    ])
  } finally {
    await srv.close()
  }
})

test('ollama: missing model, server down, cut-off and stream errors are explained', async () => {
  const srv = await mockOllama([
    { status: 404, body: '{"error":"model \\"nope\\" not found, try pulling it first"}' },
    { lines: [msg('and th'), done('length')] },
    { lines: [msg('x'), { error: 'out of memory' }] },
  ])
  const ask = (model: string) => ({ model, system: '', messages: [{ role: 'user' as const, content: [{ type: 'text' as const, text: 'hi' }] }], tools: [], maxTokens: 5 })
  try {
    const chat = ollamaChat({ host: srv.host })
    await assert.rejects(chat(ask('nope')), /ollama has no model 'nope' — pull it with `ollama pull nope`/)
    assert.equal((await chat(ask('m'))).stop, 'max_tokens')
    await assert.rejects(chat(ask('m')), /ollama: out of memory/)
  } finally {
    await srv.close()
  }
  // nothing listening: a hint to start Ollama
  const down = await runTin(program, { models: nodeModels((n) => (n === 'OLLAMA_HOST' ? srv.host : undefined)) })
  assert.equal(down.kind, 'panic')
  assert.match(down.error!, /could not reach ollama at http:\/\/127\.0\.0\.1:\d+\/api\/chat .*is Ollama running\? Start it with `ollama serve`/)
})

test('ollama: OLLAMA_HOST forms, and conversations from other providers', () => {
  assert.equal(ollamaUrl(), 'http://localhost:11434')
  assert.equal(ollamaUrl('0.0.0.0:11434'), 'http://localhost:11434')
  assert.equal(ollamaUrl('gpu-box'), 'http://gpu-box:11434')
  assert.equal(ollamaUrl('http://gpu-box:8080/'), 'http://gpu-box:8080')
  assert.equal(ollamaUrl('https://ollama.example.com'), 'https://ollama.example.com')
  assert.deepEqual(
    toOllamaMessages('', [
      { role: 'assistant', content: [{ type: 'text', text: 'ok' }, { type: 'tool_use', id: 'toolu_9', name: 't', input: { x: 1 } }] },
      { role: 'user', content: [{ type: 'tool_result', id: 'toolu_9', text: 'bad', isError: true }, { type: 'text', text: 'again' }] },
    ]),
    [
      { role: 'assistant', content: 'ok', tool_calls: [{ function: { name: 't', arguments: { x: 1 } } }] },
      { role: 'tool', tool_name: 't', content: 'Error: bad' },
      { role: 'user', content: 'again' },
    ],
  )
})
