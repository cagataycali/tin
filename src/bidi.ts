// Talking agents: the speech-to-speech (bidirectional) model contract and the session loop.
//
// One live connection carries audio and text both ways at the same time. A provider is a
// BidiModel: start / send / receive / stop (and optionally restart), mirroring the reference
// bidirectional agent in strands-agents/harness-sdk. BidiSession is the loop around it: one
// reader per connection generation, an event queue, tools run concurrently while audio keeps
// streaming, barge-in, and restarts that keep the conversation. See DESIGN.md "Talking agents".
//
// No dependencies, so it runs in the browser too.

import { unreadable } from './models.ts'
import type { Block, Message, ToolSpec } from './models.ts'

/** PCM16 mono audio. */
export interface Pcm {
  samples: Int16Array
  rate: number
}

export interface AudioFormat {
  rate: number
  channels: 1
  format: 'pcm'
}

export type Role = 'user' | 'assistant'

export interface ToolUse {
  id: string
  name: string
  input: any
  /** The arguments the model sent were not a JSON object (input is {}): the call is answered with an error, not run. */
  invalid?: boolean
}

/**
 * A call whose arguments came as text (none at all is an empty object). Text that is not a JSON object is the model's
 * mistake: the call is marked, so that no tool runs with arguments nobody sent (every optional one would be None).
 */
export function toolCall(id: string, name: string, args: string | undefined): ToolUse {
  if (!args?.trim()) return { id, name, input: {} }
  try {
    const input = JSON.parse(args)
    if (input && typeof input === 'object' && !Array.isArray(input)) return { id, name, input }
  } catch {}
  return { id, name, input: {}, invalid: true }
}

/** What a provider emits: the reference event taxonomy. */
export type BidiEvent =
  | { type: 'connection_start'; connectionId: string; model: string }
  | { type: 'response_start'; responseId: string }
  | { type: 'response_stop'; responseId: string }
  | { type: 'audio_start'; contentId: string }
  | { type: 'audio_delta'; contentId: string; audio: Pcm }
  | { type: 'audio_stop'; contentId: string }
  | { type: 'text_start'; contentId: string }
  | { type: 'text_delta'; contentId: string; delta: string }
  | { type: 'text_stop'; contentId: string }
  | { type: 'reasoning_start'; contentId: string }
  | { type: 'reasoning_delta'; contentId: string; delta: string }
  | { type: 'reasoning_stop'; contentId: string }
  | { type: 'transcript_start'; contentId: string; role: Role }
  | { type: 'transcript_delta'; contentId: string; role: Role; delta: string }
  | { type: 'transcript_stop'; contentId: string; role: Role }
  | { type: 'barge_in' }
  | { type: 'usage'; input: number; output: number; total: number }
  | { type: 'tool_use_blocks'; toolUses: ToolUse[] }

/**
 * What a program sends: a complete message (text, or tool results), a piece of audio, or a picture (base64, shown to
 * the model without asking for a reply: it answers the next thing said; not kept in the history a restart replays).
 */
export type BidiInput =
  | { type: 'text'; text: string }
  | { type: 'tool_results'; results: { id: string; text: string; isError: boolean }[] }
  | { type: 'audio'; audio: Pcm }
  | { type: 'image'; mediaType: string; data: string }

export interface StartOptions {
  system: string
  tools: ToolSpec[]
  messages: Message[]
  voice?: string
  /** The agent's `effort:` (openai-realtime: session.reasoning.effort); a provider without one refuses it. */
  effort?: string
  /** Provider data for a restart (e.g. a Gemini resumption handle). */
  restart?: Record<string, unknown>
}

export interface ConnectionConfig {
  /** Restart proactively this many seconds after connecting (set ~10 s below the provider limit). */
  restartAfterS?: number
  /** Restart automatically after a provider timeout or on the timer (default true). */
  autoRestart?: boolean
}

export interface BidiModel {
  readonly modelId: string
  audio(): { input: AudioFormat; output: AudioFormat }
  connection(): ConnectionConfig
  start(opts: StartOptions): Promise<void>
  send(input: BidiInput): Promise<void>
  receive(): AsyncIterable<BidiEvent>
  stop(): Promise<void>
  /** Restartable: replace the connection and keep the context. Without it the loop does stop + start. */
  restart?(opts: StartOptions): Promise<void>
  /** Cancel the reply being spoken, if the provider can. */
  interrupt?(): Promise<void>
}

/** A provider reports that its connection hit its limit. The loop restarts unless autoRestart is off. */
export class ConnectionTimeoutError extends Error {
  restart: Record<string, unknown>
  constructor(message: string, restart: Record<string, unknown> = {}) {
    super(message)
    this.restart = restart
  }
}

/** What a program sees: the reference events folded into what it acts on (VoiceEvent in Tin). */
export type VoiceEvent =
  | { type: 'started'; model: string }
  | { type: 'audio'; audio: Pcm }
  | { type: 'text'; text: string }
  | { type: 'transcript'; role: Role; text: string }
  | { type: 'partial'; role: Role; text: string }
  | { type: 'toolUse'; id: string; name: string; input: string }
  | { type: 'toolResult'; id: string; name: string; output: string; ok: boolean }
  | { type: 'bargeIn' }
  | { type: 'done' }
  | { type: 'usage'; input: number; output: number }
  | { type: 'warning'; secondsLeft: number }
  | { type: 'restart'; reason: 'timeout' | 'scheduled'; interrupted: boolean }
  | { type: 'closed'; reason: string }

/** A conversation message, with where it came from in a live session. */
export type BidiMessage = Message & { bidi?: { kind: 'text' | 'reasoning' | 'transcript' | 'tool_dispatch' | 'tool_result'; status?: 'pending' | 'complete' | 'incomplete' } }

export interface Clock {
  setTimeout(fn: () => void, ms: number): unknown
  clearTimeout(t: unknown): void
}

export interface SessionOptions {
  model: BidiModel
  system?: string
  tools?: ToolSpec[]
  voice?: string
  /** The agent's `effort:`, passed to every start and restart. */
  effort?: string
  /** Earlier conversation (A.save() shape) to continue from. */
  messages?: Message[]
  /** Runs a tool. Errors become failed tool results the model sees. */
  callTool?: (name: string, input: any) => Promise<{ text: string; isError: boolean }>
  /** Called for every event as it is queued (handlers, speaker, logs). */
  onEvent?: (e: VoiceEvent) => void | Promise<void>
  clock?: Clock
  /** Overrides the provider's restartAfterS (tests, `restartAfter:` on the agent). */
  restartAfterS?: number
}

const WARNING_S = 10
const TURN_WAIT_S = 10

/** A small unbounded async queue. */
class Queue<T> {
  items: T[] = []
  waiters: ((v: T) => void)[] = []
  put(v: T) {
    const w = this.waiters.shift()
    if (w) w(v)
    else this.items.push(v)
  }
  get(): Promise<T> {
    if (this.items.length) return Promise.resolve(this.items.shift()!)
    return new Promise((r) => this.waiters.push(r))
  }
}

type Item = { ev: VoiceEvent } | { error: unknown; generation: number }

const realClock: Clock = { setTimeout: (f, ms) => setTimeout(f, ms), clearTimeout: (t) => clearTimeout(t as any) }

/** One live conversation with a BidiModel. */
export class BidiSession {
  readonly model: BidiModel
  messages: BidiMessage[]
  system: string
  tools: ToolSpec[]
  voice?: string
  inputTokens = 0
  outputTokens = 0
  /** Connections opened so far (1 + restarts). */
  connections = 0
  private opts: SessionOptions
  private queue = new Queue<Item>()
  private started = false
  private closed = false
  private generation = 0
  private gate: Promise<void> = Promise.resolve()
  private openGate: () => void = () => {}
  private restarting = false
  private responseActive = false
  private awaitingResponse = false
  private boundary: (() => void)[] = []
  private timers: unknown[] = []
  private clock: Clock
  private toolNames = new Map<string, string>()
  private pendingTools = new Set<Promise<void>>()
  /** Tools are running (one may be waiting for a person's yes): a quiet model is waiting for their results, not done. */
  get toolsRunning(): boolean {
    return this.pendingTools.size > 0
  }

  constructor(opts: SessionOptions) {
    this.opts = opts
    this.model = opts.model
    this.system = opts.system ?? ''
    this.tools = opts.tools ?? []
    this.voice = opts.voice
    this.messages = (opts.messages ?? []).map((m) => ({ ...m }))
    this.clock = opts.clock ?? realClock
  }

  private autoRestart() {
    return this.model.connection().autoRestart !== false
  }

  private startOpts(extra?: Record<string, unknown>): StartOptions {
    return { system: this.system, tools: this.tools, messages: this.history(), voice: this.voice, ...(this.opts.effort ? { effort: this.opts.effort } : {}), restart: extra }
  }

  /** History to replay on a new connection: complete content only, dispatch placeholders dropped. */
  history(): Message[] {
    return this.messages
      .filter((m) => m.bidi?.kind !== 'tool_dispatch' && m.bidi?.kind !== 'reasoning' && m.content.length && !(m.bidi?.status === 'pending'))
      .map(({ role, content }) => ({ role, content }))
  }

  async start(): Promise<void> {
    if (this.started) throw new Error('session already started')
    this.started = true
    await this.model.start(this.startOpts())
    this.connections++
    this.read(this.generation)
    this.armTimer()
  }

  private emit(ev: VoiceEvent) {
    this.queue.put({ ev })
  }

  /** Send text, audio or a picture. Waits while a restart is swapping the connection. */
  async send(input: BidiInput): Promise<void> {
    if (!this.started) throw new Error('session not started: call start() first')
    if (this.closed) throw new Error('session is closed')
    await this.gate
    if (input.type === 'text') {
      this.messages.push({ role: 'user', content: [{ type: 'text', text: input.text }] })
      this.awaitingResponse = true
    }
    await this.model.send(input)
  }

  say(text: string) {
    return this.send({ type: 'text', text })
  }

  /** Cancel the reply being spoken. */
  async interrupt(): Promise<void> {
    if (this.model.interrupt) await this.model.interrupt()
  }

  /** The next event, or the final `closed` event forever after the session ends. */
  async next(): Promise<VoiceEvent> {
    if (!this.started) throw new Error('session not started: call start() first')
    for (;;) {
      if (this.closed && !this.queue.items.length) return { type: 'closed', reason: this.closeReason }
      const item = await this.queue.get()
      if ('ev' in item) {
        if (item.ev.type === 'closed') this.closed = true
        return item.ev
      }
      if (item.generation !== this.generation) continue // a superseded connection's error
      const err = item.error
      if (err instanceof ConnectionTimeoutError && this.autoRestart()) {
        await this.restartConnection('timeout', item.generation, err.restart)
        continue
      }
      this.closed = true
      this.closeReason = 'error'
      this.stopTimers()
      try {
        await this.model.stop()
      } catch {}
      throw err
    }
  }

  async *events(): AsyncGenerator<VoiceEvent> {
    for (;;) {
      const e = await this.next()
      yield e
      if (e.type === 'closed') return
    }
  }

  private closeReason = 'stopped'

  async stop(reason = 'stopped'): Promise<void> {
    if (!this.started || this.closed || this.closeReason === 'stopping') return
    this.closeReason = 'stopping'
    this.stopTimers()
    this.generation++
    await Promise.allSettled([...this.pendingTools])
    try {
      await this.model.stop()
    } finally {
      this.closeReason = reason
      this.finishPending()
      this.emit({ type: 'closed', reason })
    }
  }

  /** Pending transcript/text blocks become incomplete when their connection ends. */
  private finishPending() {
    for (const m of this.messages) if (m.bidi?.status === 'pending') m.bidi.status = 'incomplete'
  }

  // ── turns: a proactive restart waits for one to finish ─────────────────
  private turnDone() {
    return !this.responseActive && !this.awaitingResponse
  }
  private updateTurn() {
    if (this.turnDone()) for (const r of this.boundary.splice(0)) r()
  }
  private waitTurn(): Promise<void> {
    if (this.turnDone()) return Promise.resolve()
    return new Promise((resolve) => {
      const t = this.clock.setTimeout(resolve, TURN_WAIT_S * 1000)
      this.boundary.push(() => {
        this.clock.clearTimeout(t)
        resolve()
      })
    })
  }

  // ── the proactive restart timer ─────────────────────────────────────────
  private stopTimers() {
    for (const t of this.timers.splice(0)) this.clock.clearTimeout(t)
  }
  private armTimer() {
    this.stopTimers()
    if (!this.autoRestart()) return
    const after = this.opts.restartAfterS ?? this.model.connection().restartAfterS
    if (!after || after <= 0) return
    const generation = this.generation
    const lead = Math.min(WARNING_S, after)
    this.timers.push(this.clock.setTimeout(() => this.emit({ type: 'warning', secondsLeft: lead }), (after - lead) * 1000))
    this.timers.push(
      this.clock.setTimeout(async () => {
        await this.waitTurn()
        try {
          await this.restartConnection('scheduled', generation)
        } catch (error) {
          this.queue.put({ error, generation: this.generation })
        }
      }, after * 1000),
    )
  }

  private async restartConnection(reason: 'timeout' | 'scheduled', generation: number, extra?: Record<string, unknown>) {
    if (this.closed || generation !== this.generation || this.restarting) return
    this.restarting = true
    this.stopTimers()
    this.gate = new Promise((r) => (this.openGate = r))
    try {
      this.emit({ type: 'restart', reason, interrupted: !this.turnDone() })
      this.generation++
      this.finishPending()
      const opts = this.startOpts(extra)
      if (this.model.restart) await this.model.restart(opts)
      else {
        try {
          await this.model.stop()
        } catch {}
        await this.model.start(opts)
      }
      this.connections++
      this.responseActive = false
      this.awaitingResponse = false
      this.updateTurn()
      this.read(this.generation)
      this.armTimer()
    } finally {
      this.restarting = false
      this.openGate()
    }
  }

  // ── the reader: one per connection generation ───────────────────────────
  private read(generation: number) {
    const blocks = new Map<string, { msg: BidiMessage; text: string; role: Role; kind: 'text' | 'reasoning' | 'transcript' }>()
    ;(async () => {
      try {
        for await (const e of this.model.receive()) {
          if (generation !== this.generation) return
          this.handle(e, blocks)
          if (e.type === 'tool_use_blocks') this.runTools(e.toolUses, generation)
        }
        if (generation === this.generation && !this.closed && this.closeReason !== 'stopping') {
          this.generation++
          this.stopTimers()
          this.closeReason = 'ended'
          this.finishPending()
          this.emit({ type: 'closed', reason: 'ended' })
        }
      } catch (error) {
        if (generation === this.generation) this.queue.put({ error, generation })
      }
    })()
  }

  private handle(e: BidiEvent, blocks: Map<string, { msg: BidiMessage; text: string; role: Role; kind: 'text' | 'reasoning' | 'transcript' }>) {
    switch (e.type) {
      case 'connection_start':
        return this.emit({ type: 'started', model: e.model })
      case 'response_start':
        this.responseActive = true
        this.awaitingResponse = false
        return this.updateTurn()
      case 'text_start':
      case 'reasoning_start':
      case 'transcript_start': {
        const role: Role = e.type === 'transcript_start' ? e.role : 'assistant'
        const kind = e.type === 'text_start' ? 'text' : e.type === 'reasoning_start' ? 'reasoning' : 'transcript'
        if (kind === 'transcript' && role === 'user') {
          this.awaitingResponse = true
          this.updateTurn()
        }
        const msg: BidiMessage = { role, content: [], bidi: { kind, status: 'pending' } }
        this.messages.push(msg)
        blocks.set(e.contentId, { msg, text: '', role, kind })
        return
      }
      case 'text_delta':
      case 'reasoning_delta':
      case 'transcript_delta': {
        const b = blocks.get(e.contentId)
        if (!b) return
        b.text += e.delta
        if (b.kind !== 'reasoning') this.emit({ type: 'partial', role: b.role, text: e.delta })
        return
      }
      case 'text_stop':
      case 'reasoning_stop':
      case 'transcript_stop': {
        const b = blocks.get(e.contentId)
        if (!b) return
        blocks.delete(e.contentId)
        b.msg.content = b.text ? [{ type: 'text', text: b.text }] : []
        b.msg.bidi!.status = 'complete'
        if (b.kind === 'text') this.emit({ type: 'text', text: b.text })
        else if (b.kind === 'transcript') this.emit({ type: 'transcript', role: b.role, text: b.text })
        return
      }
      case 'audio_delta':
        return this.emit({ type: 'audio', audio: e.audio })
      case 'barge_in':
        this.responseActive = false
        this.updateTurn()
        return this.emit({ type: 'bargeIn' })
      case 'response_stop':
        this.responseActive = false
        this.awaitingResponse = false
        this.updateTurn()
        return this.emit({ type: 'done' })
      case 'usage':
        this.inputTokens += e.input
        this.outputTokens += e.output
        return this.emit({ type: 'usage', input: e.input, output: e.output })
      case 'tool_use_blocks': {
        const uses: Block[] = e.toolUses.map((u) => ({ type: 'tool_use', id: u.id, name: u.name, input: u.input }))
        this.messages.push({ role: 'assistant', content: uses, bidi: { kind: 'tool_dispatch' } })
        this.messages.push({
          role: 'user',
          content: e.toolUses.map((u) => ({ type: 'tool_result', id: u.id, text: 'Tool call started. Its result will follow in a separate tool exchange.', isError: false })),
          bidi: { kind: 'tool_dispatch' },
        })
        for (const u of e.toolUses) {
          this.toolNames.set(u.id, u.name)
          this.emit({ type: 'toolUse', id: u.id, name: u.name, input: JSON.stringify(u.input ?? {}) })
        }
        return
      }
      default:
        return
    }
  }

  /** A provider's tool group runs concurrently; the results go back together. Audio keeps flowing. */
  private runTools(uses: ToolUse[], generation: number) {
    const run = (async () => {
      const results = await Promise.all(
        uses.map(async (u) => {
          let r: { text: string; isError: boolean }
          const known = this.tools.some((t) => t.name === u.name)
          if (!known) r = { text: `Error: unknown tool ${u.name}. Available tools: ${this.tools.map((t) => t.name).join(', ') || 'none'}`, isError: true }
          else if (u.invalid) r = { text: unreadable(u.name), isError: true }
          else if (!this.opts.callTool) r = { text: 'Error: this host runs no tools', isError: true }
          else {
            try {
              r = await this.opts.callTool(u.name, u.input ?? {})
            } catch (e: any) {
              r = { text: `Error: ${e?.message ?? e}`, isError: true }
            }
          }
          this.emit({ type: 'toolResult', id: u.id, name: u.name, output: r.text, ok: !r.isError })
          return { id: u.id, ...r }
        }),
      )
      this.messages.push({ role: 'assistant', content: uses.map((u) => ({ type: 'tool_use', id: u.id, name: u.name, input: u.input })), bidi: { kind: 'tool_result' } })
      this.messages.push({ role: 'user', content: results.map((r) => ({ type: 'tool_result', id: r.id, text: r.text, isError: r.isError })), bidi: { kind: 'tool_result' } })
      if (this.closed || this.closeReason === 'stopping') return
      // a restart may have swapped the connection meanwhile: send on the current one
      await this.gate
      void generation
      await this.model.send({ type: 'tool_results', results })
    })()
    const p = run.catch((error) => this.queue.put({ error, generation: this.generation }))
    this.pendingTools.add(p)
    p.finally(() => this.pendingTools.delete(p))
  }
}

// ── audio helpers ─────────────────────────────────────────────────────────

/** Root mean square of PCM16 samples, 0..1. */
export function rms(s: Int16Array): number {
  if (!s.length) return 0
  let sum = 0
  for (let i = 0; i < s.length; i++) sum += s[i] * s[i]
  return Math.sqrt(sum / s.length) / 32768
}

/** Linear resampling, good enough for speech between 8, 16, 24 and 48 kHz. */
export function resample(p: Pcm, rate: number): Pcm {
  if (p.rate === rate) return p
  const n = Math.max(0, Math.round((p.samples.length * rate) / p.rate))
  const out = new Int16Array(n)
  const step = p.rate / rate
  for (let i = 0; i < n; i++) {
    const x = i * step
    const j = Math.floor(x)
    const f = x - j
    const a = p.samples[j] ?? 0
    const b = p.samples[j + 1] ?? a
    out[i] = Math.round(a + (b - a) * f)
  }
  return { samples: out, rate }
}

export function tone(hz: number, seconds: number, rate = 24000, amp = 0.3): Pcm {
  const n = Math.round(seconds * rate)
  const s = new Int16Array(n)
  for (let i = 0; i < n; i++) s[i] = Math.round(Math.sin((2 * Math.PI * hz * i) / rate) * amp * 32767)
  return { samples: s, rate }
}

export function silence(seconds: number, rate = 24000): Pcm {
  return { samples: new Int16Array(Math.round(seconds * rate)), rate }
}

export function concatPcm(parts: Pcm[], rate = parts[0]?.rate ?? 24000): Pcm {
  const rs = parts.map((p) => resample(p, rate).samples)
  const out = new Int16Array(rs.reduce((n, s) => n + s.length, 0))
  let i = 0
  for (const s of rs) {
    out.set(s, i)
    i += s.length
  }
  return { samples: out, rate }
}

/** Split audio into chunks of `ms` milliseconds (the way a mic delivers it). */
export function chunks(p: Pcm, ms = 100): Pcm[] {
  const n = Math.max(1, Math.round((p.rate * ms) / 1000))
  const out: Pcm[] = []
  for (let i = 0; i < p.samples.length; i += n) out.push({ samples: p.samples.slice(i, i + n), rate: p.rate })
  return out
}

export function pcmToBase64(s: Int16Array): string {
  const bytes = new Uint8Array(s.buffer, s.byteOffset, s.byteLength)
  let bin = ''
  for (let i = 0; i < bytes.length; i += 0x8000) bin += String.fromCharCode(...bytes.subarray(i, i + 0x8000))
  return btoa(bin)
}

export function base64ToPcm(b64: string): Int16Array {
  const bin = atob(b64)
  const bytes = new Uint8Array(bin.length & ~1)
  for (let i = 0; i < bytes.length; i++) bytes[i] = bin.charCodeAt(i)
  return new Int16Array(bytes.buffer)
}

/** A 16-bit mono WAV file. */
export function encodeWav(p: Pcm): Uint8Array {
  const data = p.samples.byteLength
  const out = new Uint8Array(44 + data)
  const v = new DataView(out.buffer)
  const str = (o: number, s: string) => [...s].forEach((c, i) => (out[o + i] = c.charCodeAt(0)))
  str(0, 'RIFF'); v.setUint32(4, 36 + data, true); str(8, 'WAVE'); str(12, 'fmt ')
  v.setUint32(16, 16, true); v.setUint16(20, 1, true); v.setUint16(22, 1, true)
  v.setUint32(24, p.rate, true); v.setUint32(28, p.rate * 2, true); v.setUint16(32, 2, true); v.setUint16(34, 16, true)
  str(36, 'data'); v.setUint32(40, data, true)
  out.set(new Uint8Array(p.samples.buffer, p.samples.byteOffset, data), 44)
  return out
}

/** Read a PCM WAV (16-bit, any rate; stereo is mixed down). Throws on anything else. */
export function decodeWav(bytes: Uint8Array): Pcm {
  const v = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength)
  const tag = (o: number) => String.fromCharCode(bytes[o], bytes[o + 1], bytes[o + 2], bytes[o + 3])
  if (bytes.length < 12 || tag(0) !== 'RIFF' || tag(8) !== 'WAVE') throw new Error('not a WAV file')
  let o = 12
  let rate = 0, channels = 0, bits = 0, fmt = 0
  while (o + 8 <= bytes.length) {
    const id = tag(o)
    const size = v.getUint32(o + 4, true)
    if (id === 'fmt ') {
      fmt = v.getUint16(o + 8, true); channels = v.getUint16(o + 10, true); rate = v.getUint32(o + 12, true); bits = v.getUint16(o + 22, true)
    } else if (id === 'data') {
      if ((fmt !== 1 && fmt !== 0xfffe) || bits !== 16) throw new Error(`WAV must be 16-bit PCM (this one is format ${fmt}, ${bits}-bit)`)
      const end = Math.min(bytes.length, o + 8 + size)
      const frames = Math.floor((end - o - 8) / (2 * channels))
      const s = new Int16Array(frames)
      for (let i = 0; i < frames; i++) {
        let acc = 0
        for (let c = 0; c < channels; c++) acc += v.getInt16(o + 8 + (i * channels + c) * 2, true)
        s[i] = Math.round(acc / channels)
      }
      return { samples: s, rate }
    }
    o += 8 + size + (size & 1)
  }
  throw new Error('WAV has no data chunk')
}
