// LIVE OpenAI matrix: real calls to api.openai.com, opt-in (they cost money).
//
//   TIN_LIVE_OPENAI=1 OPENAI_API_KEY=… node --test tests/openai-live.test.ts
//   TIN_LIVE_OPENAI_ONLY=<substring>   run only the cases whose name contains it
//
// Every case runs a Tin program and asserts the parameter's EFFECT, not just that the request went out.
// Token usage of every call is appended to TIN_LIVE_LOG (default /tmp/tin-openai-live.jsonl) so the
// spend can be added up. Cases the API refuses are asserted as refusals (the error Tin shows), so the
// table of what each model takes stays true.

import { test } from 'node:test'
import assert from 'node:assert/strict'
import { appendFileSync } from 'node:fs'
import { createRequire } from 'node:module'
const require = createRequire(import.meta.url)
import { nodeModels } from '../src/providers.ts'
import { lines, runTin } from './helpers.ts'

const live = process.env.TIN_LIVE_OPENAI === '1' && !!process.env.OPENAI_API_KEY
const only = process.env.TIN_LIVE_OPENAI_ONLY
const log = process.env.TIN_LIVE_LOG || '/tmp/tin-openai-live.jsonl'
const NANO = process.env.TIN_LIVE_OPENAI_MODEL || 'gpt-5.4-nano'

/** fetch that records the request body and each response's usage (from the final SSE event) */
function recording(name: string, bodies: any[] = []): typeof fetch {
  return (async (url: string, init: any) => {
    const body = init?.body ? JSON.parse(init.body) : undefined
    bodies.push(body)
    const res = await fetch(url, init)
    const entry = (usage: unknown) => appendFileSync(log, JSON.stringify({ at: new Date().toISOString(), case: name, model: body?.model, status: res.status, usage }) + '\n')
    if (!res.ok || !res.body) {
      entry(null)
      return res
    }
    // pass the stream through, and log the usage of the final event as it goes by (the provider stops reading there)
    let text = ''
    let logged = false
    const dec = new TextDecoder()
    const watch = new TransformStream<Uint8Array, Uint8Array>({
      transform(chunk, c) {
        c.enqueue(chunk)
        if (logged) return
        text += dec.decode(chunk, { stream: true })
        const m = /data: (\{"type":"response\.(?:completed|incomplete)".*)\n/.exec(text)
        if (m) {
          logged = true
          try { entry(JSON.parse(m[1]).response?.usage ?? null) } catch { entry(null) }
        }
      },
    })
    return new Response(res.body.pipeThrough(watch), { status: res.status, statusText: res.statusText, headers: res.headers })
  }) as any
}

const models = (name: string, bodies?: any[]) => nodeModels((n) => process.env[n], { fetch: recording(name, bodies) })

function liveTest(name: string, fn: () => Promise<void>) {
  const skip = !live ? 'set TIN_LIVE_OPENAI=1 and OPENAI_API_KEY (costs money)' : only && !name.includes(only) ? 'not selected' : false
  test(`live openai: ${name}`, { skip, timeout: 180_000 }, fn)
}

const agent = (opts: string, body: string, decls = '') => `${decls}\nagent A {\n  model: "openai:${NANO}"\n${opts}\n}\nfn main() {\n${body}\n}\n`

liveTest('text streams in chunks and instructions steer the reply', async () => {
  const out = await lines(agent('  system: "Answer in UPPERCASE letters only."\n  on text(chunk) => write("|")', '  let r = A("name one primary colour, one word")\n  print("")\n  print(r)\n  print(A.lastReply().stopReason)'), { models: models('stream+instructions') })
  assert.ok(out[0].length >= 1, 'at least one streamed chunk')
  assert.equal(out[1], out[1].toUpperCase())
  assert.equal(out[2], 'completed')
})

liveTest('tokenBudget cuts the reply off (stop max_tokens, API reason max_output_tokens)', async () => {
  const out = await lines(agent('  tokenBudget: 20\n  effort: low', '  print(A.try("write a 300 word story about tin"))\n  print(A.lastReply().stop)\n  print(A.lastReply().stopReason)'), { models: models('maxTokens') })
  assert.equal(out.at(-2), 'max_tokens')
  assert.equal(out.at(-1), 'max_output_tokens')
})

liveTest('effort none/low/high is sent and reasoning tokens follow it', async () => {
  const counts: Record<string, number> = {}
  for (const e of ['none', 'low', 'high']) {
    const bodies: any[] = []
    const out = await lines(agent(`  effort: ${e}`, '  print(A("Is 9973 prime? Answer yes or no only."))\n  print(A.lastReply().usage.thinking)'), { models: models(`effort ${e}`, bodies) })
    assert.deepEqual(bodies[0].reasoning, { effort: e })
    assert.match(out[0].toLowerCase(), /yes/)
    counts[e] = Number(out[1])
  }
  assert.equal(counts.none, 0)
  assert.ok(counts.high > counts.low, `high (${counts.high}) thinks more than low (${counts.low})`)
})

liveTest('reasoningSummary returns the summary in lastReply().extra', async () => {
  const bodies: any[] = []
  const out = await lines(agent('  effort: high\n  reasoningSummary: detailed', '  print(A("How many prime numbers are there below 150? Think it through, then give the number only."))\n  print(A.lastReply().usage.thinking)\n  print(A.lastReply().extra.field("reasoning_summary").items().len)'), { models: models('reasoningSummary', bodies) })
  assert.deepEqual(bodies[0].reasoning, { effort: 'high', summary: 'detailed' })
  assert.equal(out[0].trim(), '35')
  assert.ok(Number(out[1]) > 0, 'it reasoned')
  assert.ok(Number(out[2]) >= 1, 'at least one summary part')
})

liveTest('verbosity low gives a shorter answer than high', async () => {
  const len: Record<string, number> = {}
  for (const v of ['low', 'high']) {
    const out = await lines(agent(`  verbosity: ${v}\n  effort: low`, '  print(A("Explain what a compiler does.").len)'), { models: models(`verbosity ${v}`) })
    len[v] = Number(out[0])
  }
  assert.ok(len.high > len.low * 1.5, `high ${len.high} vs low ${len.low}`)
})

liveTest('temperature on a reasoning model: the API refusal is the error Tin shows', async () => {
  const r = await runTin(agent('  temperature: 0.2', '  print(A("hi"))'), { models: models('temperature') })
  if (r.error) assert.match(r.error, /temperature/i)
  else assert.ok(r.out.length > 0)
  appendFileSync(log, JSON.stringify({ case: 'temperature-result', refused: !!r.error, error: r.error?.slice(0, 300) }) + '\n')
})

const tools = `/// Add two integers.\ntool fn add(a: int, b: int): int => a + b\n/// Multiply two integers.\ntool fn mul(a: int, b: int): int => a * b\n`

liveTest('function tools: a tool turn round-trips (encrypted reasoning items, store: false)', async () => {
  const bodies: any[] = []
  const out = await lines(agent('  tools: [add, mul]\n  effort: medium', '  print(A("Use the tools: what is (17 + 25) * 3? Reply with the number only."))', tools), { models: models('tools roundtrip', bodies) })
  assert.match(out.at(-1)!, /126/)
  assert.ok(bodies.length >= 2, 'a second call after the tool results')
  assert.equal(bodies[1].store, false)
  assert.ok(bodies[1].input.some((i: any) => i.type === 'reasoning' && typeof i.encrypted_content === 'string'), 'reasoning item sent back')
  assert.ok(bodies[1].input.some((i: any) => i.type === 'function_call_output'))
})

liveTest('parallel tool calls in one turn, and parallelTools: false', async () => {
  const bodies: any[] = []
  await lines(agent('  tools: [add, mul]\n  effort: low', '  print(A("Call add(2,3) and mul(4,5) at the same time, then give both results."))', tools), { models: models('parallel', bodies) })
  const calls = bodies[1]?.input.filter((i: any) => i.type === 'function_call') ?? []
  assert.ok(calls.length >= 2, `two calls in the first turn (got ${calls.length})`)
  const off: any[] = []
  await lines(agent('  tools: [add, mul]\n  effort: low\n  parallelTools: false', '  print(A("Call add(2,3) and mul(4,5), then give both results."))', tools), { models: models('parallel off', off) })
  assert.equal(off[0].parallel_tool_calls, false)
  const first = off[1]?.input.filter((i: any) => i.type === 'function_call') ?? []
  assert.ok(first.length <= 1, 'one call per turn')
})

liveTest('toolChoice: any forces a call, none forbids it, a name picks it', async () => {
  const forced: any[] = []
  await lines(agent('  tools: [add, mul]\n  effort: low\n  toolChoice: mul', '  print(A("say hello"))', tools), { models: models('toolChoice name', forced) })
  assert.deepEqual(forced[0].tool_choice, { type: 'function', name: 'mul' })
  assert.ok(forced[1].input.some((i: any) => i.type === 'function_call' && i.name === 'mul'))
  const none: any[] = []
  await lines(agent('  tools: [add, mul]\n  effort: low\n  toolChoice: none', '  print(A("what is 2+3? use add"))', tools), { models: models('toolChoice none', none) })
  assert.equal(none.length, 1, 'no tool call, so no second request')
  const any: any[] = []
  await lines(agent('  tools: [add, mul]\n  effort: low\n  toolChoice: any', '  print(A("hello"))', tools), { models: models('toolChoice any', any) })
  assert.equal(any[0].tool_choice, 'required')
  assert.ok(any.length >= 2, 'a tool was called')
})

liveTest('output: json — a typed reply through structured outputs', async () => {
  const out = await lines(agent('  output: json\n  effort: low', '  let c: City = A.ask("The capital of Japan and its population (an integer)")\n  print(c.name)\n  print(c.population > 1000000)', 'type City = { name: string, population: int }\n'), { models: models('output json') })
  assert.match(out[0], /Tokyo/)
  assert.equal(out[1], 'true')
})

liveTest('typed reply with the answer tool (the default) works too', async () => {
  const out = await lines(agent('  effort: low', '  let n: int = A.ask("How many legs does a spider have?")\n  print(n)'), { models: models('answer tool') })
  assert.equal(out[0], '8')
})

liveTest('save and restore carry the conversation (reasoning items included)', async () => {
  const out = await lines(agent('  effort: low', '  print(A("Remember the word: zinc. Reply ok."))\n  let s = A.save()\n  let B = A.fresh()\n  match B.restore(s) {\n    Ok(_) => print(B("Which word did I ask you to remember? One word."))\n    Err(e) => print("restore failed {e}")\n  }'), { models: models('save/restore') })
  assert.match(out.at(-1)!.toLowerCase(), /zinc/)
})

liveTest('an unknown model is a clear error', async () => {
  const r = await runTin(`agent A { model: "openai-responses:gpt-does-not-exist" }\nfn main() { print(A("hi")) }\n`, { models: models('unknown model') })
  assert.ok(r.error, 'fails')
  assert.match(r.error!, /gpt-does-not-exist|not found|does not exist/i)
})

const MINI = process.env.TIN_LIVE_OPENAI_MINI || 'gpt-5.4-mini'
const mini = (opts: string, body: string, decls = '') => agent(opts, body, decls).replace(`openai:${NANO}`, `openai:${MINI}`)

liveTest('serverTools.webSearch: the model searches and cites (url_citation → lastReply().citations)', async () => {
  const bodies: any[] = []
  const out = await lines(mini('  effort: low\n  serverTools: { webSearch: {} }', '  print(A("Search the web: what is the latest stable Node.js major version? One line, cite your source."))\n  print(A.lastReply().citations.items().len)'), { models: models('webSearch', bodies) })
  assert.deepEqual(bodies[0].tools, [{ type: 'web_search' }])
  assert.ok(Number(out.at(-1)) >= 1, 'at least one citation')
})

liveTest('serverTools.codeExecution: code_interpreter computes the answer', async () => {
  const out = await lines(mini('  effort: low\n  serverTools: { codeExecution: {} }', '  print(A("Use Python to compute the sum of the squares of 1..1000. Reply with the number only."))'), { models: models('codeExecution') })
  assert.match(out.at(-1)!.replace(/[,\s]/g, ''), /333833500/)
})

liveTest('serverTools.imageGeneration: an image comes back (lastReply().extra.images, PNG base64)', async () => {
  const out = await lines(mini('  effort: low\n  serverTools: { imageGeneration: { quality: "low", size: "1024x1024" } }', '  print(A("Generate an image of a small tin robot waving. Then say done."))\n  let imgs = A.lastReply().extra.field("images").items()\n  print(imgs.len)\n  print(if imgs.len > 0 { imgs[0].asStr().or("").slice(0, 8) } else { "" })'), { models: models('imageGeneration') })
  assert.ok(Number(out.at(-2)) >= 1, 'one image')
  assert.equal(out.at(-1), 'iVBORw0K') // a PNG, base64
})

liveTest('serverTools.fileSearch: answers from a vector store', async () => {
  const key = process.env.OPENAI_API_KEY!
  const H = { authorization: `Bearer ${key}` }
  const form = new FormData()
  form.append('purpose', 'assistants')
  form.append('file', new Blob(['Tin facts. The mascot of the Tin language is a tin can named Clank, born on 2026-11-19.\n'], { type: 'text/plain' }), 'tin-facts.txt')
  const file = await (await fetch('https://api.openai.com/v1/files', { method: 'POST', headers: H, body: form })).json()
  const vs = await (await fetch('https://api.openai.com/v1/vector_stores', { method: 'POST', headers: { ...H, 'content-type': 'application/json' }, body: JSON.stringify({ name: 'tin-live-test', file_ids: [file.id] }) })).json()
  try {
    for (let i = 0; i < 60; i++) {
      const s = await (await fetch(`https://api.openai.com/v1/vector_stores/${vs.id}`, { headers: H })).json()
      if (s.file_counts?.completed >= 1) break
      await new Promise((r) => setTimeout(r, 1000))
    }
    const bodies: any[] = []
    const out = await lines(mini(`  effort: low\n  serverTools: { fileSearch: { vectorStores: ["${vs.id}"], maxResults: 2 } }`, '  print(A("Use file search: what is the name of the Tin mascot? One word."))'), { models: models('fileSearch', bodies) })
    assert.deepEqual(bodies[0].tools, [{ type: 'file_search', vector_store_ids: [vs.id], max_num_results: 2 }])
    assert.match(out.at(-1)!, /Clank/)
  } finally {
    await fetch(`https://api.openai.com/v1/vector_stores/${vs.id}`, { method: 'DELETE', headers: H })
    await fetch(`https://api.openai.com/v1/files/${file.id}`, { method: 'DELETE', headers: H })
  }
})

/** a solid-colour PNG (w×h, RGB), built here so the test needs no files */
function png(w: number, h: number, rgb: [number, number, number]): Uint8Array {
  const { deflateSync, crc32 } = require('node:zlib') as typeof import('node:zlib')
  const chunk = (type: string, data: Buffer) => {
    const len = Buffer.alloc(4); len.writeUInt32BE(data.length)
    const td = Buffer.concat([Buffer.from(type), data])
    const crc = Buffer.alloc(4); crc.writeUInt32BE(crc32(td) >>> 0)
    return Buffer.concat([len, td, crc])
  }
  const ihdr = Buffer.alloc(13); ihdr.writeUInt32BE(w, 0); ihdr.writeUInt32BE(h, 4); ihdr[8] = 8; ihdr[9] = 2
  const raw = Buffer.alloc((w * 3 + 1) * h)
  for (let y = 0; y < h; y++) for (let x = 0; x < w; x++) raw.set(rgb, y * (w * 3 + 1) + 1 + x * 3)
  return Buffer.concat([Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]), chunk('IHDR', ihdr), chunk('IDAT', deflateSync(raw)), chunk('IEND', Buffer.alloc(0))])
}

liveTest('image input: the model sees a Tin image() part', async () => {
  const bytes = [...png(32, 32, [220, 20, 20])].join(', ')
  const out = await lines(agent('  effort: low', `  print(A([text("What colour is this square? One word."), image(bytesOf([${bytes}]), "image/png")]))`), { models: models('image input') })
  assert.match(out.at(-1)!.toLowerCase(), /red/)
})
