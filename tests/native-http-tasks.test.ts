// Outgoing HTTP in a native executable (src/native/tinhost.c, wasi-shim/src/lib.rs task_http): connections kept
// alive between requests to the same place, and tasks that wait for their answers at the same time.
//   - keep-alive: a response read to its end leaves its connection for the next request (HTTP/1.1, framed body, no
//     Connection: close); a connection the server closed is not used; a request whose reused connection closes before
//     any answer is sent again on a fresh one, so the program never sees it (as browsers resend; Node's fetch reports
//     that close as an error, so under tin run those requests may fail: the one stated difference).
//   - tasks: 16 spawned tasks fetching, or asking agents, have their requests in flight together (the JS host's
//     behaviour), where they used to wait one after another.
// Each program prints the same under tin run and natively.
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { spawn, spawnSync } from 'node:child_process'
import { mkdtempSync, writeFileSync } from 'node:fs'
import { createServer, type IncomingMessage, type ServerResponse } from 'node:http'
import type { AddressInfo, Socket } from 'node:net'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { nativeAvailable } from '../src/native.ts'

const root = join(import.meta.dirname, '..')
const tin = join(root, 'bin/tin')
const dir = mkdtempSync(join(tmpdir(), 'tin-native-http-tasks-'))
const skip = nativeAvailable() ? false : 'wasm2c (wabt) is not installed'

function run(cmd: string, args: string[], env: Record<string, string> = {}): Promise<{ status: number | null; stdout: string; stderr: string }> {
  return new Promise((done) => {
    const p = spawn(cmd, args, { env: { ...process.env, ...env }, stdio: ['ignore', 'pipe', 'pipe'] })
    let stdout = '', stderr = ''
    p.stdout.on('data', (d) => (stdout += d))
    p.stderr.on('data', (d) => (stderr += d))
    p.on('close', (status) => done({ status, stdout, stderr }))
  })
}

/** A local server that counts its connections and the requests it has in flight at once. */
async function server(handle: (req: IncomingMessage, res: ServerResponse, nth: number) => void) {
  const stats = { connections: 0, inflight: 0, most: 0 }
  const seen = new WeakMap<Socket, number>()
  const s = createServer((req, res) => {
    const nth = (seen.get(req.socket) ?? 0) + 1
    seen.set(req.socket, nth)
    stats.inflight++
    stats.most = Math.max(stats.most, stats.inflight)
    res.on('close', () => stats.inflight--)
    handle(req, res, nth)
  })
  s.on('connection', () => stats.connections++)
  await new Promise<void>((r) => s.listen(0, '127.0.0.1', r))
  return { base: `http://127.0.0.1:${(s.address() as AddressInfo).port}`, stats, close: () => new Promise<void>((r) => { s.closeAllConnections(); s.close(() => r()) }) }
}

function build(name: string, src: string): string {
  const f = join(dir, `${name}.tin`)
  writeFileSync(f, src)
  const b = spawnSync(tin, ['build', f, '--native', '-o', join(dir, name)], { encoding: 'utf8' })
  assert.equal(b.status, 0, b.stderr)
  return f
}

const FETCHES = `fn get(path: string): string {
  match fetch(env("BASE") + path) {
    Ok(body) => body
    Err(e) => "error: {e}"
  }
}

fn main() grants [net.fetch, env] {
  for path in ["/len", "/len", "/chunked", "/len", "/close", "/len", "/flaky", "/flaky", "/linger"] { print("{path}: {get(path)}") }
  // the server closes the connection it kept meanwhile: it is not used, a new one is opened
  sleep(300ms)
  print("/len: {get("/len")}")
}
`

test('native fetch keeps a connection between requests, opens a new one after Connection: close, and resends on a reused connection that closes unanswered', { skip }, async () => {
  const srv = await server((req, res, nth) => {
    if (req.url === '/len') return res.writeHead(200, { 'content-length': 2 }).end('ok')
    if (req.url === '/chunked') {
      res.writeHead(200, { 'content-type': 'text/plain' })
      res.write('one ')
      setTimeout(() => res.end('two'), 15)
      return
    }
    if (req.url === '/close') return res.writeHead(200, { connection: 'close', 'content-length': 3 }).end('bye')
    // the second request on a connection: closed before any answer (as a server closing an idle connection does)
    if (req.url === '/flaky' && nth > 1) return req.socket.destroy()
    if (req.url === '/flaky') return res.end('fine')
    if (req.url === '/linger') return res.end('later'), void setTimeout(() => req.socket.destroy(), 100)
    res.writeHead(404).end()
  })
  try {
    const f = build('fetches', FETCHES)
    const want = ['/len: ok', '/len: ok', '/chunked: one two', '/len: ok', '/close: bye', '/len: ok', '/flaky: fine', '/flaky: fine', '/linger: later', '/len: ok', ''].join('\n')
    const native = await run(join(dir, 'fetches'), [], { BASE: srv.base })
    assert.equal(native.stdout, want, native.stderr)
    // 1: /len /len /chunked /len /close; 2: /len, then /flaky closed unanswered; 3: that /flaky sent again, then the next
    // closed unanswered; 4: it, sent again, and /linger; 5: after the wait
    assert.equal(srv.stats.connections, 5)
    const node = await run(tin, ['run', f], { BASE: srv.base })
    const steady = (out: string) => out.split('\n').filter((l) => !l.startsWith('/flaky')).join('\n')
    assert.equal(steady(node.stdout), steady(want), node.stderr)
  } finally {
    await srv.close()
  }
})

const FETCH16 = `fn one(i: int): int {
  match fetch(env("BASE") + "/slow") {
    Ok(body) => if body == "late" { 1 } else { 0 }
    Err(e) => {
      print("error: {e}")
      0
    }
  }
}

fn main() grants [net.fetch, env] {
  let jobs = range(0, 16).map(k => spawn one(k))
  var ok = 0
  for j in jobs { ok += await j }
  print("{ok}")
}
`

test('16 native tasks fetching have their requests in flight together', { skip }, async () => {
  const srv = await server((_req, res) => setTimeout(() => res.end('late'), 150))
  try {
    build('fetch16', FETCH16)
    const r = await run(join(dir, 'fetch16'), [], { BASE: srv.base })
    assert.equal(r.stdout, '16\n', r.stderr)
    assert.ok(srv.stats.most >= 12, `at most ${srv.stats.most} requests at once`)
  } finally {
    await srv.close()
  }
})

/** An OpenAI-compatible model that answers "hi" after a pause, as JSON or as an event stream. */
function model(req: IncomingMessage, res: ServerResponse) {
  let raw = ''
  req.on('data', (d) => (raw += d))
  req.on('end', () => setTimeout(() => {
    const body = JSON.parse(raw)
    const usage = { prompt_tokens: 5, completion_tokens: 1, total_tokens: 6 }
    if (body.stream) {
      res.writeHead(200, { 'content-type': 'text/event-stream' })
      const ev = (o: object) => res.write(`data: ${JSON.stringify({ id: 'c1', object: 'chat.completion.chunk', created: 1, model: body.model, ...o })}\n\n`)
      ev({ choices: [{ index: 0, delta: { role: 'assistant', content: 'hi' }, finish_reason: null }] })
      ev({ choices: [{ index: 0, delta: {}, finish_reason: 'stop' }] })
      ev({ choices: [], usage })
      return res.end('data: [DONE]\n\n')
    }
    res.writeHead(200, { 'content-type': 'application/json' })
    res.end(JSON.stringify({ id: 'c1', object: 'chat.completion', created: 1, model: body.model, choices: [{ index: 0, message: { role: 'assistant', content: 'hi' }, finish_reason: 'stop' }], usage }))
  }, 150))
}

const AGENTS16 = `/// Says hi.
agent Helper { model: "openai:mock" }

fn one(i: int): int {
  let a = Helper.fresh()
  if a.ask("hello {i}") == "hi" { 1 } else { 0 }
}

fn main() grants [model] {
  let jobs = range(0, 16).map(k => spawn one(k))
  var ok = 0
  for j in jobs { ok += await j }
  print("{ok}")
}
`

test('16 native tasks asking agents wait for the model together, as under tin run', { skip }, async () => {
  const srv = await server(model)
  try {
    const f = build('agents16', AGENTS16)
    const env = { OPENAI_BASE_URL: `${srv.base}/v1`, OPENAI_API_KEY: 'test' }
    const r = await run(join(dir, 'agents16'), [], env)
    assert.equal(r.stdout, '16\n', r.stderr)
    assert.ok(srv.stats.most >= 12, `at most ${srv.stats.most} model calls at once`)
    const most = srv.stats.most
    srv.stats.most = 0
    const node = await run(tin, ['run', f], env)
    assert.equal(node.stdout, '16\n', node.stderr)
    assert.ok(srv.stats.most >= 12 && most >= 12, `tin run: ${srv.stats.most} at once`)
  } finally {
    await srv.close()
  }
})
