// std/models/route.tin: model names from the environment and routing, for hosts without JavaScript.
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { modelsSource } from '../src/tin-models.ts'
import { ollamaUrl } from '../src/ollama-provider.ts'
import { llamacppBase } from '../src/llamacpp-provider.ts'
import { parseRoute } from '../src/routing.ts'
import { lines } from './helpers.ts'

const lib = () => modelsSource().replace(/\nfn main\(\) \{\}\n?$/, '\n')
const str = (s: string) => JSON.stringify(s).replace(/\{/g, '\\{')

test('route.tin: ollamaUrl, llamacppBase and parseRoute agree with the TypeScript ones', async () => {
  const hosts = ['', '0.0.0.0:11434', 'myhost', 'http://box:8000/', 'https://ollama.example.com', 'HTTP://Box:11434', 'http://h:80']
  const bases = ['', 'http://h:8080', 'http://h:8080/v1/', 'http://h/v2', 'http://h/chat/completions']
  const routes = ['route(by: a:b; quick: mock; deep: openai:x | bedrock:y)', 'route(quick: m)', 'route(by: m)', 'route(by: m; nolabel)', 'route(by: m; q: )', 'openai:x', ' route ( by: m ; q: n ) ']
  const src = lib() + `
fn main() {
${hosts.map((h) => `  print(ollamaUrl(${str(h)}))`).join('\n')}
${bases.map((b) => `  print(llamacppBase(${str(b)}))`).join('\n')}
${routes.map((r) => `  print(match parseRoute(${str(r)}) { Ok(Some(x)) => "by={x.0} " + join(map(x.1, (c) => c.0 + "=" + c.1), ","), Ok(None) => "none", Err(e) => "err " + e.message })`).join('\n')}
}`
  const tsRoute = (r: string) => {
    try {
      const x = parseRoute(r)
      return x ? `by=${x.by} ` + x.candidates.map((c) => `${c.label}=${c.model}`).join(',') : 'none'
    } catch (e) {
      return 'err ' + (e as Error).message
    }
  }
  assert.deepEqual(await lines(src), [...hosts.map((h) => ollamaUrl(h || undefined)), ...bases.map((b) => llamacppBase(b || undefined)), ...routes.map(tsRoute)])
})

// a scripted OpenAI-compatible server: per base URL, a reply or a status
function server(plan: Record<string, string | number>, seen: string[]): typeof fetch {
  return (async (url: string, init: any) => {
    const body = JSON.parse(init.body)
    const base = new URL(url).host
    seen.push(`${base}:${body.model}`)
    const a = plan[base]
    if (typeof a === 'number') return new Response('{"error":{"message":"down"}}', { status: a })
    const text = a === 'CLASSIFY' ? 'c1' : a
    return new Response(`data: {"choices":[{"delta":{"content":${JSON.stringify(text)}},"finish_reason":"stop"}]}\n\ndata: [DONE]\n\n`, { headers: { 'content-type': 'text/event-stream' } })
  }) as any
}

const callProgram = (names: string[]) => lib() + `
fn ask(text: string): Json => Obj([("model", Str("")), ("system", Str("sys")), ("messages", Arr([Obj([("role", Str("user")), ("content", Arr([Obj([("type", Str("text")), ("text", Str(text))])]))])])), ("tools", Arr([])), ("maxTokens", jint(50))])
fn main() {
  var r = modelRouter()
${names.map((n) => `  print(match r.call(${str(n)}, ask("q"), (t) => {}) { Ok(j) => j.field("content").item(0).field("text").asStr().or("?"), Err(e) => "err " + e.message })`).join('\n')}
}`

test('route.tin: a fallback chain moves past failures (no key, 500), remembers them, and lists every error', async () => {
  const seen: string[] = []
  const env: Record<string, string> = { OPENAI_BASE_URL: 'http://a.test/v1', LITELLM_BASE_URL: 'http://b.test', MISTRAL_BASE_URL: 'http://c.test/v1' }
  const out = await lines(callProgram(['writer:w | openai:x | litellm:y', 'openai:x | litellm:y', 'mistral:m | openai:x']), { env: (n) => env[n], fetch: server({ 'a.test': 500, 'b.test': 'from b', 'c.test': 401 }, seen), net: true } as any)
  assert.equal(out[0], 'from b')
  // openai:x failed once, so litellm:y (fewer failures) is tried first now
  assert.equal(out[1], 'from b')
  assert.match(out[2], /^err every model failed: mistral:m: no model key: set MISTRAL_API_KEY.*; openai:x: model call failed: openai answered 500: down$/)
  // call 2 went straight to litellm:y: openai:x was not asked again
  assert.equal(seen.filter((s) => s === 'a.test:x').length, 6)
  assert.equal(seen.filter((s) => s === 'b.test:y').length, 2)
})

test('route.tin: a route asks the classifier once per question and the pick answers', async () => {
  const seen: string[] = []
  const env: Record<string, string> = { OPENAI_BASE_URL: 'http://cls.test/v1', LITELLM_BASE_URL: 'http://deep.test', LLAMACPP_BASE_URL: 'http://quick.test' }
  const out = await lines(callProgram(['route(by: openai:cls; quick: llamacpp:q; deep: litellm:d)']), { env: (n) => env[n], fetch: server({ 'cls.test': 'CLASSIFY', 'deep.test': 'deep answer', 'quick.test': 'quick answer' }, seen), net: true } as any)
  assert.deepEqual(out, ['deep answer'])
  assert.deepEqual(seen, ['cls.test:cls', 'deep.test:d'])
})

test('openai: speaks the Responses API on api.openai.com and Chat Completions elsewhere, in Tin and in TypeScript alike', async () => {
  const { openaiApi } = await import('../src/env-models.ts')
  const cases: Record<string, string>[] = [{}, { OPENAI_BASE_URL: 'https://api.openai.com/v1' }, { OPENAI_BASE_URL: 'http://localhost:8000/v1' }, { OPENAI_API: 'chat' }, { OPENAI_API: 'Responses', OPENAI_BASE_URL: 'http://gw.test/v1' }, { OPENAI_API: 'grpc' }]
  for (const vars of cases) {
    const src = lib() + `\nfn main() {\n  print(match envModel("openai:gpt-5.4-nano") { Ok(r) => r.0, Err(e) => "err " + e.message })\n}\n`
    const [tin] = await lines(src, { env: (n: string) => vars[n] } as any)
    let ts: string
    try { ts = openaiApi((n) => vars[n]) === 'responses' ? 'openai-responses' : 'openai' } catch (e) { ts = 'err ' + (e as Error).message }
    assert.equal(tin, ts, JSON.stringify(vars))
  }
  assert.equal(openaiApi(() => undefined), 'responses')
  assert.equal(openaiApi((n) => ({ OPENAI_BASE_URL: 'http://localhost:8000/v1' } as Record<string, string>)[n]), 'chat')
})
