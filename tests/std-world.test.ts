// std/world (NVIDIA Cosmos 3 Generator over vLLM-Omni /v1/videos/sync) against a local fake server.
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { createServer } from 'node:http'
import { execFile } from 'node:child_process'
import { mkdtempSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, dirname } from 'node:path'
import { fileURLToPath } from 'node:url'

const tin = join(dirname(fileURLToPath(import.meta.url)), '..', 'bin/tin')
const dir = mkdtempSync(join(tmpdir(), 'tin-std-world-'))
let n = 0
// `import "std/…"` needs the tin command line; run it as a child, asynchronously so the fake server can answer
function runTin(src: string): Promise<{ out: string }> {
  const f = join(dir, `w${n++}.tin`)
  writeFileSync(f, src)
  return new Promise((ok) => execFile(tin, ['run', f], { encoding: 'utf8' }, (_e, stdout, stderr) => ok({ out: stdout + (stdout ? '' : stderr) })))
}

async function omni(reply: { status: number, body: Buffer }) {
  const seen: { url: string, ctype: string, body: string }[] = []
  const server = createServer((req, res) => {
    const chunks: Buffer[] = []
    req.on('data', (c) => chunks.push(c))
    req.on('end', () => {
      seen.push({ url: req.url ?? '', ctype: String(req.headers['content-type']), body: Buffer.concat(chunks).toString('latin1') })
      res.writeHead(reply.status, { 'content-type': reply.status === 200 ? 'video/mp4' : 'application/json' })
      res.end(reply.body)
    })
  })
  await new Promise<void>((ok) => server.listen(0, '127.0.0.1', ok))
  return { url: `http://127.0.0.1:${(server.address() as any).port}`, seen, close: () => new Promise<void>((ok) => server.close(() => ok())) }
}
const mp4 = Buffer.concat([Buffer.from([0, 0, 0, 24]), Buffer.from('ftypisom'), Buffer.alloc(12)])
const prog = (url: string, call: string) => `import "std/world"
fn main() {
  let w = world.world("${url}")
  var o = world.options()
  match ${call} {
    Ok(v) => print("{v.w}x{v.h} {v.frames} {v.fps} {v.mp4.len}"),
    Err(e) => print("err {e}"),
  }
}`

test('world.generate: multipart to /v1/videos/sync, MP4 back as a Video', async () => {
  const s = await omni({ status: 200, body: mp4 })
  try {
    const r = await runTin(prog(s.url, 'w.generate("a red cube", o)'))
    assert.equal(r.out.trim(), '320x192 49 16 24')
    assert.equal(s.seen[0].url, '/v1/videos/sync')
    assert.match(s.seen[0].ctype, /^multipart\/form-data; boundary=/)
    for (const f of ['name="prompt"\r\n\r\na red cube', 'name="size"\r\n\r\n320x192', 'name="num_frames"\r\n\r\n49', 'name="fps"\r\n\r\n16', 'name="extra_params"\r\n\r\n{"guardrails":true}']) assert.ok(s.seen[0].body.includes(f), f)
    assert.ok(!s.seen[0].body.includes('input_reference'))
  } finally { await s.close() }
})

test('world.predict: the first frame goes as input_reference', async () => {
  const s = await omni({ status: 200, body: mp4 })
  try {
    const r = await runTin(prog(s.url, 'w.predict("PNGDATA".bytes(), "image/png", "next", o)'))
    assert.equal(r.out.trim(), '320x192 49 16 24')
    assert.ok(s.seen[0].body.includes('name="input_reference"; filename="first.png"\r\ncontent-type: image/png\r\n\r\nPNGDATA\r\n'))
  } finally { await s.close() }
})

test('world: bad options are refused before anything is sent; a non-MP4 reply is an error', async () => {
  const s = await omni({ status: 200, body: Buffer.from('nope') })
  try {
    assert.equal((await runTin(prog(s.url, '{ o.frames = 2\n w.generate("x", o) }'))).out.trim(), 'err world: frames must be 5–300 (Cosmos3-Edge: 50–150), not 2')
    assert.equal((await runTin(prog(s.url, '{ o.size = "big"\n w.generate("x", o) }'))).out.trim(), "err world: size must be WxH, like 320x192, not 'big'")
    assert.equal(s.seen.length, 0)
    assert.match((await runTin(prog(s.url, 'w.generate("x", o)'))).out, /did not send an MP4/)
  } finally { await s.close() }
})

test('world: a server error is reported with its status', async () => {
  const s = await omni({ status: 400, body: Buffer.from('{"error":"guardrail blocked"}') })
  try { assert.match((await runTin(prog(s.url, 'w.generate("x", o)'))).out, /err world: the generator answered 400: .*guardrail blocked/) } finally { await s.close() }
})
