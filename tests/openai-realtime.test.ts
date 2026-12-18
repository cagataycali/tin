// The OpenAI Realtime provider (src/openai-realtime.ts) against a scripted WebSocket server.
// No test touches the network.

import { test } from 'node:test'
import assert from 'node:assert/strict'
import { OpenAIRealtimeModel } from '../src/openai-realtime.ts'
import type { WsLike } from '../src/openai-realtime.ts'
import { BidiSession, pcmToBase64, tone } from '../src/bidi.ts'
import type { VoiceEvent } from '../src/bidi.ts'
import { voiceModels } from '../src/voice-models.ts'
import type { ToolSpec } from '../src/models.ts'

/** A fake server: records what the client sends, and lets the test push server events. */
class FakeServer {
  conns: FakeWs[] = []
  urls: string[] = []
  headers: Record<string, string>[] = []
  protocols: string[][] = []
  onClient?: (e: any, ws: FakeWs) => void
  connect = async (url: string, o: { headers: Record<string, string>; protocols: string[] }) => {
    this.urls.push(url)
    this.headers.push(o.headers)
    this.protocols.push(o.protocols)
    const ws = new FakeWs(this)
    this.conns.push(ws)
    return ws
  }
  get ws() {
    return this.conns.at(-1)!
  }
}
class FakeWs implements WsLike {
  sent: any[] = []
  listeners: Record<string, ((e: any) => void)[]> = {}
  closed = false
  server: FakeServer
  constructor(server: FakeServer) {
    this.server = server
  }
  send(d: string) {
    const e = JSON.parse(d)
    this.sent.push(e)
    this.server.onClient?.(e, this)
  }
  close() {
    this.closed = true
    this.emitClose(1000, '')
  }
  addEventListener(t: string, f: (e: any) => void) {
    ;(this.listeners[t] ??= []).push(f)
  }
  emit(e: any) {
    for (const f of this.listeners.message ?? []) f({ data: JSON.stringify(e) })
  }
  emitClose(code: number, reason: string) {
    for (const f of this.listeners.close ?? []) f({ code, reason })
  }
  types() {
    return this.sent.map((e) => e.type)
  }
}

const weather: ToolSpec = { name: 'weather', description: 'Weather for a city.', schema: { type: 'object', properties: { city: { type: 'string' } }, required: ['city'], additionalProperties: false } }
const b64 = (secs: number) => pcmToBase64(tone(300, secs, 24000).samples)

/** A server that answers each response.create with a spoken reply (and a tool call first if asked). */
function speakingServer(server: FakeServer, o: { reply?: string; toolFirst?: boolean } = {}) {
  let n = 0
  server.onClient = (e, ws) => {
    if (e.type !== 'response.create') return
    const id = `resp_${++n}`
    queueMicrotask(() => {
      ws.emit({ type: 'response.created', response: { id } })
      if (o.toolFirst && n === 1) {
        ws.emit({ type: 'response.output_item.done', response_id: id, item: { type: 'function_call', status: 'completed', call_id: 'call_1', name: 'weather', arguments: '{"city":"Paris"}' } })
        ws.emit({ type: 'response.done', response: { id, status: 'completed', output: [], usage: { input_tokens: 10, output_tokens: 2, total_tokens: 12 } } })
        return
      }
      const text = o.reply ?? 'It is sunny.'
      ws.emit({ type: 'response.content_part.added', response_id: id, part: { type: 'audio' } })
      ws.emit({ type: 'response.output_audio_transcript.delta', response_id: id, item_id: 'i1', content_index: 0, delta: text.slice(0, 5) })
      ws.emit({ type: 'response.output_audio.delta', response_id: id, delta: b64(0.1) })
      ws.emit({ type: 'response.output_audio_transcript.delta', response_id: id, item_id: 'i1', content_index: 0, delta: text.slice(5) })
      ws.emit({ type: 'response.output_audio.delta', response_id: id, delta: b64(0.1) })
      ws.emit({ type: 'response.output_audio.done', response_id: id })
      ws.emit({ type: 'response.done', response: { id, status: 'completed', output: [{ type: 'message', role: 'assistant', content: [{ type: 'output_audio', transcript: text }] }], usage: { input_tokens: 30, output_tokens: 20, total_tokens: 50 } } })
    })
  }
}

async function until(s: BidiSession, stop: (e: VoiceEvent) => boolean): Promise<VoiceEvent[]> {
  const out: VoiceEvent[] = []
  for (;;) {
    const e = await s.next()
    out.push(e)
    if (stop(e) || e.type === 'closed') return out
  }
}

test('openai-realtime: connects with the key, configures the session, replays history', async () => {
  const server = new FakeServer()
  const m = new OpenAIRealtimeModel({ model: 'gpt-realtime-mini', apiKey: 'sk-test', voice: 'marin', connect: server.connect })
  const s = new BidiSession({ model: m, system: 'Be brief.', tools: [weather], messages: [
    { role: 'user', content: [{ type: 'text', text: 'my name is Ada' }] },
    { role: 'assistant', content: [{ type: 'text', text: 'hi Ada' }] },
    { role: 'assistant', content: [{ type: 'tool_use', id: 'call_0123456789012345678901234567890123', name: 'weather', input: { city: 'Rome' } }] },
    { role: 'user', content: [{ type: 'tool_result', id: 'call_0123456789012345678901234567890123', text: '18C', isError: false }] },
  ] })
  await s.start()
  assert.equal(server.urls[0], 'wss://api.openai.com/v1/realtime?model=gpt-realtime-mini')
  assert.equal(server.headers[0].Authorization, 'Bearer sk-test')
  assert.ok(server.protocols[0].includes('openai-insecure-api-key.sk-test'), 'the browser path carries the key as a subprotocol')
  const [update, ...items] = server.ws.sent
  assert.equal(update.type, 'session.update')
  assert.equal(update.session.instructions, 'Be brief.')
  assert.deepEqual(update.session.audio.input.format, { type: 'audio/pcm', rate: 24000 })
  assert.equal(update.session.audio.input.turn_detection.type, 'server_vad')
  assert.deepEqual(update.session.audio.input.transcription, { model: 'gpt-4o-mini-transcribe' })
  assert.equal(update.session.audio.output.voice, 'marin')
  assert.deepEqual(update.session.tools, [{ type: 'function', name: 'weather', description: 'Weather for a city.', parameters: weather.schema }])
  assert.deepEqual(items.map((i) => i.item.type), ['message', 'message', 'function_call', 'function_call_output'])
  assert.deepEqual(items[0].item.content, [{ type: 'input_text', text: 'my name is Ada' }])
  assert.deepEqual(items[1].item.content, [{ type: 'output_text', text: 'hi Ada' }])
  assert.equal(items[2].item.call_id.length, 32)
  assert.equal(items[3].item.call_id, items[2].item.call_id)
  assert.equal((await s.next()).type, 'started')
  await s.stop()
  assert.equal(server.ws.closed, true)
})

test('openai-realtime: say() → item + response.create → transcript, audio, usage, done', async () => {
  const server = new FakeServer()
  speakingServer(server)
  const s = new BidiSession({ model: new OpenAIRealtimeModel({ model: 'm', apiKey: 'k', connect: server.connect }) })
  await s.start()
  await s.say('weather?')
  const es = await until(s, (e) => e.type === 'done')
  const sent = server.ws.sent.slice(1)
  assert.deepEqual(sent.map((e) => e.type), ['conversation.item.create', 'response.create'])
  assert.deepEqual(sent[0].item.content, [{ type: 'input_text', text: 'weather?' }])
  assert.deepEqual(es.filter((e) => e.type === 'transcript').map((e: any) => [e.role, e.text]), [['assistant', 'It is sunny.']])
  assert.equal(es.filter((e) => e.type === 'audio').length, 2)
  assert.deepEqual(es.find((e) => e.type === 'usage'), { type: 'usage', input: 30, output: 20 })
  await s.stop()
})

test('openai-realtime: a function call runs the tool, sends its output, then asks for the answer', async () => {
  const server = new FakeServer()
  speakingServer(server, { toolFirst: true, reply: '18C in Paris.' })
  const calls: any[] = []
  const s = new BidiSession({
    model: new OpenAIRealtimeModel({ model: 'm', apiKey: 'k', connect: server.connect }),
    tools: [weather],
    callTool: async (name, input) => (calls.push([name, input]), { text: '18C in Paris', isError: false }),
  })
  await s.start()
  await s.say('weather in Paris')
  const es = await until(s, (e) => e.type === 'transcript')
  assert.deepEqual(calls, [['weather', { city: 'Paris' }]])
  assert.equal((es.at(-1) as any).text, '18C in Paris.')
  const types = server.ws.types()
  const out = server.ws.sent.find((e) => e.item?.type === 'function_call_output')
  assert.deepEqual([out.item.call_id, out.item.output], ['call_1', '18C in Paris'])
  // response.create after the output, and only one per step
  assert.deepEqual(types.filter((t) => t === 'response.create').length, 2)
  assert.ok(types.lastIndexOf('response.create') > types.indexOf('conversation.item.create', 2))
  await s.stop()
})

test('openai-realtime: arguments that are not a JSON object run no tool; the model is told and may call again', async () => {
  for (const args of ['{"city": "Par', '["Paris"]', 'null']) {
    const server = new FakeServer()
    server.onClient = (e, ws) => {
      if (e.type !== 'response.create' || ws.types().filter((t) => t === 'response.create').length > 1) return
      queueMicrotask(() => {
        ws.emit({ type: 'response.created', response: { id: 'r1' } })
        ws.emit({ type: 'response.output_item.done', response_id: 'r1', item: { type: 'function_call', status: 'completed', call_id: 'call_1', name: 'weather', arguments: args } })
        ws.emit({ type: 'response.done', response: { id: 'r1', status: 'completed', output: [] } })
      })
    }
    let called = 0
    // every parameter optional: run with {}, it would act on arguments nobody sent
    const optional: ToolSpec = { ...weather, schema: { type: 'object', properties: { city: { type: 'string' } }, additionalProperties: false } }
    const s = new BidiSession({ model: new OpenAIRealtimeModel({ model: 'm', apiKey: 'k', connect: server.connect }), tools: [optional], callTool: async () => (called++, { text: 'x', isError: false }) })
    await s.start()
    await s.say('weather')
    const es = await until(s, (e) => e.type === 'toolResult')
    const r = es.at(-1) as any
    assert.deepEqual([r.ok, called], [false, 0], args)
    assert.match(r.output, /arguments for weather were not valid JSON, so the call did not run/)
    for (let i = 0; i < 200 && !server.ws.sent.some((e) => e.item?.type === 'function_call_output'); i++) await new Promise((r) => setTimeout(r, 2))
    assert.match(server.ws.sent.find((e) => e.item?.type === 'function_call_output').item.output, /not valid JSON/)
    const call = s.history().flatMap((m) => m.content).find((b) => b.type === 'tool_use') as any
    assert.deepEqual(call.input, {})
    await s.stop()
  }
})

test('openai-realtime: mic audio is appended; server VAD and transcription make a user turn', async () => {
  const server = new FakeServer()
  const s = new BidiSession({ model: new OpenAIRealtimeModel({ model: 'm', apiKey: 'k', connect: server.connect }) })
  await s.start()
  await s.send({ type: 'audio', audio: tone(300, 0.1, 24000) })
  const append = server.ws.sent.at(-1)
  assert.equal(append.type, 'input_audio_buffer.append')
  assert.equal(append.audio, b64(0.1))
  server.ws.emit({ type: 'input_audio_buffer.speech_started', item_id: 'u1' })
  server.ws.emit({ type: 'input_audio_buffer.committed', item_id: 'u1' })
  server.ws.emit({ type: 'conversation.item.input_audio_transcription.delta', item_id: 'u1', delta: 'what time ' })
  server.ws.emit({ type: 'conversation.item.input_audio_transcription.delta', item_id: 'u1', delta: 'is it' })
  server.ws.emit({ type: 'conversation.item.input_audio_transcription.completed', item_id: 'u1', transcript: 'what time is it' })
  const es = await until(s, (e) => e.type === 'transcript')
  assert.deepEqual(es.at(-1), { type: 'transcript', role: 'user', text: 'what time is it' })
  assert.ok(!server.ws.types().includes('response.create'), 'server VAD creates the response itself')
  await s.stop()
})

test('openai-realtime: speech while the reply is still playing is a barge-in', async () => {
  let now = 1000
  const server = new FakeServer()
  const s = new BidiSession({ model: new OpenAIRealtimeModel({ model: 'm', apiKey: 'k', connect: server.connect, now: () => now }) })
  await s.start()
  server.ws.emit({ type: 'response.created', response: { id: 'r1' } })
  server.ws.emit({ type: 'response.output_audio.delta', response_id: 'r1', delta: b64(2) })
  server.ws.emit({ type: 'response.done', response: { id: 'r1', status: 'completed', output: [] } })
  now += 500 // 1.5 s of the reply are still queued in the speaker
  server.ws.emit({ type: 'input_audio_buffer.speech_started', item_id: 'u2' })
  const es = await until(s, (e) => e.type === 'bargeIn')
  assert.equal(es.at(-1)!.type, 'bargeIn')
  // after the audio would have finished, speech is just speech
  server.ws.emit({ type: 'response.created', response: { id: 'r2' } })
  server.ws.emit({ type: 'response.output_audio.delta', response_id: 'r2', delta: b64(0.2) })
  now += 5000
  server.ws.emit({ type: 'input_audio_buffer.speech_started', item_id: 'u3' })
  server.ws.emit({ type: 'response.done', response: { id: 'r2', status: 'completed', output: [] } })
  const rest = await until(s, (e) => e.type === 'done')
  assert.ok(!rest.some((e) => e.type === 'bargeIn'))
  await s.stop()
})

test('openai-realtime: interrupt() cancels the response and clears output', async () => {
  const server = new FakeServer()
  const s = new BidiSession({ model: new OpenAIRealtimeModel({ model: 'm', apiKey: 'k', connect: server.connect }) })
  await s.start()
  server.ws.emit({ type: 'response.created', response: { id: 'r1' } })
  await until(s, (e) => e.type === 'started')
  await new Promise((r) => setTimeout(r, 1))
  await s.interrupt()
  assert.deepEqual(server.ws.types().slice(-2), ['response.cancel', 'output_audio_buffer.clear'])
  await s.stop()
})

test('openai-realtime: a second message waits for the running response', async () => {
  const server = new FakeServer()
  const s = new BidiSession({ model: new OpenAIRealtimeModel({ model: 'm', apiKey: 'k', connect: server.connect }) })
  await s.start()
  await s.say('one')
  server.ws.emit({ type: 'response.created', response: { id: 'r1' } })
  await new Promise((r) => setTimeout(r, 1))
  await s.say('two')
  assert.equal(server.ws.types().filter((t) => t === 'response.create').length, 1)
  server.ws.emit({ type: 'response.done', response: { id: 'r1', status: 'completed', output: [] } })
  assert.equal(server.ws.types().filter((t) => t === 'response.create').length, 2)
  await s.stop()
})

test('openai-realtime: a server error ends the session with its message', async () => {
  const server = new FakeServer()
  const s = new BidiSession({ model: new OpenAIRealtimeModel({ model: 'm', apiKey: 'bad', connect: server.connect }) })
  await s.start()
  server.ws.emit({ type: 'error', error: { code: 'invalid_api_key', message: 'Incorrect API key provided' } })
  await assert.rejects(until(s, () => false), /openai-realtime: Incorrect API key provided/)
})

test('openai-realtime: an expired session restarts with the conversation replayed', async () => {
  const server = new FakeServer()
  speakingServer(server, { reply: 'Hello Ada.' })
  const s = new BidiSession({ model: new OpenAIRealtimeModel({ model: 'm', apiKey: 'k', connect: server.connect }) })
  await s.start()
  await s.say('I am Ada')
  await until(s, (e) => e.type === 'done')
  server.ws.emit({ type: 'error', error: { code: 'session_expired', message: 'Your session hit the maximum duration of 60 minutes.' } })
  const es = await until(s, (e) => e.type === 'restart')
  assert.deepEqual(es.at(-1), { type: 'restart', reason: 'timeout', interrupted: false })
  assert.equal(server.conns.length, 2)
  const replay = server.ws.sent.filter((e) => e.type === 'conversation.item.create').map((e) => [e.item.role, e.item.content[0].text])
  assert.deepEqual(replay.slice(0, 2), [['user', 'I am Ada'], ['assistant', 'Hello Ada.']])
  assert.equal(replay[2][0], 'system')
  assert.match(replay[2][1], /re-established/)
  await s.stop()
})

test('openai-realtime: the proactive restart is 45 min, and turn detection must stay on', () => {
  const m = new OpenAIRealtimeModel({ model: 'm', apiKey: 'k' })
  assert.equal(m.connection().restartAfterS, 2700)
  const off = new OpenAIRealtimeModel({ model: 'm', apiKey: 'k', session: { audio: { input: { turn_detection: { create_response: false } } } } })
  assert.throws(() => off.sessionConfig({ system: '', tools: [], messages: [] }), /needs turn detection/)
})

test('openai-realtime: model names and keys come from the environment', () => {
  const env: Record<string, string> = { OPENAI_API_KEY: 'sk-x' }
  const m = voiceModels((n) => env[n])('openai-realtime:gpt-realtime-mini')!
  assert.equal(m.modelId, 'gpt-realtime-mini')
  assert.throws(() => voiceModels(() => undefined)('openai-realtime:x'), /needs OPENAI_API_KEY/)
  assert.equal(voiceModels(() => undefined)('mock'), undefined)
})

test('on Cloudflare Workers the socket is a fetch with Upgrade, the key in Authorization, never in a subprotocol', async () => {
  const { defaultConnect } = await import('../src/openai-realtime.ts')
  const g = globalThis as any
  const saved = { fetch: g.fetch, nav: Object.getOwnPropertyDescriptor(g, 'navigator') }
  let seen: any
  const fake = { accepted: false, accept() { this.accepted = true }, send() {}, close() {}, addEventListener() {} }
  Object.defineProperty(g, 'navigator', { value: { userAgent: 'Cloudflare-Workers' }, configurable: true })
  g.fetch = async (url: string, init: any) => ((seen = { url, headers: init.headers }), { status: 101, webSocket: fake })
  try {
    const ws: any = await defaultConnect('wss://api.openai.com/v1/realtime?model=m', { headers: { Authorization: 'Bearer sk-test' }, protocols: ['realtime', 'openai-insecure-api-key.sk-test'] })
    assert.equal(ws, fake); assert.ok(fake.accepted)
    assert.equal(seen.url, 'https://api.openai.com/v1/realtime?model=m')
    assert.equal(seen.headers.Upgrade, 'websocket'); assert.equal(seen.headers.Authorization, 'Bearer sk-test')
    assert.ok(!JSON.stringify(seen.headers).includes('insecure'))
    g.fetch = async () => ({ status: 401 })
    await assert.rejects(defaultConnect('wss://x/v1/realtime', { headers: {}, protocols: [] }), /HTTP 401 \(the key was refused\)/)
  } finally {
    g.fetch = saved.fetch
    if (saved.nav) Object.defineProperty(g, 'navigator', saved.nav); else delete g.navigator
  }
})

test('openai-realtime: a picture is an input_image item that asks for no reply; the next say() gets one about it', async () => {
  const server = new FakeServer()
  speakingServer(server, { reply: 'A red square.' })
  const s = new BidiSession({ model: new OpenAIRealtimeModel({ model: 'gpt-realtime-2.1', apiKey: 'k', connect: server.connect }) })
  await s.start()
  await s.send({ type: 'image', mediaType: 'image/png', data: 'iVBORw0KGgo=' })
  // a picture alone starts no response
  assert.deepEqual(server.ws.sent.slice(1).map((e) => e.type), ['conversation.item.create'])
  const pic = server.ws.sent[1].item
  assert.equal(pic.type, 'message')
  assert.equal(pic.role, 'user')
  assert.ok(pic.id.length <= 32)
  assert.deepEqual(pic.content, [{ type: 'input_image', image_url: 'data:image/png;base64,iVBORw0KGgo=' }])
  await s.say('what is in the picture?')
  const es = await until(s, (e) => e.type === 'done')
  assert.deepEqual(server.ws.sent.slice(1).map((e) => e.type), ['conversation.item.create', 'conversation.item.create', 'response.create'])
  assert.deepEqual(es.filter((e) => e.type === 'transcript').map((e: any) => e.text), ['A red square.'])
  // pictures are not history: a restart would not replay them
  assert.deepEqual(s.history().map((m) => m.content.map((b: any) => b.text)), [['what is in the picture?'], ['A red square.']])
  await s.stop()
})

test('openai-realtime: a GIF is refused before it is sent (the API answers it with an error that ends the call); WebP goes', async () => {
  const server = new FakeServer()
  speakingServer(server, { reply: 'Still here.' })
  const s = new BidiSession({ model: new OpenAIRealtimeModel({ model: 'gpt-realtime-2.1', apiKey: 'k', connect: server.connect }) })
  await s.start()
  await assert.rejects(s.send({ type: 'image', mediaType: 'image/gif', data: 'R0lGODlhAQABAAAAACw=' }), /^Error: openai-realtime takes PNG, JPEG and WebP pictures, not image\/gif$/)
  assert.deepEqual(server.ws.sent.map((e) => e.type), ['session.update'], 'nothing went to the API')
  await s.send({ type: 'image', mediaType: 'image/webp', data: 'UklGRg==' })
  assert.equal(server.ws.sent.at(-1).item.content[0].image_url, 'data:image/webp;base64,UklGRg==')
  await s.say('still there?')
  const es = await until(s, (e) => e.type === 'done')
  assert.deepEqual(es.filter((e) => e.type === 'transcript').map((e: any) => e.text), ['Still here.'])
  await s.stop()
})

test('openai-realtime: a picture on a server\'s voice socket is an input_image item, and the typed question after it asks for the reply', async () => {
  const { compile } = await import('../src/compiler.ts')
  const { createHandler } = await import('../src/serve.ts')
  const { listen } = await import('../src/serve-node.ts')
  const server = new FakeServer()
  speakingServer(server, { reply: 'A red square.' })
  const src = `voice agent Eyes { model: "openai-realtime:gpt-realtime-2.1" }\nserver Look grants [net.listen, model] {\n ws "/talk" = Eyes\n}`
  const h = createHandler({
    wasm: new WebAssembly.Module(compile(src, 'app.tin').wasm as BufferSource),
    log: () => {},
    voiceModels: () => (name) => (name.startsWith('openai-realtime:') ? new OpenAIRealtimeModel({ model: name.slice('openai-realtime:'.length), apiKey: 'k', connect: server.connect }) : undefined),
  })
  const { server: http, port } = await listen(() => h, 0)
  const png = Buffer.from('89504e470d0a1a0a0000000d4948445200000001000000010802000000907753de0000000c4944415478da63b8212d0d0002dd010fcdb217be0000000049454e44ae426082', 'hex').toString('base64')
  try {
    const events = await new Promise<any[]>((resolve, reject) => {
      const ws = new WebSocket(`ws://127.0.0.1:${port}/talk`)
      const got: any[] = []
      const timer = setTimeout(() => (ws.close(), reject(new Error(JSON.stringify(got)))), 15000)
      ws.onopen = () => {
        ws.send(JSON.stringify({ type: 'image', url: `data:image/png;base64,${png}` }))
        ws.send(JSON.stringify({ type: 'text', text: 'what is in the picture?' }))
        ws.send(JSON.stringify({ type: 'end' }))
      }
      ws.onmessage = (m) => void (typeof m.data === 'string' && got.push(JSON.parse(m.data)))
      ws.onclose = () => (clearTimeout(timer), resolve(got))
    })
    // what the API got: the session, the picture as an input_image item (no reply asked for), the words, then a reply
    assert.deepEqual(server.ws.sent.map((e) => e.type), ['session.update', 'conversation.item.create', 'conversation.item.create', 'response.create'])
    const [pic, words] = [server.ws.sent[1].item, server.ws.sent[2].item]
    assert.deepEqual([pic.type, pic.role, pic.content], ['message', 'user', [{ type: 'input_image', image_url: `data:image/png;base64,${png}` }]])
    assert.deepEqual(words.content, [{ type: 'input_text', text: 'what is in the picture?' }])
    // what the client got
    assert.deepEqual(events.find((e) => e.type === 'seen'), { type: 'seen', mediaType: 'image/png', bytes: 69 })
    assert.deepEqual(events.filter((e) => e.type === 'transcript').map((e) => e.text), ['A red square.'])
    assert.equal(events.at(-1).type, 'done', JSON.stringify(events))
    assert.equal(events.at(-1).transcript, 'user: what is in the picture?\nassistant: A red square.')
  } finally {
    http.close()
  }
})

test('openai-realtime: effort is session.reasoning.effort; a word the API refuses (max) fails before connecting', async () => {
  const server = new FakeServer()
  const s = new BidiSession({ model: new OpenAIRealtimeModel({ model: 'gpt-realtime-2.1', apiKey: 'k', connect: server.connect }), effort: 'high' })
  await s.start()
  assert.deepEqual(server.ws.sent[0].session.reasoning, { effort: 'high' })
  await s.stop()
  const none = new FakeServer()
  const plain = new BidiSession({ model: new OpenAIRealtimeModel({ model: 'gpt-realtime-2.1', apiKey: 'k', connect: none.connect }) })
  await plain.start()
  assert.equal(none.ws.sent[0].session.reasoning, undefined)
  await plain.stop()
  const bad = new FakeServer()
  const max = new BidiSession({ model: new OpenAIRealtimeModel({ model: 'gpt-realtime-2.1', apiKey: 'k', connect: bad.connect }), effort: 'max' })
  await assert.rejects(max.start(), /openai-realtime has effort minimal, low, medium, high, xhigh, not max/)
  assert.equal(bad.conns.length, 0)
})

test('openai-realtime: a guarded tool on a server\'s voice socket waits for the client\'s yes; the model gets no result and asks for no reply meanwhile', async () => {
  const { compile } = await import('../src/compiler.ts')
  const { createHandler } = await import('../src/serve.ts')
  const { listen } = await import('../src/serve-node.ts')
  const server = new FakeServer()
  speakingServer(server, { toolFirst: true })
  const src = `/// Weather for a city.\nguarded tool fn weather(city: string): string => "18C in {city}"\nvoice agent Desk { model: "openai-realtime:gpt-realtime-2.1"\n tools: [weather] }\nserver S grants [net.listen, model] {\n ws "/talk" = Desk\n}`
  const h = createHandler({
    wasm: new WebAssembly.Module(compile(src, 'app.tin').wasm as BufferSource),
    log: () => {},
    voiceModels: () => (name) => (name.startsWith('openai-realtime:') ? new OpenAIRealtimeModel({ model: name.slice('openai-realtime:'.length), apiKey: 'k', connect: server.connect }) : undefined),
  })
  const { server: http, port } = await listen(() => h, 0)
  try {
    let whileAsked: string[] = []
    const events = await new Promise<any[]>((resolve, reject) => {
      const ws = new WebSocket(`ws://127.0.0.1:${port}/talk`)
      const got: any[] = []
      const timer = setTimeout(() => (ws.close(), reject(new Error(JSON.stringify(got)))), 15000)
      ws.onopen = () => ws.send(JSON.stringify({ type: 'text', text: 'weather in Paris?' }))
      ws.onmessage = (m) => {
        if (typeof m.data !== 'string') return
        const e = JSON.parse(m.data)
        got.push(e)
        if (e.type === 'approve') setTimeout(() => {
          // a person takes their time: the API has had the call, and nothing since
          whileAsked = server.ws.types()
          ws.send(JSON.stringify({ type: 'approve', id: e.id, ok: true }))
        }, 400)
        if (e.type === 'transcript' && e.role === 'assistant') ws.send(JSON.stringify({ type: 'end' }))
      }
      ws.onclose = () => (clearTimeout(timer), resolve(got))
    })
    assert.deepEqual(whileAsked, ['session.update', 'conversation.item.create', 'response.create'])
    assert.deepEqual(server.ws.types(), ['session.update', 'conversation.item.create', 'response.create', 'conversation.item.create', 'response.create'])
    assert.deepEqual(server.ws.sent[3].item, { id: server.ws.sent[3].item.id, type: 'function_call_output', call_id: 'call_1', output: '18C in Paris' })
    assert.deepEqual(events.filter((e) => ['tool', 'approve', 'tool_result'].includes(e.type)).map((e) => e.type), ['tool', 'approve', 'tool_result'])
    assert.deepEqual(events.find((e) => e.type === 'approve'), { type: 'approve', id: 'a1', tool: 'weather', input: { city: 'Paris' } })
    assert.equal(events.at(-1).type, 'done', JSON.stringify(events))
    assert.match(events.at(-1).transcript, /assistant: It is sunny\./)
  } finally {
    http.close()
  }
})
