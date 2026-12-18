// `tin serve` in the native tin (compiler/serverun.tin): the same startup lines and the same answers as the Node tin,
// on 127.0.0.1, guarded calls decided as tin serve decides them (TIN_APPROVE from the environment, said at the start;
// a request that cannot ask is refused, with the reason: src/serve-approve.ts, src/wasi-endpoints.ts APPROVE_FNS), and a
// changed file rebuilt, with no node on the PATH. One difference on purpose: a built server's /mcp cannot ask its client,
// so its reasons do not offer MCP as a way to ask (noMcp below).
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { spawn, spawnSync } from 'node:child_process'
import type { ChildProcess } from 'node:child_process'
import { mkdtempSync, readdirSync, readFileSync, writeFileSync } from 'node:fs'
import { request } from 'node:http'
import { createServer as tcpServer } from 'node:net'
import { networkInterfaces, tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { nativeAvailable } from '../src/native.ts'
import { nativeTinc } from './tinc-native.ts'

const root = join(dirname(fileURLToPath(import.meta.url)), '..')
const tin = join(root, 'bin/tin')
const skip = nativeAvailable() ? false : 'wasm2c (wabt) is not installed'

interface Server { proc: ChildProcess; out: () => string; err: () => string; until: (what: RegExp, ms?: number) => Promise<void>; stop: () => Promise<void> }

function start(cmd: string, args: string[], cwd: string, env: Record<string, string>): Server {
  const proc = spawn(cmd, args, { cwd, env, detached: true })
  let out = '', err = ''
  proc.stdout.on('data', (b) => (out += b))
  proc.stderr.on('data', (b) => (err += b))
  const closed = new Promise<void>((ok) => proc.on('close', () => ok()))
  return {
    proc,
    out: () => out,
    err: () => err,
    async until(what, ms = 120_000) {
      const end = Date.now() + ms
      while (!what.test(out + err)) {
        if (proc.exitCode !== null) throw new Error(`exited ${proc.exitCode} before ${what}\n${out}\n${err}`)
        if (Date.now() > end) throw new Error(`no ${what} after ${ms} ms\n${out}\n${err}`)
        await new Promise((r) => setTimeout(r, 50))
      }
    },
    async stop() {
      if (proc.exitCode === null) try { process.kill(-proc.pid!, 'SIGKILL') } catch {}
      await closed
    },
  }
}

const freePort = () => new Promise<number>((ok) => {
  const s = tcpServer()
  s.listen(0, '127.0.0.1', () => { const p = (s.address() as { port: number }).port; s.close(() => ok(p)) })
})

interface Answer { status: number; type: string; body: string }
function ask(port: number, method: string, path: string, body?: string, headers: Record<string, string> = {}, host = '127.0.0.1'): Promise<Answer> {
  return new Promise((ok, bad) => {
    const r = request({ host, port, method, path, headers: { connection: 'close', ...headers }, timeout: 15_000 }, (res) => {
      let text = ''
      res.on('data', (b) => (text += b))
      res.on('end', () => ok({ status: res.statusCode!, type: String(res.headers['content-type'] ?? ''), body: text }))
    })
    r.on('error', bad)
    r.on('timeout', () => r.destroy(new Error('timed out')))
    r.end(body)
  })
}

const APP = `fn must(s: string): Result<string, string> => if s.len > 0 { Ok(s) } else { Err("empty") }
type P = { n: int, name: string }
/// Add two numbers.
tool fn add(a: int, b: int): int => a + b
guarded tool fn wipe(path: string): string {
  print("WIPED {path}")
  "wiped {path}"
}
/// Helps with sums.
agent Helper {
  model: "mock"
  tools: [add, wipe]
}
server Api grants [net.listen(8080), model] {
  get "/hello/:name" (req) => "hello {req.params.getOr("name", "?")}"
  get "/p" (req) => P { n: parseInt(req.query.getOr("n", "0")).or(0), name: "ünï 😀" }
  post "/echo" (req) => req.body
  post "/must" (req) => must(req.body)
  get "/boom" (req) => panic("kaboom")
  get "/wipe" (req) => match approve wipe("/z") {
    Ok(s) => s
    Err(e) => e
  }
}
`

const rpc = (method: string, params?: unknown) => JSON.stringify({ jsonrpc: '2.0', id: 1, method, params })
const JSONH = { 'content-type': 'application/json' }
const REQUESTS: [string, string, string?, Record<string, string>?][] = [
  ['GET', '/'], ['GET', '/healthz'], ['GET', '/hello/World'], ['GET', '/hello/%C3%BC%20x'], ['GET', '/p?n=7'], ['POST', '/echo', 'a body ü'], ['POST', '/must', 'x'], ['POST', '/must', ''],
  ['GET', '/boom'], ['GET', '/wipe'], ['GET', '/nope'], ['DELETE', '/echo'],
  ['GET', '/agents/Helper'], ['POST', '/agents/Helper', 'add 2 and 3'], ['POST', '/agents/Helper', '{"prompt":"add 4 and 5"}', JSONH], ['POST', '/agents/Helper', '{"nope":1}', JSONH], ['POST', '/agents/Helper', ''],
  ['POST', '/agents/Nobody', 'x'], ['PUT', '/agents/Helper', 'x'],
  ['POST', '/mcp', rpc('initialize', { protocolVersion: '2025-06-18' }), JSONH], ['POST', '/mcp', rpc('tools/list'), JSONH], ['POST', '/mcp', rpc('tools/call', { name: 'Helper', arguments: { prompt: 'add 1 and 1' } }), JSONH],
  ['POST', '/mcp', rpc('tools/call', { name: 'wipe', arguments: { path: '/y' } }), JSONH], ['POST', '/mcp', rpc('ping'), JSONH], ['POST', '/mcp', 'not json', JSONH], ['GET', '/mcp'],
  ['POST', '/agents/Helper', 'add 6 and 7', { accept: 'text/event-stream' }],
  ['POST', '/agents/Helper', 'wipe "/x"'], ['POST', '/agents/Helper', 'wipe "/s"', { accept: 'text/event-stream' }],
]

/** tin serve's reason for a refused call, as a built server words it: its /mcp asks nobody (src/wasi-endpoints.ts). The
 *  mock counts the reason's words as tokens, so an answer that carries one is compared without its token count. */
const noMcp = (a: Answer): Answer => (a.body.includes(', through MCP, or ') ? { ...a, body: a.body.replaceAll(', through MCP, or ', ' or ').replace(/"tokens": ?\d+/g, '"tokens": 0') } : a)
const tokensOff = (a: Answer): Answer => ({ ...a, body: a.body.replace(/"tokens": ?\d+/g, '"tokens": 0') })

// A server built natively sends its event stream whole and without the tool and tool_result events (src/wasi-endpoints.ts,
// as tin build --native servers do): the text and done events are compared.
const parsed = (a: Answer) => {
  if (a.type.startsWith('text/event-stream')) return { ...a, body: a.body.split('\n\n').filter((e) => !/^event: tool/.test(e)).join('\n\n') }
  if (a.type.startsWith('application/json')) try { return { ...a, body: JSON.parse(a.body) } } catch {}
  return a
}

test('native tin serve: the startup lines and every answer as tin serve gives them; guarded calls refused where nobody can be asked', { skip }, async () => {
  const t = nativeTinc()
  const d = mkdtempSync(join(tmpdir(), 'tin-serve-'))
  writeFileSync(join(d, 'app.tin'), APP)
  // a TIN_APPROVE that names no guarded tool: said at the start, and every guarded call still goes to who can be asked
  const env: Record<string, string> = { ...t.env, PWD: d, TIN_APPROVE: 'add, nope' }
  const [np, vp] = [await freePort(), await freePort()]
  const node = start(process.execPath, [tin, 'serve', 'app.tin', '--port', String(np)], d, { ...env, PATH: process.env.PATH! })
  const native = start(t.exe, ['serve', 'app.tin', '--port', String(vp)], d, { ...env, TINC_AS: 'tin' })
  try {
    await Promise.all([node.until(/Ctrl\+C stops\n/), native.until(/Ctrl\+C stops\n/)])
    assert.equal(native.out().replaceAll(String(vp), 'PORT'), node.out().replaceAll(String(np), 'PORT'))
    assert.match(native.out(), /^TIN_APPROVE=add, nope: no guarded tool runs without asking; add and nope are not guarded tools of this program\n/)
    const differ: string[] = []
    for (const [method, path, body, headers] of REQUESTS) {
      const [a, b] = [await ask(np, method, path, body, headers), await ask(vp, method, path, body, headers)]
      try {
        assert.deepEqual(parsed(a.body.includes(', through MCP, or ') ? tokensOff(b) : b), parsed(noMcp(a)))
      } catch {
        differ.push(`${method} ${path} ${body ?? ''}\n  node   ${a.status} ${a.type} ${JSON.stringify(a.body).slice(0, 300)}\n  native ${b.status} ${b.type} ${JSON.stringify(b.body).slice(0, 300)}`)
      }
    }
    assert.deepEqual(differ, [])
    // the agent's guarded call, on a POST: refused on both, with the same reason in the reply and the log
    for (const port of [np, vp]) assert.match((await ask(port, 'POST', '/agents/Helper', 'wipe "/x"')).body, /not approved, nothing was done \(a POST to \/agents\/Helper has no way to ask a person; ask over \/agents\/Helper\/ws/)
    for (const s of [node, native]) {
      assert.doesNotMatch(s.out(), /WIPED/, 'a guarded tool never runs where nobody can be asked')
      assert.match(s.out(), /^denied guarded tool wipe: a POST to \/agents\/Helper has no way to ask a person; ask over \/agents\/Helper\/ws(, through MCP,)? or set TIN_APPROVE=wipe in the server's environment$/m)
      assert.match(s.out(), /^denied guarded tool wipe: a GET to \/wipe has no way to ask a person; set TIN_APPROVE=wipe in the server's environment$/m)
    }
    // 127.0.0.1 only: another address of this machine gets nothing
    const outside = Object.values(networkInterfaces()).flat().find((i) => i && i.family === 'IPv4' && !i.internal)
    if (outside) await assert.rejects(ask(vp, 'GET', '/healthz', undefined, {}, outside.address))
  } finally {
    await Promise.all([node.stop(), native.stop()])
  }
})

test('native tin serve lists ws routes and ws handler routes as tin serve does, and says what TIN_APPROVE=all lets run beyond this machine', { skip }, async () => {
  const t = nativeTinc()
  const d = mkdtempSync(join(tmpdir(), 'tin-serve-ws-'))
  writeFileSync(join(d, 'app.tin'), APP.replace('server Api grants [net.listen(8080), model] {', 'server Api grants [net.listen(8080), model] {\n  ws "/chat" = Helper\n  ws "/raw" {\n    message(c, m) {\n      c.send(\"got it\").or(0)\n    }\n  }'))
  const env: Record<string, string> = { ...t.env, PWD: d, TIN_APPROVE: 'all' }
  const [np, vp] = [await freePort(), await freePort()]
  const node = start(process.execPath, [tin, 'serve', 'app.tin', '--port', String(np), '--host', '0.0.0.0'], d, { ...env, PATH: process.env.PATH! })
  const native = start(t.exe, ['serve', 'app.tin', '--port', String(vp), '--host', '0.0.0.0'], d, { ...env, TINC_AS: 'tin' })
  try {
    await Promise.all([node.until(/Ctrl\+C stops\n/), native.until(/Ctrl\+C stops\n/)])
    assert.equal(native.out().replaceAll(String(vp), 'PORT'), node.out().replaceAll(String(np), 'PORT'))
    assert.match(native.out(), /^TIN_APPROVE=all: wipe runs without asking, for anyone who can reach this server\nwarning: this server listens on 0\.0\.0\.0/)
    assert.match(native.out(), /\n {2}WS {5}ws:\/\/localhost:\d+\/raw {3}\(handlers\)\n {2}WS {5}ws:\/\/localhost:\d+\/chat → Helper\n/)
  } finally {
    await Promise.all([node.stop(), native.stop()])
  }
})

test('native tin serve rebuilds on a change, keeps the last build on an error, and stops with its server', { skip }, async () => {
  const t = nativeTinc()
  const d = mkdtempSync(join(tmpdir(), 'tin-reload-'))
  const app = (word: string) => `import "./word.tin"\nserver S grants [net.listen(8080)] {\n  get "/" (req) => "${word} {word()}"\n}\n`
  writeFileSync(join(d, 'main.tin'), app('one'))
  writeFileSync(join(d, 'word.tin'), 'fn word(): string => "a"\n')
  const port = await freePort()
  const s = start(t.exe, ['serve', '--port', String(port)], d, { ...t.env, PWD: d, TINC_AS: 'tin' })
  const answer = async () => (await ask(port, 'GET', '/')).body
  try {
    await s.until(/Ctrl\+C stops\n/)
    assert.equal(await answer(), 'one a')
    writeFileSync(join(d, 'main.tin'), app('two'))
    await s.until(/reloaded main\.tin\n/)
    assert.equal(await answer(), 'two a')
    // an imported file counts too
    writeFileSync(join(d, 'word.tin'), 'fn word(): string => "bee"\n')
    await s.until(/(reloaded main\.tin\n[^]*){2}/)
    assert.equal(await answer(), 'two bee')
    writeFileSync(join(d, 'main.tin'), 'fn nope( {\n')
    await s.until(/still serving the last version that compiled/)
    assert.equal(await answer(), 'two bee')
    writeFileSync(join(d, 'main.tin'), app('three'))
    await s.until(/(reloaded main\.tin\n[^]*){3}/)
    assert.equal(await answer(), 'three bee')
    // stopping tin serve (not only Ctrl+C on the whole group) stops the server it started
    process.kill(s.proc.pid!, 'SIGTERM')
    const end = Date.now() + 5000
    for (;;) {
      try { await answer() } catch { break }
      assert.ok(Date.now() < end, 'the server outlived tin serve')
      await new Promise((r) => setTimeout(r, 100))
    }
  } finally {
    await s.stop()
  }
})

test('native tin serve sees a correction saved before the failed compiler exits', { skip }, async () => {
  const t = nativeTinc()
  const d = mkdtempSync(join(tmpdir(), 'tin-reload-save-'))
  const cache = join(d, 'cache')
  const env = { ...t.env, PWD: d, TIN_CACHE: cache }
  writeFileSync(join(d, 'main.tin'), 'server S grants [net.listen(8080)] { get "/" (req) => "one" }\n')
  const first = start(t.exe, ['serve', '--port', String(await freePort())], d, env)
  let exe: string
  try {
    await first.until(/Ctrl\+C stops\n/)
    const run = join(cache, 'run')
    const state = readdirSync(run).find((n) => n.endsWith('.state.exe'))!
    exe = readFileSync(join(run, state), 'utf8').trim()
  } finally {
    await first.stop()
  }
  // Reuse the dev server with a compiler that makes the edit just before returning an error.
  // The editor need not save again for the supervisor to see the corrected source.
  const compiler = join(d, 'rebuild')
  writeFileSync(compiler, `#!/bin/sh
if grep -q corrected main.tin; then echo retried; else echo corrected > main.tin; fi
exit 1
`, { mode: 0o755 })
  writeFileSync(join(d, 'watch'), 'main.tin\n')
  const s = start(exe, [], d, { ...env, PORT: '0', TIN_SERVE_HOST: '127.0.0.1', TIN_SERVE_RELOAD: compiler, TIN_SERVE_STATE: 'watch' })
  try {
    await s.until(/listening on/)
    writeFileSync(join(d, 'main.tin'), 'broken\n')
    await s.until(/retried/, 5000)
  } finally {
    await s.stop()
  }
})

test('native tin serve refuses a bad port, an unknown flag, a missing file and a program that does not compile, as tin serve does', { skip }, () => {
  const t = nativeTinc()
  const d = mkdtempSync(join(tmpdir(), 'tin-serve-bad-'))
  writeFileSync(join(d, 'app.tin'), 'agent A { model: "mock" }\n')
  writeFileSync(join(d, 'bad.tin'), 'agent A { model: 3 }\n')
  for (const args of [['app.tin', '--port', '70000'], ['app.tin', '--port', 'x'], ['missing.tin'], ['bad.tin'], []]) {
    const env = { ...t.env, PWD: d }
    const node = spawnSync(process.execPath, [tin, 'serve', ...args], { cwd: d, encoding: 'utf8', env: { ...env, PATH: process.env.PATH! }, timeout: 60_000 })
    const native = spawnSync(t.exe, ['serve', ...args], { cwd: d, encoding: 'utf8', env: { ...env, TINC_AS: 'tin' }, timeout: 60_000 })
    assert.deepEqual([native.status, native.stdout, native.stderr], [node.status, node.stdout, node.stderr], args.join(' '))
  }
  for (const flag of ['--yes', '--bogus', '--replay']) {
    const r = spawnSync(t.exe, ['serve', 'app.tin', flag], { cwd: d, encoding: 'utf8', env: { ...t.env, PWD: d }, timeout: 60_000 })
    assert.equal(r.status, 2, flag)
    assert.equal(r.stdout, '')
  }
  // and tin run does not serve
  writeFileSync(join(d, 'srv.tin'), 'server S grants [net.listen(8080)] { get "/" (req) => "hi" }\n')
  const env = { ...t.env, PWD: d }
  const node = spawnSync(process.execPath, [tin, 'run', 'srv.tin'], { cwd: d, encoding: 'utf8', env: { ...env, PATH: process.env.PATH! }, timeout: 60_000 })
  const native = spawnSync(t.exe, ['run', 'srv.tin'], { cwd: d, encoding: 'utf8', env: { ...env, TINC_AS: 'tin' }, timeout: 60_000 })
  assert.deepEqual([native.status, native.stderr], [node.status, node.stderr])
})
