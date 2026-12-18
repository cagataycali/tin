// The Nova Sonic provider (src/nova-sonic.ts) and per-event SigV4 signing (src/aws-event-sign.ts)
// against a scripted two-way stream. No test touches the network.

import { test } from 'node:test'
import assert from 'node:assert/strict'
import { NovaSonicModel } from '../src/nova-sonic.ts'
import type { DuplexStream } from '../src/nova-sonic.ts'
import { eventSigner } from '../src/aws-event-sign.ts'
import { hmacBytes, sha256Hex, signV4 } from '../src/aws-sign.ts'
import { decodeMessage, encodeMessage } from '../src/event-stream.ts'
import { BidiSession, pcmToBase64, tone } from '../src/bidi.ts'
import type { VoiceEvent } from '../src/bidi.ts'
import { voiceModels } from '../src/voice-models.ts'
import type { ToolSpec } from '../src/models.ts'

const creds = { accessKeyId: 'AKIDEXAMPLE', secretAccessKey: 'wJalrXUtnFEMI/K7MDENG+bPxRfiCYEXAMPLEKEY' }
const weather: ToolSpec = { name: 'weather', description: 'Weather for a city.', schema: { type: 'object', properties: { city: { type: 'string' } }, required: ['city'], additionalProperties: false } }

test('sonic signing: only the requested byte range is used, including views on shared memory', async () => {
  for (const backing of [new ArrayBuffer(5), new SharedArrayBuffer(5)]) {
    new Uint8Array(backing).set([0, 97, 98, 99, 0])
    const bytes = new Uint8Array(backing, 1, 3)
    assert.equal(await sha256Hex(bytes), await sha256Hex('abc'))
    assert.deepEqual(await hmacBytes(bytes, 'event'), await hmacBytes('abc', 'event'))
  }
})

test('sonic: an empty audio id gets one stable replacement for the whole clip', async () => {
  const model = new NovaSonicModel({ model: 'm' })
  model.onEvent({ contentStart: { type: 'AUDIO', role: 'ASSISTANT', contentId: '' } })
  model.onEvent({ audioOutput: { content: 'AQA=' } })
  model.onEvent({ contentEnd: { type: 'AUDIO', stopReason: 'END_TURN' } })
  const clip = []
  for await (const e of model.receive()) {
    if (e.type === 'response_stop') break
    if ('contentId' in e) clip.push([e.type, e.contentId])
  }
  const id = clip[0][1]
  assert.ok(id)
  assert.deepEqual(clip, [['audio_start', id], ['audio_delta', id], ['audio_stop', id]])
})

test('sonic signing: the request and each event match the AWS SDK signer (vectors from @smithy/signature-v4)', async () => {
  const url = 'https://bedrock-runtime.us-east-1.amazonaws.com/model/amazon.nova-sonic-v1:0/invoke-with-bidirectional-stream'
  const t0 = new Date('2026-11-16T01:00:00Z')
  const req = await signV4({ method: 'POST', url, headers: { 'content-type': 'application/vnd.amazon.eventstream' }, body: '' }, { ...creds, sessionToken: 'TOKEN' }, { region: 'us-east-1', service: 'bedrock' }, t0, { payloadHash: 'STREAMING-AWS4-HMAC-SHA256-EVENTS' })
  assert.match(req.authorization, /Signature=29641f3d4fbc0995d7b1a3ab1d77e5b15348b00ee3f974bf9dc81f6b10680f1c$/)
  const signer = await eventSigner({ url: url.replace('v1:0', 'v1%3A0'), headers: { 'content-type': 'application/vnd.amazon.eventstream' } }, creds, { region: 'us-east-1', service: 'bedrock' }, t0)
  const inner = encodeMessage({ ':message-type': 'event', ':event-type': 'chunk', ':content-type': 'application/json' }, '{"bytes":"eyJldmVudCI6e319"}')
  const out = decodeMessage(await signer.sign(inner, new Date('2026-11-16T01:00:01.234Z')))
  assert.equal(Buffer.from(out.headers[':chunk-signature'] as Uint8Array).toString('hex'), '0809ba9708bc4fe4dfebc1323cadd8951c95349ab9ee10d3de3fc1213f00f124')
  assert.deepEqual(out.payload, inner)
  // signatures chain: the next one differs even for the same event and time
  const again = decodeMessage(await signer.sign(inner, new Date('2026-11-16T01:00:01.234Z')))
  assert.notDeepEqual(again.headers[':chunk-signature'], out.headers[':chunk-signature'])
  const end = decodeMessage(await signer.end(new Date('2026-11-16T01:00:02Z')))
  assert.equal(end.payload.length, 0)
})

/** A fake Bedrock: decodes what the client writes and lets the test answer with Nova events. */
class FakeSonic {
  sent: any[] = []
  url = ''
  headers: Record<string, string> = {}
  signed = 0
  status = 200
  errorBody = ''
  /** One connection's queue: the session closes an old stream 50 ms after a restart opened the next, so each
   *  connection ends on its own (one shared queue let that late close end the new stream under load) */
  private conn = { chunks: [] as Uint8Array[], done: false, wake: undefined as undefined | (() => void) }
  onEvent?: (e: any) => void
  open = async (url: string, headers: Record<string, string>): Promise<DuplexStream> => {
    this.url = url
    this.headers = headers
    const conn = (this.conn = { chunks: [], done: false, wake: undefined })
    const self = this
    const finish = () => {
      conn.done = true
      conn.wake?.()
    }
    return {
      write: (b) => {
        let m = decodeMessage(b)
        if (m.headers[':chunk-signature']) {
          this.signed++
          if (!m.payload.length) return
          m = decodeMessage(m.payload)
        }
        const ev = JSON.parse(Buffer.from(JSON.parse(new TextDecoder().decode(m.payload)).bytes, 'base64').toString()).event
        this.sent.push(ev)
        this.onEvent?.(ev)
      },
      end: finish,
      close: finish,
      response: Promise.resolve({ status: this.status }),
      body: {
        async *[Symbol.asyncIterator]() {
          if (self.status !== 200) {
            yield new TextEncoder().encode(self.errorBody)
            return
          }
          for (;;) {
            while (conn.chunks.length) yield conn.chunks.shift()!
            if (conn.done) return
            await new Promise<void>((r) => (conn.wake = r))
          }
        },
      },
    }
  }
  /** Ends the current connection from the server side. */
  finish() {
    this.conn.done = true
    this.conn.wake?.()
  }
  emit(event: any) {
    const bytes = Buffer.from(JSON.stringify({ event })).toString('base64')
    this.conn.chunks.push(encodeMessage({ ':message-type': 'event', ':event-type': 'chunk', ':content-type': 'application/json' }, JSON.stringify({ bytes })))
    this.conn.wake?.()
  }
  exception(kind: string, message: string) {
    this.conn.chunks.push(encodeMessage({ ':message-type': 'exception', ':exception-type': kind, ':content-type': 'application/json' }, JSON.stringify({ message })))
    this.conn.wake?.()
  }
  keys() {
    return this.sent.map((e) => Object.keys(e)[0])
  }
  /** A spoken assistant reply the way Nova sends it: speculative text, audio, final text, END_TURN. */
  reply(text: string) {
    this.emit({ completionStart: { completionId: 'c1' } })
    this.emit({ contentStart: { contentId: 't1', type: 'TEXT', role: 'ASSISTANT', additionalModelFields: '{"generationStage":"SPECULATIVE"}' } })
    this.emit({ textOutput: { role: 'ASSISTANT', content: text } })
    this.emit({ contentEnd: { type: 'TEXT', stopReason: 'PARTIAL_TURN' } })
    this.emit({ contentStart: { contentId: 'a1', type: 'AUDIO', role: 'ASSISTANT' } })
    this.emit({ audioOutput: { content: pcmToBase64(tone(300, 0.1, 16000).samples) } })
    this.emit({ audioOutput: { content: pcmToBase64(tone(300, 0.1, 16000).samples) } })
    this.emit({ contentStart: { contentId: 't2', type: 'TEXT', role: 'ASSISTANT', additionalModelFields: '{"generationStage":"FINAL"}' } })
    this.emit({ textOutput: { role: 'ASSISTANT', content: text } })
    this.emit({ contentEnd: { type: 'TEXT', stopReason: 'END_TURN' } })
    this.emit({ usageEvent: { details: { delta: { input: { speechTokens: 5, textTokens: 7 }, output: { speechTokens: 9, textTokens: 3 } } } } })
    this.emit({ contentEnd: { type: 'AUDIO', stopReason: 'END_TURN' } })
    this.emit({ completionEnd: { completionId: 'c1', stopReason: 'END_TURN' } })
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
const tick = () => new Promise((r) => setTimeout(r, 2))
/** Index of the first sent event matching `pred` once `count` events from it on have been sent (waits up to 2 s). */
async function sentWhere(f: FakeSonic, pred: (e: any) => boolean, count: number): Promise<number> {
  for (let n = 0; n < 1000; n++) {
    const i = f.sent.findIndex(pred)
    if (i >= 0 && f.sent.length >= i + count) return i
    await tick()
  }
  throw new Error('timed out waiting for the client to send the event')
}

test('sonic: opens a signed stream and sends session, prompt (voice, tools), system and history', async () => {
  const f = new FakeSonic()
  const m = new NovaSonicModel({ model: 'amazon.nova-sonic-v1:0', credentials: creds, region: 'us-east-1', voice: 'tiffany', open: f.open })
  const s = new BidiSession({ model: m, system: 'Be brief.', tools: [weather], messages: [
    { role: 'assistant', content: [{ type: 'text', text: 'dropped: history starts on a user turn' }] },
    { role: 'user', content: [{ type: 'text', text: 'I am Ada' }] },
    { role: 'assistant', content: [{ type: 'text', text: 'Hi Ada' }] },
  ] })
  await s.start()
  assert.equal(f.url, 'https://bedrock-runtime.us-east-1.amazonaws.com/model/amazon.nova-sonic-v1%3A0/invoke-with-bidirectional-stream')
  assert.match(f.headers.authorization, /^AWS4-HMAC-SHA256 Credential=AKIDEXAMPLE\/\d{8}\/us-east-1\/bedrock\/aws4_request/)
  assert.equal(f.headers['x-amz-content-sha256'], 'STREAMING-AWS4-HMAC-SHA256-EVENTS')
  assert.equal(f.signed, f.sent.length, 'every event is signed')
  assert.deepEqual(f.keys(), ['sessionStart', 'promptStart', 'contentStart', 'textInput', 'contentEnd', 'contentStart', 'textInput', 'contentEnd', 'contentStart', 'textInput', 'contentEnd'])
  const ps = f.sent[1].promptStart
  assert.equal(ps.audioOutputConfiguration.voiceId, 'tiffany')
  assert.equal(ps.audioOutputConfiguration.sampleRateHertz, 16000)
  assert.deepEqual(ps.toolConfiguration.tools[0].toolSpec, { name: 'weather', description: 'Weather for a city.', inputSchema: { json: JSON.stringify(weather.schema) } })
  assert.equal(f.sent[2].contentStart.role, 'SYSTEM')
  assert.equal(f.sent[3].textInput.content, 'Be brief.')
  assert.deepEqual([f.sent[5].contentStart.role, f.sent[5].contentStart.interactive, f.sent[6].textInput.content], ['USER', false, 'I am Ada'])
  assert.equal(f.sent[9].textInput.content, 'Hi Ada')
  await s.stop()
  assert.deepEqual(f.keys().slice(-2), ['promptEnd', 'sessionEnd'])
})

test('sonic: a spoken reply becomes one transcript, audio at 16 kHz, usage and done', async () => {
  const f = new FakeSonic()
  const s = new BidiSession({ model: new NovaSonicModel({ model: 'm', credentials: creds, open: f.open }) })
  await s.start()
  await s.say('hello')
  assert.deepEqual(f.sent.slice(-3).map((e) => Object.keys(e)[0]), ['contentStart', 'textInput', 'contentEnd'])
  assert.equal(f.sent.at(-3).contentStart.interactive, true)
  f.reply('Hello there.')
  const es = await until(s, (e) => e.type === 'done')
  assert.deepEqual(es.filter((e) => e.type === 'transcript').map((e: any) => [e.role, e.text]), [['assistant', 'Hello there.']], 'the FINAL copy is not repeated')
  const audio = es.filter((e) => e.type === 'audio') as any[]
  assert.equal(audio.length, 2)
  assert.equal(audio[0].audio.rate, 16000)
  assert.deepEqual(es.find((e) => e.type === 'usage'), { type: 'usage', input: 12, output: 12 })
  await s.stop()
})

test('sonic: audio input opens one audio content and streams into it; the user transcript arrives', async () => {
  const f = new FakeSonic()
  const s = new BidiSession({ model: new NovaSonicModel({ model: 'm', credentials: creds, open: f.open }) })
  await s.start()
  await s.send({ type: 'audio', audio: tone(300, 0.1, 16000) })
  await s.send({ type: 'audio', audio: tone(300, 0.1, 16000) })
  const audioEvents = f.sent.filter((e) => e.contentStart?.type === 'AUDIO' || e.audioInput)
  assert.deepEqual(audioEvents.map((e) => Object.keys(e)[0]), ['contentStart', 'audioInput', 'audioInput'])
  assert.equal(audioEvents[0].contentStart.audioInputConfiguration.sampleRateHertz, 16000)
  assert.equal(audioEvents[1].audioInput.content, pcmToBase64(tone(300, 0.1, 16000).samples))
  f.emit({ contentStart: { contentId: 'u1', type: 'TEXT', role: 'USER' } })
  f.emit({ textOutput: { role: 'USER', content: 'what is' } })
  f.emit({ textOutput: { role: 'USER', content: 'the time' } })
  f.emit({ contentEnd: { type: 'TEXT', stopReason: 'END_TURN' } })
  f.emit({ contentStart: { contentId: 'a1', type: 'AUDIO', role: 'ASSISTANT' } })
  const es = await until(s, (e) => e.type === 'transcript')
  assert.deepEqual(es.at(-1), { type: 'transcript', role: 'user', text: 'what is the time' }, 'a space is kept between pieces')
  await s.stop()
  assert.ok(f.sent.some((e) => e.contentEnd?.contentName === audioEvents[0].contentStart.contentName), 'the audio content is closed on stop')
})

test('sonic: a tool use runs the tool and the result goes back as a TOOL content', async () => {
  const f = new FakeSonic()
  const s = new BidiSession({ model: new NovaSonicModel({ model: 'm', credentials: creds, open: f.open }), tools: [weather], callTool: async (n, i) => ({ text: `18C in ${i.city}`, isError: false }) })
  await s.start()
  try {
    f.emit({ contentStart: { contentId: 't1', type: 'TOOL', role: 'TOOL' } })
    f.emit({ toolUse: { toolUseId: 'tu1', toolName: 'weather', content: '{"city":"Oslo"}' } })
    f.emit({ contentEnd: { type: 'TOOL', stopReason: 'TOOL_USE' } })
    const es = await until(s, (e) => e.type === 'toolResult')
    assert.deepEqual(es.filter((e) => e.type === 'toolUse').map((e: any) => [e.name, e.input]), [['weather', '{"city":"Oslo"}']])
    // wait for the TOOL content to be written back (a fixed 2 ms tick lost this race about 1 run in 25, and the
    // failed assert then skipped stop(), so the open session's timers kept the test process, and CI, alive for hours)
    const i = await sentWhere(f, (e) => e.contentStart?.type === 'TOOL', 3)
    assert.equal(f.sent[i].contentStart.toolResultInputConfiguration.toolUseId, 'tu1')
    assert.deepEqual(JSON.parse(f.sent[i + 1].toolResult.content), { text: '18C in Oslo' })
    assert.ok(f.sent[i + 2].contentEnd)
  } finally {
    await s.stop()
  }
})

test('sonic: tool content that is not JSON runs no tool; the result says so', async () => {
  const f = new FakeSonic()
  let called = 0
  const s = new BidiSession({ model: new NovaSonicModel({ model: 'm', credentials: creds, open: f.open }), tools: [weather], callTool: async () => (called++, { text: 'x', isError: false }) })
  await s.start()
  try {
    f.emit({ contentStart: { contentId: 't1', type: 'TOOL', role: 'TOOL' } })
    f.emit({ toolUse: { toolUseId: 'tu1', toolName: 'weather', content: '{"city": "Os' } })
    f.emit({ contentEnd: { type: 'TOOL', stopReason: 'TOOL_USE' } })
    const es = await until(s, (e) => e.type === 'toolResult')
    assert.deepEqual([(es.at(-1) as any).ok, called], [false, 0])
    const i = await sentWhere(f, (e) => e.contentStart?.type === 'TOOL', 3)
    assert.match(f.sent[i + 1].toolResult.content, /arguments for weather were not valid JSON, so the call did not run/)
  } finally {
    await s.stop()
  }
})

test('sonic: INTERRUPTED is a barge-in and ends the response', async () => {
  const f = new FakeSonic()
  const s = new BidiSession({ model: new NovaSonicModel({ model: 'm', credentials: creds, open: f.open }) })
  await s.start()
  f.emit({ contentStart: { contentId: 't1', type: 'TEXT', role: 'ASSISTANT', additionalModelFields: '{"generationStage":"SPECULATIVE"}' } })
  f.emit({ textOutput: { role: 'ASSISTANT', content: 'Once upon a' } })
  f.emit({ contentStart: { contentId: 'a1', type: 'AUDIO', role: 'ASSISTANT' } })
  f.emit({ audioOutput: { content: pcmToBase64(tone(300, 0.1, 16000).samples) } })
  f.emit({ textOutput: { role: 'ASSISTANT', content: '{ "interrupted" : true }' } })
  f.emit({ contentEnd: { type: 'TEXT', stopReason: 'INTERRUPTED' } })
  const es = await until(s, (e) => e.type === 'done')
  const k = es.map((e) => e.type)
  assert.ok(k.indexOf('bargeIn') >= 0 && k.indexOf('bargeIn') < k.indexOf('done'), k.join(' '))
  assert.deepEqual(es.filter((e) => e.type === 'transcript').map((e: any) => e.text), ['Once upon a'], 'the interruption marker is not spoken text')
  await s.stop()
})

test('sonic: a model timeout restarts with the history replayed; a result from before goes back as text', async () => {
  const f = new FakeSonic()
  let starts = 0
  const open = async (u: string, h: Record<string, string>) => (starts++, f.open(u, h))
  let release!: () => void
  const gate = new Promise<void>((r) => (release = r))
  const s = new BidiSession({ model: new NovaSonicModel({ model: 'm', credentials: creds, open }), tools: [weather], callTool: async () => (await gate, { text: '18C', isError: false }) })
  await s.start()
  await s.say('I am Ada')
  f.reply('Hi Ada.')
  await until(s, (e) => e.type === 'done')
  f.emit({ toolUse: { toolUseId: 'tu9', toolName: 'weather', content: '{"city":"Rome"}' } })
  await until(s, (e) => e.type === 'toolUse')
  f.exception('ModelTimeoutException', 'Model has timed out in processing the request')
  const es = await until(s, (e) => e.type === 'restart')
  // past the 50 ms after which the session closes the old stream: that close must not end the new one (D36)
  await new Promise((r) => setTimeout(r, 80))
  assert.equal((es.at(-1) as any).reason, 'timeout')
  assert.equal(starts, 2)
  const texts = f.sent.filter((e) => e.textInput).map((e) => e.textInput.content)
  assert.ok(texts.lastIndexOf('I am Ada') > texts.indexOf('I am Ada'), 'history replayed on the new stream')
  release()
  await until(s, (e) => e.type === 'toolResult')
  // the late result goes out as text once it is signed and written: wait for it rather than for two 2 ms ticks
  const late = await sentWhere(f, (e) => /A tool call finished after the connection was re-established/.test(e.textInput?.content ?? ''), 1)
  assert.match(f.sent[late].textInput.content, /A tool call finished after the connection was re-established[\s\S]*Tool: weather[\s\S]*18C/)
  assert.equal(f.sent.filter((e) => e.textInput).at(-1), f.sent[late], 'the late result is the last text sent')
  await s.stop()
})

test('sonic: a refused API key says which credentials to use; other exceptions end the session', async () => {
  const f = new FakeSonic()
  f.status = 403
  f.errorBody = '{"Message":"This operation does not support API Keys"}'
  const s = new BidiSession({ model: new NovaSonicModel({ model: 'm', apiKey: 'k', open: f.open }) })
  await s.start()
  assert.equal(f.headers.authorization, 'Bearer k')
  await assert.rejects(until(s, () => false), /403 Nova Sonic's two-way stream does not accept Bedrock API keys; set AWS_ACCESS_KEY_ID/)
  const g = new FakeSonic()
  const t = new BidiSession({ model: new NovaSonicModel({ model: 'm', credentials: creds, open: g.open }) })
  await t.start()
  g.exception('ValidationException', 'Invalid input request')
  await assert.rejects(until(t, () => false), /bedrock-sonic: ValidationException: Invalid input request/)
})

test('sonic: needs some credentials; the restart deadline is 7 minutes; env picks the region', async () => {
  const m = new NovaSonicModel({ model: 'm', open: new FakeSonic().open })
  await assert.rejects(m.start({ system: '', tools: [], messages: [] }), /needs access keys: set AWS_ACCESS_KEY_ID/)
  assert.equal(m.connection().restartAfterS, 420)
  const env: Record<string, string> = { AWS_REGION: 'eu-north-1', AWS_ACCESS_KEY_ID: 'a', AWS_SECRET_ACCESS_KEY: 'b' }
  const f = new FakeSonic()
  const v = voiceModels((n) => env[n])('bedrock-sonic:amazon.nova-sonic-v1:0') as NovaSonicModel
  ;(v as any).o.open = f.open
  await v.start({ system: '', tools: [], messages: [] })
  assert.match(f.url, /^https:\/\/bedrock-runtime\.eu-north-1\.amazonaws\.com\//)
  await v.stop()
})
