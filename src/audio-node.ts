// Audio for talking agents on Node: WAV files and raw PCM pipes always; live devices through
// sox (`rec` / `play`) when it is installed. Nothing here loads until a program asks for audio.

import { spawn, spawnSync } from 'node:child_process'
import type { ChildProcess } from 'node:child_process'
import { readFileSync, writeFileSync, mkdtempSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { chunks, concatPcm, decodeWav, encodeWav, resample } from './bidi.ts'
import type { Pcm } from './bidi.ts'
import type { AudioSink, AudioSource, VoiceHost } from './voice-host.ts'

const RATE = 24000

/** A WAV file as a microphone: 100 ms chunks, paced in real time unless `fast`. */
export function wavSource(path: string, o: { fast?: boolean } = {}): AudioSource {
  let parts: Pcm[] | undefined
  let i = 0
  let t0 = 0
  return {
    async read() {
      if (!parts) {
        parts = chunks(decodeWav(new Uint8Array(readFileSync(path))), 100)
        t0 = Date.now()
      }
      if (i >= parts.length) return undefined
      if (!o.fast) {
        const due = t0 + i * 100
        const wait = due - Date.now()
        if (wait > 0) await new Promise((r) => setTimeout(r, wait))
      }
      return parts[i++]
    },
  }
}

/** Raw PCM16 mono (24 kHz unless given) from a readable stream, e.g. stdin. */
export function pcmStreamSource(stream: NodeJS.ReadableStream, rate = RATE): AudioSource {
  const it = (stream as any)[Symbol.asyncIterator]() as AsyncIterator<Buffer>
  let carry = Buffer.alloc(0)
  return {
    async read() {
      const r = await it.next()
      if (r.done) return undefined
      const buf = Buffer.concat([carry, r.value])
      const even = buf.length & ~1
      carry = buf.subarray(even)
      const copy = new Uint8Array(buf.subarray(0, even))
      return { samples: new Int16Array(copy.buffer, 0, even / 2), rate }
    },
  }
}

/** A speaker that writes everything it plays to a WAV file when closed. clear() keeps what was played. */
export function wavSink(path: string): AudioSink & { played: () => Pcm } {
  const parts: Pcm[] = []
  return {
    play(p) {
      parts.push(resample(p, RATE))
    },
    clear() {},
    played: () => concatPcm(parts, RATE),
    close() {
      writeFileSync(path, encodeWav(concatPcm(parts, RATE)))
    },
  }
}

export const hasSox = () => {
  try {
    return spawnSync('rec', ['--version'], { stdio: 'ignore' }).status === 0
  } catch {
    return false
  }
}

const RAW = ['-q', '-t', 'raw', '-b', '16', '-e', 'signed-integer', '-c', '1', '-r', String(RATE)]

/** The default microphone through sox `rec`. */
export function soxMic(): AudioSource {
  const p = spawn('rec', [...RAW, '-'], { stdio: ['ignore', 'pipe', 'ignore'] })
  const src = pcmStreamSource(p.stdout!, RATE)
  return { read: () => src.read(), close: () => void p.kill() }
}

/** The default speaker through sox `play`; clear() drops the queue by restarting the player. */
export function soxSpeaker(): AudioSink {
  let p: ChildProcess | undefined
  const player = () => (p ??= spawn('play', [...RAW, '-'], { stdio: ['pipe', 'ignore', 'ignore'] }))
  return {
    play(a) {
      const s = resample(a, RATE).samples
      player().stdin!.write(Buffer.from(s.buffer, s.byteOffset, s.byteLength))
    },
    clear() {
      p?.kill()
      p = undefined
    },
    close() {
      p?.stdin?.end()
    },
  }
}

/** No sox on macOS: each reply is played with afplay once it pauses (not streamed; barge-in stops it). */
export function afplaySpeaker(): AudioSink {
  const dir = mkdtempSync(join(tmpdir(), 'tin-voice-'))
  let parts: Pcm[] = []
  let timer: NodeJS.Timeout | undefined
  let current: ChildProcess | undefined
  let n = 0
  const flush = () => {
    if (!parts.length) return
    const file = join(dir, `reply-${++n}.wav`)
    writeFileSync(file, encodeWav(concatPcm(parts, RATE)))
    parts = []
    current = spawn('afplay', [file], { stdio: 'ignore' })
  }
  return {
    play(a) {
      parts.push(a)
      clearTimeout(timer)
      timer = setTimeout(flush, 300)
    },
    clear() {
      clearTimeout(timer)
      parts = []
      current?.kill()
    },
    close() {
      clearTimeout(timer)
      flush()
    },
  }
}

/**
 * The CLI's audio: `--mic file.wav | -` and `--speaker file.wav`, else live devices when the
 * machine has a way to reach them. `close()` writes files and stops players.
 */
export function nodeVoiceHost(o: { mic?: string; speaker?: string; fast?: boolean; models?: VoiceHost['models'] }): { host: VoiceHost; close: () => Promise<void> } {
  const opened: (AudioSource | AudioSink)[] = []
  const host: VoiceHost = {
    models: o.models,
    mic: () => {
      let src: AudioSource
      if (o.mic === '-') src = pcmStreamSource(process.stdin)
      else if (o.mic) src = wavSource(o.mic, { fast: o.fast })
      else if (hasSox()) src = soxMic()
      else throw new Error('no microphone backend: install sox (`brew install sox`), or give a file with `--mic input.wav` (or `--mic -` for raw 24 kHz PCM16 on stdin)')
      opened.push(src)
      return src
    },
    speaker: () => {
      let sink: AudioSink
      if (o.speaker) sink = wavSink(o.speaker)
      else if (hasSox()) sink = soxSpeaker()
      else if (process.platform === 'darwin') sink = afplaySpeaker()
      else throw new Error('no speaker backend: install sox, or write the reply to a file with `--speaker out.wav`')
      opened.push(sink)
      return sink
    },
  }
  return {
    host,
    close: async () => {
      for (const x of opened) await x.close?.()
    },
  }
}
