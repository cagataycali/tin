// Talking agents: the session loop (src/bidi.ts) against the offline mock voice model
// (src/bidi-mock.ts). No test touches the network or a sound device.

import { test } from 'node:test'
import assert from 'node:assert/strict'
import { BidiSession, chunks, concatPcm, decodeWav, encodeWav, resample, rms, silence, tone } from '../src/bidi.ts'
import type { BidiEvent, BidiInput, BidiModel, Clock, StartOptions, VoiceEvent } from '../src/bidi.ts'
import { MockVoiceModel } from '../src/bidi-mock.ts'
import type { ToolSpec } from '../src/models.ts'

const weather: ToolSpec = { name: 'weather', description: 'Weather for a city.', schema: { type: 'object', properties: { city: { type: 'string' } }, required: ['city'], additionalProperties: false } }
const time: ToolSpec = { name: 'time', description: 'Time in a city.', schema: { type: 'object', properties: { city: { type: 'string' } }, required: ['city'], additionalProperties: false } }

/** Events until `stop` matches one (inclusive). */
async function until(s: BidiSession, stop: (e: VoiceEvent) => boolean, onEach?: (e: VoiceEvent) => void | Promise<void>): Promise<VoiceEvent[]> {
  const out: VoiceEvent[] = []
  for (;;) {
    const e = await s.next()
    out.push(e)
    await onEach?.(e)
    if (stop(e) || e.type === 'closed') return out
  }
}
const kinds = (es: VoiceEvent[]) => es.map((e) => e.type)

test('bidi: say() gets a transcript, audio and done; history records both sides', async () => {
  const s = new BidiSession({ model: new MockVoiceModel(), system: 'be brief' })
  await s.start()
  await s.say('hello there')
  const es = await until(s, (e) => e.type === 'done')
  assert.equal(es[0].type, 'started')
  const tr = es.find((e) => e.type === 'transcript') as any
  assert.deepEqual([tr.role, tr.text], ['assistant', 'mock: hello there'])
  const audio = es.filter((e) => e.type === 'audio') as any[]
  const secs = audio.reduce((n, a) => n + a.audio.samples.length / a.audio.rate, 0)
  assert.ok(Math.abs(secs - 'mock: hello there'.length * 0.06) < 0.11, `audio ${secs}s`)
  assert.ok(es.some((e) => e.type === 'usage'))
  assert.deepEqual(s.history(), [
    { role: 'user', content: [{ type: 'text', text: 'hello there' }] },
    { role: 'assistant', content: [{ type: 'text', text: 'mock: hello there' }] },
  ])
  await s.stop()
  assert.deepEqual(await s.next(), { type: 'closed', reason: 'stopped' })
  assert.deepEqual(await s.next(), { type: 'closed', reason: 'stopped' })
})

test('bidi: tools run mid-conversation, concurrently, and their results go back together', async () => {
  const model = new MockVoiceModel()
  let running = 0
  let most = 0
  const s = new BidiSession({
    model,
    tools: [weather, time],
    callTool: async (name, input) => {
      running++
      most = Math.max(most, running)
      await new Promise((r) => setTimeout(r, 10))
      running--
      return { text: name === 'weather' ? `18C in ${input.city}` : `09:00 in ${input.city}`, isError: false }
    },
  })
  await s.start()
  await s.say("weather in 'Paris' and time in 'Rome'")
  const es = await until(s, (e) => e.type === 'transcript' && e.role === 'assistant')
  const uses = es.filter((e) => e.type === 'toolUse') as any[]
  assert.deepEqual(uses.map((u) => [u.name, u.input]), [['weather', '{"city":"Paris"}'], ['time', '{"city":"Rome"}']])
  assert.equal(most, 2, 'both tools ran at the same time')
  assert.deepEqual(es.filter((e) => e.type === 'toolResult').map((e: any) => [e.name, e.ok]), [['weather', true], ['time', true]])
  const tr = es[es.length - 1] as any
  assert.equal(tr.text, 'mock: 18C in Paris; 09:00 in Rome')
  const results = model.sent.filter((x) => x.type === 'tool_results') as any[]
  assert.equal(results.length, 1, 'one message with both results')
  assert.equal(results[0].results.length, 2)
  // history: the dispatch placeholder is kept but never replayed; the real pair is
  assert.ok(s.messages.some((m) => m.bidi?.kind === 'tool_dispatch'))
  assert.ok(s.history().some((m) => m.content.some((b) => b.type === 'tool_result' && b.text === '18C in Paris')))
  assert.ok(!s.history().some((m) => m.content.some((b) => b.type === 'tool_result' && b.text.startsWith('Tool call started'))))
  await s.stop()
})

/** A model that emits whatever the test scripts, after start. */
class Scripted implements BidiModel {
  modelId = 'scripted'
  sent: BidiInput[] = []
  starts: StartOptions[] = []
  private q: (BidiEvent | Error | null)[] = []
  private wake?: () => void
  script: (BidiEvent | Error)[]
  constructor(script: (BidiEvent | Error)[]) {
    this.script = script
  }
  audio() {
    return { input: { rate: 24000, channels: 1 as const, format: 'pcm' as const }, output: { rate: 24000, channels: 1 as const, format: 'pcm' as const } }
  }
  connection() {
    return {}
  }
  emit(e: BidiEvent | Error | null) {
    this.q.push(e)
    this.wake?.()
  }
  async start(o: StartOptions) {
    this.starts.push(o)
    for (const e of this.script) this.emit(e)
  }
  async send(i: BidiInput) {
    this.sent.push(i)
  }
  async stop() {
    this.emit(null)
  }
  async *receive() {
    for (;;) {
      while (!this.q.length) await new Promise<void>((r) => (this.wake = r))
      const e = this.q.shift()!
      if (e === null) return
      if (e instanceof Error) throw e
      yield e
    }
  }
}

test('bidi: a tool the agent was not given never runs, even when the model names it', async () => {
  const model = new Scripted([{ type: 'tool_use_blocks', toolUses: [{ id: 't1', name: 'deleteEverything', input: {} }] }])
  let called = false
  const s = new BidiSession({ model, tools: [weather], callTool: async () => ((called = true), { text: 'x', isError: false }) })
  await s.start()
  const es = await until(s, (e) => e.type === 'toolResult')
  const r = es[es.length - 1] as any
  assert.equal(r.ok, false)
  assert.match(r.output, /unknown tool deleteEverything.*weather/)
  assert.equal(called, false)
  await new Promise((r) => setTimeout(r, 5))
  assert.equal((model.sent[0] as any).results[0].isError, true)
  await s.stop()
})

test('bidi: a failing tool is a failed result the model sees, not a crash', async () => {
  const model = new Scripted([{ type: 'tool_use_blocks', toolUses: [{ id: 't1', name: 'weather', input: { city: 'x' } }] }])
  const s = new BidiSession({ model, tools: [weather], callTool: async () => { throw new Error('boom') } })
  await s.start()
  const es = await until(s, (e) => e.type === 'toolResult')
  assert.deepEqual([(es.at(-1) as any).ok, (es.at(-1) as any).output], [false, 'Error: boom'])
  await s.stop()
})

test('bidi: speech then quiet in the input is a user turn with a transcript', async () => {
  const s = new BidiSession({ model: new MockVoiceModel({ hear: () => 'what time is it' }) })
  await s.start()
  for (const c of chunks(concatPcm([silence(0.2), tone(300, 0.5), silence(0.6)]), 100)) await s.send({ type: 'audio', audio: c })
  const es = await until(s, (e) => e.type === 'done')
  const trs = es.filter((e) => e.type === 'transcript') as any[]
  assert.deepEqual(trs.map((t) => [t.role, t.text]), [['user', 'what time is it'], ['assistant', 'mock: what time is it']])
  assert.ok(es.some((e) => e.type === 'partial'))
  await s.stop()
})

test('bidi: talking over the answer is a barge-in and the rest of its audio is dropped', async () => {
  const s = new BidiSession({ model: new MockVoiceModel({ paceMs: 2 }) })
  await s.start()
  const text = 'tell me a long story about the sea and the wind'
  await s.say(text)
  let interrupted = false
  const es = await until(s, (e) => e.type === 'done', async (e) => {
    if (e.type === 'audio' && !interrupted) {
      interrupted = true
      await s.send({ type: 'audio', audio: tone(300, 0.1) })
    }
  })
  assert.ok(es.some((e) => e.type === 'bargeIn'), kinds(es).join(' '))
  const got = es.filter((e) => e.type === 'audio').length
  const full = Math.ceil(('mock: ' + text).length * 0.06 * 10)
  assert.ok(got < full / 2, `${got} of ${full} chunks played`)
  await s.stop()
})

test('bidi: interrupt() cancels the answer from the program side', async () => {
  const s = new BidiSession({ model: new MockVoiceModel({ paceMs: 2 }) })
  await s.start()
  await s.say('a fairly long answer please, with many words in it')
  const es = await until(s, (e) => e.type === 'done', async (e) => {
    if (e.type === 'audio') await s.interrupt()
  })
  assert.ok(es.some((e) => e.type === 'bargeIn'))
  await s.stop()
})

test('bidi: a provider timeout restarts the connection and keeps the conversation', async () => {
  const model = new MockVoiceModel({ limitResponses: 1 })
  const s = new BidiSession({ model, system: 'sys' })
  await s.start()
  await s.say('my name is Ada')
  await until(s, (e) => e.type === 'done')
  const r = await s.next()
  assert.deepEqual(r, { type: 'restart', reason: 'timeout', interrupted: false })
  assert.equal(s.connections, 2)
  assert.equal(model.starts.length, 2)
  assert.deepEqual(model.starts[1].messages, [
    { role: 'user', content: [{ type: 'text', text: 'my name is Ada' }] },
    { role: 'assistant', content: [{ type: 'text', text: 'mock: my name is Ada' }] },
  ])
  assert.equal(model.starts[1].system, 'sys')
  assert.equal((await s.next()).type, 'started')
  await s.say('again')
  const es = await until(s, (e) => e.type === 'transcript')
  assert.equal((es.at(-1) as any).text, 'mock: again')
  await s.stop()
})

test('bidi: with autoRestart off a timeout reaches the program', async () => {
  const s = new BidiSession({ model: new MockVoiceModel({ limitResponses: 1, connection: { autoRestart: false } }) })
  await s.start()
  await s.say('hi')
  await assert.rejects(until(s, () => false), /connection limit/)
})

/** A clock the test advances by hand. */
function fakeClock() {
  let now = 0
  let timers: { at: number; fn: () => void; id: number }[] = []
  let ids = 0
  const clock: Clock = {
    setTimeout: (fn, ms) => (timers.push({ at: now + ms, fn, id: ++ids }), ids),
    clearTimeout: (id) => (timers = timers.filter((t) => t.id !== id)),
  }
  const advance = async (ms: number) => {
    now += ms
    for (;;) {
      const due = timers.filter((t) => t.at <= now).sort((a, b) => a.at - b.at)[0]
      if (!due) break
      timers = timers.filter((t) => t !== due)
      due.fn()
      await new Promise((r) => setTimeout(r, 1))
    }
  }
  return { clock, advance, pending: () => timers.length }
}

test('bidi: the proactive restart warns first, waits for the turn to end, then swaps', async () => {
  const fc = fakeClock()
  const model = new MockVoiceModel({ paceMs: 1 })
  const s = new BidiSession({ model, clock: fc.clock, restartAfterS: 60 })
  await s.start()
  assert.equal((await s.next()).type, 'started')
  await fc.advance(50_000)
  assert.deepEqual(await s.next(), { type: 'warning', secondsLeft: 10 })
  await s.say('a long reply so the turn is still going')
  await until(s, (e) => e.type === 'audio')
  await fc.advance(10_000) // deadline: a reply is still being spoken, so the restart waits
  assert.equal(model.starts.length, 1)
  const es = await until(s, (e) => e.type === 'restart')
  assert.ok(kinds(es).indexOf('done') < kinds(es).indexOf('restart'), kinds(es).join(' '))
  assert.deepEqual(es.at(-1), { type: 'restart', reason: 'scheduled', interrupted: false })
  assert.equal(model.starts.length, 2)
  assert.equal(model.starts[1].messages.length, 2)
  assert.equal(fc.pending(), 2, 'the timer is armed again for the new connection')
  await s.stop()
  assert.equal(fc.pending(), 0)
})

test('bidi: a forced restart after the 10 s turn wait says the turn was interrupted', async () => {
  const fc = fakeClock()
  // a model that starts a response and never finishes it
  const model = new Scripted([{ type: 'response_start', responseId: 'r1' }])
  const s = new BidiSession({ model, clock: fc.clock, restartAfterS: 30 })
  await s.start()
  await new Promise((r) => setTimeout(r, 5))
  await fc.advance(30_000)
  assert.equal(model.starts.length, 1)
  await fc.advance(10_000)
  const es = await until(s, (e) => e.type === 'restart')
  assert.deepEqual(es.at(-1), { type: 'restart', reason: 'scheduled', interrupted: true })
  assert.equal(model.starts.length, 2)
  await s.stop()
})

test('bidi: sends wait while a restart swaps the connection', async () => {
  let release!: () => void
  class Slow extends MockVoiceModel {
    async restart(o: StartOptions) {
      await new Promise<void>((r) => (release = r))
      await super.restart(o)
    }
  }
  const model = new Slow({ limitResponses: 1 })
  const s = new BidiSession({ model })
  await s.start()
  await s.say('one')
  await until(s, (e) => e.type === 'done')
  const restart = s.next()
  await new Promise((r) => setTimeout(r, 5))
  let sent = false
  const p = s.say('two').then(() => (sent = true))
  await new Promise((r) => setTimeout(r, 5))
  assert.equal(sent, false, 'held at the gate')
  release()
  assert.equal((await restart).type, 'restart')
  await p
  assert.equal(sent, true)
  assert.equal(model.starts.length, 2)
  await s.stop()
})

test('bidi: a model whose stream ends closes the session', async () => {
  const model = new Scripted([])
  const s = new BidiSession({ model })
  await s.start()
  model.emit(null)
  assert.deepEqual(await s.next(), { type: 'closed', reason: 'ended' })
})

test('bidi audio: WAV round trip, resampling, RMS', () => {
  const t = tone(440, 0.25, 16000)
  const back = decodeWav(encodeWav(t))
  assert.equal(back.rate, 16000)
  assert.deepEqual([...back.samples.slice(0, 50)], [...t.samples.slice(0, 50)])
  const up = resample(t, 24000)
  assert.equal(up.samples.length, 6000)
  assert.ok(Math.abs(rms(up.samples) - rms(t.samples)) < 0.01)
  assert.equal(rms(silence(0.1).samples), 0)
  assert.throws(() => decodeWav(new Uint8Array(20)), /not a WAV/)
})
