// An agent endpoint's event stream without JavaScript (src/wasi-endpoints.ts __tin_sse, wasi-shim/src/sse.rs): against a
// local model that streams (an OpenAI-compatible server on 127.0.0.1), a native server (src/native/tinhost.c) and
// `wasmtime serve` send what tin serve (src/serve.ts askEndpoint) sends, the same events in the same order with the
// same JSON, each as it happens rather than all at the end; an error after the stream started is an error event and
// the body ends whole. A client that goes away stops the agent: natively at once (its model call is dropped, no
// further call or tool runs); under wasmtime serve at the next event written (no further model call).
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { spawn, spawnSync, type ChildProcess } from 'node:child_process'
import { mkdtempSync, writeFileSync } from 'node:fs'
import { createServer, type IncomingMessage, type ServerResponse } from 'node:http'
import type { AddressInfo } from 'node:net'
import { homedir, tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { compile } from '../src/compiler.ts'
import { findMbedtls, nativeAvailable } from '../src/native.ts'
import { createHandler } from '../src/serve.ts'

const root = join(dirname(fileURLToPath(import.meta.url)), '..')
const tin = join(root, 'bin/tin')
const dir = mkdtempSync(join(tmpdir(), 'tin-native-sse-'))
const skip = !nativeAvailable() ? 'wasm2c (wabt) is not installed' : !findMbedtls() ? 'Mbed TLS is not installed (sh scripts/install-native.sh tls)' : false
const wasmtime = [join(homedir(), '.wasmtime/bin/wasmtime'), 'wasmtime'].find((p) => spawnSync(p, ['--version']).status === 0)
const wait = (ms: number) => new Promise((r) => setTimeout(r, ms))

const program = `/// Adds two numbers.
tool fn add(a: int, b: int): int {
  print("add {a} {b}")
  a + b
}

/// Answers with the add tool.
agent Calc {
  model: "openai:calc"
  tools: [add]
}

/// Its model fails after the first tool call.
agent Broken {
  model: "openai:broken"
  tools: [add]
}

/// Its model is slow to answer after the first tool call, and then calls the tool again.
agent Slow {
  model: "openai:slow"
  tools: [add]
}

/// Its text handler breaks on the last piece of the answer.
agent Fragile {
  model: "openai:calc"
  tools: [add]
  on text(t) => if t == "5." { panic("the text handler broke") }
}

server App grants [net.listen, model] {
  agents: [Calc, Broken, Slow, Fragile]
}
`

type Call = { model: string; turn: number; cut: boolean }

/**
 * Chat Completions that stream: a tool call add(2, 3) first; then calc answers in four deltas 300 ms apart, broken
 * fails (400), slow sends one delta, waits 1.5 s, and calls add again (an agent still running would ask once more).
 */
function fakeModel(calls: Call[]) {
  return createServer((req: IncomingMessage, res: ServerResponse) => {
    let body = ''
    req.on('data', (d) => (body += d))
    req.on('end', async () => {
      const j = JSON.parse(body)
      const last = j.messages[j.messages.length - 1]
      const call: Call = { model: j.model, turn: j.messages.filter((m: any) => m.role === 'tool').length + 1, cut: false }
      calls.push(call)
      res.on('close', () => (call.cut = !res.writableFinished))
      const send = (c: unknown) => res.write(`data: ${JSON.stringify(c)}\n\n`)
      const end = (usage: number[]) => (send({ id: 'c', choices: [], usage: { prompt_tokens: usage[0], completion_tokens: usage[1] } }), res.end('data: [DONE]\n\n'))
      const toolCall = (id: string) => {
        send({ id: 'c', choices: [{ index: 0, delta: { role: 'assistant', tool_calls: [{ index: 0, id, type: 'function', function: { name: 'add', arguments: '{"a":2,' } }] } }] })
        send({ id: 'c', choices: [{ index: 0, delta: { tool_calls: [{ index: 0, function: { arguments: '"b":3}' } }] }, finish_reason: 'tool_calls' }] })
      }
      if (j.model === 'broken' && last.role === 'tool') return res.writeHead(400, { 'content-type': 'application/json' }).end('{"error":{"message":"no such model"}}')
      res.writeHead(200, { 'content-type': 'text/event-stream' })
      if (last.role !== 'tool') return (toolCall('call_1'), end([10, 3]))
      if (j.model === 'slow') {
        send({ id: 'c', choices: [{ index: 0, delta: { role: 'assistant', content: 'Let me check again. ' } }] })
        await wait(1500)
        if (res.destroyed) return
        return (toolCall(`call_${call.turn}`), end([20, 3]))
      }
      const parts = ['The ', 'answer ', 'is ', `${last.content}.`]
      for (let i = 0; i < parts.length; i++) {
        if (i) await wait(300)
        if (res.destroyed) return
        send({ id: 'c', choices: [{ index: 0, delta: { content: parts[i] }, ...(i === parts.length - 1 ? { finish_reason: 'stop' } : {}) }] })
      }
      end([20, 5])
    })
  })
}

type Event = { at: number; block: string; name: string }

/** The events of an SSE body as they arrive (ms since `t0`); `stop` ends the read early (the client leaves). */
async function events(res: Response, t0: number, stop?: (e: Event) => boolean): Promise<Event[]> {
  const out: Event[] = []
  const reader = res.body!.getReader()
  const dec = new TextDecoder()
  let buf = ''
  for (;;) {
    const { done, value } = await reader.read()
    if (done) break
    buf += dec.decode(value, { stream: true })
    let i
    while ((i = buf.indexOf('\n\n')) >= 0) {
      const block = buf.slice(0, i)
      buf = buf.slice(i + 2)
      const e = { at: Date.now() - t0, block, name: /^event: (.*)$/m.exec(block)?.[1] ?? '' }
      out.push(e)
      if (stop?.(e)) {
        await reader.cancel()
        return out
      }
    }
  }
  assert.equal(buf, '', 'the body ends after a whole event')
  return out
}

async function ask(fetchIt: (req: Request) => Promise<Response>, agent: string, stop?: (e: Event) => boolean) {
  const t0 = Date.now()
  const res = await fetchIt(new Request(`http://127.0.0.1/agents/${agent}`, { method: 'POST', body: 'What is 2 + 3?', headers: { accept: 'text/event-stream' } }))
  return { res, events: await events(res, t0, stop) }
}

/** The fake model, tin serve on the program, and a server without JS started by `start` (its port, from its first lines). */
async function hosts(start: (env: Record<string, string>) => ChildProcess, listening: RegExp) {
  const calls: Call[] = []
  const model = fakeModel(calls)
  await new Promise<void>((r) => model.listen(0, '127.0.0.1', r))
  const env = { OPENAI_BASE_URL: `http://127.0.0.1:${(model.address() as AddressInfo).port}/v1`, OPENAI_API_KEY: 'test-key' }
  const printed: string[] = []
  const js = createHandler({ wasm: new WebAssembly.Module(compile(program, 'app.tin', { serve: true }).wasm as BufferSource), env, log: (l) => printed.push(l) })
  const p = start(env)
  const out = { text: '' }
  p.stdout!.on('data', (d) => (out.text += d))
  const port = await new Promise<number>((resolve, reject) => {
    let log = ''
    const seen = (d: Buffer) => {
      log += d
      const m = listening.exec(log)
      if (m) resolve(Number(m[1]))
    }
    p.stdout!.on('data', seen)
    p.stderr!.on('data', seen)
    p.on('exit', () => reject(new Error(`the server exited: ${log}`)))
  })
  const other = (req: Request) => fetch(req.url.replace('http://127.0.0.1/', `http://127.0.0.1:${port}/`), { method: req.method, body: req.body, headers: req.headers, duplex: 'half' } as RequestInit)
  return { calls, printed, out, node: (req: Request) => js.fetch(req), other, close: () => (p.kill(), model.close()) }
}

/** What both hosts without JS must do: the events of tin serve, as they happen, an error after the start, a panic. */
async function sameAsTinServe(h: Awaited<ReturnType<typeof hosts>>) {
  // the same events, in the same order, with the same JSON
  const want = await ask(h.node, 'Calc')
  const got = await ask(h.other, 'Calc')
  assert.deepEqual(got.events.map((e) => e.name), ['tool', 'tool_result', 'text', 'text', 'text', 'text', 'done'])
  assert.deepEqual(got.events.map((e) => e.block), want.events.map((e) => e.block))
  assert.equal(got.events.at(-1)!.block, 'event: done\ndata: {"text":"The answer is 5.","turns":2,"tokens":38}')
  for (const k of ['content-type', 'cache-control', 'x-accel-buffering']) assert.equal(got.res.headers.get(k), want.res.headers.get(k), k)
  // as they happen: the deltas come 300 ms apart, so the first text arrives well before the last, and the tool
  // events before any text
  const texts = got.events.filter((e) => e.name === 'text')
  assert.ok(texts.at(-1)!.at - texts[0].at >= 600, `text events at ${texts.map((e) => e.at).join(', ')} ms: buffered?`)
  assert.ok(got.events[0].at <= texts[0].at && got.events.at(-1)!.at - got.events[0].at >= 600, `events at ${got.events.map((e) => e.at).join(', ')} ms`)

  // an error after the stream started: the error event tin serve sends (an agent's failure is a panic there)
  const wantErr = await ask(h.node, 'Broken')
  const gotErr = await ask(h.other, 'Broken')
  assert.deepEqual(gotErr.events.map((e) => e.name), ['tool', 'tool_result', 'error'])
  assert.deepEqual(gotErr.events.map((e) => e.block), wantErr.events.map((e) => e.block))
  assert.match(gotErr.events[2].block, /^event: error\ndata: \{"message":"panic: Broken: .*no such model/)

  // a panic after the stream started (a text handler): the error event tin serve sends for a panic
  const wantPanic = await ask(h.node, 'Fragile')
  const gotPanic = await ask(h.other, 'Fragile')
  assert.deepEqual(gotPanic.events.map((e) => e.block), wantPanic.events.map((e) => e.block))
  assert.equal(gotPanic.events.at(-1)!.block, 'event: error\ndata: {"message":"panic: the text handler broke"}')
  return got
}

/** The client leaves at the first text of Slow's second turn: which model calls were made (and cut), and which tools ran. */
async function leave(h: Awaited<ReturnType<typeof hosts>>, fetchIt: (req: Request) => Promise<Response>, printed: () => string[]) {
  h.calls.length = 0
  h.printed.length = 0
  h.out.text = ''
  const left = await ask(fetchIt, 'Slow', (e) => e.name === 'text')
  assert.deepEqual(left.events.map((e) => e.name), ['tool', 'tool_result', 'text'])
  await wait(2500)
  return { calls: h.calls.map((c) => [c.model, c.turn, c.cut]), tools: printed().filter((l) => l.startsWith('add')) }
}

test('a native agent endpoint streams its events as tin serve does: the same events and JSON, each as it happens', { skip }, async () => {
  const f = join(dir, 'app.tin')
  writeFileSync(f, program)
  const exe = join(dir, 'app')
  const b = spawnSync(tin, ['build', f, '--native', '-o', exe], { encoding: 'utf8' })
  assert.equal(b.status, 0, b.stderr)
  const h = await hosts((env) => spawn(exe, ['--port', '0'], { env: { ...process.env, ...env, TIN_SERVE_PROCS: '1', TIN_MESH_SCOUTING: 'off' }, stdio: ['ignore', 'pipe', 'pipe'] }), /listening on http:\/\/localhost:(\d+)/)
  try {
    const got = await sameAsTinServe(h)
    assert.equal(got.res.headers.get('transfer-encoding'), 'chunked')
    // a client that goes away mid-stream stops the agent: its model call is dropped, and no further call or tool runs
    const stopped = { calls: [['slow', 1, false], ['slow', 2, true]], tools: ['add 2 3'] }
    assert.deepEqual(await leave(h, h.node, () => h.printed), stopped, 'tin serve')
    assert.deepEqual(await leave(h, h.other, () => h.out.text.split('\n')), stopped, 'native')
    // and the native server goes on serving
    assert.deepEqual((await ask(h.other, 'Calc')).events.map((e) => e.name), ['tool', 'tool_result', 'text', 'text', 'text', 'text', 'done'])
  } finally {
    h.close()
  }
})

test('under `wasmtime serve` an agent endpoint streams its events as tin serve does', { skip: wasmtime ? false : 'wasmtime is not installed' }, async () => {
  const f = join(dir, 'app.tin')
  writeFileSync(f, program)
  const wasm = join(dir, 'app.wasm')
  const b = spawnSync(tin, ['build', f, '--target', 'wasi', '-o', wasm], { encoding: 'utf8' })
  assert.equal(b.status, 0, b.stderr)
  const h = await hosts((env) => spawn(wasmtime!, ['serve', '-S', 'cli', ...Object.entries(env).flatMap(([k, v]) => ['--env', `${k}=${v}`]), '--addr', '127.0.0.1:0', wasm], { stdio: ['ignore', 'pipe', 'pipe'] }), /Serving HTTP on http:\/\/127\.0\.0\.1:(\d+)/)
  try {
    await sameAsTinServe(h)
    // a client that goes away: noticed at the next event written (here the second tool call), which ends the
    // instance there; the model call it waited for runs to its end, and no further one is made
    // (wasmtime serve writes a guest's stdout as "stdout [<request>] :: <line>")
    assert.deepEqual(await leave(h, h.other, () => h.out.text.split('\n').map((l) => l.replace(/^stdout \[\d+\] :: /, ''))), { calls: [['slow', 1, false], ['slow', 2, false]], tools: ['add 2 3'] })
  } finally {
    h.close()
  }
})
