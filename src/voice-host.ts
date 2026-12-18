// The host side of talking agents: `voice agent` instances, live sessions and audio handles.
//
// runtime.ts calls voiceImports() with the few runtime pieces it needs (strings, typed values,
// tool calls, handlers) and adds the result to the module's imports. Audio is held here, in
// JavaScript, as PCM16 mono; a Tin program only sees a handle. A picture (Session.see) comes as
// the MessagePart's block and goes to the provider as base64; the agent's `effort:` arrives the
// way a text agent's options do (agent_opts sets `options` on the agent) and is read at open().
//
// A source may also carry pictures and typed words between its chunks of sound (a server's voice
// socket: src/serve.ts). talk() puts them into its one session in the order they came, as see()
// and say() would; one the model refuses (bedrock-sonic sees nothing) is reported back through its
// `done` and the call goes on. Typed words are in the transcript talk() returns, as `user: …`.
// talk() ends a call once the input has ended and the model has been quiet idleMs, not counting the time tools run:
// one may be waiting for a person's yes (a guarded tool on a server's socket), and the model then waits for its result.

import { BidiSession, resample, rms, silence, tone } from './bidi.ts'
import type { BidiModel, Pcm, VoiceEvent } from './bidi.ts'
import { MockVoiceModel } from './bidi-mock.ts'
import type { AgentMeta } from './ir.ts'

/**
 * What a client puts into a call besides sound: a picture (base64, shown as Session.see shows one) or typed words (said
 * as Session.say says them). `done` hears that it reached the session, or why not.
 */
export type SideInput =
  | { type: 'image'; mediaType: string; data: string; done?: (error?: string) => void }
  | { type: 'text'; text: string; done?: (error?: string) => void }

/** Where sound comes from: `read()` gives the next chunk (or a picture or typed words), or undefined when the input has ended. */
export interface AudioSource {
  read(): Promise<Pcm | SideInput | undefined>
  close?(): void | Promise<void>
}

const isPcm = (x: Pcm | SideInput): x is Pcm => 'samples' in x
/** Where sound goes. `clear()` drops what is queued and not yet played (barge-in). */
export interface AudioSink {
  play(p: Pcm): void | Promise<void>
  clear(): void
  close?(): void | Promise<void>
}

export interface VoiceHost {
  /** Speech-to-speech providers by model name. "mock" works without it. */
  models?: (name: string) => BidiModel | undefined
  /** The microphone (or a file/pipe standing in for it). */
  mic?: () => AudioSource
  /** The speaker (or a file/pipe standing in for it). */
  speaker?: () => AudioSink
  /** `talk()`: after the input ends, return once the model has been quiet this long (default 2000 ms). */
  idleMs?: number
  /** how long talk() waits for the model's first output after the input ended (default 20 s; then idleMs applies) */
  firstReplyMs?: number
  /** Every event of every session, as the program takes it (a page shows live transcripts with it). */
  events?: (e: VoiceEvent, agent: string) => void
}

export class VoicePanic extends Error {}

interface VoiceAgent {
  meta: AgentMeta
  model: string
  system: string
  voice: string
  restartAfterMs: number
  maxTokens: number
  /** The agent's request options (runtime.ts agent_opts): a voice agent has effort only. */
  options?: { effort?: string }
  on: { heard: number; said: number; text: number; toolCall: number; toolResult: number; bargeIn: number }
}

interface Ctx<Task> {
  readStr(p: number): string
  newStr(s: string): number
  /** A JS value as a Tin value of type `id`. */
  fromJS(v: any, id: number, path: string): number
  current(): Task
  /** Run handler `fn` (an `on` lambda) with three wasm arguments as a child of `caller`. */
  handler(caller: Task, fn: number, a: number, b: number, c: number): Promise<unknown>
  /** Run a tool of this agent for the model (approval, typed input, errors as results). */
  tool(meta: AgentMeta, caller: Task, name: string, input: any): Promise<{ text: string; isError: boolean }>
  /** The JSON Schemas of this agent's tools. */
  specs(meta: AgentMeta): { name: string; description: string; schema: any }[]
  /** Register an agent value, returning its handle (shared with text agents' numbering). */
  addAgent(v: unknown, pinned: boolean): number
  agent(handle: number): unknown
  meta: { agents: AgentMeta[] }
}

const AUDIO_KEEP = 8192

export function voiceImports<Task>(host: VoiceHost | undefined, ctx: Ctx<Task>) {
  const audio = new Map<number, Pcm>()
  let nextAudio = 0
  const keep = (p: Pcm) => {
    const id = ++nextAudio
    audio.set(id, p)
    audio.delete(id - AUDIO_KEEP)
    return id
  }
  const pcm = (h: number): Pcm => {
    const p = audio.get(h)
    if (!p) throw new VoicePanic(h > 0 && h <= nextAudio ? `this Audio is gone: only the last ${AUDIO_KEEP} chunks are kept; play or send a chunk soon after you get it` : 'not an Audio value')
    return p
  }

  const sources: AudioSource[] = []
  const sinks: AudioSink[] = []
  let micHandle = 0
  let speakerHandle = 0

  const device = <T>(f: () => T): T => {
    try {
      return f()
    } catch (e: any) {
      throw new VoicePanic(e?.message ?? String(e))
    }
  }

  const sessions: { s: BidiSession; agent: VoiceAgent; caller: Task }[] = []
  const singletons = new Map<number, number>()

  const resolve = (name: string): BidiModel => {
    let m: BidiModel | undefined
    try {
      m = host?.models?.(name)
    } catch (e: any) {
      throw new VoicePanic(e?.message ?? String(e))
    }
    if (m) return m
    if (name === 'mock') return new MockVoiceModel()
    const provider = name.split(':')[0]
    throw new VoicePanic(`no speech-to-speech provider for "${name}" on this host${provider === name ? '' : ` (is ${provider} set up? see the providers reference)`}`)
  }
  const voiceAgent = (handle: number): VoiceAgent => {
    const a = ctx.agent(handle) as VoiceAgent | undefined
    if (!a || !(a as any).meta?.voice) throw new VoicePanic('open() and talk() are for voice agents; this agent answers text questions')
    return a
  }
  const session = (h: number) => {
    const s = sessions[h - 1]
    if (!s) throw new VoicePanic('not a Session')
    return s
  }

  const open = async (a: VoiceAgent, caller: Task) => {
    const s = new BidiSession({
      model: resolve(a.model),
      system: a.system,
      voice: a.voice || undefined,
      tools: ctx.specs(a.meta),
      callTool: (name, input) => ctx.tool(a.meta, caller, name, input),
      restartAfterS: a.restartAfterMs > 0 ? a.restartAfterMs / 1000 : undefined,
      effort: a.options?.effort,
    })
    await s.start()
    sessions.push({ s, agent: a, caller })
    return sessions.length
  }

  /** `on` handlers run in order, before the event is handed on. */
  const handlers = async (a: VoiceAgent, caller: Task, e: VoiceEvent) => {
    host?.events?.(e, a.meta.name)
    const on = a.on
    const run = (fn: number, ...args: (() => number)[]) => (fn ? ctx.handler(caller, fn, args[0]?.() ?? 0, args[1]?.() ?? 0, args[2]?.() ?? 0) : undefined)
    if (e.type === 'transcript') await run(e.role === 'user' ? on.heard : on.said, () => ctx.newStr(e.text))
    else if (e.type === 'text') await run(on.text, () => ctx.newStr(e.text))
    else if (e.type === 'toolUse') await run(on.toolCall, () => ctx.newStr(e.name), () => ctx.newStr(e.input))
    else if (e.type === 'toolResult') await run(on.toolResult, () => ctx.newStr(e.name), () => ctx.newStr(e.output), () => (e.ok ? 1 : 0))
    else if (e.type === 'bargeIn') await run(on.bargeIn)
  }

  /** A VoiceEvent as the prelude's `VoiceEvent` enum (JSON shape for fromJS). */
  const tinEvent = (e: VoiceEvent): any => {
    switch (e.type) {
      case 'started':
        return { type: 'Connected', value: e.model }
      case 'audio':
        return { type: 'Speech', value: { handle: keep(e.audio) } }
      case 'partial':
        return { type: e.role === 'user' ? 'Hearing' : 'Saying', value: e.text }
      case 'transcript':
        return { type: e.role === 'user' ? 'Heard' : 'Said', value: e.text }
      case 'text':
        return { type: 'Wrote', value: e.text }
      case 'toolUse':
        return { type: 'CallingTool', name: e.name, input: e.input }
      case 'toolResult':
        return { type: 'ToolReturned', name: e.name, output: e.output, ok: e.ok }
      case 'bargeIn':
        return { type: 'BargedIn' }
      case 'done':
        return { type: 'TurnDone' }
      case 'usage':
        return { type: 'TokensUsed', input: e.input, output: e.output }
      case 'warning':
        return { type: 'RestartSoon', value: Math.round(e.secondsLeft) }
      case 'restart':
        return { type: 'Reconnected', reason: e.reason, interrupted: e.interrupted }
      case 'closed':
        return { type: 'HungUp', value: e.reason }
    }
  }

  const saved = (s: BidiSession, a: VoiceAgent) =>
    JSON.stringify({ tin: 'agent', version: 1, agent: a.meta.name, messages: s.history(), turns: 0, tokens: s.inputTokens + s.outputTokens })

  const micSource = (h: number) => {
    const src = sources[h - 1]
    if (!src) throw new VoicePanic('not an AudioIn')
    return src
  }
  const speakerSink = (h: number) => {
    const sink = sinks[h - 1]
    if (!sink) throw new VoicePanic('not an AudioOut')
    return sink
  }

  return {
    voice_new: (site: number, model: number, system: number, voice: number, restartAfter: number, maxTokens: number, heard: number, said: number, text: number, toolCall: number, toolResult: number, bargeIn: number, singleton: number) => {
      if (singleton && singletons.has(site)) return singletons.get(site)!
      const a: VoiceAgent = {
        meta: ctx.meta.agents[site], model: ctx.readStr(model), system: ctx.readStr(system), voice: ctx.readStr(voice),
        restartAfterMs: restartAfter, maxTokens, on: { heard, said, text, toolCall, toolResult, bargeIn },
      }
      const h = ctx.addAgent(a, !!singleton)
      if (singleton) singletons.set(site, h)
      return h
    },
    voice_open: (agent: number) => open(voiceAgent(agent), ctx.current()),
    voice_say: (h: number, text: number) => session(h).s.say(ctx.readStr(text)),
    voice_see: async (h: number, part: number) => {
      const { s } = session(h)
      let b: any
      try {
        b = JSON.parse(ctx.readStr(part))
      } catch {
        throw new VoicePanic('see() takes a picture: image(bytes, "image/png")')
      }
      const kind = String(b?.type ?? 'part').replace('_', ' ')
      if (kind !== 'image') throw new VoicePanic(`a voice session is shown pictures: see(image(bytes, "image/png")), not a ${kind} part${kind === 'video' ? ' (send its frames one by one as images)' : ''}`)
      if (b.source?.type !== 'base64') throw new VoicePanic(`a voice session takes the picture's bytes: image(bytes, "image/png"), not ${b.source?.type === 'url' ? 'imageUrl (fetch it first)' : 'a file id'}`)
      try {
        await s.send({ type: 'image', mediaType: String(b.source.media_type ?? 'image/png'), data: String(b.source.data ?? '') })
      } catch (e: any) {
        throw new VoicePanic(e?.message ?? String(e))
      }
    },
    voice_send: (h: number, a: number) => {
      const { s } = session(h)
      return s.send({ type: 'audio', audio: resample(pcm(a), s.model.audio().input.rate) })
    },
    voice_next: async (h: number, typeId: number) => {
      const { s, agent, caller } = session(h)
      const e = await s.next()
      await handlers(agent, caller, e)
      return ctx.fromJS(tinEvent(e), typeId, 'VoiceEvent')
    },
    voice_interrupt: (h: number) => session(h).s.interrupt(),
    voice_stop: (h: number) => session(h).s.stop(),
    voice_save: (h: number) => {
      const { s, agent } = session(h)
      return ctx.newStr(saved(s, agent))
    },
    voice_talk: async (agent: number, inH: number, outH: number) => {
      const a = voiceAgent(agent)
      const caller = ctx.current()
      const src = micSource(inH)
      const sink = speakerSink(outH)
      const { s } = session(await open(a, caller))
      const lines: string[] = []
      const idleMs = host?.idleMs ?? 2000
      let inputEnded = false
      let last = Date.now()
      let failed: unknown
      // the call is over: the pump stops waiting for input that no longer matters
      let over = false
      let endPump!: () => void
      const ended = new Promise<undefined>((r) => (endPump = () => r(undefined)))
      /** Something the model will answer came in: sound, or typed words (a picture alone asks for nothing). */
      let asked = false
      let heard = false
      const pump = (async () => {
        const rate = s.model.audio().input.rate
        for (;;) {
          const p = await Promise.race([src.read(), ended])
          if (!p || over) break
          if (isPcm(p)) {
            asked = heard = true
            await s.send({ type: 'audio', audio: resample(p, rate) })
            continue
          }
          // a picture or typed words, in the order they came; one the model refuses is told to the sender, the call goes on
          try {
            if (p.type === 'image') await s.send({ type: 'image', mediaType: p.mediaType, data: p.data })
            else {
              await s.say(p.text)
              asked = true
              lines.push(`user: ${p.text}`)
            }
          } catch (e: any) {
            if (!p.done || over) throw e
            p.done(e?.message ?? String(e))
            continue
          }
          p.done?.()
        }
        // trailing quiet, so the model's turn detection sees the end of the last sentence: paced like a microphone
        // (Gemini Live's voice activity detection ignores one burst of silence sent at once; measured on gemini-3.8-live).
        // Not after typed words alone: there is no sentence to end.
        for (let k = 0; heard && !over && k < 20; k++) {
          await s.send({ type: 'audio', audio: silence(0.1, rate) })
          await new Promise((r) => setTimeout(r, 100))
        }
        inputEnded = true
        last = Date.now()
        // nothing was said or typed: there is nothing to answer, so the call ends now
        if (!asked) void s.stop('ended')
      })().catch((e) => {
        if (over) return // the call ended first: what the input did after that is nobody's concern
        // a refused microphone or a broken input ends the call at once, with its error
        failed = e
        inputEnded = true
        void s.stop('ended')
      })
      // until the model has said anything, give it time to start (a thinking live model can take seconds); then idleMs
      let answered = false
      const firstMs = Math.max(idleMs, host?.firstReplyMs ?? 20000)
      // a model waiting for a tool's result is not quiet: the tool may be waiting for a person's yes (a server's socket)
      const idle = setInterval(() => {
        if (s.toolsRunning) last = Date.now()
        else if (inputEnded && Date.now() - last >= (answered ? idleMs : firstMs)) void s.stop('ended')
      }, Math.min(100, idleMs))
      try {
        for (;;) {
          const e = await s.next()
          last = Date.now()
          if (e.type === 'audio' || (e.type === 'transcript' && e.role !== 'user')) answered = true
          await handlers(a, caller, e)
          if (e.type === 'audio') await sink.play(e.audio)
          else if (e.type === 'bargeIn') sink.clear()
          else if (e.type === 'transcript') lines.push(`${e.role}: ${e.text}`)
          else if (e.type === 'closed') break
        }
      } finally {
        clearInterval(idle)
        over = true
        endPump()
        await s.stop()
        await pump
      }
      if (failed) throw failed
      return ctx.newStr(lines.join('\n'))
    },
    audio_mic: () => {
      if (micHandle) return micHandle
      if (!host?.mic) throw new VoicePanic('this host has no microphone: run with `tin run file.tin --mic input.wav` (or `--mic -` for raw PCM on stdin)')
      sources.push(device(() => host.mic!()))
      return (micHandle = sources.length)
    },
    audio_speaker: () => {
      if (speakerHandle) return speakerHandle
      if (!host?.speaker) throw new VoicePanic('this host has no speaker: run with `tin run file.tin --speaker out.wav`')
      sinks.push(device(() => host.speaker!()))
      return (speakerHandle = sinks.length)
    },
    audio_read: async (h: number) => {
      // a program reading the microphone itself hears sound only: a picture or typed words in it reach no session
      for (;;) {
        const p = await micSource(h).read()
        if (!p) return 0
        if (isPcm(p)) return keep(p)
        p.done?.('this program reads the input as sound: pictures and typed words reach a voice agent only through its talk()')
      }
    },
    audio_play: (h: number, a: number) => speakerSink(h).play(pcm(a)),
    audio_clear: (h: number) => speakerSink(h).clear(),
    audio_seconds: (a: number) => {
      const p = pcm(a)
      return p.samples.length / p.rate
    },
    audio_rate: (a: number) => pcm(a).rate,
    audio_level: (a: number) => rms(pcm(a).samples),
    audio_tone: (hz: number, ms: number) => keep(tone(hz, ms / 1000)),
    audio_silence: (ms: number) => keep(silence(ms / 1000)),
    /** Close every device the program opened (the CLI calls it at exit). */
    close: async () => {
      for (const { s } of sessions) await s.stop().catch(() => {})
      for (const x of [...sources, ...sinks]) await x.close?.()
    },
  }
}
