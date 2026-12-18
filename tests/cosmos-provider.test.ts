// The Cosmos reasoner provider (src/cosmos-provider.ts) against a tiny local server that speaks vLLM's
// /v1/chat/completions (SSE). Nothing leaves the machine. Live on a Thor: TIN_LIVE_COSMOS=http://<thor>:8461.

import { test } from 'node:test'
import assert from 'node:assert/strict'
import { createServer } from 'node:http'
import { readFileSync } from 'node:fs'
import { cosmosChat, cosmosModelId } from '../src/cosmos-provider.ts'
import { splitModel } from '../src/model-names.ts'
import { nodeModels } from '../src/providers.ts'
import { runTin } from './helpers.ts'

async function vllm(models = ['cosmos3-edge-reasoner']) {
  const seen: any[] = []
  const server = createServer((req, res) => {
    let data = ''
    req.on('data', (c) => (data += c))
    req.on('end', () => {
      if (req.url === '/v1/models') { res.writeHead(200, { 'content-type': 'application/json' }); return res.end(JSON.stringify({ data: models.map((id) => ({ id })) })) }
      seen.push(JSON.parse(data))
      res.writeHead(200, { 'content-type': 'text/event-stream' })
      res.write(`data: ${JSON.stringify({ choices: [{ index: 0, delta: { content: 'plan ok' }, finish_reason: 'stop' }], usage: { prompt_tokens: 5, completion_tokens: 2 } })}\n\n`)
      res.end('data: [DONE]\n\n')
    })
  })
  await new Promise<void>((ok) => server.listen(0, '127.0.0.1', ok))
  return { url: `http://127.0.0.1:${(server.address() as any).port}`, seen, close: () => new Promise<void>((ok) => server.close(() => ok())) }
}
const ask = (model: string, maxTokens = 32000) => ({ model, system: 'sys', messages: [{ role: 'user' as const, content: [{ type: 'text' as const, text: 'hi' }] }], tools: [], maxTokens })

test('cosmos: is a known provider prefix; short names gain the cosmos3- prefix', () => {
  assert.deepEqual(splitModel('cosmos:edge-reasoner'), { provider: 'cosmos', model: 'edge-reasoner' })
  assert.equal(cosmosModelId('edge-reasoner'), 'cosmos3-edge-reasoner')
  assert.equal(cosmosModelId('Cosmos3-Nano'), 'Cosmos3-Nano')
  assert.equal(cosmosModelId(''), '')
})

test('cosmos: NVIDIA reasoner sampling, thinking off, no max_tokens unless one is set (vLLM then takes what the context leaves)', async () => {
  const s = await vllm()
  try {
    const r = await cosmosChat({ baseUrl: s.url })(ask('edge-reasoner', 0))
    assert.equal((r.content[0] as any).text, 'plan ok')
    const b = s.seen[0]
    assert.equal(b.model, 'cosmos3-edge-reasoner')
    assert.equal('max_tokens' in b, false)
    assert.deepEqual([b.temperature, b.top_p, b.top_k, b.presence_penalty], [0.7, 0.8, 20, 1.5])
    assert.deepEqual(b.chat_template_kwargs, { enable_thinking: false })
    await cosmosChat({ baseUrl: s.url, thinking: true })(ask('edge-reasoner', 100))
    assert.deepEqual([s.seen[1].temperature, s.seen[1].top_p, s.seen[1].max_tokens], [0.6, 0.95, 100])
    assert.deepEqual(s.seen[1].chat_template_kwargs, { enable_thinking: true })
  } finally { await s.close() }
})

test('cosmos: `cosmos:` alone uses the model the server serves', async () => {
  const s = await vllm(['my-cosmos'])
  try {
    await cosmosChat({ baseUrl: s.url })(ask(''))
    assert.equal(s.seen[0].model, 'my-cosmos')
  } finally { await s.close() }
})

test('cosmos: an unreachable server says how to start one', async () => {
  await assert.rejects(cosmosChat({ baseUrl: 'http://127.0.0.1:9', retries: 0 })(ask('edge-reasoner')), /is the Cosmos reasoner running\? Start it with tools\/cosmos\/serve-reason.sh/)
})

test('cosmos: image, video and audio parts go out as Chat Completions content parts, in order', async () => {
  const s = await vllm()
  try {
    const src = `agent W { model: "cosmos:edge-reasoner" }
fn main() {
  print(W.ask([text("what happens?"), video("MP4".bytes(), "video/mp4"), image("PNG".bytes(), "image/png"), videoUrl("http://h/c.mp4"), audio("RIFF".bytes(), "audio/wav")]))
}`
    const r = await runTin(src, { models: nodeModels((n) => (n === 'COSMOS_BASE_URL' ? s.url : undefined)) })
    assert.equal(r.error, undefined)
    assert.equal(r.out.trim(), 'plan ok')
    const user = s.seen[0].messages.find((m: any) => m.role === 'user')
    assert.deepEqual(user.content, [
      { type: 'text', text: 'what happens?' },
      { type: 'video_url', video_url: { url: 'data:video/mp4;base64,TVA0' } },
      { type: 'image_url', image_url: { url: 'data:image/png;base64,UE5H' } },
      { type: 'video_url', video_url: { url: 'http://h/c.mp4' } },
      { type: 'input_audio', input_audio: { data: 'UklGRg==', format: 'wav' } },
    ])
  } finally { await s.close() }
})

test('cosmos: a part Chat Completions has no form for is refused by name, not dropped', async () => {
  const s = await vllm()
  try {
    const r = await runTin(`agent W { model: "cosmos:edge-reasoner" }
fn main() { print(W.ask([text("read"), pdf("%PDF".bytes())])) }`, { models: nodeModels((n) => (n === 'COSMOS_BASE_URL' ? s.url : undefined)) })
    assert.match(r.error ?? '', /cosmos \(Chat Completions\) takes text, image, video and audio parts: a document \(base64\) part needs/)
    assert.equal(s.seen.length, 0)
  } finally { await s.close() }
})

test('cosmos: live reasoner on a Thor (TIN_LIVE_COSMOS)', { skip: !process.env.TIN_LIVE_COSMOS }, async () => {
  const r = await cosmosChat({ baseUrl: process.env.TIN_LIVE_COSMOS })(ask('edge-reasoner', 64))
  assert.ok((r.content[0] as any).text.length > 0)
})

test('cosmos: live reasoner watches a video clip (TIN_LIVE_COSMOS + TIN_LIVE_COSMOS_CLIP)', { skip: !(process.env.TIN_LIVE_COSMOS && process.env.TIN_LIVE_COSMOS_CLIP) }, async () => {
  const clip = readFileSync(process.env.TIN_LIVE_COSMOS_CLIP!).toString('base64')
  const src = `agent W { model: "cosmos:edge-reasoner" }
fn main() { print(W.ask([text("Is the vehicle turning, stopping or going straight? One word."), video(base64Bytes("${clip}").unwrap(), "video/mp4")])) }`
  const r = await runTin(src, { models: nodeModels((n) => (n === 'COSMOS_BASE_URL' ? process.env.TIN_LIVE_COSMOS : undefined)) })
  assert.equal(r.error, undefined)
  assert.match(r.out.toLowerCase(), /straight|turn|stop/)
})

test('anthropic: a video or audio part is refused by name before anything is sent', async () => {
  let sent = 0
  const fetch = (async () => { sent++; return new Response('{}', { status: 500 }) }) as any
  const r = await runTin(`agent A { model: "claude-haiku-4-5" }\nfn main() { print(A.ask([text("what?"), video("MP4".bytes(), "video/mp4")])) }\n`, { models: nodeModels((n) => ({ ANTHROPIC_API_KEY: 'k' })[n], { fetch }) })
  assert.match(r.error ?? '', /the Messages API takes no video input: a video part needs a model that hears or watches/)
  assert.equal(sent, 0)
})
