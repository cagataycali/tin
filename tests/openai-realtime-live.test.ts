// LIVE OpenAI Realtime (opt-in, costs money): TIN_LIVE_OPENAI=1 OPENAI_API_KEY=… node --test tests/openai-realtime-live.test.ts
//   TIN_LIVE_OPENAI_ONLY=<substring> runs only matching cases.
//
// The voice-agent provider (src/openai-realtime.ts) against the real API: a text turn answered in audio with a
// transcript, a tool called mid-session, and a macOS `say` recording sent as microphone audio — the spoken reply
// is then written to a WAV and transcribed (gpt-transcribe) to check what it said. Voices and turn detection
// are set through the session config.

import { test } from 'node:test'
import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { existsSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { OpenAIRealtimeModel } from '../src/openai-realtime.ts'
import type { BidiEvent, BidiModel } from '../src/bidi.ts'

const live = process.env.TIN_LIVE_OPENAI === '1' && !!process.env.OPENAI_API_KEY
const only = process.env.TIN_LIVE_OPENAI_ONLY
const liveTest = (name: string, fn: () => Promise<void>) =>
  test(`live realtime: ${name}`, { skip: !live ? 'set TIN_LIVE_OPENAI=1 (costs money)' : only && !name.includes(only) ? 'not selected' : false, timeout: 120_000 }, fn)
const dir = mkdtempSync(join(tmpdir(), 'tin-realtime-'))

/** Everything one response produced: assistant transcript, user transcript, audio samples, tool calls. */
async function turn(m: BidiModel, until: (e: BidiEvent) => boolean = (e) => e.type === 'response_stop') {
  const out = { said: '', heard: '', samples: [] as Int16Array[], tools: [] as { id: string; name: string; input: any }[], events: [] as string[] }
  for await (const e of m.receive()) {
    out.events.push(e.type)
    if (e.type === 'transcript_delta' && e.role === 'assistant') out.said += e.delta
    if (e.type === 'transcript_delta' && e.role === 'user') out.heard += e.delta
    if (e.type === 'audio_delta') out.samples.push(e.audio.samples)
    if (e.type === 'tool_use_blocks') out.tools.push(...e.toolUses)
    if (until(e)) break
  }
  return out
}

function wav(samples: Int16Array[], rate = 24000): Buffer {
  const n = samples.reduce((a, s) => a + s.length, 0)
  const b = Buffer.alloc(44 + n * 2)
  b.write('RIFF', 0); b.writeUInt32LE(36 + n * 2, 4); b.write('WAVE', 8); b.write('fmt ', 12)
  b.writeUInt32LE(16, 16); b.writeUInt16LE(1, 20); b.writeUInt16LE(1, 22); b.writeUInt32LE(rate, 24); b.writeUInt32LE(rate * 2, 28)
  b.writeUInt16LE(2, 32); b.writeUInt16LE(16, 34); b.write('data', 36); b.writeUInt32LE(n * 2, 40)
  let o = 44
  for (const s of samples) for (const v of s) { b.writeInt16LE(v, o); o += 2 }
  return b
}

/** PCM16 samples of a WAV file's data chunk */
function pcmOf(file: string): Int16Array {
  const b = readFileSync(file)
  let i = 12
  while (i < b.length - 8) {
    const id = b.toString('latin1', i, i + 4), len = b.readUInt32LE(i + 4)
    if (id === 'data') return new Int16Array(b.buffer.slice(b.byteOffset + i + 8, b.byteOffset + i + 8 + len))
    i += 8 + len + (len & 1)
  }
  throw new Error('no data chunk in ' + file)
}

async function transcribe(file: string): Promise<string> {
  const form = new FormData()
  form.append('model', 'gpt-transcribe')
  form.append('file', new Blob([readFileSync(file)], { type: 'audio/wav' }), 'reply.wav')
  const r = await fetch('https://api.openai.com/v1/audio/transcriptions', { method: 'POST', headers: { authorization: `Bearer ${process.env.OPENAI_API_KEY}` }, body: form })
  const j: any = await r.json()
  if (!r.ok) throw new Error(JSON.stringify(j))
  return j.text
}

const make = (model: string, voice = 'marin', session?: Record<string, any>) => new OpenAIRealtimeModel({ model, apiKey: process.env.OPENAI_API_KEY!, voice, session })
const addTool = { name: 'add', description: 'Add two integers.', schema: { type: 'object', properties: { a: { type: 'integer' }, b: { type: 'integer' } }, required: ['a', 'b'], additionalProperties: false } }

for (const model of ['gpt-realtime-2.1', 'gpt-realtime-2.1-mini']) {
  liveTest(`${model}: a text turn is answered in audio with a transcript; the spoken audio says it`, async () => {
    const m = make(model)
    await m.start({ system: 'You are a terse assistant. Answer in one short sentence.', tools: [], messages: [] })
    try {
      await m.send({ type: 'text', text: 'What is the capital of France?' })
      const r = await turn(m)
      assert.match(r.said, /paris/i)
      assert.ok(r.samples.length > 0, 'audio came back')
      const f = join(dir, `${model}-text.wav`)
      writeFileSync(f, wav(r.samples))
      assert.match(await transcribe(f), /paris/i)
    } finally {
      await m.stop()
    }
  })
}

// gpt-live-1 is listed on the key but the API refuses it for realtime (2026-11-19: "not supported in realtime mode";
// Responses answers 500, Chat Completions "not a chat model"). The refusal reaches the program in the API's words.
liveTest('gpt-live-1: the API refusal is the error a voice agent sees', async () => {
  const m = make('gpt-live-1')
  await m.start({ system: '', tools: [], messages: [] })
  try {
    await m.send({ type: 'text', text: 'hi' })
    await assert.rejects(turn(m), /openai-realtime: Model "gpt-live-1" is not supported in realtime mode/)
  } finally {
    await m.stop()
  }
})

liveTest('gpt-realtime-2.1: a tool is called during the session and its result is spoken', async () => {
  const m = make('gpt-realtime-2.1', 'cedar')
  await m.start({ system: 'Use the add tool for any arithmetic. Answer with the number.', tools: [addTool], messages: [] })
  try {
    await m.send({ type: 'text', text: 'What is 1234 plus 4321? Use the tool.' })
    const first = await turn(m, (e) => e.type === 'tool_use_blocks')
    assert.equal(first.tools[0]?.name, 'add')
    assert.deepEqual(first.tools[0].input, { a: 1234, b: 4321 })
    await m.send({ type: 'tool_results', results: [{ id: first.tools[0].id, text: '5555', isError: false }] })
    let said = ''
    for (let i = 0; i < 3 && !/5[, ]?555|five thousand/i.test(said); i++) said += (await turn(m)).said
    assert.match(said, /5[, ]?555|five thousand five hundred/i)
  } finally {
    await m.stop()
  }
})

liveTest('gpt-realtime-2.1: a `say` recording as microphone audio (server VAD) is heard and answered', async () => {
  if (!existsSync('/usr/bin/say')) return
  const f = join(dir, 'mic.wav')
  execFileSync('/usr/bin/say', ['-o', f, '--data-format=LEI16@24000', 'What is two plus two? Answer with just the number.'])
  const pcm = pcmOf(f)
  const m = make('gpt-realtime-2.1', 'marin', { audio: { input: { turn_detection: { type: 'server_vad', silence_duration_ms: 400 } } } })
  await m.start({ system: 'Answer in a few words.', tools: [], messages: [] })
  try {
    // 100 ms chunks, then a second of silence so the server's voice-activity detection ends the turn
    for (let i = 0; i < pcm.length; i += 2400) await m.send({ type: 'audio', audio: { samples: pcm.subarray(i, i + 2400), rate: 24000 } as any })
    const silence = new Int16Array(2400)
    for (let i = 0; i < 10; i++) await m.send({ type: 'audio', audio: { samples: silence, rate: 24000 } as any })
    const r = await turn(m)
    assert.match(r.said, /\b(4|four)\b/i)
    const out = join(dir, 'mic-reply.wav')
    writeFileSync(out, wav(r.samples))
    assert.match(await transcribe(out), /\b(4|four)\b/i)
  } finally {
    await m.stop()
  }
})

liveTest('a Tin voice agent (examples/agents/14-call.tin on gpt-realtime-2.1): a `say` question as --mic, a tool, the spoken reply transcribed', async () => {
  if (!existsSync('/usr/bin/say')) return
  const src = readFileSync(join(import.meta.dirname, '../examples/agents/14-call.tin'), 'utf8').replace('model: "mock"', 'model: "openai-realtime:gpt-realtime-2.1"')
  const prog = join(dir, 'call.tin'), q = join(dir, 'q.wav'), reply = join(dir, 'reply.wav')
  writeFileSync(prog, src)
  execFileSync('/usr/bin/say', ['-o', q, '--data-format=LEI16@24000', 'Hi, what time is it at the front desk?'])
  const out = execFileSync(join(import.meta.dirname, '../bin/tin'), ['run', prog, '--mic', q, '--speaker', reply], { encoding: 'utf8', timeout: 100_000 })
  assert.match(out, /guest: .*time/i)
  assert.match(out, /desk: .*9:41/)
  assert.match(await transcribe(reply), /9:41|nine forty-one/i)
})

liveTest('gpt-realtime-2.1: talking over the reply interrupts it (barge_in)', async () => {
  if (!existsSync('/usr/bin/say')) return
  const f = join(dir, 'stop.wav')
  execFileSync('/usr/bin/say', ['-o', f, '--data-format=LEI16@24000', 'Wait, stop. Just tell me the capital of Italy.'])
  const pcm = pcmOf(f)
  const m = make('gpt-realtime-2.1')
  await m.start({ system: 'You are a storyteller.', tools: [], messages: [] })
  try {
    await m.send({ type: 'text', text: 'Tell me a long story about a tin robot, at least two minutes.' })
    let interrupted = false
    let barged = false
    for await (const e of m.receive()) {
      if (e.type === 'audio_delta' && !interrupted) {
        interrupted = true
        for (let i = 0; i < pcm.length; i += 2400) await m.send({ type: 'audio', audio: { samples: pcm.subarray(i, i + 2400), rate: 24000 } as any })
        for (let i = 0; i < 10; i++) await m.send({ type: 'audio', audio: { samples: new Int16Array(2400), rate: 24000 } as any })
      }
      if (e.type === 'barge_in') { barged = true; break }
    }
    assert.ok(barged, 'barge_in')
    let said = ''
    for (let i = 0; i < 4 && !/rome/i.test(said); i++) said += (await turn(m)).said
    assert.match(said, /rome/i)
  } finally {
    await m.stop()
  }
})
