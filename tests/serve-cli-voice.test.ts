// `tin serve` itself (the CLI, not createHandler): a voice agent's socket answers with audio and events, a ws
// handler route is listed with ws://, and a socket that fails closes alone while the server keeps answering.
// A voice socket once crashed the whole server here: serve() used voiceModels without importing it, and the
// handler tests build their own host, so only the command line could show it. Pictures and typed words go through the
// same command line, with a picture bigger than the 1 MiB message other sockets take (src/serve-node.ts).
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
import { mkdtempSync, writeFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

const ROOT = join(import.meta.dirname, '..')
const APP = `/// The time in a city.
tool fn clock(city: string): string => "12:00 in {city}"

agent Helper {
  model: "mock"
  tools: [clock]
}

voice agent Talker {
  model: "mock"
  tools: [clock]
}

type Count = { n: int }

server App grants [net.listen, model] {
  ws "/echo" {
    open(c): Count => Count { n: 0 }
    message(c, m, k: inout Count) {
      k.n += 1
      match m {
        WsText(t) => c.send("{k.n}: {t}").or(0)
        WsBinary(b) => c.sendBytes(b).or(0)
      }
    }
  }
  ws "/talk" = Talker
  agents: [Helper, Talker]
}
`

function serve(dir: string): Promise<{ base: string; out: () => string; stop: () => void }> {
  return new Promise((resolve, reject) => {
    const p = spawn(process.execPath, [join(ROOT, 'bin/tin'), 'serve', 'app.tin', '--port', '0'], { cwd: dir, env: { ...process.env, TIN_MESH_SCOUTING: 'off' } })
    let out = ''
    const timer = setTimeout(() => { p.kill(); reject(new Error(`no listing after 60 s:\n${out}`)) }, 60000)
    const on = (d: Buffer) => {
      out += d
      const m = /on (http:\/\/127\.0\.0\.1:\d+)/.exec(out)
      if (m && out.includes('Ctrl+C stops')) { clearTimeout(timer); resolve({ base: m[1], out: () => out, stop: () => p.kill('SIGTERM') }) }
    }
    p.stdout.on('data', on)
    p.stderr.on('data', on)
    p.on('exit', (code) => { clearTimeout(timer); reject(new Error(`tin serve exited (${code}):\n${out}`)) })
  })
}

/** Collect a socket's events until it closes, or until the first `until` event (default: done or error). */
function talk(url: string, send: (s: WebSocket) => void, until = 'done|error'): Promise<{ events: string[]; audio: number; close?: number }> {
  return new Promise((resolve) => {
    const s = new WebSocket(url)
    s.binaryType = 'arraybuffer'
    const events: string[] = []
    let audio = 0
    const timer = setTimeout(() => { s.close(); resolve({ events, audio }) }, 15000)
    s.onopen = () => send(s)
    s.onmessage = (e) => {
      if (typeof e.data === 'string') {
        events.push(e.data)
        if (new RegExp(`"type":"(${until})"`).test(e.data)) { clearTimeout(timer); s.close(); resolve({ events, audio }) }
      } else audio += (e.data as ArrayBuffer).byteLength
    }
    s.onclose = (e) => { clearTimeout(timer); resolve({ events, audio, close: e.code }) }
  })
}

test('tin serve: a voice agent socket answers with audio and events, and the server keeps answering', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'tin-serve-voice-'))
  writeFileSync(join(dir, 'app.tin'), APP)
  const srv = await serve(dir)
  try {
    const ws = srv.base.replace(/^http/, 'ws')
    assert.match(srv.out(), /WS {5}ws:\/\/127\.0\.0\.1:\d+\/echo {3}\(handlers\)/, 'the handler route is listed, as ws://')
    assert.match(srv.out(), /WS {5}ws:\/\/127\.0\.0\.1:\d+\/talk → Talker/)
    const pcm = new Int16Array(16000)
    for (let i = 0; i < pcm.length; i++) pcm[i] = Math.round(Math.sin((2 * Math.PI * 440 * i) / 16000) * 8000)
    for (const path of ['/talk?rate=16000', '/agents/Talker/ws?rate=16000']) {
      const r = await talk(ws + path, (s) => { s.send(pcm.buffer); s.send(JSON.stringify({ type: 'end' })) })
      const types = r.events.map((e) => JSON.parse(e).type)
      assert.equal(types[0], 'hello', `${path}: ${r.events.join(' ')}\n${srv.out()}`)
      assert.equal(types.at(-1), 'done', `${path}: ${r.events.join(' ')}`)
      assert.ok(types.includes('format'), `${path}: a format before the audio`)
      // live captions: what was heard and what was said, as they happen
      const lines = r.events.map((e) => JSON.parse(e)).filter((e) => e.type === 'transcript').map((e) => `${e.role}: ${e.text}`)
      assert.deepEqual(lines, ['user: (1.0 s of speech)', 'assistant: mock: (1.0 s of speech)'], `${path}: ${r.events.join(' ')}`)
      assert.ok(r.audio > 0, `${path}: reply audio`)
    }
    const echo = await new Promise<string[]>((resolve) => {
      const s = new WebSocket(ws + '/echo'), got: string[] = []
      s.onopen = () => { s.send('one'); s.send('two') }
      s.onmessage = (e) => { got.push(String(e.data)); if (got.length === 2) { s.close(); resolve(got) } }
    })
    assert.deepEqual(echo, ['1: one', '2: two'])
    assert.equal((await fetch(srv.base + '/healthz')).status, 200, 'still serving')
  } finally {
    srv.stop()
    rmSync(dir, { recursive: true, force: true })
  }
})

test('tin serve: a voice socket takes a picture and typed words (no microphone), on both of its paths', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'tin-serve-voice-'))
  writeFileSync(join(dir, 'app.tin'), APP)
  const srv = await serve(dir)
  // a 1×1 PNG, and a 2 MiB one: bigger than the 1 MiB a WebSocket message may be elsewhere on tin serve
  const png = Buffer.from('89504e470d0a1a0a0000000d4948445200000001000000010802000000907753de0000000c4944415478da63b8212d0d0002dd010fcdb217be0000000049454e44ae426082', 'hex')
  const big = Buffer.concat([png, Buffer.alloc((2 << 20) - png.length)])
  try {
    const ws = srv.base.replace(/^http/, 'ws')
    for (const path of ['/talk', '/agents/Talker/ws']) {
      const r = await talk(ws + path, (s) => {
        s.send(JSON.stringify({ type: 'image', mediaType: 'image/png', data: big.toString('base64'), id: 'big' }))
        s.send(JSON.stringify({ type: 'image', url: `data:image/png;base64,${png.toString('base64')}` }))
        s.send('{not json')
        s.send(JSON.stringify({ type: 'text', text: 'what is this?' }))
        s.send(JSON.stringify({ type: 'end' }))
      }, 'done')
      const events = r.events.map((e) => JSON.parse(e))
      assert.deepEqual(events.filter((e) => e.type === 'seen'), [{ type: 'seen', mediaType: 'image/png', bytes: 2 << 20, id: 'big' }, { type: 'seen', mediaType: 'image/png', bytes: 69 }], `${path}: ${r.events.join(' ')}\n${srv.out()}`)
      assert.match(events.find((e) => e.type === 'error')?.message ?? '', /^that message is not JSON/, path)
      assert.equal(events.at(-1).type, 'done', `${path}: ${r.events.join(' ')}`)
      assert.equal(events.at(-1).transcript, `user: what is this?\nassistant: mock: what is this? [picture: image/png, ${2 << 20} bytes; picture: image/png, 69 bytes]`, path)
    }
    assert.equal((await fetch(srv.base + '/healthz')).status, 200, 'still serving')
  } finally {
    srv.stop()
    rmSync(dir, { recursive: true, force: true })
  }
})
