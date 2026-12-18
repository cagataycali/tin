// Voice agents without JavaScript (native builds): the talking-agent runtime of src/voice-host.ts, src/bidi.ts,
// src/bidi-mock.ts, src/openai-realtime.ts and src/audio-node.ts, written as Tin source and compiled into the program
// (compileNoJs, src/wasi-agents.ts; a native server's voice socket, src/wasi-serve.ts). compiler/nojs.tin writes the
// same text for tinc (scripts/gen-std-source.ts carries it there as data).
//
// How it is wired: the program compiles exactly as under tin run (the voice_* and audio_* host imports, typed and
// capability-checked as there), and this source defines one function `__tin_host_<name>` per import, with the import's
// signature. The linker (src/wasi.ts OWN_HOST) answers the module's import with its own function, so nothing of the
// checker or of the program's code changes between hosts.
//
// What it does, as the JavaScript host does it:
// - A session (BidiSession): the provider's events folded into the program's VoiceEvent values, in the same order;
//   `on` handlers before next() hands an event on; the conversation kept (save() gives the A.save() shape); tools of a
//   tool group run after its CallingTool events were handed out, and the results go back to the model together. A
//   tool's ToolReturned comes before what the model sent meanwhile (CallingTool, ToolReturned, TurnDone, as tin run
//   gives it for a tool that cannot pause), a guarded tool's after it (its question to a person waited, as there);
//   restarts on the provider's limit or the agent's restartAfter, with RestartSoon and Reconnected.
// - Failures: what tin run reports as the program's panic (no key, not a voice agent, no such provider) is one here;
//   a session's error is a runtime error, or inside a tool that tool's error; a server's socket says either in its error.
// - "mock" (src/bidi-mock.ts): the same transcripts, tool calls, token counts and audio (a 440 Hz tone, 60 ms per
//   character, in 100 ms chunks), the energy VAD with 400 ms of quiet, pictures named in the next answer, barge-in.
// - "openai-realtime:<model>" (src/openai-realtime.ts): the GA Realtime API over wsConnect (wss, Mbed TLS):
//   session.update with server VAD, transcription and the agent's effort, audio in and out as base64 PCM16 at 24 kHz,
//   function calls, transcripts, input_image for see(), response scheduling, barge-in, its errors in its words.
//   Not built when every voice agent is on "mock" (VOICE_NO_OPENAI), so such a program has no network in it.
// - Audio is PCM16 mono kept in the program's memory (an Audio value is a handle to it; the last 8192 are kept), with
//   the same tone, silence, level, resampling (linear) and WAV reading and writing.
// - Devices: TIN_MIC / TIN_SPEAKER (what `tinc run --mic f.wav --speaker out.wav` sets): a WAV file paced in real time,
//   "-" for raw 24 kHz PCM16 on stdin (read through cat), else sox's rec and play when they are installed. A speaker's
//   WAV file is whole after every chunk (its sizes set as it grows, src/native/tinhost.c), so it is right however the
//   program ends; sox's play is fed at most half a second ahead of real time, so a barge-in stops it at once.
// - talk(): one loop instead of tin run's concurrent pump and reader: what came in is sent, what the model says is
//   played and handed to the handlers, trailing quiet after speech, and the call ends once the input has ended and the
//   model has been quiet 2 s (20 s for its first reply), not counting the time tools run.
//
// One task does all of it: every wait is a poll of what may have come (the model's socket, wsc_poll; a microphone's
// pipe, proc_read 5; a server's socket, ws_recv_within 0) and a nap, which in a program with tasks is a sleep the
// scheduler runs other tasks in. State lives in cells (as src/wasi-interop.ts keeps its bridges) and is never held
// while the program's own code runs (handlers, tools), so those may use audio and sessions themselves.
//
// What differs from tin run: a session moves when the program reads it (next(), talk()), not in the background; a tool
// that can pause (it sleeps, asks an agent) also answers before what the model sent meanwhile; while a guarded tool waits
// for its person the call waits too (tin run's keeps streaming); no afplay fallback without sox (a speaker then needs sox
// or TIN_SPEAKER); unset and empty OPENAI_REALTIME_TRANSCRIBE are the same (the default model); a connection that closes
// says the code and reason the native client saw; and gemini-live: and bedrock-sonic: are refused when the program is
// built (src/wasi-agents.ts).
//
// Browser-safe: imports only the host-import lists (src/wasi-imports.ts).

import { VOICE } from './wasi-imports.ts'

/** The fixed part, in every native program with voice agents or audio. */
export const VOICE_CORE = String.raw`
// ── voice agents without JavaScript (src/wasi-voice.ts) ──

// the runtime's values between calls, one cell each: 0 audio, 1 sessions, 2 voice agents, 3 devices
fn __raw_v_cell(k: int): int => __ptr("\u{0}\u{0}\u{0}\u{0}\u{0}\u{0}\u{0}\u{0}\u{0}\u{0}\u{0}\u{0}\u{0}\u{0}\u{0}\u{0}tin-voice-cells") + 4 + 4 * k

/// a failure the JavaScript host reports as a panic of the program (VoicePanic): no backtrace, as tin run prints it;
/// inside a tool it is that tool's error
fn __tin_v_panic(why: string) {
  __host_agent_event(4, why, "", 0)
  panic(why)
}
/// a failure tin run reports as "runtime error: ..." (an error of the session or its model); inside a tool, or in a
/// server's request, it is a panic with the same words (the tool's error, the request's)
fn __tin_v_error(why: string) {
  if !__tin_v_panics() || __host_agent_ctl(23, 0, 0, 0) == 0 {
    __host_eprint("\nruntime error: " + why)
    __host_exit(1)
  }
  panic(why)
}
/// a wait: nothing came, so nap a little longer each time (at most 4 ms); a program with tasks runs others meanwhile
fn __tin_v_nap(k: int): int {
  let naps = [0ms, 0.05ms, 0.1ms, 0.25ms, 0.5ms, 1ms, 2ms, 4ms]
  sleep(naps[min(k, naps.len - 1)])
  k + 1
}
fn __tin_v_ms(): float => now() / 1ms
/// bytes from..to of p, which may be any bytes (string.slice is for text: it refuses to cut inside a character)
fn __tin_v_cut(p: string, from: int, to: int): string => Bytes { __s: p }.slice(from, to).__s

// ── audio: PCM16 mono, little-endian, in strings (src/bidi.ts) ──

type TinVAud__ = { pcm: string[], rate: int[], first: int }

fn __raw_v_aud(): int {
  let c = __raw_v_cell(0)
  if __load32(c) == 0 {
    let a = TinVAud__ { pcm: [], rate: [], first: 1 }
    __store32(c, __ptr(a))
  }
  __load32(c)
}
/// keep a chunk: its handle (only the last 8192 are kept, as tin run keeps them)
fn __raw_v_keep(pcm: string, rate: int): int {
  var a: TinVAud__ = __val(__raw_v_aud())
  __tin_v_keep(&a, pcm, rate)
}
fn __tin_v_keep(a: inout TinVAud__, pcm: string, rate: int): int {
  a.pcm.push(pcm)
  a.rate.push(rate)
  let top = a.first + a.pcm.len - 1
  let gone = top - 8192 - a.first
  if gone >= 0 { a.pcm[gone] = "" }
  if gone >= 8191 {
    a.pcm = a.pcm.slice(8192, a.pcm.len)
    a.rate = a.rate.slice(8192, a.rate.len)
    a.first += 8192
  }
  top
}
/// "" when h is an Audio that is still kept, else why not
fn __raw_v_abad(h: int): string {
  var a: TinVAud__ = __val(__raw_v_aud())
  let top = a.first + a.pcm.len - 1
  if h > top - 8192 && h <= top && h >= a.first { return "" }
  if h > 0 && h <= top { "this Audio is gone: only the last 8192 chunks are kept; play or send a chunk soon after you get it" } else { "not an Audio value" }
}
// (a raw function stores and returns nothing it was lent: what it hands back is copied by one that is not)
fn __raw_v_apcm(h: int): string {
  var a: TinVAud__ = __val(__raw_v_aud())
  __tin_v_at(a.pcm, h - a.first)
}
fn __tin_v_at(xs: string[], i: int): string => xs[i]
fn __raw_v_arate(h: int): int {
  var a: TinVAud__ = __val(__raw_v_aud())
  a.rate[h - a.first]
}
fn __raw_v_asamples(h: int): int {
  var a: TinVAud__ = __val(__raw_v_aud())
  a.pcm[h - a.first].len / 2
}
/// the Audio h as (pcm, rate), or a panic as tin run's
fn __tin_v_audio(h: int): (string, int) {
  let bad = __raw_v_abad(h)
  if bad.len > 0 { __tin_v_panic(bad) }
  (__raw_v_apcm(h), __raw_v_arate(h))
}

/// sample i of p
fn __tin_v_s16(p: string, i: int): int {
  let v = __load8(__ptr(p) + 4 + 2 * i) + 256 * __load8(__ptr(p) + 5 + 2 * i)
  if v >= 32768 { v - 65536 } else { v }
}
/// n samples, all 0
fn __tin_v_zeros(n: int): string {
  let p = __bytes_new(2 * n)
  for i in 0..2 * n { __store8(p + 4 + i, 0) }
  __str(p)
}
fn __tin_v_put(p: int, i: int, v: int) {
  let u = if v < 0 { v + 65536 } else { v }
  __store8(p + 4 + 2 * i, u & 255)
  __store8(p + 5 + 2 * i, u.ushr(8) & 255)
}
/// root mean square, 0..1 (src/bidi.ts rms)
fn __tin_v_rms(p: string): float {
  let n = p.len / 2
  if n == 0 { return 0.0 }
  var sum = 0.0
  for i in 0..n {
    let x = float(__tin_v_s16(p, i))
    sum += x * x
  }
  sqrt(sum / float(n)) / 32768.0
}
/// linear resampling (src/bidi.ts resample)
fn __tin_v_resample(p: string, from: int, to: int): string {
  if from == to { return p }
  let len = p.len / 2
  let n = max(0, int(round(float(len) * float(to) / float(from))))
  let out = __bytes_new(2 * n)
  let step = float(from) / float(to)
  for i in 0..n {
    let x = float(i) * step
    let j = int(floor(x))
    let f = x - float(j)
    let a = if j < len { __tin_v_s16(p, j) } else { 0 }
    let b = if j + 1 < len { __tin_v_s16(p, j + 1) } else { a }
    __tin_v_put(out, i, int(round(float(a) + float(b - a) * f)))
  }
  __str(out)
}
/// a sine tone (src/bidi.ts tone, amplitude 0.3)
fn __tin_v_tone(hz: float, seconds: float, rate: int): string {
  let n = int(round(seconds * float(rate)))
  let out = __bytes_new(2 * n)
  for i in 0..n { __tin_v_put(out, i, int(round(sin(2.0 * 3.141592653589793 * hz * float(i) / float(rate)) * 0.3 * 32767.0))) }
  __str(out)
}
fn __tin_v_silence(seconds: float, rate: int): string => __tin_v_zeros(int(round(seconds * float(rate))))
/// JavaScript's length of a string (UTF-16 code units), what the mock's tone is timed by
fn __tin_v_len16(s: string): int {
  var n = 0
  for i in 0..s.len {
    let c = s.byteAt(i)
    if c < 128 || c >= 192 { n += 1 }
    if c >= 240 { n += 1 }
  }
  n
}

/// a 16-bit mono WAV file's 44-byte header for n bytes of samples (src/bidi.ts encodeWav)
fn __tin_v_wavhead(rate: int, n: int): string {
  let p = __bytes_new(44)
  let put32 = (at: int, v: int) => {
    __store8(p + 4 + at, v & 255)
    __store8(p + 5 + at, v.ushr(8) & 255)
    __store8(p + 6 + at, v.ushr(16) & 255)
    __store8(p + 7 + at, v.ushr(24) & 255)
  }
  let tag = (at: int, s: string) => {
    for i in 0..4 { __store8(p + 4 + at + i, s.byteAt(i)) }
  }
  tag(0, "RIFF")
  put32(4, 36 + n)
  tag(8, "WAVE")
  tag(12, "fmt ")
  put32(16, 16)
  put32(20, 1 + 65536)
  put32(24, rate)
  put32(28, rate * 2)
  put32(32, 2 + 65536 * 16)
  tag(36, "data")
  put32(40, n)
  __str(p)
}
fn __tin_v_u16(b: string, at: int): int => b.byteAt(at) + 256 * b.byteAt(at + 1)
fn __tin_v_u32(b: string, at: int): int => __tin_v_u16(b, at) + 65536 * __tin_v_u16(b, at + 2)
/// a chunk's size, at most what is left of the file: a WAV written as it streams says 0xFFFFFFFF ("to the end"), which
/// does not fit an int
fn __tin_v_chunk_size(b: string, at: int): int {
  let hi = __tin_v_u16(b, at + 2)
  if hi >= 32768 { b.len } else { min(b.len, __tin_v_u16(b, at) + 65536 * hi) }
}
/// a PCM WAV file (16-bit, any rate; stereo mixed down) as (pcm, rate), or why not (src/bidi.ts decodeWav)
fn __tin_v_wav(b: string): Result<(string, int), string> {
  if b.len < 12 || __tin_v_cut(b, 0, 4) != "RIFF" || __tin_v_cut(b, 8, 12) != "WAVE" { return Err("not a WAV file") }
  var o = 12
  var rate = 0
  var channels = 0
  var bits = 0
  var fmt = 0
  while o + 8 <= b.len {
    let id = __tin_v_cut(b, o, o + 4)
    let size = __tin_v_chunk_size(b, o + 4)
    if id == "fmt " {
      fmt = __tin_v_u16(b, o + 8)
      channels = __tin_v_u16(b, o + 10)
      rate = __tin_v_u32(b, o + 12)
      bits = __tin_v_u16(b, o + 22)
    } else if id == "data" {
      if (fmt != 1 && fmt != 65534) || bits != 16 { return Err("WAV must be 16-bit PCM (this one is format {fmt}, {bits}-bit)") }
      let end = min(b.len, o + 8 + size)
      let frames = (end - o - 8) / (2 * channels)
      let out = __bytes_new(2 * frames)
      for i in 0..frames {
        var acc = 0
        for c in 0..channels { acc += __tin_v_s16x(b, o + 8 + (i * channels + c) * 2) }
        __tin_v_put(out, i, int(round(float(acc) / float(channels))))
      }
      return Ok((__str(out), rate))
    }
    o += 8 + size + (size & 1)
  }
  Err("WAV has no data chunk")
}
/// a signed 16-bit sample at byte at
fn __tin_v_s16x(b: string, at: int): int {
  let v = __tin_v_u16(b, at)
  if v >= 32768 { v - 65536 } else { v }
}
/// the bytes of PCM samples as base64, and back (an odd byte at the end is dropped, as src/bidi.ts base64ToPcm)
fn __tin_v_b64(p: string): string => Bytes { __s: p }.base64()
fn __tin_v_unb64(s: string): string {
  let b = base64Bytes(s).or(Bytes { __s: "" }).__s
  if b.len % 2 == 1 { __tin_v_cut(b, 0, b.len - 1) } else { b }
}

// ── the audio imports ──

fn __tin_host_audio_seconds(a: int): float {
  let bad = __raw_v_abad(a)
  if bad.len > 0 { __tin_v_panic(bad) }
  float(__raw_v_asamples(a)) / float(__raw_v_arate(a))
}
fn __tin_host_audio_rate(a: int): int {
  let bad = __raw_v_abad(a)
  if bad.len > 0 { __tin_v_panic(bad) }
  __raw_v_arate(a)
}
fn __tin_host_audio_level(a: int): float {
  let x = __tin_v_audio(a)
  __tin_v_rms(x.0)
}
fn __tin_host_audio_tone(hz: float, length: Duration): int => __raw_v_keep(__tin_v_tone(hz, length / 1ms / 1000.0, 24000), 24000)
fn __tin_host_audio_silence(length: Duration): int => __raw_v_keep(__tin_v_silence(length / 1ms / 1000.0, 24000), 24000)

// ── voice agents: what each declaration's agent says beyond model and system (kept by its site) ──

type TinVA__ = { site: int, voice: string, restartMs: float, heard: int, said: int, text: int, toolCall: int, toolResult: int, bargeIn: int }

fn __raw_v_agents(): int {
  let c = __raw_v_cell(2)
  if __load32(c) == 0 {
    var xs: TinVA__[] = []
    __store32(c, __ptr(xs))
  }
  __load32(c)
}
fn __raw_v_agent_set(a: TinVA__) {
  var xs: TinVA__[] = __val(__raw_v_agents())
  __tin_v_agent_put(&xs, a)
}
fn __tin_v_agent_put(xs: inout TinVA__[], a: TinVA__) {
  for i in 0..xs.len {
    if xs[i].site == a.site { return }
  }
  xs.push(a)
}
/// the settings of the voice agent of this site (site -1 when there is none)
fn __raw_v_agent(site: int): TinVA__ {
  var xs: TinVA__[] = __val(__raw_v_agents())
  __tin_v_agent_find(xs, site)
}
fn __tin_v_agent_find(xs: TinVA__[], site: int): TinVA__ {
  for a in xs {
    if a.site == site { return a }
  }
  TinVA__ { site: -1, voice: "", restartMs: 0.0, heard: 0, said: 0, text: 0, toolCall: 0, toolResult: 0, bargeIn: 0 }
}
/// an agent's state as the host keeps it (src/wasi-agents.ts __tin_agent_init: site, model, system; options)
fn __raw_v_state(who: int): string {
  let a: Agent = __val(who)
  __host_agent_state(a)
}

/// voice_new: the agent is one the host keeps (as every agent of a program without JavaScript), the rest is here
fn __tin_host_voice_new(site: int, model: string, system: string, voice: string, restartAfter: Duration, maxTokens: int, heard: int, said: int, text: int, toolCall: int, toolResult: int, bargeIn: int, singleton: int): Agent {
  let who = __host_agent_new(site, model, system, 0, 0, 0, 0, 0, singleton)
  __raw_v_agent_set(TinVA__ { site: site, voice: voice, restartMs: restartAfter / 1ms, heard: heard, said: said, text: text, toolCall: toolCall, toolResult: toolResult, bargeIn: bargeIn })
  who
}

/// an on handler (a closure the checker made with three parameters, padded with ints): kind 1 (text), 2 (two texts),
/// 3 (two texts and a bool), 4 (nothing)
fn __raw_v_call(f: int, kind: int, a: string, b: string, ok: bool) {
  if f == 0 { return }
  if kind == 1 {
    let g: (string, int, int) => void = __val(f)
    g(a, 0, 0)
  } else if kind == 2 {
    let g: (string, string, int) => void = __val(f)
    g(a, b, 0)
  } else if kind == 3 {
    let g: (string, string, bool) => void = __val(f)
    g(a, b, ok)
  } else {
    let g: (int, int, int) => void = __val(f)
    g(0, 0, 0)
  }
}
/// the on handlers of an event, in order, before it is handed on (src/voice-host.ts handlers)
fn __tin_v_handlers(site: int, e: VoiceEvent) {
  let a = __raw_v_agent(site)
  match e {
    Heard(t) => __raw_v_call(a.heard, 1, t, "", false)
    Said(t) => __raw_v_call(a.said, 1, t, "", false)
    Wrote(t) => __raw_v_call(a.text, 1, t, "", false)
    CallingTool { name, input } => __raw_v_call(a.toolCall, 2, name, input, false)
    ToolReturned { name, output, ok } => __raw_v_call(a.toolResult, 3, name, output, ok)
    BargedIn => __raw_v_call(a.bargeIn, 4, "", "", false)
    _ => {}
  }
}

// ── a session (src/bidi.ts BidiSession) ──

/// what a provider emits (src/bidi.ts BidiEvent), and how its receive ends
type TinVB__ =
  | TinVbStart__(string)
  | TinVbRespStart__(string)
  | TinVbRespStop__(string)
  | TinVbOpen__ { id: string, kind: int, role: string }
  | TinVbDelta__ { id: string, delta: string }
  | TinVbClose__(string)
  | TinVbAudio__ { pcm: string, rate: int }
  | TinVbBargeIn__
  | TinVbUsage__ { input: int, output: int }
  | TinVbTools__(Json)
  | TinVbEnd__
  | TinVbFail__(string)
  | TinVbTimeout__(string)

/// what the session queues for the program: an event, a tool group to run (after the events before it were handed
/// out), or the session's failure
type TinVQ__ =
  | TinVqEv__(VoiceEvent)
  | TinVqTools__(Json)
  | TinVqErr__(string)

/// one step of next(): an event, tools to run, nothing yet, or the session's failure
type TinVStep__ =
  | TinVsEv__(VoiceEvent)
  | TinVsTools__(Json)
  | TinVsNone__
  | TinVsErr__(string)

/// the mock model's work (src/bidi-mock.ts queueWork): a user turn, or an answer to tool results
type TinVW__ =
  | TinVwTurn__ { text: string, spoken: bool }
  | TinVwAnswer__

type TinVM__ = {
  live: bool, conn: int, history: Json[], tools: Json[], speaking: bool, cut: bool, responses: int, ids: int,
  pictures: string[], speech: string[], quietMs: float, inSpeech: bool, work: TinVW__[],
  // the answer being spoken: its audio, how much of it went, its response and audio ids, its token counts
  pcm: string, at: int, resp: string, au: string, inTok: int, outTok: int
}

type TinVO__ = {
  key: string, url: string, org: string, project: string, transcribe: string, model: string,
  ws: int, active: string[], responsePending: bool, responseRequested: bool, inputAudioPending: bool, pendingTools: string[],
  trIds: string[], trHas: bool[], auResp: string[], auIds: string[], playUntil: float, transcription: bool, stopped: bool,
  connectedAt: float, ids: int
}

type TinVS__ = {
  h: int, site: int, name: string, model: string, prov: int, system: string, voice: string, effort: string,
  restartS: float, tools: Json[],
  started: bool, closed: bool, closeReason: string, stopping: bool, ended: bool,
  messages: Json[], kinds: int[], stats: int[],
  bids: string[], bmsg: int[], btext: string[], brole: string[], bkind: int[],
  q: TinVQ__[], qh: int, front: TinVQ__[],
  responseActive: bool, awaiting: bool, inTok: int, outTok: int, connections: int,
  since: float, warned: bool, waitFrom: float,
  mock: TinVM__, oai: TinVO__
}

fn __raw_v_sessions(): int {
  let c = __raw_v_cell(1)
  if __load32(c) == 0 {
    var xs: TinVS__[] = []
    __store32(c, __ptr(xs))
  }
  __load32(c)
}
fn __raw_v_count(): int {
  var xs: TinVS__[] = __val(__raw_v_sessions())
  xs.len
}
fn __raw_v_add(s: TinVS__): int {
  var xs: TinVS__[] = __val(__raw_v_sessions())
  __tin_v_add(&xs, s)
}
fn __tin_v_add(xs: inout TinVS__[], s: TinVS__): int {
  xs.push(s)
  xs.len
}
fn __tin_v_check(h: int) {
  if h < 1 || h > __raw_v_count() { __tin_v_panic("not a Session") }
}
fn __raw_v_site(h: int): int {
  var xs: TinVS__[] = __val(__raw_v_sessions())
  xs[h - 1].site
}

// every operation on a session: the session lent to a function for its duration, never while the program's code runs
fn __raw_v_step(h: int): TinVStep__ {
  var xs: TinVS__[] = __val(__raw_v_sessions())
  __tin_v_step(&xs[h - 1])
}
fn __raw_v_input(h: int, i: TinVIn__): string {
  var xs: TinVS__[] = __val(__raw_v_sessions())
  __tin_v_send(&xs[h - 1], i)
}
fn __raw_v_stop(h: int, reason: string) {
  var xs: TinVS__[] = __val(__raw_v_sessions())
  __tin_v_stop(&xs[h - 1], reason)
}
fn __raw_v_interrupt(h: int) {
  var xs: TinVS__[] = __val(__raw_v_sessions())
  __tin_v_interrupt(&xs[h - 1])
}
fn __raw_v_save(h: int): string {
  var xs: TinVS__[] = __val(__raw_v_sessions())
  __tin_v_saved(xs[h - 1])
}
fn __raw_v_rate(h: int): int {
  var xs: TinVS__[] = __val(__raw_v_sessions())
  if xs[h - 1].prov == 0 { 24000 } else { 24000 }
}
fn __raw_v_tools_done(h: int, uses: Json, results: Json[]) {
  var xs: TinVS__[] = __val(__raw_v_sessions())
  __tin_v_tools_end(&xs[h - 1], uses, results)
}
fn __raw_v_tool_result(h: int, name: string, output: string, ok: bool, late: bool) {
  var xs: TinVS__[] = __val(__raw_v_sessions())
  __tin_v_front(&xs[h - 1], name, output, ok, late)
}
/// a tool's result comes next, before what the model said meanwhile (as tin run, where a tool that cannot pause answers
/// at once); a guarded tool's after it (its question to a person waited)
fn __tin_v_front(st: inout TinVS__, name: string, output: string, ok: bool, late: bool) {
  if late { st.q.push(TinVqEv__(ToolReturned { name: name, output: output, ok: ok })) } else { st.front.push(TinVqEv__(ToolReturned { name: name, output: output, ok: ok })) }
}
fn __raw_v_known(h: int): string[] {
  var xs: TinVS__[] = __val(__raw_v_sessions())
  map(xs[h - 1].tools, (t) => t.field("name").asStr().or(""))
}
fn __raw_v_closed(h: int): bool {
  var xs: TinVS__[] = __val(__raw_v_sessions())
  xs[h - 1].closed || xs[h - 1].stopping
}

fn __tin_v_blankm(): TinVM__ => TinVM__ { live: false, conn: 0, history: [], tools: [], speaking: false, cut: false, responses: 0, ids: 0, pictures: [], speech: [], quietMs: 0.0, inSpeech: false, work: [], pcm: "", at: 0, resp: "", au: "", inTok: 0, outTok: 0 }
fn __tin_v_blanko(): TinVO__ => TinVO__ { key: "", url: "", org: "", project: "", transcribe: "", model: "", ws: 0, active: [], responsePending: false, responseRequested: false, inputAudioPending: false, pendingTools: [], trIds: [], trHas: [], auResp: [], auIds: [], playUntil: 0.0, transcription: true, stopped: false, connectedAt: 0.0, ids: 0 }

fn __tin_v_emit(st: inout TinVS__, e: VoiceEvent) {
  st.q.push(TinVqEv__(e))
}

/// the conversation to replay on a new connection: complete content only, no tool dispatch, no reasoning (history())
fn __tin_v_history(st: TinVS__): Json[] {
  var out: Json[] = []
  for i in 0..st.messages.len {
    let k = st.kinds[i]
    if k == 4 || k == 2 || st.stats[i] == 1 { continue }
    let content = st.messages[i].field("content")
    if content.items().len == 0 { continue }
    out.push(Obj([("role", st.messages[i].field("role")), ("content", content)]))
  }
  out
}
fn __tin_v_saved(st: TinVS__): string => Obj([("tin", Str("agent")), ("version", Num(1.0)), ("agent", Str(st.name)), ("messages", Arr(__tin_v_history(st))), ("turns", Num(0.0)), ("tokens", Num(float(st.inTok + st.outTok)))]).stringify()

/// blocks still open become incomplete when their connection ends
fn __tin_v_finish(st: inout TinVS__) {
  for i in 0..st.stats.len {
    if st.stats[i] == 1 { st.stats[i] = 3 }
  }
}
fn __tin_v_turn_done(st: TinVS__): bool => !st.responseActive && !st.awaiting

/// a provider's event, folded into what the program sees (BidiSession.handle)
fn __tin_v_fold(st: inout TinVS__, e: TinVB__) {
  match e {
    TinVbStart__(m) => __tin_v_emit(&st, Connected(m))
    TinVbRespStart__(_) => {
      st.responseActive = true
      st.awaiting = false
    }
    TinVbOpen__ { id, kind, role } => {
      if kind == 3 && role == "user" { st.awaiting = true }
      st.messages.push(Obj([("role", Str(role)), ("content", Arr([]))]))
      st.kinds.push(kind)
      st.stats.push(1)
      st.bids.push(id)
      st.bmsg.push(st.messages.len - 1)
      st.btext.push("")
      st.brole.push(role)
      st.bkind.push(kind)
    }
    TinVbDelta__ { id, delta } => {
      for i in 0..st.bids.len {
        if st.bids[i] == id {
          st.btext[i] = st.btext[i] + delta
          if st.bkind[i] != 2 { __tin_v_emit(&st, if st.brole[i] == "user" { Hearing(delta) } else { Saying(delta) }) }
          return
        }
      }
    }
    TinVbClose__(id) => {
      for i in 0..st.bids.len {
        if st.bids[i] == id {
          let text = st.btext[i]
          let m = st.bmsg[i]
          let kind = st.bkind[i]
          let role = st.brole[i]
          st.bids = __tin_v_without(st.bids, i)
          st.bmsg = __tin_v_withouti(st.bmsg, i)
          st.btext = __tin_v_without(st.btext, i)
          st.brole = __tin_v_without(st.brole, i)
          st.bkind = __tin_v_withouti(st.bkind, i)
          st.messages[m] = Obj([("role", Str(role)), ("content", Arr(if text.len > 0 { [Obj([("type", Str("text")), ("text", Str(text))])] } else { [] }))])
          st.stats[m] = 2
          if kind == 1 { __tin_v_emit(&st, Wrote(text)) } else if kind == 3 { __tin_v_emit(&st, if role == "user" { Heard(text) } else { Said(text) }) }
          return
        }
      }
    }
    TinVbAudio__ { pcm, rate } => __tin_v_emit(&st, Speech(Audio { handle: __raw_v_keep(pcm, rate) }))
    TinVbBargeIn__ => {
      st.responseActive = false
      __tin_v_emit(&st, BargedIn)
    }
    TinVbRespStop__(_) => {
      st.responseActive = false
      st.awaiting = false
      __tin_v_emit(&st, TurnDone)
    }
    TinVbUsage__ { input, output } => {
      st.inTok += input
      st.outTok += output
      __tin_v_emit(&st, TokensUsed { input: input, output: output })
    }
    TinVbTools__(uses) => {
      for u in uses.items() { __tin_v_emit(&st, CallingTool { name: u.field("name").asStr().or(""), input: u.field("input").stringify() }) }
      st.q.push(TinVqTools__(uses))
    }
    TinVbEnd__ => {
      if !st.closed && !st.stopping {
        st.ended = true
        st.closeReason = "ended"
        __tin_v_finish(&st)
        __tin_v_emit(&st, HungUp("ended"))
      }
    }
    TinVbFail__(why) => st.q.push(TinVqErr__(why))
    TinVbTimeout__(why) => __tin_v_restart(&st, "timeout", why)
  }
}
fn __tin_v_without(xs: string[], i: int): string[] {
  var out: string[] = []
  for k in 0..xs.len { if k != i { out.push(xs[k]) } }
  out
}
fn __tin_v_withouti(xs: int[], i: int): int[] {
  var out: int[] = []
  for k in 0..xs.len { if k != i { out.push(xs[k]) } }
  out
}

/// the next thing for the program: what is queued, else what the provider has now
fn __tin_v_step(st: inout TinVS__): TinVStep__ {
  var tries = 0
  while tries < 2 {
    if st.front.len > 0 {
      let x = st.front[0]
      st.front = st.front.slice(1, st.front.len)
      return __tin_v_out(&st, x)
    }
    if st.qh < st.q.len {
      let x = st.q[st.qh]
      st.qh += 1
      if st.qh == st.q.len {
        st.q = []
        st.qh = 0
      }
      return __tin_v_out(&st, x)
    }
    if st.closed { return TinVsEv__(HungUp(st.closeReason)) }
    if st.ended {
      st.closed = true
      return TinVsEv__(HungUp(st.closeReason))
    }
    __tin_v_pump(&st)
    tries += 1
  }
  TinVsNone__
}
fn __tin_v_out(st: inout TinVS__, x: TinVQ__): TinVStep__ {
  match x {
    TinVqEv__(e) => {
      match e {
        HungUp(_) => st.closed = true
        _ => {}
      }
      TinVsEv__(e)
    }
    TinVqTools__(u) => TinVsTools__(u)
    TinVqErr__(why) => {
      st.closed = true
      st.closeReason = "error"
      __tin_v_provider_stop(&st)
      TinVsErr__(why)
    }
  }
}

/// the provider's events now, and the restart timer (BidiSession.armTimer)
fn __tin_v_pump(st: inout TinVS__) {
  if st.closed || st.stopping || st.ended { return }
  if st.prov == 0 { __tin_vm_pump(&st) } else { __tin_vo_pump(&st) }
  if st.restartS <= 0.0 || st.closed || st.stopping || st.ended { return }
  let t = __tin_v_ms()
  let lead = min(10.0, st.restartS)
  if !st.warned && t - st.since >= (st.restartS - lead) * 1000.0 {
    st.warned = true
    __tin_v_emit(&st, RestartSoon(int(round(lead))))
  }
  if t - st.since >= st.restartS * 1000.0 {
    // a proactive restart waits for the turn to end (at most 10 s)
    if st.waitFrom == 0.0 { st.waitFrom = t }
    if __tin_v_turn_done(st) || t - st.waitFrom >= 10000.0 { __tin_v_restart(&st, "scheduled", "") }
  }
}

/// replace the connection and keep the conversation (BidiSession.restartConnection)
fn __tin_v_restart(st: inout TinVS__, reason: string, why: string) {
  if st.closed || st.stopping { return }
  __tin_v_emit(&st, Reconnected { reason: reason, interrupted: !__tin_v_turn_done(st) })
  __tin_v_finish(&st)
  let r = if st.prov == 0 { __tin_vm_restart(&st) } else { __tin_vo_restart(&st) }
  match r {
    Ok(_) => {}
    Err(e) => {
      st.q.push(TinVqErr__(e))
      return
    }
  }
  st.connections += 1
  st.responseActive = false
  st.awaiting = false
  st.since = __tin_v_ms()
  st.warned = false
  st.waitFrom = 0.0
}

/// what the program sends (BidiSession.send): "" or why it could not go
fn __tin_v_send(st: inout TinVS__, i: TinVIn__): string {
  if st.closed || st.stopping || st.ended { return "session is closed" }
  match i {
    TinViText__ { text, tag } => {
      st.messages.push(Obj([("role", Str("user")), ("content", Arr([Obj([("type", Str("text")), ("text", Str(text))])]))]))
      st.kinds.push(1)
      st.stats.push(0)
      st.awaiting = true
    }
    _ => {}
  }
  if st.prov == 0 { __tin_vm_send(&st, i) } else { __tin_vo_send(&st, i) }
}

fn __tin_v_interrupt(st: inout TinVS__) {
  if st.closed || st.stopping { return }
  if st.prov == 0 {
    if st.mock.speaking { st.mock.cut = true }
  } else { __tin_vo_interrupt(&st) }
}

fn __tin_v_provider_stop(st: inout TinVS__) {
  if st.prov == 0 {
    st.mock.live = false
    st.mock.cut = true
  } else { __tin_vo_stop(&st) }
}

/// stop(): the connection ends; HungUp after what is queued (BidiSession.stop)
fn __tin_v_stop(st: inout TinVS__, reason: string) {
  if !st.started || st.closed || st.stopping || st.ended { return }
  st.stopping = true
  __tin_v_provider_stop(&st)
  st.closeReason = reason
  __tin_v_finish(&st)
  __tin_v_emit(&st, HungUp(reason))
}

/// a tool group's results: into the conversation, then to the model together (BidiSession.runTools)
fn __tin_v_tools_end(st: inout TinVS__, uses: Json, results: Json[]) {
  var calls: Json[] = []
  for u in uses.items() { calls.push(Obj([("type", Str("tool_use")), ("id", u.field("id")), ("name", u.field("name")), ("input", u.field("input"))])) }
  st.messages.push(Obj([("role", Str("assistant")), ("content", Arr(calls))]))
  st.kinds.push(5)
  st.stats.push(0)
  st.messages.push(Obj([("role", Str("user")), ("content", Arr(results))]))
  st.kinds.push(5)
  st.stats.push(0)
  if st.closed || st.stopping || st.ended { return }
  let r = if st.prov == 0 { __tin_vm_results(&st, results) } else { __tin_vo_results(&st, results) }
  if r.len > 0 { st.q.push(TinVqErr__(r)) }
}

/// run a tool group: each tool of the agent as the program's tool (approval, typed input, its errors), one after another
fn __tin_v_tools(h: int, uses: Json) {
  let site = __raw_v_site(h)
  let known = __raw_v_known(h)
  var results: Json[] = []
  for u in uses.items() {
    let id = u.field("id").asStr().or("")
    let name = u.field("name").asStr().or("")
    var r = ("", false)
    if !known.contains(name) {
      r = ("Error: unknown tool {name}. Available tools: " + (if known.len > 0 { join(known, ", ") } else { "none" }), true)
    } else if u.field("invalid").asBool().or(false) {
      r = ("Error: the arguments for {name} were not valid JSON, so the call did not run. Call it again with the arguments as one JSON object.", true)
    } else {
      r = __tin_tool(site, name, u.field("input"))
    }
    __raw_v_tool_result(h, name, r.0, !r.1, __tin_v_asks(name))
    results.push(Obj([("type", Str("tool_result")), ("id", Str(id)), ("text", Str(r.0)), ("isError", Bool(r.1))]))
  }
  __raw_v_tools_done(h, uses, results)
}

// ── the session imports ──

/// open(): a session with the agent's model (BidiSession.start)
fn __tin_v_open(who: int): Result<int, string> {
  let stj = parseJson(__raw_v_state(who)).or(Null)
  let site = stj.field("site").asInt().or(-1)
  let a = __raw_v_agent(site)
  // (a failure that is the program's panic under tin run comes back marked with a NUL: __tin_v_fail tells them apart)
  if a.site < 0 { return Err("\u{0}open() and talk() are for voice agents; this agent answers text questions") }
  let model = stj.field("model").asStr().or("")
  let prov = if model == "mock" { 0 } else if model.startsWith("openai-realtime:") { 1 } else { -1 }
  if prov < 0 {
    let i = model.indexOf(":")
    let p = if i > 0 { model.slice(0, i) } else { model }
    return Err("\u{0}no speech-to-speech provider for \"{model}\" on this host" + (if p == model { "" } else if p == "gemini-live" || p == "bedrock-sonic" { " ({p} runs under tin run, not in a native build)" } else { " (is {p} set up? see the providers reference)" }))
  }
  let restartS = if a.restartMs > 0.0 { a.restartMs / 1000.0 } else if prov == 1 { 2700.0 } else { 0.0 }
  let n = __raw_v_count() + 1
  var st = TinVS__ {
    h: n, site: site, name: __tin_name(site), model: model, prov: prov, system: stj.field("system").asStr().or(""), voice: a.voice,
    effort: stj.field("options").field("effort").asStr().or(""), restartS: restartS, tools: __tin_specs_json(site),
    started: true, closed: false, closeReason: "stopped", stopping: false, ended: false,
    messages: [], kinds: [], stats: [], bids: [], bmsg: [], btext: [], brole: [], bkind: [],
    q: [], qh: 0, front: [], responseActive: false, awaiting: false, inTok: 0, outTok: 0, connections: 0,
    since: __tin_v_ms(), warned: false, waitFrom: 0.0, mock: __tin_v_blankm(), oai: __tin_v_blanko()
  }
  let r = if prov == 0 { __tin_vm_start(&st) } else { __tin_vo_open(&st) }
  match r {
    Ok(_) => {}
    Err(e) => return Err(e)
  }
  st.connections = 1
  Ok(__raw_v_add(st))
}

fn __tin_host_voice_open(who: int): int {
  match __tin_v_open(who) {
    Ok(h) => h
    Err(e) => {
      __tin_v_fail(e)
      0
    }
  }
}
/// a failure of open() or talk(): the program's panic (marked with a NUL) or a runtime error, as tin run tells them apart
fn __tin_v_fail(e: string) {
  if e.startsWith("\u{0}") { __tin_v_panic(e.slice(1, e.len)) } else { __tin_v_error(e) }
}
/// the same as a voice socket's error message (src/serve.ts errorText: a panic says so)
fn __tin_v_said(e: string): string => if e.startsWith("\u{0}") { "panic: " + e.slice(1, e.len) } else { e }

fn __tin_host_voice_say(h: int, text: string) {
  __tin_v_check(h)
  let why = __raw_v_input(h, TinViText__ { text: text, tag: "" })
  if why.len > 0 { __tin_v_error(why) }
}

fn __tin_host_voice_send(h: int, a: int) {
  __tin_v_check(h)
  let x = __tin_v_audio(a)
  let why = __raw_v_input(h, TinViPcm__ { pcm: __tin_v_resample(x.0, x.1, __raw_v_rate(h)), rate: __raw_v_rate(h) })
  if why.len > 0 { __tin_v_error(why) }
}

/// see(): a picture by its bytes, as src/voice-host.ts voice_see checks it
fn __tin_host_voice_see(h: int, part: string) {
  __tin_v_check(h)
  let b = match parseJson(part) {
    Ok(j) => j
    Err(_) => {
      __tin_v_panic("see() takes a picture: image(bytes, \"image/png\")")
      Null
    }
  }
  let kind = b.field("type").asStr().or("part").replace("_", " ")
  if kind != "image" { __tin_v_panic("a voice session is shown pictures: see(image(bytes, \"image/png\")), not a {kind} part" + (if kind == "video" { " (send its frames one by one as images)" } else { "" })) }
  let src = b.field("source")
  let st = src.field("type").asStr().or("")
  if st != "base64" { __tin_v_panic("a voice session takes the picture's bytes: image(bytes, \"image/png\"), not " + (if st == "url" { "imageUrl (fetch it first)" } else { "a file id" })) }
  let why = __raw_v_input(h, TinViImage__ { mediaType: src.field("media_type").asStr().or("image/png"), data: src.field("data").asStr().or(""), tag: "" })
  if why.len > 0 { __tin_v_panic(why) }
}

fn __tin_host_voice_interrupt(h: int) {
  __tin_v_check(h)
  __raw_v_interrupt(h)
}

fn __tin_host_voice_stop(h: int) {
  __tin_v_check(h)
  __raw_v_stop(h, "stopped")
}

fn __tin_host_voice_save(h: int): string {
  __tin_v_check(h)
  __raw_v_save(h)
}

/// next(): the next event, after its handlers ran; HungUp forever once the session has ended
fn __tin_host_voice_next(h: int, typeId: int): VoiceEvent {
  __tin_v_check(h)
  var naps = 0
  loop {
    match __raw_v_step(h) {
      TinVsEv__(e) => {
        __tin_v_handlers(__raw_v_site(h), e)
        return e
      }
      TinVsTools__(uses) => {
        __tin_v_tools(h, uses)
        naps = 0
      }
      TinVsErr__(why) => __tin_v_error(why)
      TinVsNone__ => naps = __tin_v_nap(naps)
    }
  }
  HungUp("stopped")
}

// ── the mock model (src/bidi-mock.ts) ──

fn __tin_vm_id(st: inout TinVS__, p: string): string {
  st.mock.ids += 1
  "{p}_{st.mock.ids}"
}

fn __tin_vm_start(st: inout TinVS__): Result<bool, string> {
  if st.mock.live { return Err("mock: already started") }
  st.mock.live = true
  st.mock.history = __tin_v_history(st)
  st.mock.tools = st.tools
  st.mock.responses = 0
  st.mock.conn += 1
  __tin_v_fold(&st, TinVbStart__("mock"))
  Ok(true)
}
fn __tin_vm_restart(st: inout TinVS__): Result<bool, string> {
  st.mock.live = false
  st.mock.cut = true
  __tin_vm_start(&st)
}

fn __tin_vm_send(st: inout TinVS__, i: TinVIn__): string {
  if !st.mock.live { return "mock: not connected" }
  match i {
    TinViText__ { text, tag } => __tin_vm_turn(&st, text, false)
    TinViImage__ { mediaType, data, tag } => {
      let pad = if data.endsWith("==") { 2 } else if data.endsWith("=") { 1 } else { 0 }
      st.mock.pictures.push("picture: {mediaType}, {data.len / 4 * 3 - pad} bytes")
    }
    TinViPcm__ { pcm, rate } => __tin_vm_listen(&st, pcm, rate)
    _ => {}
  }
  ""
}
fn __tin_vm_results(st: inout TinVS__, results: Json[]): string {
  if !st.mock.live { return "mock: not connected" }
  st.mock.history.push(Obj([("role", Str("user")), ("content", Arr(results))]))
  st.mock.work.push(TinVwAnswer__)
  ""
}

/// energy VAD over the input: speech then 400 ms of quiet is one user turn
fn __tin_vm_listen(st: inout TinVS__, pcm: string, rate: int) {
  let loud = __tin_v_rms(pcm) > 0.02
  let ms = float(pcm.len / 2) / float(rate) * 1000.0
  if loud {
    // the user talks over the answer
    if !st.mock.inSpeech && st.mock.speaking { st.mock.cut = true }
    st.mock.inSpeech = true
    st.mock.quietMs = 0.0
    st.mock.speech.push(pcm)
    return
  }
  if !st.mock.inSpeech { return }
  st.mock.quietMs += ms
  if st.mock.quietMs < 400.0 { return }
  var n = 0
  for s in st.mock.speech { n += s.len / 2 }
  st.mock.speech = []
  st.mock.inSpeech = false
  st.mock.quietMs = 0.0
  __tin_vm_turn(&st, "(" + (float(n) / float(rate)).fixed(1) + " s of speech)", true)
}

fn __tin_vm_turn(st: inout TinVS__, text: string, spoken: bool) {
  st.mock.history.push(Obj([("role", Str("user")), ("content", Arr([Obj([("type", Str("text")), ("text", Str(text))])]))]))
  st.mock.work.push(TinVwTurn__ { text: text, spoken: spoken })
}

/// what the mock has now: the rest of an answer being spoken (a chunk at a time, so input in between can cut it), else
/// its next piece of work
fn __tin_vm_pump(st: inout TinVS__) {
  if st.mock.speaking {
    __tin_vm_speak(&st)
    return
  }
  if st.mock.work.len == 0 { return }
  let w = st.mock.work[0]
  st.mock.work = st.mock.work.slice(1, st.mock.work.len)
  match w {
    TinVwTurn__ { text, spoken } => {
      if spoken {
        let id = __tin_vm_id(&st, "tr")
        __tin_v_fold(&st, TinVbOpen__ { id: id, kind: 3, role: "user" })
        __tin_v_fold(&st, TinVbDelta__ { id: id, delta: text })
        __tin_v_fold(&st, TinVbClose__(id))
      }
      __tin_vm_answer(&st)
    }
    TinVwAnswer__ => __tin_vm_answer(&st)
  }
}

fn __tin_vm_answer(st: inout TinVS__) {
  if !st.mock.live { return }
  let hist = st.mock.history
  let last = hist[hist.len - 1]
  var lastText = ""
  var hasText = false
  for b in last.field("content").items() {
    if !hasText && b.field("type").asStr().or("") == "text" {
      lastText = b.field("text").asStr().or("")
      hasText = true
    }
  }
  var named: Json[] = []
  if hasText {
    for t in st.mock.tools {
      if lastText.lower().contains(t.field("name").asStr().or("").lower()) { named.push(t) }
    }
  }
  let tools = if hasText { named } else { st.mock.tools }
  var conv = 0
  for m in hist { conv += __tin_fieldlen16(m, "content") }
  let r = __tin_mock("", hist, tools, conv, __tin_arrlen16(tools))
  let responseId = __tin_vm_id(&st, "resp")
  __tin_v_fold(&st, TinVbRespStart__(responseId))
  var uses: Json[] = []
  for b in r.0 {
    if b.field("type").asStr().or("") == "tool_use" { uses.push(b) }
  }
  if uses.len > 0 && (named.len > 0 || !hasText) {
    var calls: Json[] = []
    var blocks: Json[] = []
    for u in uses {
      calls.push(Obj([("type", Str("tool_use")), ("id", u.field("id")), ("name", u.field("name")), ("input", u.field("input"))]))
      blocks.push(Obj([("id", u.field("id")), ("name", u.field("name")), ("input", u.field("input"))]))
    }
    st.mock.history.push(Obj([("role", Str("assistant")), ("content", Arr(calls))]))
    __tin_v_fold(&st, TinVbTools__(Arr(blocks)))
    __tin_v_fold(&st, TinVbRespStop__(responseId))
    return
  }
  var said = ""
  for b in r.0 {
    if b.field("type").asStr().or("") == "text" { said = said + b.field("text").asStr().or("") }
  }
  if said.len == 0 { said = "mock: " + lastText }
  let text = if st.mock.pictures.len > 0 { said + " [" + join(st.mock.pictures, "; ") + "]" } else { said }
  st.mock.pictures = []
  st.mock.history.push(Obj([("role", Str("assistant")), ("content", Arr([Obj([("type", Str("text")), ("text", Str(text))])]))]))
  let tr = __tin_vm_id(&st, "tr")
  let au = __tin_vm_id(&st, "audio")
  __tin_v_fold(&st, TinVbOpen__ { id: tr, kind: 3, role: "assistant" })
  __tin_v_fold(&st, TinVbDelta__ { id: tr, delta: text })
  __tin_v_fold(&st, TinVbClose__(tr))
  st.mock.speaking = true
  st.mock.cut = false
  st.mock.pcm = __tin_v_tone(440.0, max(0.1, float(__tin_v_len16(text)) * 0.06), 24000)
  st.mock.at = 0
  st.mock.resp = responseId
  st.mock.au = au
  st.mock.inTok = r.2
  st.mock.outTok = r.3
}

/// the answer's next 100 ms of audio, or its end (cut: barge-in)
fn __tin_vm_speak(st: inout TinVS__) {
  let n = st.mock.pcm.len
  if !st.mock.cut && st.mock.at < n {
    let to = min(n, st.mock.at + 4800)
    __tin_v_fold(&st, TinVbAudio__ { pcm: __tin_v_cut(st.mock.pcm, st.mock.at, to), rate: 24000 })
    st.mock.at = to
    return
  }
  let barged = st.mock.cut && st.mock.at < n && st.mock.live
  st.mock.speaking = false
  st.mock.pcm = ""
  if !st.mock.live { return }
  if barged { __tin_v_fold(&st, TinVbBargeIn__) }
  __tin_v_fold(&st, TinVbUsage__ { input: st.mock.inTok, output: st.mock.outTok })
  __tin_v_fold(&st, TinVbRespStop__(st.mock.resp))
  st.mock.responses += 1
}

// ── what comes in to a call (src/voice-host.ts AudioSource, SideInput) ──

/// sound, a picture or typed words (with the client's tag, for its seen or error), the end, or nothing yet
type TinVIn__ =
  | TinViPcm__ { pcm: string, rate: int }
  | TinViImage__ { mediaType: string, data: string, tag: string }
  | TinViText__ { text: string, tag: string }
  | TinViEnd__
  | TinViNone__

// ── talk(): a whole call (src/voice-host.ts voice_talk) ──

/// one call on a session of agent who: what comes in from source inH goes to the model, what it says goes to sink
/// outH, until the input has ended and the model has been quiet (2 s, or 20 s before its first answer); the
/// transcript, or why the call failed
fn __tin_v_talk(who: int, inH: int, outH: int): Result<string, string> {
  let h = __tin_v_open(who)?
  let site = __raw_v_site(h)
  let rate = __raw_v_rate(h)
  var lines: string[] = []
  let idleMs = 2000.0
  var inputEnded = false
  var last = __tin_v_ms()
  var asked = false
  var heard = false
  var answered = false
  var trailing = -1
  var nextQuiet = 0.0
  var failed = ""
  var naps = 0
  var over = false
  while !over {
    var busy = false
    if !inputEnded {
      if trailing < 0 {
        match __tin_v_src_poll(inH) {
          Err(e) => {
            // a refused microphone or a broken input ends the call at once, with its error
            failed = e
            inputEnded = true
            __raw_v_stop(h, "ended")
          }
          Ok(i) => {
            match i {
              TinViPcm__ { pcm, rate: r } => {
                busy = true
                asked = true
                heard = true
                let why = __raw_v_input(h, TinViPcm__ { pcm: __tin_v_resample(pcm, r, rate), rate: rate })
                if why.len > 0 {
                  failed = why
                  inputEnded = true
                  __raw_v_stop(h, "ended")
                }
              }
              TinViImage__ { mediaType, data, tag } => {
                busy = true
                __tin_v_side_done(inH, i, __raw_v_input(h, i))
              }
              TinViText__ { text, tag } => {
                busy = true
                let why = __raw_v_input(h, i)
                if why.len == 0 {
                  asked = true
                  lines.push("user: " + text)
                }
                __tin_v_side_done(inH, i, why)
              }
              TinViEnd__ => {
                busy = true
                // trailing quiet, so the model's turn detection hears the end of the last sentence (not after typed words)
                if heard {
                  trailing = 0
                  nextQuiet = __tin_v_ms()
                } else {
                  inputEnded = true
                  last = __tin_v_ms()
                  // nothing was said or typed: there is nothing to answer, so the call ends now
                  if !asked { __raw_v_stop(h, "ended") }
                }
              }
              _ => {}
            }
          }
        }
      } else if __tin_v_ms() >= nextQuiet {
        busy = true
        if trailing < 20 {
          let _ = __raw_v_input(h, TinViPcm__ { pcm: __tin_v_silence(0.1, rate), rate: rate })
          trailing += 1
          nextQuiet += 100.0
        } else {
          inputEnded = true
          last = __tin_v_ms()
        }
      }
    }
    // what the model says, a few events at a time so the input is read in between
    var k = 0
    while k < 32 && !over {
      match __raw_v_step(h) {
        TinVsEv__(e) => {
          busy = true
          last = __tin_v_ms()
          match e {
            Speech(_) => answered = true
            Said(_) => answered = true
            _ => {}
          }
          __tin_v_live(outH, e)
          __tin_v_handlers(site, e)
          match e {
            Speech(a) => __tin_v_sink_play(outH, a.handle, false)
            BargedIn => __tin_v_sink_clear(outH)
            Heard(t) => lines.push("user: " + t)
            Said(t) => lines.push("assistant: " + t)
            HungUp(_) => over = true
            _ => {}
          }
        }
        TinVsTools__(uses) => {
          busy = true
          __tin_v_tools(h, uses)
          // a model waiting for a tool's result is not quiet: the tool may have waited for a person's yes
          last = __tin_v_ms()
        }
        TinVsErr__(why) => {
          __raw_v_stop(h, "stopped")
          __tin_v_sink_end(outH)
          return Err(why)
        }
        TinVsNone__ => k = 32
      }
      k += 1
    }
    if over { break }
    __tin_v_sink_feed(outH)
    if inputEnded && __tin_v_ms() - last >= (if answered { idleMs } else { max(idleMs, 20000.0) }) { __raw_v_stop(h, "ended") }
    if busy { naps = 0 } else { naps = __tin_v_nap(naps) }
  }
  __raw_v_stop(h, "stopped")
  __tin_v_sink_end(outH)
  if failed.len > 0 { return Err(failed) }
  Ok(join(lines, "\n"))
}

fn __tin_host_voice_talk(who: int, inH: int, outH: int): string {
  __tin_v_src_check(inH)
  __tin_v_sink_check(outH)
  match __tin_v_talk(who, inH, outH) {
    Ok(t) => t
    Err(e) => {
      __tin_v_fail(e)
      ""
    }
  }
}
`

/**
 * A program's devices: TIN_MIC (a WAV file, or "-" for raw 24 kHz PCM16 on stdin) and TIN_SPEAKER (a WAV file), else
 * sox's rec and play (src/audio-node.ts nodeVoiceHost). A native server's voice socket has VOICE_SOCKET instead.
 */
export const VOICE_DEVICES = String.raw`
// ── a program's microphone and speaker (src/audio-node.ts) ──

/// kind 1 a WAV file (paced in real time), 2 raw PCM16 on stdin (through cat), 3 sox's rec
type TinVSrc__ = { kind: int, path: string, pcm: string, rate: int, at: int, n: int, t0: float, proc: int, carry: string, loaded: bool }
/// kind 1 a WAV file (whole after each chunk), 2 sox's play (fed at most 500 ms ahead of real time)
type TinVSink__ = { kind: int, path: string, proc: int, queue: string, t0: float, fed: float }
type TinVDev__ = { mic: int, speaker: int, srcs: TinVSrc__[], sinks: TinVSink__[] }

fn __raw_v_dev(): int {
  let c = __raw_v_cell(3)
  if __load32(c) == 0 {
    let d = TinVDev__ { mic: 0, speaker: 0, srcs: [], sinks: [] }
    __store32(c, __ptr(d))
  }
  __load32(c)
}
fn __raw_v_mic(): int {
  var d: TinVDev__ = __val(__raw_v_dev())
  d.mic
}
fn __raw_v_speaker(): int {
  var d: TinVDev__ = __val(__raw_v_dev())
  d.speaker
}
fn __raw_v_nsrc(): int {
  var d: TinVDev__ = __val(__raw_v_dev())
  d.srcs.len
}
fn __raw_v_nsink(): int {
  var d: TinVDev__ = __val(__raw_v_dev())
  d.sinks.len
}
fn __raw_v_add_src(s: TinVSrc__): int {
  var d: TinVDev__ = __val(__raw_v_dev())
  __tin_v_add_src(&d, s)
}
fn __tin_v_add_src(d: inout TinVDev__, s: TinVSrc__): int {
  d.srcs.push(s)
  d.mic = d.srcs.len
  d.mic
}
fn __raw_v_add_sink(s: TinVSink__): int {
  var d: TinVDev__ = __val(__raw_v_dev())
  __tin_v_add_sink(&d, s)
}
fn __tin_v_add_sink(d: inout TinVDev__, s: TinVSink__): int {
  d.sinks.push(s)
  d.speaker = d.sinks.len
  d.speaker
}
fn __raw_v_src_poll(i: int): Result<TinVIn__, string> {
  var d: TinVDev__ = __val(__raw_v_dev())
  __tin_v_poll(&d.srcs[i - 1])
}
fn __raw_v_sink_play(i: int, pcm: string, rate: int, wait: bool): string {
  var d: TinVDev__ = __val(__raw_v_dev())
  __tin_v_play(&d.sinks[i - 1], pcm, rate, wait)
}
fn __raw_v_sink_feed(i: int, all: bool): bool {
  var d: TinVDev__ = __val(__raw_v_dev())
  __tin_v_feed(&d.sinks[i - 1], all)
}
fn __raw_v_sink_clear(i: int) {
  var d: TinVDev__ = __val(__raw_v_dev())
  __tin_v_clear(&d.sinks[i - 1])
}
fn __raw_v_sink_end(i: int) {
  var d: TinVDev__ = __val(__raw_v_dev())
  __tin_v_end(&d.sinks[i - 1])
}

fn __tin_v_src_check(h: int) {
  if h < 1 || h > __raw_v_nsrc() { __tin_v_panic("not an AudioIn") }
}
fn __tin_v_sink_check(h: int) {
  if h < 1 || h > __raw_v_nsink() { __tin_v_panic("not an AudioOut") }
}

/// sox's options for raw PCM16 mono at 24 kHz (src/audio-node.ts RAW)
fn __tin_v_raw(): string[] => ["-q", "-t", "raw", "-b", "16", "-e", "signed-integer", "-c", "1", "-r", "24000", "-"]
fn __tin_v_sox(): bool => match exec("rec", ["--version"]) {
  Ok(r) => r.status == 0
  Err(_) => false
}
fn __tin_v_spawn(cmd: string, args: string[], flags: string): int {
  let nul = bytesOf([0]).__s
  __host_proc_spawn(cmd, __exec_args(args), nul + "0" + nul + "0" + flags + nul)
}

fn __tin_host_audio_mic(): int {
  let have = __raw_v_mic()
  if have != 0 { return have }
  let m = env("TIN_MIC")
  var s = TinVSrc__ { kind: 0, path: m, pcm: "", rate: 24000, at: 0, n: 2400, t0: 0.0, proc: 0, carry: "", loaded: false }
  if m == "-" {
    // raw PCM on this program's stdin, read through cat (so a wait for it never blocks the call)
    s.kind = 2
    s.proc = __tin_v_spawn("cat", [], "i")
    if s.proc == 0 { __tin_v_panic("cannot read stdin: " + __host_proc_error()) }
  } else if m.len > 0 {
    s.kind = 1
  } else if __tin_v_sox() {
    s.kind = 3
    s.proc = __tin_v_spawn("rec", __tin_v_raw(), "")
    if s.proc == 0 { __tin_v_panic("rec: " + __host_proc_error()) }
  } else {
    __tin_v_panic("no microphone backend: install sox (\u{60}brew install sox\u{60}), or give a file with \u{60}--mic input.wav\u{60} (or \u{60}--mic -\u{60} for raw 24 kHz PCM16 on stdin)")
  }
  __raw_v_add_src(s)
}

fn __tin_host_audio_speaker(): int {
  let have = __raw_v_speaker()
  if have != 0 { return have }
  let o = env("TIN_SPEAKER")
  var s = TinVSink__ { kind: 0, path: o, proc: 0, queue: "", t0: 0.0, fed: 0.0 }
  if o.len > 0 {
    // a WAV file from the start, whole after every chunk (its sizes set as it grows)
    s.kind = 1
    match writeBytes(o, Bytes { __s: __tin_v_wavhead(24000, 0) }) {
      Ok(_) => {}
      Err(e) => __tin_v_panic(e)
    }
  } else if __tin_v_sox() {
    s.kind = 2
  } else {
    __tin_v_panic("no speaker backend: install sox, or write the reply to a file with \u{60}--speaker out.wav\u{60}")
  }
  __raw_v_add_sink(s)
}

/// the next of what came in, without waiting
fn __tin_v_poll(s: inout TinVSrc__): Result<TinVIn__, string> {
  if s.kind == 1 {
    if !s.loaded {
      let b = readBytes(s.path)?
      let w = __tin_v_wav(b.__s)?
      s.pcm = w.0
      s.rate = w.1
      s.n = max(1, int(round(float(s.rate) * 100.0 / 1000.0)))
      s.t0 = __tin_v_ms()
      s.loaded = true
    }
    let total = s.pcm.len / 2
    if s.at >= total { return Ok(TinViEnd__) }
    // 100 ms chunks, each when it is due
    if __tin_v_ms() < s.t0 + float(s.at / s.n) * 100.0 { return Ok(TinViNone__) }
    let to = min(total, s.at + s.n)
    let chunk = __tin_v_cut(s.pcm, 2 * s.at, 2 * to)
    s.at = to
    return Ok(TinViPcm__ { pcm: chunk, rate: s.rate })
  }
  if s.proc == 0 { return Ok(TinViEnd__) }
  let r = __host_proc_read(s.proc, 5)
  if r.startsWith("+") {
    let data = s.carry + __tin_v_cut(r, 1, r.len)
    let even = data.len - data.len % 2
    s.carry = __tin_v_cut(data, even, data.len)
    if even == 0 { return Ok(TinViNone__) }
    return Ok(TinViPcm__ { pcm: __tin_v_cut(data, 0, even), rate: 24000 })
  }
  if r == "." {
    let _ = __host_proc_wait(s.proc)
    s.proc = 0
    return Ok(TinViEnd__)
  }
  if r.len > 1 { return Err(r.slice(1, r.len)) }
  Ok(TinViNone__)
}
fn __tin_v_src_poll(h: int): Result<TinVIn__, string> => __raw_v_src_poll(h)
/// a picture or typed words reach a program's input only from a server's socket
fn __tin_v_side_done(h: int, i: TinVIn__, why: string) {}
/// a call's live events go to a server's socket; a program has none
fn __tin_v_live(h: int, e: VoiceEvent) {}

/// play: "" or why not
fn __tin_v_play(s: inout TinVSink__, pcm: string, rate: int, wait: bool): string {
  let data = __tin_v_resample(pcm, rate, 24000)
  if s.kind == 1 {
    match appendBytes(s.path, Bytes { __s: data }) {
      Ok(_) => {}
      Err(e) => return e
    }
    return __host_fs_wav_sizes(s.path)
  }
  s.queue = s.queue + data
  ""
}
/// sox's play gets what is due: at most 500 ms ahead of real time (all: everything, waiting as the pipe takes it);
/// true while some is still queued
fn __tin_v_feed(s: inout TinVSink__, all: bool): bool {
  if s.kind != 2 || s.queue.len == 0 { return false }
  if s.proc == 0 {
    s.proc = __tin_v_spawn("play", __tin_v_raw(), "")
    if s.proc == 0 {
      s.queue = ""
      return false
    }
    s.t0 = __tin_v_ms()
    s.fed = 0.0
  }
  let t = __tin_v_ms()
  // it played everything it had: what comes next starts now
  if s.fed < t - s.t0 { s.t0 = t - s.fed }
  let room = if all { float(s.queue.len) } else { (t - s.t0 + 500.0 - s.fed) * 48.0 }
  if room < 2.0 { return true }
  let n = min(s.queue.len, int(room) - int(room) % 2)
  let w = __host_proc_write(s.proc, __tin_v_cut(s.queue, 0, n))
  s.queue = __tin_v_cut(s.queue, n, s.queue.len)
  s.fed += float(n) / 48.0
  if w.len > 0 {
    s.queue = ""
    s.proc = 0
  }
  s.queue.len > 0
}
fn __tin_v_clear(s: inout TinVSink__) {
  if s.kind != 2 { return }
  s.queue = ""
  if s.proc != 0 {
    __host_proc_kill(s.proc)
    let _ = __host_proc_wait(s.proc)
    s.proc = 0
  }
}
/// the end of a call: the rest goes to the player, which plays it out on its own
fn __tin_v_end(s: inout TinVSink__) {
  if s.kind != 2 { return }
  let _ = __tin_v_feed(&s, true)
  if s.proc != 0 {
    __host_proc_close(s.proc)
    s.proc = 0
  }
}
fn __tin_v_sink_play(h: int, a: int, wait: bool) {
  let x = __tin_v_audio(a)
  let why = __raw_v_sink_play(h, x.0, x.1, wait)
  if why.len > 0 { __tin_v_panic(why) }
  if wait {
    var naps = 0
    while __raw_v_sink_feed(h, false) { naps = __tin_v_nap(naps) }
  }
}
fn __tin_v_sink_feed(h: int) {
  let _ = __raw_v_sink_feed(h, false)
}
fn __tin_v_sink_clear(h: int) => __raw_v_sink_clear(h)
fn __tin_v_sink_end(h: int) => __raw_v_sink_end(h)

fn __tin_host_audio_read(h: int): int {
  __tin_v_src_check(h)
  var naps = 0
  loop {
    match __tin_v_src_poll(h) {
      Err(e) => {
        __tin_v_error(e)
        return 0
      }
      Ok(i) => match i {
        TinViPcm__ { pcm, rate } => return __raw_v_keep(pcm, rate)
        TinViEnd__ => return 0
        _ => naps = __tin_v_nap(naps)
      }
    }
  }
  0
}
fn __tin_host_audio_play(h: int, a: int) {
  __tin_v_sink_check(h)
  __tin_v_sink_play(h, a, true)
}
fn __tin_host_audio_clear(h: int) {
  __tin_v_sink_check(h)
  __tin_v_sink_clear(h)
}
`

/**
 * A native server's voice socket (src/serve.ts voiceSocket): binary PCM16 in at ?rate= (16000 unless given), and as JSON
 * text a picture ({"type":"image"}, checked as readPicture checks it, acknowledged with seen), typed words ({"type":"text"})
 * and {"type":"end"}; out: hello, format before the first audio, the speech as binary PCM16, clear on barge-in, partial /
 * transcript / tool / tool_result as they happen, then done with the transcript (or error). An approval question is asked
 * on the same socket (src/wasi-endpoints.ts ASK_FNS); what comes meanwhile waits for the call in __raw_appr_push.
 * The limits are tin serve's: 64 MiB in all, pictures up to 4 MiB, typed words up to 1 MiB.
 */
export const VOICE_SOCKET = String.raw`
// ── a voice agent's WebSocket on a native server (src/serve.ts voiceSocket) ──

/// the socket: its input rate, what came and waits for the call (in order: sound, pictures, typed words, the end),
/// whether the input has ended and why, the bytes it took, the rate of the audio it was sent, whether the client left
type TinVSock__ = { rate: int, items: TinVIn__[], ended: bool, endedBy: string, bytes: int, outRate: int, gone: bool }

fn __raw_v_sock(): int {
  let c = __raw_v_cell(3)
  if __load32(c) == 0 {
    let s = TinVSock__ { rate: 16000, items: [], ended: false, endedBy: "\{\"type\":\"end\"} came before this", bytes: 0, outRate: 0, gone: false }
    __store32(c, __ptr(s))
  }
  __load32(c)
}
fn __raw_v_sock_get(): TinVSock__ {
  var s: TinVSock__ = __val(__raw_v_sock())
  __tin_v_sock_copy(s)
}
fn __tin_v_sock_copy(s: TinVSock__): TinVSock__ => s
fn __raw_v_sock_set(n: TinVSock__) {
  var s: TinVSock__ = __val(__raw_v_sock())
  __tin_v_sock_put(&s, n)
}
fn __tin_v_sock_put(s: inout TinVSock__, n: TinVSock__) {
  s.rate = n.rate
  s.items = n.items
  s.ended = n.ended
  s.endedBy = n.endedBy
  s.bytes = n.bytes
  s.outRate = n.outRate
  s.gone = n.gone
}

fn __tin_v_tell(j: Json) => __host_ws_send(j.stringify())
fn __tin_v_tagged(j: (string, Json)[], tag: string): Json {
  var out = j
  if tag.len > 0 { out.push(("id", parseJson(tag).or(Null))) }
  Obj(out)
}
fn __tin_v_reject(message: string, tag: string) => __tin_v_tell(__tin_v_tagged([("type", Str("error")), ("message", Str(message))], tag))

/// the call of a voice agent on this request's socket: hello, the call, done (or error)
fn __tin_v_socket(who: int, name: string) {
  let target = __host_serve_arg(1)
  var rate = 16000
  let qa = target.indexOf("?")
  if qa >= 0 {
    for part in target.slice(qa + 1, target.len).split("&") {
      let eq = part.indexOf("=")
      if eq >= 0 && __tin_unuri(part.slice(0, eq), true) == "rate" {
        let v = __tin_unuri(part.slice(eq + 1, part.len), true)
        rate = match parseInt(v) {
          Some(n) => if str(n) == v.trim() || v.trim() == "+" + str(n) { n } else { 0 }
          None => 0
        }
        if rate < 8000 || rate > 48000 {
          __tin_v_tell(Obj([("type", Str("error")), ("message", Str("rate must be a whole number of Hz from 8000 to 48000"))]))
          __host_ws_close(1008, "bad rate")
          return
        }
      }
    }
  }
  // a voice socket takes a picture of up to 4 MiB as base64 JSON (src/serve.ts messageLimit)
  __host_ws_max(11250347)
  __tin_v_tell(Obj([("type", Str("hello")), ("agent", Str(name)), ("inputRate", Num(float(rate)))]))
  __raw_v_sock_set(TinVSock__ { rate: rate, items: [], ended: false, endedBy: "\{\"type\":\"end\"} came before this", bytes: 0, outRate: 0, gone: false })
  match __tin_v_talk(who, 1, 1) {
    Ok(t) => {
      if !__raw_v_sock_get().gone { __tin_v_tell(Obj([("type", Str("done")), ("transcript", Str(t))])) }
    }
    Err(e) => __tin_v_tell(Obj([("type", Str("error")), ("message", Str(__tin_v_said(e)))]))
  }
  __host_ws_close(1000, "")
}

/// what was sent counts against the socket's 64 MiB; past it the input ends (once, with one error)
fn __tin_v_spend(s: inout TinVSock__, n: int): bool {
  s.bytes += n
  if s.bytes <= 67108864 { return true }
  __tin_v_tell(Obj([("type", Str("error")), ("message", Str("over 67108864 bytes sent on one voice socket (audio, pictures and typed words): the input has ended"))]))
  if !s.ended {
    s.endedBy = "the socket's 67108864 bytes were spent"
    s.ended = true
    s.items.push(TinViEnd__)
  }
  false
}

/// the next of what the client sent, without waiting. Every message there now is read first, as tin serve reads each
/// when it comes: what is wrong gets its error at once, the rest waits for the call in order (a message that came
/// while an approval question waited comes first)
fn __tin_v_src_poll(h: int): Result<TinVIn__, string> {
  var s = __raw_v_sock_get()
  var n = 0
  while n < 64 && !s.gone {
    n += 1
    var m = __raw_appr_take()
    if m.len == 0 { m = __host_ws_recv_within(0) }
    if m == "W" { break }
    if m.len == 0 {
      // the client left: the call ends, and nothing more goes to it
      s.gone = true
    } else if m.startsWith("B") {
      if !s.ended && __tin_v_spend(&s, m.len - 1) {
        let even = m.len - 1 - (m.len - 1) % 2
        s.items.push(TinViPcm__ { pcm: __tin_v_cut(m, 1, 1 + even), rate: s.rate })
      }
    } else {
      let r = __tin_v_text(&s, m.slice(1, m.len))
      match r {
        TinViNone__ => {}
        _ => s.items.push(r)
      }
    }
  }
  if s.gone {
    __raw_v_sock_set(s)
    return Err("the client closed the socket")
  }
  if s.items.len == 0 {
    __raw_v_sock_set(s)
    return Ok(TinViNone__)
  }
  let first = s.items[0]
  s.items = s.items.slice(1, s.items.len)
  __raw_v_sock_set(s)
  Ok(first)
}

/// a text message: a picture, typed words or the end; anything else is an error about that message alone
fn __tin_v_text(s: inout TinVSock__, raw: string): TinVIn__ {
  let m = match parseJson(raw) {
    Ok(j) => j
    Err(_) => {
      __tin_v_tell(Obj([("type", Str("error")), ("message", Str("that message is not JSON: send audio as binary PCM16 messages, and as text \{\"type\":\"text\",\"text\":\"…\"}, \{\"type\":\"image\",\"mediaType\":\"image/png\",\"data\":\"<base64>\"} or \{\"type\":\"end\"}"))]))
      return TinViNone__
    }
  }
  let ty = match m {
    Obj(_) => match m.field("type") {
      Str(t) => Some(t)
      _ => None
    }
    _ => None
  }
  if ty.isNone() {
    __tin_v_tell(Obj([("type", Str("error")), ("message", Str("send a JSON object with a \"type\": \"image\", \"text\" or \"end\" (audio goes as binary PCM16 messages)"))]))
    return TinViNone__
  }
  let t = ty.or("")
  // an answer to an approval question with none open: answered already, withdrawn, or never asked here
  if t == "approve" {
    match __tin_appr_check(m, "") {
      Ok(_) => {}
      Err(e) => __host_ws_send(e)
    }
    return TinViNone__
  }
  var tag = ""
  if m.has("id") {
    let id = m.field("id")
    match id {
      Str(_) => tag = id.stringify()
      Num(_) => tag = id.stringify()
      _ => {
        __tin_v_tell(Obj([("type", Str("error")), ("message", Str("\"id\" must be a string or a number (it comes back on the seen or error of that message)"))]))
        return TinViNone__
      }
    }
  }
  if t == "end" {
    if s.ended { return TinViNone__ }
    s.ended = true
    return TinViEnd__
  }
  if t != "image" && t != "text" {
    __tin_v_reject("unknown message type \"" + __tin_v_units(t, 40) + "\": send \"image\", \"text\" or \"end\" (audio goes as binary PCM16 messages)", tag)
    return TinViNone__
  }
  if s.ended {
    __tin_v_reject("the input has ended ({s.endedBy}): open a new socket for another call", tag)
    return TinViNone__
  }
  if t == "text" {
    let text = match m.field("text") {
      Str(x) => x
      _ => {
        __tin_v_reject("a text message needs \"text\": the words, as a string", tag)
        return TinViNone__
      }
    }
    if text.trim().len == 0 {
      __tin_v_reject("the text is empty", tag)
      return TinViNone__
    }
    if text.len > 1048576 {
      __tin_v_reject("the text is over 1048576 bytes", tag)
      return TinViNone__
    }
    if !__tin_v_spend(&s, text.len) { return TinViNone__ }
    return TinViText__ { text: text, tag: tag }
  }
  match __tin_v_picture(m, 4194304) {
    Err(e) => {
      __tin_v_reject(e, tag)
      TinViNone__
    }
    Ok(p) => {
      if !__tin_v_spend(&s, p.2) { return TinViNone__ }
      TinViImage__ { mediaType: p.0, data: p.1, tag: tag }
    }
  }
}

/// the first n UTF-16 units of t (JavaScript's slice(0, n))
fn __tin_v_units(t: string, n: int): string {
  var units = 0
  for i in 0..t.len {
    let c = t.byteAt(i)
    if c < 128 || c >= 192 {
      let w = if c >= 240 { 2 } else { 1 }
      if units + w > n { return t.slice(0, i) }
      units += w
    }
  }
  t
}

/// a size as a person reads it: 4 MiB, 146.5 KiB, 69 bytes
fn __tin_v_size(n: int): string {
  let one = (x: float) => {
    let f = x.fixed(1)
    if f.endsWith(".0") { f.slice(0, f.len - 2) } else { f }
  }
  if n >= 1048576 { return one(float(n) / 1048576.0) + " MiB" }
  if n >= 1024 { return one(float(n) / 1024.0) + " KiB" }
  "{n} bytes"
}
/// what a picture's first bytes say it is
fn __tin_v_sniff(b: string): string {
  if b.len >= 4 && b.byteAt(0) == 137 && __tin_v_cut(b, 1, 4) == "PNG" { return "image/png" }
  if b.len >= 3 && b.byteAt(0) == 255 && b.byteAt(1) == 216 && b.byteAt(2) == 255 { return "image/jpeg" }
  if b.len >= 12 && __tin_v_cut(b, 0, 4) == "RIFF" && __tin_v_cut(b, 8, 12) == "WEBP" { return "image/webp" }
  if b.len >= 4 && __tin_v_cut(b, 0, 4) == "GIF8" { return "image/gif" }
  ""
}
fn __tin_v_kind(t: string): string => if t == "image/png" { "PNG" } else if t == "image/jpeg" { "JPEG" } else if t == "image/webp" { "WebP" } else { "GIF" }
fn __tin_v_b64char(c: int): bool => (c >= 65 && c <= 90) || (c >= 97 && c <= 122) || (c >= 48 && c <= 57) || c == 43 || c == 47
/// a picture message checked (src/serve.ts readPicture): (media type, standard base64, bytes), or the client's error
fn __tin_v_picture(m: Json, maxBytes: int): Result<(string, string, int), string> {
  let takes = "image/png, image/jpeg or image/webp"
  var mediaType = m.field("mediaType")
  var hasType = m.has("mediaType")
  var data = m.field("data")
  var hasData = m.has("data")
  if m.has("url") {
    if hasData { return Err("send the picture as \"data\" (with \"mediaType\") or as a data: \"url\", not both") }
    let url = match m.field("url") {
      Str(u) => u
      _ => return Err("\"url\" must be a string: a data: URL such as data:image/png;base64,…")
    }
    let comma = url.indexOf(",")
    let head = if comma >= 0 { url.slice(0, comma) } else { "" }
    if comma < 0 || !head.lower().startsWith("data:") {
      // the scheme, if the URL has one (/^([a-z][a-z0-9+.-]*):/i)
      var scheme = ""
      var i = 0
      while i < url.len {
        let c = url.byteAt(i)
        let letter = (c >= 65 && c <= 90) || (c >= 97 && c <= 122)
        if i == 0 && !letter { break }
        if c == 58 {
          scheme = url.slice(0, i)
          break
        }
        if !(letter || (c >= 48 && c <= 57) || c == 43 || c == 46 || c == 45) { break }
        i += 1
      }
      return Err("\"url\" must be a data: URL (data:image/png;base64,…), not " + (if scheme.len > 0 { "a {scheme}: address" } else { "an address" }) + ": the server never fetches a picture; fetch it in the client and send its bytes")
    }
    let params = head.slice(5, head.len).split(";")
    if params.len < 2 || params[params.len - 1].lower() != "base64" { return Err("the data: URL must hold base64 (data:image/png;base64,…)") }
    let declared = params[0]
    if hasType {
      let same = match mediaType {
        Str(t) => t.trim().lower() == declared.lower()
        _ => false
      }
      if !same { return Err("\"mediaType\" says {__tin_v_shown(mediaType)} and the data: URL says " + (if declared.len > 0 { declared } else { "nothing" }) + ": send one of them") }
    }
    mediaType = if declared.len > 0 { Str(declared) } else { Null }
    hasType = declared.len > 0
    data = Str(url.slice(comma + 1, url.len))
    hasData = true
  }
  let text = match data {
    Str(d) => d
    _ => return Err(if !hasData { "an image needs \"data\": the picture's bytes in base64 (or a data: \"url\")" } else { "\"data\" must be a string: the picture's bytes in base64" })
  }
  // line breaks and the URL-safe alphabet are taken; the model gets standard base64 with padding
  var bare = ""
  for i in 0..text.len {
    let c = text.byteAt(i)
    if c == 32 || c == 9 || c == 10 || c == 13 || c == 12 || c == 11 { continue }
    bare = bare + (if c == 45 { "+" } else if c == 95 { "/" } else { __tin_v_cut(text, i, i + 1) })
  }
  if bare.endsWith("==") { bare = bare.slice(0, bare.len - 2) } else if bare.endsWith("=") { bare = bare.slice(0, bare.len - 1) }
  for i in 0..bare.len {
    if !__tin_v_b64char(bare.byteAt(i)) { return Err("\"data\" is not base64 (A–Z, a–z, 0–9, + and /, = padding)") }
  }
  if bare.len % 4 == 1 { return Err("\"data\" is not base64 (A–Z, a–z, 0–9, + and /, = padding)") }
  let bytes = bare.len * 3 / 4
  if bytes == 0 { return Err("the picture is empty") }
  if bytes > maxBytes { return Err("the picture is {__tin_v_size(bytes)}; a voice socket takes pictures up to {__tin_v_size(maxBytes)}: send a smaller one (scale it down, or as a JPEG)") }
  let first = base64Bytes(bare.slice(0, min(16, bare.len))).or(Bytes { __s: "" }).__s
  let kind = __tin_v_sniff(first)
  let picture = kind == "image/png" || kind == "image/jpeg" || kind == "image/webp"
  if !hasType { return Err("an image needs \"mediaType\" ({takes})" + (if picture { ": these bytes are a {__tin_v_kind(kind)}, so \"mediaType\":\"{kind}\"" } else { "" })) }
  let given = match mediaType {
    Str(t) => t
    _ => return Err("\"mediaType\" must be a string such as \"image/png\"")
  }
  let mt = given.trim().lower()
  if mt != "image/png" && mt != "image/jpeg" && mt != "image/webp" { return Err("a voice socket takes {takes} pictures, not {given}" + (if mt == "image/jpg" { " (the type is image/jpeg)" } else if mt == "image/gif" { " (send a frame of it as a PNG)" } else { "" })) }
  if kind != mt {
    if kind.len == 0 {
      var hex: string[] = []
      for i in 0..min(4, first.len) {
        let x = first.byteAt(i)
        hex.push("0123456789abcdef".slice(x / 16, x / 16 + 1) + "0123456789abcdef".slice(x % 16, x % 16 + 1))
      }
      return Err("these bytes are not a {__tin_v_kind(mt)} picture (they start {join(hex, " ")}): send the picture file's bytes")
    }
    return Err("these bytes are a {__tin_v_kind(kind)} picture, not {mt}: " + (if picture { "send \"mediaType\":\"{kind}\"" } else { "a voice socket takes {takes}" }))
  }
  let pad = (4 - bare.len % 4) % 4
  Ok((mt, bare + "==".slice(0, pad), bytes))
}
/// a JSON value as String() writes it
fn __tin_v_shown(j: Json): string => match j {
  Str(t) => t
  Null => "null"
  _ => j.stringify()
}

/// a picture or typed words reached the session (seen), or not (an error of that message)
fn __tin_v_side_done(h: int, i: TinVIn__, why: string) {
  match i {
    TinViImage__ { mediaType, data, tag } => {
      if why.len > 0 { __tin_v_reject(why, tag) } else {
        let pad = if data.endsWith("==") { 2 } else if data.endsWith("=") { 1 } else { 0 }
        __tin_v_tell(__tin_v_tagged([("type", Str("seen")), ("mediaType", Str(mediaType)), ("bytes", Num(float(data.len / 4 * 3 - pad)))], tag))
      }
    }
    TinViText__ { text, tag } => if why.len > 0 { __tin_v_reject(why, tag) }
    _ => {}
  }
}

/// live captions and tool calls, as the text agents' sockets send them
fn __tin_v_live(h: int, e: VoiceEvent) {
  match e {
    Hearing(t) => __tin_v_tell(Obj([("type", Str("partial")), ("role", Str("user")), ("text", Str(t))]))
    Saying(t) => __tin_v_tell(Obj([("type", Str("partial")), ("role", Str("assistant")), ("text", Str(t))]))
    Heard(t) => __tin_v_tell(Obj([("type", Str("transcript")), ("role", Str("user")), ("text", Str(t))]))
    Said(t) => __tin_v_tell(Obj([("type", Str("transcript")), ("role", Str("assistant")), ("text", Str(t))]))
    CallingTool { name, input } => __tin_v_tell(Obj([("type", Str("tool")), ("name", Str(name)), ("input", parseJson(input).or(Str(input)))]))
    ToolReturned { name, output, ok } => __tin_v_tell(Obj([("type", Str("tool_result")), ("name", Str(name)), ("output", Str(output)), ("ok", Bool(ok))]))
    _ => {}
  }
}

/// the speech goes out as binary PCM16, a format message before the first chunk (and whenever the rate changes)
fn __tin_v_sink_play(h: int, a: int, wait: bool) {
  let x = __tin_v_audio(a)
  var s = __raw_v_sock_get()
  if s.gone { return }
  if x.1 != s.outRate {
    s.outRate = x.1
    __raw_v_sock_set(s)
    __tin_v_tell(Obj([("type", Str("format")), ("rate", Num(float(x.1)))]))
  }
  __host_ws_send_bin(x.0)
}
fn __tin_v_sink_feed(h: int) {}
fn __tin_v_sink_clear(h: int) => __tin_v_tell(Obj([("type", Str("clear"))]))
fn __tin_v_sink_end(h: int) {}
`

/** The OpenAI Realtime provider (src/openai-realtime.ts), in programs whose voice agents are not all on "mock". */
export const VOICE_OPENAI = String.raw`
// ── openai-realtime: the Realtime API over one WebSocket (src/openai-realtime.ts) ──

fn __tin_vo_restart_note(): string => "The connection was re-established mid-conversation. Continue seamlessly from the prior context: do not greet or re-introduce yourself, and keep replying in the language already in use."

/// a fresh id: a prefix, the clock and a counter, in base 36
fn __tin_vo_uid(st: inout TinVS__, p: string): string {
  st.oai.ids += 1
  p + __tin_vo_b36(int(__tin_v_ms()) % 2000000000) + __tin_vo_b36(st.oai.ids)
}
fn __tin_vo_b36(n: int): string {
  let digits = "0123456789abcdefghijklmnopqrstuvwxyz"
  if n <= 0 { return "0" }
  var out = ""
  var k = n
  while k > 0 {
    out = digits.slice(k % 36, k % 36 + 1) + out
    k = k / 36
  }
  out
}

/// session.update's session (OpenAIRealtimeModel.sessionConfig), or why the agent cannot have it
fn __tin_vo_config(st: TinVS__): Result<Json, string> {
  let tr = st.oai.transcribe
  var input = [("format", Obj([("type", Str("audio/pcm")), ("rate", Num(24000.0))])), ("turn_detection", Obj([("type", Str("server_vad")), ("threshold", Num(0.5)), ("prefix_padding_ms", Num(300.0)), ("silence_duration_ms", Num(500.0))]))]
  if tr.len > 0 { input.push(("transcription", Obj([("model", Str(tr))]))) }
  var output = [("format", Obj([("type", Str("audio/pcm")), ("rate", Num(24000.0))]))]
  if st.voice.len > 0 { output.push(("voice", Str(st.voice))) }
  var config = [("type", Str("realtime")), ("instructions", Str(if st.system.len > 0 { st.system } else { "You are a helpful assistant. Keep your answers clear and short." })), ("output_modalities", Arr([Str("audio")])), ("audio", Obj([("input", Obj(input)), ("output", Obj(output))]))]
  if st.tools.len > 0 {
    config.push(("tools", Arr(map(st.tools, (t) => Obj([("type", Str("function")), ("name", t.field("name")), ("description", t.field("description")), ("parameters", t.field("schema"))])))))
  }
  if st.effort.len > 0 {
    let efforts = ["minimal", "low", "medium", "high", "xhigh"]
    if !efforts.contains(st.effort) { return Err("openai-realtime has effort minimal, low, medium, high, xhigh, not {st.effort}") }
    config.push(("reasoning", Obj([("effort", Str(st.effort))])))
  }
  Ok(Obj(config))
}

fn __tin_vo_open(st: inout TinVS__): Result<bool, string> {
  let key = env("OPENAI_API_KEY")
  if key.len == 0 { return Err("\u{0}openai-realtime needs OPENAI_API_KEY") }
  st.oai.key = key
  st.oai.model = st.model.slice(16, st.model.len)
  let u = env("OPENAI_REALTIME_URL")
  st.oai.url = if u.len > 0 { u } else { "wss://api.openai.com/v1/realtime" }
  st.oai.org = env("OPENAI_ORG_ID")
  st.oai.project = env("OPENAI_PROJECT_ID")
  let t = env("OPENAI_REALTIME_TRANSCRIBE")
  st.oai.transcribe = if t.len > 0 { t } else { "gpt-4o-mini-transcribe" }
  __tin_vo_start(&st)
}

/// connect, configure, replay the conversation (OpenAIRealtimeModel.start)
fn __tin_vo_start(st: inout TinVS__): Result<bool, string> {
  let config = __tin_vo_config(st)?
  st.oai.transcription = config.field("audio").field("input").has("transcription")
  st.oai.active = []
  st.oai.responsePending = false
  st.oai.responseRequested = false
  st.oai.inputAudioPending = false
  st.oai.trIds = []
  st.oai.trHas = []
  st.oai.auResp = []
  st.oai.auIds = []
  st.oai.playUntil = 0.0
  st.oai.stopped = false
  let url = st.oai.url + "?model=" + encodeUri(st.oai.model)
  var headers = [("Authorization", "Bearer " + st.oai.key), ("Sec-WebSocket-Protocol", "realtime")]
  if st.oai.org.len > 0 { headers.push(("OpenAI-Organization", st.oai.org)) }
  if st.oai.project.len > 0 { headers.push(("OpenAI-Project", st.oai.project)) }
  let base = st.oai.url
  let h = __host_wsc_open(url, __tin_vo_head(headers), 30000)
  if h < 0 {
    var why = __host_wsc_error(h).replace(st.oai.key, "[key]")
    if why.startsWith(url + ": ") { why = why.slice(url.len + 2, why.len) }
    return Err("could not connect to {base}: {why}")
  }
  st.oai.ws = h
  st.oai.connectedAt = __tin_v_ms()
  __tin_v_fold(&st, TinVbStart__(st.oai.model))
  __tin_vo_event(&st, Obj([("type", Str("session.update")), ("session", config)]))
  // the conversation so far, as items (call ids cut to OpenAI's 32 characters)
  for m in __tin_v_history(st) {
    let role = m.field("role").asStr().or("user")
    var content: Json[] = []
    for b in m.field("content").items() {
      let ty = b.field("type").asStr().or("")
      if ty == "text" { content.push(Obj([("type", Str(if role == "user" { "input_text" } else { "output_text" })), ("text", b.field("text"))])) }
      else if ty == "tool_use" { __tin_vo_event(&st, Obj([("type", Str("conversation.item.create")), ("item", Obj([("type", Str("function_call")), ("call_id", Str(__tin_vo_cut(b.field("id").asStr().or(""), 32))), ("name", b.field("name")), ("arguments", Str(b.field("input").stringify()))]))])) }
      else if ty == "tool_result" { __tin_vo_event(&st, Obj([("type", Str("conversation.item.create")), ("item", Obj([("type", Str("function_call_output")), ("call_id", Str(__tin_vo_cut(b.field("id").asStr().or(""), 32))), ("output", b.field("text"))]))])) }
    }
    if content.len > 0 { __tin_vo_event(&st, Obj([("type", Str("conversation.item.create")), ("item", Obj([("type", Str("message")), ("role", Str(role)), ("content", Arr(content))]))])) }
  }
  Ok(true)
}
fn __tin_vo_cut(s: string, n: int): string => if s.len > n { s.slice(0, n) } else { s }
fn __tin_vo_head(hs: (string, string)[]): string {
  var out = ""
  for kv in hs { out = out + kv.0 + ": " + kv.1 + "\n" }
  out
}

fn __tin_vo_restart(st: inout TinVS__): Result<bool, string> {
  let tools = st.oai.pendingTools
  __tin_vo_stop(&st)
  __tin_vo_start(&st)?
  st.oai.pendingTools = tools
  __tin_vo_event(&st, Obj([("type", Str("conversation.item.create")), ("item", Obj([("type", Str("message")), ("role", Str("system")), ("content", Arr([Obj([("type", Str("input_text")), ("text", Str(__tin_vo_restart_note()))])]))]))]))
  Ok(true)
}

fn __tin_vo_stop(st: inout TinVS__) {
  st.oai.stopped = true
  if st.oai.ws > 0 { __host_wsc_close(st.oai.ws) }
  st.oai.ws = 0
}

/// one client event on the socket (a failure to send shows when the socket's end is read)
fn __tin_vo_event(st: inout TinVS__, e: Json) {
  if st.oai.ws > 0 { let _ = __host_wsc_send(st.oai.ws, 1, e.stringify()) }
}

fn __tin_vo_interrupt(st: inout TinVS__) {
  if st.oai.active.len == 0 { return }
  __tin_vo_event(&st, Obj([("type", Str("response.cancel"))]))
  __tin_vo_event(&st, Obj([("type", Str("output_audio_buffer.clear"))]))
}

fn __tin_vo_send(st: inout TinVS__, i: TinVIn__): string {
  if st.oai.ws <= 0 { return "openai-realtime: not connected" }
  match i {
    TinViPcm__ { pcm, rate } => {
      let _ = __host_wsc_send(st.oai.ws, 1, "\{\"type\":\"input_audio_buffer.append\",\"audio\":\"" + __tin_v_b64(pcm) + "\"}")
    }
    TinViImage__ { mediaType, data, tag } => {
      // a picture joins the conversation; the reply comes with the next thing said
      if !["image/png", "image/jpeg", "image/webp"].contains(mediaType) { return "openai-realtime takes PNG, JPEG and WebP pictures, not {mediaType}" }
      let id = __tin_vo_cut(__tin_vo_uid(&st, "item_"), 32)
      __tin_vo_event(&st, Obj([("type", Str("conversation.item.create")), ("item", Obj([("id", Str(id)), ("type", Str("message")), ("role", Str("user")), ("content", Arr([Obj([("type", Str("input_image")), ("image_url", Str("data:{mediaType};base64,{data}"))])]))]))]))
    }
    TinViText__ { text, tag } => __tin_vo_item(&st, [("type", Str("message")), ("role", Str("user")), ("content", Arr([Obj([("type", Str("input_text")), ("text", Str(text))])]))])
    _ => {}
  }
  ""
}
fn __tin_vo_results(st: inout TinVS__, results: Json[]): string {
  for r in results {
    let id = r.field("id").asStr().or("")
    st.oai.pendingTools = filter(st.oai.pendingTools, (x) => x != id)
    let text = r.field("text").asStr().or("")
    let failed = r.field("isError").asBool().or(false)
    __tin_vo_item(&st, [("type", Str("function_call_output")), ("call_id", Str(id)), ("output", Str(if failed && !text.startsWith("Error:") { "Error: " + text } else { text }))])
  }
  ""
}
fn __tin_vo_item(st: inout TinVS__, fields: (string, Json)[]) {
  st.oai.responsePending = true
  var item = [("id", Str(__tin_vo_cut(__tin_vo_uid(&st, "item_"), 32)))]
  for f in fields { item.push(f) }
  __tin_vo_event(&st, Obj([("type", Str("conversation.item.create")), ("item", Obj(item))]))
  __tin_vo_flush(&st)
}
/// ask for a response unless one is running, speech is coming in, or tool results are owed
fn __tin_vo_flush(st: inout TinVS__) {
  if st.oai.inputAudioPending || !st.oai.responsePending || st.oai.responseRequested || st.oai.active.len > 0 || st.oai.pendingTools.len > 0 { return }
  st.oai.responsePending = false
  st.oai.responseRequested = true
  __tin_vo_event(&st, Obj([("type", Str("response.create"))]))
}

/// the server's events now: a few at a time, so the input is read between them
fn __tin_vo_pump(st: inout TinVS__) {
  var n = 0
  while n < 64 && st.oai.ws > 0 && !st.closed && !st.stopping {
    let k = __host_wsc_poll(st.oai.ws)
    if k == -3 { return }
    n += 1
    if k == 1 || k == 2 {
      match parseJson(__host_wsc_data(st.oai.ws)) {
        Ok(e) => __tin_vo_on(&st, e)
        Err(e) => __tin_v_fold(&st, TinVbFail__("openai-realtime: " + e))
      }
      continue
    }
    // the socket ended
    let why = __host_wsc_error(st.oai.ws)
    __host_wsc_close(st.oai.ws)
    st.oai.ws = 0
    if st.oai.stopped {
      __tin_v_fold(&st, TinVbEnd__)
      return
    }
    let elapsed = (__tin_v_ms() - st.oai.connectedAt) / 1000.0
    let at = why.indexOf("closed with ")
    let said = if at >= 0 { why.slice(at + 12, why.len).replace(" (", " ").replace(")", "") } else if why.len > 0 { why } else { "1000" }
    let low = said.lower()
    // the server ends a session at its limit; anything else is an error the program sees
    if elapsed >= 2940.0 || low.contains("expired") || (low.contains("max") && low.contains("duration")) {
      __tin_v_fold(&st, TinVbTimeout__("openai-realtime: the session ended after {int(round(elapsed))} s"))
    } else {
      __tin_v_fold(&st, TinVbFail__("openai-realtime: the connection closed ({said})"))
    }
    return
  }
}

fn __tin_vo_tr_at(st: TinVS__, id: string): int {
  for i in 0..st.oai.trIds.len {
    if st.oai.trIds[i] == id { return i }
  }
  -1
}
fn __tin_vo_tr_start(st: inout TinVS__, role: string, id: string) {
  if __tin_vo_tr_at(st, id) >= 0 { return }
  st.oai.trIds.push(id)
  st.oai.trHas.push(false)
  __tin_v_fold(&st, TinVbOpen__ { id: id, kind: 3, role: role })
}
fn __tin_vo_tr_delta(st: inout TinVS__, role: string, id: string, delta: string) {
  if delta.len == 0 { return }
  __tin_vo_tr_start(&st, role, id)
  st.oai.trHas[__tin_vo_tr_at(st, id)] = true
  __tin_v_fold(&st, TinVbDelta__ { id: id, delta: delta })
}
fn __tin_vo_tr_drop(st: inout TinVS__, id: string) {
  let i = __tin_vo_tr_at(st, id)
  if i < 0 { return }
  st.oai.trIds = __tin_v_without(st.oai.trIds, i)
  var has: bool[] = []
  for k in 0..st.oai.trHas.len { if k != i { has.push(st.oai.trHas[k]) } }
  st.oai.trHas = has
}
fn __tin_vo_tr_stop(st: inout TinVS__, role: string, id: string, final: string) {
  __tin_vo_tr_start(&st, role, id)
  let had = st.oai.trHas[__tin_vo_tr_at(st, id)]
  __tin_vo_tr_drop(&st, id)
  if final.len > 0 && !had { __tin_v_fold(&st, TinVbDelta__ { id: id, delta: final }) }
  __tin_v_fold(&st, TinVbClose__(id))
}
fn __tin_vo_audio_id(st: inout TinVS__, resp: string): string {
  for i in 0..st.oai.auResp.len {
    if st.oai.auResp[i] == resp { return st.oai.auIds[i] }
  }
  let id = __tin_vo_uid(&st, "audio_")
  st.oai.auResp.push(resp)
  st.oai.auIds.push(id)
  id
}
fn __tin_vo_audio_stop(st: inout TinVS__, resp: string) {
  for i in 0..st.oai.auResp.len {
    if st.oai.auResp[i] == resp {
      st.oai.auResp = __tin_v_without(st.oai.auResp, i)
      st.oai.auIds = __tin_v_without(st.oai.auIds, i)
      return
    }
  }
}

/// a server event, as the reference taxonomy (OpenAIRealtimeModel.onEvent)
fn __tin_vo_on(st: inout TinVS__, e: Json) {
  let ty = e.field("type").asStr().or("")
  let item = e.field("item_id").asStr().or("")
  let resp = e.field("response_id").asStr().or("")
  if ty == "input_audio_buffer.speech_started" {
    st.oai.inputAudioPending = true
    // the user talks over a reply that is being spoken: barge-in (the server cancels the response)
    if __tin_v_ms() < st.oai.playUntil {
      st.oai.playUntil = 0.0
      __tin_v_fold(&st, TinVbBargeIn__)
    }
    if st.oai.transcription && item.len > 0 { __tin_vo_tr_start(&st, "user", item) }
  } else if ty == "input_audio_buffer.committed" {
    st.oai.inputAudioPending = false
    // server VAD creates the response for this utterance
    st.oai.responseRequested = true
    if st.oai.transcription && item.len > 0 { __tin_vo_tr_start(&st, "user", item) }
  } else if ty == "conversation.item.input_audio_transcription.delta" {
    __tin_vo_tr_delta(&st, "user", item, e.field("delta").asStr().or(""))
  } else if ty == "conversation.item.input_audio_transcription.completed" {
    __tin_vo_tr_stop(&st, "user", item, e.field("transcript").asStr().or(""))
  } else if ty == "conversation.item.input_audio_transcription.failed" {
    if __tin_vo_tr_at(st, item) >= 0 { __tin_vo_tr_stop(&st, "user", item, "") }
  } else if ty == "response.created" {
    let id = match e.field("response").field("id") { Str(s) => s, _ => __tin_vo_uid(&st, "resp_") }
    if st.oai.active.contains(id) { return }
    st.oai.active.push(id)
    st.oai.responseRequested = false
    __tin_v_fold(&st, TinVbRespStart__(id))
  } else if ty == "response.output_audio.delta" {
    let _ = __tin_vo_audio_id(&st, resp)
    let pcm = __tin_v_unb64(e.field("delta").asStr().or(""))
    let t = __tin_v_ms()
    st.oai.playUntil = max(st.oai.playUntil, t) + float(pcm.len / 2) / 24.0
    __tin_v_fold(&st, TinVbAudio__ { pcm: pcm, rate: 24000 })
  } else if ty == "response.output_audio.done" {
    __tin_vo_audio_stop(&st, resp)
  } else if ty == "response.output_audio_transcript.delta" {
    __tin_vo_tr_delta(&st, "assistant", resp, e.field("delta").asStr().or(""))
  } else if ty == "response.output_text.delta" {
    let cid = resp + ":text"
    if __tin_vo_tr_at(st, cid) < 0 {
      st.oai.trIds.push(cid)
      st.oai.trHas.push(true)
      __tin_v_fold(&st, TinVbOpen__ { id: cid, kind: 1, role: "assistant" })
    }
    __tin_v_fold(&st, TinVbDelta__ { id: cid, delta: e.field("delta").asStr().or("") })
  } else if ty == "response.output_item.done" {
    let it = e.field("item")
    if it.field("type").asStr().or("") == "function_call" && it.field("status").asStr().or("") == "completed" {
      let callId = it.field("call_id").asStr().or("")
      st.oai.pendingTools.push(callId)
      __tin_v_fold(&st, TinVbTools__(Arr([__tin_vo_call(callId, it.field("name").asStr().or(""), it.field("arguments"))])))
    }
  } else if ty == "response.done" {
    __tin_vo_done(&st, e.field("response"))
  } else if ty == "error" {
    let code = e.field("error").field("code").asStr().or("")
    if code == "response_cancel_not_active" { return }
    if code == "conversation_already_has_active_response" {
      st.oai.responseRequested = false
      st.oai.responsePending = true
      return
    }
    if code == "session_expired" {
      __tin_v_fold(&st, TinVbTimeout__("openai-realtime: session expired"))
      return
    }
    // configuration and auth problems end the session with the server's own words
    let msg = match e.field("error").field("message") { Str(s) => s, _ => if code.len > 0 { code } else { "error" } }
    __tin_v_fold(&st, TinVbFail__("openai-realtime: " + msg))
  }
}

/// a function call whose arguments came as text (src/bidi.ts toolCall): not a JSON object is marked invalid, input {}
fn __tin_vo_call(id: string, name: string, args: Json): Json {
  let text = args.asStr().or("")
  if text.trim().len == 0 { return Obj([("id", Str(id)), ("name", Str(name)), ("input", Obj([]))]) }
  match parseJson(text) {
    Ok(j) => match j {
      Obj(_) => return Obj([("id", Str(id)), ("name", Str(name)), ("input", __tin_jsorder(j))])
      _ => {}
    }
    Err(_) => {}
  }
  Obj([("id", Str(id)), ("name", Str(name)), ("input", Obj([])), ("invalid", Bool(true))])
}

fn __tin_vo_done(st: inout TinVS__, r: Json) {
  let id = r.field("id").asStr().or("unknown")
  if !st.oai.active.contains(id) { return }
  st.oai.active = filter(st.oai.active, (x) => x != id)
  __tin_vo_audio_stop(&st, id)
  var said: string[] = []
  var texts: string[] = []
  for o in r.field("output").items() {
    if o.field("type").asStr().or("") != "message" || o.field("role").asStr().or("") != "assistant" { continue }
    for p in o.field("content").items() {
      let pt = p.field("type").asStr().or("")
      if pt == "output_audio" { said.push(p.field("transcript").asStr().or("")) }
      if pt == "output_text" { texts.push(p.field("text").asStr().or("")) }
    }
  }
  let saidText = join(said, "\n\n")
  if saidText.len > 0 || __tin_vo_tr_at(st, id) >= 0 { __tin_vo_tr_stop(&st, "assistant", id, saidText) }
  let tid = id + ":text"
  let text = join(texts, "\n\n")
  if text.len > 0 || __tin_vo_tr_at(st, tid) >= 0 {
    if __tin_vo_tr_at(st, tid) < 0 {
      __tin_v_fold(&st, TinVbOpen__ { id: tid, kind: 1, role: "assistant" })
      __tin_v_fold(&st, TinVbDelta__ { id: tid, delta: text })
    }
    __tin_vo_tr_drop(&st, tid)
    __tin_v_fold(&st, TinVbClose__(tid))
  }
  let u = r.field("usage")
  if u.has("input_tokens") || u.has("output_tokens") || u.has("total_tokens") {
    __tin_v_fold(&st, TinVbUsage__ { input: u.field("input_tokens").asInt().or(0), output: u.field("output_tokens").asInt().or(0) })
  }
  __tin_v_fold(&st, TinVbRespStop__(id))
  __tin_vo_flush(&st)
}
`

/** Without a realtime provider built in: a session on anything but "mock" cannot be opened (src/wasi-agents.ts
 *  refuses a literal model at build time; this is for a model chosen while the program runs). */
export const VOICE_NO_OPENAI = String.raw`
fn __tin_vo_open(st: inout TinVS__): Result<bool, string> => Err("\u{0}no speech-to-speech provider for \"{st.model}\" in this build: it was built with only the mock voice model (write the model as a literal, model: \"{st.model}\", so the build includes it)")
fn __tin_vo_restart(st: inout TinVS__): Result<bool, string> => Ok(false)
fn __tin_vo_stop(st: inout TinVS__) {}
fn __tin_vo_interrupt(st: inout TinVS__) {}
fn __tin_vo_send(st: inout TinVS__, i: TinVIn__): string => ""
fn __tin_vo_results(st: inout TinVS__, results: Json[]): string => ""
fn __tin_vo_pump(st: inout TinVS__) {}
`

/** The host imports this runtime answers (each as `__tin_host_<name>`, src/wasi.ts OWN_HOST). */
export const VOICE_HOSTS = VOICE

/** Does a module with these imports need the voice runtime? */
export const usesVoice = (imports: string[]): boolean => imports.some((n) => VOICE_HOSTS.includes(n))

/** What the module exports for the linker: one function per voice import it has. */
export const voiceExports = (imports: string[]): string[] => VOICE_HOSTS.filter((n) => imports.includes(n)).map((n) => '__tin_host_' + n)

/** Each `voice agent` of a source with its model, when the model is a string literal (as tokens, as mockModelCount reads them). */
export function voiceModels(src: string, tokenize: (s: string) => { kind: string; text: string; parts?: unknown[] }[]): { name: string; model?: string }[] {
  let toks
  try {
    toks = tokenize(src)
  } catch {
    return []
  }
  const out: { name: string; model?: string }[] = []
  for (let i = 0; i + 3 < toks.length; i++) {
    if (!(toks[i].text === 'voice' && toks[i + 1].text === 'agent' && toks[i + 2].kind === 'ident' && toks[i + 3].text === '{')) continue
    let depth = 0
    let model: string | undefined
    for (let k = i + 3; k < toks.length; k++) {
      const t = toks[k]
      if (t.kind === 'op' && t.text === '{') depth++
      else if (t.kind === 'op' && t.text === '}' && --depth === 0) break
      else if (depth === 1 && t.kind === 'ident' && t.text === 'model' && toks[k + 1]?.text === ':') {
        const v = toks[k + 2]
        if (v?.kind === 'str' && v.parts?.length === 1 && typeof v.parts[0] === 'string') model = v.parts[0]
      }
    }
    out.push({ name: toks[i + 2].text, model })
  }
  return out
}

/**
 * Why a native build cannot have this voice agent, or undefined: gemini-live: and bedrock-sonic: are not built in
 * (`use \`tin run\`` follows, which the native tin reads as "hand it to the Node tin", compiler/tinc.tin needsNode).
 */
export function voiceRefusal(agents: { name: string; model?: string }[]): string | undefined {
  for (const a of agents) {
    if (a.model?.startsWith('bedrock-sonic:')) return `voice agent ${a.name} talks to bedrock-sonic, which streams both ways over HTTP/2 with SigV4 signing: only tin run has it`
    if (a.model?.startsWith('gemini-live:')) return `voice agent ${a.name} talks to gemini-live, which a native build does not have yet (openai-realtime: and mock do)`
  }
  return undefined
}

/**
 * The voice runtime of a native build: the core, a program's devices (or, for a server, its voice socket: `devices`),
 * the realtime provider unless every voice agent is on "mock"; `guarded`: the program's guarded tools, by name.
 */
export function voiceSource(openai: boolean, panics: boolean, guarded: string[], devices = VOICE_DEVICES): string {
  return VOICE_CORE + devices + (openai ? VOICE_OPENAI : VOICE_NO_OPENAI) + `fn __tin_v_panics(): bool => ${panics}\nfn __tin_v_asks(name: string): bool => ${guarded.map((g) => `name == ${JSON.stringify(g)}`).join(' || ') || 'false'}\n`
}
