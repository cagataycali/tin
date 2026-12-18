// What the home page's "hear, watch, talk and draw" plays: four programs (site/snippets/hear.tin, watch.tin, talk.tin,
// draw.tin) built as native executables and run live on OpenAI's models. Each model request of hear, watch and draw goes
// through a local stand-in for https://api.openai.com/v1 (the program's OPENAI_BASE_URL), which passes it on and notes
// when it went out, when its first byte came back and when it ended; every line a program prints is timed as it comes
// out. talk.tin's realtime socket goes straight to OpenAI: its timeline is what it printed and when its reply's sound
// began (the speaker file grows as the reply comes, src/wasi-voice.ts). Then each of the three runs again against the
// recording, answered at once: what the same run costs when no model is waited on.
//
// Writes site/data/media-scene.json (timelines and numbers), site/data/media/<name>.json (the model's answers, which
// tests/site.test.ts replays offline through the same stand-in) and site/public/media/* (what the page plays and shows).
//   OPENAI_API_KEY=… node site/media-run.mjs      macOS (time -l, afconvert, sips, swift) with a C toolchain; a few cents
import { spawn, spawnSync } from 'node:child_process'
import http from 'node:http'
import { copyFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { homedir, tmpdir, cpus } from 'node:os'
import { createHash } from 'node:crypto'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'

const here = dirname(fileURLToPath(import.meta.url))
const root = join(here, '..')
const TIN = join(root, 'bin/tin')
const PUBLIC = join(here, 'public/media')
const DATA = join(here, 'data/media')

/** A local stand-in for OpenAI's API. record: each request is passed on and its answer kept with its times; replay: the
 *  kept answers, in order, at once (a request that is not the next one kept is answered 500 and noted); refuse: a 400
 *  to everything (a warm-up launch). */
export function standIn(mode, kept = []) {
  const log = [], open = new Set()
  const server = http.createServer((req, res) => {
    const done = answer(req, res).catch((e) => { if (!res.headersSent) res.writeHead(502); res.end(String(e)) })
    open.add(done)
    done.finally(() => open.delete(done))
  })
  async function answer(req, res) {
    const parts = []
    for await (const c of req) parts.push(c)
    const body = Buffer.concat(parts)
    const at = performance.now()
    // noted as it comes: a program may read what it needs and go before the answer's stream has closed
    const asked = { method: req.method, path: req.url, sent: at, bytes: body.length, ...summary(req.headers['content-type'] ?? '', body) }
    const k = kept[log.length]
    log.push(asked)
    if (mode === 'refuse') {
      res.writeHead(400, { 'content-type': 'application/json' })
      return res.end('{"error":{"message":"a warm-up launch: nothing is asked"}}')
    }
    if (mode === 'replay') {
      if (!k || k.method !== req.method || k.path !== req.url) {
        asked.wrong = true
        res.writeHead(500, { 'content-type': 'text/plain' })
        return res.end(`replay: request ${log.length} is ${req.method} ${req.url}; the recording has ${k ? `${k.method} ${k.path}` : 'no more'}`)
      }
      res.writeHead(k.status, { 'content-type': k.type })
      return res.end(k.body)
    }
    const headers = { ...req.headers, 'accept-encoding': 'identity' }
    for (const h of ['host', 'connection', 'content-length', 'transfer-encoding']) delete headers[h]
    const up = await fetch('https://api.openai.com' + req.url, { method: req.method, headers, body: req.method === 'GET' ? undefined : body })
    Object.assign(asked, { status: up.status, type: up.headers.get('content-type') ?? '', chunks: [] })
    res.writeHead(up.status, { 'content-type': asked.type })
    const all = []
    for await (const c of up.body) {
      const t = performance.now()
      asked.first ??= t
      asked.chunks.push([t, c.length])
      all.push(Buffer.from(c))
      if (!res.destroyed) res.write(c)
    }
    // the program waits for the stream to close (the last event may come before it): that wait is the network's too
    asked.end = performance.now()
    res.end()
    asked.body = Buffer.concat(all).toString('utf8')
  }
  const close = async () => {
    while (open.size) await Promise.all([...open])
    await new Promise((r) => server.close(r))
  }
  return new Promise((resolve) => server.listen(0, '127.0.0.1', () => resolve({ url: `http://127.0.0.1:${server.address().port}/v1`, log, close })))
}

/** What a request carried, without its bulk: the kinds of input, the tool outputs it returns, a file upload's size. */
function summary(type, body) {
  if (!type.includes('json')) return { kind: type.split(';')[0] }
  let j
  try { j = JSON.parse(body.toString('utf8')) } catch { return {} }
  const items = Array.isArray(j.input) ? j.input : []
  const kinds = new Set(), outputs = []
  for (const it of items) {
    if (it.type === 'function_call_output') outputs.push({ call: it.call_id, output: it.output })
    for (const p of Array.isArray(it.content) ? it.content : []) kinds.add(p.type)
  }
  return { model: j.model, kinds: [...kinds], outputs: items.length ? outputs : undefined, prompt: j.prompt }
}

/** A Responses stream's events with the time each was whole: tool calls, text as it came, the usage. */
function streamed(e) {
  const out = []
  if (!e.type.includes('event-stream')) {
    try {
      const j = JSON.parse(e.body)
      if (j.data?.[0]?.b64_json) out.push({ t: e.end, kind: 'image', bytes: Buffer.from(j.data[0].b64_json, 'base64').length, size: j.size, quality: j.quality, usage: j.usage })
      else if (j.object === 'file') out.push({ t: e.end, kind: 'file', bytes: j.bytes })
    } catch {}
    return out
  }
  let text = Buffer.from(e.body, 'utf8'), at = 0
  const ends = []
  let sum = 0
  for (const [t, n] of e.chunks) ends.push([(sum += n), t])
  const timeOf = (byte) => ends.find(([b]) => b >= byte)?.[1] ?? e.end
  for (;;) {
    const k = text.indexOf('\n\n', at)
    if (k < 0) break
    const block = text.subarray(at, k).toString('utf8')
    at = k + 2
    const data = block.split('\n').filter((l) => l.startsWith('data: ')).map((l) => l.slice(6)).join('\n')
    if (!data || data === '[DONE]') continue
    let ev
    try { ev = JSON.parse(data) } catch { continue }
    const t = timeOf(k)
    if (ev.type === 'response.output_text.delta') out.push({ t, kind: 'text', text: ev.delta })
    else if (ev.type === 'response.output_item.done' && ev.item?.type === 'function_call') out.push({ t, kind: 'tool', name: ev.item.name, input: ev.item.arguments, call: ev.item.call_id })
    else if (ev.type === 'response.output_item.done' && /^video_(read|metadata)_call(_output)?$/.test(ev.item?.type ?? '')) out.push({ t, kind: ev.item.type, ...(ev.item.frames ? { fps: ev.item.frames.fps, size: ev.item.frames.size } : {}), ...(Array.isArray(ev.item.output?.frames) ? { frames: ev.item.output.frames.length } : {}) })
    else if (ev.type === 'response.completed') out.push({ t, kind: 'done', usage: ev.response?.usage })
  }
  return out
}

/** Runs an executable under zsh's time: each printed line with when it came, and the run's own wall time, CPU time
 *  (microseconds) and peak memory. */
function run(exe, cwd, env, { watch } = {}) {
  return new Promise((resolve) => {
    const t0 = performance.now()
    const p = spawn('zsh', ['-fc', 'TIMEFMT="tinrusage %uE %uU %uS %M"; time "$0"', exe], { cwd, env: { ...process.env, ...env } })
    const lines = [], growth = []
    let pending = '', err = ''
    p.stdout.on('data', (d) => {
      const t = performance.now() - t0
      pending += d.toString('utf8')
      let k
      while ((k = pending.indexOf('\n')) >= 0) { lines.push({ t, text: pending.slice(0, k) }); pending = pending.slice(k + 1) }
    })
    p.stderr.on('data', (d) => (err += d))
    // a speaker file is whole after each chunk: its size says how much of the reply has come
    const poll = watch && setInterval(() => {
      const n = existsSync(watch) ? statSync(watch).size : 0
      if (n > 44 && (!growth.length || growth.at(-1)[1] !== n)) growth.push([performance.now() - t0, n])
    }, 4)
    p.on('close', (code) => {
      if (poll) clearInterval(poll)
      const u = /tinrusage (\d+)us (\d+)us (\d+)us (\d+)/.exec(err)
      if (!u) throw new Error(`site/media-run: no timing from zsh for ${exe}: ${err}`)
      const [, wall, user, sys, kb] = u.map(Number)
      resolve({ code, wall: wall / 1000, closed: performance.now() - t0, cpu: (user + sys) / 1000, rss: kb * 1024, lines, growth, stderr: err.replace(u[0], '').trim(), t0 })
    })
  })
}

/** Peaks of a 16-bit PCM WAV, n buckets from 0 to 1, and its length in seconds. */
export function peaks(file, n = 96) {
  const b = readFileSync(file)
  let o = 12, rate = 0, channels = 1
  while (o + 8 <= b.length) {
    const id = b.toString('latin1', o, o + 4)
    const size = b.readUInt32LE(o + 4)
    if (id === 'fmt ') { channels = b.readUInt16LE(o + 10); rate = b.readUInt32LE(o + 12) }
    if (id === 'data') {
      const end = Math.min(b.length, o + 8 + size)
      const frames = Math.floor((end - o - 8) / (2 * channels))
      const out = new Array(n).fill(0)
      for (let i = 0; i < frames; i++) {
        const v = Math.abs(b.readInt16LE(o + 8 + i * channels * 2)) / 32768
        const k = Math.min(n - 1, Math.floor((i / frames) * n))
        if (v > out[k]) out[k] = v
      }
      const top = Math.max(...out) || 1
      return { seconds: Math.round((frames / rate) * 100) / 100, peaks: out.map((v) => Math.round((v / top) * 100) / 100) }
    }
    o += 8 + size + (size & 1)
  }
  throw new Error(`${file}: no data chunk`)
}

const median = (xs) => { const s = [...xs].sort((a, b) => a - b); return s[Math.floor(s.length / 2)] }
const ms = (x) => Math.round(x * 10) / 10
const tool = (cmd, args, opts) => { const r = spawnSync(cmd, args, { encoding: 'utf8', ...opts }); if (r.status !== 0) throw new Error(`${cmd} ${args.join(' ')}: ${r.stderr || r.stdout}`); return r.stdout }
const m4a = (wav, out) => tool('afconvert', ['-f', 'm4af', '-d', 'aac', '-b', '48000', wav, out])

/** One program, built natively. */
function build(name, dir) {
  const wabt = join(homedir(), '.tin/wabt-1.0.42/bin/wasm2c')
  const exe = join(dir, name)
  tool(process.execPath, [TIN, 'build', join(here, 'snippets', name + '.tin'), '--native', '-o', exe], { env: { ...process.env, ...(existsSync(wabt) ? { TIN_WASM2C: wabt } : {}) } })
  return { exe, bytes: statSync(exe).size }
}

/** Launches a new executable once, against a stand-in that refuses at once: macOS checks a program the first time it
 *  starts (about 50 ms here), which is no part of the run being measured. */
async function warm(exe, dir) {
  const s = await standIn('refuse')
  await run(exe, dir, { OPENAI_BASE_URL: s.url, OPENAI_API: 'responses', OPENAI_REALTIME_URL: s.url.replace('http', 'ws'), TIN_MIC: 'no-such-file.wav', TIN_SPEAKER: join(dir, 'warm.wav') })
  await s.close()
}

/** A run through the stand-in: its timeline (from the program's start), the model's answers, and the split of its time. */
async function throughStandIn(name, dir, inputs) {
  for (const [from, as] of inputs) copyFileSync(from, join(dir, as))
  const { exe, bytes } = build(name, dir)
  await warm(exe, dir)
  const s = await standIn('record')
  const r = await run(exe, dir, { OPENAI_BASE_URL: s.url, OPENAI_API: 'responses' })
  await s.close()
  if (r.code !== 0) throw new Error(`${name}: exited ${r.code}: ${r.stderr}`)
  const at = (t) => ms(t - r.t0)
  const events = [], waits = []
  for (const e of s.log) {
    if (e.status >= 400) throw new Error(`${name}: ${e.method} ${e.path} → ${e.status}: ${e.body.slice(0, 300)}`)
    for (const o of e.outputs ?? []) events.push({ t: at(e.sent), kind: 'result', output: o.output })
    events.push({ t: at(e.sent), kind: 'send', path: e.path.replace(/^\/v1/, ''), bytes: e.bytes, kinds: e.kinds })
    events.push({ t: at(e.first), kind: 'first' })
    const got = streamed(e)
    for (const x of got) events.push({ ...x, t: at(x.t) })
    // what the program waits for: a stream's last event (it goes on before the stream closes), or the whole answer
    const needed = got.find((x) => x.kind === 'done')?.t ?? e.end
    events.push({ t: at(needed), kind: 'answered' })
    waits.push([e.sent - r.t0, needed - r.t0])
  }
  for (const l of r.lines) events.push({ t: ms(l.t), kind: 'print', text: l.text })
  events.push({ t: ms(r.closed), kind: 'exit' })
  events.sort((a, b) => a.t - b.t)
  // the time some request was out and the program waited on it (they may overlap by a stream's close)
  let waiting = 0, upTo = 0
  for (const [a, b] of waits.sort((x, y) => x[0] - y[0])) { const from = Math.max(a, upTo); if (b > from) waiting += b - from; upTo = Math.max(upTo, b) }
  const kept = s.log.map((e) => ({ method: e.method, path: e.path, status: e.status, type: e.type, body: e.body }))
  // the same run, answered at once from the recording
  const instant = []
  for (let i = 0; i < 15; i++) {
    const rs = await standIn('replay', kept)
    const x = await run(exe, dir, { OPENAI_BASE_URL: rs.url, OPENAI_API: 'responses' })
    await rs.close()
    if (x.code !== 0 || rs.log.some((e) => e.wrong)) throw new Error(`${name}: the replay went another way: ${x.stderr}`)
    instant.push({ wall: x.wall, cpu: x.cpu, rss: x.rss })
  }
  return {
    exe: bytes, wall: ms(r.closed), cpu: ms(r.cpu), rss: r.rss, waiting: ms(waiting), own: ms(r.closed - waiting),
    instant: { wall: ms(median(instant.map((x) => x.wall))), cpu: ms(median(instant.map((x) => x.cpu))), rss: median(instant.map((x) => x.rss)) },
    printed: r.lines.map((l) => l.text).join('\n'), events, kept,
  }
}

async function talk(dir) {
  copyFileSync(join(here, 'media/open-saturday.wav'), join(dir, 'mic.wav'))
  const { exe, bytes } = build('talk', dir)
  const reply = join(dir, 'reply.wav')
  await warm(exe, dir)
  const r = await run(exe, dir, { TIN_MIC: 'mic.wav', TIN_SPEAKER: reply }, { watch: reply })
  if (r.code !== 0) throw new Error(`talk: exited ${r.code}: ${r.stderr}`)
  const events = r.lines.map((l) => ({ t: ms(l.t), kind: 'print', text: l.text }))
  // 24 kHz, 16-bit: a second of reply is 48000 bytes
  if (r.growth.length) events.push({ t: ms(r.growth[0][0]), kind: 'sound' })
  events.push({ t: ms(r.closed), kind: 'exit' })
  events.sort((a, b) => a.t - b.t)
  return { exe: bytes, wall: ms(r.closed), cpu: ms(r.cpu), rss: r.rss, printed: r.lines.map((l) => l.text).join('\n'), events, reply, growth: r.growth.map(([t, n]) => [ms(t), ms(((n - 44) / 48000) * 1000)]) }
}

/** The arm's clip: site/media/arm-clip.tin films the simulated arm; mp4.swift makes the frames an MP4. */
function clip(dir) {
  mkdirSync(join(dir, 'frames'), { recursive: true })
  tool(process.execPath, [TIN, 'run', join(here, 'media/arm-clip.tin')], { cwd: dir })
  const mp4 = join(dir, 'arm.mp4')
  tool('swift', [join(here, 'media/mp4.swift'), join(dir, 'frames'), '30', '10', mp4])
  return { mp4, frames: join(dir, 'frames') }
}

export async function record() {
  if (!process.env.OPENAI_API_KEY) throw new Error('site/media-run: set OPENAI_API_KEY (the runs are live)')
  const dir = mkdtempSync(join(tmpdir(), 'tin-media-'))
  mkdirSync(PUBLIC, { recursive: true })
  mkdirSync(DATA, { recursive: true })
  try {
    const c = clip(dir)
    copyFileSync(c.mp4, join(PUBLIC, 'arm.mp4'))
    // the clip's poster: its first frame
    tool('sips', ['-s', 'format', 'jpeg', '-s', 'formatOptions', '75', join(c.frames, 'f0.png'), '--out', join(PUBLIC, 'arm-poster.jpg')])

    const hearWav = join(root, 'tests/fixtures/audio/weather-paris.wav')
    const hear = await throughStandIn('hear', mkdtempSync(join(dir, 'hear-')), [[hearWav, 'ask.wav']])
    m4a(hearWav, join(PUBLIC, 'hear-ask.m4a'))
    const watch = await throughStandIn('watch', mkdtempSync(join(dir, 'watch-')), [[c.mp4, 'arm.mp4']])
    const read = framesRead(watch.kept, dir)
    const drawDir = mkdtempSync(join(dir, 'draw-'))
    const draw = await throughStandIn('draw', drawDir, [])
    tool('sips', ['-s', 'format', 'jpeg', '-s', 'formatOptions', '78', '-Z', '640', join(drawDir, 'drawn.png'), '--out', join(PUBLIC, 'drawn.jpg')])
    const t = await talk(mkdtempSync(join(dir, 'talk-')))
    m4a(join(here, 'media/open-saturday.wav'), join(PUBLIC, 'talk-ask.m4a'))
    m4a(t.reply, join(PUBLIC, 'talk-reply.m4a'))

    const commit = tool('git', ['rev-parse', '--short=8', 'HEAD'], { cwd: root }).trim()
    const scene = {
      recorded: new Date().toISOString().slice(0, 10), commit, machine: `${cpus()[0].model}, ${process.platform}`,
      // what was run: tests/site.test.ts holds the page's programs to these
      sources: Object.fromEntries(['hear', 'watch', 'talk', 'draw'].map((n) => [n, sourceHash(n)])),
      hear: { model: 'gpt-6.3-astra', ...omit(hear, 'kept'), input: { audio: 'hear-ask.m4a', ...peaks(hearWav) } },
      watch: { model: 'gpt-6.3-astra', ...omit(watch, 'kept'), input: { video: 'arm.mp4', poster: 'arm-poster.jpg', seconds: 3, bytes: statSync(c.mp4).size, read } },
      talk: { model: 'gpt-realtime-2.1', ...omit(t, 'reply'), input: { audio: 'talk-ask.m4a', ...peaks(join(here, 'media/open-saturday.wav')) }, output: { audio: 'talk-reply.m4a', ...peaks(t.reply) } },
      draw: { model: 'gpt-6.3-astra', painter: 'gpt-image-2.6-flare', ...omit(draw, 'kept'), output: { image: 'drawn.jpg' } },
    }
    writeFileSync(join(here, 'data/media-scene.json'), JSON.stringify(scene, null, 1) + '\n')
    for (const [name, r] of Object.entries({ hear, watch, draw })) writeFileSync(join(DATA, name + '.json'), JSON.stringify(slim(r.kept), null, 1) + '\n')
    return scene
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
}

/** The sha256 of a program the page shows, as recorded. */
export const sourceHash = (name) => createHash('sha256').update(readFileSync(join(here, 'snippets', name + '.tin'))).digest('hex')
const omit = (o, ...keys) => Object.fromEntries(Object.entries(o).filter(([k]) => !keys.includes(k)))
/** The kept answers as the replay needs them, without bulk the program does not read: a drawn picture's bytes are the
 *  page's smaller copy (the program only writes them to a file), and the frames the API read from a video (it returns
 *  them in its stream; std/models/responses.tin keeps none) are one blank pixel each. */
const PIXEL = 'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAAAAAA6fptVAAAACklEQVR4nGNgAAAAAgABSK+kcQAAAABJRU5ErkJggg=='
function slim(kept) {
  return kept.map((k) => {
    if (k.type.includes('event-stream')) return { ...k, body: k.body.replace(/data:image\/[a-z]+;base64,[A-Za-z0-9+/=]+/g, PIXEL) }
    if (!k.type.includes('json') || !k.body.includes('b64_json')) return k
    const j = JSON.parse(k.body)
    for (const d of j.data ?? []) if (d.b64_json) d.b64_json = readFileSync(join(PUBLIC, 'drawn.jpg')).toString('base64')
    return { ...k, body: JSON.stringify(j) }
  })
}

/** The frames a video read returned (what the model saw), as small JPEGs for the page. */
function framesRead(kept, dir) {
  const out = [], seen = new Set()
  for (const k of kept) {
    if (!k.type.includes('event-stream')) continue
    // the stream names each frame twice: when it is read, and again in the finished response
    for (const m of k.body.matchAll(/"timestamp_seconds":([\d.]+),"image_url":"data:image\/(png|jpeg);base64,([A-Za-z0-9+/=]+)"/g)) {
      if (seen.has(m[1])) continue
      seen.add(m[1])
      const name = `read-${out.length}.jpg`, src = join(dir, `read-${out.length}.${m[2]}`)
      writeFileSync(src, Buffer.from(m[3], 'base64'))
      tool('sips', ['-s', 'format', 'jpeg', '-s', 'formatOptions', '70', src, '--out', join(PUBLIC, name)])
      out.push({ at: Number(m[1]), image: name })
    }
  }
  return out
}

if (import.meta.url === `file://${process.argv[1]}`) {
  const s = await record()
  for (const k of ['hear', 'watch', 'talk', 'draw']) console.log(k.padEnd(6), `${s[k].wall} ms`, s[k].waiting ? `waiting ${s[k].waiting} ms, own ${s[k].own} ms, instant ${s[k].instant.wall} ms` : '', `cpu ${s[k].cpu} ms, rss ${(s[k].rss / 1e6).toFixed(1)} MB, exe ${(s[k].exe / 1e6).toFixed(2)} MB`, '\n  ', s[k].printed.replace(/\n/g, '\n   '))
}
