// Audio and video on the OpenAI Responses API (std/models/responses.tin): audio inline as input_audio, video uploaded
// through the Files API once and read by the API's own video_read tool. A scripted fetch answers both the upload and
// the event stream; no test touches the network.

import { test } from 'node:test'
import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { responsesChat } from '../src/openai-responses.ts'
import { nodeModels } from '../src/providers.ts'
import { emptyTape } from '../src/tape.ts'
import { lines, runTin } from './helpers.ts'

type Call = { url: string; headers: Record<string, string>; body: any; raw: string }

function sseBody(events: any[], size = 13): ReadableStream<Uint8Array> {
  const bytes = new TextEncoder().encode(events.map((e) => `event: ${e.type}\ndata: ${JSON.stringify(e)}\n\n`).join(''))
  let i = 0
  return new ReadableStream({
    pull(c) {
      if (i >= bytes.length) return c.close()
      c.enqueue(bytes.slice(i, (i += size)))
    },
  })
}

/** A response with these output items, streamed: text streams as deltas, every item ends with output_item.done. */
function response(items: any[]): any[] {
  const ev: any[] = []
  items.forEach((item, output_index) => {
    if (item.type === 'message') for (const delta of item.content[0].text.match(/.{1,4}/gs) ?? []) ev.push({ type: 'response.output_text.delta', output_index, delta })
    ev.push({ type: 'response.output_item.done', output_index, item })
  })
  ev.push({ type: 'response.completed', response: { id: 'resp_1', status: 'completed', output: items, usage: { input_tokens: 9, output_tokens: 3 } } })
  return ev
}
const say = (text: string) => ({ id: 'msg_1', type: 'message', role: 'assistant', status: 'completed', content: [{ type: 'output_text', text, annotations: [] }] })
// the API's own reads of a video, as server mode returns them (the frames inline)
const reads = (fileId: string, ok = true) => [
  { id: 'vmc_1', type: 'video_metadata_call', call_id: 'call_m', execution: 'server', file_id: fileId },
  { id: 'vmco_1', type: 'video_metadata_call_output', call_id: 'call_m', execution: 'server', output: ok ? { duration_seconds: 3, has_audio: false, width: 320, height: 240, source_fps: 10 } : 'Error: Video file is unavailable.' },
  ...(ok ? [
    { id: 'vrc_1', type: 'video_read_call', call_id: 'call_r', execution: 'server', file_id: fileId, start_seconds: 0, end_seconds: 3, modalities: ['frames'], frames: { fps: 2 }, status: 'completed' },
    { id: 'vrco_1', type: 'video_read_call_output', call_id: 'call_r', execution: 'server', output: { frames: [{ image_url: 'data:image/png;base64,FRAME' }] } },
  ] : []),
]

/** Answers POST /files with the next file id and POST /responses with the next scripted stream. */
function api(streams: any[][], calls: Call[], fileIds = ['file-up1', 'file-up2', 'file-up3']) {
  let s = 0
  let f = 0
  return (async (url: string, init: any) => {
    const raw = typeof init.body === 'string' ? init.body : Buffer.from(init.body).toString('latin1')
    const upload = url.endsWith('/files')
    calls.push({ url, headers: init.headers, body: upload ? undefined : JSON.parse(raw), raw })
    if (upload) return new Response(JSON.stringify({ object: 'file', id: fileIds[f++], purpose: 'user_data', status: 'processed' }), { status: 200, headers: { 'content-type': 'application/json' } })
    return new Response(sseBody(streams[Math.min(s++, streams.length - 1)]), { status: 200, headers: { 'content-type': 'text/event-stream' } })
  }) as typeof fetch
}
const models = (fetch: typeof globalThis.fetch, key: string) => nodeModels((n) => ({ OPENAI_API_KEY: key } as Record<string, string>)[n], { fetch })
const responses = (calls: Call[]) => calls.filter((c) => c.url.endsWith('/responses'))
const uploads = (calls: Call[]) => calls.filter((c) => c.url.endsWith('/files'))
const key = (b64: string) => createHash('sha256').update(b64).digest('hex')

test('audio goes inline as input_audio with a data URL; raw PCM carries its rate in the media type', async () => {
  const calls: Call[] = []
  const out = await lines(`agent A { model: "openai:gpt-6.3-astra" }
fn main() {
  print(A([audio("RIFF".bytes(), "audio/wav"), audio("ID3".bytes(), "audio/mpeg"), audio(bytesOf([1, 0, 2, 0]), "audio/pcm; rate=16000"), text("what was said?")]))
}
`, { models: models(api([response([say('pineapple')])], calls), 'sk-audio') })
  assert.deepEqual(out, ['pineapple'])
  assert.deepEqual(responses(calls)[0].body.input, [{ role: 'user', content: [
    { type: 'input_audio', audio_url: 'data:audio/wav;base64,UklGRg==' },
    { type: 'input_audio', audio_url: 'data:audio/mpeg;base64,SUQz' },
    { type: 'input_audio', audio_url: 'data:audio/pcm;base64,AQACAA==', format: { type: 'audio/pcm', sample_rate: 16000 } },
    { type: 'input_text', text: 'what was said?' },
  ] }])
  // no video: no upload, no video_read tool
  assert.equal(uploads(calls).length, 0)
  assert.equal(responses(calls)[0].body.tools, undefined)
})

test('raw PCM without a rate, or outside 8 to 48 kHz, is refused with the fix', async () => {
  const prog = (mt: string) => `agent A { model: "openai:gpt-6.3-astra" }\nfn main() { print(A([audio(bytesOf([1, 0]), "${mt}"), text("hi")])) }\n`
  const no = await runTin(prog('audio/pcm'), { models: models(api([response([say('x')])], []), 'sk-pcm') })
  assert.match(no.error!, /raw PCM needs its sample rate: audio\(samples, "audio\/pcm;rate=16000"\)/)
  const fast = await runTin(prog('audio/pcm;rate=96000'), { models: models(api([response([say('x')])], []), 'sk-pcm') })
  assert.match(fast.error!, /raw PCM at 96000 Hz: the OpenAI Responses API takes 8000 to 48000 Hz/)
})

test('a video is uploaded once (Files API, user_data, a day), referenced for the API to read, with the video_read tool added', async () => {
  const calls: Call[] = []
  const video = '"\\u{0}\\u{1}MP4 clip"'
  const fetch = api([response([...reads('file-up1'), say('red, then blue')]), response([say('APPLE')]), response([say('OCEAN')])], calls)
  const out = await lines(`agent A { model: "openai:gpt-6.3-astra" }
fn main() {
  let clip = ${video}.bytes()
  print(A([video(clip, "video/mp4"), text("colours?")]))
  print(A("which word came first?"))
  print(A("and last?"))
}
`, { models: models(fetch, 'sk-video') })
  assert.deepEqual(out, ['red, then blue', 'APPLE', 'OCEAN'])
  // one upload for three model calls
  const ups = uploads(calls)
  assert.equal(ups.length, 1)
  assert.equal(ups[0].url, 'https://api.openai.com/v1/files')
  assert.equal(ups[0].headers.authorization, 'Bearer sk-video')
  const boundary = /^multipart\/form-data; boundary=(tin-video-[0-9a-f]{32})$/.exec(ups[0].headers['content-type'])![1]
  for (const [name, value] of [['purpose', 'user_data'], ['expires_after[anchor]', 'created_at'], ['expires_after[seconds]', '86400']]) {
    assert.ok(ups[0].raw.includes(`--${boundary}\r\nContent-Disposition: form-data; name="${name}"\r\n\r\n${value}\r\n`), name)
  }
  assert.ok(ups[0].raw.includes(`Content-Disposition: form-data; name="file"; filename="video.mp4"\r\nContent-Type: video/mp4\r\n\r\n\u0000\u0001MP4 clip\r\n--${boundary}--\r\n`))
  const [first, second, third] = responses(calls)
  const ref = { type: 'input_video_reference', execution: 'server', file_id: 'file-up1' }
  assert.deepEqual(first.body.input, [{ role: 'user', content: [ref, { type: 'input_text', text: 'colours?' }] }])
  assert.deepEqual(first.body.tools, [{ type: 'video_read', execution: 'server' }])
  // the API's own reads (frames inline) are not sent back; its answer is
  assert.deepEqual(second.body.input.slice(1), [
    { type: 'message', role: 'assistant', content: [{ type: 'output_text', text: 'red, then blue', annotations: [] }] },
    { role: 'user', content: [{ type: 'input_text', text: 'which word came first?' }] },
  ])
  assert.deepEqual(second.body.input[0].content[0], ref)
  assert.ok(!JSON.stringify(second.body).includes('FRAME'))
  // the next question: the same reference and tool, still no upload
  assert.deepEqual(third.body.input[0].content[0], ref)
  assert.deepEqual(third.body.tools, [{ type: 'video_read', execution: 'server' }])
})

test('a video beside tools the program runs is refused before any upload (the API answers 400 to it)', async () => {
  const calls: Call[] = []
  const r = await runTin(`/// Add two integers.
tool fn add(a: int, b: int): int => a + b
agent A {
  model: "openai:gpt-6.3-astra"
  tools: [add]
}
fn main() { print(A([video("v".bytes(), "video/mp4"), text("what is it?")])) }
`, { models: models(api([response([say('x')])], calls), 'sk-tools') })
  assert.match(r.error!, /the OpenAI Responses API reads a video with its own tool and takes no tools of the program beside it \(this request has add\): ask about the video with an agent that has no tools/)
  assert.equal(calls.length, 0)
  // a typed reply without output: json goes through the answer tool: the message says what to use
  const typed = await runTin(`type Seen = { word: string }\nagent A { model: "openai:gpt-6.3-astra" }\nfn main() {\n  let s: Seen = A.ask([videoFile("file-1"), text("which word?")])\n  print(s.word)\n}\n`, { models: models(api([response([say('x')])], []), 'sk-tools') })
  assert.match(typed.error!, /\(this request has answer\): ask about the video with an agent that has no tools; a typed reply needs output: json there/)
})

test('the process remembers uploads across conversations; the same clip twice in one question is one upload', async () => {
  const calls: Call[] = []
  const fetch = api([response([say('one')]), response([say('two')])], calls)
  const out = await lines(`agent A { model: "openai:gpt-6.3-astra" }
agent B { model: "openai:gpt-6.3-astra" }
fn main() {
  let clip = "same clip".bytes()
  print(A([video(clip, "video/mp4"), video(clip, "video/mp4"), text("same?")]))
  print(B([video(clip, "video/mp4"), text("again")]))
}
`, { models: models(fetch, 'sk-twice') })
  assert.deepEqual(out, ['one', 'two'])
  assert.equal(uploads(calls).length, 1)
  for (const r of responses(calls)) for (const p of r.body.input[0].content.slice(0, -1)) assert.equal(p.file_id, 'file-up1')
})

test('videoFile(id) is referenced as it is, with no upload; videoUrl is refused with the fix', async () => {
  const calls: Call[] = []
  const out = await lines(`agent A { model: "openai:gpt-6.3-astra" }\nfn main() { print(A([videoFile("file-mine"), text("what happens?")])) }\n`, { models: models(api([response([say('a rally')])], calls), 'sk-file') })
  assert.deepEqual(out, ['a rally'])
  assert.equal(uploads(calls).length, 0)
  assert.deepEqual(responses(calls)[0].body.input[0].content[0], { type: 'input_video_reference', execution: 'server', file_id: 'file-mine' })
  assert.deepEqual(responses(calls)[0].body.tools, [{ type: 'video_read', execution: 'server' }])
  const url = await runTin(`agent A { model: "openai:gpt-6.3-astra" }\nfn main() { print(A([videoUrl("https://e.x/c.mp4"), text("what happens?")])) }\n`, { models: models(api([response([say('x')])], []), 'sk-file') })
  assert.match(url.error!, /the OpenAI Responses API takes no video URL: download the clip and pass video\(bytes, "video\/mp4"\), or upload it yourself and pass videoFile\(id\)/)
  const other = await runTin(`agent A { model: "openai:gpt-6.3-astra" }\nfn main() { print(A([searchResult("s", "t", ["x"]), text("q")])) }\n`, { models: models(api([response([say('x')])], []), 'sk-file') })
  assert.match(other.error!, /takes image, document, audio and video parts, not a search result part/)
})

test('an earlier upload that no longer opens is uploaded again and the request sent once more, before any text shows', async () => {
  const calls: Call[] = []
  const clip = Buffer.from('old clip').toString('base64')
  const fetch = api([response([...reads('file-gone', false), say('I cannot open the video.')]), response([...reads('file-up1'), say('blue')])], calls)
  const req = { model: 'gpt-6.3-astra', system: '', tools: [], maxTokens: 0, uploads: { [key(clip)]: 'file-gone' }, messages: [{ role: 'user', content: [{ type: 'part', block: { type: 'video', source: { type: 'base64', media_type: 'video/mp4', data: clip } } }, { type: 'text', text: 'colour?' }] }] }
  let shown = ''
  const r = await responsesChat({ apiKey: 'sk-stale', fetch })({ ...(req as any), onText: (t: string) => (shown += t) })
  assert.equal(shown, 'blue')
  assert.deepEqual(r.content, [{ type: 'text', text: 'blue' }])
  assert.deepEqual(calls.map((c) => c.url.split('/').pop()), ['responses', 'files', 'responses'])
  assert.equal(responses(calls)[0].body.input[0].content[0].file_id, 'file-gone')
  assert.equal(responses(calls)[1].body.input[0].content[0].file_id, 'file-up1')
  // the reply names the upload it used, so the next turn sends the new one
  assert.deepEqual((r as any).raw.uploads, { [key(clip)]: 'file-up1' })
  assert.deepEqual((r as any).raw.responses.map((i: any) => i.type), ['message'])
  // a file id of the program's own is never uploaded again: what the model said stands
  const mine: Call[] = []
  const own = await responsesChat({ apiKey: 'sk-stale', fetch: api([response([...reads('file-mine', false), say('I cannot open it.')])], mine) })({ ...req, uploads: undefined, messages: [{ role: 'user', content: [{ type: 'part', block: { type: 'video', source: { type: 'file', file_id: 'file-mine' } } }] }] } as any)
  assert.deepEqual(own.content, [{ type: 'text', text: 'I cannot open it.' }])
  assert.equal(mine.length, 1)
})

test('a recorded video question replays with no network at all; the tape holds no frames and no video bytes', async () => {
  const src = `agent A { model: "openai:gpt-6.3-astra" }\nfn main() { print(A([video("secret clip bytes".bytes(), "video/mp4"), text("colour?")])) }\n`
  const tape = emptyTape()
  const calls: Call[] = []
  assert.deepEqual(await lines(src, { models: models(api([response([...reads('file-up1'), say('blue')])], calls), 'sk-tape'), record: tape }), ['blue'])
  assert.equal(uploads(calls).length, 1)
  const text = JSON.stringify(tape)
  assert.ok(!text.includes('FRAME') && !text.includes(Buffer.from('secret clip bytes').toString('base64')) && !text.includes('sk-tape'))
  const offline = (async () => {
    throw new Error('replay made a network call')
  }) as any
  assert.deepEqual(await lines(src, { models: models(offline, 'sk-tape'), replay: tape }), ['blue'])
})

test('upload failures say what happened: a refused key, a server that gives no id', async () => {
  const refused = (async (url: string) => (url.endsWith('/files') ? new Response('{"error":{"message":"Incorrect API key"}}', { status: 401 }) : new Response('', { status: 500 }))) as any
  const r = await runTin(`agent A { model: "openai:gpt-6.3-astra" }\nfn main() { print(A([video("v".bytes(), "video/mp4"), text("q")])) }\n`, { models: models(refused, 'sk-bad') })
  assert.match(r.error!, /openai refused the video upload \(401\): Incorrect API key — check your API key/)
  const noId = (async () => new Response('{"object":"file"}', { status: 200 })) as any
  const n = await runTin(`agent A { model: "openai:gpt-6.3-astra" }\nfn main() { print(A([video("w".bytes(), "video/quicktime"), text("q")])) }\n`, { models: models(noId, 'sk-noid') })
  assert.match(n.error!, /openai gave no file id for the uploaded video/)
})

test('Chat Completions refuses raw PCM and a video file id, naming the Responses API', async () => {
  const chat = (fetch: any) => nodeModels((n) => ({ OPENAI_API_KEY: 'k', OPENAI_API: 'chat' } as Record<string, string>)[n], { fetch })
  const never = (async () => new Response('data: [DONE]\n\n', { status: 200 })) as any
  const pcm = await runTin(`agent A { model: "openai:gpt-audio" }\nfn main() { print(A([audio(bytesOf([1, 0]), "audio/pcm;rate=24000"), text("q")])) }\n`, { models: chat(never) })
  assert.match(pcm.error!, /takes wav or mp3 audio, not raw PCM: wrap the samples in a WAV, or ask openai:gpt-6.3-astra/)
  const file = await runTin(`agent A { model: "openai:gpt-audio" }\nfn main() { print(A([videoFile("file-1"), text("q")])) }\n`, { models: chat(never) })
  assert.match(file.error!, /a video \(file\) part needs openai:gpt-6.3-astra \(the Responses API\)/)
})
