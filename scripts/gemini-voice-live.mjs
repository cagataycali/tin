// Live voice check on Gemini Live: a spoken question (a WAV made with macOS `say`, 16 kHz PCM16) goes to a real
// session; the reply must come back as 24 kHz audio, with input and output transcripts and a tool call in the middle.
// Opt in only (never part of npm test):
//   GEMINI_API_KEY=… node scripts/gemini-voice-live.mjs [model] [--out reply.wav]     default model gemini-3.8-live
//   VERTEX_API_KEY=… GOOGLE_CLOUD_PROJECT=<number> node scripts/gemini-voice-live.mjs --vertex [gemini-live-2.5-flash-native-audio]
// Prints `ok <name>` / `not ok <name>: why` lines and exits 1 on a failure. Keys are never printed.

import { execFileSync } from 'node:child_process'
import { mkdtempSync, readFileSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { BidiSession, decodeWav, encodeWav } from '../src/bidi.ts'
import { voiceModels } from '../src/voice-models.ts'

const argv = process.argv.slice(2)
const vertex = argv.includes('--vertex')
const outAt = argv.indexOf('--out')
const out = outAt >= 0 ? argv[outAt + 1] : undefined
const model = argv.find((a, i) => !a.startsWith('--') && !(outAt >= 0 && i === outAt + 1)) ?? (vertex ? 'gemini-live-2.5-flash-native-audio' : 'gemini-3.8-live')
const env = (n) => process.env[n]

const dir = mkdtempSync(join(tmpdir(), 'tin-voice-'))
const wav = join(dir, 'q.wav')
execFileSync('say', ['-o', wav, '--data-format=LEI16@16000', 'What is the weather in Paris right now? Please check with the weather tool.'])
const question = decodeWav(new Uint8Array(readFileSync(wav)))

const weather = { name: 'weather', description: 'The weather in a city, right now.', schema: { type: 'object', properties: { city: { type: 'string' } }, required: ['city'], additionalProperties: false } }
const calls = []
const live = voiceModels(vertex ? (n) => (n === 'GOOGLE_GENAI_USE_VERTEXAI' ? 'true' : env(n)) : env)(`gemini-live:${model}`)
const s = new BidiSession({
  model: live,
  system: 'You are a friendly assistant. For the weather, always use the weather tool, then say the result in one short sentence.',
  voice: 'Kore',
  tools: [weather],
  callTool: async (name, input) => {
    calls.push({ name, input })
    return { text: 'sunny and 24 degrees', isError: false }
  },
})

const rows = []
const check = (name, pass, why) => rows.push(pass ? `ok ${name}` : `not ok ${name}: ${why}`)
const t0 = Date.now()
await s.start()
// the question in 100 ms chunks at real time, then two seconds of silence so the server's voice detection ends the turn
const step = question.rate / 10
for (let i = 0; i < question.samples.length; i += step) {
  await s.send({ type: 'audio', audio: { ...question, samples: question.samples.subarray(i, i + step) } })
  await new Promise((r) => setTimeout(r, 100))
}
for (let i = 0; i < 20; i++) {
  await s.send({ type: 'audio', audio: { ...question, samples: new Int16Array(step) } })
  await new Promise((r) => setTimeout(r, 100))
}
let audioSamples = 0, rate = 0, said = '', heard = '', toolUse = false, done = false
const chunks = []
const deadline = setTimeout(() => s.stop('timeout'), 60_000)
for (;;) {
  const e = await s.next()
  if (env('TIN_VOICE_DEBUG')) console.log('event', e.type, JSON.stringify(e).slice(0, 160).replace(/AIza[\w-]+|AQ\.[\w-]+/g, '<key>'))
  if (e.type === 'audio') { audioSamples += e.audio.samples.length; rate = e.audio.rate; chunks.push(e.audio.samples) }
  if (e.type === 'transcript' && e.role === 'user') heard += e.text + ' '
  if (e.type === 'transcript' && e.role === 'assistant') said += e.text + ' '
  if (e.type === 'toolUse') toolUse = true
  // the turn that answers after the tool result
  if (e.type === 'done' && toolUse && audioSamples > 0) { done = true; break }
  if (e.type === 'closed') break
}
// barge-in: a long answer is asked for, and a second question is spoken over it
const say = (text) => {
  const f = join(dir, `s${Date.now()}.wav`)
  execFileSync('say', ['-o', f, '--data-format=LEI16@16000', text])
  return decodeWav(new Uint8Array(readFileSync(f)))
}
const speak = async (p, silence = 20) => {
  for (let i = 0; i < p.samples.length; i += step) {
    await s.send({ type: 'audio', audio: { ...p, samples: p.samples.subarray(i, i + step) } })
    await new Promise((r) => setTimeout(r, 100))
  }
  for (let i = 0; i < silence; i++) {
    await s.send({ type: 'audio', audio: { ...p, samples: new Int16Array(step) } })
    await new Promise((r) => setTimeout(r, 100))
  }
}
let bargeIn = false, after = ''
if (done) {
  await speak(say('Tell me a very long story about a lighthouse keeper, at least two minutes long.'))
  // wait for the story to start, then talk over it
  for (;;) {
    const e = await s.next()
    if (e.type === 'audio' || e.type === 'closed') break
  }
  const over = speak(say('Stop. How much is two plus two?'))
  for (;;) {
    const e = await s.next()
    if (e.type === 'bargeIn') bargeIn = true
    if (e.type === 'transcript' && e.role === 'assistant' && bargeIn) after += e.text + ' '
    if ((e.type === 'done' && /\b(4|four)\b/i.test(after)) || e.type === 'closed') break
  }
  await over
}
clearTimeout(deadline)
await s.stop()
check('voice.barge_in', bargeIn, 'no bargeIn event while the story played')
check('voice.answer_after_barge_in', /4|four/i.test(after), JSON.stringify(after))
check('voice.input_transcript', /weather/i.test(heard) && /paris/i.test(heard), JSON.stringify(heard))
check('voice.tool_call', calls.length > 0 && /paris/i.test(JSON.stringify(calls[0].input)), JSON.stringify(calls))
check('voice.audio_out_24k', rate === 24000 && audioSamples > 24000, `rate=${rate} samples=${audioSamples}`)
check('voice.output_transcript', /sunny/i.test(said) && /24|twenty/i.test(said), JSON.stringify(said))
check('voice.turn_done', done, 'no done event after the tool turn')
if (out && chunks.length) {
  const all = new Int16Array(audioSamples)
  let at = 0
  for (const c of chunks) { all.set(c, at); at += c.length }
  writeFileSync(out, encodeWav({ samples: all, rate }))
}
// the reply audio, transcribed by a text model (gemini-3.8-flash on the Gemini API) independently of the session's own transcript
if (chunks.length && env('GEMINI_API_KEY') && !vertex) {
  const all = new Int16Array(chunks.reduce((n, c) => n + c.length, 0))
  let at = 0
  for (const c of chunks) { all.set(c, at); at += c.length }
  const b64 = Buffer.from(encodeWav({ samples: all, rate })).toString('base64')
  const r = await fetch('https://generativelanguage.googleapis.com/v1beta/models/gemini-3.8-flash:generateContent', {
    method: 'POST', headers: { 'content-type': 'application/json', 'x-goog-api-key': env('GEMINI_API_KEY') },
    body: JSON.stringify({ contents: [{ role: 'user', parts: [{ inlineData: { mimeType: 'audio/wav', data: b64 } }, { text: 'Transcribe this recording word for word. Only the words.' }] }] }),
  })
  const text = ((await r.json()).candidates?.[0]?.content?.parts ?? []).map((p) => (p.thought ? '' : p.text ?? '')).join('')
  check('voice.reply_audio_transcribed', /sunny/i.test(text), JSON.stringify(text.slice(0, 200)))
  console.log(`info the reply, transcribed: ${text.trim().slice(0, 200)}`)
}
console.log(`info gemini-live:${model}${vertex ? ' on Vertex AI' : ''} ${((Date.now() - t0) / 1000).toFixed(1)} s, reply ${(audioSamples / (rate || 1)).toFixed(1)} s of audio`)
for (const r of rows) console.log(r)
process.exit(rows.some((r) => r.startsWith('not ok')) ? 1 : 0)
