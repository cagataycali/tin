// Browser-mic → tin.ad WS → voice agent, from Node: the same protocol a browser page speaks
// (binary PCM16 mono at ?rate=, {"type":"end"} ends input; server: hello, format, PCM16 audio, clear, done).
// The "mic" is tests/fixtures/audio/weather-paris.wav paced in real time (100 ms chunks), then quiet.
//   node bench/voice/ws-client.mjs wss://<name>.tin.ad/agents/Concierge/ws [out.wav]
import { readFileSync, writeFileSync } from 'node:fs'
import { decodeWav, resample, chunks, silence } from '../../src/bidi.ts'
const [url, outWav = '/tmp/tin-voice-reply.wav'] = process.argv.slice(2)
const RATE = 16000
const pcm = resample(decodeWav(new Uint8Array(readFileSync(new URL('../../tests/fixtures/audio/weather-paris.wav', import.meta.url)))), RATE)
const speech = chunks(pcm, 100), quiet = chunks(silence(8, RATE), 100)
const t0 = performance.now(), ms = () => Math.round(performance.now() - t0)
const ws = new WebSocket(`${url}?rate=${RATE}`); ws.binaryType = 'arraybuffer'
const out = []; let outRate = 0, speechEnd = 0, firstAudio = 0, lastAudio = 0, hello = 0, clears = 0, transcript, error
const sleep = (n) => new Promise((r) => setTimeout(r, n))
ws.onmessage = (e) => {
  if (typeof e.data === 'string') {
    const m = JSON.parse(e.data)
    if (m.type === 'hello') hello = ms()
    else if (m.type === 'format') outRate = m.rate
    else if (m.type === 'clear') clears++
    else if (m.type === 'done') transcript = m.transcript
    else if (m.type === 'error') error = m.message
    return
  }
  if (!firstAudio) firstAudio = ms()
  lastAudio = ms(); out.push(new Int16Array(e.data))
}
const closed = new Promise((r) => (ws.onclose = r))
await new Promise((r, j) => { ws.onopen = r; ws.onerror = () => j(new Error('ws error')) })
const open = ms()
const send = async (parts) => { for (const p of parts) { ws.send(new Uint8Array(p.samples.buffer, p.samples.byteOffset, p.samples.byteLength)); await sleep(100) } }
await send(speech); speechEnd = ms()
for (const q of quiet) { if (lastAudio && ms() - lastAudio > 2500) break; await send([q]) }
ws.send(JSON.stringify({ type: 'end' }))
await Promise.race([closed, sleep(20000)])
const n = out.reduce((a, b) => a + b.length, 0), all = new Int16Array(n); let o = 0; for (const b of out) { all.set(b, o); o += b.length }
const hdr = Buffer.alloc(44); hdr.write('RIFF', 0); hdr.writeUInt32LE(36 + n * 2, 4); hdr.write('WAVEfmt ', 8); hdr.writeUInt32LE(16, 16); hdr.writeUInt16LE(1, 20); hdr.writeUInt16LE(1, 22)
hdr.writeUInt32LE(outRate || 24000, 24); hdr.writeUInt32LE((outRate || 24000) * 2, 28); hdr.writeUInt16LE(2, 32); hdr.writeUInt16LE(16, 34); hdr.write('data', 36); hdr.writeUInt32LE(n * 2, 40)
writeFileSync(outWav, Buffer.concat([hdr, Buffer.from(all.buffer)]))
console.log(JSON.stringify({ url, openMs: open, helloMs: hello, speechS: +(pcm.samples.length / RATE).toFixed(2), speechEndMs: speechEnd, firstAudioMs: firstAudio, replyAfterSpeechEndMs: firstAudio ? firstAudio - speechEnd : null, replyAudioS: +(n / (outRate || 24000)).toFixed(2), outRate, clears, transcript, error, totalMs: ms() }))
