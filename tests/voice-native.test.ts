// Voice agents in native builds (src/wasi-voice.ts) against tin run and tin serve, offline:
// - the mock voice model: the same events, transcripts, handlers, token counts and audio lengths as tin run, for the voice
//   examples and the learn chapter, and talk() with a WAV file as the microphone and as the speaker (the same bytes);
// - openai-realtime against a fake Realtime server on 127.0.0.1 (ws, and wss with a self-signed certificate): the same
//   events as tin run and the same client events on the wire (session.update, input_image, items, response.create,
//   function_call_output, audio), and the server's side: transcripts of speech, barge-in, errors, a closed connection;
// - a native server's voice socket against tin serve's, with the same client: audio, pictures (2 MiB too), typed words,
//   messages it cannot use, approvals;
// - tinc writes the same runtime text as tin build (TINC_DUMP_NOJS).
// Skipped without wasm2c (and Mbed TLS for wss).
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { spawn, spawnSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import { mkdtempSync, readFileSync, writeFileSync, existsSync } from 'node:fs'
import { createServer } from 'node:http'
import { createServer as createHttps } from 'node:https'
import type { AddressInfo, Socket } from 'node:net'
import { tmpdir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import { findMbedtls, nativeAvailable } from '../src/native.ts'
import { concatPcm, encodeWav, silence, tone } from '../src/bidi.ts'
import { compileNoJs, noJsLast } from '../src/wasi-agents.ts'
import { compileWasiServer } from '../src/wasi-serve.ts'
import { shimDataEnd, shimTableEnd } from '../src/wasi.ts'
import { nativeTinc } from './tinc-native.ts'

const root = join(import.meta.dirname, '..')
const tin = join(root, 'bin/tin')
const dir = mkdtempSync(join(tmpdir(), 'tin-voice-native-'))
const skip = !nativeAvailable() ? 'wasm2c (wabt) is not installed' : false
const tlsSkip = skip || (!findMbedtls() ? 'Mbed TLS is not installed (sh scripts/install-native.sh tls)' : spawnSync('openssl', ['version']).status !== 0 ? 'openssl is not installed' : false)

const UNSET = '\u0000unset'
function run(cmd: string, args: string[], env: Record<string, string> = {}, cwd = dir): Promise<{ status: number | null; stdout: string; stderr: string }> {
  return new Promise((resolve) => {
    const all: Record<string, string | undefined> = { ...process.env, TIN_MESH_SCOUTING: 'off', ...env }
    // UNSET: not in the program's environment at all
    for (const [k, v] of Object.entries(all)) if (v === UNSET) delete all[k]
    const p = spawn(cmd, args, { cwd, env: all, stdio: ['ignore', 'pipe', 'pipe'] })
    let stdout = '', stderr = ''
    p.stdout.on('data', (d) => (stdout += d))
    p.stderr.on('data', (d) => (stderr += d))
    p.on('close', (status) => resolve({ status, stdout, stderr }))
  })
}
function build(file: string, out: string) {
  const b = spawnSync(tin, ['build', file, '--native', '-o', out], { encoding: 'utf8' })
  assert.equal(b.status, 0, b.stderr)
}

/** Every event of a session, as a line (the probe programs print with it). */
const SHOW = `fn show(e: VoiceEvent): string => match e {
  Connected(m) => "Connected({m})"
  Speech(a) => "Speech({a.seconds().fixed(2)}, {a.rate()})"
  Hearing(t) => "Hearing({t})"
  Heard(t) => "Heard({t})"
  Saying(t) => "Saying({t})"
  Said(t) => "Said({t})"
  Wrote(t) => "Wrote({t})"
  CallingTool { name, input } => "CallingTool({name}, {input})"
  ToolReturned { name, output, ok } => "ToolReturned({name}, {output}, {ok})"
  BargedIn => "BargedIn"
  TurnDone => "TurnDone"
  TokensUsed { input, output } => "TokensUsed({input}, {output})"
  RestartSoon(n) => "RestartSoon({n})"
  Reconnected { reason, interrupted } => "Reconnected({reason}, {interrupted})"
  HungUp(r) => "HungUp({r})"
}
`

// ── the mock voice model ──

const MOCK_PROBE = `/// The weather in a city.
tool fn weather(city: string): string => "18C and clear in {city}"
/// Book a table. A person approves it.
guarded tool fn book(place: string): string => "booked {place}"

voice agent Concierge {
  model: "mock"
  system: "Short answers."
  voice: "marin"
  tools: [weather, book]
  on heard(t) => print("  on heard {t}")
  on said(t) => print("  on said {t}")
  on toolCall(n, i) => print("  on toolCall {n} {i}")
  on toolResult(n, o, ok) => print("  on toolResult {n} {o} {ok}")
}
${SHOW}
fn call(s: Session) {
  var said = 0
  loop {
    let e = s.next()
    print(show(e))
    match e {
      Said(_) => said += 1
      TurnDone => if said > 0 { s.stop() }
      HungUp(_) => break
      _ => {}
    }
  }
}

fn main() {
  let s = Concierge.open()
  s.say("What is the weather in 'Lisbon'?")
  call(s)
  print(s.save())
  // speech the mock hears: a tone, then quiet (its VAD), at another rate than the model's
  let a = Concierge.open()
  a.send(tone(300Hz, 500ms))
  a.send(silence(500ms))
  call(a)
  // a guarded tool: denied without a person, the model hears why
  let b = Concierge.open()
  b.say("book 'Chez Ada'")
  call(b)
  // after a stop, HungUp again and again; audio values
  print(show(b.next()))
  let t = tone(440Hz, 250ms)
  print("{t} {t.rate()} {t.level() > 0.1} {silence(1s).level()}")
}
`

test('native voice on the mock model prints what tin run prints: events, handlers, tools, approvals, save, the examples', { skip, timeout: 300_000 }, async () => {
  const probe = join(dir, 'probe.tin')
  writeFileSync(probe, MOCK_PROBE)
  const files = [probe, ...['examples/agents/13-voice.tin', 'examples/gallery/10-voice-concierge.tin', 'examples/learn/29-voice/session.tin', 'examples/learn/29-voice/handlers.tin', 'examples/learn/29-voice/see.tin', 'examples/learn/29-voice/task-1.solution.tin'].map((f) => join(root, f))]
  for (const f of files) {
    const exe = join(dir, 'm' + files.indexOf(f))
    build(f, exe)
    const [node, native] = [await run(tin, ['run', f, '--no-env-file']), await run(exe, [])]
    assert.equal(native.stdout, node.stdout, `${f}: ${native.stderr}`)
    assert.equal(native.stderr, node.stderr, f)
    assert.equal(native.status, node.status, f)
    if (f === probe) {
      assert.match(native.stdout, /ToolReturned\(weather, 18C and clear in Lisbon, true\)\nTurnDone\nSaying/)
      assert.match(native.stdout, /Heard\(\(0\.5 s of speech\)\)/)
      assert.match(native.stdout, /ToolReturned\(book, Tool call not approved\. Do not retry it; continue without it\., false\)/)
      assert.match(native.stdout, /\nAudio\(0\.25s\) 24000 true 0\.0\n$/)
    }
  }
  // approved by TIN_APPROVE natively, by --yes under tin run
  const exe = join(dir, 'm0')
  const [yes, native] = [await run(tin, ['run', probe, '--no-env-file', '--yes']), await run(exe, [], { TIN_APPROVE: 'book' })]
  assert.equal(native.stdout, yes.stdout)
  assert.match(native.stdout, /ToolReturned\(book, booked Chez Ada, true\)/)
})

test('talk() with a WAV file as the microphone and the speaker: the same transcript and the same WAV bytes as tin run', { skip, timeout: 300_000 }, async () => {
  const mic = join(dir, 'q.wav')
  writeFileSync(mic, encodeWav(concatPcm([silence(0.2, 16000), tone(300, 0.6, 16000), silence(0.5, 16000)])))
  const f = join(root, 'examples/agents/14-call.tin')
  const exe = join(dir, 'call')
  build(f, exe)
  const [node, native] = [await run(tin, ['run', f, '--no-env-file', '--mic', mic, '--speaker', join(dir, 'node.wav')]), await run(exe, [], { TIN_MIC: mic, TIN_SPEAKER: join(dir, 'native.wav') })]
  assert.equal(native.stdout, node.stdout, native.stderr)
  assert.equal(native.stdout, readFileSync(join(root, 'tests/expected/agents-14-call.out'), 'utf8'))
  assert.ok(readFileSync(join(dir, 'native.wav')).equals(readFileSync(join(dir, 'node.wav'))), 'the same WAV bytes')
  // a program that reads the microphone and plays it back itself, and what a missing or wrong file says
  const loop = join(dir, 'loop.tin')
  writeFileSync(loop, `fn main() {
  let m = mic()
  let o = speaker()
  var n = 0
  var secs = 0.0
  loop {
    match m.read() {
      Some(a) => {
        o.play(a)
        n += 1
        secs = secs + a.seconds()
      }
      None => break
    }
  }
  print("{n} chunks, {secs.fixed(2)} s")
}
`)
  const lexe = join(dir, 'loop')
  build(loop, lexe)
  const [ln, lv] = [await run(tin, ['run', loop, '--no-env-file', '--mic', mic, '--speaker', join(dir, 'ln.wav')]), await run(lexe, [], { TIN_MIC: mic, TIN_SPEAKER: join(dir, 'lv.wav') })]
  assert.equal(lv.stdout, ln.stdout, lv.stderr)
  assert.equal(lv.stdout, '13 chunks, 1.30 s\n')
  assert.ok(readFileSync(join(dir, 'lv.wav')).equals(readFileSync(join(dir, 'ln.wav'))), 'the same WAV bytes, resampled to 24 kHz')
  // a WAV written as it streamed (OpenAI's speech API, ffmpeg to a pipe) gives 0xFFFFFFFF for its sizes: "to the end"
  const streamed = Buffer.from(readFileSync(mic))
  streamed.writeUInt32LE(0xffffffff, 4)
  streamed.writeUInt32LE(0xffffffff, streamed.indexOf('data') + 4)
  writeFileSync(join(dir, 'streamed.wav'), streamed)
  const [sn, sv] = [await run(tin, ['run', loop, '--no-env-file', '--mic', join(dir, 'streamed.wav'), '--speaker', join(dir, 'sn.wav')]), await run(lexe, [], { TIN_MIC: join(dir, 'streamed.wav'), TIN_SPEAKER: join(dir, 'sv.wav') })]
  assert.equal(sv.stdout, sn.stdout, sv.stderr)
  assert.equal(sv.stdout, '13 chunks, 1.30 s\n')
  writeFileSync(join(dir, 'not.wav'), 'hello')
  const bad = await run(lexe, [], { TIN_MIC: join(dir, 'not.wav'), TIN_SPEAKER: join(dir, 'x.wav') })
  assert.equal(bad.status, 1)
  assert.match(bad.stderr, /runtime error: not a WAV file/)
  // raw 24 kHz PCM16 on stdin (--mic -)
  const pcm = tone(300, 0.35, 24000).samples
  const piped = spawnSync(lexe, [], { input: Buffer.from(pcm.buffer), env: { ...process.env, TIN_MIC: '-', TIN_SPEAKER: join(dir, 'p.wav') }, encoding: 'utf8' })
  assert.match(piped.stdout, /chunks?, 0\.35 s\n$/, piped.stderr)
  // no file and no sox: what to do
  const none = await run(lexe, [], { TIN_MIC: '', PATH: '/usr/bin:/bin' })
  assert.equal(none.status, 1)
  assert.match(none.stderr, /panic: no microphone backend: install sox \(`brew install sox`\), or give a file with `--mic input\.wav`/)
})

test('a speaker through sox: play is fed in real time, and a mic through rec (fake sox on the PATH)', { skip, timeout: 300_000 }, async () => {
  const bin = join(dir, 'fakesox')
  spawnSync('mkdir', ['-p', bin])
  // rec gives 0.3 s of a loud tone and then ends; play writes what it was given to a file
  const tonePcm = join(dir, 'tone.pcm')
  writeFileSync(tonePcm, Buffer.from(tone(300, 0.3, 24000).samples.buffer))
  writeFileSync(join(bin, 'rec'), `#!/bin/sh\n[ "$1" = --version ] && exit 0\ncat '${tonePcm}'\n`, { mode: 0o755 })
  writeFileSync(join(bin, 'play'), `#!/bin/sh\ncat >> '${join(dir, 'played.pcm')}'\n`, { mode: 0o755 })
  const exe = join(dir, 'loop')
  const r = await run(exe, [], { TIN_MIC: '', TIN_SPEAKER: '', PATH: `${bin}:/usr/bin:/bin` })
  assert.equal(r.stdout, '1 chunks, 0.30 s\n', r.stderr)
  // what play was given: the same samples, at 24 kHz
  for (let i = 0; i < 50 && !existsSync(join(dir, 'played.pcm')); i++) await new Promise((r) => setTimeout(r, 20))
  await new Promise((r) => setTimeout(r, 200))
  assert.ok(readFileSync(join(dir, 'played.pcm')).equals(readFileSync(tonePcm)))
})

// ── openai-realtime against a fake server ──

interface Seen { urls: string[]; auth: string[]; protocols: string[]; events: any[] }

/**
 * A Realtime server: answers response.create with a spoken reply (a tool call first in /tool/...), hears speech after a
 * second of appended audio (speech_started, committed, the transcription), interrupts a long reply in /barge/..., and
 * fails in /error/... (an error event) and /close/... (closes with 4000).
 */
function realtime(tls?: { key: Buffer; cert: Buffer }) {
  const seen: Seen = { urls: [], auth: [], protocols: [], events: [] }
  const server = tls ? createHttps(tls) : createServer()
  server.on('upgrade', (req: { url?: string; headers: Record<string, string | string[] | undefined> }, sock: Socket) => {
    sock.on('error', () => {})
    const url = req.url ?? ''
    // End the probe even if it never receives the expected interruption.
    if (url.startsWith('/barge/')) sock.setTimeout(15_000, () => sock.destroy())
    seen.urls.push(url)
    seen.auth.push(String(req.headers.authorization ?? ''))
    seen.protocols.push(String(req.headers['sec-websocket-protocol'] ?? ''))
    const accept = createHash('sha1').update(req.headers['sec-websocket-key'] + '258EAFA5-E914-47DA-95CA-C5AB0DC85B11').digest('base64')
    sock.write(`HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Accept: ${accept}\r\nSec-WebSocket-Protocol: realtime\r\n\r\n`)
    const frame = (op: number, data: Buffer) => {
      const n = data.length
      const head = n < 126 ? Buffer.from([0x80 | op, n]) : n < 65536 ? Buffer.from([0x80 | op, 126, n >> 8, n & 255]) : Buffer.concat([Buffer.from([0x80 | op, 127]), (() => { const b = Buffer.alloc(8); b.writeBigUInt64BE(BigInt(n)); return b })()])
      return Buffer.concat([head, data])
    }
    const emit = (e: unknown) => sock.write(frame(1, Buffer.from(JSON.stringify(e))))
    const b64 = (secs: number) => Buffer.from(tone(300, secs, 24000).samples.buffer).toString('base64')
    let n = 0, appended = 0, heard = 0
    const respond = (toolFirst: boolean) => {
      const id = `resp_${++n}`
      emit({ type: 'response.created', response: { id } })
      if (toolFirst) {
        emit({ type: 'response.output_item.done', response_id: id, item: { type: 'function_call', status: 'completed', call_id: 'call_1', name: 'weather', arguments: '{"city":"Paris"}' } })
        emit({ type: 'response.done', response: { id, status: 'completed', output: [], usage: { input_tokens: 10, output_tokens: 2, total_tokens: 12 } } })
        return
      }
      const text = 'It is sunny.'
      const parts = url.startsWith('/barge/') ? 20 : 2
      emit({ type: 'response.output_audio_transcript.delta', response_id: id, item_id: 'i1', content_index: 0, delta: text.slice(0, 5) })
      for (let k = 0; k < parts; k++) emit({ type: 'response.output_audio.delta', response_id: id, delta: b64(0.1) })
      emit({ type: 'response.output_audio_transcript.delta', response_id: id, item_id: 'i1', content_index: 0, delta: text.slice(5) })
      emit({ type: 'response.output_audio.done', response_id: id })
      emit({ type: 'response.done', response: { id, status: 'completed', output: [{ type: 'message', role: 'assistant', content: [{ type: 'output_audio', transcript: text }] }], usage: { input_tokens: 30, output_tokens: 20, total_tokens: 50 } } })
    }
    let buf = Buffer.alloc(0)
    sock.on('data', (d: Buffer) => {
      buf = Buffer.concat([buf, d])
      for (;;) {
        if (buf.length < 2) return
        const op = buf[0] & 15
        let len = buf[1] & 127, at = 2
        if (len === 126) { if (buf.length < 4) return; len = buf.readUInt16BE(2); at = 4 }
        else if (len === 127) { if (buf.length < 10) return; len = Number(buf.readBigUInt64BE(2)); at = 10 }
        if (buf.length < at + 4 + len) return
        const mask = buf.subarray(at, at + 4)
        const data = Buffer.from(buf.subarray(at + 4, at + 4 + len).map((b, i) => b ^ mask[i % 4]))
        buf = buf.subarray(at + 4 + len)
        if (op === 8) return void (sock.write(frame(8, Buffer.from([3, 232]))), sock.end())
        if (op !== 1) continue
        const e = JSON.parse(data.toString())
        seen.events.push(e.type === 'input_audio_buffer.append' ? { type: e.type, bytes: Buffer.from(e.audio, 'base64').length } : e)
        if (e.type === 'session.update' && url.startsWith('/close/')) return void (sock.write(frame(8, Buffer.concat([Buffer.from([0x0f, 0xa0]), Buffer.from('bye')]))), sock.end())
        if (e.type === 'response.create') {
          if (url.startsWith('/error/')) emit({ type: 'error', error: { type: 'invalid_request_error', code: 'invalid_value', message: "Invalid value: 'loud'." } })
          else respond(url.startsWith('/tool/') && n === 0)
        }
        if (e.type === 'input_audio_buffer.append') {
          appended += Buffer.from(e.audio, 'base64').length
          // speech: once at the start of a stretch, then a turn after a second of it; while a reply plays, a barge-in
          if (heard === 0 || (url.startsWith('/barge/') && heard === 2)) { heard++; emit({ type: 'input_audio_buffer.speech_started', item_id: `item_u${heard}` }) }
          if (appended >= 48000 && heard === 1) {
            heard = 2
            emit({ type: 'input_audio_buffer.committed', item_id: 'item_u1' })
            emit({ type: 'conversation.item.input_audio_transcription.completed', item_id: 'item_u1', transcript: 'what is the weather in Paris' })
            respond(false)
          }
        }
      }
    })
  })
  return new Promise<{ port: number; seen: Seen; close: () => void }>((resolve) => server.listen(0, '127.0.0.1', () => resolve({ port: (server.address() as AddressInfo).port, seen, close: () => (server.closeAllConnections?.(), server.close()) })))
}

const PNG = '89504e470d0a1a0a0000000d4948445200000001000000010802000000907753de0000000c4944415478da63b8212d0d0002dd010fcdb217be0000000049454e44ae426082'

const RT_PROBE = `/// The weather in a city.
tool fn weather(city: string): string => "18C and clear in {city}"

voice agent Concierge {
  model: "openai-realtime:gpt-realtime-2.1"
  system: "Be brief."
  voice: "marin"
  effort: low
  tools: [weather]
  on toolCall(n, i) => print("  on toolCall {n} {i}")
  on said(t) => print("  on said {t}")
  on bargeIn() => print("  on bargeIn")
}
${SHOW}
fn main() {
  let s = Concierge.open()
  let interrupt = args().len > 0 && args()[0] == "speak"
  if interrupt {
    // a second of speech, then quiet: the server hears it; then more while the reply plays (a barge-in, in /barge/)
    for i in 0..10 { s.send(tone(300Hz, 100ms)) }
    for i in 0..3 { s.send(silence(100ms)) }
  } else {
    s.see(image(hexBytes("${PNG}").unwrap(), "image/png"))
    s.say("weather in Paris?")
  }
  var said = 0
  var spoke = 0
  loop {
    let e = s.next()
    print(show(e))
    match e {
      Speech(_) => {
        spoke += 1
        if spoke == 1 && interrupt { for i in 0..3 { s.send(tone(300Hz, 100ms)) } }
      }
      Said(_) => said += 1
      BargedIn => s.stop()
      // The server can finish generating audio while it still plays. Wait for the
      // interruption even if speech_started arrives in a separate socket read.
      TurnDone => if said > 0 && !interrupt { s.stop() }
      HungUp(_) => break
      _ => {}
    }
  }
  print(s.save())
}
`

/** item ids are a clock and a counter: the rest of each client event must be the same */
const wire = (events: any[]) => JSON.stringify(events).replace(/"id":"item_[a-z0-9]+"/g, '"id":"ITEM"')

async function realtimeBoth(env: { node: Record<string, string>; native: Record<string, string> }, base: (port: number) => string, path: string, args: string[] = []) {
  const f = join(dir, 'rt.tin')
  writeFileSync(f, RT_PROBE)
  const exe = join(dir, 'rt')
  if (!existsSync(exe)) build(f, exe)
  const s1 = await realtime(env.node.TLS_KEY ? { key: readFileSync(env.node.TLS_KEY), cert: readFileSync(env.node.TLS_CERT) } : undefined)
  const s2 = await realtime(env.native.TLS_KEY ? { key: readFileSync(env.native.TLS_KEY), cert: readFileSync(env.native.TLS_CERT) } : undefined)
  try {
    const key = { OPENAI_API_KEY: 'sk-test-0123', OPENAI_REALTIME_TRANSCRIBE: UNSET, OPENAI_ORG_ID: UNSET, OPENAI_PROJECT_ID: UNSET }
    const node = await run(tin, ['run', f, '--no-env-file', ...(args.length ? ['--', ...args] : [])], { ...key, ...env.node, OPENAI_REALTIME_URL: base(s1.port) + path })
    const native = await run(exe, args, { ...key, ...env.native, OPENAI_REALTIME_URL: base(s2.port) + path })
    return { node, native, wire: [s1.seen, s2.seen] }
  } finally {
    s1.close()
    s2.close()
  }
}

test('openai-realtime natively, against a fake server over ws://: the events and the client events of tin run', { skip, timeout: 300_000 }, async () => {
  const base = (port: number) => `ws://127.0.0.1:${port}`
  // a picture, typed words, a function call, its output, the answer
  const tool = await realtimeBoth({ node: {}, native: {} }, base, '/tool/v1/realtime')
  assert.equal(tool.native.stdout, tool.node.stdout, tool.native.stderr)
  assert.equal(tool.native.status, 0)
  assert.match(tool.native.stdout, /CallingTool\(weather, \{"city":"Paris"\}\)\nToolReturned\(weather, 18C and clear in Paris, true\)\nTokensUsed\(10, 2\)\nTurnDone\nSaying\(It is\)\nSpeech\(0\.10, 24000\)/)
  const [n, v] = tool.wire
  assert.equal(wire(v.events), wire(n.events))
  assert.deepEqual(v.urls, ['/tool/v1/realtime?model=gpt-realtime-2.1'])
  assert.deepEqual(v.auth, ['Bearer sk-test-0123'])
  assert.deepEqual(v.protocols, n.protocols)
  const update = v.events[0]
  assert.equal(update.type, 'session.update')
  assert.deepEqual(update.session.reasoning, { effort: 'low' })
  assert.equal(update.session.audio.output.voice, 'marin')
  assert.deepEqual(update.session.audio.input.transcription, { model: 'gpt-4o-mini-transcribe' })
  assert.equal(v.events[1].item.content[0].type, 'input_image')
  assert.match(v.events[1].item.content[0].image_url, /^data:image\/png;base64,iVBOR/)
  assert.deepEqual(v.events.filter((e) => e.item?.type === 'function_call_output').map((e) => [e.item.call_id, e.item.output]), [['call_1', '18C and clear in Paris']])
  // speech: audio appended as PCM16 at 24 kHz, the server's transcript of it, then a barge-in while the reply plays
  const speech = await realtimeBoth({ node: {}, native: {} }, base, '/barge/v1/realtime', ['speak'])
  assert.equal(speech.native.stdout, speech.node.stdout, speech.native.stderr)
  assert.match(speech.native.stdout, /Hearing\(what is the weather in Paris\)\nHeard\(what is the weather in Paris\)/)
  assert.match(speech.native.stdout, /  on bargeIn\nBargedIn\n/)
  assert.equal(wire(speech.wire[1].events), wire(speech.wire[0].events))
  assert.deepEqual(speech.wire[1].events.filter((e) => e.type === 'input_audio_buffer.append').map((e) => e.bytes).slice(0, 2), [4800, 4800])
  // the server's error, and a connection it closes: the same runtime errors
  for (const path of ['/error/v1/realtime', '/close/v1/realtime']) {
    const r = await realtimeBoth({ node: {}, native: {} }, base, path)
    assert.equal(r.native.stdout, r.node.stdout, path)
    assert.equal(r.native.stderr, r.node.stderr, path)
    assert.equal(r.native.status, 1, path)
  }
  // no key: what is needed
  const nokey = await run(join(dir, 'rt'), [], { OPENAI_API_KEY: '' })
  assert.equal(nokey.status, 1)
  assert.equal(nokey.stderr, '\npanic: openai-realtime needs OPENAI_API_KEY\n')
})

test('openai-realtime natively over wss:// trusts SSL_CERT_FILE, as tin run trusts NODE_EXTRA_CA_CERTS', { skip: tlsSkip, timeout: 300_000 }, async () => {
  const key = join(dir, 'key.pem'), cert = join(dir, 'cert.pem')
  const g = spawnSync('openssl', ['req', '-x509', '-newkey', 'ec', '-pkeyopt', 'ec_paramgen_curve:prime256v1', '-pkeyopt', 'ec_param_enc:named_curve', '-nodes', '-keyout', key, '-out', cert,
    '-days', '2', '-subj', '/CN=localhost', '-addext', 'subjectAltName=DNS:localhost,IP:127.0.0.1'], { encoding: 'utf8' })
  assert.equal(g.status, 0, g.stderr)
  const tls = { TLS_KEY: key, TLS_CERT: cert }
  const r = await realtimeBoth({ node: { ...tls, NODE_EXTRA_CA_CERTS: cert }, native: { ...tls, SSL_CERT_FILE: cert } }, (port) => `wss://localhost:${port}`, '/tool/v1/realtime')
  assert.equal(r.native.stdout, r.node.stdout, r.native.stderr)
  assert.match(r.native.stdout, /Said\(It is sunny\.\)/)
  assert.equal(wire(r.wire[1].events), wire(r.wire[0].events))
})

// ── a native server's voice socket against tin serve's ──

const APP = `/// The time in a city.
tool fn clock(city: string): string => "12:00 in {city}"
/// Book a table. A person approves it.
guarded tool fn book(place: string): string => "booked {place}"

agent Helper {
  model: "mock"
  tools: [clock]
}

voice agent Talker {
  model: "mock"
  tools: [clock, book]
}

voice agent Eyes { model: "mock" }

server App grants [net.listen, model] {
  ws "/talk" = Talker
  agents: [Helper, Talker, Eyes]
}
`

const PNGB = Buffer.from(PNG, 'hex')
const J = JSON.stringify
const speechChunks = () => Array.from({ length: 15 }, (_, c) => {
  const s = new Int16Array(1600)
  if (c < 10) for (let i = 0; i < 1600; i++) s[i] = Math.round(0.3 * 32767 * Math.sin((2 * Math.PI * 440 * (c * 1600 + i)) / 16000))
  return s.buffer
})

/** One call on a voice socket: what the client sends (it may wait for events), the JSON events, the audio bytes, the close code. */
function call(url: string, script: (ws: WebSocket, next: (p: (e: any) => boolean) => Promise<any>) => unknown): Promise<{ events: any[]; audio: number; close: number }> {
  return new Promise((resolve, reject) => {
    const ws = new WebSocket(url)
    ws.binaryType = 'arraybuffer'
    const events: any[] = []
    let audio = 0
    const waiting: { p: (e: any) => boolean; done: (e: any) => void }[] = []
    const timer = setTimeout(() => (ws.close(), reject(new Error(`no close after 30 s: ${J(events)}`))), 30000)
    const next = (p: (e: any) => boolean) => new Promise<any>((done) => {
      const seen = events.find(p)
      if (seen) return done(seen)
      waiting.push({ p, done })
    })
    ws.onopen = () => void script(ws, next)
    ws.onmessage = (m) => {
      if (typeof m.data !== 'string') return void (audio += (m.data as ArrayBuffer).byteLength)
      const e = JSON.parse(m.data)
      events.push(e)
      for (const w of waiting.splice(0)) (w.p(e) ? w.done(e) : waiting.push(w))
    }
    ws.onclose = (e) => (clearTimeout(timer), resolve({ events, audio, close: e.code }))
    ws.onerror = () => {}
  })
}

function listening(cmd: string, args: string[], cwd: string, env: Record<string, string> = {}): Promise<{ base: string; stop: () => void }> {
  return new Promise((resolve, reject) => {
    const p = spawn(cmd, args, { cwd, env: { ...process.env, TIN_MESH_SCOUTING: 'off', ...env } })
    let out = ''
    const timer = setTimeout(() => (p.kill(), reject(new Error(`not listening after 60 s:\n${out}`))), 60000)
    const on = (d: Buffer) => {
      out += d
      const m = /(?:on|listening on) (http:\/\/(?:127\.0\.0\.1|localhost):\d+)/.exec(out)
      if (m) (clearTimeout(timer), resolve({ base: m[1].replace('localhost', '127.0.0.1'), stop: () => p.kill('SIGTERM') }))
    }
    p.stdout.on('data', on)
    p.stderr.on('data', on)
    p.on('exit', (code) => (clearTimeout(timer), reject(new Error(`exited (${code}):\n${out}`))))
  })
}

test("a native server's voice socket answers as tin serve's: audio, pictures, typed words, errors, approvals", { skip, timeout: 600_000 }, async () => {
  const d = mkdtempSync(join(tmpdir(), 'tin-voice-srv-'))
  writeFileSync(join(d, 'app.tin'), APP)
  const exe = join(d, 'app')
  build(join(d, 'app.tin'), exe)
  const port = 20000 + Math.floor(Math.random() * 20000)
  const native = await listening(exe, ['--port', String(port)], d)
  const node = await listening(process.execPath, [tin, 'serve', 'app.tin', '--port', '0'], d)
  try {
    const both = async (path: string, script: Parameters<typeof call>[1]) => {
      const [a, b] = [await call(node.base.replace(/^http/, 'ws') + path, script), await call(native.base.replace(/^http/, 'ws') + path, script)]
      return { node: a, native: b }
    }
    const scripts: [string, string, Parameters<typeof call>[1]][] = [
      ['speech', '/talk?rate=16000', (ws) => { for (const c of speechChunks()) ws.send(c); ws.send(J({ type: 'end' })) }],
      ['a picture and typed words', '/agents/Eyes/ws', (ws) => { ws.send(J({ type: 'image', mediaType: 'image/png', data: PNGB.toString('base64'), id: 'frame-1' })); ws.send(J({ type: 'text', text: 'what is this?' })); ws.send(J({ type: 'end' })) }],
      ['a 2 MiB picture, a data: URL, a message that is not JSON', '/talk', (ws) => {
        ws.send(J({ type: 'image', mediaType: 'image/png', data: Buffer.concat([PNGB, Buffer.alloc((2 << 20) - PNGB.length)]).toString('base64'), id: 'big' }))
        ws.send(J({ type: 'image', url: `data:image/png;base64,${PNGB.toString('base64')}` }))
        ws.send('{not json')
        ws.send(J({ type: 'text', text: 'what is this?' }))
        ws.send(J({ type: 'end' }))
      }],
      ['a tool', '/talk', (ws) => { ws.send(J({ type: 'text', text: "what is the clock in 'Oslo'?" })); ws.send(J({ type: 'end' })) }],
      ['nothing at all', '/talk', (ws) => ws.send(J({ type: 'end' }))],
      ['messages it cannot use', '/agents/Eyes/ws', async (ws, next) => {
        const gif = Buffer.from('GIF89a\x01\x00\x01\x00', 'latin1').toString('base64')
        const jpeg = Buffer.concat([Buffer.from([0xff, 0xd8, 0xff, 0xe0]), Buffer.alloc(60)]).toString('base64')
        for (const m of ['{bad', J([1, 2]), J({ text: 'no type' }), J({ type: 'audio', data: 'AAAA' }), J({ type: 'text' }), J({ type: 'text', text: '   ' }), J({ type: 'image', id: { x: 1 }, mediaType: 'image/png', data: PNGB.toString('base64') }),
          J({ type: 'image', mediaType: 'image/png' }), J({ type: 'image', data: PNGB.toString('base64') }), J({ type: 'image', mediaType: 'image/png', data: 'not base64!' }), J({ type: 'image', mediaType: 'image/png', data: '' }),
          J({ type: 'image', mediaType: 'image/gif', data: gif }), J({ type: 'image', mediaType: 'image/jpg', data: jpeg }), J({ type: 'image', mediaType: 'image/png', data: jpeg }), J({ type: 'image', mediaType: 'image/png', data: gif }),
          J({ type: 'image', mediaType: 'image/jpeg', data: Buffer.from('<html>hi</html>').toString('base64') }), J({ type: 'image', url: 'https://example.com/cat.png' }), J({ type: 'image', url: '//example.com/cat.png' }),
          J({ type: 'image', url: `data:image/png,${PNGB.toString('base64')}` }), J({ type: 'image', url: 5 }), J({ type: 'image', url: `data:image/png;base64,${PNGB.toString('base64')}`, data: PNGB.toString('base64') }),
          J({ type: 'image', url: `data:image/png;base64,${PNGB.toString('base64')}`, mediaType: 'image/jpeg', id: 7 })]) ws.send(m)
        await next((e) => e.type === 'error' && e.id === 7)
        ws.send(J({ type: 'text', text: 'still there?' }))
        ws.send(J({ type: 'end' }))
      }],
      ['an approval, yes', '/talk', async (ws, next) => {
        ws.send(J({ type: 'text', text: "book 'Chez Ada'" }))
        const q = await next((e) => e.type === 'approve')
        ws.send(J({ type: 'approve', id: q.id, ok: true }))
        ws.send(J({ type: 'end' }))
      }],
      ['an approval, no', '/talk', async (ws, next) => {
        ws.send(J({ type: 'text', text: "book 'Chez Ada'" }))
        const q = await next((e) => e.type === 'approve')
        ws.send(J({ type: 'approve', id: q.id, ok: false }))
        ws.send(J({ type: 'end' }))
      }],
    ]
    for (const [what, path, script] of scripts) {
      const r = await both(path, script)
      assert.deepEqual(r.native.events, r.node.events, `${what}: ${J(r.native.events)}`)
      assert.equal(r.native.audio, r.node.audio, what)
      assert.equal(r.native.close, r.node.close, what)
      if (what === 'speech') assert.equal(r.native.events.at(-1).transcript, 'user: (1.0 s of speech)\nassistant: mock: (1.0 s of speech)')
      if (what.startsWith('a 2 MiB')) assert.deepEqual(r.native.events.find((e) => e.type === 'seen'), { type: 'seen', mediaType: 'image/png', bytes: 2 << 20, id: 'big' })
      if (what === 'an approval, yes') assert.ok(r.native.events.some((e) => e.type === 'tool_result' && e.output === 'booked Chez Ada' && e.ok), J(r.native.events))
    }
    // its description, and no POST
    for (const s of [node, native]) {
      const info = await (await fetch(s.base + '/agents/Talker')).json()
      assert.deepEqual(info, { name: 'Talker', description: '', voice: true, tools: ['clock', 'book'], endpoints: { ws: '/agents/Talker/ws' } })
      const post = await fetch(s.base + '/agents/Talker', { method: 'POST', body: 'hi' })
      assert.equal(post.status, 400)
      assert.match((await post.json()).error, /Talker is a voice agent: open a WebSocket to \/agents\/Talker\/ws and send PCM16 audio/)
    }
    assert.deepEqual(await (await fetch(native.base + '/')).json(), await (await fetch(node.base + '/')).json())
  } finally {
    native.stop()
    node.stop()
  }
})

// ── tinc ──

test('tinc build --native writes the voice runtime tin build writes, for programs and for a server', { skip, timeout: 600_000 }, () => {
  const t = nativeTinc()
  const d = mkdtempSync(join(tmpdir(), 'tinc-voice-'))
  const progs: Record<string, string> = { 'probe.tin': MOCK_PROBE, 'rt.tin': RT_PROBE, 'call.tin': readFileSync(join(root, 'examples/agents/14-call.tin'), 'utf8'), 'app.tin': APP }
  for (const [name, src] of Object.entries(progs)) {
    const f = join(d, name)
    writeFileSync(f, src)
    const server = name === 'app.tin'
    if (server) compileWasiServer(src, f, { dataStart: shimDataEnd('abiserve'), tableStart: shimTableEnd('abiserve'), backtrace: true, deployed: true, sourceDir: dirname(resolve(f)) }, true)
    else compileNoJs(src, f, { deployed: true, dataStart: shimDataEnd('abi'), backtrace: true, sourceDir: dirname(resolve(f)) })
    const want = server ? noJsLast.serve + '\n' + noJsLast.source + '\n' : noJsLast.source + '\n'
    const r = spawnSync(t.exe, ['build', name, '--native', '-o', name + '.exe'], { cwd: d, encoding: 'utf8', env: { ...t.env, PWD: d, TINC_DUMP_NOJS: '1' }, timeout: 300000 })
    assert.equal(r.status, 0, r.stderr.slice(-2000))
    assert.ok(r.stderr.startsWith(want), name)
  }
  // tinc run --mic / --speaker: the transcript and the WAV of tin run
  const mic = join(d, 'q.wav')
  writeFileSync(mic, encodeWav(concatPcm([silence(0.2, 24000), tone(300, 0.6, 24000), silence(0.5, 24000)])))
  const r = spawnSync(t.exe, ['run', 'call.tin', '--mic', mic, '--speaker', 'out.wav'], { cwd: d, encoding: 'utf8', env: { ...t.env, PWD: d }, timeout: 300000 })
  assert.equal(r.stdout, readFileSync(join(root, 'tests/expected/agents-14-call.out'), 'utf8'), r.stderr)
  assert.equal(readFileSync(join(d, 'out.wav')).subarray(0, 4).toString(), 'RIFF')
  // a speaker file that would overwrite the program is refused, as tin run refuses it
  const guard = spawnSync(t.exe, ['run', 'call.tin', '--speaker', 'call.tin'], { cwd: d, encoding: 'utf8', env: { ...t.env, PWD: d, TINC_AS: 'tin' } })
  assert.equal(guard.status, 2)
  assert.match(guard.stderr, /^tin run: --speaker: not writing call\.tin: that is a Tin source file name/)
})
