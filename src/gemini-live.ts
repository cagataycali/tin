// `model: "gemini-live:<model>"`: the Gemini Live API (BidiGenerateContent) over one WebSocket.
//
// PCM16 mono in at 16 kHz, out at 24 kHz; server voice-activity detection and barge-in
// (`interrupted`); input and output transcription; function calls; session resumption handles,
// so a restart (GoAway or the 9-minute timer) resumes the server-side session instead of
// replaying history. Ported from the reference provider in strands-agents/harness-sdk
// (strands/bidi/models/google.py), written against the raw JSON protocol instead of the SDK.
//
// Tested with recorded-shape fixtures only: there was no Gemini key when this was written.

import { ConnectionTimeoutError, base64ToPcm, pcmToBase64 } from './bidi.ts'
import type { AudioFormat, BidiEvent, BidiInput, BidiModel, ConnectionConfig, StartOptions } from './bidi.ts'
import { defaultConnect } from './openai-realtime.ts'
import type { WsConnect, WsLike } from './openai-realtime.ts'
import type { Message } from './models.ts'

/** Gemini Live on Vertex AI: the regional endpoint (an express key alone is refused on the global one). */
export const vertexLiveUrl = (location: string) => `wss://${location}-aiplatform.googleapis.com/ws/google.cloud.aiplatform.v1beta1.LlmBidiService/BidiGenerateContent`
export const GEMINI_LIVE_URL = 'wss://generativelanguage.googleapis.com/ws/google.ai.generativelanguage.v1beta.GenerativeService.BidiGenerateContent'

export interface GeminiLiveOptions {
  model: string
  apiKey: string
  url?: string
  /** The model's resource name in setup; default models/<model>. Vertex AI wants projects/<p>/locations/<l>/publishers/google/models/<model>. */
  modelPath?: string
  voice?: string
  inputRate?: number
  /** Deep-merged into `setup` (generationConfig, realtimeInputConfig, ...). */
  setup?: Record<string, any>
  connect?: WsConnect
  connection?: ConnectionConfig
}

const merge = (a: any, b: any): any => {
  if (!b || typeof b !== 'object' || Array.isArray(b)) return b ?? a
  const out: any = { ...(a ?? {}) }
  for (const [k, v] of Object.entries(b)) out[k] = v && typeof v === 'object' && !Array.isArray(v) ? merge(out[k], v) : v
  return out
}
let ids = 0
const uid = (p: string) => `${p}${Date.now().toString(36)}${(++ids).toString(36)}`

export class GeminiLiveModel implements BidiModel {
  readonly modelId: string
  private o: GeminiLiveOptions
  private ws?: WsLike
  private q: (BidiEvent | Error | null)[] = []
  private wake?: () => void
  private stopped = false
  /** The latest resumption handle the server gave; a restart resumes with it. */
  handle?: string
  private ready?: { resolve: () => void; reject: (e: Error) => void }
  // turn state
  private responseId?: string
  private inputId?: string
  private outputId?: string
  private textId?: string
  private audioId?: string
  private interrupted = false
  private toolNames = new Map<string, string>()

  constructor(o: GeminiLiveOptions) {
    this.o = o
    this.modelId = o.model
  }

  audio(): { input: AudioFormat; output: AudioFormat } {
    return { input: { rate: this.o.inputRate ?? 16000, channels: 1, format: 'pcm' }, output: { rate: 24000, channels: 1, format: 'pcm' } }
  }
  /** Gemini audio sessions last about 10 minutes; restart at 9 (resuming with the handle). */
  connection(): ConnectionConfig {
    return { restartAfterS: 540, ...this.o.connection }
  }

  setupMessage(opts: StartOptions, handle?: string): Record<string, any> {
    if (opts.effort) throw new Error('gemini-live takes no effort: here (it is wired for openai-realtime only): remove it from the voice agent')
    const hasHistory = !handle && opts.messages.some((m) => m.content.some((b) => b.type === 'text'))
    const voice = opts.voice || this.o.voice
    const setup: Record<string, any> = {
      model: this.o.modelPath ?? (this.o.model.startsWith('models/') ? this.o.model : `models/${this.o.model}`),
      generationConfig: { responseModalities: ['AUDIO'], ...(voice ? { speechConfig: { voiceConfig: { prebuiltVoiceConfig: { voiceName: voice } } } } : {}) },
      inputAudioTranscription: {},
      outputAudioTranscription: {},
      contextWindowCompression: { slidingWindow: {} },
      sessionResumption: handle ? { handle } : {},
    }
    if (opts.system) setup.systemInstruction = { parts: [{ text: opts.system }] }
    if (opts.tools.length) setup.tools = [{ functionDeclarations: opts.tools.map((t) => ({ name: t.name, description: t.description, parametersJsonSchema: t.schema })) }]
    if (hasHistory) setup.historyConfig = { initialHistoryInClientContent: true }
    return { setup: merge(setup, this.o.setup) }
  }

  private push(e: BidiEvent | Error | null) {
    this.q.push(e)
    const w = this.wake
    this.wake = undefined
    w?.()
  }
  private sendJson(e: Record<string, unknown>) {
    if (!this.ws) throw new Error('gemini-live: not connected')
    this.ws.send(JSON.stringify(e))
  }

  async start(opts: StartOptions): Promise<void> {
    await this.open(opts, undefined)
    this.history(opts.messages)
  }

  private async open(opts: StartOptions, handle: string | undefined) {
    this.q = []
    this.stopped = false
    this.responseId = this.inputId = this.outputId = this.textId = this.audioId = undefined
    this.interrupted = false
    const url = `${this.o.url ?? GEMINI_LIVE_URL}?key=${encodeURIComponent(this.o.apiKey)}`
    const ws = await (this.o.connect ?? defaultConnect)(url, { headers: {}, protocols: [] })
    this.ws = ws
    ;(ws as any).binaryType = 'arraybuffer'
    const setupDone = new Promise<void>((resolve, reject) => (this.ready = { resolve, reject }))
    ws.addEventListener('message', (m: any) => {
      if (this.ws !== ws) return
      try {
        const data = typeof m.data === 'string' ? m.data : new TextDecoder().decode(m.data)
        this.onMessage(JSON.parse(data))
      } catch (e) {
        this.push(e as Error)
      }
    })
    ws.addEventListener('close', (e: any) => {
      if (this.ws !== ws) return
      this.ws = undefined
      const err = new Error(`gemini-live: the connection closed (${e?.code ?? '?'}${e?.reason ? ' ' + e.reason : ''})`)
      if (this.ready) {
        this.ready.reject(err)
        this.ready = undefined
      }
      if (this.stopped) return this.push(null)
      this.push(err)
    })
    this.sendJson(this.setupMessage(opts, handle))
    await setupDone
    this.push({ type: 'connection_start', connectionId: uid('conn_'), model: this.o.model })
  }

  /** Earlier text turns, seeded once as client content before realtime input starts. */
  private history(messages: Message[]) {
    const turns = messages
      .map((m) => ({ role: m.role === 'assistant' ? 'model' : 'user', parts: m.content.filter((b) => b.type === 'text').map((b: any) => ({ text: b.text })) }))
      .filter((t) => t.parts.length)
    if (turns.length) this.sendJson({ clientContent: { turns, turnComplete: true } })
  }

  /** Resume with the handle (from GoAway or the last update); without one, or if refused, start fresh with history. */
  async restart(opts: StartOptions): Promise<void> {
    const handle = (opts.restart?.handle as string | undefined) ?? this.handle
    const names = new Map(this.toolNames)
    await this.stop()
    let resumed = false
    if (handle) {
      try {
        await this.open(opts, handle)
        resumed = true
      } catch {
        this.handle = undefined
        await this.stop()
      }
    }
    if (!resumed) await this.start(opts)
    this.toolNames = names
  }

  async stop(): Promise<void> {
    this.stopped = true
    const ws = this.ws
    this.ws = undefined
    ws?.close(1000)
    this.push(null)
  }

  async send(input: BidiInput): Promise<void> {
    if (input.type === 'audio') return this.sendJson({ realtimeInput: { audio: { data: pcmToBase64(input.audio.samples), mimeType: `audio/pcm;rate=${this.audio().input.rate}` } } })
    // a picture is one frame of the realtime video input (no Gemini key when this was written: fixture-tested only)
    if (input.type === 'image') return this.sendJson({ realtimeInput: { video: { data: input.data, mimeType: input.mediaType } } })
    if (input.type === 'text') return this.sendJson({ clientContent: { turns: [{ role: 'user', parts: [{ text: input.text }] }], turnComplete: true } })
    this.sendJson({
      toolResponse: {
        functionResponses: input.results.map((r) => ({ id: r.id, name: this.toolNames.get(r.id) ?? '', response: r.isError ? { error: r.text } : { result: r.text } })),
      },
    })
    for (const r of input.results) this.toolNames.delete(r.id)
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

  private startResponse() {
    if (this.responseId) return
    this.responseId = uid('resp_')
    this.push({ type: 'response_start', responseId: this.responseId })
  }
  private stopInput() {
    if (!this.inputId) return
    this.push({ type: 'transcript_stop', contentId: this.inputId, role: 'user' })
    this.inputId = undefined
  }
  private complete() {
    this.stopInput()
    if (this.audioId) this.push({ type: 'audio_stop', contentId: this.audioId })
    if (this.textId) this.push({ type: 'text_stop', contentId: this.textId })
    if (this.outputId) this.push({ type: 'transcript_stop', contentId: this.outputId, role: 'assistant' })
    if (this.responseId) this.push({ type: 'response_stop', responseId: this.responseId })
    this.responseId = this.outputId = this.textId = this.audioId = undefined
    this.interrupted = false
  }

  onMessage(m: any): void {
    if (m.setupComplete) {
      this.ready?.resolve()
      this.ready = undefined
      return
    }
    if (m.error) {
      const err = new Error(`gemini-live: ${m.error.message ?? JSON.stringify(m.error)}`)
      if (this.ready) {
        this.ready.reject(err)
        this.ready = undefined
      } else this.push(err)
      return
    }
    if (m.sessionResumptionUpdate?.resumable && m.sessionResumptionUpdate.newHandle) this.handle = m.sessionResumptionUpdate.newHandle
    if (m.goAway) {
      this.push(new ConnectionTimeoutError(`gemini-live: the server is ending the session (${m.goAway.timeLeft ?? 'soon'})`, { handle: this.handle }))
      return
    }
    const sc = m.serverContent
    if (sc) {
      if (sc.interrupted) {
        this.push({ type: 'barge_in' })
        this.interrupted = true
        if (this.audioId) {
          this.push({ type: 'audio_stop', contentId: this.audioId })
          this.audioId = undefined
        }
      }
      const it = sc.inputTranscription
      if (it?.text) {
        if (!this.inputId) {
          this.inputId = uid('in_')
          this.push({ type: 'transcript_start', contentId: this.inputId, role: 'user' })
        }
        this.push({ type: 'transcript_delta', contentId: this.inputId, role: 'user', delta: it.text })
      }
      if (it?.finished) this.stopInput()
      const ot = sc.outputTranscription
      if (ot?.text) {
        this.startResponse()
        if (!this.outputId) {
          this.outputId = uid('out_')
          this.push({ type: 'transcript_start', contentId: this.outputId, role: 'assistant' })
        }
        this.push({ type: 'transcript_delta', contentId: this.outputId, role: 'assistant', delta: ot.text })
      }
      for (const part of sc.modelTurn?.parts ?? []) {
        if (part.inlineData?.data && /^audio\//.test(part.inlineData.mimeType ?? 'audio/pcm')) {
          this.startResponse()
          if (!this.audioId) {
            this.audioId = uid('audio_')
            this.push({ type: 'audio_start', contentId: this.audioId })
          }
          this.push({ type: 'audio_delta', contentId: this.audioId, audio: { samples: base64ToPcm(part.inlineData.data), rate: 24000 } })
        } else if (part.text && !part.thought) {
          this.startResponse()
          if (!this.textId) {
            this.textId = uid('text_')
            this.push({ type: 'text_start', contentId: this.textId })
          }
          this.push({ type: 'text_delta', contentId: this.textId, delta: part.text })
        }
      }
      if ((sc.generationComplete || sc.turnComplete) && this.audioId) {
        this.push({ type: 'audio_stop', contentId: this.audioId })
        this.audioId = undefined
      }
    }
    const calls = m.toolCall?.functionCalls
    if (calls?.length) {
      this.startResponse()
      for (const c of calls) this.toolNames.set(c.id, c.name)
      this.push({ type: 'tool_use_blocks', toolUses: calls.map((c: any) => ({ id: c.id, name: c.name, input: c.args ?? {} })) })
    }
    const u = m.usageMetadata
    if (u) this.push({ type: 'usage', input: u.promptTokenCount ?? 0, output: u.responseTokenCount ?? 0, total: u.totalTokenCount ?? 0 })
    if (sc?.turnComplete) this.complete()
  }
}
