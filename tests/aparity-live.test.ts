// The live Anthropic cases (tests/live/2x-anthropic-*.tin, `npm run test:live -- --target anthropic`) replayed
// offline from the tapes of their live runs on claude-haiku-5-5 (2026-11-16): model calls and every http()
// exchange std/anthropic made (Files, Batches, count_tokens, models) come back from the tape, nothing goes out.

import { test } from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { compile } from '../src/compiler.ts'
import { bundle } from '../src/modules.ts'
import { instantiate } from '../src/runtime.ts'

const root = new URL('..', import.meta.url).pathname
const MODEL = 'anthropic:claude-haiku-5-5'

for (const name of ['20-anthropic-api', '22-anthropic-server-tools', '23-anthropic-options', '24-anthropic-files-in-messages', '25-anthropic-request-fields', '26-anthropic-more-fields']) {
  test(`replay ${name}: every check passes with no network`, async () => {
    const file = join(root, 'tests/live', name + '.tin')
    const src = readFileSync(file, 'utf8').replaceAll('$MODEL2', MODEL).replaceAll('$MODEL', MODEL)
    const joined = bundle(file, src)
    const { wasm } = compile(joined.src, name + '.tin', { segments: joined.segments })
    let out = ''
    const offline = (async () => { throw new Error('the network was reached during replay') }) as any
    const env = (k: string) => (k === 'ANTHROPIC_API_KEY' ? 'replay-no-key' : '')
    const p = await instantiate(wasm, { write: (s) => (out += s), env, fetch: offline, models: () => { throw new Error('replay reached for a live model') }, replay: JSON.parse(readFileSync(join(root, 'tests/tapes', `aparity-live-${name}.json`), 'utf8')) } as any)
    await p.run()
    const rows = out.split('\n').filter((l) => /^(ok|not ok) /.test(l))
    assert.ok(rows.length >= 2, out)
    assert.deepEqual(rows.filter((l) => !l.startsWith('ok ')), [], out)
  })
}

test('http() is taped: --record keeps status, headers (no account ids or cookies) and body; --replay sends nothing', async () => {
  const src = `fn main() {\n  let r = http("GET", "https://api.example.com/v1/x", [("x-api-key", "secret-key-never-taped")], "".bytes()).unwrap()\n  print("{r.status} {r.headers.getOr("request-id", "?")} {r.text().unwrap()}")\n  match http("GET", "https://down.example.com/", [], "".bytes()) {\n    Ok(_) => print("up"),\n    Err(e) => print("down"),\n  }\n}\n`
  const { wasm } = compile(src, 'h.tin')
  const tape = { version: 1, model: [], fetch: [], input: [], random: [] } as any
  const live = (async (url: string) => {
    if (url.includes('down')) throw new TypeError('fetch failed')
    return new Response('{"ok":true}', { status: 201, headers: { 'request-id': 'req_1', 'anthropic-organization-id': 'org-1', 'anthropic-workspace-id': 'wrkspc-1', 'openai-organization': 'org-2', 'openai-project': 'proj-1', 'set-cookie': 'a=b' } })
  }) as any
  let a = ''
  await (await instantiate(wasm, { write: (s) => (a += s), fetch: live, record: tape } as any)).run()
  const kept = JSON.stringify(tape)
  assert.doesNotMatch(kept, /secret-key-never-taped|org-1|org-2|wrkspc-1|proj-1|workspace-id|set-cookie/)
  let b = ''
  const offline = (async () => { throw new Error('network during replay') }) as any
  await (await instantiate(wasm, { write: (s) => (b += s), fetch: offline, replay: JSON.parse(kept) } as any)).run()
  assert.equal(a, '201 req_1 {"ok":true}\ndown\n')
  assert.equal(b, a)
})

test('anthropic: through the SDK, a question with parts and no options goes via the Tin provider (blocks intact)', async () => {
  const { nodeModels } = await import('../src/providers.ts')
  const bodies: any[] = []
  const ev = [
    { type: 'message_start', message: { id: 'm', type: 'message', role: 'assistant', model: 'claude-haiku-5-5', content: [], stop_reason: null, usage: { input_tokens: 5, output_tokens: 0 } } },
    { type: 'content_block_start', index: 0, content_block: { type: 'text', text: '' } },
    { type: 'content_block_delta', index: 0, delta: { type: 'text_delta', text: 'PERIWINKLE' } },
    { type: 'content_block_stop', index: 0 },
    { type: 'message_delta', delta: { stop_reason: 'end_turn' }, usage: { output_tokens: 3 } },
    { type: 'message_stop' },
  ]
  const fetch = (async (_u: string, init: any) => {
    bodies.push(JSON.parse(init.body))
    const bytes = new TextEncoder().encode(ev.map((e) => `event: ${e.type}\ndata: ${JSON.stringify(e)}\n\n`).join(''))
    return new Response(bytes, { status: 200, headers: { 'content-type': 'text/event-stream' } })
  }) as any
  const src = `agent A { model: "anthropic:claude-haiku-5-5" }\nfn main() { print(A([documentFile("file_1"), containerUpload("file_2"), text("q")])) }\n`
  let out = ''
  await (await instantiate(compile(src, 'p.tin').wasm, { write: (s) => (out += s), models: nodeModels((k) => ({ ANTHROPIC_API_KEY: 'k' } as any)[k], { fetch }) } as any)).run()
  assert.equal(out, 'PERIWINKLE\n')
  assert.deepEqual(bodies[0].messages[0].content.slice(0, 2).map((b: any) => b.type), ['document', 'container_upload'])
})
