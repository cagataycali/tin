// `voice agent`: talking agents as a language feature. Compile-time rules, then whole programs
// against the offline mock voice model with in-memory audio (no network, no sound device).

import { test } from 'node:test'
import assert from 'node:assert/strict'
import { compile } from '../src/compiler.ts'
import { MockVoiceModel } from '../src/bidi-mock.ts'
import { chunks, concatPcm, silence, tone } from '../src/bidi.ts'
import type { Pcm } from '../src/bidi.ts'
import type { AudioSink, AudioSource, VoiceHost } from '../src/voice-host.ts'
import { lines, runTin } from './helpers.ts'

const TOOLS = `
/// Weather for a city.
tool fn weather(city: string): string => "18C in {city}"
/// Book a table. A person approves it.
guarded tool fn book(place: string): string => "booked {place}"
`
const AGENT = `${TOOLS}
voice agent Concierge {
  model: "mock"
  system: "Short answers."
  voice: "marin"
  tools: [weather, book]
  on heard(t) => print("heard: {t}")
  on said(t) => print("said: {t}")
  on toolCall(name, input) => print("calling {name} {input}")
  on toolResult(name, output, ok) => print("{name} -> {output} ({ok})")
  on bargeIn() => print("(interrupted)")
}
`

async function rejects(src: string, ...want: (string | RegExp)[]) {
  const r = await runTin(src)
  assert.equal(r.kind, 'compile', `expected a compile error, got: ${r.error ?? r.out}`)
  for (const w of want) assert.ok(typeof w === 'string' ? r.error!.includes(w) : w.test(r.error!), `missing ${w} in:\n${r.error}`)
}

test('voice: a voice agent is not called like a text agent', () =>
  rejects(`${AGENT}\nfn main() { print(Concierge("hi")) }`, 'Concierge is a voice agent', 'Concierge.open()'))

test('voice: ask/try/turns on a voice agent are compile errors', async () => {
  for (const m of ['ask("x")', 'try("x")', 'turns()']) await rejects(`${AGENT}\nfn main() { print(Concierge.${m}) }`, `has no .${m.split('(')[0]}()`)
})

test('voice: a text agent has no open() or talk()', () =>
  rejects(`agent Bot { model: "mock" }\nfn main() { let s = Bot.open() }`, 'Bot is a text agent; only a `voice agent` has .open()'))

test('voice: the model must be a speech-to-speech model, and only on a voice agent', async () => {
  await rejects(`voice agent V { model: "openai:gpt-5.1" }\nfn main() {}`, "'openai:gpt-5.1' is not a speech-to-speech model", 'openai-realtime:<model>')
  await rejects(`agent T { model: "openai-realtime:gpt-realtime" }\nfn main() {}`, 'is a speech-to-speech model; a text agent', 'voice agent T')
  await rejects(`voice agent V { system: "x" }\nfn main() {}`, 'a voice agent needs a model')
  // a model chosen at run time is checked when it connects
  const ok = compile(`fn pick(): string => "mock"\nvoice agent V { model: pick() }\nfn main() {}`, 'a.tin')
  assert.ok(ok.wasm.length > 0)
})

test('voice: maxTurns, code and text-agent-only fields are refused', async () => {
  await rejects(`voice agent V { model: "mock", maxTurns: 3 }\nfn main() {}`, 'a voice agent has no maxTurns')
  await rejects(`voice agent V { model: "mock", code: true }\nfn main() {}`, 'cannot have `code: true`')
  await rejects(`voice agent V { model: "mock", temperature: 1 }\nfn main() {}`, "unknown voice agent field 'temperature'")
  await rejects(`agent T { model: "mock", voice: "x" }\nfn main() {}`, "unknown agent field 'voice'")
})

test('voice: handlers are checked: known events, their arity, and only the given tools', async () => {
  await rejects(`voice agent V { model: "mock"\n on ring() => print("x") }\nfn main() {}`, "unknown voice agent event 'ring'", 'heard, said')
  await rejects(`voice agent V { model: "mock"\n on heard(a, b) => print(a) }\nfn main() {}`, "'on heard' provides 1 value(s)")
  await rejects(`${TOOLS}\nvoice agent V { model: "mock"\n tools: [weather]\n on heard(t) => print(book(t)) }\nfn main() {}`, "calls the guarded tool 'book', but it was not given that tool", 'tools: [weather, book]', 'and ask a person at this call, which the agent loop does not ask for: `match approve book(...)')
  await rejects(`fn plain(x: string): string => x\nvoice agent V { model: "mock", tools: [plain] }\nfn main() {}`, "'plain' is a plain fn")
})

test('voice: `match` over VoiceEvent is checked for every case', () =>
  rejects(`${AGENT}\nfn main() {\n let s = Concierge.open()\n match s.next() { Said(t) => print(t), HungUp(r) => print(r) }\n}`, /not exhaustive|missing|cases/i))

test('voice: a session says, the model calls a tool mid-conversation, handlers run, events arrive in order', async () => {
  const out = await lines(`${AGENT}
fn main() {
  let s = Concierge.open()
  s.say("weather in 'Paris'")
  var audio = 0.0
  loop {
    match s.next() {
      Connected(m) => print("connected to {m}")
      Speech(a) => { audio = audio + a.seconds() }
      CallingTool { name, input } => print("event: calling {name}")
      ToolReturned { name, output, ok } => print("event: {name} gave {output}")
      Said(t) => print("event: said {t}")
      TurnDone => if audio > 0.0 { s.stop() }
      HungUp(r) => { print("hung up: {r}"); break }
      _ => {}
    }
  }
  print("audio > 1s: {audio > 1.0}")
}`)
  assert.deepEqual(out, [
    'connected to mock',
    'calling weather {"city":"Paris"}',
    'event: calling weather',
    'weather -> 18C in Paris (true)',
    'event: weather gave 18C in Paris',
    'said: mock: 18C in Paris',
    'event: said mock: 18C in Paris',
    'hung up: stopped',
    'audio > 1s: true',
  ])
})

test('voice: a guarded tool asks a person first; without approval the model hears "denied"', async () => {
  const src = `${AGENT}
fn main() {
  let s = Concierge.open()
  s.say("book 'Chez Ada'")
  loop {
    match s.next() {
      Said(t) => s.stop()
      HungUp(r) => break
      _ => {}
    }
  }
}`
  const denied = await lines(src)
  assert.ok(denied.includes('book -> Tool call not approved. Do not retry it; continue without it. (false)'), denied.join('\n'))
  const asked: string[] = []
  const approved = await lines(src, { approve: async (tool, input) => (asked.push(`${tool} ${JSON.stringify(input)}`), true) })
  assert.deepEqual(asked, ['book {"place":"Chez Ada"}'])
  assert.ok(approved.includes('book -> booked Chez Ada (true)'), approved.join('\n'))
})

/** In-memory audio devices for talk(). */
function devices(input: Pcm, model?: () => MockVoiceModel) {
  const parts = chunks(input, 100)
  let i = 0
  const played: Pcm[] = []
  let clears = 0
  const mic: AudioSource = { read: async () => (i < parts.length ? parts[i++] : undefined) }
  const speaker: AudioSink = { play: (p) => void played.push(p), clear: () => void clears++ }
  const host: VoiceHost = { mic: () => mic, speaker: () => speaker, idleMs: 50, models: model ? (n) => (n === 'mock' ? model() : undefined) : undefined }
  return { host, played, clears: () => clears }
}

test('voice: talk(mic(), speaker()) runs a whole call: speech in, audio out, transcript back', async () => {
  const d = devices(concatPcm([silence(0.2), tone(300, 0.6), silence(0.5)]), () => new MockVoiceModel({ hear: () => "weather in 'Rome'" }))
  const out = await lines(`${AGENT}\nfn main() { print(Concierge.talk(mic(), speaker())) }`, { voice: d.host })
  assert.deepEqual(out, [
    "heard: weather in 'Rome'",
    'calling weather {"city":"Rome"}',
    'weather -> 18C in Rome (true)',
    'said: mock: 18C in Rome',
    "user: weather in 'Rome'",
    'assistant: mock: 18C in Rome',
  ])
  const secs = d.played.reduce((n, p) => n + p.samples.length / p.rate, 0)
  assert.ok(secs > 1, `played ${secs}s`)
})

test('voice: barge-in during talk() clears the speaker and the handler runs', async () => {
  // speech, a pause long enough for a turn, then speech again while the reply is playing
  const input = concatPcm([tone(300, 0.4), silence(0.5), tone(300, 0.3), silence(0.6)])
  const d = devices(input, () => new MockVoiceModel({ paceMs: 30, hear: () => 'tell me a very long story about the sea' }))
  const out = await lines(`${AGENT}\nfn main() { let t = Concierge.talk(mic(), speaker()) }`, { voice: d.host })
  assert.ok(out.includes('(interrupted)'), out.join('\n'))
  assert.ok(d.clears() >= 1)
})

test('voice: audio values: tone, silence, seconds, level, show; mic and speaker need a host', async () => {
  assert.deepEqual(await lines(`fn main() {
  let a = tone(440Hz, 250ms)
  print(a.seconds())
  print(a.level() > 0.1)
  print(silence(1s).level())
  print(a)
}`), ['0.25', 'true', '0.0', 'Audio(0.25s)'])
  const r = await runTin(`fn main() { let m = mic() }`)
  assert.equal(r.kind, 'panic')
  assert.match(r.error!, /no microphone: run with `tin run file.tin --mic input.wav`/)
})

test('voice: the program can read the mic and play to the speaker itself', async () => {
  const d = devices(tone(200, 0.35))
  const out = await lines(`fn main() {
  let m = mic()
  let o = speaker()
  var n = 0
  loop {
    match m.read() {
      Some(a) => { o.play(a); n += 1 }
      None => break
    }
  }
  print(n)
}`, { voice: d.host })
  assert.deepEqual(out, ['4'])
  assert.equal(d.played.length, 4)
})

test('voice: save() gives the conversation in the A.save() shape', async () => {
  const out = await lines(`${AGENT}
fn main() {
  let s = Concierge.open()
  s.say("hello")
  loop { match s.next() { TurnDone => break, _ => {} } }
  print(s.save())
  s.stop()
}`)
  const saved = JSON.parse(out.at(-1)!)
  assert.equal(saved.tin, 'agent')
  assert.equal(saved.agent, 'Concierge')
  assert.deepEqual(saved.messages.map((m: any) => [m.role, m.content[0].text]), [['user', 'hello'], ['assistant', 'mock: hello']])
})

test('voice: an unknown provider fails when it connects, naming the model', async () => {
  const r = await runTin(`voice agent V { model: "gemini-live:gemini-2.5-flash" }\nfn main() { let s = V.open() }`)
  assert.equal(r.kind, 'panic')
  assert.match(r.error!, /no speech-to-speech provider for "gemini-live:gemini-2.5-flash"/)
})

test('voice: capabilities: mic and speaker are capabilities, reported per function', () => {
  const { capabilities } = compile(`/// Listen for a second.
tool fn listen(): string {
  match mic().read() { Some(a) => "{a.seconds()}", None => "nothing" }
}
voice agent V { model: "mock", tools: [listen] }
fn main() { speaker().play(tone(440Hz, 10ms)) }`, 'a.tin')
  const r = capabilities.report()
  assert.deepEqual(r.tools.find((t) => t.name === 'listen')!.capabilities, ['mic'])
  assert.ok(r.agents.find((a) => a.name === 'V')!.capabilities.includes('mic'))
  assert.deepEqual(capabilities.whoReaches('speaker')!.functions, ['main'])
})

test('voice: what a session hears or says is model output: it may not reach an extern unapproved', () => {
  assert.throws(
    () => compile(`import js "./m.mjs"
extern fn run(cmd: string): string
voice agent V { model: "mock" }
fn main() {
  let s = V.open()
  match s.next() {
    Heard(t) => print(run(t))
    _ => {}
  }
}`, 'main.tin'),
    /a value from a model's reply reaches extern fn run/,
  )
})

test("voice: a session's saved conversation goes on in a text agent, another text agent's does not", async () => {
  const out = await lines(`${AGENT}
agent Writer { model: "mock" }
agent Other { model: "mock" }
fn main() {
  let s = Concierge.open()
  s.say("hello")
  loop { match s.next() { TurnDone => break, _ => {} } }
  print(Writer.restore(s.save()))
  print(Writer("and now in writing"))
  print(Other.restore(Writer.save()))
  s.stop()
}`)
  assert.deepEqual(out.slice(-3), ['Ok(2)', 'mock: and now in writing', 'Err("this is a saved conversation of agent Writer, and this is agent Other")'])
})

test('voice: s.see(image(...)) shows the model a picture; it answers the next thing said', async () => {
  const out = await lines(`voice agent Eyes {
  model: "mock"
  on said(t) => print("said: {t}")
}
fn main() {
  let s = Eyes.open()
  s.see(image("PNG".bytes(), "image/png"))
  s.say("what is this?")
  loop { match s.next() { TurnDone => s.stop(), HungUp(r) => break, _ => {} } }
}`)
  assert.deepEqual(out, ['said: mock: what is this? [picture: image/png, 3 bytes]'])
})

test('voice: see() takes a picture by its bytes; a URL, a file id or another part panics with the fix', async () => {
  const prog = (part: string) => `voice agent Eyes { model: "mock" }\nfn main() {\n  let s = Eyes.open()\n  s.see(${part})\n}`
  const url = await runTin(prog('imageUrl("https://e.x/a.png")'))
  assert.equal(url.kind, 'panic')
  assert.match(url.error!, /a voice session takes the picture's bytes: image\(bytes, "image\/png"\), not imageUrl \(fetch it first\)/)
  assert.match((await runTin(prog('imageFile("file_1")'))).error!, /not a file id/)
  assert.match((await runTin(prog('video("x".bytes(), "video/mp4")'))).error!, /a voice session is shown pictures: see\(image\(bytes, "image\/png"\)\), not a video part \(send its frames one by one as images\)/)
  assert.match((await runTin(prog('pdf("x".bytes())'))).error!, /not a document part/)
})

test('voice: effort: is the one request option a voice agent takes; it reaches the model at every start', async () => {
  const mock = new MockVoiceModel()
  const out = await lines(`voice agent Thinker {
  model: "openai-realtime:gpt-realtime-2.1"
  effort: xhigh
}
fn main() {
  let s = Thinker.open()
  s.stop()
  print("ok")
}`, { voice: { models: () => mock } })
  assert.deepEqual(out, ['ok'])
  assert.equal(mock.starts[0].effort, 'xhigh')
  await rejects(`voice agent V { model: "mock", effort: loud }\nfn main() {}`, 'effort: expected none, minimal, low, medium, high, xhigh, max')
  await rejects(`voice agent V { model: "mock", thinking: adaptive }\nfn main() {}`, "unknown voice agent field 'thinking' (expected model, system, voice, tools, restartAfter, effort, or an `on` handler)")
  // without effort: nothing is sent
  const quiet = new MockVoiceModel()
  await lines(`voice agent V { model: "mock" }\nfn main() {\n  let s = V.open()\n  s.stop()\n}`, { voice: { models: () => quiet } })
  assert.equal('effort' in quiet.starts[0], false)
})
