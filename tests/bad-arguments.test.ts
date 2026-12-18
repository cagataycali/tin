// A tool call whose arguments are not JSON (common with small and local models) is answered with an error the model
// can act on: the question goes on, the tool does not run, and the conversation stays well formed. (The Anthropic SDK
// path fails the request instead: tests/unfinished-reply.test.ts.) Scripted fetch and a local server only.

import { test } from 'node:test'
import assert from 'node:assert/strict'
import { spawn, spawnSync } from 'node:child_process'
import { createServer } from 'node:http'
import { existsSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { homedir, tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { openaiChat } from '../src/openai-provider.ts'
import { responsesChat } from '../src/openai-responses.ts'
import { ollamaChat } from '../src/ollama-provider.ts'
import { llamaApiChat } from '../src/llamaapi-provider.ts'
import { bedrockChat } from '../src/bedrock-provider.ts'
import { fetchChat } from '../src/fetch-provider.ts'
import { languageModelChat } from '../src/vercel-provider.ts'
import { encodeMessage } from '../src/event-stream.ts'
import { emptyTape } from '../src/tape.ts'
import type { Block, Chat, ChatRequest, ModelResolver } from '../src/models.ts'
import { lines } from './helpers.ts'

const BAD = '{"count": 3, oops}'
const ask: ChatRequest = { model: 'm', system: '', messages: [{ role: 'user', content: [{ type: 'text', text: 'purge' }] }], tools: [{ name: 'purge', description: 'Delete files.', schema: { type: 'object', properties: { count: { type: 'integer' } } } }], maxTokens: 10 }
const answers = (body: string | Uint8Array, type = 'text/event-stream') => (async () => new Response(body as BodyInit, { status: 200, headers: { 'content-type': type } })) as unknown as typeof fetch
const events = (list: any[]) => list.map((e) => `${e.type && !e.choices ? `event: ${e.type}\n` : ''}data: ${JSON.stringify(e)}\n\n`).join('')
const sse = (list: any[]) => answers(events(list))

const openaiStream = (args: string, finish = 'tool_calls') => [
  { choices: [{ index: 0, delta: { tool_calls: [{ index: 0, id: 'c1', type: 'function', function: { name: 'purge', arguments: args } }] } }] },
  { choices: [{ index: 0, delta: {}, finish_reason: finish }] },
]
const frame = (type: string, payload: unknown) => encodeMessage({ ':event-type': type, ':content-type': 'application/json', ':message-type': 'event' }, JSON.stringify(payload))
const bedrock = Buffer.concat([
  frame('messageStart', { role: 'assistant' }),
  frame('contentBlockStart', { contentBlockIndex: 0, start: { toolUse: { toolUseId: 'c1', name: 'purge' } } }),
  frame('contentBlockDelta', { contentBlockIndex: 0, delta: { toolUse: { input: BAD } } }),
  frame('contentBlockStop', { contentBlockIndex: 0 }),
  frame('messageStop', { stopReason: 'tool_use' }),
  frame('metadata', { usage: { inputTokens: 1, outputTokens: 1 } }),
])
const anthropic = (stop = 'tool_use') => sse([
  { type: 'message_start', message: { id: 'msg_1', type: 'message', role: 'assistant', content: [], model: 'claude-haiku-5-5', stop_reason: null, stop_sequence: null, usage: { input_tokens: 5, output_tokens: 0 } } },
  { type: 'content_block_start', index: 0, content_block: { type: 'thinking', thinking: '', signature: '' } },
  { type: 'content_block_delta', index: 0, delta: { type: 'thinking_delta', thinking: 'hm' } },
  { type: 'content_block_delta', index: 0, delta: { type: 'signature_delta', signature: 'c2ln' } },
  { type: 'content_block_stop', index: 0 },
  { type: 'content_block_start', index: 1, content_block: { type: 'tool_use', id: 'c1', name: 'purge', input: {} } },
  { type: 'content_block_delta', index: 1, delta: { type: 'input_json_delta', partial_json: BAD } },
  { type: 'content_block_stop', index: 1 },
  { type: 'message_delta', delta: { stop_reason: stop }, usage: { output_tokens: 7 } },
  { type: 'message_stop' },
])
const tinAnthropic = (stop?: string) => fetchChat({ apiKey: 'sk-test', baseUrl: 'http://127.0.0.1:9', browser: false, fetch: anthropic(stop), retries: 0 } as any)

const cases: [string, Chat][] = [
  ['openai', openaiChat({ apiKey: 'k', fetch: sse(openaiStream(BAD)) })],
  ['openai, a reply that was not streamed', openaiChat({ apiKey: 'k', fetch: answers(JSON.stringify({ choices: [{ message: { tool_calls: [{ id: 'c1', type: 'function', function: { name: 'purge', arguments: BAD } }] }, finish_reason: 'tool_calls' }] }), 'application/json') })],
  ['openai-responses', responsesChat({ apiKey: 'k', fetch: sse([{ type: 'response.completed', response: { status: 'completed', output: [{ type: 'function_call', call_id: 'c1', name: 'purge', arguments: BAD }] } }]) })],
  ['ollama', ollamaChat({ fetch: answers([{ message: { role: 'assistant', content: '', tool_calls: [{ id: 'c1', function: { name: 'purge', arguments: BAD } }] }, done: false }, { message: { role: 'assistant', content: '' }, done: true, done_reason: 'stop' }].map((e) => JSON.stringify(e) + '\n').join(''), 'application/x-ndjson') })],
  ['llamaapi', llamaApiChat({ apiKey: 'k', fetch: sse([{ event: { event_type: 'progress', delta: { type: 'tool_call', id: 'c1', function: { name: 'purge', arguments: BAD } } } }, { event: { event_type: 'complete', delta: { type: 'text', text: '' }, stop_reason: 'tool_calls' } }]) })],
  ['bedrock', bedrockChat({ apiKey: 'k', region: 'us-west-2', fetch: answers(bedrock, 'application/vnd.amazon.eventstream') })],
  ['anthropic (the provider written in Tin)', tinAnthropic()],
  ['AI SDK language model', languageModelChat({ modelId: 'm', doStream: async () => ({ stream: new ReadableStream({ start(c) { c.enqueue({ type: 'tool-call', toolCallId: 'c1', toolName: 'purge', input: BAD }); c.enqueue({ type: 'finish', finishReason: 'tool-calls' }); c.close() } }) }) } as any)],
]

for (const [name, chat] of cases) {
  test(`arguments that are not JSON come back as a marked call, not a failed request: ${name}`, async () => {
    const r = await chat(ask)
    assert.equal(r.stop, 'tool_use')
    assert.deepEqual(r.content.filter((b) => b.type === 'tool_use'), [{ type: 'tool_use', id: 'c1', name: 'purge', input: {}, invalid: true }])
    // what goes back to the API next time holds no broken JSON and no mark of ours
    const raw = JSON.stringify(r.raw ?? null)
    assert.doesNotMatch(raw, /oops|invalid/)
    if (name.startsWith('anthropic')) assert.match(raw, /"signature":"c2ln"/)
  })
}

test('a cut reply with half-written arguments is Cut, not bad arguments', async () => {
  for (const chat of [openaiChat({ apiKey: 'k', fetch: sse(openaiStream('{"cou', 'length')) }), tinAnthropic('max_tokens')]) {
    assert.equal((await chat(ask)).stop, 'max_tokens')
  }
})

const PURGE = `
/// Delete files.
tool fn purge(count: Option<int>): string {
  print("PURGED {count}")
  "purged {count}"
}
/// Delete the disk.
guarded tool fn wipe(disk: Option<string>): string => "wiped {disk}"
agent A { model: "x", tools: [purge, wipe], on toolResult(n, text, ok) => print("{n} {ok}: {text}") }`

/** Turn 1: calls with unreadable arguments. Turn 2: the call done properly. Turn 3: the results as text. */
function clumsy(first: Block[], second: Block[]) {
  const seen: ChatRequest[] = []
  const chat: Chat = (req) => {
    seen.push(structuredClone({ ...req, onText: undefined }))
    const content = seen.length === 1 ? first : seen.length === 2 ? second : [{ type: 'text' as const, text: 'done' }]
    return { content, stop: content.some((b) => b.type === 'tool_use') ? 'tool_use' : 'end', inputTokens: 1, outputTokens: 1 }
  }
  const models: ModelResolver = () => ({ chat, model: 'x' })
  return { seen, models }
}
const call = (id: string, name: string, input: unknown, invalid?: boolean): Block => ({ type: 'tool_use', id, name, input, ...(invalid ? { invalid } : {}) })
const WHY = (name: string) => `Error: the arguments for ${name} were not valid JSON, so the call did not run. Call it again with the arguments as one JSON object.`

test('the model is told, the tool does not run (nor is a person asked), and its next call works', async () => {
  const m = clumsy([call('c1', 'purge', {}, true), call('c2', 'wipe', {}, true)], [call('c3', 'purge', { count: 2 })])
  let asked = 0
  const record = emptyTape()
  const src = `${PURGE}\nfn main() { print(A("go")) }`
  const out = await lines(src, { models: m.models, approve: async () => (asked++, true), record })
  assert.equal(asked, 0)
  assert.deepEqual(out, [`purge false: ${WHY('purge')}`, `wipe false: ${WHY('wipe')}`, 'PURGED Some(2)', 'purge true: purged Some(2)', 'done'])
  const [, second] = m.seen
  assert.deepEqual(second.messages[1].content, [{ type: 'tool_use', id: 'c1', name: 'purge', input: {} }, { type: 'tool_use', id: 'c2', name: 'wipe', input: {} }])
  assert.deepEqual(second.messages[2].content, [{ type: 'tool_result', id: 'c1', text: WHY('purge'), isError: true }, { type: 'tool_result', id: 'c2', text: WHY('wipe'), isError: true }])
  // a tape replays the same
  assert.deepEqual(await lines(src, { replay: structuredClone(record), approve: async () => true }), out)
})

test('the same with no handlers (the short path), and for the answer tool of a typed reply', async () => {
  const short = clumsy([call('c1', 'purge', {}, true)], [call('c2', 'purge', { count: 1 })])
  assert.deepEqual(await lines(`${PURGE.replace(/, on toolResult.*\}$/m, ' }')}\nfn main() { print(A("go")) }`, { models: short.models }), ['PURGED Some(1)', 'done'])
  const typed = clumsy([call('c1', 'answer', {}, true)], [call('c2', 'answer', { value: [7] })])
  assert.deepEqual(await lines('agent B { model: "x" }\nfn main() { let xs: int[] = B("seven")\n print(xs) }', { models: typed.models }), ['[7]'])
  assert.deepEqual(typed.seen[1].messages[2].content, [{ type: 'tool_result', id: 'c1', text: WHY('answer'), isError: true }])
  // every field optional: an unreadable answer must not count as an empty one
  const loose = clumsy([call('c1', 'answer', {}, true)], [call('c2', 'answer', { note: 'real' })])
  assert.deepEqual(await lines('type T = { note: Option<string> }\nagent B { model: "x" }\nfn main() { let t: T = B("note")\n print(t.note) }', { models: loose.models }), ['Some("real")'])
})

const wasmtime = [join(homedir(), '.wasmtime/bin/wasmtime'), '/opt/homebrew/bin/wasmtime', '/usr/local/bin/wasmtime'].find((p) => existsSync(p))
const tin = join(fileURLToPath(new URL('..', import.meta.url)), 'bin/tin')

test('a WASI build answers the same way, and runs nothing of a cut reply', { skip: !wasmtime && 'needs wasmtime' }, async () => {
  const dir = mkdtempSync(join(tmpdir(), 'tin-badargs-'))
  const bodies: any[] = []
  const server = createServer((req, res) => {
    let data = ''
    req.on('data', (c) => (data += c))
    req.on('end', () => {
      const body = JSON.parse(data)
      bodies.push(body)
      const asked = JSON.stringify(body.messages)
      res.writeHead(200, { 'content-type': 'text/event-stream' })
      if (asked.includes('cut it')) return res.end(events(openaiStream('{}', 'length')) + 'data: [DONE]\n\n')
      if (body.messages.some((m: any) => m.role === 'tool')) return res.end(events([{ choices: [{ index: 0, delta: { content: 'done' } }] }, { choices: [{ index: 0, delta: {}, finish_reason: 'stop' }] }]) + 'data: [DONE]\n\n')
      res.end(events(openaiStream(BAD)) + 'data: [DONE]\n\n')
    })
  })
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', r))
  const port = (server.address() as { port: number }).port
  try {
    const file = join(dir, 'a.tin')
    writeFileSync(file, `${PURGE.replace('model: "x"', 'model: "openai:fake"')}
fn main() {
  print(A("go"))
  match A.fresh().try("cut it") { Ok(t) => print(t), Err(e) => print("{e}") }
}`)
    const wasm = join(dir, 'a.wasm')
    const built = spawnSync(tin, ['build', '--target', 'wasi', file, '-o', wasm], { encoding: 'utf8' })
    assert.equal(built.status, 0, built.stderr)
    const env = { OPENAI_BASE_URL: `http://127.0.0.1:${port}/v1`, OPENAI_API_KEY: 'test-key', OPENAI_API: 'chat' }
    const run = (cmd: string, args: string[], extra: Record<string, string> = {}) =>
      new Promise<{ out: string; err: string }>((resolve) => {
        const p = spawn(cmd, args, { env: { PATH: process.env.PATH, HOME: dir, ...extra }, stdio: ['ignore', 'pipe', 'pipe'] })
        let out = '', err = ''
        p.stdout.on('data', (d) => (out += d))
        p.stderr.on('data', (d) => (err += d))
        p.on('close', () => resolve({ out, err }))
      })
    const wasi = await run(wasmtime!, ['run', '-S', 'http', ...Object.entries(env).flatMap(([k, v]) => ['--env', `${k}=${v}`]), wasm])
    const wasiBodies = bodies.splice(0)
    const node = await run(tin, ['run', '--no-env-file', file], env)
    const want = [`purge false: ${WHY('purge')}`, 'done', 'Cut']
    assert.deepEqual(wasi.out.trim().split('\n'), want, wasi.err)
    assert.deepEqual(node.out.trim().split('\n'), want, node.err)
    assert.deepEqual(wasiBodies[1].messages, bodies[1].messages)
    assert.equal(wasiBodies[1].messages.at(-2).tool_calls[0].function.arguments, '{}')
  } finally {
    server.close()
    server.closeAllConnections()
    rmSync(dir, { recursive: true, force: true })
  }
})
