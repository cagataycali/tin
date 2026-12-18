// import "std/images": one generate/edit over OpenAI (/v1/images) and Gemini (generateContent image models).
// Offline: fake servers in each API's documented shape (OPENAI_BASE_URL, GEMINI_BASE_URL). Live (opt-in, costs money):
// TIN_LIVE_OPENAI=1 with OPENAI_API_KEY and GEMINI_API_KEY — one low-quality generate + edit per provider.

import { test } from 'node:test'
import assert from 'node:assert/strict'
import { execFile } from 'node:child_process'
import { createServer, type IncomingMessage } from 'node:http'
import { mkdtempSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { promisify } from 'node:util'

const tinBin = join(dirname(fileURLToPath(import.meta.url)), '..', 'bin/tin')
const PNG = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==', 'base64')
type Seen = { url: string; headers: IncomingMessage['headers']; body: string }

async function withServer(answer: (s: Seen) => [number, unknown], seen: Seen[], fn: (base: string) => Promise<string[]>) {
  const server = createServer((req, res) => {
    const chunks: Buffer[] = []
    req.on('data', (c) => chunks.push(c))
    req.on('end', () => {
      const s = { url: req.url!, headers: req.headers, body: Buffer.concat(chunks).toString('latin1') }
      seen.push(s)
      const [status, body] = answer(s)
      res.writeHead(status, { 'content-type': 'application/json' })
      res.end(JSON.stringify(body))
    })
  })
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', r))
  try {
    return await fn(`http://127.0.0.1:${(server.address() as { port: number }).port}`)
  } finally {
    await new Promise<void>((r) => server.close(() => r()))
  }
}

async function tinRun(src: string, env: Record<string, string | undefined>): Promise<string[]> {
  const d = mkdtempSync(join(tmpdir(), 'tin-std-images-'))
  writeFileSync(join(d, 'main.tin'), `import "std/images"\n${src}`)
  const { stdout } = await promisify(execFile)(tinBin, ['run', join(d, 'main.tin')], { encoding: 'utf8', env: { ...process.env, ...env } })
  return stdout.trimEnd().split('\n')
}

const prog = (model: string, more = '') => `fn main() {\n  var o = images.options("${model}")\n${more}\n  match images.generate("robot", o) {\n    Ok(r) => print("{r.len} {r[0].mediaType} {r[0].data.len} {r[0].model} {r[0].text}"),\n    Err(e) => print("err {e}"),\n  }\n  match images.edit([bytesOf([137, 80, 78, 71])], bytesOf([]), "add a flag", o) {\n    Ok(r) => print("edit {r[0].data.len}"),\n    Err(e) => print("err {e}"),\n  }\n}\n`

test('std/images: a Gemini image model goes to generateContent with responseModalities and aspectRatio; edits send the source inline', async () => {
  const seen: Seen[] = []
  const out = await withServer(() => [200, { candidates: [{ content: { parts: [{ text: 'thinking', thought: true }, { text: 'Here you go.' }, { inlineData: { mimeType: 'image/jpeg', data: PNG.toString('base64') } }] } }] }], seen, (base) =>
    tinRun(prog('gemini-3.1-flash-image', '  o.size = "1536x1024"'), { GEMINI_API_KEY: 'g-key', GOOGLE_API_KEY: '', GEMINI_BASE_URL: base + '/v1beta' }))
  assert.deepEqual(out, [`1 image/jpeg ${PNG.length} gemini-3.1-flash-image Here you go.`, `edit ${PNG.length}`])
  assert.equal(seen[0].url, '/v1beta/models/gemini-3.1-flash-image:generateContent')
  assert.equal(seen[0].headers['x-goog-api-key'], 'g-key')
  const b = JSON.parse(seen[0].body)
  assert.deepEqual(b.generationConfig, { responseModalities: ['TEXT', 'IMAGE'], imageConfig: { aspectRatio: '3:2' } })
  assert.deepEqual(JSON.parse(seen[1].body).contents[0].parts[1], { inline_data: { mime_type: 'image/png', data: 'iVBORw==' } })
})

test('std/images: an OpenAI model goes to /v1/images; options a provider lacks are an error; unknown models say what to use', async () => {
  const seen: Seen[] = []
  const out = await withServer(() => [200, { created: 1, data: [{ b64_json: PNG.toString('base64'), revised_prompt: 'a robot' }] }], seen, (base) =>
    tinRun(prog('openai:gpt-image-2.6-sunburst', '  o.aspectRatio = "2:3"\n  o.quality = "low"'), { OPENAI_API_KEY: 'sk', OPENAI_BASE_URL: base + '/v1' }))
  assert.deepEqual(out, [`1 image/png ${PNG.length} gpt-image-2.6-sunburst a robot`, `edit ${PNG.length}`])
  assert.deepEqual(JSON.parse(seen[0].body), { prompt: 'robot', model: 'gpt-image-2.6-sunburst', size: '1024x1536', quality: 'low' })
  assert.equal(seen[1].url, '/v1/images/edits')
  const bad = await tinRun(prog('gemini-3.1-flash-image', '  o.quality = "low"'), { GEMINI_API_KEY: 'g' })
  assert.match(bad[0], /^err gemini-3.1-flash-image: quality, background, format and n are OpenAI image options/)
  const odd = await tinRun(prog('gemini-3.1-flash-image', '  o.size = "1000x300"'), { GEMINI_API_KEY: 'g' })
  assert.match(odd[0], /Gemini takes aspect ratios .* 1000x300 is none of them/)
  const none = await tinRun(prog('flux-2'), {})
  assert.match(none[0], /^err no image provider for 'flux-2'/)
})

const live = process.env.TIN_LIVE_OPENAI === '1' && !!process.env.OPENAI_API_KEY && !!(process.env.GEMINI_API_KEY || process.env.GOOGLE_API_KEY)
for (const model of ['gemini-3.1-flash-image', 'gemini-3-pro-image']) {
  test(`live std/images: ${model} generates and edits`, { skip: live ? false : 'set TIN_LIVE_OPENAI=1, OPENAI_API_KEY and GEMINI_API_KEY (costs money)', timeout: 240_000 }, async () => {
    const out = await tinRun(`fn main() {\n  var o = images.options("${model}")\n  o.aspectRatio = "1:1"\n  let r = images.generate("A friendly tin robot mascot waving, flat vector illustration", o).or([])\n  print("{r.len} {r[0].mediaType} {r[0].data.len} {r[0].model}")\n  match images.edit([r[0].data], bytesOf([]), "Make the robot hold a small green flag", o) {\n    Ok(e) => print("edit {e[0].data.len}"),\n    Err(e) => print("err {e}"),\n  }\n}\n`, {})
    assert.match(out[0], new RegExp(`^1 image/(png|jpeg) \\d{5,} ${model}`))
    assert.match(out[1], /^edit \d{4,}/)
  })
}
