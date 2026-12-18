// Live smoke test for talking agents. Opt in only: `npm run smoke:bidi`. Never part of `npm test`.
//
// For each speech-to-speech provider that has credentials here:
//   1. a whole call through the Tin language: a `voice agent` with a weather tool, `talk(mic(), speaker())`,
//      the mic a recorded question (tests/fixtures/audio/weather-paris.wav, paced in real time).
//      Pass: the question is transcribed, the tool runs mid-call, audio comes back, the answer uses it.
//   2. barge-in: a long request, then speech over the reply. Pass: a barge-in event, then a new reply.
// Two sessions per provider; a budget file stops the lane from going over 40 sessions in total.
// Keys are never printed (every message is scrubbed). Status per case: pass, FAIL, blocked (the
// provider refused the credentials or the account), skip (no credentials).

import { readFileSync, writeFileSync, mkdirSync, existsSync } from 'node:fs'
import { homedir } from 'node:os'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { compile } from '../src/compiler.ts'
import { instantiate, describeError } from '../src/runtime.ts'
import { BidiSession, chunks, decodeWav, resample, silence } from '../src/bidi.ts'
import { voiceModels } from '../src/voice-models.ts'
import { wavSink } from '../src/audio-node.ts'
import { MockVoiceModel } from '../src/bidi-mock.ts'

const root = join(dirname(fileURLToPath(import.meta.url)), '..')
const env = (n) => process.env[n]
const secrets = ['OPENAI_API_KEY', 'GEMINI_API_KEY', 'GOOGLE_API_KEY', 'AWS_BEARER_TOKEN_BEDROCK', 'AWS_SECRET_ACCESS_KEY', 'AWS_SESSION_TOKEN', 'AWS_ACCESS_KEY_ID'].map(env).filter(Boolean)
const scrub = (s) => secrets.reduce((t, k) => t.split(k).join('***'), String(s))

const MODELS = {
  'openai-realtime': env('TIN_SMOKE_OPENAI_REALTIME') || 'openai-realtime:gpt-realtime-mini',
  'gemini-live': env('TIN_SMOKE_GEMINI_LIVE') || 'gemini-live:gemini-3.8-live',
  'bedrock-sonic': env('TIN_SMOKE_BEDROCK_SONIC') || 'bedrock-sonic:amazon.nova-sonic-v1:0',
}
const HAS = {
  'openai-realtime': !!env('OPENAI_API_KEY'),
  'gemini-live': !!(env('GEMINI_API_KEY') || env('GOOGLE_API_KEY')),
  'bedrock-sonic': !!((env('AWS_ACCESS_KEY_ID') && env('AWS_SECRET_ACCESS_KEY')) || env('AWS_BEARER_TOKEN_BEDROCK')),
}
const only = process.argv.slice(2)
// `npm run smoke:bidi -- mock`: the same cases against the offline mock, to check this script (no budget)
if (only.includes('mock')) {
  MODELS.mock = 'mock'
  HAS.mock = true
}
const resolveModels = (name) => (name === 'mock' ? new MockVoiceModel({ paceMs: 100, hear: (p) => (p.samples.length / p.rate > 3 ? 'tell me a long story about the sea' : "what is the weather in 'Paris'") }) : voiceModels(env)(name))

// ── the budget: sessions opened by this script, across runs ─────────────────
const BUDGET = 40
const budgetFile = env('TIN_SMOKE_BIDI_BUDGET') || join(homedir(), '.tin', 'smoke-bidi.json')
const used = existsSync(budgetFile) ? JSON.parse(readFileSync(budgetFile, 'utf8')).sessions ?? 0 : 0
let opened = 0
let dry = false
const spend = () => {
  if (dry) return
  if (used + opened + 1 > BUDGET) throw new Error(`budget: ${used + opened} of ${BUDGET} live sessions used (${budgetFile})`)
  opened++
  mkdirSync(dirname(budgetFile), { recursive: true })
  writeFileSync(budgetFile, JSON.stringify({ sessions: used + opened, updated: new Date().toISOString() }))
}

const wav = (name) => decodeWav(new Uint8Array(readFileSync(join(root, 'tests/fixtures/audio', name))))
const sleep = (ms) => new Promise((r) => setTimeout(r, ms))
const BLOCKED = /no credits|insufficient_quota|billing|does not (support|accept) .*API Keys|not authorized|AccessDenied|UnrecognizedClient|invalid.?api.?key|API key not valid|Incorrect API key|needs access keys|needs .*_API_KEY|You don't have access to the model|reported as leaked|PERMISSION_DENIED/i

/** A paced microphone from a WAV file: 100 ms chunks in real time, then quiet. */
function pacedMic(pcm, quietS = 2) {
  const parts = [...chunks(pcm, 100), ...chunks(silence(quietS, pcm.rate), 100)]
  let i = 0
  const t0 = Date.now()
  return {
    async read() {
      if (i >= parts.length) return undefined
      const wait = t0 + i * 100 - Date.now()
      if (wait > 0) await sleep(wait)
      return parts[i++]
    },
  }
}

// ── case 1: a whole call through the language ─────────────────────────────
async function callCase(provider) {
  spend()
  const src = `
/// The current weather in a city.
tool fn weather(city: string): string => "18 degrees and sunny in {city}"
voice agent Concierge {
  model: "${MODELS[provider]}"
  system: "You are a concierge. For any weather question you must call the weather tool first, then answer in one short sentence using its result."
  tools: [weather]
  on heard(t) => print("heard: {t}")
  on said(t) => print("said: {t}")
  on toolCall(name, input) => print("tool: {name} {input}")
}
fn main() { let t = Concierge.talk(mic(), speaker()) }
`
  const out = []
  const sink = wavSink(join(root, `.smoke-${provider}-reply.wav`))
  const mic = pacedMic(wav('weather-paris.wav'), 3)
  const models = resolveModels
  const { wasm } = compile(src, 'smoke.tin')
  const inst = await instantiate(wasm, { write: (t) => out.push(...t.split('\n').filter(Boolean)), env, voice: { models, mic: () => mic, speaker: () => sink, idleMs: 6000 } })
  const t0 = Date.now()
  let timer
  try {
    await Promise.race([inst.run(), new Promise((_, reject) => (timer = setTimeout(() => reject(new Error('no end of call after 60 s')), 60000)))])
  } finally {
    clearTimeout(timer)
  }
  const played = sink.played()
  const secs = played.samples.length / played.rate
  const heard = out.find((l) => l.startsWith('heard: '))
  const tool = out.find((l) => l.startsWith('tool: weather'))
  const said = out.filter((l) => l.startsWith('said: ')).join(' ')
  const problems = []
  if (!heard) problems.push('no user transcript')
  if (!tool) problems.push('the weather tool was not called')
  else if (!/paris/i.test(tool)) problems.push(`tool input has no Paris: ${tool}`)
  if (secs < 0.5) problems.push(`only ${secs.toFixed(2)} s of reply audio`)
  if (!/18|sunny/i.test(said)) problems.push(`the answer does not use the tool result: ${said || '(nothing said)'}`)
  return { problems, detail: `${((Date.now() - t0) / 1000).toFixed(1)} s, ${secs.toFixed(1)} s audio; ${out.slice(0, 4).join(' | ')}` }
}

// ── case 2: barge-in ──────────────────────────────────────────────────────
async function bargeCase(provider) {
  spend()
  const model = resolveModels(MODELS[provider])
  const s = new BidiSession({ model, system: 'You are a storyteller. Tell long, detailed stories. If the user interrupts, stop and answer their new question briefly.' })
  await s.start()
  const rate = model.audio().input.rate
  const send = (pcm) =>
    guard(async () => {
      for (const c of chunks(resample(pcm, rate), 100)) {
        await s.send({ type: 'audio', audio: c })
        await sleep(100)
      }
    })
  const events = []
  let replying = false
  let barged = false
  let after = false
  let fatal
  const done = (async () => {
    for (;;) {
      const e = await s.next()
      events.push(e.type)
      if (e.type === 'audio') replying = true
      if (e.type === 'bargeIn') barged = true
      if (barged && e.type === 'transcript' && e.role === 'assistant') after = true
      if (e.type === 'closed' || after) return
    }
  })().catch((e) => {
    fatal = e
  })
  // a send that fails because the session ended reports why it ended
  const guard = async (f) => {
    try {
      await f()
    } catch (e) {
      await done
      throw fatal ?? e
    }
  }
  const t0 = Date.now()
  await send(wav('long-story.wav'))
  const quiet = silence(0.1, rate)
  // keep the line open (quiet) until the reply starts, then talk over it a second later
  while (!replying && Date.now() - t0 < 20000) await guard(async () => (await s.send({ type: 'audio', audio: quiet }), await sleep(100)))
  if (!replying) {
    await s.stop()
    return { problems: ['no reply audio within 20 s'], detail: events.slice(0, 12).join(' ') }
  }
  await sleep(1000)
  await send(wav('stop.wav'))
  const until = Date.now() + 20000
  while (!after && Date.now() < until) await guard(async () => (await s.send({ type: 'audio', audio: quiet }), await sleep(100)))
  await s.stop()
  await Promise.race([done, sleep(2000)])
  const problems = []
  if (!barged) problems.push('no barge-in event when speaking over the reply')
  if (!after) problems.push('no new reply after the barge-in')
  return { problems, detail: `${((Date.now() - t0) / 1000).toFixed(1)} s; ${[...new Set(events)].join(' ')}` }
}

const rows = []
for (const provider of Object.keys(MODELS).sort((a, b) => (a === 'mock' ? -1 : b === 'mock' ? 1 : 0))) {
  if (only.length && !only.includes(provider)) continue
  for (const [name, run] of [['call (speech in, tool, audio out)', callCase], ['barge-in', bargeCase]]) {
    dry = provider === 'mock'
    if (!HAS[provider]) {
      rows.push([provider, name, 'skip', 'no credentials in the environment'])
      continue
    }
    try {
      const r = await run(provider)
      rows.push([provider, name, r.problems.length ? 'FAIL' : 'pass', scrub(r.problems.length ? r.problems.join('; ') + ' — ' + r.detail : r.detail)])
    } catch (e) {
      const msg = scrub(describeError(e))
      const blocked = BLOCKED.test(msg)
      rows.push([provider, name, blocked ? 'blocked' : 'FAIL', msg])
      if (blocked) {
        // the same credentials will be refused again: don't spend the next session on it
        rows.push([provider, '(remaining cases)', 'blocked', 'skipped: the provider refused these credentials'])
        break
      }
    }
  }
}

console.log(`\nsmoke:bidi — ${opened} live session(s) this run, ${used + opened} of ${BUDGET} in total\n`)
for (const [p, c, st, d] of rows) console.log(`${st.padEnd(7)} ${p.padEnd(15)} ${c.padEnd(34)} ${d}`)
process.exit(rows.some((r) => r[2] === 'FAIL') ? 1 : 0)
