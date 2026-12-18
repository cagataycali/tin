// GenAI spans from the agent loop (runtime.ts askNow/askLoop/tracedTool, otel-genai.ts): invoke_agent →
// chat per model turn → execute_tool per call, sub-agents nested under the tool that asked them, usage on
// both levels, errors, approvals, content capture only when opted in, and no spans without telemetry.

import { test } from 'node:test'
import assert from 'node:assert/strict'
import { runTin } from './helpers.ts'
import { MemoryExporter, SimpleProcessor, Tracer } from '../src/otel.ts'
import type { ReadableSpan, Telemetry } from '../src/otel.ts'
import type { Block, Chat, ChatResponse } from '../src/models.ts'

function memTel(captureContent = false): { tel: Telemetry; mem: MemoryExporter } {
  const mem = new MemoryExporter()
  const p = new SimpleProcessor(mem)
  const tracer = new Tracer(p, { attrs: { 'service.name': 't' } })
  p.tracer = tracer
  return { mem, tel: { tracer, captureContent, flush: () => p.flush(), shutdown: () => p.shutdown() } }
}

/** The span tree as indented names, children in start order. */
function tree(spans: ReadableSpan[]): string[] {
  const out: string[] = []
  const walk = (parent: string | undefined, depth: number) => {
    for (const s of spans.filter((x) => x.parentSpanId === parent).sort((a, b) => Number(a.start - b.start))) {
      out.push('  '.repeat(depth) + s.name)
      walk(s.ctx.spanId, depth + 1)
    }
  }
  walk(undefined, 0)
  return out
}
const byName = (spans: ReadableSpan[], name: string) => spans.filter((s) => s.name === name)

const SRC = `
/// Add two integers.
tool fn add(a: int, b: int): int => a + b
/// Adds numbers.
agent Helper {
  model: "mock"
  tools: [add]
}
agent Boss {
  model: "mock"
  tools: [Helper]
}
fn main() {
  print(Helper("add 2 and 3"))
  print(Boss("ask Helper to add 4 and 5"))
}`

test('an agent call is invoke_agent → chat per turn → execute_tool, and a sub-agent nests under its tool span', async () => {
  const { tel, mem } = memTel()
  const r = await runTin(SRC, { telemetry: tel })
  assert.equal(r.out, 'mock: 5\nmock: mock: 9\n')
  await tel.flush()
  assert.deepEqual(tree(mem.spans), [
    'invoke_agent Helper',
    '  chat mock',
    '  execute_tool add',
    '  chat mock',
    'invoke_agent Boss',
    '  chat mock',
    '  execute_tool Helper',
    '    invoke_agent Helper',
    '      chat mock',
    '      execute_tool add',
    '      chat mock',
    '  chat mock',
  ])
  const [helper, , boss] = byName(mem.spans, 'invoke_agent Helper').concat(byName(mem.spans, 'invoke_agent Boss'))
  assert.equal(helper.attrs['gen_ai.operation.name'], 'invoke_agent')
  assert.equal(helper.attrs['gen_ai.agent.name'], 'Helper')
  assert.equal(helper.attrs['gen_ai.agent.description'], 'Adds numbers.')
  assert.equal(helper.attrs['gen_ai.provider.name'], 'tin.mock')
  assert.equal(helper.attrs['gen_ai.output.type'], 'text')
  assert.equal(helper.attrs['tin.agent.model_calls'], 2)
  assert.equal(helper.attrs['tin.agent.tool_calls'], 1)
  assert.equal(helper.status.code, 0) // UNSET on success (trace API: OK is for explicit user decisions)
  // usage on the agent span is the sum of its chat spans
  const chats = mem.spans.filter((s) => s.parentSpanId === helper.ctx.spanId && s.name.startsWith('chat'))
  assert.equal(helper.attrs['gen_ai.usage.input_tokens'], chats.reduce((n, c) => n + (c.attrs['gen_ai.usage.input_tokens'] as number), 0))
  assert.equal(chats[0].kind, 3) // CLIENT
  assert.deepEqual(chats[0].attrs['gen_ai.response.finish_reasons'], ['tool_call'])
  assert.deepEqual(chats[1].attrs['gen_ai.response.finish_reasons'], ['stop'])
  assert.equal(chats[1].attrs['tin.agent.turn'], 2)
  const sub = byName(mem.spans, 'execute_tool Helper')[0]
  assert.equal(sub.attrs['gen_ai.transfer.mode'], 'return_to_caller')
  assert.equal(sub.attrs['gen_ai.transfer.target.name'], 'Helper')
  assert.equal(sub.attrs['gen_ai.agent.name'], 'Boss')
  const add = byName(mem.spans, 'execute_tool add')[0]
  assert.equal(add.attrs['gen_ai.tool.description'], 'Add two integers.')
  assert.equal(add.attrs['gen_ai.tool.type'], 'function')
  assert.match(String(add.attrs['gen_ai.tool.call.id']), /^mock_/)
  // one trace per top-level question; the sub-agent shares Boss's trace
  assert.notEqual(helper.ctx.traceId, boss.ctx.traceId)
  assert.ok(mem.spans.filter((s) => s.ctx.traceId === boss.ctx.traceId).length === 8)
  // content is off by default
  assert.ok(mem.spans.every((s) => !Object.keys(s.attrs).some((k) => /messages|arguments|result|instructions|definitions/.test(k))))
})

test('content capture (opt-in) records prompts, replies, system, tool definitions, arguments and results in the convention shape', async () => {
  const { tel, mem } = memTel(true)
  const r = await runTin(SRC.replace(/fn main\(\) \{[^]*$/, 'fn main() { print(Helper("add 2 and 3")) }'), { telemetry: tel })
  assert.equal(r.out, 'mock: 5\n')
  await tel.flush()
  const agent = byName(mem.spans, 'invoke_agent Helper')[0]
  assert.deepEqual(JSON.parse(String(agent.attrs['gen_ai.input.messages'])), [{ role: 'user', parts: [{ type: 'text', content: 'add 2 and 3' }] }])
  assert.deepEqual(JSON.parse(String(agent.attrs['gen_ai.output.messages'])), [{ role: 'assistant', parts: [{ type: 'text', content: 'mock: 5' }], finish_reason: 'stop' }])
  const [c1, c2] = byName(mem.spans, 'chat mock')
  assert.deepEqual(JSON.parse(String(c1.attrs['gen_ai.tool.definitions']))[0].name, 'add')
  const out1 = JSON.parse(String(c1.attrs['gen_ai.output.messages']))
  assert.equal(out1[0].finish_reason, 'tool_call')
  assert.equal(out1[0].parts[0].type, 'tool_call')
  assert.deepEqual(out1[0].parts[0].arguments, { a: 2, b: 3 })
  const in2 = JSON.parse(String(c2.attrs['gen_ai.input.messages']))
  assert.equal(in2[2].role, 'tool')
  assert.equal(in2[2].parts[0].type, 'tool_call_response')
  assert.equal(in2[2].parts[0].response, '5')
  assert.equal(in2[2].parts[0].id, out1[0].parts[0].id)
  const add = byName(mem.spans, 'execute_tool add')[0]
  assert.equal(add.attrs['gen_ai.tool.call.arguments'], '{"a":2,"b":3}')
  assert.equal(add.attrs['gen_ai.tool.call.result'], '5')
})

function scripted(turns: Block[][], extra: Partial<ChatResponse> = {}) {
  let i = 0
  const chat: Chat = async () => {
    const content = turns[Math.min(i++, turns.length - 1)]
    return { content, stop: content.some((b) => b.type === 'tool_use') ? 'tool_use' : 'end', inputTokens: 100, outputTokens: 20, ...extra }
  }
  return () => ({ chat, model: 'claude-test' })
}

test('multipart prompts on agent and chat spans describe attachments without copying their contents', async () => {
  const { tel, mem } = memTel(true)
  const models = scripted([[{ type: 'tool_use', id: 'p', name: 'price', input: {} }], [{ type: 'text', text: '5' }]])
  const r = await runTin(
    'tool fn price(): int => 5\nagent Helper { model: "claude-test", tools: [price] }\nfn main() { print(Helper([text("How much?").cached(1h), image("PNG".bytes(), "image/png"), document("Receipt")])) }',
    { telemetry: tel, models },
  )
  assert.equal(r.out, '5\n', r.error)
  await tel.flush()
  const input = (s: ReadableSpan) => JSON.parse(String(s.attrs['gen_ai.input.messages']))
  const agent = byName(mem.spans, 'invoke_agent Helper')[0]
  const [first, second] = byName(mem.spans, 'chat claude-test')
  const question = { role: 'user', parts: [{ type: 'text', content: 'How much?' }, { type: 'image' }, { type: 'document' }] }
  assert.deepEqual(input(agent), [question])
  assert.deepEqual(input(first), [question])
  assert.deepEqual(input(second)[0], question)
  assert.deepEqual(input(second)[2], { role: 'tool', parts: [{ type: 'tool_call_response', id: 'p', response: '5' }] })
})

test('chat spans carry provider, response id/model, cache and reasoning tokens; a tool error marks only its span', async () => {
  const { tel, mem } = memTel()
  const models = scripted([[{ type: 'tool_use', id: 't1', name: 'divide', input: { a: 1, b: 0 } }], [{ type: 'text', text: 'cannot' }]], {
    cacheReadTokens: 60,
    cacheWriteTokens: 10,
    reasoningTokens: 7,
    responseId: 'msg_1',
    responseModel: 'claude-test-2026',
    stopReason: 'end_turn',
  })
  const r = await runTin(
    `/// Divide.
tool fn divide(a: int, b: int): Result<int, string> {
  if b == 0 { return Err("cannot divide by zero") }
  Ok(a / b)
}
agent A {
  model: "bedrock:us.anthropic.claude-haiku-4-5"
  tools: [divide]
}
fn main() { print(A("1/0")) }`,
    { telemetry: tel, models },
  )
  assert.equal(r.out, 'cannot\n')
  await tel.flush()
  const chat = mem.spans.find((s) => s.name.startsWith('chat '))!
  assert.equal(chat.name, 'chat us.anthropic.claude-haiku-4-5')
  assert.equal(chat.attrs['gen_ai.provider.name'], 'aws.bedrock')
  assert.equal(chat.attrs['gen_ai.response.id'], 'msg_1')
  assert.equal(chat.attrs['gen_ai.response.model'], 'claude-test-2026')
  assert.deepEqual(chat.attrs['gen_ai.response.finish_reasons'], ['end_turn'])
  assert.equal(chat.attrs['gen_ai.usage.cache_read.input_tokens'], 60)
  assert.equal(chat.attrs['gen_ai.usage.cache_write.input_tokens'], 10)
  assert.equal(chat.attrs['gen_ai.usage.reasoning.output_tokens'], 7)
  const agent = byName(mem.spans, 'invoke_agent A')[0]
  assert.equal(agent.attrs['gen_ai.usage.input_tokens'], 200)
  assert.equal(agent.attrs['gen_ai.usage.cache_read.input_tokens'], 120)
  assert.equal(agent.status.code, 0) // UNSET on success (trace API: OK is for explicit user decisions)
  const tool = byName(mem.spans, 'execute_tool divide')[0]
  assert.equal(tool.attrs['error.type'], 'tool_error')
  assert.equal(tool.attrs['tin.tool.error'], 'cannot divide by zero')
})

test('a provider failure fails the chat and invoke_agent spans with error.type, and A.try still returns Err', async () => {
  const { tel, mem } = memTel()
  const models = () => ({ chat: (async () => { throw new Error('HTTP 529 overloaded') }) as Chat, model: 'x' })
  const r = await runTin(`agent A { model: "anthropic:claude-x" }\nfn main() {\n  match A.try("hi") { Ok(t) => print(t), Err(e) => print("failed") }\n}`, { telemetry: tel, models })
  assert.equal(r.out, 'failed\n')
  await tel.flush()
  const chat = byName(mem.spans, 'chat claude-x')[0]
  const agent = byName(mem.spans, 'invoke_agent A')[0]
  assert.equal(chat.status.code, 2)
  assert.equal(chat.attrs['error.type'], 'provider_error')
  assert.match(chat.status.message!, /529 overloaded/)
  assert.equal(agent.status.code, 2)
  assert.equal(agent.attrs['error.type'], 'Failed')
  assert.equal(chat.parentSpanId, agent.ctx.spanId)
  assert.equal(chat.events[0].name, 'exception')
})

test('a guarded tool records the approval decision as a tin.approve event on its execute_tool span', async () => {
  const { tel, mem } = memTel()
  const src = `/// Delete a file.
guarded tool fn rm(path: string): string => "removed {path}"
agent A {
  model: "mock"
  tools: [rm]
}
fn main() { print(A("rm \\"a.txt\\"")) }`
  await runTin(src, { telemetry: tel, approve: async () => false })
  await runTin(src, { telemetry: tel, approve: async () => true })
  await tel.flush()
  const [denied, allowed] = byName(mem.spans, 'execute_tool rm')
  assert.deepEqual(denied.events.map((e) => [e.name, e.attrs['tin.approve.decision']]), [['tin.approve', 'denied']])
  assert.equal(denied.attrs['error.type'], 'tool_error')
  assert.equal(denied.attrs['tin.tool.guarded'], 'true')
  assert.deepEqual(allowed.events.map((e) => e.attrs['tin.approve.decision']), ['allowed'])
  assert.equal(allowed.status.code, 0) // UNSET on success (trace API: OK is for explicit user decisions)
})

test('without telemetry the loop makes no spans and output is identical', async () => {
  const a = await runTin(SRC)
  const { tel, mem } = memTel()
  const b = await runTin(SRC, { telemetry: tel })
  assert.equal(a.out, b.out)
  assert.ok(mem.spans.length > 0)
})

test('tin run exports to OTEL_EXPORTER_OTLP_ENDPOINT and flushes the batch before it exits', async () => {
  const { createServer } = await import('node:http')
  const { spawn } = await import('node:child_process')
  const { writeFileSync, mkdtempSync } = await import('node:fs')
  const { tmpdir } = await import('node:os')
  const { join } = await import('node:path')
  const bodies: any[] = []
  const server = createServer((req, res) => {
    let b = ''
    req.on('data', (c) => (b += c))
    req.on('end', () => (bodies.push({ path: req.url, json: JSON.parse(b) }), res.end('{}')))
  })
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', r))
  const port = (server.address() as any).port
  const dir = mkdtempSync(join(tmpdir(), 'tin-otel-'))
  const file = join(dir, 'hello.tin')
  writeFileSync(file, SRC)
  const code = await new Promise<number>((resolve) => {
    const p = spawn(process.execPath, ['src/cli.ts', 'run', file], {
      // a long schedule delay: only the exit flush can send the spans
      env: { ...process.env, OTEL_EXPORTER_OTLP_ENDPOINT: `http://127.0.0.1:${port}`, OTEL_EXPORTER_OTLP_PROTOCOL: 'http/json', OTEL_BSP_SCHEDULE_DELAY: '600000', OTEL_TRACES_EXPORTER: '' },
      stdio: ['ignore', 'pipe', 'inherit'],
    })
    p.on('exit', (c) => resolve(c ?? -1))
  })
  await new Promise<void>((r) => server.close(() => r()))
  assert.equal(code, 0)
  assert.deepEqual(bodies.map((b) => b.path).sort(), ['/v1/metrics', '/v1/traces'])
  const traces = bodies.find((b) => b.path === '/v1/traces')!
  const metrics = bodies.find((b) => b.path === '/v1/metrics')!.json.resourceMetrics[0].scopeMetrics[0].metrics
  const names = metrics.map((m: any) => m.name).sort()
  assert.deepEqual(names, [
    'gen_ai.client.inference.usage.input_tokens',
    'gen_ai.client.inference.usage.output_tokens',
    'gen_ai.client.operation.duration',
    'gen_ai.client.token.usage',
    'gen_ai.execute_tool.duration',
    'gen_ai.invoke_agent.duration',
    'gen_ai.invoke_agent.inference_calls',
    'gen_ai.invoke_agent.tool_calls',
  ])
  const dur = metrics.find((m: any) => m.name === 'gen_ai.client.operation.duration')
  assert.equal(dur.unit, 's')
  assert.equal(dur.histogram.aggregationTemporality, 2)
  assert.equal(dur.histogram.dataPoints.reduce((n: number, p: any) => n + Number(p.count), 0), 6) // 6 chat spans
  const calls = metrics.find((m: any) => m.name === 'gen_ai.invoke_agent.inference_calls').histogram.dataPoints
  const helper = calls.find((p: any) => p.attributes.some((a: any) => a.key === 'gen_ai.agent.name' && a.value.stringValue === 'Helper'))
  assert.equal(helper.count, '2')
  assert.equal(helper.sum, 4)
  const rs = traces.json.resourceSpans[0]
  const svc = rs.resource.attributes.find((a: any) => a.key === 'service.name').value.stringValue
  assert.equal(svc, 'hello')
  assert.equal(rs.scopeSpans[0].spans.length, 12)
})

test('otel-genai knows every provider prefix model-names.ts knows', async () => {
  const { PROVIDERS } = await import('../src/model-names.ts')
  const { PREFIXES, providerOf } = await import('../src/otel-genai.ts')
  assert.deepEqual([...PREFIXES].sort(), [...PROVIDERS].sort())
  assert.deepEqual(providerOf('ollama:llama3:8b'), { provider: 'ollama', model: 'llama3:8b' })
  assert.deepEqual(providerOf('claude-haiku-4-5'), { provider: 'anthropic', model: 'claude-haiku-4-5' })
  assert.deepEqual(providerOf('gemini:gemini-2.5-flash'), { provider: 'gcp.gemini', model: 'gemini-2.5-flash' })
})

test('secrets never leave: secret-named env values (host + read by the program) are redacted from every exported string', async () => {
  const { Tracer, SimpleProcessor, MemoryExporter, telemetryFromEnv } = await import('../src/otel.ts')
  const mem = new MemoryExporter()
  const p = new SimpleProcessor(mem)
  const tracer = new Tracer(p, { attrs: {} })
  p.tracer = tracer
  tracer.redactor.addFromEnv([['ANTHROPIC_API_KEY', 'sk-ant-host-123456'], ['HOME', '/Users/someone'], ['SHORT_TOKEN', 'abc']])
  const tel = { tracer, captureContent: true, flush: () => p.flush(), shutdown: () => p.shutdown() }
  const src = `
/// Echo.
tool fn echo(s: string): string => s
agent A {
  model: "mock"
  tools: [echo]
}
fn main() {
  let k = env("MY_SERVICE_TOKEN")
  print(A("echo \\"{k}\\" and \\"sk-ant-host-123456\\""))
}`
  const r = await runTin(src, { telemetry: tel, env: (n) => (n === 'MY_SERVICE_TOKEN' ? 'tok_live_abcdef' : undefined) })
  assert.match(r.out, /tok_live_abcdef/) // the program itself still sees it
  await tel.flush()
  const all = JSON.stringify(mem.spans.map((s) => [s.attrs, s.events, s.status]))
  assert.doesNotMatch(all, /tok_live_abcdef|sk-ant-host-123456/)
  assert.match(all, /\[redacted\]/)
  assert.match(all, /Users\/someone|echo/) // non-secret names are untouched (HOME was not in any span anyway)
  // tainted content is marked
  const tool = mem.spans.find((s) => s.name === 'execute_tool echo')!
  assert.deepEqual(tool.attrs['tin.tainted'], ['gen_ai.tool.call.arguments:model'])
  // OTLP header values (Bearer tokens) are secrets too
  const t2 = telemetryFromEnv((k) => ({ OTEL_TRACES_EXPORTER: 'console', OTEL_EXPORTER_OTLP_HEADERS: 'authorization=Bearer%20hdr-secret-0000000' } as any)[k], { writeErr: () => {} })!
  assert.equal(t2.tracer.redactor.text('x hdr-secret-0000000 y'), 'x [redacted] y')
})

test('span("name") { } and span(name, f): user spans nest agent calls, carry spanAttr, end as errors on panic', async () => {
  const { tel, mem } = memTel()
  const src = `
/// Add two integers.
tool fn add(a: int, b: int): int => a + b
agent Helper {
  model: "mock"
  tools: [add]
}
fn load(n: int): int {
  span("load") {
    spanAttr("items", "{n}")
    n * 2
  }
}
fn main() {
  let x = span("outer", () => load(21))
  print("{x}")
  span("ask") {
    print(Helper("add 2 and 3"))
  }
  if x > 3 { print("cond ok") }
  let t = spawn work()
  print("{await t}")
  span("boom") {
    let xs = [1]
    print("{xs[5]}")
  }
}
fn work(): int {
  span("in task") { 7 }
}`
  const r = await runTin(src, { telemetry: tel })
  assert.equal(r.out, '42\nmock: 5\ncond ok\n7\n')
  assert.equal(r.kind, 'panic')
  await tel.flush()
  assert.deepEqual(tree(mem.spans), ['outer', '  load', 'ask', '  invoke_agent Helper', '    chat mock', '    execute_tool add', '    chat mock', 'in task', 'boom'])
  const load = byName(mem.spans, 'load')[0]
  assert.equal(load.attrs.items, '21')
  assert.equal(load.attrs['tin.span.kind'], 'user')
  const boom = byName(mem.spans, 'boom')[0]
  assert.equal(boom.status.code, 2)
  assert.equal(boom.attrs['error.type'], 'panic')
  // without telemetry: same output, spanAttr is a no-op
  const plain = await runTin(src)
  assert.equal(plain.out, r.out)
})
