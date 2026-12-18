// The Gemini Live provider (src/gemini-live.ts) against a scripted WebSocket server shaped like
// BidiGenerateContent. Fixtures only: no Gemini key was available, and no test touches the network.

import { test } from 'node:test'
import assert from 'node:assert/strict'
import { GeminiLiveModel } from '../src/gemini-live.ts'
import type { WsLike } from '../src/openai-realtime.ts'
import { BidiSession, pcmToBase64, tone } from '../src/bidi.ts'
import type { VoiceEvent } from '../src/bidi.ts'
import { voiceModels } from '../src/voice-models.ts'
import type { ToolSpec } from '../src/models.ts'

class FakeWs implements WsLike {
  sent: any[] = []
  listeners: Record<string, ((e: any) => void)[]> = {}
  closed = false
  server: FakeGemini
  constructor(server: FakeGemini) {
    this.server = server
  }
  send(d: string) {
    const e = JSON.parse(d)
    this.sent.push(e)
    if (e.setup) queueMicrotask(() => (this.server.refuseResume && e.setup.sessionResumption?.handle ? this.emitClose(1008, 'invalid handle') : this.emit({ setupComplete: {} })))
  }
  close() {
    this.closed = true
    this.emitClose(1000, '')
  }
  addEventListener(t: string, f: (e: any) => void) {
    ;(this.listeners[t] ??= []).push(f)
  }
  /** Gemini sends JSON in binary frames. */
  emit(e: any) {
    for (const f of this.listeners.message ?? []) f({ data: new TextEncoder().encode(JSON.stringify(e)).buffer })
  }
  emitClose(code: number, reason: string) {
    for (const f of this.listeners.close ?? []) f({ code, reason })
  }
}
class FakeGemini {
  conns: FakeWs[] = []
  urls: string[] = []
  refuseResume = false
  connect = async (url: string) => {
    this.urls.push(url)
    const ws = new FakeWs(this)
    this.conns.push(ws)
    return ws
  }
  get ws() {
    return this.conns.at(-1)!
  }
}

const weather: ToolSpec = { name: 'weather', description: 'Weather for a city.', schema: { type: 'object', properties: { city: { type: 'string' } }, required: ['city'], additionalProperties: false } }
const b64 = (s: number, rate = 24000) => pcmToBase64(tone(300, s, rate).samples)

async function until(s: BidiSession, stop: (e: VoiceEvent) => boolean): Promise<VoiceEvent[]> {
  const out: VoiceEvent[] = []
  for (;;) {
    const e = await s.next()
    out.push(e)
    if (stop(e) || e.type === 'closed') return out
  }
}

test('gemini-live: setup carries model, voice, system, tools, transcription; history is seeded once', async () => {
  const g = new FakeGemini()
  const s = new BidiSession({
    model: new GeminiLiveModel({ model: 'gemini-live-2.5-flash-preview', apiKey: 'AIza-test', voice: 'Puck', connect: g.connect }),
    system: 'Be brief.', tools: [weather],
    messages: [{ role: 'user', content: [{ type: 'text', text: 'I am Ada' }] }, { role: 'assistant', content: [{ type: 'text', text: 'Hi Ada' }] }],
  })
  await s.start()
  assert.equal(g.urls[0], 'wss://generativelanguage.googleapis.com/ws/google.ai.generativelanguage.v1beta.GenerativeService.BidiGenerateContent?key=AIza-test')
  const [{ setup }, history] = g.ws.sent
  assert.equal(setup.model, 'models/gemini-live-2.5-flash-preview')
  assert.deepEqual(setup.generationConfig, { responseModalities: ['AUDIO'], speechConfig: { voiceConfig: { prebuiltVoiceConfig: { voiceName: 'Puck' } } } })
  assert.deepEqual(setup.systemInstruction, { parts: [{ text: 'Be brief.' }] })
  assert.deepEqual(setup.tools, [{ functionDeclarations: [{ name: 'weather', description: 'Weather for a city.', parametersJsonSchema: weather.schema }] }])
  assert.deepEqual([setup.inputAudioTranscription, setup.outputAudioTranscription], [{}, {}])
  assert.deepEqual(setup.historyConfig, { initialHistoryInClientContent: true })
  assert.deepEqual(history, { clientContent: { turns: [{ role: 'user', parts: [{ text: 'I am Ada' }] }, { role: 'model', parts: [{ text: 'Hi Ada' }] }], turnComplete: true } })
  assert.equal((await s.next()).type, 'started')
  await s.stop()
})

test('gemini-live: audio in at 16 kHz; transcripts both ways, 24 kHz audio out, usage, done', async () => {
  const g = new FakeGemini()
  const s = new BidiSession({ model: new GeminiLiveModel({ model: 'm', apiKey: 'k', connect: g.connect }) })
  await s.start()
  await s.send({ type: 'audio', audio: tone(300, 0.1, 16000) })
  assert.deepEqual(g.ws.sent.at(-1), { realtimeInput: { audio: { data: b64(0.1, 16000), mimeType: 'audio/pcm;rate=16000' } } })
  g.ws.emit({ serverContent: { inputTranscription: { text: 'what is ' } } })
  g.ws.emit({ serverContent: { inputTranscription: { text: 'the weather' } } })
  g.ws.emit({ serverContent: { modelTurn: { parts: [{ inlineData: { mimeType: 'audio/pcm;rate=24000', data: b64(0.1) } }] } } })
  g.ws.emit({ serverContent: { outputTranscription: { text: 'Sunny ' } } })
  g.ws.emit({ serverContent: { outputTranscription: { text: 'today.' } } })
  g.ws.emit({ serverContent: { generationComplete: true } })
  g.ws.emit({ serverContent: { turnComplete: true }, usageMetadata: { promptTokenCount: 40, responseTokenCount: 12, totalTokenCount: 52 } })
  const es = await until(s, (e) => e.type === 'done')
  assert.deepEqual(es.filter((e) => e.type === 'transcript').map((e: any) => [e.role, e.text]), [['user', 'what is the weather'], ['assistant', 'Sunny today.']])
  const audio = es.filter((e) => e.type === 'audio') as any[]
  assert.deepEqual([audio.length, audio[0].audio.rate], [1, 24000])
  assert.deepEqual(es.find((e) => e.type === 'usage'), { type: 'usage', input: 40, output: 12 })
  await s.stop()
})

test('gemini-live: say() is client content with turnComplete', async () => {
  const g = new FakeGemini()
  const s = new BidiSession({ model: new GeminiLiveModel({ model: 'm', apiKey: 'k', connect: g.connect }) })
  await s.start()
  await s.say('hello')
  assert.deepEqual(g.ws.sent.at(-1), { clientContent: { turns: [{ role: 'user', parts: [{ text: 'hello' }] }], turnComplete: true } })
  await s.stop()
})

test('gemini-live: function calls run the tools and go back as one toolResponse with names', async () => {
  const g = new FakeGemini()
  const s = new BidiSession({ model: new GeminiLiveModel({ model: 'm', apiKey: 'k', connect: g.connect }), tools: [weather], callTool: async (_n, i) => ({ text: `18C in ${i.city}`, isError: false }) })
  await s.start()
  g.ws.emit({ toolCall: { functionCalls: [{ id: 'fc1', name: 'weather', args: { city: 'Lima' } }, { id: 'fc2', name: 'weather', args: { city: 'Quito' } }] } })
  await until(s, (e) => e.type === 'toolResult')
  await until(s, (e) => e.type === 'toolResult')
  await new Promise((r) => setTimeout(r, 2))
  assert.deepEqual(g.ws.sent.at(-1), { toolResponse: { functionResponses: [
    { id: 'fc1', name: 'weather', response: { result: '18C in Lima' } },
    { id: 'fc2', name: 'weather', response: { result: '18C in Quito' } },
  ] } })
  await s.stop()
})

test('gemini-live: interrupted is a barge-in', async () => {
  const g = new FakeGemini()
  const s = new BidiSession({ model: new GeminiLiveModel({ model: 'm', apiKey: 'k', connect: g.connect }) })
  await s.start()
  g.ws.emit({ serverContent: { modelTurn: { parts: [{ inlineData: { mimeType: 'audio/pcm', data: b64(0.1) } }] } } })
  g.ws.emit({ serverContent: { interrupted: true } })
  g.ws.emit({ serverContent: { turnComplete: true } })
  const es = await until(s, (e) => e.type === 'done')
  assert.ok(es.some((e) => e.type === 'bargeIn'))
  await s.stop()
})

test('gemini-live: GoAway restarts by resuming with the latest handle, without replaying history', async () => {
  const g = new FakeGemini()
  const s = new BidiSession({ model: new GeminiLiveModel({ model: 'm', apiKey: 'k', connect: g.connect }), messages: [{ role: 'user', content: [{ type: 'text', text: 'I am Ada' }] }] })
  await s.start()
  g.ws.emit({ sessionResumptionUpdate: { newHandle: 'h-1', resumable: true } })
  g.ws.emit({ sessionResumptionUpdate: { newHandle: 'h-2', resumable: true } })
  g.ws.emit({ goAway: { timeLeft: '10s' } })
  const es = await until(s, (e) => e.type === 'restart')
  assert.equal((es.at(-1) as any).reason, 'timeout')
  assert.equal(g.conns.length, 2)
  assert.deepEqual(g.ws.sent[0].setup.sessionResumption, { handle: 'h-2' })
  assert.equal(g.ws.sent[0].setup.historyConfig, undefined)
  assert.equal(g.ws.sent.length, 1, 'no history replay when resuming')
  await s.stop()
})

test('gemini-live: a refused handle falls back to a fresh session with history', async () => {
  const g = new FakeGemini()
  const s = new BidiSession({ model: new GeminiLiveModel({ model: 'm', apiKey: 'k', connect: g.connect }) })
  await s.start()
  await s.say('I am Ada')
  g.ws.emit({ serverContent: { outputTranscription: { text: 'Hi Ada.' } } })
  g.ws.emit({ serverContent: { turnComplete: true } })
  await until(s, (e) => e.type === 'done')
  g.ws.emit({ sessionResumptionUpdate: { newHandle: 'stale', resumable: true } })
  g.refuseResume = true
  g.ws.emit({ goAway: { timeLeft: '1s' } })
  await until(s, (e) => e.type === 'restart')
  assert.equal(g.conns.length, 3, 'one refused resume, then a fresh connection')
  const fresh = g.ws.sent
  assert.deepEqual(fresh[0].setup.sessionResumption, {})
  assert.deepEqual(fresh[1].clientContent.turns.map((t: any) => [t.role, t.parts[0].text]), [['user', 'I am Ada'], ['model', 'Hi Ada.']])
  await s.stop()
})

test('gemini-live: a setup error is reported; keys come from GEMINI_API_KEY; restart deadline 9 min', async () => {
  const g = new FakeGemini()
  const m = new GeminiLiveModel({ model: 'm', apiKey: 'k', connect: async (u) => {
    const ws = await g.connect(u)
    ws.send = (d: string) => queueMicrotask(() => ws.emit({ error: { message: 'API key not valid' } }))
    return ws
  } })
  await assert.rejects(m.start({ system: '', tools: [], messages: [] }), /gemini-live: API key not valid/)
  assert.equal(new GeminiLiveModel({ model: 'm', apiKey: 'k' }).connection().restartAfterS, 540)
  assert.equal(voiceModels((n) => ({ GEMINI_API_KEY: 'x' } as any)[n])('gemini-live:gemini-live-2.5-flash-preview')!.modelId, 'gemini-live-2.5-flash-preview')
  assert.throws(() => voiceModels(() => undefined)('gemini-live:x'), /needs GEMINI_API_KEY/)
})

test('gemini-live on Vertex AI (GOOGLE_GENAI_USE_VERTEXAI): regional endpoint, express key, project in the model path', () => {
  const env: Record<string, string> = { GOOGLE_GENAI_USE_VERTEXAI: 'true', VERTEX_API_KEY: 'vx', GOOGLE_CLOUD_PROJECT: '42', GOOGLE_CLOUD_LOCATION: 'europe-west4' }
  const m = voiceModels((n) => env[n])('gemini-live:gemini-live-2.5-flash-native-audio') as GeminiLiveModel
  const setup = m.setupMessage({ messages: [], tools: [] } as any).setup
  assert.equal(setup.model, 'projects/42/locations/europe-west4/publishers/google/models/gemini-live-2.5-flash-native-audio')
  assert.equal((m as any).o.url, 'wss://europe-west4-aiplatform.googleapis.com/ws/google.cloud.aiplatform.v1beta1.LlmBidiService/BidiGenerateContent')
  assert.throws(() => voiceModels((n) => ({ ...env, GOOGLE_CLOUD_PROJECT: '' })[n])('gemini-live:x'), /needs VERTEX_API_KEY and GOOGLE_CLOUD_PROJECT/)
})

test('gemini-live: a picture is one frame of realtime video input; effort: is refused by name', async () => {
  const g = new FakeGemini()
  const s = new BidiSession({ model: new GeminiLiveModel({ model: 'm', apiKey: 'k', connect: g.connect }) })
  await s.start()
  await s.send({ type: 'image', mediaType: 'image/jpeg', data: '/9j/4AAQ' })
  assert.deepEqual(g.ws.sent.at(-1), { realtimeInput: { video: { data: '/9j/4AAQ', mimeType: 'image/jpeg' } } })
  await s.stop()
  const e = new FakeGemini()
  const withEffort = new BidiSession({ model: new GeminiLiveModel({ model: 'm', apiKey: 'k', connect: e.connect }), effort: 'low' })
  await assert.rejects(withEffort.start(), /gemini-live takes no effort: here/)
})
