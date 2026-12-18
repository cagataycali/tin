// ws "/p" { open / message / close }: what the compiler accepts and refuses.
// The runtime (tin serve, native hub) is tested in tests/ws-server.test.ts.
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { check, compile } from '../src/compiler.ts'
import { wsDriverSource } from '../src/ws-handlers.ts'
import { parse } from '../src/parser.ts'

const server = (body: string, head = 'type Member = { room: string, nick: string }\n') =>
  `${head}server Chat grants [net.listen, model] {\n${body}\n}\n`

const CHAT = server(`  ws "/room/:id" {
    maxMessage: 65536
    maxBuffered: 131072
    onSlow: close
    idle: 30s
    open(c): Member => Member { room: c.param("id"), nick: "anon" }
    message(c, m, s: inout Member) {
      match m {
        WsText(t) => if t.startsWith("/nick ") { s.nick = t.slice(6, t.len) } else { c.publish("room:{s.room}", WsText("{s.nick}: {t}")) }
        WsBinary(_) => c.close(1003, "text only")
      }
    }
    close(c, code, reason, s: Member) { wsPublish("room:{s.room}", WsText("{s.nick} left ({code})")) }
  }
  post "/announce" (req) => { wsPublish("lobby", WsText(req.body)); "ok" }`)

test('a ws handler block type-checks; meta has the route, its export and its limits', () => {
  const p = check(CHAT)
  assert.deepEqual(p.meta.server?.wsh, [{ path: '/room/:id', params: ['id'], export: '__ws0', maxMessage: 65536, maxBuffered: 131072, onSlow: 'close', idleMs: 30000 }])
  assert.ok(compile(CHAT))
})

test('defaults: 1 MiB message, 1 MiB queue, drop, 120 s idle; message alone is enough', () => {
  const p = check(server('  ws "/echo" { message(c, m) { match m { WsText(t) => c.send(t).or(0), WsBinary(b) => c.sendBytes(b).or(0) } } }', ''))
  assert.deepEqual(p.meta.server?.wsh?.[0], { path: '/echo', params: [], export: '__ws0', maxMessage: 1 << 20, maxBuffered: 1 << 20, onSlow: 'drop', idleMs: 120000 })
})

test('the driver: open once, message per message with the data in place, close once with the data', () => {
  const decl = parse(CHAT).find((d) => d.k === 'server')!
  const src = wsDriverSource(decl as Extract<typeof decl, { k: 'server' }>)
  assert.match(src, /var s = __ws0_open\(c\)/)
  assert.match(src, /__ws0_message\(c, m, &s\)/)
  assert.match(src, /__ws0_close\(c, __host_wsp_code\(h\), __host_wsp_reason\(h\), s\)/)
})

test('agent ws routes still work next to handler routes', () => {
  const p = check(server('  ws "/voice" = Bot\n  ws "/chat" { message(c, m) {} }', 'agent Bot { model: "mock" }\n'))
  assert.deepEqual(p.meta.server?.ws, [{ path: '/voice', agent: 'Bot' }])
  assert.equal(p.meta.server?.wsh?.length, 1)
})

const refuses: [string, string, RegExp][] = [
  ['no message', '  ws "/a" { open(c) {} }', /ws "\/a" needs a message handler/],
  ['typed positional', '  ws "/a" { message(c: WsPeer, m) {} }', /'c' is always a WsPeer here; write it without a type/],
  ['data without open type', '  ws "/a" { message(c, m, s: inout Member) {} }', /open does not return any: write `open\(c\): Member => \.\.\.`/],
  ['data not inout', '  ws "/a" { open(c): Member => Member { room: "", nick: "" }\n message(c, m, s: Member) {} }', /message changes the connection's data in place: `s: inout T`/],
  ['close data inout', '  ws "/a" { open(c): Member => Member { room: "", nick: "" }\n message(c, m) {}\n close(c, code, reason, s: inout Member) {} }', /close sees the data last and cannot change it/],
  ['wrong data type', '  ws "/a" { open(c): Member => Member { room: "", nick: "" }\n message(c, m, s: inout string) {} }', /the connection's data is a Member \(what open returns\), not string/],
  ['too many', '  ws "/a" { message(c, m, s: inout int, t: int) {} }', /message takes c, m and, when open returns/],
  ['ret on message', '  ws "/a" { message(c, m): int => 1 }', /message returns nothing; only open returns a value/],
  ['twice', '  ws "/a" { message(c, m) {}\n message(c, m) {} }', /'message' is declared twice in ws "\/a"/],
  ['bad onSlow', '  ws "/a" { onSlow: wait\n message(c, m) {} }', /onSlow is drop .* or close/],
  ['idle too short', '  ws "/a" { idle: 10ms\n message(c, m) {} }', /idle is at least 1s/],
  ['size not int', '  ws "/a" { maxMessage: "1"\n message(c, m) {} }', /maxMessage is a number of bytes/],
  ['option twice', '  ws "/a" { maxBuffered: 10\n maxBuffered: 20\n message(c, m) {} }', /'maxBuffered' is set twice/],
  ['unknown member', '  ws "/a" { drain(c) {}\n message(c, m) {} }', /'drain' is not a ws handler/],
  ['path twice', '  ws "/a" { message(c, m) {} }\n  get "/a" (req) => "x"', /"\/a" is declared twice/],
  ['agent route params', '  ws "/v/:id" = Bot', /a ws path answered by an agent has no :parameters/],
  ['handler body type error', '  ws "/a" { message(c, m) { let x: int = m } }', /expected int, found WsMessage/],
]
for (const [name, body, re] of refuses) {
  test(`refused: ${name}`, () => {
    assert.throws(() => check(server(body, 'type Member = { room: string, nick: string }\nagent Bot { model: "mock" }\n')), re)
  })
}

// NET-B1: a handler's capabilities are the server's grants, as for an HTTP route
const caps: [string, string, RegExp][] = [
  ['exec in message', '  ws "/x" { message(c, m) { exec("ls", []); {} } }', /the message handler of ws \/x needs 'proc', which server 'Chat' does not grant/],
  ['fetch in open', '  ws "/x" { open(c) { fetch("https://a.example"); {} }\n message(c, m) {} }', /the open handler of ws \/x needs 'net.fetch', which server 'Chat' does not grant/],
  ['file write in close', '  ws "/x" { message(c, m) {}\n close(c, code, reason) { writeFile("log.txt", "x"); {} } }', /the close handler of ws \/x needs 'fs.write'/],
]
for (const [name, body, re] of caps) test(`grants: ${name}`, () => assert.throws(() => check(server(body, '')), re))

test('grants: granted capabilities are fine in handlers', () => {
  check(`server Chat grants [net.listen, proc] {\n  ws "/x" { message(c, m) { exec("ls", []); {} } }\n}\n`)
})

// NET-B2: everything about the connection is the client's: no injection through a message, a param, a header, the data
const T = (body: string) => `type D = { u: string }\nserver Chat grants [net.listen, proc, net.fetch, fs.write] {\n  ws "/x/:u" {\n${body}\n  }\n}\n`
const taint: [string, string, RegExp][] = [
  ['message → exec', 'message(c, m) { match m { WsText(t) => { exec(t, []); {} }, _ => {} } }', /in ws \/x\/:u message: the client's input reaches a program to run or its arguments/],
  ['param → fetch URL', 'message(c, m) { fetch(c.param("u")); {} }', /the client's input reaches the URL of fetch/],
  ['header → exec', 'open(c) { exec("echo", [c.headers.getOr("x", "")]); {} }\n message(c, m) {}', /in ws \/x\/:u open: the client's input reaches a program to run/],
  ['query → file path', 'message(c, m) { writeFile(c.query.getOr("f", "x"), "x"); {} }', /the client's input reaches a file path/],
  ['close reason → exec', 'message(c, m) {}\n close(c, code, reason) { exec(reason, []); {} }', /in ws \/x\/:u close: the client's input reaches a program to run/],
  ['data → exec', 'open(c): D => D { u: c.param("u") }\n message(c, m, d: inout D) { exec(d.u, []); {} }', /in ws \/x\/:u message: the client's input reaches a program to run/],
]
for (const [name, body, re] of taint) test(`taint: ${name}`, () => assert.throws(() => check(T(body)), re))

test('taint: program-written values are fine; a number parsed from the client is clean', () => {
  check(T('message(c, m) { exec("date", []); fetch("https://a.example/n/{parseInt(c.param("u")).or(0)}"); {} }'))
})

test('maxBuffered smaller than maxMessage is refused (an echo of the largest message could never be sent)', () => {
  assert.throws(() => check(server('  ws "/a" { maxMessage: 2048\n maxBuffered: 1024\n message(c, m) {} }', '')), /maxBuffered \(1024\) is smaller than maxMessage \(2048\)/)
  assert.throws(() => check(server('  ws "/a" { maxBuffered: 1024\n message(c, m) {} }', '')), /maxBuffered \(1024\) is smaller than maxMessage \(1048576\)/)
})

// hosts that cannot run handler routes refuse them at build time, with the reason
import { serverBuild } from '../src/deploy-build.ts'
import { checkTarget } from '../src/deploy.ts'
import { serveSource, WasiServeError } from '../src/wasi-serve.ts'

const WSH = 'server C grants [net.listen] {\n  ws "/x" { message(c, m) {} }\n  get "/" (req) => "hi"\n}\n'

test('deploy: handler routes are refused on Workers (isolates share nothing) and HTTP-only targets; cloudrun builds', () => {
  const { manifest } = serverBuild('main.tin', WSH)
  assert.deepEqual(manifest.routes.find((r) => r.kind === 'ws'), { method: 'GET', path: '/x', kind: 'ws', handler: '__ws0', handlers: true })
  const cf = checkTarget(manifest, 'cloudflare')
  assert.equal(cf[0]?.code, 'target-ws-handlers')
  assert.match(cf[0].message, /spreads connections over isolates that share nothing/)
  for (const t of ['vercel', 'azure', 'lambda'] as const) {
    const e = checkTarget(manifest, t)
    assert.equal(e[0]?.code, 'target-ws', t)
    assert.match(e[0].fix, /use --target cloudrun;/, t)
  }
  assert.deepEqual(checkTarget(manifest, 'cloudrun'), [])
})

test('WASI refuses handler routes (wasi:http 0.2 has no upgrade); a native server hands them to its hub', () => {
  const meta = check(WSH).meta
  assert.throws(() => serveSource(meta, () => ''), (e: Error) => e instanceof WasiServeError && /wasi:http 0.2 cannot do \(the proxy world has no 101 Switching Protocols\)/.test(e.message))
  const src = serveSource(meta, (i) => String(i), true)
  assert.match(src, /fn __tin_ws_hub\(\) \{\n  loop \{\n    let h = __host_wsp_accept\(\)/)
  assert.match(src, /return __tin_wsh_answer\(0, "1048576 1048576 0 120000", path, params, query, headers\)/)
})
