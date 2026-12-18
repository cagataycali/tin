// An MCP server for the client tests, in either era: `node fake-mcp-eras.mjs modern` (2026-07-28: server/discover, _meta
// on every request, input_required) or `node fake-mcp-eras.mjs legacy` (initialize, its own elicitation/create
// requests). Stdio, newline-delimited JSON-RPC, no network, no SDK. Every message it receives is appended to the file
// named by FAKE_MCP_LOG (one JSON per line), so a test can see what the client sent.
// Tools: add(a, b); confirm(what) asks the person (elicitation, form); slow() never answers (until cancelled);
// steps() reports progress and logs a warning before it answers.
import { appendFileSync } from 'node:fs'
import { createInterface } from 'node:readline'

const era = process.argv[2] === 'legacy' ? 'legacy' : 'modern'
const VERSION = '2026-07-28'
const log = (m) => process.env.FAKE_MCP_LOG && appendFileSync(process.env.FAKE_MCP_LOG, JSON.stringify(m) + '\n')
const send = (m) => process.stdout.write(JSON.stringify(m) + '\n')
const tools = [
  { name: 'add', description: 'Add', inputSchema: { type: 'object', properties: { a: { type: 'integer' }, b: { type: 'integer' } }, required: ['a', 'b'] } },
  { name: 'confirm', description: 'Asks first', inputSchema: { type: 'object', properties: { what: { type: 'string' } }, required: ['what'] } },
  { name: 'slow', description: 'Never answers', inputSchema: { type: 'object', properties: {} } },
  { name: 'steps', description: 'Reports progress', inputSchema: { type: 'object', properties: {} } },
]
const form = (what) => ({ message: `really ${what}?`, requestedSchema: { type: 'object', properties: { sure: { type: 'boolean', title: 'Sure' }, note: { type: 'string' } }, required: ['sure'] } })
let clientCaps = {}
const asked = new Map()
let nextAsk = 1

async function call(m) {
  const { name, arguments: a = {} } = m.params
  const meta = m.params._meta ?? {}
  const done = (text, isError = false) => ({ ...(era === 'modern' ? { resultType: 'complete' } : {}), content: [{ type: 'text', text }], isError })
  if (name === 'add') return done(String(a.a + a.b))
  if (name === 'steps') {
    if (meta.progressToken !== undefined) {
      send({ jsonrpc: '2.0', method: 'notifications/progress', params: { progressToken: meta.progressToken, progress: 1, total: 2, message: 'half' } })
      send({ jsonrpc: '2.0', method: 'notifications/progress', params: { progressToken: meta.progressToken, progress: 2, total: 2 } })
    }
    send({ jsonrpc: '2.0', method: 'notifications/message', params: { level: 'warning', data: 'disk almost full' } })
    return done('stepped')
  }
  if (name === 'slow') return new Promise(() => {})
  if (name === 'confirm') {
    if (era === 'modern') {
      const caps = meta['io.modelcontextprotocol/clientCapabilities'] ?? {}
      if (m.params.requestState === undefined) {
        if (!caps.elicitation) return done('cannot ask: no elicitation', true)
        return { resultType: 'input_required', inputRequests: { ok: { method: 'elicitation/create', params: { mode: 'form', ...form(a.what) } } }, requestState: `st-${a.what}` }
      }
      if (m.params.requestState !== `st-${a.what}`) return done('wrong state', true)
      const r = m.params.inputResponses?.ok
      return r?.action === 'accept' && r.content?.sure === true ? done(`did ${a.what}${r.content.note ? ` (${r.content.note})` : ''}`) : done(`not done: ${r?.action}`, true)
    }
    if (!clientCaps.elicitation) return done('cannot ask: no elicitation', true)
    const id = `q${nextAsk++}`
    const r = await new Promise((resolve) => {
      asked.set(id, resolve)
      send({ jsonrpc: '2.0', id, method: 'elicitation/create', params: form(a.what) })
    })
    return r.action === 'accept' && r.content?.sure === true ? done(`did ${a.what}`) : done(`not done: ${r.action}`, true)
  }
  throw Object.assign(new Error(`unknown tool ${name}`), { code: -32602 })
}

for await (const line of createInterface({ input: process.stdin })) {
  const m = JSON.parse(line)
  log(m)
  if (!m.method) {
    asked.get(m.id)?.(m.result ?? { action: 'cancel' })
    asked.delete(m.id)
    continue
  }
  if (m.id === undefined) continue
  const reply = (result) => send({ jsonrpc: '2.0', id: m.id, result })
  const fail = (code, message, data) => send({ jsonrpc: '2.0', id: m.id, error: { code, message, ...(data ? { data } : {}) } })
  if (era === 'modern') {
    const meta = m.params?._meta ?? {}
    if (m.method === 'initialize') {
      fail(-32600, 'this server speaks 2026-07-28 only', { supported: [VERSION] })
      continue
    }
    if (meta['io.modelcontextprotocol/protocolVersion'] !== VERSION) {
      fail(-32022, 'Unsupported protocol version', { supported: [VERSION], requested: meta['io.modelcontextprotocol/protocolVersion'] })
      continue
    }
    if (typeof meta['io.modelcontextprotocol/clientCapabilities'] !== 'object') {
      fail(-32602, 'missing clientCapabilities')
      continue
    }
    if (m.method === 'server/discover') {
      reply({ resultType: 'complete', supportedVersions: [VERSION], capabilities: { tools: {} }, ttlMs: 0, cacheScope: 'public', _meta: { 'io.modelcontextprotocol/serverInfo': { name: 'fake-modern', version: '1' } } })
      continue
    }
  } else if (m.method === 'initialize') {
    clientCaps = m.params?.capabilities ?? {}
    reply({ protocolVersion: m.params.protocolVersion, capabilities: { tools: {} }, serverInfo: { name: 'fake-legacy', version: '1' } })
    continue
  }
  if (m.method === 'tools/list') {
    // two pages, to exercise nextCursor
    if (!m.params?.cursor) reply({ ...(era === 'modern' ? { resultType: 'complete', ttlMs: 0, cacheScope: 'public' } : {}), tools: tools.slice(0, 2), nextCursor: 'p2' })
    else reply({ ...(era === 'modern' ? { resultType: 'complete', ttlMs: 0, cacheScope: 'public' } : {}), tools: tools.slice(2) })
  } else if (m.method === 'tools/call') {
    call(m).then(reply, (e) => fail(e.code ?? -32603, e.message))
  } else fail(-32601, `method not found: ${m.method}`)
}
