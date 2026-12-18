// `model: "openai-realtime:<model>"`: the OpenAI Realtime API over one WebSocket.
//
// PCM16 mono at 24 kHz both ways, server voice-activity detection (which also gives barge-in),
// tools as functions, user transcripts from a transcription model. Ported from the reference
// provider in strands-agents/harness-sdk (strands/bidi/models/openai/realtime.py).
//
// A picture (Session.see) is a user message item with one input_image (a data URL); no response is asked for, so the
// model answers the next thing said. PNG, JPEG and WebP only: probed live 2026-12-11 on gpt-realtime-2.1, those three
// items are added and a GIF gets `image_format_not_supported`, an error event that would end the call, so it is
// refused here first (the API reference names only PNG and JPEG). `effort:` is session.reasoning.effort (gpt-realtime-2 and later, -mini too;
// probed live 2026-12-11: minimal | low | medium | high | xhigh, `max` is refused by the API, so here too).
//
// Runs in Node and in the browser: a browser WebSocket cannot set headers, so the key goes in the
// `openai-insecure-api-key.<key>` subprotocol there (the visitor's own key, from their browser).

import { ConnectionTimeoutError, base64ToPcm, pcmToBase64, toolCall } from './bidi.ts'
import type { AudioFormat, BidiEvent, BidiInput, BidiModel, ConnectionConfig, StartOptions } from './bidi.ts'
import type { Message } from './models.ts'

export const OPENAI_REALTIME_URL = 'wss://api.openai.com/v1/realtime'
const RATE = 24000
/** OpenAI ends a session at 60 minutes; the reference restarts at 45 (50 min timeout - 5 min margin). */
const TIMEOUT_S = 3000
const RESTART_MARGIN_S = 300
/** session.reasoning.effort, as the API takes it. */
const REALTIME_EFFORTS = ['minimal', 'low', 'medium', 'high', 'xhigh']
/** input_image types the API takes (see the header). */
const IMAGE_TYPES = ['image/png', 'image/jpeg', 'image/webp']
const RESTART_INSTRUCTION = 'The connection was re-established mid-conversation. Continue seamlessly from the prior context: do not greet or re-introduce yourself, and keep replying in the language already in use.'

/** The part of a WebSocket this provider uses (browser, Node and test fakes all have it). */
export interface WsLike {
  send(data: string): void
  close(code?: number, reason?: string): void
  addEventListener(type: 'message' | 'close' | 'error', f: (e: any) => void): void
}
export type WsConnect = (url: string, o: { headers: Record<string, string>; protocols: string[] }) => Promise<WsLike>

/** On Cloudflare Workers (tin.ad, --target cloudflare): fetch with Upgrade, the key in a header, never a subprotocol. */
const workersConnect: WsConnect = async (url, o) => {
  let r: any
  try {
    r = await fetch(url.replace(/^ws/, 'http'), { headers: { ...o.headers, Upgrade: 'websocket', 'Sec-WebSocket-Protocol': 'realtime' } })
  } catch (e: any) {
    throw new Error(`could not connect to ${url.split('?')[0]}${e?.message ? ': ' + e.message : ''}`)
  }
  const ws = r.webSocket
  if (!ws) throw new Error(`could not connect to ${url.split('?')[0]}: HTTP ${r.status}${r.status === 401 ? ' (the key was refused)' : ''}`)
  ws.accept()
  return ws
}

/** The platform WebSocket; in Node with headers (undici), on Workers by fetch, in a browser with the key subprotocol. */
export const defaultConnect: WsConnect = (url, o) =>
  (globalThis as any).navigator?.userAgent === 'Cloudflare-Workers' ? workersConnect(url, o) : new Promise((resolve, reject) => {
    const WS = (globalThis as any).WebSocket
    if (!WS) return reject(new Error('this runtime has no WebSocket'))
    const node = typeof process !== 'undefined' && !!(process as any).versions?.node
    const ws = node ? new WS(url, { headers: o.headers, protocols: o.protocols.filter((p) => !p.startsWith('openai-insecure-api-key.')) }) : new WS(url, o.protocols)
    const fail = (e: any) => reject(new Error(`could not connect to ${url.split('?')[0]}${e?.message ? ': ' + e.message : ''}`))
    ws.addEventListener('open', () => {
      ws.removeEventListener?.('error', fail)
      resolve(ws)
    })
    ws.addEventListener('error', fail)
  })

/**
 * A web page's way in, the documented one: mint a short-lived client secret with the visitor's key over HTTPS
 * (POST /v1/realtime/client_secrets), and put that, not the key, in the WebSocket handshake. Every connection, restarts
 * included, mints its own. When the page cannot make that request at all (no HTTP answer), `note` says so and the key
 * itself goes in the handshake to the same host; an HTTP error (a refused key, no access) is the error, as the server put it.
 */
export function clientSecretConnect(apiKey: string, model: string, o: { fetch?: typeof fetch; connect?: WsConnect; note?: (text: string) => void } = {}): WsConnect {
  return async (url, c) => {
    const connect = o.connect ?? defaultConnect
    const at = new URL(url.split('?')[0].replace(/^ws/, 'http') + '/client_secrets')
    let r: Response
    try {
      r = await (o.fetch ?? fetch)(at, { method: 'POST', headers: { Authorization: `Bearer ${apiKey}`, 'Content-Type': 'application/json' }, body: JSON.stringify({ session: { type: 'realtime', model } }) })
    } catch {
      o.note?.(`this page could not ask ${at.host} for a short-lived secret, so your key goes in the WebSocket handshake to ${at.host}`)
      return connect(url, c)
    }
    const body: any = await r.json().catch(() => undefined)
    if (!r.ok || typeof body?.value !== 'string') throw new Error(`openai-realtime: no client secret from ${at.host} (HTTP ${r.status}${body?.error?.message ? ': ' + String(body.error.message).split(apiKey).join('[key]') : ''})`)
    return connect(url, { headers: { ...c.headers, Authorization: `Bearer ${body.value}` }, protocols: ['realtime', `openai-insecure-api-key.${body.value}`] })
  }
}

export interface OpenAIRealtimeOptions {
  model: string
  apiKey: string
  url?: string
  organization?: string
  project?: string
  /** A voice name (alloy, ash, ballad, coral, echo, sage, shimmer, verse, marin, cedar). */
  voice?: string
  /** User transcripts: a transcription model, or '' for none (default gpt-4o-mini-transcribe). */
  transcribe?: string
  /** Deep-merged into the session config (the reference's `params`). */
  session?: Record<string, any>
  connect?: WsConnect
  connection?: ConnectionConfig
  /** Seconds after connecting at which the provider's own timeout is reported (default 3000). */
  timeoutS?: number
  now?: () => number
}

const merge = (a: any, b: any): any => {
  if (!b || typeof b !== 'object' || Array.isArray(b)) return b ?? a
  const out: any = { ...(a ?? {}) }
  for (const [k, v] of Object.entries(b)) out[k] = v && typeof v === 'object' && !Array.isArray(v) ? merge(out[k], v) : v
  return out
}

let ids = 0
const uid = (p: string) => `${p}${Date.now().toString(36)}${(++ids).toString(36)}`

export class OpenAIRealtimeModel implements BidiModel {
  readonly modelId: string
  private o: OpenAIRealtimeOptions
  private ws?: WsLike
  private q: (BidiEvent | Error | null)[] = []
  private wake?: () => void
  private connectedAt = 0
  private connectionId = ''
  // response scheduling (one response at a time; after tools, after the user turn)
  private active = new Set<string>()
  private responsePending = false
  private responseRequested = false
  private inputAudioPending = false
  private pendingTools = new Set<string>()
  // stream identities
  private transcripts = new Map<string, boolean>() // content id -> has deltas
  private audioIds = new Map<string, string>()
  /** When the audio sent so far finishes playing (wall clock, ms): barge-in is possible until then. */
  private playUntil = 0
  private transcription = true
  private stopped = false

  constructor(o: OpenAIRealtimeOptions) {
    this.o = o
    this.modelId = o.model
  }

  audio(): { input: AudioFormat; output: AudioFormat } {
    return { input: { rate: RATE, channels: 1, format: 'pcm' }, output: { rate: RATE, channels: 1, format: 'pcm' } }
  }
  connection(): ConnectionConfig {
    const timeout = this.o.timeoutS ?? TIMEOUT_S
    return { restartAfterS: timeout - RESTART_MARGIN_S, ...this.o.connection }
  }

  sessionConfig(opts: StartOptions): Record<string, any> {
    const transcribe = this.o.transcribe ?? 'gpt-4o-mini-transcribe'
    const config: Record<string, any> = {
      type: 'realtime',
      instructions: opts.system || 'You are a helpful assistant. Keep your answers clear and short.',
      output_modalities: ['audio'],
      audio: {
        input: {
          format: { type: 'audio/pcm', rate: RATE },
          turn_detection: { type: 'server_vad', threshold: 0.5, prefix_padding_ms: 300, silence_duration_ms: 500 },
          ...(transcribe ? { transcription: { model: transcribe } } : {}),
        },
        output: { format: { type: 'audio/pcm', rate: RATE }, ...(opts.voice || this.o.voice ? { voice: opts.voice || this.o.voice } : {}) },
      },
    }
    if (opts.tools.length) config.tools = opts.tools.map((t) => ({ type: 'function', name: t.name, description: t.description, parameters: t.schema }))
    if (opts.effort) {
      if (!REALTIME_EFFORTS.includes(opts.effort)) throw new Error(`openai-realtime has effort ${REALTIME_EFFORTS.join(', ')}, not ${opts.effort}`)
      config.reasoning = { effort: opts.effort }
    }
    const merged = merge(config, this.o.session)
    const td = merged.audio?.input?.turn_detection
    if (!td || td.create_response === false || td.interrupt_response === false) throw new Error('openai-realtime needs turn detection with create_response and interrupt_response on (barge-in depends on it)')
    return merged
  }

  private push(e: BidiEvent | Error | null) {
    this.q.push(e)
    const w = this.wake
    this.wake = undefined
    w?.()
  }

  private sendEvent(e: Record<string, unknown>) {
    if (!this.ws) throw new Error('openai-realtime: not connected')
    this.ws.send(JSON.stringify(e))
  }

  async start(opts: StartOptions): Promise<void> {
    const config = this.sessionConfig(opts)
    this.transcription = !!config.audio?.input?.transcription
    this.q = []
    this.active.clear()
    this.responsePending = this.responseRequested = this.inputAudioPending = false
    this.transcripts.clear()
    this.audioIds.clear()
    this.playUntil = 0
    this.stopped = false
    const url = `${this.o.url ?? OPENAI_REALTIME_URL}?model=${encodeURIComponent(this.o.model)}`
    const headers: Record<string, string> = { Authorization: `Bearer ${this.o.apiKey}` }
    if (this.o.organization) headers['OpenAI-Organization'] = this.o.organization
    if (this.o.project) headers['OpenAI-Project'] = this.o.project
    const ws = await (this.o.connect ?? defaultConnect)(url, { headers, protocols: ['realtime', `openai-insecure-api-key.${this.o.apiKey}`] })
    this.ws = ws
    this.connectionId = uid('conn_')
    this.connectedAt = (this.o.now ?? Date.now)()
    ws.addEventListener('message', (m: any) => {
      if (this.ws !== ws) return
      try {
        this.onEvent(JSON.parse(typeof m.data === 'string' ? m.data : new TextDecoder().decode(m.data)))
      } catch (e) {
        this.push(e as Error)
      }
    })
    ws.addEventListener('close', (e: any) => {
      if (this.ws !== ws) return
      this.ws = undefined
      if (this.stopped) return this.push(null)
      const elapsed = ((this.o.now ?? Date.now)() - this.connectedAt) / 1000
      // the server ends a session at its limit; anything else is an error the program sees
      if (elapsed >= (this.o.timeoutS ?? TIMEOUT_S) - 60 || /expired|max.*duration/i.test(e?.reason ?? '')) this.push(new ConnectionTimeoutError(`openai-realtime: the session ended after ${Math.round(elapsed)} s`))
      else this.push(new Error(`openai-realtime: the connection closed (${e?.code ?? '?'}${e?.reason ? ' ' + e.reason : ''})`))
    })
    this.push({ type: 'connection_start', connectionId: this.connectionId, model: this.o.model })
    this.sendEvent({ type: 'session.update', session: config })
    this.replay(opts.messages)
  }

  /** Earlier conversation as conversation items (call ids cut to OpenAI's 32 characters). */
  private replay(messages: Message[]) {
    for (const m of messages) {
      const content: any[] = []
      for (const b of m.content) {
        if (b.type === 'text') content.push({ type: m.role === 'user' ? 'input_text' : 'output_text', text: b.text })
        else if (b.type === 'tool_use') this.sendEvent({ type: 'conversation.item.create', item: { type: 'function_call', call_id: b.id.slice(0, 32), name: b.name, arguments: JSON.stringify(b.input ?? {}) } })
        else if (b.type === 'tool_result') this.sendEvent({ type: 'conversation.item.create', item: { type: 'function_call_output', call_id: b.id.slice(0, 32), output: b.text } })
      }
      if (content.length) this.sendEvent({ type: 'conversation.item.create', item: { type: 'message', role: m.role, content } })
    }
  }

  async restart(opts: StartOptions): Promise<void> {
    const tools = new Set(this.pendingTools)
    await this.stop()
    await this.start(opts)
    this.pendingTools = tools
    try {
      this.sendEvent({ type: 'conversation.item.create', item: { type: 'message', role: 'system', content: [{ type: 'input_text', text: RESTART_INSTRUCTION }] } })
    } catch {}
  }

  async stop(): Promise<void> {
    this.stopped = true
    const ws = this.ws
    this.ws = undefined
    if (ws) ws.close(1000)
    this.push(null)
  }

  async interrupt(): Promise<void> {
    if (!this.active.size) return
    this.sendEvent({ type: 'response.cancel' })
    this.sendEvent({ type: 'output_audio_buffer.clear' })
  }

  async send(input: BidiInput): Promise<void> {
    if (input.type === 'audio') return this.sendEvent({ type: 'input_audio_buffer.append', audio: pcmToBase64(input.audio.samples) })
    // a picture joins the conversation; the reply comes with the next thing said
    if (input.type === 'image' && !IMAGE_TYPES.includes(input.mediaType)) throw new Error(`openai-realtime takes PNG, JPEG and WebP pictures, not ${input.mediaType}`)
    if (input.type === 'image') return this.sendEvent({ type: 'conversation.item.create', item: { id: uid('item_').slice(0, 32), type: 'message', role: 'user', content: [{ type: 'input_image', image_url: `data:${input.mediaType};base64,${input.data}` }] } })
    if (input.type === 'text') this.sendItem({ type: 'message', role: 'user', content: [{ type: 'input_text', text: input.text }] })
    else for (const r of input.results) {
      this.pendingTools.delete(r.id)
      this.sendItem({ type: 'function_call_output', call_id: r.id, output: r.isError && !/^Error:/.test(r.text) ? `Error: ${r.text}` : r.text })
    }
  }

  private sendItem(item: Record<string, unknown>) {
    this.responsePending = true
    this.sendEvent({ type: 'conversation.item.create', item: { id: uid('item_').slice(0, 32), ...item } })
    this.flush()
  }

  /** Ask for a response unless one is running, speech is coming in, or tool results are owed. */
  private flush() {
    if (this.inputAudioPending || !this.responsePending || this.responseRequested || this.active.size || this.pendingTools.size) return
    this.responsePending = false
    this.responseRequested = true
    this.sendEvent({ type: 'response.create' })
  }

  async *receive(): AsyncIterable<BidiEvent> {
    for (;;) {
      while (!this.q.length) await new Promise<void>((r) => (this.wake = r))
      const e = this.q.shift()!
      if (e === null) return
      if (e instanceof Error) throw e
      yield e
    }
  }

  // ── server events → the reference taxonomy ─────────────────────────────
  private startTranscript(role: 'user' | 'assistant', id: string) {
    if (this.transcripts.has(id)) return
    this.transcripts.set(id, false)
    this.push({ type: 'transcript_start', contentId: id, role })
  }
  private transcriptDelta(role: 'user' | 'assistant', id: string, delta: string) {
    if (!delta) return
    this.startTranscript(role, id)
    this.transcripts.set(id, true)
    this.push({ type: 'transcript_delta', contentId: id, role, delta })
  }
  private stopTranscript(role: 'user' | 'assistant', id: string, final: string) {
    this.startTranscript(role, id)
    const had = this.transcripts.get(id)
    this.transcripts.delete(id)
    if (final && !had) this.push({ type: 'transcript_delta', contentId: id, role, delta: final })
    this.push({ type: 'transcript_stop', contentId: id, role })
  }
  private startAudio(responseId: string) {
    if (this.audioIds.has(responseId)) return this.audioIds.get(responseId)!
    const id = uid('audio_')
    this.audioIds.set(responseId, id)
    this.push({ type: 'audio_start', contentId: id })
    return id
  }
  private stopAudio(responseId: string) {
    const id = this.audioIds.get(responseId)
    if (!id) return
    this.audioIds.delete(responseId)
    this.push({ type: 'audio_stop', contentId: id })
  }

  onEvent(e: any): void {
    switch (e.type) {
      case 'input_audio_buffer.speech_started':
        this.inputAudioPending = true
        // the user talks over a reply that is being spoken: barge-in (the server cancels the response)
        if ((this.o.now ?? Date.now)() < this.playUntil) {
          this.playUntil = 0
          this.push({ type: 'barge_in' })
        }
        if (this.transcription && e.item_id) this.startTranscript('user', e.item_id)
        return
      case 'input_audio_buffer.committed':
        this.inputAudioPending = false
        this.responseRequested = true // server VAD creates the response for this utterance
        if (this.transcription && e.item_id) this.startTranscript('user', e.item_id)
        return
      case 'conversation.item.input_audio_transcription.delta':
        return this.transcriptDelta('user', e.item_id, e.delta ?? '')
      case 'conversation.item.input_audio_transcription.completed':
        return this.stopTranscript('user', e.item_id, e.transcript ?? '')
      case 'conversation.item.input_audio_transcription.failed':
        if (this.transcripts.has(e.item_id)) this.stopTranscript('user', e.item_id, '')
        return
      case 'response.created': {
        const id = e.response?.id ?? uid('resp_')
        if (this.active.has(id)) return
        this.active.add(id)
        this.responseRequested = false
        this.push({ type: 'response_start', responseId: id })
        return
      }
      case 'response.output_audio.delta': {
        const cid = this.startAudio(e.response_id)
        const samples = base64ToPcm(e.delta)
        const now = (this.o.now ?? Date.now)()
        this.playUntil = Math.max(this.playUntil, now) + (samples.length / RATE) * 1000
        this.push({ type: 'audio_delta', contentId: cid, audio: { samples, rate: RATE } })
        return
      }
      case 'response.output_audio.done':
        return this.stopAudio(e.response_id)
      case 'response.output_audio_transcript.delta':
        return this.transcriptDelta('assistant', e.response_id, e.delta ?? '')
      case 'response.output_text.delta': {
        const cid = `${e.response_id}:text`
        if (!this.transcripts.has(cid)) {
          this.transcripts.set(cid, true)
          this.push({ type: 'text_start', contentId: cid })
        }
        this.push({ type: 'text_delta', contentId: cid, delta: e.delta ?? '' })
        return
      }
      case 'response.output_item.done': {
        const item = e.item ?? {}
        if (item.type === 'function_call' && item.status === 'completed') {
          this.pendingTools.add(item.call_id)
          this.push({ type: 'tool_use_blocks', toolUses: [toolCall(item.call_id, item.name, item.arguments)] })
        }
        return
      }
      case 'response.done':
        return this.done(e.response ?? {})
      case 'error': {
        const code = e.error?.code ?? ''
        if (code === 'response_cancel_not_active') return
        if (code === 'conversation_already_has_active_response') {
          this.responseRequested = false
          this.responsePending = true
          return
        }
        if (code === 'session_expired') return this.push(new ConnectionTimeoutError('openai-realtime: session expired'))
        // configuration and auth problems end the session with the server's own words
        this.push(new Error(`openai-realtime: ${e.error?.message ?? code ?? 'error'}`))
        return
      }
      default:
        return
    }
  }

  private done(r: any) {
    const id = r.id ?? 'unknown'
    if (!this.active.has(id)) return
    this.active.delete(id)
    this.stopAudio(id)
    const parts = (r.output ?? [])
      .filter((i: any) => i.type === 'message' && i.role === 'assistant')
      .flatMap((i: any) => i.content ?? [])
    const said = parts.filter((p: any) => p.type === 'output_audio').map((p: any) => p.transcript ?? '').join('\n\n')
    if (said || this.transcripts.has(id)) this.stopTranscript('assistant', id, said)
    const tid = `${id}:text`
    const text = parts.filter((p: any) => p.type === 'output_text').map((p: any) => p.text ?? '').join('\n\n')
    if (text || this.transcripts.has(tid)) {
      if (!this.transcripts.has(tid)) {
        this.push({ type: 'text_start', contentId: tid })
        this.push({ type: 'text_delta', contentId: tid, delta: text })
      }
      this.transcripts.delete(tid)
      this.push({ type: 'text_stop', contentId: tid })
    }
    const u = r.usage
    if (u) this.push({ type: 'usage', input: u.input_tokens ?? 0, output: u.output_tokens ?? 0, total: u.total_tokens ?? 0 })
    this.push({ type: 'response_stop', responseId: id })
    this.flush()
  }
}
