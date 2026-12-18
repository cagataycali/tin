// serverTools / mcpServers / container (src/server-tools.ts → agent options → std/models/anthropic.tin): what
// reaches the Messages request, the capabilities `tin caps` shows, and the compile errors. Scripted fetch; the
// request shapes are the ones in SDK 1.8.0's types and the tool pages on platform.claude.com (fixture-verified).

import { test } from 'node:test'
import assert from 'node:assert/strict'
import { compile } from '../src/compiler.ts'
import { fetchModels } from '../src/fetch-provider.ts'
import { lines } from './helpers.ts'

type Call = { url: string; headers: Record<string, string>; body: any }

function sse(events: any[]): ReadableStream<Uint8Array> {
  const bytes = new TextEncoder().encode(events.map((e) => `event: ${e.type}\ndata: ${JSON.stringify(e)}\n\n`).join(''))
  return new ReadableStream({ start(c) { c.enqueue(bytes); c.close() } })
}

const reply = [
  { type: 'message_start', message: { id: 'm', usage: { input_tokens: 5, output_tokens: 0 } } },
  { type: 'content_block_start', index: 0, content_block: { type: 'text', text: '' } },
  { type: 'content_block_delta', index: 0, delta: { type: 'text_delta', text: 'ok' } },
  { type: 'content_block_stop', index: 0 },
  { type: 'message_delta', delta: { stop_reason: 'end_turn' }, usage: { output_tokens: 3 } },
  { type: 'message_stop' },
]

async function wire(decl: string, env: Record<string, string> = {}): Promise<Call> {
  const calls: Call[] = []
  const f = (async (url: string, init: any) => {
    calls.push({ url, headers: { ...(init.headers as Record<string, string>) }, body: JSON.parse(init.body) })
    return new Response(sse(reply), { status: 200, headers: { 'content-type': 'text/event-stream' } })
  }) as any
  const src = `/// Look a word up.\ntool fn lookup(q: string): string => q\n${decl}\nfn main() { print(A("hi")) }\n`
  const out = await lines(src, { models: fetchModels({ apiKey: 'k', fetch: f }), env: (k: string) => env[k] ?? '' } as any)
  assert.equal(out[0], 'ok')
  return calls[0]
}

test('serverTools: web search, web fetch, code execution and tool search reach the request after the tool fns', async () => {
  const c = await wire(`agent A {
  model: "claude-haiku-4-5"
  tools: [lookup]
  serverTools: {
    webSearch: { maxUses: 3, allowedDomains: ["tin.ad", "github.com"], userLocation: { city: "Seattle", country: "US", timezone: "America/Los_Angeles" } }
    webFetch: { maxUses: 2, blockedDomains: [env("BLOCK")], citations: true, maxContentTokens: 5000, version: "20260318", useCache: false }
    codeExecution: {}
    toolSearch: { kind: bm25 }
  }
  container: "cntr_011CZ"
}`, { BLOCK: 'evil.example' })
  const t = c.body.tools
  assert.equal(t[0].name, 'lookup')
  assert.deepEqual(t.slice(1), [
    { type: 'web_search_20250305', name: 'web_search', max_uses: 3, allowed_domains: ['tin.ad', 'github.com'], user_location: { type: 'approximate', city: 'Seattle', country: 'US', timezone: 'America/Los_Angeles' } },
    { type: 'web_fetch_20260318', name: 'web_fetch', max_uses: 2, blocked_domains: ['evil.example'], citations: { enabled: true }, max_content_tokens: 5000, use_cache: false },
    { type: 'code_execution_20250825', name: 'code_execution' },
    { type: 'tool_search_tool_bm25_20251119', name: 'tool_search_tool_bm25' },
  ])
  assert.equal(c.body.container, 'cntr_011CZ')
  assert.equal(c.headers['anthropic-beta'], undefined) // GA: no beta needed
})

test('mcpServers: mcp_servers with the token from env, one mcp_toolset each (allowlist / denylist), the beta header', async () => {
  const c = await wire(`agent A {
  model: "claude-haiku-4-5"
  mcpServers: {
    cal: { url: "https://mcp.example.com/sse", token: env("CAL_TOKEN"), tools: ["list_events", "find_free_time"] }
    docs: { url: "https://docs.example.com/mcp", deny: ["delete_page"], deferLoading: true }
  }
  betas: ["context-1m-2025-08-07"]
}`, { CAL_TOKEN: 'tok-123' })
  assert.deepEqual(c.body.mcp_servers, [
    { type: 'url', url: 'https://mcp.example.com/sse', name: 'cal', authorization_token: 'tok-123' },
    { type: 'url', url: 'https://docs.example.com/mcp', name: 'docs' },
  ])
  assert.deepEqual(c.body.tools, [
    { type: 'mcp_toolset', mcp_server_name: 'cal', default_config: { enabled: false }, configs: { list_events: { enabled: true }, find_free_time: { enabled: true } } },
    { type: 'mcp_toolset', mcp_server_name: 'docs', default_config: { defer_loading: true }, configs: { delete_page: { enabled: false } } },
  ])
  assert.equal(c.headers['anthropic-beta'], 'mcp-client-2025-11-20,context-1m-2025-08-07')
})

const caps = (src: string) => compile(src).capabilities.report()

test('tin caps: server tools give the agent (and whoever asks it) net.fetch and code', () => {
  const r = caps(`agent A {
  model: "claude-haiku-4-5"
  serverTools: { webSearch: {}, codeExecution: {} }
}
agent B {
  model: "claude-haiku-4-5"
  mcpServers: { x: { url: "https://x.example/mcp" } }
}
agent C { model: "claude-haiku-4-5" }
fn main() { print(A("q")) }
`)
  assert.deepEqual(r.agents.map((a) => [a.name, a.capabilities]), [['A', ['model', 'code', 'net.fetch']], ['B', ['model', 'net.fetch']], ['C', ['model']]])
  assert.deepEqual(r.main, ['code', 'model', 'net.fetch', 'output'])
})

function err(fields: string, model = 'claude-haiku-4-5'): string {
  try {
    compile(`agent A {\n  model: "${model}"\n  ${fields}\n}\nfn main() { print(A("q")) }\n`)
    return 'compiled'
  } catch (e: any) {
    return e.message
  }
}

test('serverTools / mcpServers / container: compile errors say what to write', () => {
  assert.match(err('serverTools: { webSerch: {} }'), /unknown server tool 'webSerch'/)
  assert.match(err('serverTools: { webSearch: { maxUse: 3 } }'), /unknown setting 'maxUse'/)
  assert.match(err('serverTools: { webSearch: { maxUses: "3" } }'), /expected an int/)
  assert.match(err('serverTools: { webSearch: { version: "2024" } }'), /version is one of "20250305", "20260209", "20260318"/)
  assert.match(err('serverTools: { webSearch: { responseInclusion: full } }'), /needs version "20260318"/)
  assert.match(err('serverTools: { webSearch: { allowedDomains: ["a.com"], blockedDomains: ["b.com"] } }'), /not both/)
  assert.match(err('serverTools: { webSearch: { userLocation: { planet: "Mars" } } }'), /not 'planet'/)
  assert.match(err('serverTools: { toolSearch: { kind: fuzzy } }'), /regex or bm25/)
  assert.match(err('serverTools: {}'), /expected \{ webSearch/)
  assert.match(err('mcpServers: { x: { url: "http://x.example" } }'), /must start with https:\/\//)
  assert.match(err('mcpServers: { x: { token: "t" } }'), /give its url/)
  assert.match(err('mcpServers: { x: { url: "https://x.example", tools: ["a"], deny: ["b"] } }'), /not both/)
  assert.match(err('mcpServers: { x: { url: "https://x.example", auth: "t" } }'), /unknown setting 'auth'/)
  assert.match(err('container: { id: "c" }'), /container: expected the id/)
  // Anthropic-only: an OpenAI or Bedrock Converse agent can't have them
  // openai: takes OpenAI's built-in tools (webSearch, codeExecution, fileSearch, imageGeneration), nothing else
  assert.match(err('serverTools: { webFetch: {} }', 'openai:gpt-5.1'), /serverTools.webFetch: OpenAI has no such built-in tool/)
  assert.match(err('mcpServers: { a: { url: "https://m.x/sse" } }', 'openai:gpt-5.1'), /Anthropic Messages API features, not openai's/)
  assert.match(err('serverTools: { fileSearch: { vectorStores: ["vs"] } }', 'gemini:gemini-3-pro'), /gemini has webSearch \(Google Search\), codeExecution and webFetch \(URL context\), not fileSearch/)
  assert.match(err('mcpServers: { x: { url: "https://x.example" } }', 'bedrock:us.anthropic.claude-haiku-4-5-20251001-v1:0'), /not bedrock's/)
})

test('server tool and MCP result blocks go back to the API exactly as they came (with a tool fn call in the same reply)', async () => {
  // shapes from SDK 1.8.0 messages.d.ts / the code execution, web fetch, tool search and MCP connector pages
  const blocks: any[] = [
    { type: 'server_tool_use', id: 'srvtoolu_1', name: 'code_execution', input: { code: 'print(1)' } },
    { type: 'code_execution_tool_result', tool_use_id: 'srvtoolu_1', content: { type: 'code_execution_result', stdout: '1\n', stderr: '', return_code: 0, content: [] } },
    { type: 'server_tool_use', id: 'srvtoolu_2', name: 'bash_code_execution', input: { command: 'ls' } },
    { type: 'bash_code_execution_tool_result', tool_use_id: 'srvtoolu_2', content: { type: 'bash_code_execution_result', stdout: 'a.txt\n', stderr: '', return_code: 0, content: [] } },
    { type: 'server_tool_use', id: 'srvtoolu_3', name: 'text_editor_code_execution', input: { command: 'view', path: '/tmp/a.txt' } },
    { type: 'text_editor_code_execution_tool_result', tool_use_id: 'srvtoolu_3', content: { type: 'text_editor_code_execution_view_result', file_type: 'text', content: 'hi', num_lines: 1, start_line: 1, total_lines: 1 } },
    { type: 'server_tool_use', id: 'srvtoolu_4', name: 'web_fetch', input: { url: 'https://tin.ad/' } },
    { type: 'web_fetch_tool_result', tool_use_id: 'srvtoolu_4', content: { type: 'web_fetch_result', url: 'https://tin.ad/', retrieved_at: '2026-11-16T15:00:00Z', content: { type: 'document', source: { type: 'text', media_type: 'text/plain', data: 'Tin' }, title: 'Tin' } } },
    { type: 'server_tool_use', id: 'srvtoolu_5', name: 'tool_search_tool_regex', input: { query: 'look' } },
    { type: 'tool_search_tool_result', tool_use_id: 'srvtoolu_5', content: { type: 'tool_search_tool_search_result', tool_references: [{ type: 'tool_reference', tool_name: 'lookup' }] } },
    { type: 'mcp_tool_use', id: 'mcptoolu_1', name: 'list_events', server_name: 'cal', input: { day: 'today' } },
    { type: 'mcp_tool_result', tool_use_id: 'mcptoolu_1', is_error: false, content: [{ type: 'text', text: 'standup 9:00' }] },
    { type: 'text', text: 'Let me look that up.' },
  ]
  const streamed = (b: any, i: number) => {
    const inputs = b.type === 'server_tool_use' || b.type === 'mcp_tool_use' || b.type === 'tool_use'
    const ev: any[] = [{ type: 'content_block_start', index: i, content_block: inputs ? { ...b, input: {} } : b.type === 'text' ? { type: 'text', text: '' } : b }]
    if (inputs) ev.push({ type: 'content_block_delta', index: i, delta: { type: 'input_json_delta', partial_json: JSON.stringify(b.input) } })
    if (b.type === 'text') ev.push({ type: 'content_block_delta', index: i, delta: { type: 'text_delta', text: b.text } })
    ev.push({ type: 'content_block_stop', index: i })
    return ev
  }
  const use = { type: 'tool_use', id: 'toolu_1', name: 'lookup', input: { q: 'tin' } }
  const first = [{ type: 'message_start', message: { id: 'm1', usage: { input_tokens: 5, output_tokens: 0 } } }, ...[...blocks, use].flatMap(streamed),
    { type: 'message_delta', delta: { stop_reason: 'tool_use' }, usage: { output_tokens: 9 } }, { type: 'message_stop' }]
  const calls: any[] = []
  const f = (async (_url: string, init: any) => {
    calls.push(JSON.parse(init.body))
    return new Response(sse(calls.length === 1 ? first : reply), { status: 200, headers: { 'content-type': 'text/event-stream' } })
  }) as any
  const src = `/// Look a word up.\ntool fn lookup(q: string): string => q\nagent A {\n  model: "claude-haiku-4-5"\n  tools: [lookup]\n  serverTools: { codeExecution: {}, webFetch: {}, toolSearch: {} }\n  mcpServers: { cal: { url: "https://mcp.example.com/sse" } }\n}\nfn main() { print(A("hi")) }\n`
  const out = await lines(src, { models: fetchModels({ apiKey: 'k', fetch: f, cache: false }), env: () => '' } as any)
  assert.deepEqual(out, ['ok'])
  const sent = calls[1].messages[1]
  assert.equal(sent.role, 'assistant')
  assert.deepEqual(sent.content, [...blocks, use])
  assert.deepEqual(calls[1].messages[2].content, [{ type: 'tool_result', tool_use_id: 'toolu_1', content: 'tin', is_error: false }])
})

test('tin run (the Anthropic SDK path) sends agent options too: it hands such agents to the provider written in Tin', async () => {
  const { createServer } = await import('node:http')
  const { execFile } = await import('node:child_process')
  const { mkdtempSync, writeFileSync } = await import('node:fs')
  const { tmpdir } = await import('node:os')
  const { join } = await import('node:path')
  const seen: any[] = []
  const server = createServer((req, res) => {
    let b = ''
    req.on('data', (d) => (b += d))
    req.on('end', () => {
      seen.push({ body: JSON.parse(b), beta: req.headers['anthropic-beta'] })
      res.writeHead(200, { 'content-type': 'text/event-stream' })
      res.end(reply.map((e) => `event: ${e.type}\ndata: ${JSON.stringify(e)}\n\n`).join(''))
    })
  })
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', r))
  const dir = mkdtempSync(join(tmpdir(), 'tin-st-'))
  writeFileSync(join(dir, 'a.tin'), 'agent A {\n  model: "claude-haiku-4-5"\n  serverTools: { webSearch: { maxUses: 1 } }\n  mcpServers: { m: { url: "https://m.example/mcp" } }\n}\nfn main() { print(A("hi")) }\n')
  try {
    const out = await new Promise<string>((resolve, reject) => execFile(new URL('../bin/tin', import.meta.url).pathname, ['run', join(dir, 'a.tin')], {
      env: { ...process.env, ANTHROPIC_API_KEY: 'k', ANTHROPIC_BASE_URL: `http://127.0.0.1:${(server.address() as any).port}`, TIN_PROVIDER: '' },
    }, (e, stdout, stderr) => (e ? reject(new Error(stderr)) : resolve(stdout))))
    assert.equal(out, 'ok\n')
  } finally {
    server.close()
  }
  assert.deepEqual(seen[0].body.tools.map((t: any) => t.type), ['web_search_20250305', 'mcp_toolset'])
  assert.equal(seen[0].body.mcp_servers[0].name, 'm')
  assert.equal(seen[0].beta, 'mcp-client-2025-11-20')
})

/** A scripted Messages API: replies[i] answers request i; every request body is kept. */
function scripted(replies: any[][]) {
  const calls: any[] = []
  const f = (async (_url: string, init: any) => {
    calls.push({ body: JSON.parse(init.body), headers: { ...(init.headers as Record<string, string>) } })
    return new Response(sse(replies[Math.min(calls.length - 1, replies.length - 1)]), { status: 200, headers: { 'content-type': 'text/event-stream' } })
  }) as any
  return { calls, models: fetchModels({ apiKey: 'k', fetch: f, cache: false }) }
}

const turn = (blocks: any[], stop: string, extra: any = {}) => [
  { type: 'message_start', message: { id: 'm', usage: { input_tokens: 5, output_tokens: 0 }, ...extra.start } },
  ...blocks.flatMap((b, i) => {
    const inputs = b.type === 'tool_use' || b.type === 'server_tool_use'
    const ev: any[] = [{ type: 'content_block_start', index: i, content_block: inputs ? { ...b, input: {} } : b.type === 'text' ? { type: 'text', text: '' } : b }]
    if (inputs) ev.push({ type: 'content_block_delta', index: i, delta: { type: 'input_json_delta', partial_json: JSON.stringify(b.input) } })
    if (b.type === 'text') ev.push({ type: 'content_block_delta', index: i, delta: { type: 'text_delta', text: b.text } })
    return [...ev, { type: 'content_block_stop', index: i }]
  }),
  { type: 'message_delta', delta: { stop_reason: stop, ...extra.delta }, usage: { output_tokens: 3 } }, { type: 'message_stop' },
]

test('clientTools toolsets: every member call of computer_toolset_20260801 reaches one tool fn as {name, input}', async () => {
  const shot = { type: 'tool_use', id: 'toolu_s', name: 'screenshot', toolset_name: 'computer', input: {} }
  const click = { type: 'tool_use', id: 'toolu_c', name: 'left_click', toolset_name: 'computer', input: { coordinate: [10, 20] } }
  const { calls, models } = scripted([turn([shot, click], 'tool_use'), turn([{ type: 'text', text: 'clicked' }], 'end_turn')])
  const src = `/// The screen.\ntool fn screen(input: string): string {\n  let j = parseJson(input).unwrap()\n  "{j.field("name").asStr().or("?")} {j.field("input")}"\n}\nagent A {\n  model: "claude-haiku-4-5"\n  tools: [screen]\n  clientTools: { computerToolset: { tool: screen, configs: { zoom: { enabled: false } } } }\n}\nfn main() { print(A("click it")) }\n`
  assert.deepEqual(await lines(src, { models, env: () => '' } as any), ['clicked'])
  assert.deepEqual(calls[0].body.tools, [{ type: 'computer_toolset_20260801', configs: { zoom: { enabled: false } } }])
  assert.equal(calls[0].headers['anthropic-beta'], undefined)
  assert.deepEqual(calls[1].body.messages[1].content, [shot, click])
  assert.deepEqual(calls[1].body.messages[2].content.map((b: any) => b.content), ['screenshot {}', 'left_click {"coordinate":[10,20]}'])
})

test('advisor (beta): serverTools: { advisor: { model, maxUses } } with its beta; the reply ran in a container → the next request reuses it', async () => {
  const { calls, models } = scripted([
    turn([{ type: 'text', text: 'first' }], 'end_turn', { start: { container: { id: 'cntr_A', expires_at: '2026-11-16T16:00:00Z' } } }),
    turn([{ type: 'text', text: 'second' }], 'end_turn', { delta: { container: { id: 'cntr_B', expires_at: '2026-11-16T16:00:00Z' } } }),
    turn([{ type: 'text', text: 'third' }], 'end_turn'),
  ])
  const src = `agent A {\n  model: "claude-haiku-4-5"\n  serverTools: { advisor: { model: "claude-opus-5-5", maxUses: 2 }, codeExecution: {} }\n}\nfn main() {\n  print(A("one"))\n  print(A("two"))\n  print(A("three"))\n}\n`
  assert.deepEqual(await lines(src, { models, env: () => '' } as any), ['first', 'second', 'third'])
  assert.deepEqual(calls[0].body.tools[0], { type: 'advisor_20260301', name: 'advisor', model: 'claude-opus-5-5', max_uses: 2 })
  assert.equal(calls[0].headers['anthropic-beta'], 'advisor-tool-2026-03-01')
  assert.deepEqual(calls.map((c) => c.body.container), [undefined, 'cntr_A', 'cntr_B'])
  assert.match(err('serverTools: { advisor: { maxUses: 2 } }'), /give its model/)
})

test('clientTools computer: a tool fn that returns anthropic.screenshot(png) sends the API an image tool result', async () => {
  const shot = { type: 'tool_use', id: 'toolu_1', name: 'computer', input: { action: 'screenshot' } }
  const { calls, models } = scripted([turn([shot], 'tool_use'), turn([{ type: 'text', text: 'a desktop' }], 'end_turn')])
  // what anthropic.screenshot(bytesOf([137, 80, 78, 71])) returns (std imports need the tin command line)
  const src = `/// The screen.\ntool fn screen(input: string): string => "data:image/png;base64," + bytesOf([137, 80, 78, 71]).base64()\nagent A {\n  model: "claude-haiku-4-5"\n  tools: [screen]\n  clientTools: { computer: { tool: screen, width: 1280, height: 800 } }\n}\nfn main() { print(A("look")) }\n`
  assert.deepEqual(await lines(src, { models, env: () => '' } as any), ['a desktop'])
  assert.deepEqual(calls[1].body.messages[2].content, [{ type: 'tool_result', tool_use_id: 'toolu_1', is_error: false,
    content: [{ type: 'image', source: { type: 'base64', media_type: 'image/png', data: 'iVBORw==' } }] }])
})

test('toolSearch defer: the named tool fns go out with defer_loading (live 2026-11-16: claude-haiku-5-5 searched, then called the deferred tool)', async () => {
  const c = await wire(`/// Today.\ntool fn today(): string => "d"\nagent A {\n  model: "claude-haiku-4-5"\n  tools: [lookup, today]\n  serverTools: { toolSearch: { kind: regex, defer: [lookup] } }\n}`)
  assert.deepEqual(c.body.tools.map((t: any) => [t.name, t.defer_loading]), [['lookup', true], ['today', undefined], ['tool_search_tool_regex', undefined]])
  assert.equal(c.body.deferTools, undefined)
  assert.match(err('serverTools: { toolSearch: { defer: [nope] } }'), /'nope' is not in this agent's tools/)
  assert.match(err('serverTools: { advisor: { model: "claude-opus-5-5", maxTokens: 300 } }'), /maxTokens is at least 1024/)
})
