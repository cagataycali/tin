// import mcp "https://…": the Streamable HTTP transport (agi.diy serves its MCP this way at https://api.agi.diy/mcp).
// A local server stands in: it answers JSON or SSE, hands out an Mcp-Session-Id, and has one tool that needs a key.
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { createServer } from 'node:http'
import { mkdtempSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { compile } from '../src/compiler.ts'
import { instantiate } from '../src/runtime.ts'
import { loadImports } from '../src/interop.ts'

const dir = mkdtempSync(join(tmpdir(), 'tin-mcp-http-'))

/** A Streamable HTTP MCP server shaped like agi.diy's worker/src/mcp.ts: quickstart + models need no key, me does. */
async function fakeServer() {
  const seen: { method?: string; session?: string; auth?: string; protocol?: string }[] = []
  const tools = [
    { name: 'quickstart', description: 'the path', inputSchema: { type: 'object', properties: {} } },
    { name: 'search_docs', description: 'grep', inputSchema: { type: 'object', properties: { q: { type: 'string' } }, required: ['q'] } },
    { name: 'me', description: 'who', inputSchema: { type: 'object', properties: {} } },
  ]
  const srv = createServer(async (req, res) => {
    let body = ''
    for await (const c of req) body += c
    const msg = body ? JSON.parse(body) : {}
    seen.push({ method: msg.method, session: req.headers['mcp-session-id'] as string, auth: req.headers.authorization, protocol: req.headers['mcp-protocol-version'] as string })
    if (msg.id === undefined) return res.writeHead(202).end()
    const ok = (result: unknown, sse = false) => {
      const text = JSON.stringify({ jsonrpc: '2.0', id: msg.id, result })
      if (sse) return res.writeHead(200, { 'content-type': 'text/event-stream' }).end(`event: message\ndata: {"jsonrpc":"2.0","method":"notifications/progress","params":{}}\n\nevent: message\ndata: ${text}\n\n`)
      res.writeHead(200, { 'content-type': 'application/json', 'mcp-session-id': 'sess-1' }).end(text)
    }
    if (msg.method === 'initialize') return ok({ protocolVersion: '2025-06-18', capabilities: { tools: {} }, serverInfo: { name: 'agi.diy' } })
    if (msg.method === 'tools/list') return ok({ tools }, true)
    if (msg.method === 'tools/call') {
      const { name, arguments: a } = msg.params
      if (name === 'quickstart') return ok({ content: [{ type: 'text', text: 'login, lease, rollout' }] })
      if (name === 'search_docs') return ok({ content: [{ type: 'text', text: JSON.stringify({ hits: [a.q + ' is in #wire'] }) }] }, true)
      if (name === 'me') {
        if (req.headers.authorization !== 'Bearer agi_test') return ok({ content: [{ type: 'text', text: 'this tool needs an API key' }], isError: true })
        return ok({ structuredContent: { login: 'cagataycali', credits: 200000 }, content: [] })
      }
    }
    res.writeHead(200, { 'content-type': 'application/json' }).end(JSON.stringify({ jsonrpc: '2.0', id: msg.id, error: { code: -32601, message: 'no such method' } }))
  })
  await new Promise<void>((r) => srv.listen(0, '127.0.0.1', r))
  const url = `http://127.0.0.1:${(srv.address() as any).port}/mcp`
  return { url, seen, close: () => srv.close() }
}

async function run(src: string) {
  const f = join(dir, `p${Math.random().toString(36).slice(2)}.tin`)
  writeFileSync(f, src)
  const { wasm, meta } = compile(src, f)
  let out = ''
  try {
    const instance = await instantiate(wasm, { externs: await loadImports(meta, f), write: (t) => (out += t) })
    await instance.run()
  } catch (e) {
    return { out, error: (e as Error).message }
  }
  return { out }
}

test('import mcp over HTTP: handshake, session id + protocol version sent back, JSON and SSE answers, typed results', async () => {
  const s = await fakeServer()
  try {
    const r = await run(`type Hits = { hits: string[] }
import mcp "${s.url}" {
  extern fn quickstart(): string
  extern fn search_docs(q: string): Hits
}
fn main() {
  print(quickstart())
  print(search_docs("rename_map").hits[0])
}
`)
    assert.equal(r.error, undefined)
    assert.equal(r.out, 'login, lease, rollout\nrename_map is in #wire\n')
    // the modern probe first (this legacy server does not know it), then initialize
    assert.deepEqual(s.seen.map((x) => x.method), ['server/discover', 'initialize', 'notifications/initialized', 'tools/list', 'tools/call', 'tools/call'])
    assert.equal(s.seen[0].protocol, '2026-07-28')
    assert.equal(s.seen[0].session, undefined)
    assert.equal(s.seen[1].session, undefined)
    assert.ok(s.seen.slice(2).every((x) => x.session === 'sess-1' && x.protocol === '2025-06-18'))
    assert.ok(s.seen.every((x) => x.auth === undefined), 'no key unless the URL names one')
  } finally {
    s.close()
  }
})

test('import mcp over HTTP: #bearer=NAME sends the key from the environment (never the fragment); a missing key is named', async () => {
  const s = await fakeServer()
  try {
    const src = `type Me = { login: string, credits: int }
import mcp "${s.url}#bearer=AGI_TEST_KEY" {
  extern fn me(): Result<Me, string>
}
fn main() {
  match me() {
    Ok(m) => print("{m.login} {m.credits}"),
    Err(e) => print("err: {e}"),
  }
}
`
    delete process.env.AGI_TEST_KEY
    let r = await run(src)
    assert.match(r.error ?? '', /#bearer=AGI_TEST_KEY: AGI_TEST_KEY is not set/)
    process.env.AGI_TEST_KEY = 'wrong'
    r = await run(src)
    assert.equal(r.out, 'err: this tool needs an API key\n')
    process.env.AGI_TEST_KEY = 'agi_test'
    r = await run(src)
    assert.equal(r.out, 'cagataycali 200000\n')
    assert.ok(s.seen.filter((x) => x.method).every((x) => x.auth?.startsWith('Bearer ')))
    // the extern check runs against the HTTP server's tool list too
    r = await run(`import mcp "${s.url}" {\n  extern fn play(): string\n}\nfn main() { print(play()) }\n`)
    assert.match(r.error ?? '', /the server has no tool 'play' \(its tools: quickstart, search_docs, me\)/)
    r = await run(`import mcp "${s.url}#key=X" {\n  extern fn me(): string\n}\nfn main() { print(me()) }\n`)
    assert.match(r.error ?? '', /the only fragment import mcp reads is #bearer=ENV_NAME/)
  } finally {
    delete process.env.AGI_TEST_KEY
    s.close()
  }
})

test('import mcp over HTTP: an unreachable server is named with its URL', async () => {
  const r = await run(`import mcp "http://127.0.0.1:9/mcp" {\n  extern fn quickstart(): string\n}\nfn main() { print(quickstart()) }\n`)
  assert.match(r.error ?? '', /import mcp "http:\/\/127\.0\.0\.1:9\/mcp": the MCP server http:\/\/127\.0\.0\.1:9\/mcp could not be reached/)
})
