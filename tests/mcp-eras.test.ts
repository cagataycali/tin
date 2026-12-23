// MCP in both eras, both directions: the modern protocol (2026-07-28: server/discover, _meta on every request,
// input_required) and the legacy one (initialize, the server's own requests), over stdio (tin mcp) and HTTP (tin serve's
// POST /mcp); approval of guarded tools by elicitation; progress, cancellation, listen; and import mcp against fake
// servers of either era. Everything is local: no network.
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
import { mkdtempSync, readFileSync, writeFileSync, existsSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { PassThrough } from 'node:stream'
import { createInterface } from 'node:readline'
import { fileURLToPath } from 'node:url'
import { compile } from '../src/compiler.ts'
import { instantiate } from '../src/runtime.ts'
import { loadImports } from '../src/interop.ts'
import { McpClient, askForm, serveMcp } from '../src/mcp.ts'
import { McpServer, askByElicitation, matchUriTemplate, expandUriTemplate, toolAnnotations, toolTitle } from '../src/mcp-server.ts'
import type { McpCall, McpOut, Rpc } from '../src/mcp-server.ts'
import { createHandler, mcpCapabilities, mcpShared } from '../src/serve.ts'
import type { HandlerOptions } from '../src/serve.ts'

const root = join(dirname(fileURLToPath(import.meta.url)), '..')
const tin = join(root, 'bin/tin')
const eras = join(root, 'tests/fixtures/fake-mcp-eras.mjs')
const dir = mkdtempSync(join(tmpdir(), 'tin-mcp-eras-'))
const q = (s: string) => JSON.stringify(s)
const V = '2026-07-28'
const meta = (caps: Record<string, unknown> = {}, extra: Record<string, unknown> = {}) => ({ _meta: { 'io.modelcontextprotocol/protocolVersion': V, 'io.modelcontextprotocol/clientCapabilities': caps, ...extra } })
const ELICIT = { elicitation: { form: {} } }

/** Lines in and out of a JSON-RPC peer: send a message, wait for the next one that matches. */
function peer(input: NodeJS.WritableStream, output: NodeJS.ReadableStream) {
  const got: Rpc[] = []
  const wake: (() => void)[] = []
  createInterface({ input: output }).on('line', (l) => {
    try {
      got.push(JSON.parse(l))
    } catch {
      return
    }
    wake.splice(0).forEach((w) => w())
  })
  return {
    send: (m: unknown) => input.write(JSON.stringify(m) + '\n'),
    all: got,
    async next(pred: (m: Rpc) => boolean = () => true, ms = 20000): Promise<Rpc> {
      const end = Date.now() + ms
      for (;;) {
        const i = got.findIndex(pred)
        if (i >= 0) return got.splice(i, 1)[0]
        if (Date.now() > end) throw new Error(`no message came that matched (have: ${JSON.stringify(got).slice(0, 500)})`)
        await new Promise<void>((r) => {
          wake.push(r)
          setTimeout(r, 50)
        })
      }
    },
  }
}

/** `tin mcp file` as a child process. */
function tinMcp(src: string, args: string[] = [], env: Record<string, string> = {}) {
  const f = join(dir, `s${Math.random().toString(36).slice(2)}.tin`)
  writeFileSync(f, src)
  const child = spawn(process.execPath, [tin, 'mcp', f, ...args], { cwd: dir, env: { ...process.env, ...env }, stdio: ['pipe', 'pipe', 'pipe'] })
  let stderr = ''
  child.stderr.on('data', (d) => (stderr += d))
  const p = peer(child.stdin, child.stdout)
  /** Waits for a line on stderr: it is a pipe of its own, so it can arrive after the answer that was written later. */
  const said = async (what: RegExp) => {
    for (let i = 0; i < 500 && !what.test(stderr); i++) await new Promise((r) => setTimeout(r, 10))
    assert.match(stderr, what)
  }
  return { ...p, stderr: () => stderr, said, close: () => (child.stdin.end(), child.kill()) }
}

/** serveMcp in this process over two pipes, approving guarded tools as tin mcp does when the client can be asked. */
async function inProcess(src: string, opts: { askTimeoutMs?: number; pageSize?: number } = {}) {
  const { wasm, capabilities } = compile(src, 'x.tin', { tests: true })
  let printed = ''
  const instance = await instantiate(wasm, {
    write: (t) => (printed += t),
    approve: async (tool, input, ctx) => askByElicitation(ctx?.via as McpCall | undefined, tool, input),
  })
  const input = new PassThrough()
  const output = new PassThrough()
  const done = serveMcp({ instance, name: 'x', version: '0', input, output, capabilities: capabilities.toolCapabilities(), ...opts })
  return { ...peer(input, output), printed: () => printed, end: () => (input.end(), done) }
}

const GUARDED = `/// Drop a row (pretend).
guarded tool fn drop(id: int): string {
  print("dropping {id}")
  "dropped {id}"
}
/// Add two integers.
tool fn add(a: int, b: int): int => a + b
`

test('tin mcp answers server/discover and modern requests, and initialize for legacy clients', async () => {
  const s = tinMcp(GUARDED)
  try {
    s.send({ jsonrpc: '2.0', id: 1, method: 'server/discover', params: meta() })
    const d = (await s.next((m) => m.id === 1)).result
    assert.equal(d.resultType, 'complete')
    assert.deepEqual(d.supportedVersions, ['2026-07-28', '2025-11-25', '2025-06-18', '2025-03-26', '2024-11-05'])
    assert.deepEqual(d.capabilities, { tools: { listChanged: false } })
    assert.equal(d.ttlMs, 3600000)
    assert.equal(d.cacheScope, 'public')
    assert.equal(d._meta['io.modelcontextprotocol/serverInfo'].name.startsWith('s'), true)
    s.send({ jsonrpc: '2.0', id: 2, method: 'tools/list', params: meta() })
    const l = (await s.next((m) => m.id === 2)).result
    assert.equal(l.resultType, 'complete')
    assert.deepEqual(l.tools.map((t: any) => [t.name, t.title]), [['drop', 'Drop a row (pretend)'], ['add', 'Add two integers']])
    assert.equal(l.ttlMs, 3600000)
    s.send({ jsonrpc: '2.0', id: 3, method: 'tools/call', params: { name: 'add', arguments: { a: 2, b: 3 }, ...meta() } })
    assert.deepEqual((await s.next((m) => m.id === 3)).result.content, [{ type: 'text', text: '5' }])
    // a version it does not speak, and a modern request without the client's capabilities
    s.send({ jsonrpc: '2.0', id: 4, method: 'tools/list', params: meta({}, { 'io.modelcontextprotocol/protocolVersion': '2099-01-01' }) })
    const bad = (await s.next((m) => m.id === 4)).error!
    assert.equal(bad.code, -32022)
    assert.deepEqual(bad.data, { supported: ['2026-07-28', '2025-11-25', '2025-06-18', '2025-03-26', '2024-11-05'], requested: '2099-01-01' })
    s.send({ jsonrpc: '2.0', id: 5, method: 'tools/list', params: { _meta: { 'io.modelcontextprotocol/protocolVersion': V } } })
    assert.equal((await s.next((m) => m.id === 5)).error!.code, -32602)
    // listen: acknowledged first (nothing to honour: tin mcp never changes its tools), ended by notifications/cancelled
    s.send({ jsonrpc: '2.0', id: 6, method: 'subscriptions/listen', params: { ...meta(), notifications: { toolsListChanged: true } } })
    const ack = await s.next((m) => m.method === 'notifications/subscriptions/acknowledged')
    assert.deepEqual(ack.params, { _meta: { 'io.modelcontextprotocol/subscriptionId': 6 }, notifications: {} })
    s.send({ jsonrpc: '2.0', method: 'notifications/cancelled', params: { requestId: 6 } })
    // legacy, in the same process
    s.send({ jsonrpc: '2.0', id: 7, method: 'initialize', params: { protocolVersion: '2025-06-18', capabilities: {} } })
    const init = (await s.next((m) => m.id === 7)).result
    assert.deepEqual(Object.keys(init), ['protocolVersion', 'capabilities', 'serverInfo'])
    assert.equal(init.protocolVersion, '2025-06-18')
    s.send({ jsonrpc: '2.0', id: 8, method: 'tools/list' })
    const legacyList = (await s.next((m) => m.id === 8)).result
    assert.equal(legacyList.resultType, undefined, 'legacy results carry no modern fields')
    assert.equal(legacyList.tools.length, 2)
    assert.equal(s.all.filter((m) => m.id === 6).length, 0, 'a cancelled listen gets no answer')
  } finally {
    s.close()
  }
})

test('tool annotations follow what each tool can reach; the title is a short first sentence', async () => {
  const s = await inProcess(`/// Add two integers.
tool fn add(a: int, b: int): int => a + b
/// Drop a row.
guarded tool fn drop(id: int): string => "dropped {id}"
/// Save a note to notes.txt.
tool fn save(note: string): string => match writeFile("notes.txt", note) { Ok(_) => "saved", Err(e) => e }
/// Look a word up on the web.
tool fn lookup(word: string): string => match fetch("https://example.com/?q={encodeUri(word)}") { Ok(t) => t, Err(e) => e }
/// A random number.
tool fn roll(): float => random()
agent Helper { model: "mock", tools: [add] }
/// Ask the helper, who can add. This sentence makes the doc too long for a title, which a client shows instead of the name.
tool fn helper(q: string): string => Helper.ask(q)
agent Dropper { model: "mock", tools: [drop] }
/// Ask the dropper.
tool fn dropper(q: string): string => Dropper.ask(q)
`)
  s.send({ jsonrpc: '2.0', id: 1, method: 'tools/list', params: meta() })
  const tools = Object.fromEntries((await s.next()).result.tools.map((t: any) => [t.name, t]))
  assert.deepEqual(tools.add.annotations, { readOnlyHint: true, idempotentHint: true, openWorldHint: false })
  assert.deepEqual(tools.drop.annotations, { readOnlyHint: false, destructiveHint: true, openWorldHint: false })
  assert.deepEqual(tools.save.annotations, { readOnlyHint: false, destructiveHint: true, openWorldHint: false })
  assert.deepEqual(tools.lookup.annotations, { readOnlyHint: false, destructiveHint: false, openWorldHint: true })
  assert.deepEqual(tools.roll.annotations, { readOnlyHint: true, openWorldHint: false })
  assert.deepEqual(tools.helper.annotations, { readOnlyHint: true, openWorldHint: true })
  // an agent that can run a guarded tool (a person may say yes): what that tool does counts
  assert.deepEqual(tools.dropper.annotations, { readOnlyHint: false, destructiveHint: true, openWorldHint: true })
  assert.equal(tools.add.title, 'Add two integers')
  assert.equal(tools.helper.title, 'Ask the helper, who can add')
  assert.equal(tools.save.title, 'Save a note to notes.txt')
  await s.end()
  // the rule itself
  assert.deepEqual(toolAnnotations(['proc'], false), { readOnlyHint: false, destructiveHint: true, openWorldHint: false })
  assert.deepEqual(toolAnnotations(['js'], false), { readOnlyHint: false, destructiveHint: true, openWorldHint: true })
  assert.deepEqual(toolAnnotations([], true), { readOnlyHint: false, destructiveHint: true, openWorldHint: false })
  assert.equal(toolTitle('A very long first sentence that goes on and on past sixty characters for sure.'), undefined)
  assert.equal(toolTitle('Trims. Then more.'), 'Trims')
})

test('modern tin mcp: a guarded tool asks by input_required; accept runs it, decline does not, an unknown requestState is refused', async () => {
  const s = tinMcp(GUARDED)
  try {
    s.send({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name: 'drop', arguments: { id: 7 }, ...meta(ELICIT) } })
    const asked = (await s.next((m) => m.id === 1)).result
    assert.equal(asked.resultType, 'input_required')
    const [key, req] = Object.entries(asked.inputRequests as Record<string, any>)[0]
    assert.equal(req.method, 'elicitation/create')
    assert.equal(req.params.mode, 'form')
    assert.equal(req.params.message, 'allow drop({"id":7})?')
    assert.deepEqual(req.params.requestedSchema.required, ['allow'])
    assert.equal(typeof asked.requestState, 'string')
    assert.equal(s.stderr().includes('dropping'), false, 'nothing ran before the answer')
    s.send({ jsonrpc: '2.0', id: 2, method: 'tools/call', params: { name: 'drop', arguments: { id: 7 }, inputResponses: { [key]: { action: 'accept', content: { allow: true } } }, requestState: asked.requestState, ...meta(ELICIT) } })
    const ran = (await s.next((m) => m.id === 2)).result
    assert.equal(ran.resultType, 'complete')
    assert.deepEqual(ran.content, [{ type: 'text', text: 'dropped 7' }])
    // the same state again: it is spent
    s.send({ jsonrpc: '2.0', id: 3, method: 'tools/call', params: { name: 'drop', arguments: { id: 7 }, inputResponses: { [key]: { action: 'accept', content: { allow: true } } }, requestState: asked.requestState, ...meta(ELICIT) } })
    assert.match((await s.next((m) => m.id === 3)).error!.message, /requestState is unknown or has expired/)
    // decline, and accept with allow: false
    for (const [i, answer] of [[4, { action: 'decline' }], [6, { action: 'accept', content: { allow: false } }], [8, { action: 'cancel' }]] as const) {
      s.send({ jsonrpc: '2.0', id: i, method: 'tools/call', params: { name: 'drop', arguments: { id: i }, ...meta(ELICIT) } })
      const a = (await s.next((m) => m.id === i)).result
      s.send({ jsonrpc: '2.0', id: i + 1, method: 'tools/call', params: { name: 'drop', arguments: { id: i }, inputResponses: { [Object.keys(a.inputRequests)[0]]: answer }, requestState: a.requestState, ...meta(ELICIT) } })
      const r = (await s.next((m) => m.id === i + 1)).result
      assert.deepEqual(r.content, [{ type: 'text', text: 'Tool call not approved. Do not retry it; continue without it.' }], JSON.stringify(answer))
      assert.equal(r.isError, true)
    }
    // no elicitation capability: denied, as tin mcp always did, with the same line on stderr
    s.send({ jsonrpc: '2.0', id: 10, method: 'tools/call', params: { name: 'drop', arguments: { id: 10 }, ...meta() } })
    assert.equal((await s.next((m) => m.id === 10)).result.isError, true)
    await s.said(/denied drop: nobody to ask/)
    assert.equal(s.stderr().match(/dropping/g)?.length, 1, 'only the accepted call ran')
  } finally {
    s.close()
  }
})

test('legacy tin mcp: the server asks with its own elicitation/create request and waits for the answer', async () => {
  const s = tinMcp(GUARDED)
  try {
    s.send({ jsonrpc: '2.0', id: 1, method: 'initialize', params: { protocolVersion: '2025-11-25', capabilities: { elicitation: {} } } })
    await s.next((m) => m.id === 1)
    s.send({ jsonrpc: '2.0', method: 'notifications/initialized' })
    s.send({ jsonrpc: '2.0', id: 2, method: 'tools/call', params: { name: 'drop', arguments: { id: 1 } } })
    const ask = await s.next((m) => m.method === 'elicitation/create')
    assert.equal(typeof ask.id, 'string')
    assert.equal(ask.params.mode, 'form')
    assert.equal(ask.params.message, 'allow drop({"id":1})?')
    // a ping is not held up by the question
    s.send({ jsonrpc: '2.0', id: 3, method: 'ping' })
    s.send({ jsonrpc: '2.0', id: ask.id, result: { action: 'accept', content: { allow: true } } })
    assert.deepEqual((await s.next((m) => m.id === 2)).result, { content: [{ type: 'text', text: 'dropped 1' }], isError: false })
    assert.deepEqual((await s.next((m) => m.id === 3)).result, {})
    s.send({ jsonrpc: '2.0', id: 4, method: 'tools/call', params: { name: 'drop', arguments: { id: 2 } } })
    const ask2 = await s.next((m) => m.method === 'elicitation/create')
    s.send({ jsonrpc: '2.0', id: ask2.id, result: { action: 'decline' } })
    assert.equal((await s.next((m) => m.id === 4)).result.isError, true)
  } finally {
    s.close()
  }
  // a 2025-06-18 client gets the form without `mode` (that field came in 2025-11-25)
  const old = tinMcp(GUARDED)
  try {
    old.send({ jsonrpc: '2.0', id: 1, method: 'initialize', params: { protocolVersion: '2025-06-18', capabilities: { elicitation: {} } } })
    await old.next((m) => m.id === 1)
    old.send({ jsonrpc: '2.0', id: 2, method: 'tools/call', params: { name: 'drop', arguments: { id: 1 } } })
    const ask = await old.next((m) => m.method === 'elicitation/create')
    assert.equal(ask.params.mode, undefined)
  } finally {
    old.close()
  }
})

test('a question nobody answers in time denies: legacy times out its request, a modern paused call expires and never runs', async () => {
  const s = await inProcess(GUARDED, { askTimeoutMs: 200 })
  s.send({ jsonrpc: '2.0', id: 1, method: 'initialize', params: { protocolVersion: '2025-11-25', capabilities: { elicitation: {} } } })
  await s.next((m) => m.id === 1)
  s.send({ jsonrpc: '2.0', id: 2, method: 'tools/call', params: { name: 'drop', arguments: { id: 1 } } })
  const ask = await s.next((m) => m.method === 'elicitation/create')
  const gaveUp = await s.next((m) => m.method === 'notifications/cancelled')
  assert.equal(gaveUp.params.requestId, ask.id)
  assert.equal((await s.next((m) => m.id === 2)).result.isError, true)
  // modern: the paused call is stopped when its time is up; the late retry is refused
  s.send({ jsonrpc: '2.0', id: 3, method: 'tools/call', params: { name: 'drop', arguments: { id: 3 }, ...meta(ELICIT) } })
  const paused = (await s.next((m) => m.id === 3)).result
  await new Promise((r) => setTimeout(r, 400))
  s.send({ jsonrpc: '2.0', id: 4, method: 'tools/call', params: { name: 'drop', arguments: { id: 3 }, inputResponses: { [Object.keys(paused.inputRequests)[0]]: { action: 'accept', content: { allow: true } } }, requestState: paused.requestState, ...meta(ELICIT) } })
  assert.match((await s.next((m) => m.id === 4)).error!.message, /expired/)
  await s.end()
  assert.equal(s.printed(), '', 'neither call ran')
})

test('progress: an agent served as a tool reports its turns and tool calls', async () => {
  const s = await inProcess(`/// Add two integers.
tool fn add(a: int, b: int): int => a + b
agent Calc { model: "mock", tools: [add] }
/// Ask Calc.
tool fn ask(q: string): string => Calc.ask(q)
`)
  s.send({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name: 'ask', arguments: { q: 'add 2 and 3' }, ...meta({}, { progressToken: 'p1' }) } })
  const done = await s.next((m) => m.id === 1)
  assert.deepEqual(done.result.content, [{ type: 'text', text: 'mock: 5' }])
  const steps = s.all.filter((m) => m.method === 'notifications/progress').map((m) => m.params)
  assert.deepEqual(steps.map((p) => [p.progressToken, p.progress]), [['p1', 1], ['p1', 2], ['p1', 3], ['p1', 4]])
  assert.deepEqual(steps.map((p) => p.message), ['[Calc] turn 1 → mock', '[Calc]   call add({"a":2,"b":3})', '[Calc]   result add: 5', '[Calc] turn 2 → mock'])
  // no token, no progress
  s.all.length = 0
  s.send({ jsonrpc: '2.0', id: 2, method: 'tools/call', params: { name: 'ask', arguments: { q: 'add 1 and 1' }, ...meta() } })
  await s.next((m) => m.id === 2)
  assert.equal(s.all.filter((m) => m.method === 'notifications/progress').length, 0)
  await s.end()
})

test('cancellation stops the running tool: no answer, nothing more runs, the next request is served', async () => {
  const s = await inProcess(`/// Ticks until it is stopped.
tool fn ticker(): int {
  var n = 0
  while true {
    sleep(20ms)
    n += 1
    print("tick {n}")
  }
  n
}
`)
  s.send({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name: 'ticker', arguments: {}, ...meta() } })
  while (!s.printed().includes('tick 3')) await new Promise((r) => setTimeout(r, 10))
  s.send({ jsonrpc: '2.0', method: 'notifications/cancelled', params: { requestId: 1, reason: 'enough' } })
  s.send({ jsonrpc: '2.0', id: 2, method: 'ping' })
  assert.deepEqual((await s.next((m) => m.id === 2)).result, {})
  const at = s.printed().length
  await new Promise((r) => setTimeout(r, 150))
  assert.equal(s.printed().length, at, 'the tool stopped')
  assert.equal(s.all.some((m) => m.id === 1), false, 'a cancelled request gets no answer')
  await s.end()
})

test('lists are paged with an opaque cursor', async () => {
  const s = await inProcess(GUARDED, { pageSize: 1 })
  s.send({ jsonrpc: '2.0', id: 1, method: 'tools/list', params: meta() })
  const first = (await s.next()).result
  assert.deepEqual(first.tools.map((t: any) => t.name), ['drop'])
  s.send({ jsonrpc: '2.0', id: 2, method: 'tools/list', params: { cursor: first.nextCursor, ...meta() } })
  const second = (await s.next()).result
  assert.deepEqual(second.tools.map((t: any) => t.name), ['add'])
  assert.equal(second.nextCursor, undefined)
  s.send({ jsonrpc: '2.0', id: 3, method: 'tools/list', params: { cursor: 'nope', ...meta() } })
  assert.match((await s.next()).error!.message, /invalid cursor/)
  await s.end()
})

// ── HTTP: tin serve's POST /mcp ───────────────────────────────────────────

const SERVED = `/// Add two integers.
tool fn add(a: int, b: int): int => a + b
guarded tool fn wire(to: string): string => "sent to {to}"
agent Calc { model: "mock", tools: [add] }
agent Banker { model: "mock", tools: [wire] }
server Api grants [net.listen, model] { tools: [add] }
`
const served = (src = SERVED, opts: Partial<HandlerOptions> = {}) => {
  const { wasm, capabilities } = compile(src, 'app.tin')
  return createHandler({ wasm: new WebAssembly.Module(wasm), log: () => {}, ...opts, mcp: { capabilities: mcpCapabilities(capabilities), ...opts.mcp } })
}
const post = (h: ReturnType<typeof served>, body: unknown, headers: Record<string, string> = {}, signal?: AbortSignal) =>
  h.fetch(new Request('http://127.0.0.1:8080/mcp', { method: 'POST', body: JSON.stringify(body), headers: { 'content-type': 'application/json', accept: 'application/json, text/event-stream', ...headers }, signal }))
const modernHeaders = (method: string, name?: string) => ({ 'mcp-protocol-version': V, 'mcp-method': method, ...(name ? { 'mcp-name': name } : {}) })
/** The messages of an event stream, as they come. */
async function* events(r: Response): AsyncGenerator<Rpc> {
  const reader = r.body!.pipeThrough(new TextDecoderStream()).getReader()
  let buf = ''
  try {
    for (;;) {
      const { done, value } = await reader.read()
      if (done) return
      buf += value
      let at
      while ((at = buf.indexOf('\n\n')) >= 0) {
        const data = buf.slice(0, at).split('\n').filter((l) => l.startsWith('data: ')).map((l) => l.slice(6)).join('\n')
        buf = buf.slice(at + 2)
        if (data) yield JSON.parse(data)
      }
    }
  } finally {
    await reader.cancel().catch(() => {})
  }
}

test('POST /mcp, modern: the headers must say what the body says (400), GET and DELETE are 405, another site is 403', async () => {
  const h = served()
  const list = { jsonrpc: '2.0', id: 1, method: 'tools/list', params: meta() }
  const r = await post(h, list, modernHeaders('tools/list'))
  assert.equal(r.status, 200)
  const body = await r.json()
  assert.deepEqual(body.result.tools.map((t: any) => t.name), ['Calc', 'Banker', 'add'])
  assert.deepEqual(body.result.tools[1].annotations, { readOnlyHint: false, destructiveHint: true, openWorldHint: true })
  assert.deepEqual(body.result.tools[2].annotations, { readOnlyHint: true, idempotentHint: true, openWorldHint: false })
  const mismatch = async (headers: Record<string, string>, b: unknown = list) => {
    const x = await post(h, b, headers)
    assert.equal(x.status, 400, JSON.stringify(headers))
    return (await x.json()).error
  }
  assert.equal((await mismatch({ 'mcp-method': 'tools/list' })).code, -32020)
  assert.equal((await mismatch({ 'mcp-protocol-version': '2025-11-25', 'mcp-method': 'tools/list' })).code, -32020)
  assert.match((await mismatch(modernHeaders('tools/call'))).message, /Mcp-Method header value 'tools\/call' does not match body value 'tools\/list'/)
  const call = { jsonrpc: '2.0', id: 2, method: 'tools/call', params: { name: 'add', arguments: { a: 1, b: 2 }, ...meta() } }
  assert.match((await mismatch(modernHeaders('tools/call', 'sub'), call)).message, /Mcp-Name/)
  assert.match((await mismatch(modernHeaders('tools/call'), call)).message, /Mcp-Name/)
  const ok = await post(h, call, modernHeaders('tools/call', 'add'))
  assert.deepEqual((await ok.json()).result.content, [{ type: 'text', text: '3' }])
  // a name sent base64-encoded is decoded first
  const b64 = await post(h, call, modernHeaders('tools/call', `=?base64?${Buffer.from('add').toString('base64')}?=`))
  assert.equal(b64.status, 200)
  // an unsupported version is 400 (-32022), an unknown method 404 (-32601)
  const old = { jsonrpc: '2.0', id: 3, method: 'tools/list', params: meta({}, { 'io.modelcontextprotocol/protocolVersion': '2099-01-01' }) }
  assert.equal((await mismatch({ 'mcp-protocol-version': '2099-01-01', 'mcp-method': 'tools/list' }, old)).code, -32022)
  const unknown = await post(h, { jsonrpc: '2.0', id: 4, method: 'no/such', params: meta() }, modernHeaders('no/such'))
  assert.equal(unknown.status, 404)
  assert.equal((await unknown.json()).error.code, -32601)
  assert.equal((await h.fetch(new Request('http://127.0.0.1:8080/mcp'))).status, 405)
  assert.equal((await h.fetch(new Request('http://127.0.0.1:8080/mcp', { method: 'DELETE' }))).status, 405)
  const evil = await post(h, list, { ...modernHeaders('tools/list'), origin: 'https://evil.example' })
  assert.equal(evil.status, 403)
  assert.equal((await post(h, list, { ...modernHeaders('tools/list'), origin: 'http://localhost:6274' })).status, 200)
  assert.equal((await post(served(SERVED, { mcp: { origins: ['https://ok.example'] } }), list, { ...modernHeaders('tools/list'), origin: 'https://ok.example' })).status, 200)
})

test('POST /mcp, legacy: initialize starts an Mcp-Session-Id, an unknown one is 404, DELETE ends it; a notification is 202', async () => {
  const h = served()
  const init = await post(h, { jsonrpc: '2.0', id: 1, method: 'initialize', params: { protocolVersion: '2025-11-25', capabilities: {} } })
  const sid = init.headers.get('mcp-session-id')!
  assert.match(sid, /^[0-9a-f]{32}$/)
  assert.equal((await init.json()).result.protocolVersion, '2025-11-25')
  const s = { 'mcp-session-id': sid, 'mcp-protocol-version': '2025-11-25' }
  assert.equal((await post(h, { jsonrpc: '2.0', method: 'notifications/initialized' }, s)).status, 202)
  assert.equal((await post(h, { jsonrpc: '2.0', id: 2, method: 'tools/list' }, s)).status, 200)
  assert.equal((await post(h, { jsonrpc: '2.0', id: 3, method: 'tools/list' }, { 'mcp-session-id': 'f'.repeat(32) })).status, 404)
  assert.equal((await post(h, { jsonrpc: '2.0', id: 4, method: 'tools/list' }, { 'mcp-protocol-version': '1999-01-01' })).status, 400)
  assert.equal((await h.fetch(new Request('http://127.0.0.1:8080/mcp', { method: 'DELETE', headers: { 'mcp-session-id': sid } }))).status, 204)
  assert.equal((await post(h, { jsonrpc: '2.0', id: 5, method: 'tools/list' }, s)).status, 404)
})

test('POST /mcp: progress on an event stream; a guarded call asks by elicitation (modern MRTR, legacy question), else no with the reason', async () => {
  // tin serve's own approver (src/serve-approve.ts): TIN_APPROVE, then the mcp channel, else no
  const h = served()
  const progress = await post(h, { jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name: 'Calc', arguments: { prompt: 'add 2 and 3' }, ...meta({}, { progressToken: 7 }) } }, modernHeaders('tools/call', 'Calc'))
  assert.equal(progress.headers.get('content-type'), 'text/event-stream')
  const got: Rpc[] = []
  for await (const m of events(progress)) got.push(m)
  assert.deepEqual(got.map((m) => m.method ?? 'answer'), ['notifications/progress', 'notifications/progress', 'notifications/progress', 'notifications/progress', 'answer'])
  assert.equal(got.at(-1)!.result.content[0].text, 'mock: 5')
  // modern: input_required, then the retry with the answer
  const first = await (await post(h, { jsonrpc: '2.0', id: 2, method: 'tools/call', params: { name: 'Banker', arguments: { prompt: "wire 'bob'" }, ...meta(ELICIT) } }, modernHeaders('tools/call', 'Banker'))).json()
  assert.equal(first.result.resultType, 'input_required')
  const key = Object.keys(first.result.inputRequests)[0]
  assert.equal(first.result.inputRequests[key].params.message, 'allow wire({"to":"bob"})?')
  const second = await (await post(h, { jsonrpc: '2.0', id: 3, method: 'tools/call', params: { name: 'Banker', arguments: { prompt: "wire 'bob'" }, inputResponses: { [key]: { action: 'accept', content: { allow: true } } }, requestState: first.result.requestState, ...meta(ELICIT) } }, modernHeaders('tools/call', 'Banker'))).json()
  assert.equal(second.result.resultType, 'complete')
  assert.match(second.result.content[0].text, /sent to bob/)
  // legacy: the question rides the call's event stream; the answer is its own POST
  const init = await post(h, { jsonrpc: '2.0', id: 4, method: 'initialize', params: { protocolVersion: '2025-11-25', capabilities: { elicitation: {} } } })
  const sid = { 'mcp-session-id': init.headers.get('mcp-session-id')!, 'mcp-protocol-version': '2025-11-25' }
  const stream = await post(h, { jsonrpc: '2.0', id: 5, method: 'tools/call', params: { name: 'Banker', arguments: { prompt: "wire 'ann'" } } }, sid)
  assert.equal(stream.headers.get('content-type'), 'text/event-stream')
  let answer: Rpc | undefined
  for await (const m of events(stream)) {
    if (m.method === 'elicitation/create') {
      assert.equal(m.params.message, 'allow wire({"to":"ann"})?')
      assert.equal((await post(h, { jsonrpc: '2.0', id: m.id, result: { action: 'accept', content: { allow: true } } }, sid)).status, 202)
    } else if (m.id === 5) answer = m
  }
  assert.match(answer!.result.content[0].text, /sent to ann/)
  // a client that cannot show a form: no, and why
  const denied = await (await post(h, { jsonrpc: '2.0', id: 6, method: 'tools/call', params: { name: 'Banker', arguments: { prompt: "wire 'x'" }, ...meta() } }, modernHeaders('tools/call', 'Banker'))).json()
  assert.equal(denied.result.resultType, 'complete')
  assert.match(denied.result.content[0].text, /a call through \/mcp whose client cannot show a form .* has no way to ask a person; set TIN_APPROVE=wire/)
  // TIN_APPROVE in the server's environment says yes first, without asking
  const pre = served(SERVED, { env: { TIN_APPROVE: 'wire' } })
  const yes = await (await post(pre, { jsonrpc: '2.0', id: 7, method: 'tools/call', params: { name: 'Banker', arguments: { prompt: "wire 'y'" }, ...meta(ELICIT) } }, modernHeaders('tools/call', 'Banker'))).json()
  assert.match(yes.result.content[0].text, /sent to y/)
  // nobody answers in time: no (the question is withdrawn, and the retry gets the denial)
  const slow = served(SERVED, { limits: { approveTimeoutMs: 150 } })
  const q = await (await post(slow, { jsonrpc: '2.0', id: 8, method: 'tools/call', params: { name: 'Banker', arguments: { prompt: "wire 'z'" }, ...meta(ELICIT) } }, modernHeaders('tools/call', 'Banker'))).json()
  await new Promise((r) => setTimeout(r, 300))
  const late = await (await post(slow, { jsonrpc: '2.0', id: 9, method: 'tools/call', params: { name: 'Banker', arguments: { prompt: "wire 'z'" }, inputResponses: {}, requestState: q.result.requestState, ...meta(ELICIT) } }, modernHeaders('tools/call', 'Banker'))).json()
  assert.equal(late.result.resultType, 'complete')
  assert.match(late.result.content[0].text, /nobody answered within 0.2 s|not approved/)
})

test('POST /mcp: subscriptions/listen hears toolsListChanged when tin serve reloads the program', async () => {
  const shared = mcpShared()
  const h1 = served(SERVED, { mcp: { shared } })
  const r = await post(h1, { jsonrpc: '2.0', id: 'listen-1', method: 'subscriptions/listen', params: { ...meta(), notifications: { toolsListChanged: true, promptsListChanged: true } } }, modernHeaders('subscriptions/listen'))
  const it = events(r)
  const ack = (await it.next()).value as Rpc
  assert.equal(ack.method, 'notifications/subscriptions/acknowledged')
  assert.deepEqual(ack.params, { _meta: { 'io.modelcontextprotocol/subscriptionId': 'listen-1' }, notifications: { toolsListChanged: true } })
  // discover says the lists can change
  const d = await (await post(h1, { jsonrpc: '2.0', id: 1, method: 'server/discover', params: meta() }, modernHeaders('server/discover'))).json()
  assert.deepEqual(d.result.capabilities, { tools: { listChanged: true } })
  assert.equal(d.result.ttlMs, 0)
  // the reload: a new handler on the same shared state, with another tool
  served(SERVED.replace('model] { tools: [add] }', 'model] { tools: [add, sub] }') + '/// Subtract.\ntool fn sub(a: int, b: int): int => a - b\n', { mcp: { shared } })
  const changed = (await it.next()).value as Rpc
  assert.deepEqual(changed, { jsonrpc: '2.0', method: 'notifications/tools/list_changed', params: { _meta: { 'io.modelcontextprotocol/subscriptionId': 'listen-1' } } })
  await it.return(undefined)
})

test('POST /mcp: a client that closes the stream cancels its call', async () => {
  let ticks = 0
  const h = served(`/// Ticks.
tool fn ticker(): int {
  var n = 0
  while true {
    sleep(20ms)
    n += 1
    print("tick")
  }
  n
}
server Api grants [net.listen] { tools: [ticker] }
`, { log: (l) => void (l === 'tick' && ticks++) })
  const ctl = new AbortController()
  const r = post(h, { jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name: 'ticker', arguments: {}, ...meta({}, { progressToken: 1 }) } }, modernHeaders('tools/call', 'ticker'), ctl.signal)
  const res = await r
  while (ticks < 3) await new Promise((x) => setTimeout(x, 10))
  ctl.abort()
  await res.body!.cancel().catch(() => {})
  await new Promise((x) => setTimeout(x, 100))
  const at = ticks
  await new Promise((x) => setTimeout(x, 150))
  assert.equal(ticks, at, 'the tool stopped')
})

// ── resources, prompts, completion (protocol machinery; no syntax declares them yet) ──

test('resources, templates, prompts and completion are answered through the provider interface', async () => {
  const server = new McpServer(
    {
      info: { name: 'r', version: '1' },
      tools: () => [],
      callTool: async () => ({ content: [] }),
      resources: {
        list: () => [{ uri: 'file:///a.txt', name: 'a.txt', mimeType: 'text/plain' }],
        templates: () => [{ uriTemplate: 'notes://{id}', name: 'a note' }],
        read: async (uri, call) => {
          if (uri === 'file:///a.txt') return [{ uri, mimeType: 'text/plain', text: 'A' }]
          const m = matchUriTemplate('notes://{id}', uri)
          if (!m) return undefined
          if (m.id === 'secret') {
            const r = await call.elicit?.({ message: 'show the secret note?', requestedSchema: { type: 'object', properties: { ok: { type: 'boolean' } } } })
            return [{ uri, text: r?.action === 'accept' ? 'the secret' : 'hidden' }]
          }
          return [{ uri, text: `note ${m.id}` }]
        },
      },
      prompts: {
        list: () => [{ name: 'greet', arguments: [{ name: 'who', required: true }] }],
        get: async (name, args) => (name === 'greet' ? { messages: [{ role: 'user', content: { type: 'text', text: `Say hi to ${args.who}` } }] } : undefined),
      },
      complete: async (ref, arg) => ({ values: ['ann', 'bob', 'cid'].filter((v) => v.startsWith(arg.value)) }),
    },
    {},
  )
  const sent: Rpc[] = []
  const out: McpOut = { send: (m) => sent.push(m), signal: new AbortController().signal }
  const s = server.session()
  const ask = async (method: string, params: Record<string, unknown>, caps = {}) => {
    sent.length = 0
    await server.handle({ jsonrpc: '2.0', id: 1, method, params: { ...params, ...meta(caps) } }, out, s)
    return sent.at(-1)!
  }
  const d = (await ask('server/discover', {})).result
  assert.deepEqual(d.capabilities, { tools: { listChanged: false }, resources: { listChanged: false, subscribe: false }, prompts: { listChanged: false }, completions: {} })
  assert.deepEqual((await ask('resources/list', {})).result.resources, [{ uri: 'file:///a.txt', name: 'a.txt', mimeType: 'text/plain' }])
  assert.deepEqual((await ask('resources/templates/list', {})).result.resourceTemplates, [{ uriTemplate: 'notes://{id}', name: 'a note' }])
  const read = (await ask('resources/read', { uri: 'notes://7' })).result
  assert.deepEqual(read.contents, [{ uri: 'notes://7', text: 'note 7' }])
  assert.equal(read.ttlMs, 0)
  const missing = (await ask('resources/read', { uri: 'nope://x' })).error!
  assert.deepEqual([missing.code, missing.data], [-32602, { uri: 'nope://x' }])
  // a read may ask the person too (input_required)
  const paused = (await ask('resources/read', { uri: 'notes://secret' }, ELICIT)).result
  assert.equal(paused.resultType, 'input_required')
  const done = (await ask('resources/read', { uri: 'notes://secret', requestState: paused.requestState, inputResponses: { [Object.keys(paused.inputRequests)[0]]: { action: 'accept', content: { ok: true } } } }, ELICIT)).result
  assert.deepEqual(done.contents, [{ uri: 'notes://secret', text: 'the secret' }])
  assert.deepEqual((await ask('prompts/get', { name: 'greet', arguments: { who: 'Ann' } })).result.messages, [{ role: 'user', content: { type: 'text', text: 'Say hi to Ann' } }])
  assert.match((await ask('prompts/get', { name: 'nope' })).error!.message, /unknown prompt: nope \(prompts: greet\)/)
  assert.deepEqual((await ask('completion/complete', { ref: { type: 'ref/prompt', name: 'greet' }, argument: { name: 'who', value: 'b' } })).result.completion, { values: ['bob'], hasMore: false })
  // a server without them says so
  const bare = new McpServer({ info: { name: 'b', version: '1' }, tools: () => [], callTool: async () => ({ content: [] }) })
  sent.length = 0
  await bare.handle({ jsonrpc: '2.0', id: 1, method: 'resources/list', params: meta() }, out, bare.session())
  assert.equal(sent[0].error!.code, -32601)
  // RFC 6570 level 1 and reserved expansion
  assert.deepEqual(matchUriTemplate('file:///{+path}', 'file:///a/b c.txt'), { path: 'a/b c.txt' })
  assert.equal(matchUriTemplate('notes://{id}', 'notes://a/b'), undefined)
  assert.equal(expandUriTemplate('notes://{id}?x={q}', { id: 'a b', q: '&' }), 'notes://a%20b?x=%26')
})

// ── the client: import mcp ────────────────────────────────────────────────

/** A fake terminal: the answers to give, in order; what was asked. */
const terminal = (answers: (string | null)[]) => {
  const asked: string[] = []
  return { asked, ask: async (question: string) => (asked.push(question), answers.length ? answers.shift()! : null) }
}

async function runTin(src: string, opts: Parameters<typeof loadImports>[2] = {}) {
  const f = join(dir, `c${Math.random().toString(36).slice(2)}.tin`)
  writeFileSync(f, src)
  const { wasm, meta } = compile(src, f)
  let out = ''
  const instance = await instantiate(wasm, { externs: await loadImports(meta, f, opts), write: (t) => (out += t) })
  await instance.run()
  return out
}

test('import mcp, modern server: discover first, _meta on every request, input_required answered at the terminal', async () => {
  const log = join(dir, 'modern.log')
  process.env.FAKE_MCP_LOG = log
  try {
    const t = terminal(['y', 'for the test'])
    const out = await runTin(`import mcp ${q(`node ${q(eras)} modern`)} {
  extern fn add(a: int, b: int): int
  extern fn confirm(what: string): Result<string, string>
}
fn main() {
  print(add(2, 3))
  match confirm("it") { Ok(t) => print(t), Err(e) => print("err: {e}") }
}
`, { ask: t.ask })
    assert.equal(out, '5\ndid it (for the test)\n')
    assert.match(t.asked[0], /^\nthe MCP server "node .*fake-mcp-eras\.mjs\\?"? modern" asks: really it\?\n  Sure \[y\/n\]: $/)
    assert.equal(t.asked[1], '  note [optional]: ')
    const sent = readFileSync(log, 'utf8').trim().split('\n').map((l) => JSON.parse(l))
    assert.deepEqual(sent.map((m) => m.method), ['server/discover', 'tools/list', 'tools/list', 'tools/call', 'tools/call', 'tools/call'])
    for (const m of sent) {
      assert.equal(m.params._meta['io.modelcontextprotocol/protocolVersion'], V)
      assert.deepEqual(m.params._meta['io.modelcontextprotocol/clientCapabilities'], ELICIT)
      assert.deepEqual(m.params._meta['io.modelcontextprotocol/clientInfo'], { name: 'tin', version: '0.1.0' })
    }
    const retry = sent[5]
    assert.notEqual(retry.id, sent[4].id, 'the retry has a new id')
    assert.equal(retry.params.requestState, 'st-it')
    assert.deepEqual(retry.params.inputResponses, { ok: { action: 'accept', content: { sure: true, note: 'for the test' } } })
  } finally {
    delete process.env.FAKE_MCP_LOG
  }
  // nobody to ask: elicitation is not offered, so this server says it cannot ask
  const none = await runTin(`import mcp ${q(`node ${q(eras)} modern`)} {
  extern fn confirm(what: string): Result<string, string>
}
fn main() { match confirm("it") { Ok(t) => print(t), Err(e) => print("err: {e}") } }
`)
  assert.equal(none, 'err: cannot ask: no elicitation\n')
  // a decline at the terminal (an empty answer to a required field)
  const t = terminal([''])
  const declined = await runTin(`import mcp ${q(`node ${q(eras)} modern`)} {
  extern fn confirm(what: string): Result<string, string>
}
fn main() { match confirm("it") { Ok(t) => print(t), Err(e) => print("err: {e}") } }
`, { ask: t.ask })
  assert.equal(declined, 'err: not done: decline\n')
})

test('import mcp, legacy server: initialize after the probe; its elicitation/create request is answered at the terminal', async () => {
  const log = join(dir, 'legacy.log')
  process.env.FAKE_MCP_LOG = log
  try {
    const t = terminal(['yes', ''])
    const out = await runTin(`import mcp ${q(`node ${q(eras)} legacy`)} {
  extern fn confirm(what: string): Result<string, string>
}
fn main() {
  match confirm("that") { Ok(t) => print(t), Err(e) => print("err: {e}") }
}
`, { ask: t.ask })
    assert.equal(out, 'did that\n')
    const sent = readFileSync(log, 'utf8').trim().split('\n').map((l) => JSON.parse(l))
    assert.deepEqual(sent.map((m) => m.method ?? 'answer'), ['server/discover', 'initialize', 'notifications/initialized', 'tools/list', 'tools/list', 'tools/call', 'answer'])
    assert.deepEqual(sent[1].params.capabilities, ELICIT)
    assert.deepEqual(sent[6].result, { action: 'accept', content: { sure: true } })
  } finally {
    delete process.env.FAKE_MCP_LOG
  }
})

test('import mcp: progress and log notifications go to the trace; warnings to stderr without it', async () => {
  for (const era of ['modern', 'legacy']) {
    const lines: string[] = []
    const warns: string[] = []
    const out = await runTin(`import mcp ${q(`node ${q(eras)} ${era}`)} {
  extern fn steps(): string
}
fn main() { print(steps()) }
`, { trace: (l) => lines.push(l), warn: (l) => warns.push(l) })
    assert.equal(out, 'stepped\n')
    assert.deepEqual(lines.map((l) => l.replace(/^\[mcp [^\]]*\] /, '')), ['steps 1/2: half', 'steps 2/2', 'warning: disk almost full'], era)
    assert.deepEqual(warns, [])
    const quiet: string[] = []
    await runTin(`import mcp ${q(`node ${q(eras)} ${era}`)} {\n  extern fn steps(): string\n}\nfn main() { print(steps()) }\n`, { warn: (l) => quiet.push(l) })
    assert.equal(quiet.length, 1)
    assert.match(quiet[0], /warning: disk almost full$/)
  }
})

test('import mcp: a stopped Tin task cancels its call (notifications/cancelled)', async () => {
  for (const era of ['modern', 'legacy']) {
    const log = join(dir, `cancel-${era}.log`)
    process.env.FAKE_MCP_LOG = log
    try {
      const out = await runTin(`import mcp ${q(`node ${q(eras)} ${era}`)} {
  extern fn slow(): string
}
fn main() {
  match spawn slow() |> within(200ms) {
    Some(t) => print(t),
    None => print("gave up"),
  }
}
`)
      assert.equal(out, 'gave up\n')
      for (let i = 0; i < 50 && !readFileSync(log, 'utf8').includes('cancelled'); i++) await new Promise((r) => setTimeout(r, 20))
      const sent = readFileSync(log, 'utf8').trim().split('\n').map((l) => JSON.parse(l))
      const call = sent.find((m) => m.method === 'tools/call')
      const cancelled = sent.find((m) => m.method === 'notifications/cancelled')
      assert.equal(cancelled?.params.requestId, call.id, era)
    } finally {
      delete process.env.FAKE_MCP_LOG
    }
  }
})

test('import mcp over HTTP to a modern server (tin serve): discover, the headers, no session', async () => {
  const { listen } = await import('../src/serve-node.ts')
  const h = served()
  const seen: Request[] = []
  const { server, port } = await listen(() => ({ ...h, fetch: (req: Request, ...rest: any[]) => (seen.push(req.clone()), (h.fetch as any)(req, ...rest)) }) as any, 0)
  try {
    const c = await McpClient.start(`http://127.0.0.1:${port}/mcp`, dir)
    assert.equal(c.era, 'modern')
    assert.equal(c.version, V)
    assert.deepEqual(c.tools.map((t) => t.name), ['Calc', 'Banker', 'add'])
    assert.equal(await c.call('add', { a: 20, b: 22 }, true), 42)
    assert.equal(await c.call('Calc', { prompt: 'add 1 and 2' }, false), 'mock: 3')
    const heads = seen.map((r) => [r.headers.get('mcp-method'), r.headers.get('mcp-name'), r.headers.get('mcp-protocol-version'), r.headers.get('mcp-session-id')])
    assert.deepEqual(heads, [['server/discover', null, V, null], ['tools/list', null, V, null], ['tools/call', 'add', V, null], ['tools/call', 'Calc', V, null]])
    c.close()
  } finally {
    server.close()
  }
})

test('askForm: one question per field; y/n, numbers and choices; an empty required answer declines, no answer cancels', async () => {
  const form = { message: 'Book it?', requestedSchema: { type: 'object', properties: { ok: { type: 'boolean' }, seats: { type: 'integer', title: 'Seats' }, cls: { type: 'string', enum: ['eco', 'biz'] } }, required: ['ok', 'seats'] } }
  let t = terminal(['y', 'two', '2', 'first', 'biz'])
  assert.deepEqual(await askForm('srv', form, t.ask), { action: 'accept', content: { ok: true, seats: 2, cls: 'biz' } })
  assert.equal(t.asked[0], '\nsrv asks: Book it?\n  ok [y/n]: ')
  assert.equal(t.asked[2], '  (a whole number, please)\n  Seats (a number): ')
  assert.equal(t.asked[4], '  (one of the choices, please)\n  cls (eco | biz) [optional]: ')
  t = terminal(['n', ''])
  assert.deepEqual(await askForm('srv', form, t.ask), { action: 'decline' })
  t = terminal([null])
  assert.deepEqual(await askForm('srv', form, t.ask), { action: 'cancel' })
  assert.deepEqual(await askForm('srv', { mode: 'url', message: 'go', url: 'https://x' }, t.ask), { action: 'decline' })
  // what a server shows cannot move the cursor or hide text
  t = terminal(['y'])
  await askForm('srv', { message: 'ok‮?', requestedSchema: { type: 'object', properties: { a: { type: 'boolean' } } } }, t.ask)
  assert.equal(t.asked[0].includes('‮'), false)
  assert.ok(existsSync(dir))
})

test('import mcp over HTTP, legacy server: its question rides the call\'s event stream; the answer is a POST of its own', async () => {
  const { createServer } = await import('node:http')
  const posts: any[] = []
  let answer: (r: any) => void = () => {}
  const srv = createServer(async (req, res) => {
    let body = ''
    for await (const c of req) body += c
    const m = JSON.parse(body)
    posts.push(m)
    if (m.method === 'server/discover') return res.writeHead(404).end()
    if (!m.method) return answer(m.result), res.writeHead(202).end()
    if (m.id === undefined) return res.writeHead(202).end()
    const ok = (result: unknown) => res.writeHead(200, { 'content-type': 'application/json', 'mcp-session-id': 's1' }).end(JSON.stringify({ jsonrpc: '2.0', id: m.id, result }))
    if (m.method === 'initialize') return ok({ protocolVersion: '2025-11-25', capabilities: { tools: {} }, serverInfo: { name: 'legacy-http' } })
    if (m.method === 'tools/list') return ok({ tools: [{ name: 'confirm', inputSchema: { type: 'object', properties: { what: { type: 'string' } } } }] })
    res.writeHead(200, { 'content-type': 'text/event-stream' })
    res.write(`data: ${JSON.stringify({ jsonrpc: '2.0', id: 'q1', method: 'elicitation/create', params: { message: `really ${m.params.arguments.what}?`, requestedSchema: { type: 'object', properties: { sure: { type: 'boolean' } }, required: ['sure'] } } })}\n\n`)
    const r: any = await new Promise((resolve) => (answer = resolve))
    res.end(`data: ${JSON.stringify({ jsonrpc: '2.0', id: m.id, result: { content: [{ type: 'text', text: r.action === 'accept' && r.content.sure ? 'did it' : 'not done' }] } })}\n\n`)
  })
  await new Promise<void>((r) => srv.listen(0, '127.0.0.1', r))
  try {
    const t = terminal(['y'])
    const c = await McpClient.start(`http://127.0.0.1:${(srv.address() as any).port}/mcp`, dir, { ask: t.ask })
    assert.equal(c.era, 'legacy')
    assert.equal(await c.call('confirm', { what: 'it' }, false), 'did it')
    assert.match(t.asked[0], /asks: really it\?/)
    const reply = posts.find((p) => p.id === 'q1' && !p.method)
    assert.deepEqual(reply.result, { action: 'accept', content: { sure: true } })
    assert.deepEqual(posts.find((p) => p.method === 'initialize').params.capabilities, ELICIT)
  } finally {
    srv.close()
  }
})
