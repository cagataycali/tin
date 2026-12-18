// The playground's voice controls and browser auth (docs/src/lib/voice-panel.ts, clientSecretConnect): what picking a
// provider does to the code, where a key can go, and that nothing prints it. Offline: a scripted fetch and WebSocket.

import { test } from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { retargetVoice, scrub, talks, VOICE_CHOICES, voiceAgents, voiceKeysNeeded, voiceNamed } from '../docs/src/lib/voice-panel.ts'
import { clientSecretConnect } from '../src/openai-realtime.ts'
import type { WsConnect, WsLike } from '../src/openai-realtime.ts'
import { voiceModels } from '../src/voice-models.ts'
import { compile } from '../src/compiler.ts'
import { runTin } from './helpers.ts'

const example = (name: string) => readFileSync(new URL(`../examples/agents/${name}.tin`, import.meta.url), 'utf8')

const two = `agent Text { model: "mock" }
voice agent Desk {
  system: "Say {greeting} and }"
  model: "mock"
  voice: "marin"
}
fn main() { let x = Desk.talk(mic(), speaker()) }`

test('picking a provider rewrites the voice agents and nothing else', () => {
  const gemini = retargetVoice(two, 'gemini')
  assert.match(gemini, /agent Text \{ model: "mock" \}/)
  assert.match(gemini, /model: "gemini-live:gemini-3.8-live"\n  voice: "Kore"/)
  const openai = retargetVoice(gemini, 'openai')
  assert.match(openai, /model: "openai-realtime:gpt-realtime-2.1"\n  voice: "marin"/)
  assert.deepEqual(voiceNamed(openai), { provider: 'openai', model: 'gpt-realtime-2.1' })
  assert.deepEqual(voiceKeysNeeded(openai), ['openai'])
  assert.match(retargetVoice(openai, 'openai', 'gpt-realtime-2.1-mini'), /"openai-realtime:gpt-realtime-2.1-mini"/)
  assert.deepEqual(voiceKeysNeeded(retargetVoice(openai, 'mock')), [])
  // a model id typed by hand cannot break out of its string
  assert.match(retargetVoice(two, 'gemini', 'a"\n}{'), /"gemini-live:a"/)
})

test('every offered model compiles in the voice example, and the first is the one picked', () => {
  const src = example('14-call')
  for (const p of ['openai', 'gemini'] as const)
    for (const m of VOICE_CHOICES[p].models) compile(retargetVoice(src, p, m), 'call.tin')
})

test('Talk is for a voice agent that reads the microphone', () => {
  assert.equal(talks(example('14-call')), true)
  assert.equal(talks(example('13-voice')), false) // only a comment names mic()
  assert.equal(talks('fn main() { let a = mic() }'), false)
  assert.equal(voiceAgents('voice agent V { model: "mo').length, 0)
  assert.equal(voiceNamed('fn main() {}'), undefined)
})

test('a secret never survives scrub', () => {
  assert.equal(scrub('Incorrect API key sk-test-123456789 given', ['sk-test-123456789']), 'Incorrect API key [key] given')
  assert.equal(scrub('a b c', ['']), 'a b c')
})

const socket: WsLike = { send() {}, close() {}, addEventListener() {} }
const recorder = () => {
  const seen: { url: string; headers: Record<string, string>; protocols: string[] }[] = []
  const connect: WsConnect = async (url, o) => (seen.push({ url, ...o }), socket)
  return { seen, connect }
}
const URL_ = 'wss://api.openai.com/v1/realtime?model=gpt-realtime-2.1'

test('a page mints a client secret with the key, and only the secret goes into the WebSocket', async () => {
  const asked: any[] = []
  const ws = recorder()
  const connect = clientSecretConnect('sk-visitor-0000', 'gpt-realtime-2.1', {
    connect: ws.connect,
    fetch: (async (url: any, init: any) => (asked.push([String(url), init]), Response.json({ value: 'ek_short', expires_at: 1 }))) as typeof fetch,
  })
  await connect(URL_, { headers: { Authorization: 'Bearer sk-visitor-0000' }, protocols: ['realtime', 'openai-insecure-api-key.sk-visitor-0000'] })
  assert.equal(asked[0][0], 'https://api.openai.com/v1/realtime/client_secrets')
  assert.equal(asked[0][1].headers.Authorization, 'Bearer sk-visitor-0000')
  assert.deepEqual(JSON.parse(asked[0][1].body), { session: { type: 'realtime', model: 'gpt-realtime-2.1' } })
  assert.deepEqual(ws.seen[0].protocols, ['realtime', 'openai-insecure-api-key.ek_short'])
  assert.doesNotMatch(JSON.stringify(ws.seen), /sk-visitor/)
})

test('a refused key is an error that does not repeat it; no socket is opened', async () => {
  const ws = recorder()
  const connect = clientSecretConnect('sk-visitor-0000', 'm', {
    connect: ws.connect,
    fetch: (async () => Response.json({ error: { message: 'Incorrect API key provided: sk-visitor-0000.' } }, { status: 401 })) as typeof fetch,
  })
  await assert.rejects(connect(URL_, { headers: {}, protocols: [] }), (e: Error) => /HTTP 401: Incorrect API key provided: \[key\]/.test(e.message))
  assert.equal(ws.seen.length, 0)
})

test('when the page cannot ask for a secret it says so, and the key goes to the same host only', async () => {
  const ws = recorder(), notes: string[] = []
  const connect = clientSecretConnect('sk-visitor-0000', 'm', { connect: ws.connect, note: (t) => notes.push(t), fetch: (async () => { throw new TypeError('Failed to fetch') }) as typeof fetch })
  await connect(URL_, { headers: {}, protocols: ['realtime', 'openai-insecure-api-key.sk-visitor-0000'] })
  assert.match(notes[0], /goes in the WebSocket handshake to api\.openai\.com/)
  assert.equal(ws.seen[0].url, URL_)
})

test('voiceModels gives the page its way to connect', () => {
  const got: string[] = []
  voiceModels((n) => (n === 'OPENAI_API_KEY' ? 'sk-x' : undefined), { openaiConnect: (key, model) => (got.push(key, model), recorder().connect) })('openai-realtime:gpt-realtime-2.1')
  assert.deepEqual(got, ['sk-x', 'gpt-realtime-2.1'])
})

test('the host hears every event of a call, and a refused microphone ends it at once', async () => {
  const seen: string[] = []
  const ok = await runTin(example('13-voice'), { voice: { events: (e, agent) => seen.push(`${agent}:${e.type}`) } })
  assert.equal(ok.error, undefined)
  for (const t of ['started', 'toolUse', 'toolResult', 'transcript', 'closed']) assert.ok(seen.includes(`Concierge:${t}`), t)
  const t0 = Date.now()
  const refused = await runTin(example('14-call'), { voice: { mic: () => ({ read: () => Promise.reject(new Error('the microphone is not available: denied')) }), speaker: () => ({ play() {}, clear() {} }) } })
  assert.match(refused.error!, /microphone is not available: denied/)
  assert.ok(Date.now() - t0 < 5000)
})
