// Model routing (src/routing.ts): fallback chains `a | b` and classifier routes
// `route(by: …; label: model)`. Scripted providers only; no network.

import { test } from 'node:test'
import assert from 'node:assert/strict'
import type { Chat, ChatRequest, ModelResolver } from '../src/models.ts'
import { ModelError } from '../src/fetch-provider.ts'
import { parseRoute, routing } from '../src/routing.ts'
import { nodeModels } from '../src/providers.ts'
import { lines, runTin } from './helpers.ts'

/** A resolver of named scripted models. Each model either fails or answers with its own name. */
function scripted(spec: Record<string, 'ok' | 'fail' | ((req: ChatRequest) => string)>, log: string[] = []): ModelResolver {
  return (name) => {
    const s = spec[name]
    if (!s) return undefined
    const chat: Chat = async (req) => {
      log.push(name)
      if (s === 'fail') throw new ModelError(`${name} is down`)
      const text = typeof s === 'function' ? s(req) : `from ${name}`
      return { content: [{ type: 'text', text }], stop: 'end', inputTokens: 1, outputTokens: 1 }
    }
    return { chat, model: name }
  }
}

const prog = (model: string, questions = ['"hi"']) => `
agent A {
  model: "${model}"
  system: "be brief"
}
fn main() {
${questions.map((q) => `  print(A(${q}))`).join('\n')}
}
`

test('routing: a fallback chain moves past failing models, and remembers which ones fail', async () => {
  const log: string[] = []
  const models = routing(scripted({ a: 'fail', b: 'ok', c: 'ok' }, log))
  const out = await lines(prog('a | b | c', ['"one"', '"two"']), { models })
  assert.deepEqual(out, ['from b', 'from b'])
  // the second question goes to b first: a has failed more recently than b
  assert.deepEqual(log, ['a', 'b', 'b'])
})

test('routing: when every model fails the error lists each one; unknown names fail like the others', async () => {
  const r = await runTin(prog('a | nope:x | b'), { models: routing(scripted({ a: 'fail', b: 'fail' })) })
  assert.equal(r.kind, 'panic')
  assert.match(r.error!, /A: every model failed: a: a is down; nope:x: no model provider for 'nope:x'; b: b is down/)
  // the chain works with real providers: no OpenAI key, so the mock answers
  const out = await lines(prog('openai:gpt-5.1 | mock'), { models: nodeModels(() => undefined) })
  assert.deepEqual(out, ['mock: hi'])
})

test('routing: a classifier route picks a candidate per question and keeps it for that question', async () => {
  const log: string[] = []
  const asked: string[] = []
  const classifier = (req: ChatRequest) => {
    const ctx = JSON.parse((req.messages[0].content[0] as any).text)
    asked.push(ctx.latest_request)
    assert.deepEqual(ctx.candidates, [{ key: 'c0', label: 'quick' }, { key: 'c1', label: 'deep' }])
    assert.equal(ctx.agent_instructions, 'be brief')
    assert.match(req.system, /Reply with the key alone/)
    return /prove/.test(ctx.latest_request) ? 'c1' : 'c0'
  }
  const models = routing(scripted({ cls: classifier, small: 'ok', big: 'ok' }, log))
  const out = await lines(prog('route(by: cls; quick: small; deep: big)', ['"say hi"', '"prove the theorem"']), { models })
  assert.deepEqual(out, ['from small', 'from big'])
  assert.deepEqual(asked, ['say hi', 'prove the theorem'])
  assert.deepEqual(log, ['cls', 'small', 'cls', 'big'])
})

test('routing: the pick holds across tool turns; a failing or vague classifier leaves the first candidate', async () => {
  const log: string[] = []
  let calls = 0
  const big: Chat = async (req) => {
    log.push('big')
    calls++
    if (calls === 1) return { content: [{ type: 'tool_use', id: 't1', name: 'add', input: { a: 1, b: 2 } }], stop: 'tool_use', inputTokens: 1, outputTokens: 1 }
    return { content: [{ type: 'text', text: 'three' }], stop: 'end', inputTokens: 1, outputTokens: 1 }
  }
  const base: ModelResolver = (n) => (n === 'big' ? { chat: big, model: 'big' } : scripted({ cls: () => 'deep, clearly', small: 'ok' }, log)(n))
  const tools = `
tool fn add(a: int, b: int): int => a + b
agent A {
  model: "route(by: cls; quick: small; deep: big)"
  tools: [add]
}
fn main() { print(A("add 1 and 2")) }
`
  assert.deepEqual(await lines(tools, { models: routing(base) }), ['three'])
  // a label in the answer counts; the classifier is asked once, then both turns go to `big`
  assert.deepEqual(log, ['cls', 'big', 'big'])

  const out = await lines(prog('route(by: down; quick: small; deep: big)'), { models: routing(scripted({ down: 'fail', small: 'ok', big: 'ok' })) })
  assert.deepEqual(out, ['from small'])
  const vague = await lines(prog('route(by: cls; quick: small; deep: big)'), { models: routing(scripted({ cls: () => 'hmm', small: 'ok', big: 'ok' })) })
  assert.deepEqual(vague, ['from small'])
  // candidates may be chains
  const chained = await lines(prog('route(by: cls; deep: a | big)'), { models: routing(scripted({ cls: () => 'c0', a: 'fail', big: 'ok' })) })
  assert.deepEqual(chained, ['from big'])
})

test('routing: malformed routes say what is wrong', async () => {
  assert.throws(() => parseRoute('route(quick: a)'), /name the classifier with `by: <model>`/)
  assert.throws(() => parseRoute('route(by: a)'), /at least one `label: model`/)
  assert.throws(() => parseRoute('route(by: a; oops)'), /'oops' should be 'label: model'/)
  assert.deepEqual(parseRoute('route(by: openai:gpt-mini; quick: ollama:llama3.2:3b; deep: a | b)'), {
    by: 'openai:gpt-mini',
    candidates: [{ label: 'quick', model: 'ollama:llama3.2:3b' }, { label: 'deep', model: 'a | b' }],
  })
  assert.equal(parseRoute('openai:gpt-5.1'), undefined)
  const r = await runTin(prog('route(quick: a)'), { models: routing(scripted({ a: 'ok' })) })
  assert.match(r.error!, /A: model route: name the classifier/)
  // plain names pass straight through
  assert.equal(routing(scripted({ a: 'ok' }))('a')?.model, 'a')
})

// Found live (agenttest): a reasoning model as `by` got maxTokens 16, spent them thinking, never
// wrote the key, and the first candidate answered every question.
test('routing: the classifier is given no output limit, so a reasoning model has room to think before the key', async () => {
  const thinker = (req: ChatRequest) => (req.maxTokens === 0 ? 'c1' : '')
  const models = routing(scripted({ cls: thinker, small: 'ok', big: 'ok' }))
  assert.deepEqual(await lines(prog('route(by: cls; quick: small; deep: big)'), { models }), ['from big'])
})

test('fallback: an on-text handler never sees partial text from a candidate that then fails', async () => {
  const half: Chat = async (req) => {
    req.onText?.('half of a rep')
    throw new ModelError('a is down mid-stream')
  }
  const whole: Chat = async (req) => {
    req.onText?.('from ')
    req.onText?.('b')
    return { content: [{ type: 'text', text: 'from b' }], stop: 'end', inputTokens: 1, outputTokens: 1 }
  }
  const r = routing((n) => (n === 'a' ? { chat: half, model: 'a' } : n === 'b' ? { chat: whole, model: 'b' } : undefined))('a | b')!
  const seen: string[] = []
  const res = await r.chat({ model: 'a | b', system: '', messages: [{ role: 'user', content: [{ type: 'text', text: 'hi' }] }], tools: [], maxTokens: 10, onText: (c) => void seen.push(c) } as any)
  assert.equal((res.content[0] as any).text, 'from b')
  assert.deepEqual(seen, ['from ', 'b'])
})
