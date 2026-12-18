// Audio for talking agents in a browser page: the microphone through getUserMedia and an
// AudioWorklet (resampled to the model's rate, PCM16), and a speaker that plays PCM16 chunks
// through a second worklet with a queue that clear() empties at once (barge-in).
//
// This runs on the page (audio APIs are not available in workers); the Tin program runs in a
// worker and talks to it through voice-worker.ts.

import { resample } from './bidi.ts'
import type { Pcm } from './bidi.ts'

// The worklets, as source text: they load from a Blob URL, so no bundler setup is needed.
const MIC = `
class TinMic extends AudioWorkletProcessor {
  constructor(o) { super(); this.rate = o.processorOptions.rate; this.step = sampleRate / this.rate; this.pos = 0; this.out = []; this.chunk = Math.round(this.rate / 10) }
  process(inputs) {
    const ch = inputs[0] && inputs[0][0]
    if (!ch) return true
    // linear resampling from the context rate to the model's rate
    while (this.pos < ch.length) {
      const i = Math.floor(this.pos), f = this.pos - i
      const a = ch[i], b = i + 1 < ch.length ? ch[i + 1] : a
      const v = Math.max(-1, Math.min(1, a + (b - a) * f))
      this.out.push(v < 0 ? v * 32768 : v * 32767)
      this.pos += this.step
    }
    this.pos -= ch.length
    if (this.out.length >= this.chunk) {
      const s = Int16Array.from(this.out)
      this.out = []
      this.port.postMessage(s, [s.buffer])
    }
    return true
  }
}
registerProcessor('tin-mic', TinMic)
`
const SPEAKER = `
class TinSpeaker extends AudioWorkletProcessor {
  constructor() { super(); this.q = []; this.at = 0; this.port.onmessage = (e) => { if (e.data === 'clear') { this.q = []; this.at = 0 } else this.q.push(e.data) } }
  process(_in, outputs) {
    const out = outputs[0][0]
    let i = 0
    while (i < out.length && this.q.length) {
      const head = this.q[0]
      const n = Math.min(out.length - i, head.length - this.at)
      out.set(head.subarray(this.at, this.at + n), i)
      i += n; this.at += n
      if (this.at >= head.length) { this.q.shift(); this.at = 0 }
    }
    for (; i < out.length; i++) out[i] = 0
    return true
  }
}
registerProcessor('tin-speaker', TinSpeaker)
`

const moduleUrl = (src: string) => URL.createObjectURL(new Blob([src], { type: 'application/javascript' }))

export interface BrowserMic {
  stop(): void
}

/** Start the microphone: `onChunk` gets PCM16 at `rate` about every 100 ms. Asks for permission. */
export async function startMic(rate: number, onChunk: (p: Pcm) => void): Promise<BrowserMic> {
  if (!navigator.mediaDevices?.getUserMedia) throw new Error('this browser has no microphone access (getUserMedia); it needs https or localhost')
  // the browser's echo cancellation keeps the agent from hearing itself through the speakers
  const stream = await navigator.mediaDevices.getUserMedia({ audio: { channelCount: 1, echoCancellation: true, noiseSuppression: true, autoGainControl: true } })
  const ctx = new AudioContext()
  await ctx.audioWorklet.addModule(moduleUrl(MIC))
  const src = ctx.createMediaStreamSource(stream)
  const node = new AudioWorkletNode(ctx, 'tin-mic', { processorOptions: { rate } })
  node.port.onmessage = (e: MessageEvent<Int16Array>) => onChunk({ samples: e.data, rate })
  src.connect(node)
  return {
    stop() {
      for (const t of stream.getTracks()) t.stop()
      node.disconnect()
      void ctx.close()
    },
  }
}

export interface BrowserSpeaker {
  play(p: Pcm): void
  /** Drop everything queued (barge-in). */
  clear(): void
  close(): void
}

export async function startSpeaker(): Promise<BrowserSpeaker> {
  const ctx = new AudioContext()
  await ctx.audioWorklet.addModule(moduleUrl(SPEAKER))
  const node = new AudioWorkletNode(ctx, 'tin-speaker', { outputChannelCount: [1] })
  node.connect(ctx.destination)
  if (ctx.state === 'suspended') await ctx.resume().catch(() => {})
  return {
    play(p) {
      const r = resample(p, ctx.sampleRate)
      const f = new Float32Array(r.samples.length)
      for (let i = 0; i < f.length; i++) f[i] = r.samples[i] / 32768
      node.port.postMessage(f, [f.buffer])
    },
    clear() {
      node.port.postMessage('clear')
    },
    close() {
      node.disconnect()
      void ctx.close()
    },
  }
}

/**
 * The page side of a worker's audio: answers voice-worker.ts messages with a real microphone
 * and speaker. Call `handle(message)` from the worker's onmessage; it returns true when the
 * message was audio. `close()` releases the devices (the run ended or was stopped).
 */
export function pageAudio(worker: () => Worker | undefined, o: { listening?: () => void } = {}) {
  let mic: BrowserMic | undefined
  let speaker: Promise<BrowserSpeaker> | undefined
  // close() ends a call: a microphone that is allowed after that (the permission prompt was still open) is released at once
  let call = 0
  return {
    /** Create the speaker now, inside the click that starts a call (browsers let audio start only after a gesture). */
    prime() {
      speaker ??= startSpeaker()
    },
    handle(m: any): boolean {
      if (m?.type === 'audio-mic-start') {
        const mine = call
        startMic(m.rate, (p) => { if (mine === call) worker()?.postMessage({ type: 'audio-mic', samples: p.samples, rate: p.rate }, [p.samples.buffer]) }).then(
          (x) => {
            if (mine !== call) return x.stop()
            mic = x
            o.listening?.()
          },
          (e) => { if (mine === call) worker()?.postMessage({ type: 'audio-mic-error', message: String(e?.message ?? e) }) },
        )
        return true
      }
      if (m?.type === 'audio-play') {
        speaker ??= startSpeaker()
        void speaker.then((s) => s.play({ samples: m.samples, rate: m.rate }))
        return true
      }
      if (m?.type === 'audio-clear') {
        void speaker?.then((s) => s.clear())
        return true
      }
      return false
    },
    close() {
      call++
      mic?.stop()
      mic = undefined
      void speaker?.then((s) => s.close())
      speaker = undefined
    },
  }
}
