// Streaming stays linear. Every provider written in Tin collects a reply's text, thinking and tool-call arguments as it
// arrives, and parseJson collects a string with escapes the same way; either one going back to copying the whole string
// per piece makes a long reply quadratic (256k deltas took 14 s before, 1 s after). The measure is tests/linear.ts.
//
// The providers run here as `tin run` compiles them. Native and WASI builds compile the same std/models sources into the
// program, with the same checker.

import { test } from 'node:test'
import assert from 'node:assert/strict'
import { compile } from '../src/compiler.ts'
import { instantiate } from '../src/runtime.ts'
import { tinChat, type TinProvider } from '../src/tin-models.ts'
import { encodeMessage } from '../src/event-stream.ts'
import type { ChatResponse } from '../src/models.ts'
import { growsLinearly } from './linear.ts'

test('reading a JSON string with an escape in every piece is linear', async () => {
  const wasm = compile(`fn main() {
  let n = parseInt(args()[0]).unwrap()
  let escaped = "\\"" + ("0123456789".repeat(40) + "\\\\n").repeat(n) + "\\""
  print(parseJson(escaped).unwrap().asStr().unwrap().len)
}`, 'json.tin').wasm
  await growsLinearly(async (n) => {
    let out = ''
    const instance = await instantiate(wasm, { write: (t) => (out += t), args: [String(n)] })
    await instance.run()
    assert.equal(out, `${n * 401}\n`)
  }, 'parseJson')
})

// ── streamed replies through the providers written in Tin ────────────────

// 400 characters, one of them written as an escape on the wire
const DELTA = '0123456789'.repeat(40).slice(1) + '\n'
const KINDS = ['text', 'thinking', 'arguments'] as const
type Kind = (typeof KINDS)[number]

const sse = (o: unknown, event?: string) => `${event ? `event: ${event}\n` : ''}data: ${JSON.stringify(o)}\n\n`
/** The arguments `{"text":"…"}` in n fragments (and the two that hold the JSON around them). */
const fragments = (n: number) => ['{"text":"', ...Array.from({ length: n }, () => JSON.stringify(DELTA).slice(1, -1)), '"}']
const repeat = <T>(n: number, x: T): T[] => Array.from({ length: n }, () => x)

/** The reply as parts of the body, in the provider's wire format; undefined for a kind it does not stream. */
const WIRE: Record<Exclude<TinProvider, 'bedrock'> | 'bedrock', (n: number, kind: Kind) => (string | Uint8Array)[] | undefined> = {
  openai: (n, kind) => {
    if (kind === 'thinking') return undefined
    const chunk = (delta: unknown, finish: string | null = null) => sse({ choices: [{ index: 0, delta, finish_reason: finish }] })
    const body = kind === 'text'
      ? repeat(n, chunk({ content: DELTA }))
      : [chunk({ tool_calls: [{ index: 0, id: 'c1', type: 'function', function: { name: 'save', arguments: '' } }] }), ...fragments(n).map((f) => chunk({ tool_calls: [{ index: 0, function: { arguments: f } }] }))]
    return [...body, chunk({}, kind === 'text' ? 'stop' : 'tool_calls'), sse({ choices: [], usage: { prompt_tokens: 1, completion_tokens: n } }), 'data: [DONE]\n\n']
  },
  llamaapi: (n, kind) => {
    if (kind === 'thinking') return undefined
    const ev = (event: unknown) => sse({ event })
    const body = kind === 'text'
      ? repeat(n, ev({ delta: { type: 'text', text: DELTA } }))
      : [ev({ delta: { type: 'tool_call', id: 'c1', function: { name: 'save' } } }), ...fragments(n).map((f) => ev({ delta: { type: 'tool_call', function: { arguments: f } } }))]
    return [...body, ev({ event_type: 'complete', stop_reason: kind === 'text' ? 'stop' : 'tool_calls' }), 'data: [DONE]\n\n']
  },
  anthropic: (n, kind) => {
    const ev = (o: { type: string }) => sse(o, o.type)
    const delta = (d: unknown) => ev({ type: 'content_block_delta', index: 0, delta: d } as any)
    const block = kind === 'text' ? { type: 'text', text: '' } : kind === 'thinking' ? { type: 'thinking', thinking: '' } : { type: 'tool_use', id: 't1', name: 'save', input: {} }
    const body = kind === 'text' ? repeat(n, delta({ type: 'text_delta', text: DELTA }))
      : kind === 'thinking' ? [...repeat(n, delta({ type: 'thinking_delta', thinking: DELTA })), delta({ type: 'signature_delta', signature: 'sig' })]
        : fragments(n).map((f) => delta({ type: 'input_json_delta', partial_json: f }))
    return [ev({ type: 'message_start', message: { usage: { input_tokens: 1, output_tokens: 1 } } } as any), ev({ type: 'content_block_start', index: 0, content_block: block } as any), ...body,
      ev({ type: 'content_block_stop', index: 0 } as any), ev({ type: 'message_delta', delta: { stop_reason: kind === 'arguments' ? 'tool_use' : 'end_turn' }, usage: { output_tokens: n } } as any), ev({ type: 'message_stop' })]
  },
  'openai-responses': (n, kind) => {
    if (kind !== 'text') return undefined // the arguments arrive whole, in response.output_item.done
    const item = { type: 'message', content: [{ type: 'output_text', text: DELTA.repeat(n) }] }
    return [...repeat(n, sse({ type: 'response.output_text.delta', delta: DELTA })), sse({ type: 'response.completed', response: { status: 'completed', output: [item], usage: { input_tokens: 1, output_tokens: n } } })]
  },
  gemini: (n, kind) => {
    if (kind === 'arguments') return undefined // a function call arrives whole
    const part = kind === 'thinking' ? { text: DELTA, thought: true } : { text: DELTA }
    return [...repeat(n, sse({ candidates: [{ content: { parts: [part] } }] })), sse({ candidates: [{ content: { parts: [{ text: '.' }] }, finishReason: 'STOP' }], usageMetadata: { promptTokenCount: 1, candidatesTokenCount: n } })]
  },
  ollama: (n, kind) => {
    if (kind !== 'text') return undefined
    return [...repeat(n, JSON.stringify({ message: { content: DELTA }, done: false }) + '\n'), JSON.stringify({ message: { content: '' }, done: true, done_reason: 'stop', prompt_eval_count: 1, eval_count: n }) + '\n']
  },
  bedrock: (n, kind) => {
    const ev = (type: string, payload: unknown) => encodeMessage({ ':message-type': 'event', ':event-type': type }, JSON.stringify(payload))
    const delta = (d: unknown) => ev('contentBlockDelta', { contentBlockIndex: 0, delta: d })
    const body = kind === 'text' ? repeat(n, delta({ text: DELTA }))
      : kind === 'thinking' ? repeat(n, delta({ reasoningContent: { text: DELTA } }))
        : [ev('contentBlockStart', { contentBlockIndex: 0, start: { toolUse: { toolUseId: 't1', name: 'save' } } }), ...fragments(n).map((f) => delta({ toolUse: { input: f } }))]
    return [...body, ev('messageStop', { stopReason: kind === 'arguments' ? 'tool_use' : 'end_turn' }), ev('metadata', { usage: { inputTokens: 1, outputTokens: n } })]
  },
}

const OPTIONS: Record<TinProvider, Record<string, unknown>> = {
  openai: { apiKey: 'test-key', baseUrl: 'http://127.0.0.1:9/v1' },
  'openai-responses': { apiKey: 'test-key', baseUrl: 'http://127.0.0.1:9/v1' },
  llamaapi: { apiKey: 'test-key', baseUrl: 'http://127.0.0.1:9' },
  anthropic: { apiKey: 'test-key', baseUrl: 'http://127.0.0.1:9' },
  gemini: { apiKey: 'test-key', baseUrl: 'http://127.0.0.1:9' },
  ollama: { baseUrl: 'http://127.0.0.1:9' },
  bedrock: { apiKey: 'test-key', baseUrl: 'http://127.0.0.1:9', region: 'us-west-2' },
}

/** A fetch that answers with the parts, 16 to a network read. */
function scripted(parts: (string | Uint8Array)[], type: string): typeof fetch {
  const encoder = new TextEncoder()
  const bytes = parts.map((p) => (typeof p === 'string' ? encoder.encode(p) : p))
  return (async () => {
    let at = 0
    const body = new ReadableStream({
      pull(c) {
        if (at >= bytes.length) return c.close()
        const some = bytes.slice(at, (at += 16))
        const out = new Uint8Array(some.reduce((n, b) => n + b.length, 0))
        let off = 0
        for (const b of some) (out.set(b, off), (off += b.length))
        c.enqueue(out)
      },
    })
    return new Response(body, { status: 200, headers: { 'content-type': type } })
  }) as unknown as typeof fetch
}

/** How many characters of the pieces the answer holds. */
function received(r: ChatResponse, kind: Kind): number {
  if (kind === 'text') return r.content.reduce((n, b) => n + (b.type === 'text' ? b.text.length : 0), 0)
  if (kind === 'arguments') return r.content.reduce((n, b: any) => n + (b.type === 'tool_use' ? (b.input.text?.length ?? 0) : 0), 0)
  const raw = r.raw as any
  const blocks: any[] = Array.isArray(raw) ? raw : (raw?.converse ?? [])
  return blocks.reduce((n, b) => n + (b.thinking?.length ?? b.reasoningContent?.reasoningText?.text.length ?? 0), 0)
}

for (const provider of Object.keys(WIRE) as TinProvider[]) {
  for (const kind of KINDS) {
    if (!WIRE[provider](1, kind)) continue
    test(`${provider}: streamed ${kind} is linear`, async () => {
      const bodies = new Map<number, (string | Uint8Array)[]>()
      const type = provider === 'ollama' ? 'application/x-ndjson' : provider === 'bedrock' ? 'application/vnd.amazon.eventstream' : 'text/event-stream'
      await growsLinearly(async (n) => {
        if (!bodies.has(n)) bodies.set(n, WIRE[provider](n, kind)!)
        let streamed = 0
        const chat = tinChat(provider, { ...OPTIONS[provider], retries: 0 }, { fetch: scripted(bodies.get(n)!, type) })
        const r = await chat({ model: provider === 'bedrock' ? 'us.amazon.nova-lite-v1:0' : 'm', system: '', maxTokens: 100, messages: [{ role: 'user', content: [{ type: 'text', text: 'hi' }] }], tools: [], onText: (t) => (streamed += t.length) })
        // gemini's thought parts are not shown by this answer shape; its text is checked
        if (provider !== 'gemini' || kind === 'text') {
          const want = n * DELTA.length
          assert.ok(received(r, kind) >= want, `${provider} ${kind}: ${received(r, kind)} of ${want} characters arrived`)
        }
        if (kind === 'text') assert.ok(streamed >= n * DELTA.length)
      }, `${provider} ${kind}`)
    })
  }
}
