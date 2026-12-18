// import "std/openai": images, speech, transcription, embeddings and moderation, written in Tin.
// Offline: a scripted fetch answers in the documented response shapes (platform.openai.com API reference) and
// records every request, which is checked. Live (opt-in, costs money): TIN_LIVE_OPENAI=1 OPENAI_API_KEY=…
// — speech → transcription round trip, a macOS `say` recording transcribed, embeddings, moderation, image
// generation and edit at low quality.

import { test } from 'node:test'
import assert from 'node:assert/strict'
import { execFile, execFileSync } from 'node:child_process'
import { createServer } from 'node:http'
import { dirname } from 'node:path'
import { fileURLToPath } from 'node:url'
import { promisify } from 'node:util'
import { existsSync, readFileSync, writeFileSync, mkdtempSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

const root = join(dirname(fileURLToPath(import.meta.url)), '..')
const tinBin = join(root, 'bin/tin')

type Seen = { url: string; method: string; headers: Record<string, string>; body: Uint8Array }
type Answer = (s: Seen) => Response
/** A fake api.openai.com on 127.0.0.1: answer() gives the Response for each request; every request is kept. */
function scripted(answer: Answer, seen: Seen[] = []): { answer: Answer; seen: Seen[] } {
  return { answer, seen }
}
const json = (v: unknown, status = 200, headers: Record<string, string> = {}) => new Response(JSON.stringify(v), { status, headers: { 'content-type': 'application/json', ...headers } })

/** Run a Tin program with `tin run` (imports need the CLI); OPENAI_BASE_URL points at the fake server. */
async function run(src: string, f: { answer: Answer; seen: Seen[] }, env: Record<string, string> = { OPENAI_API_KEY: 'sk-t' }): Promise<string[]> {
  const server = createServer((req, res) => {
    const chunks: Buffer[] = []
    req.on('data', (c) => chunks.push(c))
    req.on('end', async () => {
      const s: Seen = { url: req.url!, method: req.method!, headers: req.headers as Record<string, string>, body: new Uint8Array(Buffer.concat(chunks)) }
      f.seen.push(s)
      const r = f.answer(s)
      res.writeHead(r.status, Object.fromEntries(r.headers.entries()))
      res.end(Buffer.from(await r.arrayBuffer()))
    })
  })
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', r))
  const base = `http://127.0.0.1:${(server.address() as { port: number }).port}/v1`
  try {
    return await tinRun(src, { OPENAI_API_KEY: '', ...env, OPENAI_BASE_URL: base })
  } finally {
    await new Promise<void>((r) => server.close(() => r()))
  }
}

async function tinRun(src: string, env: Record<string, string | undefined>): Promise<string[]> {
  const d = mkdtempSync(join(tmpdir(), 'tin-std-openai-'))
  writeFileSync(join(d, 'main.tin'), `import "std/openai"\n${src}`)
  const { stdout } = await promisify(execFile)(tinBin, ['run', join(d, 'main.tin')], { encoding: 'utf8', env: { ...process.env, ...env } })
  return stdout.trimEnd().split('\n')
}

const PNG = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==', 'base64')

test('std/openai: generateImages sends the documented body and gives PNG bytes back', async () => {
  const seen: Seen[] = []
  const f = scripted(() => json({ created: 1713833628, data: [{ b64_json: PNG.toString('base64'), revised_prompt: 'a tin robot' }], output_format: 'png', usage: { total_tokens: 100, input_tokens: 50, output_tokens: 50 } }), seen)
  const out = await run(`fn main() {\n  var o = openai.imageOptions()\n  o.quality = "low"\n  o.size = "1024x1024"\n  o.background = "transparent"\n  match openai.fromEnv().generateImages("robot", o) {\n    Ok(r) => print("{r.images.len} {r.images[0].mediaType} {r.images[0].data.len} {r.images[0].revisedPrompt} {r.usage.field("total_tokens").asInt().or(0)}"),\n    Err(e) => print(e.show()),\n  }\n}\n`, f)
  assert.deepEqual(out, [`1 image/png ${PNG.length} a tin robot 100`])
  assert.equal(seen[0].url, '/v1/images/generations')
  assert.equal(seen[0].headers.authorization, 'Bearer sk-t')
  assert.deepEqual(JSON.parse(new TextDecoder().decode(seen[0].body)), { prompt: 'robot', model: 'gpt-image-2.6-flare', size: '1024x1024', quality: 'low', background: 'transparent' })
})

test('std/openai: editImages posts multipart (image + mask + fields)', async () => {
  const seen: Seen[] = []
  const f = scripted(() => json({ created: 1, data: [{ b64_json: PNG.toString('base64') }] }), seen)
  const out = await run(`fn main() {\n  let src = base64Bytes("${PNG.toString('base64')}").or(bytesOf([]))\n  match openai.fromEnv().editImages([src], src, "make it green", openai.imageOptions()) {\n    Ok(r) => print(r.images[0].data.len),\n    Err(e) => print(e.show()),\n  }\n}\n`, f)
  assert.deepEqual(out, [String(PNG.length)])
  assert.equal(seen[0].url, '/v1/images/edits')
  assert.match(seen[0].headers['content-type'], /^multipart\/form-data; boundary=tin-/)
  const text = Buffer.from(seen[0].body).toString('latin1')
  for (const want of ['name="prompt"\r\n\r\nmake it green', 'name="model"\r\n\r\ngpt-image-2.6-flare', 'name="image"; filename="image0.png"\r\nContent-Type: image/png', 'name="mask"; filename="mask.png"']) assert.ok(text.includes(want), want)
})

test('std/openai: speech, transcribe (diarized), embed + cosine, moderate', async () => {
  const seen: Seen[] = []
  const f = scripted((s) => {
    if (s.url.endsWith('/audio/speech')) return new Response(new Uint8Array([82, 73, 70, 70]), { status: 200, headers: { 'content-type': 'audio/wav' } })
    if (s.url.endsWith('/audio/transcriptions')) return json({ text: 'hi there', segments: [{ speaker: 'A', start: 0, end: 1.5, text: 'hi there' }], usage: { type: 'duration', seconds: 2 } })
    if (s.url.endsWith('/embeddings')) return json({ data: [{ index: 0, embedding: [1, 0] }, { index: 1, embedding: [1, 1] }] })
    return json({ results: [{ flagged: true, categories: { violence: true, harassment: false }, category_scores: { violence: 0.9 } }] })
  }, seen)
  const out = await run(`fn main() {\n  let c = openai.fromEnv()\n  var s = openai.speechOptions()\n  s.instructions = "calm"\n  print(c.speech("hello", s).or(bytesOf([])).len)\n  var t = openai.transcribeOptions()\n  t.diarize = true\n  match c.transcribe(bytesOf([1, 2]), "a.wav", t) {\n    Ok(r) => print("{r.text} {r.segments[0].speaker} {r.segments[0].end}"),\n    Err(e) => print(e.show()),\n  }\n  let e = c.embed("text-embedding-3-small", ["a", "b"], 0).or([])\n  print(int(openai.cosine(e[0], e[1]) * 1000.0))\n  let m = c.moderate("x").or(openai.Moderation { flagged: false, categories: [], scores: Null })\n  print("{m.flagged} {m.categories}")\n}\n`, f)
  assert.deepEqual(out, ['4', 'hi there A 1.5', '707', 'true ["violence"]'])
  assert.deepEqual(JSON.parse(new TextDecoder().decode(seen[0].body)), { model: 'gpt-4o-mini-tts', input: 'hello', voice: 'alloy', response_format: 'wav', instructions: 'calm' })
  const form = Buffer.from(seen[1].body).toString('latin1')
  for (const want of ['name="model"\r\n\r\ngpt-4o-transcribe-diarize', 'name="response_format"\r\n\r\ndiarized_json', 'name="chunking_strategy"\r\n\r\nauto', 'name="file"; filename="a.wav"']) assert.ok(form.includes(want), want)
  assert.deepEqual(JSON.parse(new TextDecoder().decode(seen[2].body)), { model: 'text-embedding-3-small', input: ['a', 'b'] })
  assert.deepEqual(JSON.parse(new TextDecoder().decode(seen[3].body)), { model: 'omni-moderation-latest', input: 'x' })
})

test('std/openai: an empty quota is said plainly and not retried; a rate limit is retried; no key is an error', async () => {
  const seen: Seen[] = []
  const quota = scripted(() => json({ error: { message: 'You have no credits remaining.', type: 'insufficient_quota', code: 'credit_balance_exhausted' } }, 429, { 'x-request-id': 'req_1' }), seen)
  const out = await run(`fn main() {\n  match openai.fromEnv().moderate("x") {\n    Ok(_) => print("ok"),\n    Err(e) => print("{e.status} {e.code} {e.show()}"),\n  }\n}\n`, quota)
  assert.equal(quota.seen.length, 1, 'not retried')
  assert.match(out[0], /^429 credit_balance_exhausted OpenAI API 429 out of credits — add credits at platform\.openai\.com.*\(request-id req_1\)$/)
  let n = 0
  const limited = scripted(() => (n++ === 0 ? json({ error: { message: 'slow down', type: 'requests', code: 'rate_limit_exceeded' } }, 429, { 'retry-after': '1' }) : json({ results: [{ flagged: false, categories: {}, category_scores: {} }] })))
  assert.deepEqual(await run(`fn main() { print(openai.fromEnv().moderate("x").or(openai.Moderation { flagged: true, categories: [], scores: Null }).flagged) }\n`, limited), ['false'])
  assert.equal(n, 2)
  assert.match((await run(`fn main() { match openai.fromEnv().moderate("x") { Ok(_) => print("ok"), Err(e) => print(e.message) } }\n`, limited, {}))[0], /no OpenAI API key: set OPENAI_API_KEY/)
})

// ── live ──
const live = process.env.TIN_LIVE_OPENAI === '1' && !!process.env.OPENAI_API_KEY
const only = process.env.TIN_LIVE_OPENAI_ONLY
const liveTest = (name: string, fn: () => Promise<void>) =>
  test(`live std/openai: ${name}`, { skip: !live ? 'set TIN_LIVE_OPENAI=1 (costs money)' : only && !name.includes(only) ? 'not selected' : false, timeout: 240_000 }, fn)
const liveRun = (src: string) => tinRun(src, {})
const dir = mkdtempSync(join(tmpdir(), 'tin-openai-'))
const assets = process.env.TIN_LIVE_ASSETS

liveTest('speech → transcription round trip (gpt-4o-mini-tts → gpt-transcribe)', async () => {
  const out = await liveRun(`fn main() {\n  let c = openai.fromEnv()\n  var s = openai.speechOptions()\n  s.voice = "coral"\n  let wav = c.speech("Tin agents can talk now.", s).or(bytesOf([]))\n  print(wav.len)\n  print(writeBytes("${dir}/speech.wav", wav))\n  var t = openai.transcribeOptions()\n  t.prompt = "Tin is a programming language."\n  match c.transcribe(wav, "speech.wav", t) { Ok(r) => print(r.text), Err(e) => print(e.show()) }\n}\n`)
  assert.ok(Number(out[0]) > 10_000, 'some audio')
  assert.match(out.at(-1)!.toLowerCase(), /tin agents can talk now/)
})

liveTest('a `say` recording is transcribed (and diarized)', async () => {
  if (!existsSync('/usr/bin/say')) return
  const wav = join(dir, 'say.wav')
  execFileSync('/usr/bin/say', ['-o', wav, '--data-format=LEI16@16000', 'What is two plus two?'])
  const out = await liveRun(`fn main() {\n  let c = openai.fromEnv()\n  let a = readBytes("${wav}").or(bytesOf([]))\n  match c.transcribe(a, "say.wav", openai.transcribeOptions()) { Ok(t) => print(t.text), Err(e) => print(e.show()) }\n  var d = openai.transcribeOptions()\n  d.diarize = true\n  match c.transcribe(a, "say.wav", d) { Ok(t) => print("{t.segments.len} {t.text}"), Err(e) => print(e.show()) }\n}\n`)
  assert.match(out[0].toLowerCase(), /two plus two|2 \+ 2|2 plus 2/)
  assert.match(out[1], /^[1-9]/)
})

liveTest('embeddings: related texts are closer (text-embedding-3-large)', async () => {
  const out = await liveRun(`fn main() {\n  let e = openai.fromEnv().embed("text-embedding-3-large", ["a cat sat on the mat", "a kitten rested on the rug", "quarterly tax filing deadline"], 256).or([])\n  print(e[0].len)\n  print(openai.cosine(e[0], e[1]) > openai.cosine(e[0], e[2]))\n}\n`)
  assert.deepEqual(out, ['256', 'true'])
})

liveTest('moderation flags violence and passes a greeting (omni-moderation-latest)', async () => {
  const out = await liveRun(`fn main() {\n  let c = openai.fromEnv()\n  let bad = c.moderate("I will hurt you badly tomorrow, I am going to kill you").or(openai.Moderation { flagged: false, categories: [], scores: Null })\n  print("{bad.flagged} {bad.categories.contains("violence")}")\n  print(c.moderate("Good morning, have a lovely day!").or(openai.Moderation { flagged: true, categories: [], scores: Null }).flagged)\n}\n`)
  assert.deepEqual(out, ['true true', 'false'])
})

for (const model of ['gpt-image-2.6-flare', 'gpt-image-2.6-sunburst']) {
  liveTest(`image generation + edit at low quality (${model})`, async () => {
    const out = await liveRun(`fn main() {\n  let c = openai.fromEnv()\n  var o = openai.imageOptions()\n  o.model = "${model}"\n  o.quality = "low"\n  o.size = "1024x1024"\n  match c.generateImages("A friendly tin robot mascot waving, flat vector illustration, white background", o) {\n    Ok(r) => {\n      print(r.images[0].mediaType)\n      print(writeBytes("${dir}/${model}.png", r.images[0].data))\n      match c.editImages([r.images[0].data], bytesOf([]), "Make the robot hold a small green flag", o) {\n        Ok(e) => print(writeBytes("${dir}/${model}-edit.png", e.images[0].data)),\n        Err(e) => print("edit: " + e.show()),\n      }\n    }\n    Err(e) => print(e.show()),\n  }\n}\n`)
    assert.equal(out[0], 'image/png')
    for (const f of [`${model}.png`, `${model}-edit.png`]) {
      const b = readFileSync(join(dir, f))
      assert.equal(b.subarray(1, 4).toString(), 'PNG', f)
      if (assets) writeFileSync(join(assets, f), b)
    }
  })
}
