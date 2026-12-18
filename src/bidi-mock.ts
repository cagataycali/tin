// `model: "mock"` on a voice agent: a scripted, offline speech-to-speech model.
//
// It behaves like a very literal live model, so every talking-agent test runs without a network:
//   - text from say() is a user turn; audio is a user turn when it has speech (RMS energy)
//     followed by 400 ms of quiet. What it "heard" is `hear(pcm)` (default: "(1.2 s of speech)");
//   - it calls the tools a turn names (like the text mock, but never one it was not asked for),
//     then answers with their results; otherwise it answers "mock: <what it heard>";
//   - every answer is an assistant transcript plus audio: a tone, 60 ms per character, in
//     100 ms chunks, so a program can play it and a test can measure it;
//   - a picture (Session.see) is noted, and the next answer names it: "mock: what is this? [picture: image/png, 3 bytes]";
//   - speech in the input while it is answering is a barge-in: the rest of the audio is dropped;
//   - `limitResponses: n` makes the connection time out after n answers (to test restarts).

import { mockChat } from './models.ts'
import type { Message } from './models.ts'
import { ConnectionTimeoutError, chunks, rms, tone } from './bidi.ts'
import type { AudioFormat, BidiEvent, BidiInput, BidiModel, ConnectionConfig, Pcm, StartOptions } from './bidi.ts'

export interface MockVoiceOptions {
  /** What the mock "hears" in a stretch of speech. */
  hear?: (speech: Pcm) => string
  /** Milliseconds between audio chunks it sends (0 = as fast as the event loop allows). */
  paceMs?: number
  /** Time out the connection after this many answers. */
  limitResponses?: number
  connection?: ConnectionConfig
  rate?: number
}

const SPEECH = 0.02
const QUIET_MS = 400

export class MockVoiceModel implements BidiModel {
  readonly modelId = 'mock'
  /** Every start (and restart) it was given, for tests. */
  starts: StartOptions[] = []
  /** Everything sent to it, for tests. */
  sent: BidiInput[] = []
  private o: MockVoiceOptions
  private c: { q: (BidiEvent | Error | null)[]; wake?: () => void } = { q: [] }
  private live = false
  private conn = 0
  private history: Message[] = []
  private tools: StartOptions['tools'] = []
  private work: Promise<void> = Promise.resolve()
  private speaking = false
  private cut = false
  private responses = 0
  private ids = 0
  /** Pictures shown since the last answer, as the answer names them. */
  private pictures: string[] = []
  // input VAD
  private speech: Int16Array[] = []
  private quietMs = 0
  private inSpeech = false

  constructor(o: MockVoiceOptions = {}) {
    this.o = o
  }

  audio(): { input: AudioFormat; output: AudioFormat } {
    const rate = this.o.rate ?? 24000
    return { input: { rate, channels: 1, format: 'pcm' }, output: { rate, channels: 1, format: 'pcm' } }
  }
  connection(): ConnectionConfig {
    return this.o.connection ?? {}
  }

  private push(e: BidiEvent | Error | null) {
    const c = this.c
    c.q.push(e)
    const w = c.wake
    c.wake = undefined
    w?.()
  }
  private id(p: string) {
    return `${p}_${++this.ids}`
  }

  async start(opts: StartOptions): Promise<void> {
    if (this.live) throw new Error('mock: already started')
    this.starts.push(opts)
    this.live = true
    this.c = { q: [] }
    this.history = opts.messages.map((m) => ({ role: m.role, content: [...m.content] }))
    this.tools = opts.tools
    this.responses = 0
    this.push({ type: 'connection_start', connectionId: `mock_conn_${++this.conn}`, model: 'mock' })
  }

  async restart(opts: StartOptions): Promise<void> {
    await this.stop()
    await this.start(opts)
  }

  async stop(): Promise<void> {
    if (!this.live) return
    this.live = false
    this.cut = true
    this.push(null)
  }

  async interrupt(): Promise<void> {
    if (this.speaking) this.cut = true
  }

  async *receive(): AsyncIterable<BidiEvent> {
    const c = this.c
    for (;;) {
      while (!c.q.length) await new Promise<void>((r) => (c.wake = r))
      const e = c.q.shift()!
      if (e === null) return
      if (e instanceof Error) throw e
      yield e
    }
  }

  async send(input: BidiInput): Promise<void> {
    if (!this.live) throw new Error('mock: not connected')
    this.sent.push(input)
    if (input.type === 'text') this.turn(input.text, false)
    else if (input.type === 'image') {
      const pad = input.data.endsWith('==') ? 2 : input.data.endsWith('=') ? 1 : 0
      this.pictures.push(`picture: ${input.mediaType}, ${(input.data.length / 4) * 3 - pad} bytes`)
    } else if (input.type === 'tool_results') {
      this.history.push({ role: 'user', content: input.results.map((r) => ({ type: 'tool_result', id: r.id, text: r.text, isError: r.isError })) })
      this.queueWork(() => this.answer())
    } else this.listen(input.audio)
  }

  /** Energy VAD over the input; a stretch of speech then quiet is one user turn. */
  private listen(a: Pcm) {
    const loud = rms(a.samples) > SPEECH
    const ms = (a.samples.length / a.rate) * 1000
    if (loud) {
      if (!this.inSpeech && this.speaking) {
        // the user talks over the answer
        this.cut = true
      }
      this.inSpeech = true
      this.quietMs = 0
      this.speech.push(a.samples)
      return
    }
    if (!this.inSpeech) return
    this.quietMs += ms
    if (this.quietMs < QUIET_MS) return
    const n = this.speech.reduce((k, s) => k + s.length, 0)
    const all = new Int16Array(n)
    let i = 0
    for (const s of this.speech) (all.set(s, i), (i += s.length))
    this.speech = []
    this.inSpeech = false
    this.quietMs = 0
    const pcm = { samples: all, rate: a.rate }
    const heard = this.o.hear ? this.o.hear(pcm) : `(${(n / a.rate).toFixed(1)} s of speech)`
    this.turn(heard, true)
  }

  private turn(text: string, spoken: boolean) {
    this.history.push({ role: 'user', content: [{ type: 'text', text }] })
    this.queueWork(async () => {
      if (spoken) {
        const id = this.id('tr')
        this.push({ type: 'transcript_start', contentId: id, role: 'user' })
        this.push({ type: 'transcript_delta', contentId: id, role: 'user', delta: text })
        this.push({ type: 'transcript_stop', contentId: id, role: 'user' })
      }
      await this.answer()
    })
  }

  private queueWork(f: () => Promise<void>) {
    this.work = this.work.then(f, f)
  }

  private async answer(): Promise<void> {
    if (!this.live) return
    const last = this.history[this.history.length - 1]
    const lastText = last.content.find((b) => b.type === 'text') as { text: string } | undefined
    const named = lastText ? this.tools.filter((t) => lastText.text.toLowerCase().includes(t.name.toLowerCase())) : []
    const r = mockChat({ model: 'mock', system: '', messages: this.history, tools: lastText ? named : this.tools, maxTokens: 4096 })
    const responseId = this.id('resp')
    this.push({ type: 'response_start', responseId })
    const uses = r.content.filter((b) => b.type === 'tool_use') as { id: string; name: string; input: any }[]
    if (uses.length && (named.length || !lastText)) {
      this.history.push({ role: 'assistant', content: uses.map((u) => ({ type: 'tool_use', id: u.id, name: u.name, input: u.input })) })
      this.push({ type: 'tool_use_blocks', toolUses: uses.map((u) => ({ id: u.id, name: u.name, input: u.input })) })
      this.push({ type: 'response_stop', responseId })
      return
    }
    const said = r.content.filter((b) => b.type === 'text').map((b: any) => b.text).join('') || `mock: ${lastText?.text ?? ''}`
    const text = this.pictures.length ? `${said} [${this.pictures.splice(0).join('; ')}]` : said
    this.history.push({ role: 'assistant', content: [{ type: 'text', text }] })
    const tr = this.id('tr')
    const au = this.id('audio')
    this.push({ type: 'transcript_start', contentId: tr, role: 'assistant' })
    this.push({ type: 'transcript_delta', contentId: tr, role: 'assistant', delta: text })
    this.push({ type: 'transcript_stop', contentId: tr, role: 'assistant' })
    this.push({ type: 'audio_start', contentId: au })
    this.speaking = true
    this.cut = false
    const rate = this.audio().output.rate
    let barged = false
    for (const c of chunks(tone(440, Math.max(0.1, text.length * 0.06), rate), 100)) {
      await new Promise((res) => setTimeout(res, this.o.paceMs ?? 0))
      if (this.cut) {
        barged = this.live
        break
      }
      this.push({ type: 'audio_delta', contentId: au, audio: c })
    }
    this.speaking = false
    if (!this.live) return
    this.push({ type: 'audio_stop', contentId: au })
    if (barged) this.push({ type: 'barge_in' })
    this.push({ type: 'usage', input: r.inputTokens, output: r.outputTokens, total: r.inputTokens + r.outputTokens })
    this.push({ type: 'response_stop', responseId })
    this.responses++
    if (this.o.limitResponses && this.responses >= this.o.limitResponses) {
      this.live = false
      this.push(new ConnectionTimeoutError('mock: connection limit reached'))
    }
  }
}
