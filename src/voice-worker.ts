// The worker side of browser audio for talking agents: mic() and speaker() for a Tin program
// running in a Web Worker, backed by the page (audio-browser.ts pageAudio) through messages.
//   worker → page: audio-mic-start {rate}, audio-play {samples, rate}, audio-clear
//   page → worker: audio-mic {samples, rate}, audio-mic-error {message}
// Mic input has no end in a page: the program ends a call with stop(), or the visitor presses Stop.

import type { Pcm } from './bidi.ts'
import type { AudioSink, AudioSource, VoiceHost } from './voice-host.ts'

export function workerVoiceHost(post: (msg: unknown, transfer?: Transferable[]) => void, o: { rate?: number; models?: VoiceHost['models']; events?: VoiceHost['events'] } = {}) {
  const queue: Pcm[] = []
  let waiting: ((p: Pcm | undefined) => void) | undefined
  let failed: Error | undefined
  const host: VoiceHost = {
    models: o.models,
    events: o.events,
    mic: (): AudioSource => {
      post({ type: 'audio-mic-start', rate: o.rate ?? 24000 })
      return {
        read: () => {
          if (failed) return Promise.reject(failed)
          if (queue.length) return Promise.resolve(queue.shift())
          return new Promise((resolve, reject) => (waiting = (p) => (failed ? reject(failed) : resolve(p))))
        },
      }
    },
    speaker: (): AudioSink => ({
      play: (p) => {
        const copy = p.samples.slice()
        post({ type: 'audio-play', samples: copy, rate: p.rate }, [copy.buffer])
      },
      clear: () => post({ type: 'audio-clear' }),
    }),
  }
  /** Feed a page message in; true when it was audio. */
  const handle = (m: any): boolean => {
    if (m?.type === 'audio-mic') {
      const p = { samples: m.samples as Int16Array, rate: m.rate as number }
      const w = waiting
      waiting = undefined
      if (w) w(p)
      else {
        queue.push(p)
        // a program that is not reading the mic keeps only the last minute
        if (queue.length > 600) queue.shift()
      }
      return true
    }
    if (m?.type === 'audio-mic-error') {
      failed = new Error(`the microphone is not available: ${m.message}`)
      const w = waiting
      waiting = undefined
      w?.(undefined)
      return true
    }
    return false
  }
  return { host, handle }
}
