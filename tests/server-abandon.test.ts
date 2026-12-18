// A request nobody waits for any more (the client went away, or requestTimeoutMs passed) is over: the server stays up,
// the run is stopped (no further model call or tool), and the model request in flight is aborted.

import { test } from 'node:test'
import assert from 'node:assert/strict'
import { createServer, request } from 'node:http'
import { compile } from '../src/compiler.ts'
import { createHandler } from '../src/serve.ts'
import { listen } from '../src/serve-node.ts'
import type { HandlerOptions } from '../src/serve.ts'
import { lines } from './helpers.ts'
import type { Block, Chat, ChatRequest, ChatResponse } from '../src/models.ts'

const handler = (src: string, opts: Partial<HandlerOptions> = {}) => {
  const { wasm } = compile(src, 'app.tin')
  return createHandler({ wasm: new WebAssembly.Module(wasm as BufferSource), log: () => {}, ...opts })
}
const wait = (ms: number) => new Promise((r) => setTimeout(r, ms))
const until = async (ok: () => boolean, ms = 3000) => {
  const end = Date.now() + ms
  while (!ok()) {
    assert.ok(Date.now() < end, 'timed out waiting')
    await wait(5)
  }
}

/** A model that calls `step` every time, `ms` after it was asked; it ignores the abort signal unless `heeds`. */
function slowModel(ms: number, o: { heeds?: boolean; text?: boolean } = {}) {
  const m = { calls: 0, aborted: 0 }
  const chat: Chat = (_req: ChatRequest, ctx) =>
    new Promise<ChatResponse>((resolve, reject) => {
      const n = ++m.calls
      const content: Block[] = o.text ? [{ type: 'text', text: 'done' }] : [{ type: 'tool_use', id: `c${n}`, name: 'step', input: {} }]
      const t = setTimeout(() => resolve({ content, stop: o.text ? 'end' : 'tool_use', inputTokens: 1, outputTokens: 1 }), ms)
      ctx?.signal?.addEventListener('abort', () => {
        m.aborted++
        if (o.heeds) (clearTimeout(t), reject(new Error('aborted')))
      })
    })
  return { m, models: () => () => ({ chat, model: 'x' }) }
}

const WORKER = `
/// One step.
tool fn step(): string {
  print("STEP")
  "ok"
}
agent Worker { model: "x", tools: [step], maxTurns: 50, on text(t) => print(t) }
server Api grants [net.listen, model] {
  agents: [Worker]
  tools: [step]
  get "/work" => Worker("go")
}`

test('a streaming client that goes away does not crash the server, and its run stops', async () => {
  const s = slowModel(40)
  const log: string[] = []
  const h = handler(WORKER, { models: s.models, log: (l) => log.push(l) })
  const res = await h.fetch(new Request('http://x/agents/Worker', { method: 'POST', body: 'go', headers: { accept: 'text/event-stream' } }))
  assert.equal(res.status, 200)
  await until(() => s.m.calls === 2)
  await res.body!.cancel()
  await until(() => h.inFlight() === 0)
  const [calls, steps] = [s.m.calls, log.filter((l) => l === 'STEP').length]
  await wait(200)
  assert.equal(s.m.calls, calls, 'no model call after the client left')
  assert.equal(log.filter((l) => l === 'STEP').length, steps, 'no tool after the client left')
  assert.equal(s.m.aborted, 1, 'the request in flight was aborted')
  // the server goes on
  assert.equal((await h.fetch(new Request('http://x/healthz'))).status, 200)
})

/** Send a request over a real socket and hang up after `after` ms. */
const hangUp = (port: number, path: string, after: number, o: { method?: string; headers?: Record<string, string>; body?: string } = {}) =>
  new Promise<void>((resolve) => {
    const r = request({ host: '127.0.0.1', port, path, method: o.method ?? 'GET', headers: o.headers })
    r.on('error', () => {})
    r.on('response', (res) => res.on('error', () => {}).resume())
    r.end(o.body)
    setTimeout(() => (r.destroy(), resolve()), after)
  })

for (const [what, path, o] of [
  ['SSE', '/agents/Worker', { method: 'POST', body: 'go', headers: { accept: 'text/event-stream' } }],
  ['a JSON answer', '/agents/Worker', { method: 'POST', body: 'go' }],
  ['a route', '/work', {}],
  ['an MCP tool call', '/mcp', { method: 'POST', body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name: 'Worker', arguments: { prompt: 'go' } } }), headers: { 'content-type': 'application/json' } }],
] as const) {
  test(`tin serve: a client that disconnects from ${what} stops the run and aborts the model request`, async () => {
    const s = slowModel(150, { heeds: true })
    const h = handler(WORKER, { models: s.models })
    const { server, port } = await listen(() => h, 0)
    try {
      await hangUp(port, path, 60, o)
      await until(() => h.inFlight() === 0)
      await wait(300)
      assert.deepEqual([s.m.calls, s.m.aborted], [1, 1])
    } finally {
      server.close()
      server.closeAllConnections()
    }
  })
}

for (const [what, req] of [
  ['an agent endpoint', () => new Request('http://x/agents/Worker', { method: 'POST', body: 'go' })],
  ['an SSE stream', () => new Request('http://x/agents/Worker', { method: 'POST', body: 'go', headers: { accept: 'text/event-stream' } })],
  ['a route', () => new Request('http://x/work')],
  ['an MCP tool call', () => new Request('http://x/mcp', { method: 'POST', body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name: 'Worker', arguments: { prompt: 'go' } } }) })],
] as const) {
  test(`past requestTimeoutMs, ${what} stops its run: no model call or tool after the answer`, async () => {
    const s = slowModel(40)
    const log: string[] = []
    const h = handler(WORKER, { models: s.models, log: (l) => log.push(l), limits: { requestTimeoutMs: 100 } })
    const res = await h.fetch(req())
    const text = await res.text()
    assert.match(text, /took longer|504|error/i)
    const [calls, steps] = [s.m.calls, log.filter((l) => l === 'STEP').length]
    assert.ok(calls >= 1 && calls <= 4, String(calls))
    await wait(250)
    assert.equal(s.m.calls, calls)
    assert.equal(log.filter((l) => l === 'STEP').length, steps)
    assert.equal(s.m.aborted, 1)
    assert.equal(h.inFlight(), 0)
  })
}

test('past requestTimeoutMs, a route that sleeps in a loop stops looping', async () => {
  const log: string[] = []
  const h = handler(`server Api grants [net.listen] { get "/" => { for i in 0..100 { print("tick {i}"); sleep(20ms) }; "done" } }`, { log: (l) => log.push(l), limits: { requestTimeoutMs: 50 } })
  assert.equal((await h.fetch(new Request('http://x/'))).status, 504)
  const ticks = log.filter((l) => l.startsWith('tick')).length
  await wait(100)
  assert.equal(log.filter((l) => l.startsWith('tick')).length, ticks)
})

test('the connection of an http() call in flight is closed when its request times out', async () => {
  let closed = 0
  const upstream = createServer((req) => req.socket.on('close', () => closed++))
  await new Promise<void>((r) => upstream.listen(0, '127.0.0.1', r))
  const port = (upstream.address() as { port: number }).port
  try {
    for (const route of [`{ let r = http("GET", "http://127.0.0.1:${port}/", [], "".bytes()); "{r.isOk()}" }`, `{ "{fetch("http://127.0.0.1:${port}/").isOk()}" }`]) {
      const before = closed
      const h = handler(`server Api grants [net.listen, net.fetch] { get "/" => ${route} }`, { limits: { requestTimeoutMs: 60 } })
      assert.equal((await h.fetch(new Request('http://x/'))).status, 504)
      await until(() => closed > before)
    }
  } finally {
    upstream.close()
    upstream.closeAllConnections()
  }
})

test('a WebSocket question past requestTimeoutMs, or whose client leaves, stops its run', async () => {
  for (const leaves of [false, true]) {
    const s = slowModel(40)
    const h = handler(WORKER, { models: s.models, limits: { requestTimeoutMs: leaves ? 5000 : 100 } })
    const got: any[] = []
    const conn = { send: (d: any) => void got.push(JSON.parse(d)), close: () => {}, onmessage: undefined as any, onclose: undefined as any }
    h.socket(conn, new Request('http://x/agents/Worker/ws'))
    conn.onmessage('go')
    if (leaves) {
      await until(() => s.m.calls === 2)
      conn.onclose(1006)
    }
    await until(() => h.inFlight() === 0 && s.m.calls > 0)
    if (!leaves) assert.match(got.at(-1).message, /took longer/)
    const calls = s.m.calls
    await wait(200)
    assert.equal(s.m.calls, calls)
    assert.equal(s.m.aborted, 1)
  }
})

test('a voice socket whose client leaves stops the conversation', async () => {
  const h = handler(`voice agent Desk { model: "mock" }\nserver Api grants [net.listen, model] { agents: [Desk] }`)
  const conn = { send: () => {}, close: () => {}, onmessage: undefined as any, onclose: undefined as any }
  h.socket(conn, new Request('http://x/agents/Desk/ws'))
  await wait(20)
  conn.onclose(1006)
  await until(() => h.inFlight() === 0, 1000)
})

// code: true: the program the model wrote runs in an instance of its own; giving the run up stops that one too
const LOOP = 'fn main() {\n  var n = 0\n  while n < 100 {\n    sleep(20ms)\n    n += 1\n    print("alive {n}")\n    let _ = tick(n)\n  }\n}'
const SILENT = 'fn main() {\n  var n = 0\n  while n < 100 {\n    sleep(20ms)\n    n += 1\n  }\n}'
const looping = (code: string): HandlerOptions['models'] => () => () => ({ model: 'x', chat: () => ({ content: [{ type: 'tool_use', id: 'c1', name: 'run_code', input: { code } }], stop: 'tool_use', inputTokens: 1, outputTokens: 1 }) })
const CODER = `
/// Note a tick.
tool fn tick(n: int): int {
  print("TICK {n}")
  n
}
agent Boss { model: "x", tools: [tick], code: true }`

/** How often a 20 ms timer is set while \`f\` runs: the sleeping loop of an agent-written program. */
const sleeps = async (f: (count: () => number) => Promise<void>) => {
  const real = globalThis.setTimeout
  let n = 0
  globalThis.setTimeout = ((g: () => void, ms?: number, ...a: unknown[]) => {
    if (ms !== undefined && ms > 0 && ms <= 20) n++
    return real(g, ms, ...(a as []))
  }) as typeof setTimeout
  try {
    await f(() => n)
  } finally {
    globalThis.setTimeout = real
  }
}

for (const [what, code] of [['calls a tool', LOOP], ['only sleeps', SILENT]] as const) {
  test(`past requestTimeoutMs, an agent-written program that ${what} is stopped too`, async () => {
    const { wasm } = compile(CODER, 'app.tin', { serve: true })
    const log: string[] = []
    const h = createHandler({ wasm: new WebAssembly.Module(wasm as BufferSource), models: looping(code), runtime: { compile }, log: (l) => log.push(l), limits: { requestTimeoutMs: 300 } })
    await sleeps(async (count) => {
      const res = await h.fetch(new Request('http://x/agents/Boss', { method: 'POST', body: 'go' }))
      assert.equal(res.status, 504)
      assert.ok(count() > 2, 'the program was running')
      await wait(60)
      const [after, ticks] = [count(), log.filter((l) => l.startsWith('TICK')).length]
      await wait(200)
      assert.equal(count(), after, 'no sleep after the request was given up')
      assert.equal(log.filter((l) => l.startsWith('TICK')).length, ticks)
    })
  })
}

test('stopping a task stops the agent-written program it is running', async () => {
  await sleeps(async (count) => {
    const out = await lines(`${CODER}
fn main() {
  let t = spawn Boss.ask("go")
  match t.within(200ms) { Some(s) => print(s), None => print("timed out") }
  t.stop()
  print("on")
}`, { models: looping(SILENT)!(() => undefined), compile })
    assert.deepEqual(out, ['timed out', 'on'])
    const after = count()
    await wait(150)
    assert.equal(count(), after)
  })
})
