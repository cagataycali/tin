// A guarded tool on a server (src/serve-approve.ts, src/serve.ts): TIN_APPROVE in the server's own environment says yes
// in advance; an agent's WebSocket (text and voice) asks its client and waits for the answer on the same socket; a
// request with no way to ask is denied, and the tool result, the reply and the log say why. Offline: mock models.
// Native servers (tin build --native, tinc serve: src/wasi-endpoints.ts APPROVE_FNS) are held to the same at the end.
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { spawn, spawnSync } from 'node:child_process'
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { createServer as createNetServer } from 'node:net'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { compile } from '../src/compiler.ts'
import { createHandler } from '../src/serve.ts'
import type { HandlerOptions } from '../src/serve.ts'
import { listen } from '../src/serve-node.ts'
import { approvalNote, isLoopback, nobodyToAsk } from '../src/serve-approve.ts'
import type { Block, Chat, ModelResolver } from '../src/models.ts'
import { MemoryExporter, SimpleProcessor, Tracer } from '../src/otel.ts'
import { nativeAvailable } from '../src/native.ts'
import { nativeTinc } from './tinc-native.ts'

const ROOT = join(import.meta.dirname, '..')
const J = (v: unknown) => JSON.stringify(v)

const APP = `/// Close a door.
guarded tool fn close(door: string): string {
  print("CLOSED {door}")
  "closed {door}"
}
/// Lock a door.
guarded tool fn lock(door: string): string {
  print("LOCKED {door}")
  "locked {door}"
}
/// Looks after the doors.
agent Helper {
  model: "mock"
  tools: [close, lock]
}
voice agent Porter {
  model: "mock"
  tools: [close, lock]
}
server App grants [net.listen, model] {
  ws "/talk" = Porter
  get "/shut" (req) => match approve close("gate") {
    Ok(s) => s
    Err(e) => e
  }
  agents: [Helper, Porter]
}
`

/** A served APP: its log lines, and the port it listens on. */
async function serve(opts: Partial<HandlerOptions> = {}, src = APP) {
  const lines: string[] = []
  const h = createHandler({ wasm: new WebAssembly.Module(compile(src, 'app.tin').wasm as BufferSource), log: (l) => lines.push(l), ...opts })
  const { server, port } = await listen(() => h, 0)
  return { h, port, lines, ran: () => lines.filter((l) => /^(CLOSED|LOCKED) /.test(l)), close: () => (server.closeAllConnections?.(), server.close()) }
}

/**
 * One socket conversation: `open` sends the first messages, `on` sees every JSON event (and may answer). Ends when the
 * server closes the socket, when `on` returns true, or after `ms`.
 */
function converse(port: number, path: string, open: (ws: WebSocket) => void, on: (e: any, ws: WebSocket) => boolean | void = () => {}, ms = 10_000): Promise<{ events: any[]; close?: number }> {
  return new Promise((resolve) => {
    const ws = new WebSocket(`ws://127.0.0.1:${port}${path}`)
    ws.binaryType = 'arraybuffer'
    const events: any[] = []
    const timer = setTimeout(() => (ws.close(), resolve({ events })), ms)
    ws.onopen = () => open(ws)
    ws.onmessage = (m) => {
      if (typeof m.data !== 'string') return
      let e: any
      try {
        e = JSON.parse(m.data)
      } catch {
        e = { text: m.data }
      }
      events.push(e)
      if (on(e, ws)) (clearTimeout(timer), ws.close(), resolve({ events }))
    }
    ws.onclose = (e) => (clearTimeout(timer), resolve({ events, close: e.code }))
    ws.onerror = () => {}
  })
}
const types = (events: any[]) => events.map((e) => e.type)
const done = (e: any) => e.type === 'done' || (e.type === 'error' && e.id === undefined)

// ── a text agent's socket ─────────────────────────────────────────────────────────────────────────────────────────

test('text socket: the client is asked; yes runs the tool, no does not, and the tool_result says which', async () => {
  const s = await serve()
  try {
    for (const path of ['/agents/Helper/ws']) {
      const r = await converse(s.port, path, (ws) => ws.send("close and lock 'front'"), (e, ws) => {
        if (e.type === 'approve') ws.send(J({ type: 'approve', id: e.id, ok: e.tool === 'close' }))
        return done(e)
      })
      assert.deepEqual(types(r.events), ['tool', 'tool', 'approve', 'tool_result', 'approve', 'tool_result', 'text', 'done'], J(r.events))
      assert.deepEqual(r.events[2], { type: 'approve', id: 'a1', tool: 'close', input: { door: 'front' } })
      assert.deepEqual(r.events[3], { type: 'tool_result', name: 'close', output: 'closed front', ok: true })
      assert.equal(r.events[4].id, 'a2')
      assert.equal(r.events[4].tool, 'lock')
      assert.deepEqual(r.events[5], { type: 'tool_result', name: 'lock', output: 'Tool call not approved. Do not retry it; continue without it.', ok: false })
      assert.equal(r.events.at(-1).text, 'mock: closed front; not approved, nothing was done')
    }
    assert.deepEqual(s.ran(), ['CLOSED front'])
    assert.ok(s.lines.includes('approved guarded tool close: yes over /agents/Helper/ws'), s.lines.join('\n'))
    assert.ok(s.lines.includes('denied guarded tool lock: no over /agents/Helper/ws'), s.lines.join('\n'))
  } finally {
    s.close()
  }
})

test('text socket: two guarded calls of one reply are asked one at a time; ids are the socket\'s own, and a ws route asks too', async () => {
  const src = APP.replace('ws "/talk" = Porter', 'ws "/talk" = Porter\n  ws "/chat" = Helper')
  const s = await serve({}, src)
  try {
    for (const path of ['/chat', '/agents/Helper/ws']) {
      let open = 0
      let most = 0
      const r = await converse(s.port, path, (ws) => ws.send("close and lock 'a'"), (e, ws) => {
        if (e.type === 'approve') {
          most = Math.max(most, ++open)
          // answered later: the second question must still wait for this answer
          setTimeout(() => (open--, ws.send(J({ type: 'approve', id: e.id, ok: true }))), 50)
        }
        return done(e)
      })
      assert.equal(most, 1, J(r.events))
      assert.deepEqual(r.events.filter((e) => e.type === 'approve').map((e) => [e.id, e.tool]), [['a1', 'close'], ['a2', 'lock']], path)
      assert.equal(r.events.at(-1).type, 'done')
    }
    assert.deepEqual(s.ran().sort(), ['CLOSED a', 'CLOSED a', 'LOCKED close and lock \'a\'', 'LOCKED close and lock \'a\''])
  } finally {
    s.close()
  }
})

test('text socket: no answer in approveTimeoutMs is a no; the question is withdrawn, and a late answer is an error', async () => {
  const s = await serve({ limits: { approveTimeoutMs: 200 } })
  try {
    let id = ''
    const r = await converse(s.port, '/agents/Helper/ws', (ws) => ws.send("close 'x'"), (e, ws) => {
      if (e.type === 'approve') id = e.id
      if (e.type === 'approve_closed') ws.send(J({ type: 'approve', id, ok: true }))
      return e.type === 'error'
    })
    assert.deepEqual(types(r.events), ['tool', 'approve', 'approve_closed', 'tool_result', 'text', 'done', 'error'], J(r.events))
    assert.deepEqual(r.events[2], { type: 'approve_closed', id: 'a1', message: 'no answer within 0.2 s: not approved' })
    assert.equal(r.events[3].output, 'Tool call not approved: nobody answered within 0.2 s. Do not retry it; continue without it.')
    assert.equal(r.events[5].text, 'mock: not approved, nothing was done (nobody answered within 0.2 s)')
    assert.deepEqual(r.events[6], { type: 'error', message: 'no question with id "a1" is open on this socket (answered already, withdrawn, or never asked here)', id: 'a1' })
    assert.deepEqual(s.ran(), [])
    assert.ok(s.lines.includes('denied guarded tool close: nobody answered within 0.2 s over /agents/Helper/ws'), s.lines.join('\n'))
  } finally {
    s.close()
  }
})

test('text socket: while a question waits, the prompt\'s own time limit stands still', async () => {
  const s = await serve({ limits: { requestTimeoutMs: 300, approveTimeoutMs: 5000 } })
  try {
    const r = await converse(s.port, '/agents/Helper/ws', (ws) => ws.send("close 'slow'"), (e, ws) => {
      if (e.type === 'approve') setTimeout(() => ws.send(J({ type: 'approve', id: e.id, ok: true })), 700)
      return done(e)
    })
    assert.equal(r.events.at(-1).type, 'done', J(r.events))
    assert.deepEqual(s.ran(), ['CLOSED slow'])
  } finally {
    s.close()
  }
})

test('text socket: a client that goes away while asked is a no, and its conversation stops (no further model call)', async () => {
  let calls = 0
  const chat: Chat = (req) => {
    calls++
    const last = req.messages.at(-1)!.content
    if (last.some((b) => b.type === 'tool_result')) return { content: [{ type: 'text', text: 'after' }], stop: 'end', inputTokens: 1, outputTokens: 1 }
    const content: Block[] = [{ type: 'tool_use', id: 'c1', name: 'close', input: { door: 'd' } }]
    return { content, stop: 'tool_use', inputTokens: 1, outputTokens: 1 }
  }
  const models: ModelResolver = () => ({ chat, model: 'script' })
  const s = await serve({ models: () => models }, APP.replace('model: "mock"\n  tools', 'model: "script"\n  tools'))
  try {
    const r = await converse(s.port, '/agents/Helper/ws', (ws) => ws.send('close it'), (e) => e.type === 'approve')
    assert.deepEqual(types(r.events), ['tool', 'approve'])
    await new Promise((r) => setTimeout(r, 300))
    assert.equal(calls, 1, 'the model is not asked again for a conversation nobody is in')
    assert.deepEqual(s.ran(), [])
    assert.equal(s.h.inFlight(), 0)
    assert.ok(s.lines.includes('denied guarded tool close: the conversation on /agents/Helper/ws stopped before an answer'), s.lines.join('\n'))
  } finally {
    s.close()
  }
})

test('text socket: an answer with an unknown id, a malformed one, or one sent on another socket is an error and changes nothing', async () => {
  const s = await serve()
  try {
    let other: { events: any[] } | undefined
    const r = await converse(s.port, '/agents/Helper/ws', (ws) => ws.send("close 'door'"), (e, ws) => {
      if (e.type === 'approve') {
        void (async () => {
          // another socket of the same agent cannot answer this one's question (its ids are its own)
          other = await converse(s.port, '/agents/Helper/ws', (o) => o.send(J({ type: 'approve', id: e.id, ok: true })), (x) => x.type === 'error')
          ws.send(J({ type: 'approve', id: 'a9', ok: true }))
          ws.send(J({ type: 'approve', id: e.id, ok: 'yes' }))
          ws.send(J({ type: 'approve', ok: true }))
          await new Promise((r) => setTimeout(r, 100))
          assert.deepEqual(s.ran(), [], 'nothing ran on a wrong answer')
          ws.send(J({ type: 'approve', id: e.id, ok: true }))
        })()
      }
      return e.type === 'done'
    })
    assert.deepEqual(other!.events, [{ type: 'error', message: 'no question with id "a1" is open on this socket (answered already, withdrawn, or never asked here)', id: 'a1' }])
    const errors = r.events.filter((e) => e.type === 'error')
    assert.deepEqual(errors.map((e) => e.id), ['a9', 'a1', undefined])
    assert.match(errors[0].message, /^no question with id "a9" is open/)
    assert.match(errors[1].message, /"ok" must be true or false/)
    assert.match(errors[2].message, /"id" must be the question's id/)
    assert.equal(r.events.at(-1).type, 'done')
    assert.deepEqual(s.ran(), ['CLOSED door'])
  } finally {
    s.close()
  }
})

// ── a voice agent's socket ────────────────────────────────────────────────────────────────────────────────────────

test('voice socket: asked on the socket, answered after the input ended; yes runs, no does not, and the call goes on', async () => {
  const s = await serve()
  try {
    for (const [path, slow] of [['/talk', 2500], ['/agents/Porter/ws', 10]] as const) {
      const before = s.ran().length
      const r = await converse(s.port, path, (ws) => {
        ws.send(J({ type: 'text', text: "close and lock 'back'" }))
        ws.send(J({ type: 'end' }))
      }, (e, ws) => {
        // slower than the session's idle time after the input ended (2 s): the call waits for the tools
        if (e.type === 'approve') setTimeout(() => ws.send(J({ type: 'approve', id: e.id, ok: e.tool === 'lock' })), e.tool === 'close' ? slow : 10)
      }, 15_000)
      const t = types(r.events).filter((x) => ['tool', 'approve', 'tool_result', 'done', 'error'].includes(x))
      assert.deepEqual(t, ['tool', 'tool', 'approve', 'tool_result', 'approve', 'tool_result', 'done'], `${path}: ${J(r.events)}`)
      assert.deepEqual(r.events.filter((e) => e.type === 'approve').map((e) => [e.id, e.tool]), [['a1', 'close'], ['a2', 'lock']])
      assert.deepEqual(r.events.filter((e) => e.type === 'tool_result').map((e) => [e.name, e.ok]), [['close', false], ['lock', true]])
      assert.match(r.events.at(-1).transcript, /assistant: mock: not approved, nothing was done; locked /, J(r.events))
      assert.equal(r.close, 1000)
      assert.deepEqual(s.ran().slice(before).map((l) => l.split(' ')[0]), ['LOCKED'])
    }
  } finally {
    s.close()
  }
})

test('voice socket: no answer in time is a no and the call is answered; a client that leaves stops the call; a wrong answer is an error', async () => {
  const s = await serve({ limits: { approveTimeoutMs: 300 } })
  try {
    const late = await converse(s.port, '/talk', (ws) => {
      ws.send(J({ type: 'text', text: "close 'x'" }))
      ws.send(J({ type: 'end' }))
    }, (e, ws) => {
      if (e.type === 'approve') ws.send(J({ type: 'approve', id: 'nope', ok: true }))
    })
    const t = types(late.events)
    assert.ok(t.indexOf('approve') < t.indexOf('approve_closed') && t.indexOf('approve_closed') < t.indexOf('tool_result'), J(late.events))
    assert.deepEqual(late.events.find((e) => e.type === 'error'), { type: 'error', message: 'no question with id "nope" is open on this socket (answered already, withdrawn, or never asked here)', id: 'nope' })
    assert.match(late.events.find((e) => e.type === 'tool_result').output, /^Tool call not approved: nobody answered within 0\.3 s\./)
    assert.equal(late.events.at(-1).type, 'done')
    // the client leaves while asked
    const gone = await converse(s.port, '/talk', (ws) => ws.send(J({ type: 'text', text: "lock 'y'" })), (e) => e.type === 'approve')
    assert.deepEqual(types(gone.events).filter((x) => x !== 'partial' && x !== 'transcript'), ['hello', 'tool', 'approve'])
    await new Promise((r) => setTimeout(r, 300))
    assert.deepEqual(s.ran(), [])
    assert.equal(s.h.inFlight(), 0, 'the call ended with its client')
    assert.ok(s.lines.includes('denied guarded tool lock: the conversation on /talk stopped before an answer'), s.lines.join('\n'))
  } finally {
    s.close()
  }
})

// ── TIN_APPROVE ────────────────────────────────────────────────────────────────────────────────────────────────────

const post = (port: number, path: string, body: string, headers: Record<string, string> = {}) => fetch(`http://127.0.0.1:${port}${path}`, { method: 'POST', body, headers }).then((r) => r.text())

test('TIN_APPROVE in the server\'s environment: the tools it names run without asking, the rest are asked or denied', async () => {
  const s = await serve({ env: { TIN_APPROVE: 'close,unknown' } })
  try {
    assert.deepEqual(s.lines, ['TIN_APPROVE=close,unknown: close runs without asking, for anyone who can reach this server; unknown is not a guarded tool of this program'])
    const r = JSON.parse(await post(s.port, '/agents/Helper', "close and lock 'z'"))
    assert.deepEqual(r.denied.map((d: any) => d.tool), ['lock'])
    assert.deepEqual(s.ran(), ['CLOSED z'])
    assert.ok(s.lines.includes('approved guarded tool close: TIN_APPROVE'), s.lines.join('\n'))
    // on a socket the tool it does not name is still asked
    const w = await converse(s.port, '/agents/Helper/ws', (ws) => ws.send("close and lock 'w'"), (e, ws) => {
      if (e.type === 'approve') ws.send(J({ type: 'approve', id: e.id, ok: true }))
      return done(e)
    })
    assert.deepEqual(w.events.filter((e) => e.type === 'approve').map((e) => e.tool), ['lock'])
    assert.equal(await (await fetch(`http://127.0.0.1:${s.port}/shut`)).text(), 'closed gate', 'approve f() in a route too')
  } finally {
    s.close()
  }
  const all = await serve({ env: { TIN_APPROVE: 'all' }, host: '0.0.0.0' })
  try {
    assert.deepEqual(all.lines, [
      'TIN_APPROVE=all: close and lock run without asking, for anyone who can reach this server',
      'warning: this server listens on 0.0.0.0, not only on this machine: anyone who can reach it can make close and lock run with no person saying yes. Set TIN_APPROVE only for tools you would run for anyone who can reach the server.',
    ])
    assert.equal(JSON.parse(await post(all.port, '/agents/Helper', "close and lock 'q'")).denied, undefined)
    assert.deepEqual(all.ran().length, 2)
  } finally {
    all.close()
  }
})

test('TIN_APPROVE from a platform\'s environment (Workers, tin.ad secrets) is said at the first request that brings it', async () => {
  const lines: string[] = []
  const h = createHandler({ wasm: new WebAssembly.Module(compile(APP, 'app.tin').wasm as BufferSource), log: (l) => lines.push(l) })
  assert.deepEqual(lines, [])
  const r = await h.fetch(new Request('http://x/shut'), { TIN_APPROVE: 'close' })
  assert.equal(await r.text(), 'closed gate')
  assert.equal(lines[0], 'TIN_APPROVE=close: close runs without asking, for anyone who can reach this server')
  await h.fetch(new Request('http://x/shut'), { TIN_APPROVE: 'close' })
  assert.equal(lines.filter((l) => l.startsWith('TIN_APPROVE=')).length, 1, 'said once')
})

test('approvalNote: what a server says about its TIN_APPROVE, and when it warns', () => {
  assert.deepEqual(approvalNote(['a'], undefined), [])
  assert.deepEqual(approvalNote(['a'], 'none'), ['TIN_APPROVE=none: no guarded tool runs without asking'])
  assert.deepEqual(approvalNote([], 'all'), ['TIN_APPROVE=all: no guarded tool runs without asking (this program has none)'])
  assert.deepEqual(approvalNote(['a', 'b', 'c'], 'all', '127.0.0.1'), ['TIN_APPROVE=all: a, b and c run without asking, for anyone who can reach this server'])
  assert.deepEqual(approvalNote(['a'], 'x, y', '::1'), ['TIN_APPROVE=x, y: no guarded tool runs without asking; x and y are not guarded tools of this program'])
  for (const h of ['127.0.0.1', '127.1.2.3', 'localhost', '::1', '[::1]']) assert.equal(isLoopback(h), true, h)
  for (const h of ['0.0.0.0', '::', '192.168.1.5', 'example.com']) assert.equal(isLoopback(h), false, h)
  assert.equal(approvalNote(['a'], 'a', '192.168.1.5').length, 2)
  assert.equal(nobodyToAsk({ where: 'a POST to /agents/H', ways: ['ask over /agents/H/ws', 'through MCP'] }, 'rm'), "a POST to /agents/H has no way to ask a person; ask over /agents/H/ws, through MCP, or set TIN_APPROVE=rm in the server's environment")
})

test('the tin.approve span event of a request says who decided (TIN_APPROVE, or nobody) and why a call was denied', async () => {
  const mem = new MemoryExporter()
  const p = new SimpleProcessor(mem)
  const tracer = new Tracer(p, { attrs: { 'service.name': 't' } })
  p.tracer = tracer
  const s = await serve({ env: { TIN_APPROVE: 'lock' }, telemetry: { tracer, captureContent: false, flush: () => p.flush(), shutdown: () => p.shutdown() } })
  try {
    await post(s.port, '/agents/Helper', "close and lock 'p'")
    await p.flush()
    const seen = mem.spans.flatMap((x) => x.events).filter((e) => e.name === 'tin.approve').map((e) => [e.attrs['tin.approve.tool'], e.attrs['tin.approve.decision'], e.attrs['tin.approve.via'], e.attrs['tin.approve.reason'] ?? ''])
    assert.deepEqual(seen.sort(), [
      ['close', 'denied', 'none', "a POST to /agents/Helper has no way to ask a person; ask over /agents/Helper/ws, through MCP, or set TIN_APPROVE=close in the server's environment"],
      ['lock', 'allowed', 'env', ''],
    ])
  } finally {
    s.close()
  }
})

// ── requests with no way to ask ───────────────────────────────────────────────────────────────────────────────────

test('a POST (JSON or SSE), a route and a ws handler route cannot ask: denied, with the reason in the tool result, the reply and the log', async () => {
  const src = APP.replace('agents: [Helper, Porter]', 'agents: [Helper, Porter]\n  ws "/raw" {\n    message(c, m) {\n      c.send(match approve lock("raw") { Ok(s) => s, Err(e) => e }).or(0)\n    }\n  }')
  const s = await serve({}, src)
  const why = "a POST to /agents/Helper has no way to ask a person; ask over /agents/Helper/ws, through MCP, or set TIN_APPROVE=close in the server's environment"
  try {
    const r = JSON.parse(await post(s.port, '/agents/Helper', "close 'j'"))
    assert.equal(r.text, `mock: not approved, nothing was done (${why})`)
    assert.deepEqual(r.denied, [{ tool: 'close', why }])
    const sse = await post(s.port, '/agents/Helper', "close 'k'", { accept: 'text/event-stream' })
    const events = [...sse.matchAll(/event: (\w+)\ndata: (.*)\n\n/g)].map((m) => [m[1], JSON.parse(m[2])])
    assert.deepEqual(events.map((e) => e[0]), ['tool', 'tool_result', 'text', 'done'])
    assert.deepEqual(events[1][1], { name: 'close', output: `Tool call not approved: ${why}. Do not retry it; continue without it.`, ok: false })
    assert.deepEqual(events[3][1].denied, [{ tool: 'close', why }])
    assert.equal(await (await fetch(`http://127.0.0.1:${s.port}/shut`)).text(), 'denied: close')
    const raw = await converse(s.port, '/raw', (ws) => ws.send('hi'), () => true)
    assert.deepEqual(raw.events, [{ text: 'denied: lock' }]) // the program's own protocol
    assert.deepEqual(s.ran(), [])
    assert.ok(s.lines.includes(`denied guarded tool close: ${why}`), s.lines.join('\n'))
    assert.ok(s.lines.includes("denied guarded tool close: a GET to /shut has no way to ask a person; set TIN_APPROVE=close in the server's environment"), s.lines.join('\n'))
    assert.ok(s.lines.includes("denied guarded tool lock: a ws handler route has no way to ask a person; set TIN_APPROVE=lock in the server's environment"), s.lines.join('\n'))
  } finally {
    s.close()
  }
})

// ── tin serve itself ──────────────────────────────────────────────────────────────────────────────────────────────

function tinServe(dir: string, args: string[], env: Record<string, string | undefined>): Promise<{ base: string; out: () => string; stop: () => void }> {
  return new Promise((resolve, reject) => {
    const p = spawn(process.execPath, [join(ROOT, 'bin/tin'), 'serve', 'app.tin', '--port', '0', ...args], { cwd: dir, env: { ...process.env, TIN_APPROVE: undefined, TIN_MESH_SCOUTING: 'off', ...env } as NodeJS.ProcessEnv })
    let out = ''
    const timer = setTimeout(() => (p.kill(), reject(new Error(`no listing after 60 s:\n${out}`))), 60_000)
    const on = (d: Buffer) => {
      out += d
      const m = / on (http:\/\/[^:]+:\d+)/.exec(out)
      if (m && out.includes('Ctrl+C stops')) (clearTimeout(timer), resolve({ base: m[1].replace('localhost', '127.0.0.1'), out: () => out, stop: () => p.kill('SIGTERM') }))
    }
    p.stdout.on('data', on)
    p.stderr.on('data', on)
    p.on('exit', (code) => (clearTimeout(timer), reject(new Error(`tin serve exited (${code}):\n${out}`))))
  })
}

test('tin serve: TIN_APPROVE from the environment is said at start (with a warning beyond this machine), and works; a .env cannot set it', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'tin-serve-approve-'))
  writeFileSync(join(dir, 'app.tin'), APP)
  try {
    const local = await tinServe(dir, [], { TIN_APPROVE: 'close' })
    try {
      assert.match(local.out(), /^TIN_APPROVE=close: close runs without asking, for anyone who can reach this server\n/m)
      assert.doesNotMatch(local.out(), /warning/)
      const r = JSON.parse(await (await fetch(local.base + '/agents/Helper', { method: 'POST', body: "close and lock 'c'" })).text())
      assert.deepEqual(r.denied.map((d: any) => d.tool), ['lock'])
      await new Promise((r) => setTimeout(r, 100))
      assert.match(local.out(), /^CLOSED c$/m)
      assert.doesNotMatch(local.out(), /^LOCKED/m)
    } finally {
      local.stop()
    }
    const open = await tinServe(dir, ['--host', '0.0.0.0'], { TIN_APPROVE: 'all' })
    try {
      assert.match(open.out(), /^TIN_APPROVE=all: close and lock run without asking, for anyone who can reach this server\nwarning: this server listens on 0\.0\.0\.0, not only on this machine: anyone who can reach it can make close and lock run with no person saying yes\./m)
    } finally {
      open.stop()
    }
    // a project's .env is not the user's word: nothing is pre-approved, and the start says it was ignored
    writeFileSync(join(dir, '.env'), 'TIN_APPROVE=all\n')
    const env = await tinServe(dir, [], {})
    try {
      assert.match(env.out(), /ignored TIN_APPROVE in \.env: a project's file cannot approve guarded calls/)
      assert.doesNotMatch(env.out(), /runs? without asking/)
      const r = JSON.parse(await (await fetch(env.base + '/agents/Helper', { method: 'POST', body: "close 'e'" })).text())
      assert.deepEqual(r.denied.map((d: any) => d.tool), ['close'])
    } finally {
      env.stop()
    }
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

// ── native servers (tin build --native, and tinc serve): the same decisions, in the same words ─────────────────────
// The agent loop written in Tin runs one model turn's tool calls one after another (tin serve runs them at once), so
// a socket sees each call's tool, approve and tool_result together; the questions, answers, reasons and logs are tin
// serve's. A built server's /mcp cannot ask its client, so a POST's reason offers only the sockets.

const nativeSkip = nativeAvailable() ? false : 'wasm2c (wabt) is not installed'
const NATIVE_APP = APP.replace(/voice agent Porter \{[^}]*\}\n/, '').replace('  ws "/talk" = Porter\n', '  ws "/chat" = Helper\n').replace('agents: [Helper, Porter]', 'agents: [Helper]\n  ws "/raw" {\n    message(c, m) {\n      c.send(match approve lock("raw") { Ok(s) => s, Err(e) => e }).or(0)\n    }\n  }')
interface Native { port: number; out: () => string; ran: () => string[]; stop: () => Promise<void> }
const freePort = () => new Promise<number>((ok) => {
  const s = createNetServer()
  s.listen(0, '127.0.0.1', () => { const p = (s.address() as { port: number }).port; s.close(() => ok(p)) })
})
let builtExe: string | undefined
/** NATIVE_APP as `tin build --native` makes it, or under `tinc serve`, started with env; up once it says where it listens. */
async function startNative(kind: 'built' | 'tinc', env: Record<string, string>, host?: string): Promise<Native> {
  const dir = mkdtempSync(join(tmpdir(), 'tin-approve-native-'))
  writeFileSync(join(dir, 'app.tin'), NATIVE_APP)
  const port = await freePort()
  let cmd: string, args: string[], base: Record<string, string>
  if (kind === 'built') {
    if (!builtExe) {
      builtExe = join(dir, 'app')
      const b = spawnSync(process.execPath, [join(ROOT, 'bin/tin'), 'build', join(dir, 'app.tin'), '--native', '-o', builtExe], { encoding: 'utf8' })
      assert.equal(b.status, 0, b.stderr)
    }
    ;[cmd, args, base] = [builtExe, ['--port', String(port)], { PATH: process.env.PATH!, HOME: process.env.HOME ?? '' }]
  } else {
    const t = nativeTinc()
    ;[cmd, args, base] = [t.exe, ['serve', 'app.tin', '--port', String(port), ...(host ? ['--host', host] : [])], { ...t.env, PWD: dir, TINC_AS: 'tin' }]
  }
  const p = spawn(cmd, args, { cwd: dir, env: { ...base, TIN_MESH_SCOUTING: 'off', ...env }, detached: true })
  let out = ''
  p.stdout.on('data', (d) => (out += d))
  p.stderr.on('data', (d) => (out += d))
  const closed = new Promise<void>((ok) => p.on('close', () => ok()))
  const end = Date.now() + 180_000
  while (!(kind === 'built' ? out.includes('listening on') : out.includes('Ctrl+C stops'))) {
    if (p.exitCode !== null || Date.now() > end) throw new Error(`the native server did not start:\n${out}`)
    await new Promise((r) => setTimeout(r, 50))
  }
  return {
    port,
    out: () => out,
    ran: () => out.split('\n').filter((l) => /^(CLOSED|LOCKED) /.test(l)),
    async stop() {
      try { process.kill(-p.pid!, 'SIGKILL') } catch {}
      await closed
    },
  }
}

for (const kind of ['built', 'tinc'] as const) {
  const name = kind === 'built' ? 'tin build --native' : 'tinc serve'
  const skip = nativeSkip

  test(`${name}: an agent socket asks its client; yes runs, no does not, one question at a time, ids its own`, { skip, timeout: 600_000 }, async () => {
    const s = await startNative(kind, {})
    try {
      const r = await converse(s.port, '/agents/Helper/ws', (ws) => ws.send("close and lock 'front'"), (e, ws) => {
        if (e.type === 'approve') ws.send(J({ type: 'approve', id: e.id, ok: e.tool === 'close' }))
        return done(e)
      })
      assert.deepEqual(types(r.events), ['tool', 'approve', 'tool_result', 'tool', 'approve', 'tool_result', 'text', 'done'], J(r.events))
      assert.deepEqual(r.events[1], { type: 'approve', id: 'a1', tool: 'close', input: { door: 'front' } })
      assert.deepEqual(r.events[2], { type: 'tool_result', name: 'close', output: 'closed front', ok: true })
      assert.deepEqual([r.events[4].id, r.events[4].tool], ['a2', 'lock'])
      assert.deepEqual(r.events[5], { type: 'tool_result', name: 'lock', output: 'Tool call not approved. Do not retry it; continue without it.', ok: false })
      assert.equal(r.events.at(-1).text, 'mock: closed front; not approved, nothing was done')
      // a ws route asks too; an answer that comes later still holds the next question back
      let open = 0
      let most = 0
      const c = await converse(s.port, '/chat', (ws) => ws.send("close and lock 'a'"), (e, ws) => {
        if (e.type === 'approve') {
          most = Math.max(most, ++open)
          setTimeout(() => (open--, ws.send(J({ type: 'approve', id: e.id, ok: true }))), 50)
        }
        return done(e)
      })
      assert.equal(most, 1, J(c.events))
      assert.deepEqual(c.events.filter((e) => e.type === 'approve').map((e) => [e.id, e.tool]), [['a1', 'close'], ['a2', 'lock']])
      await new Promise((r) => setTimeout(r, 200))
      assert.deepEqual(s.ran(), ['CLOSED front', 'CLOSED a', "LOCKED close and lock 'a'"])
      assert.ok(s.out().includes('approved guarded tool close: yes over /agents/Helper/ws\n'), s.out())
      assert.ok(s.out().includes('denied guarded tool lock: no over /agents/Helper/ws\n'), s.out())
      assert.ok(s.out().includes('approved guarded tool lock: yes over /chat\n'), s.out())
    } finally {
      await s.stop()
    }
  })

  test(`${name}: no answer in time is a no (TIN_SERVE_APPROVE_MS), a client that leaves says no, and a wrong answer changes nothing`, { skip, timeout: 600_000 }, async () => {
    const s = await startNative(kind, { TIN_SERVE_APPROVE_MS: '300' })
    try {
      let id = ''
      const late = await converse(s.port, '/agents/Helper/ws', (ws) => ws.send("close 'x'"), (e, ws) => {
        if (e.type === 'approve') id = e.id
        if (e.type === 'approve_closed') ws.send(J({ type: 'approve', id, ok: true }))
        return e.type === 'error'
      })
      assert.deepEqual(types(late.events), ['tool', 'approve', 'approve_closed', 'tool_result', 'text', 'done', 'error'], J(late.events))
      assert.deepEqual(late.events[2], { type: 'approve_closed', id: 'a1', message: 'no answer within 0.3 s: not approved' })
      assert.equal(late.events[3].output, 'Tool call not approved: nobody answered within 0.3 s. Do not retry it; continue without it.')
      assert.equal(late.events[5].text, 'mock: not approved, nothing was done (nobody answered within 0.3 s)')
      assert.deepEqual(late.events[6], { type: 'error', message: 'no question with id "a1" is open on this socket (answered already, withdrawn, or never asked here)', id: 'a1' })
      // the client leaves while asked
      const gone = await converse(s.port, '/agents/Helper/ws', (ws) => ws.send("lock 'gone'"), (e) => e.type === 'approve')
      assert.deepEqual(types(gone.events), ['tool', 'approve'])
      // wrong answers: another socket's, an unknown id, a malformed one; then the right one
      let other: { events: any[] } | undefined
      const r = await converse(s.port, '/agents/Helper/ws', (ws) => ws.send("close 'door'"), (e, ws) => {
        if (e.type === 'approve') {
          void (async () => {
            other = await converse(s.port, '/agents/Helper/ws', (o) => o.send(J({ type: 'approve', id: e.id, ok: true })), (x) => x.type === 'error')
            ws.send(J({ type: 'approve', id: 'a9', ok: true }))
            ws.send(J({ type: 'approve', id: e.id, ok: 'yes' }))
            ws.send(J({ type: 'approve', ok: true }))
            ws.send(J({ type: 'approve', id: e.id, ok: true }))
          })()
        }
        return e.type === 'done'
      }, 60_000)
      assert.deepEqual(other!.events, [{ type: 'error', message: 'no question with id "a1" is open on this socket (answered already, withdrawn, or never asked here)', id: 'a1' }])
      const errors = r.events.filter((e) => e.type === 'error')
      assert.deepEqual(errors.map((e) => e.id), ['a9', 'a1', undefined], J(r.events))
      assert.match(errors[1].message, /"ok" must be true or false/)
      assert.match(errors[2].message, /"id" must be the question's id/)
      assert.equal(r.events.at(-1).type, 'done')
      await new Promise((r) => setTimeout(r, 200))
      assert.deepEqual(s.ran(), ['CLOSED door'])
      assert.ok(s.out().includes('denied guarded tool close: nobody answered within 0.3 s over /agents/Helper/ws\n'), s.out())
      assert.ok(s.out().includes('denied guarded tool lock: the conversation on /agents/Helper/ws stopped before an answer\n'), s.out())
    } finally {
      await s.stop()
    }
  })

  test(`${name}: a POST (JSON or SSE), a route and a ws handler route cannot ask: denied, with tin serve's reason`, { skip, timeout: 600_000 }, async () => {
    const s = await startNative(kind, {})
    const why = "a POST to /agents/Helper has no way to ask a person; ask over /chat or /agents/Helper/ws or set TIN_APPROVE=close in the server's environment"
    try {
      const r = JSON.parse(await post(s.port, '/agents/Helper', "close 'j'"))
      assert.equal(r.text, `mock: not approved, nothing was done (${why})`)
      assert.deepEqual(r.denied, [{ tool: 'close', why }])
      const sse = await post(s.port, '/agents/Helper', "close 'k'", { accept: 'text/event-stream' })
      const events = [...sse.matchAll(/event: (\w+)\ndata: (.*)\n\n/g)].map((m) => [m[1], JSON.parse(m[2])])
      assert.deepEqual(events.map((e) => e[0]), ['tool', 'tool_result', 'text', 'done'])
      assert.deepEqual(events[1][1], { name: 'close', output: `Tool call not approved: ${why}. Do not retry it; continue without it.`, ok: false })
      assert.deepEqual(events[3][1].denied, [{ tool: 'close', why }])
      assert.equal(await (await fetch(`http://127.0.0.1:${s.port}/shut`)).text(), 'denied: close')
      const raw = await converse(s.port, '/raw', (ws) => ws.send('hi'), () => true)
      assert.deepEqual(raw.events, [{ text: 'denied: lock' }])
      await new Promise((r) => setTimeout(r, 200))
      assert.deepEqual(s.ran(), [])
      assert.ok(s.out().includes(`denied guarded tool close: ${why}\n`), s.out())
      assert.ok(s.out().includes("denied guarded tool close: a GET to /shut has no way to ask a person; set TIN_APPROVE=close in the server's environment\n"), s.out())
      assert.ok(s.out().includes("denied guarded tool lock: a ws handler route has no way to ask a person; set TIN_APPROVE=lock in the server's environment\n"), s.out())
    } finally {
      await s.stop()
    }
  })

  test(`${name}: TIN_APPROVE from its environment is said at the start (a warning beyond this machine) and approves what it names`, { skip, timeout: 600_000 }, async () => {
    const s = await startNative(kind, { TIN_APPROVE: 'close,unknown' })
    try {
      assert.match(s.out(), /^TIN_APPROVE=close,unknown: close runs without asking, for anyone who can reach this server; unknown is not a guarded tool of this program\n/m)
      // a built server listens on every address: it says so
      assert.equal(/^warning: this server listens on 0\.0\.0\.0/m.test(s.out()), kind === 'built', s.out())
      const r = JSON.parse(await post(s.port, '/agents/Helper', "close and lock 'z'"))
      assert.deepEqual(r.denied.map((d: any) => d.tool), ['lock'])
      const w = await converse(s.port, '/agents/Helper/ws', (ws) => ws.send("close and lock 'w'"), (e, ws) => {
        if (e.type === 'approve') ws.send(J({ type: 'approve', id: e.id, ok: true }))
        return done(e)
      })
      assert.deepEqual(w.events.filter((e) => e.type === 'approve').map((e) => e.tool), ['lock'])
      assert.equal(await (await fetch(`http://127.0.0.1:${s.port}/shut`)).text(), 'closed gate', 'approve f() in a route too')
      await new Promise((r) => setTimeout(r, 200))
      assert.deepEqual(s.ran(), ['CLOSED z', 'CLOSED w', "LOCKED close and lock 'w'", 'CLOSED gate'])
      assert.ok(s.out().includes('approved guarded tool close: TIN_APPROVE\n'), s.out())
    } finally {
      await s.stop()
    }
    if (kind === 'tinc') {
      const open = await startNative(kind, { TIN_APPROVE: 'all' }, '0.0.0.0')
      try {
        assert.match(open.out(), /^TIN_APPROVE=all: close and lock run without asking, for anyone who can reach this server\nwarning: this server listens on 0\.0\.0\.0, not only on this machine: anyone who can reach it can make close and lock run with no person saying yes\./m)
      } finally {
        await open.stop()
      }
    }
  })
}
