// `server` declarations: syntax, grants, request taint, the fetch handler and `tin serve`.
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
import { mkdtempSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { compile, CompileError } from '../src/compiler.ts'
import { createHandler, matchPath } from '../src/serve.ts'
import { listen } from '../src/serve-node.ts'
import { format } from '../src/fmt.ts'
import { bundle } from '../src/modules.ts'
import type { HandlerOptions } from '../src/serve.ts'

const handler = (src: string, opts: Partial<HandlerOptions> = {}) => {
  const { wasm } = compile(src, 'app.tin')
  return createHandler({ wasm: new WebAssembly.Module(wasm), log: () => {}, ...opts })
}
const call = async (h: ReturnType<typeof handler>, method: string, path: string, body?: string, headers: Record<string, string> = {}) => {
  const r = await h.fetch(new Request('http://tin.test' + path, { method, body, headers }))
  return { status: r.status, type: r.headers.get('content-type'), text: await r.text(), headers: r.headers }
}
const fails = (src: string, pattern: RegExp) => {
  assert.throws(() => compile(src, 'app.tin'), (e: unknown) => {
    assert.ok(e instanceof CompileError, String(e))
    assert.match(e.message, pattern)
    return true
  })
}
const errorOf = (src: string) => {
  try {
    compile(src, 'app.tin')
  } catch (e) {
    if (e instanceof CompileError) return e
    throw e
  }
  throw new Error('compiled')
}

const APP = `
/// Answers support questions.
agent Support { model: "mock" }
type Order = { id: int, item: string }
server Api grants [net.listen(8080), model] {
  get "/" => "hello"
  get "/hello/:name" (req) => "hi {req.params.at("name")}"
  get "/hello/me" => "static first"
  post "/ask" (req) { Support(req.body) }
  get "/order/:id" (req): Order => Order { id: 7, item: req.params.at("id") }
  get "/teapot" => respond(418, "short and stout")
  get "/q" (req) => req.query.getOr("x", "none") + " " + req.headers.getOr("x-tag", "-")
  get "/boom" => { let xs = [1]; "{xs[3]}" }
  delete "/thing/:id" (req) { print("deleted {req.params.at("id")}") }
}`

test('a server answers its routes: text, JSON, Response, 204, path params and static-first matching', async () => {
  const h = handler(APP)
  assert.deepEqual(await call(h, 'GET', '/').then((r) => [r.status, r.type, r.text]), [200, 'text/plain; charset=utf-8', 'hello'])
  assert.equal((await call(h, 'GET', '/hello/ada%20l')).text, 'hi ada l')
  assert.equal((await call(h, 'GET', '/hello/me')).text, 'static first')
  assert.equal((await call(h, 'POST', '/ask', 'where is my tea')).text, 'mock: where is my tea')
  const order = await call(h, 'GET', '/order/42')
  assert.equal(order.type, 'application/json; charset=utf-8')
  assert.deepEqual(JSON.parse(order.text), { id: 7, item: '42' })
  const pot = await call(h, 'GET', '/teapot')
  assert.deepEqual([pot.status, pot.text], [418, 'short and stout'])
  assert.equal((await call(h, 'GET', '/q?x=1&x=2', undefined, { 'X-Tag': 'blue' })).text, '2 blue')
  assert.equal((await call(h, 'DELETE', '/thing/9')).status, 204)
})

test('wrong method is 405 with Allow, unknown path is 404, HEAD has no body', async () => {
  const h = handler(APP)
  const r = await call(h, 'POST', '/hello/x')
  assert.equal(r.status, 405)
  assert.equal(r.headers.get('allow'), 'GET')
  assert.equal((await call(h, 'GET', '/nope')).status, 404)
  const head = await call(h, 'HEAD', '/')
  assert.deepEqual([head.status, head.text], [200, ''])
})

test('per-request isolation: a panic is a 500 for that request only, and no state survives a request', async () => {
  const h = handler(APP)
  const boom = await call(h, 'GET', '/boom')
  assert.equal(boom.status, 500)
  assert.match(boom.text, /index 3 is out of bounds/)
  assert.equal((await call(h, 'GET', '/')).text, 'hello')
  // an agent remembers a conversation within one instance; each request gets a fresh one
  const counter = handler(`
agent Counter { model: "mock" }
server Api grants [net.listen, model] { get "/turns" => { Counter("hi"); "{Counter.turns()}" } }`)
  const all = await Promise.all([1, 2, 3, 4].map(() => call(counter, 'GET', '/turns')))
  assert.deepEqual(all.map((r) => r.text), ['1', '1', '1', '1'])
})

test('limits: body over maxBodyBytes is 413, over maxConcurrent is 503, past the timeout is 504', async () => {
  const big = handler(APP, { limits: { maxBodyBytes: 8 } })
  assert.equal((await call(big, 'POST', '/ask', 'x'.repeat(9))).status, 413)
  const slow = handler(`server Api grants [net.listen] { get "/" => { sleep(200ms); "ok" } }`, { limits: { maxConcurrent: 1, requestTimeoutMs: 5000 } })
  const first = call(slow, 'GET', '/')
  const second = await call(slow, 'GET', '/')
  assert.equal(second.status, 503)
  assert.equal(second.headers.get('retry-after'), '1')
  assert.equal((await first).text, 'ok')
  const timed = handler(`server Api grants [net.listen] { get "/" => { sleep(500ms); "late" } }`, { limits: { requestTimeoutMs: 20 } })
  assert.equal((await call(timed, 'GET', '/')).status, 504)
})

test('every agent is an endpoint: JSON, SSE streaming, a description, and MCP tools', async () => {
  const h = handler(APP)
  const j = await call(h, 'POST', '/agents/Support', JSON.stringify({ prompt: 'hi' }), { 'content-type': 'application/json' })
  assert.deepEqual(JSON.parse(j.text), { text: 'mock: hi', turns: 1, tokens: 19 })
  const sse = await call(h, 'POST', '/agents/Support', 'hello', { accept: 'text/event-stream' })
  assert.equal(sse.type, 'text/event-stream; charset=utf-8')
  assert.match(sse.text, /^event: text\ndata: \{"text":"mock: hello"\}\n\nevent: done\ndata: \{"text":"mock: hello","turns":1,"tokens":\d+\}\n\n$/)
  assert.equal(JSON.parse((await call(h, 'GET', '/agents/Support')).text).description, 'Answers support questions.')
  assert.equal((await call(h, 'POST', '/agents/Nobody', 'x')).status, 404)
  assert.equal((await call(h, 'POST', '/agents/Support', '{"no": 1}', { 'content-type': 'application/json' })).status, 400)
  // what `curl -d '{"prompt":"hi"}'` sends (form content-type, or none): still the JSON prompt; text/plain stays literal
  const form = await call(h, 'POST', '/agents/Support', '{"prompt":"hi"}', { 'content-type': 'application/x-www-form-urlencoded' })
  assert.equal(JSON.parse(form.text).text, 'mock: hi')
  const bare = await h.fetch(new Request('http://tin.test/agents/Support', { method: 'POST', body: new TextEncoder().encode(' {"prompt": "hey"}') }))
  assert.equal(bare.headers.get('content-type')?.includes('json') && (await bare.json()).text, 'mock: hey', 'no content-type at all')
  assert.equal(JSON.parse((await call(h, 'POST', '/agents/Support', '{"prompt":"hi"}', { 'content-type': 'text/plain' })).text).text, 'mock: {"prompt":"hi"}')
  assert.equal(JSON.parse((await call(h, 'POST', '/agents/Support', '{"prompt":"hi","x":1}', { 'content-type': 'application/x-www-form-urlencoded' })).text).text, 'mock: {"prompt":"hi","x":1}', 'only exactly {prompt} is unwrapped')
  const rpc = (body: unknown) => call(h, 'POST', '/mcp', JSON.stringify(body), { 'content-type': 'application/json' }).then((r) => JSON.parse(r.text))
  assert.equal((await rpc({ jsonrpc: '2.0', id: 1, method: 'initialize', params: { protocolVersion: '2025-06-18' } })).result.protocolVersion, '2025-06-18')
  assert.deepEqual((await rpc({ jsonrpc: '2.0', id: 2, method: 'tools/list' })).result.tools.map((t: any) => t.name), ['Support'])
  assert.deepEqual((await rpc({ jsonrpc: '2.0', id: 3, method: 'tools/call', params: { name: 'Support', arguments: { prompt: 'yo' } } })).result.content, [{ type: 'text', text: 'mock: yo' }])
  assert.equal((await call(h, 'POST', '/mcp', JSON.stringify({ jsonrpc: '2.0', method: 'notifications/initialized' }))).status, 202)
  assert.deepEqual(JSON.parse((await call(h, 'GET', '/healthz')).text), { ok: true })
})

test('SSE streams tool calls and their results as they happen', async () => {
  const h = handler(`
/// Add two integers.
tool fn add(a: int, b: int): int => a + b
agent Calc { model: "mock", tools: [add] }
server Api grants [net.listen, model] {}`)
  const sse = await call(h, 'POST', '/agents/Calc', 'add 2 and 3', { accept: 'text/event-stream' })
  const events = [...sse.text.matchAll(/event: (\w+)\ndata: (.*)\n\n/g)].map((m) => [m[1], JSON.parse(m[2])])
  assert.deepEqual(events.map((e) => e[0]), ['tool', 'tool_result', 'text', 'done'])
  assert.deepEqual(events[0][1], { name: 'add', input: { a: 2, b: 3 } })
  assert.deepEqual(events[1][1], { name: 'add', output: '5', ok: true })
})

test('agents: [..] limits which agents get endpoints; guarded tools are denied without an approver', async () => {
  const h = handler(`
guarded tool fn wire(to: string): string => "sent to {to}"
agent Open { model: "mock" }
agent Banker { model: "mock", tools: [wire] }
server Api grants [net.listen, model] { agents: [Banker] }`)
  assert.equal((await call(h, 'POST', '/agents/Open', 'x')).status, 404)
  const sse = await call(h, 'POST', '/agents/Banker', "wire 'bob'", { accept: 'text/event-stream' })
  assert.match(sse.text, /"ok":false/)
  assert.match(sse.text, /not approved/)
})

test('a file of agents with no server is served with an implicit one (compile option serve)', async () => {
  fails(`agent A { model: "mock" }`, /no `fn main\(\)` found/)
  const { wasm } = compile(`agent A { model: "mock" }`, 'a.tin', { serve: true })
  const h = createHandler({ wasm: new WebAssembly.Module(wasm), log: () => {} })
  assert.equal(h.server.name, 'App')
  assert.equal(JSON.parse((await call(h, 'POST', '/agents/A', 'q')).text).text, 'mock: q')
})

test('grants: net.listen is required, every capability a handler reaches must be granted, and the error says what to write', () => {
  const noListen = errorOf(`server Api { get "/" => "x" }`)
  assert.match(noListen.message, /server 'Api' listens, so it must grant net.listen/)
  assert.equal(noListen.diagnostic.fix, undefined)
  assert.match(noListen.diagnostic.notes.join('\n'), /add it: `grants \[net\.listen\]`/)
  const noModel = errorOf(`agent S { model: "mock" }\nserver Api grants [net.listen] { post "/a" (req) => S(req.body) }`)
  assert.match(noModel.message, /needs 'model', which server 'Api' does not grant/)
  // what a server may do is widened by the person writing it, never by a fix: the note says how
  assert.equal(noModel.diagnostic.fix, undefined)
  assert.match(noModel.diagnostic.notes.join('\n'), /add it: `grants \[net\.listen, model\]`/)
  fails(`server Api grants [net.listen] { get "/" => match fetch("https://example.com") { Ok(b) => b, Err(e) => e } }`, /needs 'net.fetch'/)
  fails(`server Api grants [net.listen, env] { get "/" => "x" }\nagent A { model: "mock" }`, /agent 'A' \(it has an endpoint\) needs 'model'/)
  fails(`server Api grants [net.lisen] { get "/" => "a" }`, /unknown capability 'net.lisen'/)
  fails(`server Api grants [net.listen(99999)] { get "/" => "a" }`, /port 99999 is out of range/)
  fails(`server Api grants [net.listen] { get "/" => { exit(1); "x" } }`, /would call exit\(\)/)
  fails(`server Api grants [net.listen] { get "/" => input("name? ") }`, /would read from stdin/)
})

test('syntax errors: paths, reserved paths, duplicates, two servers, handler parameter', () => {
  fails(`server Api grants [net.listen] { get "x" => "a" }`, /a route path starts with '\/'/)
  fails(`server Api grants [net.listen] { get "/agents/x" => "a" }`, /answered by the server itself/)
  fails(`server Api grants [net.listen] { get "/.well-known/x" => "a" }`, /answered by the server itself/)
  fails(`server Api grants [net.listen] { get "/a/:x" => "a"\n get "/a/:y" => "b" }`, /GET "\/a\/:y" is declared twice/)
  fails(`server Api grants [net.listen] { get "/a/:x/:x" => "a" }`, /appears twice/)
  fails(`server A grants [net.listen] {}\nserver B grants [net.listen] {}`, /a program has one server/)
  fails(`server Api grants [net.listen] { get "/" (req: Request) => "a" }`, /always a Request/)
  fails(`server Api grants [net.listen] { fetch "/" => "a" }`, /'fetch' is not a route/)
  fails(`server api grants [net.listen] {}`, /start with an uppercase letter/)
  fails(`server Api grants [net.listen] { agents: [Nope] }`, /'Nope' is not an agent/)
  fails(`server Api grants [net.listen] { ws "/v" = Nope }`, /'Nope' is not an agent/)
})

test('request taint: request input may not reach an extern fn or a fetch URL; parse or encode it first', () => {
  const js = `import js "./db.mjs" { extern fn query(sql: string): string }\n`
  fails(`${js}server Api grants [net.listen, js] { post "/q" (req) => query("select * from t where name = '{req.body}'") }`, /in POST \/q: the request's input reaches extern fn query/)
  // through a helper function, a header, a query value, an array
  fails(`${js}fn find(n: string): string => query("... {n}")\nserver Api grants [net.listen, js] { get "/q" (req) => find(req.headers.getOr("x", "")) }`, /reaches extern fn query/)
  fails(`${js}server Api grants [net.listen, js] { get "/q" (req) { var xs: string[] = []; xs.push(req.query.getOr("q", "")); query(xs[0]) } }`, /reaches extern fn query/)
  fails(`${js}server Api grants [net.listen, js] { get "/q" (req) => query(req.path) }`, /reaches extern fn query/)
  fails(`server Api grants [net.listen, net.fetch] { get "/p/:u" (req) => match fetch(req.params.at("u")) { Ok(b) => b, Err(e) => e } }`, /reaches the URL of fetch/)
  // what is allowed: a parsed number, a bool computed from it, text the program wrote, an encoded URL part
  compile(`${js}server Api grants [net.listen, js] { get "/q" (req) { let n = match parseInt(req.query.getOr("id", "0")) { Some(v) => v, None => 0 }\n query("select * from t where id = {n}") } }`, 'app.tin')
  compile(`${js}server Api grants [net.listen, js] { get "/q" (req) => query(if req.body.contains("all") { "select *" } else { "select 1" }) }`, 'app.tin')
  compile(`server Api grants [net.listen, net.fetch] { get "/p/:u" (req) => match fetch("https://api.example.com/users/{encodeUri(req.params.at("u"))}") { Ok(b) => b, Err(e) => e } }`, 'app.tin')
})

test('request taint survives every container path (B1): a void call that stores or sinks its argument still counts', () => {
  const js = `import js "./db.mjs" { extern fn query(sql: string): string }\n`
  const route = (body: string) => `${js}server Api grants [net.listen, js] { get "/q" (req) {\n let q = req.query.getOr("q", "")\n ${body}\n } }`
  const paths: [string, string][] = [
    ['map loop value', 'var m: Map<string, string> = newMap()\n m.set("k", q)\n var out = ""\n for k, v in m { out = v }\n query(out)'],
    ['map loop key', 'var m: Map<string, int> = newMap()\n m.set(q, 1)\n var out = ""\n for k, v in m { out = k }\n query(out)'],
    ['map keys()', 'var m: Map<string, int> = newMap()\n m.set(q, 1)\n query(m.keys()[0])'],
    ['map values()', 'var m: Map<string, string> = newMap()\n m.set("k", q)\n query(m.values()[0])'],
    ['map getOr', 'var m: Map<string, string> = newMap()\n m.set("k", q)\n query(m.getOr("k", ""))'],
    ['set loop', 'var s: Set<string> = newSet()\n s.add(q)\n var out = ""\n for x in s { out = x }\n query(out)'],
    ['array pop', 'var xs: string[] = []\n xs.push(q)\n query(xs.pop())'],
    ['array sort', 'var xs: string[] = ["a"]\n xs.push(q)\n xs = xs.sort()\n query(xs[1])'],
    ['an inout helper', 'var xs: string[] = []\n keep(&xs, q)\n query(xs[0])'],
    ['a void helper that sinks', 'run(q)\n "ok"'],
  ]
  for (const [name, body] of paths) {
    const src = route(body) + '\nfn keep(xs: inout string[], v: string) { xs.push(v) }\nfn run(x: string) { query(x) }'
    assert.throws(() => compile(src, 'app.tin'), (e: unknown) => e instanceof CompileError && /reaches extern fn query/.test(e.message), name)
  }
})

test('a sanitizer cleans only for its own sink (B2): escapeHtml and encodeUri do not clean text for an extern fn', () => {
  const js = `import js "./db.mjs" { extern fn sh(c: string): string }\n`
  fails(`${js}server Api grants [net.listen, js] { post "/run" (req) => sh("ls " + escapeHtml(req.body)) }`, /reaches extern fn sh[^]*escapeHtml and encodeUri do not clean/)
  fails(`${js}server Api grants [net.listen, js] { post "/run" (req) => sh("ls " + encodeUri(req.body)) }`, /reaches extern fn sh/)
  // escapeHtml is not a URL encoder either
  fails(`server Api grants [net.listen, net.fetch] { get "/p/:u" (req) => match fetch("https://x.example/{escapeHtml(req.params.at("u"))}") { Ok(b) => b, Err(e) => e } }`, /reaches the URL of fetch/)
  // a parsed number is clean for both
  compile(`${js}server Api grants [net.listen, js] { post "/run" (req) => sh("kill {match parseInt(req.body) { Some(n) => n, None => 0 }}") }`, 'app.tin')
})

test('request input may not set a response header (B3): literal, .set, [k] = v, field assignment, a helper', async () => {
  const srv = (body: string, extra = '') => `${extra}server Api grants [net.listen] { get "/r" (req) {\n let to = req.query.getOr("to", "/")\n ${body}\n } }`
  const attacks: [string, string, string?][] = [
    ['literal', 'Response { status: 302, headers: mapOf([("Location", to)]), body: "" }'],
    ['.set', 'var r = respond(302, "")\n r.headers.set("Location", to)\n r'],
    ['[k] = v', 'var r = respond(302, "")\n r.headers["Location"] = to\n r'],
    ['a header name', 'var r = respond(200, "")\n r.headers[to] = "1"\n r'],
    ['field assignment', 'var r = respond(302, "")\n r.headers = mapOf([("Location", to)])\n r'],
    ['a helper', 'redirect(to)', 'fn redirect(u: string): Response => Response { status: 302, headers: mapOf([("Location", u)]), body: "" }\n'],
  ]
  for (const [name, body, extra] of attacks) {
    assert.throws(() => compile(srv(body, extra), 'app.tin'), (e: unknown) => e instanceof CompileError && /reaches a response header[^]*open redirect/.test(e.message), name)
  }
  // allowed: headers the program writes (even when the body is the client's), and an encodeUri'd path part
  const h = handler(srv('var r = respond(302, req.body)\n r.headers["Location"] = "/a"\n r.headers.set("X-A", "1")\n r.headers["X-B"] = "/u/" + encodeUri(to)\n r'))
  const res = await call(h, 'GET', '/r?to=https://evil.example')
  assert.equal(res.status, 302)
  assert.equal(res.headers.get('location'), '/a')
  assert.equal(res.headers.get('x-a'), '1')
  assert.equal(res.headers.get('x-b'), '/u/https%3A%2F%2Fevil.example')
})

test('a model\'s reply, a tool parameter or mesh data may not set a response header either (Location, a cookie); encodeUri or the program\'s own text may', async () => {
  const ag = 'agent A { model: "mock" }\n'
  const srv = (route: string, extra = ag, grants = 'net.listen, model') => `${extra}server Api grants [${grants}] {\n  ${route}\n}`
  const refused: [string, string, RegExp][] = [
    ['reply → Location', srv('get "/r" (req) => Response { status: 302, headers: mapOf([("Location", A("where"))]), body: "" }'), /a value from a model's reply reaches a response header/],
    ['reply → [k] = v', srv('get "/r" (req) {\n var r = respond(302, "")\n r.headers["Location"] = A("where")\n r\n }'), /a value from a model's reply reaches a response header/],
    ['reply → cookie value', srv('get "/r" (req) => respond(200, "hi").setCookie(cookie("sid", A("id")))'), /a value from a model's reply reaches a response header/],
    ['reply → cookie path', srv('get "/r" (req) => respond(200, "hi").setCookie(cookie("sid", "1").path(A("p")))'), /a value from a model's reply reaches a response header/],
    ['request → cookie value', srv('get "/r" (req) => respond(200, "hi").setCookie(cookie("sid", req.query.getOr("v", "")))', '', 'net.listen'), /the request's input reaches a response header/],
    ['tool parameter', srv('get "/r" (req) => A("x")', 'tool fn go(to: string): Response => Response { status: 302, headers: mapOf([("Location", to)]), body: "" }\nagent A { model: "mock", tools: [go] }\n'), /tool 'go' lets the model choose a response header/],
    ['mesh answer', srv('get "/r" (req) => Response { status: 302, headers: mapOf([("Location", mesh.ask("p", "where").or(""))]), body: "" }', 'import "std/mesh"\n', 'net.listen, mesh'), /a value from the mesh chooses a response header/],
  ]
  const meshDir = mkdtempSync(join(tmpdir(), 'tin-hdr-'))
  const build = (src: string) => {
    if (!src.startsWith('import')) return compile(src, 'app.tin')
    const j = bundle(join(meshDir, 'app.tin'), src)
    return compile(j.src, join(meshDir, 'app.tin'), { segments: j.segments })
  }
  for (const [name, src, re] of refused) assert.throws(() => build(src), (e: unknown) => e instanceof CompileError && re.test(e.message) && /open redirect \(Location\) or a set cookie/.test(e.message), name)
  // allowed: the reply as the body, an encodeUri'd part of the program's own path, a number parsed from it, a request
  // value encodeUri'd into a cookie, and a response next to a cookie the program writes
  const h = handler(srv('get "/r" (req) {\n var r = respond(302, A("body"))\n r.headers["Location"] = "/t/" + encodeUri(A("a/b"))\n r.headers["X-N"] = "{parseInt(A("7")).or(0)}"\n r.setCookie(cookie("q", encodeUri(req.query.getOr("q", ""))))\n }\n  get "/c" (req) => respond(200, req.body).setCookie(cookie("a", "b"))'))
  const res = await call(h, 'GET', '/r?q=x y')
  assert.equal(res.status, 302)
  assert.match(res.headers.get('location') ?? '', /^\/t\/mock%3A%20/)
  assert.equal(res.headers.get('set-cookie'), 'q=x%20y')
})

test('encodeUri and escapeHtml', async () => {
  const h = handler(`server Api grants [net.listen] {
  get "/e" (req) => encodeUri(req.query.getOr("s", ""))
  get "/h" (req) => escapeHtml(req.query.getOr("s", ""))
}`)
  assert.equal((await call(h, 'GET', '/e?s=' + encodeURIComponent('a b/c?d=é&~'))).text, 'a%20b%2Fc%3Fd%3D%C3%A9%26~')
  assert.equal((await call(h, 'GET', '/h?s=' + encodeURIComponent(`<a href="x">'&`))).text, '&lt;a href=&quot;x&quot;&gt;&#39;&amp;')
})

test('a program without a server keeps its own Request and Response types', () => {
  compile(`type Request = { url: string }\ntype Response = { code: int }\nfn main() { print(Request { url: "x" }.url) }`, 'app.tin')
})

test('matchPath decodes parameters and rejects empty or malformed ones', () => {
  assert.deepEqual(matchPath('/a/:x', '/a/b%2Fc'), { x: 'b/c' })
  assert.equal(matchPath('/a/:x', '/a/'), undefined)
  assert.equal(matchPath('/a/:x', '/a/%E0%A4%A'), undefined)
  assert.equal(matchPath('/a', '/a/b'), undefined)
})

test('tin serve runs the server on localhost and tin run points at it', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'tin-serve-'))
  const file = join(dir, 'app.tin')
  writeFileSync(file, `agent Helper { model: "mock" }\nserver Api grants [net.listen, model] { get "/hi/:n" (req) => "hi {req.params.at("n")}" }\n`)
  const run = spawn(process.execPath, ['bin/tin', 'run', file], { stdio: 'pipe' })
  let runErr = ''
  run.stderr.on('data', (d) => (runErr += d))
  assert.equal(await new Promise((r) => run.on('exit', r)), 1)
  assert.match(runErr, /this program is a server \(no fn main\): start it with {2}tin serve/)
  const child = spawn(process.execPath, ['bin/tin', 'serve', file, '--port', '0'], { stdio: 'pipe' })
  try {
    const base = await new Promise<string>((resolve, reject) => {
      let out = ''
      child.stdout.on('data', (d) => {
        out += d
        const m = /on (http:\/\/127\.0\.0\.1:\d+)/.exec(out)
        if (m) resolve(m[1])
      })
      child.on('exit', (code) => reject(new Error(`exited ${code}: ${out}`)))
    })
    assert.equal(await (await fetch(base + '/hi/ada')).text(), 'hi ada')
    const sse = await fetch(base + '/agents/Helper', { method: 'POST', body: 'yo', headers: { accept: 'text/event-stream' } })
    assert.match(await sse.text(), /event: done/)
  } finally {
    child.kill()
  }
})

test('tin fmt keeps a server as written: grants [..] and "/path" (req) keep their spaces', () => {
  const src = `server Api grants [net.listen(8080), model] {\n  get "/hello/:name" (req) => "hi {req.params.at("name")}"\n  ws "/voice" = Concierge\n}\n`
  assert.equal(format(src), src)
})

test('WebSocket: /agents/<Name>/ws holds one conversation per socket; a ws route reaches its agent; others are refused', async () => {
  const h = handler(`/// Says hi.\nagent Hello { model: "mock" }\nagent Other { model: "mock" }\nagent Hidden { model: "mock" }\nserver Api grants [net.listen, model] {\n agents: [Hello]\n ws "/chat" = Other\n get "/" (req) => "hi"\n}`)
  assert.equal(h.wants(new Request('http://x/agents/Hello/ws', { headers: { upgrade: 'websocket' } })), true)
  assert.equal(h.wants(new Request('http://x/agents/Hidden/ws', { headers: { upgrade: 'websocket' } })), false, 'Hidden is not exposed')
  assert.equal(h.wants(new Request('http://x/chat', { headers: { upgrade: 'websocket' } })), true)
  const { server, port } = await listen(() => h, 0)
  try {
    const talk = (path: string, msgs: string[]) =>
      new Promise<any[]>((resolve, reject) => {
        const ws = new WebSocket(`ws://127.0.0.1:${port}${path}`)
        const got: any[] = []
        let done = 0
        ws.onopen = () => msgs.forEach((m) => ws.send(m))
        ws.onmessage = (m) => {
          const e = JSON.parse(String(m.data))
          got.push(e)
          if ((e.type === 'done' || e.type === 'error') && ++done === msgs.length) ws.close()
        }
        ws.onclose = () => resolve(got)
        ws.onerror = () => reject(new Error('socket error'))
      })
    const a = await talk('/agents/Hello/ws', ['hi there', JSON.stringify({ prompt: 'again' }), JSON.stringify({ type: 'prompt', text: 'third' }), '{bad'])
    const dones = a.filter((e) => e.type === 'done')
    assert.deepEqual(dones.map((e) => e.text), ['mock: hi there', 'mock: again', 'mock: third'])
    assert.ok(dones[1].tokens > dones[0].tokens, 'the second turn sees the first: one conversation per socket')
    assert.match(a.at(-1).message, /not valid JSON/)
    const b = await talk('/chat', ['yo'])
    assert.equal(b.at(-1).text, 'mock: yo')
    // a path with no agent is not upgraded
    await assert.rejects(talk('/agents/Hidden/ws', ['x']))
  } finally {
    server.close()
  }
})

test('WebSocket: a voice agent hears PCM16 from the socket and answers with PCM16 (ws route, mock model)', async () => {
  const h = handler(`/// Talks.\nvoice agent Concierge { model: "mock" }\nserver Api grants [net.listen, model] {\n ws "/voice" = Concierge\n}`)
  const { server, port } = await listen(() => h, 0)
  try {
    const got = await new Promise<{ events: any[]; audio: number }>((resolve, reject) => {
      const ws = new WebSocket(`ws://127.0.0.1:${port}/voice?rate=16000`)
      ws.binaryType = 'arraybuffer'
      const events: any[] = []
      let audio = 0
      ws.onopen = () => {
        for (let c = 0; c < 15; c++) {
          const s = new Int16Array(1600)
          if (c < 10) for (let i = 0; i < 1600; i++) s[i] = Math.round(0.3 * 32767 * Math.sin((2 * Math.PI * 440 * (c * 1600 + i)) / 16000))
          ws.send(s.buffer)
        }
        ws.send(JSON.stringify({ type: 'end' }))
      }
      ws.onmessage = (m) => (typeof m.data === 'string' ? events.push(JSON.parse(m.data)) : (audio += (m.data as ArrayBuffer).byteLength))
      ws.onclose = () => resolve({ events, audio })
      ws.onerror = () => reject(new Error('socket error'))
    })
    assert.deepEqual(got.events[0], { type: 'hello', agent: 'Concierge', inputRate: 16000 })
    // the format comes before the first audio; live captions may come before it (what was heard)
    assert.deepEqual(got.events.find((e: any) => e.type === 'format'), { type: 'format', rate: 24000 })
    assert.deepEqual(got.events.filter((e: any) => e.type === 'transcript').map((e: any) => e.role), ['user', 'assistant'])
    const done = got.events.at(-1)
    assert.equal(done.type, 'done', JSON.stringify(got.events))
    assert.match(done.transcript, /^user: \(1\.0 s of speech\)\nassistant: mock: /)
    assert.ok(got.audio > 24000, `the agent spoke (${got.audio} bytes)`)
    // a bad rate is still upgraded: the socket then refuses it with a message
    const r = h.wants(new Request(`http://x/voice?rate=1`, { headers: { upgrade: 'websocket' } }))
    assert.equal(r, true)
  } finally {
    server.close()
  }
  const res = await call(h, 'POST', '/agents/Concierge', 'hi')
  assert.equal(res.status, 400)
  assert.match(res.text, /open a WebSocket to \/agents\/Concierge\/ws/)
})

// ── a voice socket shown pictures and sent typed words (src/serve.ts voiceSocket, src/voice-host.ts SideInput) ──

/** A 1×1 PNG, and the same as base64. */
const PNG = Buffer.from('89504e470d0a1a0a0000000d4948445200000001000000010802000000907753de0000000c4944415478da63b8212d0d0002dd010fcdb217be0000000049454e44ae426082', 'hex')
const PNG64 = PNG.toString('base64')
const J = (v: unknown) => JSON.stringify(v)
/** One second of a 440 Hz tone then half a second of quiet, at 16 kHz in 100 ms chunks: the mock hears 1.0 s of speech. */
const speech = () => Array.from({ length: 15 }, (_, c) => {
  const s = new Int16Array(1600)
  if (c < 10) for (let i = 0; i < 1600; i++) s[i] = Math.round(0.3 * 32767 * Math.sin((2 * Math.PI * 440 * (c * 1600 + i)) / 16000))
  return s.buffer
})

/**
 * A call on a voice socket: `script` sends what the test wants (it may wait for events first), and every JSON event is
 * collected until the server closes the socket. Audio counts as bytes.
 */
function voiceCall(port: number, path: string, script: (ws: WebSocket, next: (pred: (e: any) => boolean) => Promise<any>) => unknown): Promise<{ events: any[]; audio: number; close: number }> {
  return new Promise((resolve, reject) => {
    const ws = new WebSocket(`ws://127.0.0.1:${port}${path}`)
    ws.binaryType = 'arraybuffer'
    const events: any[] = []
    let audio = 0
    const waiting: { pred: (e: any) => boolean; done: (e: any) => void }[] = []
    const timer = setTimeout(() => (ws.close(), reject(new Error(`no close after 15 s: ${J(events)}`))), 15000)
    const next = (pred: (e: any) => boolean) => new Promise<any>((done) => {
      const seen = events.find(pred)
      if (seen) return done(seen)
      waiting.push({ pred, done })
    })
    ws.onopen = () => void script(ws, next)
    ws.onmessage = (m) => {
      if (typeof m.data !== 'string') return void (audio += (m.data as ArrayBuffer).byteLength)
      const e = JSON.parse(m.data)
      events.push(e)
      for (const w of waiting.splice(0)) (w.pred(e) ? w.done(e) : waiting.push(w))
    }
    ws.onclose = (e) => (clearTimeout(timer), resolve({ events, audio, close: e.code }))
    ws.onerror = () => {}
  })
}
const voiceServer = async (src: string, opts: Partial<HandlerOptions> = {}) => {
  const h = handler(src, opts)
  const { server, port } = await listen(() => h, 0)
  return { h, port, close: () => server.close() }
}
const EYES = `voice agent Eyes { model: "mock" }\nserver Look grants [net.listen, model] {\n ws "/talk" = Eyes\n agents: [Eyes]\n}`

test('voice socket: a picture, then typed words: the agent answers about the picture, and the events come in order', async () => {
  const srv = await voiceServer(EYES)
  try {
    for (const path of ['/talk', '/agents/Eyes/ws']) {
      const r = await voiceCall(srv.port, path, (ws) => {
        ws.send(J({ type: 'image', mediaType: 'image/png', data: PNG64, id: 'frame-1' }))
        ws.send(J({ type: 'text', text: 'what is this?' }))
        ws.send(J({ type: 'end' }))
      })
      assert.deepEqual(r.events.map((e) => e.type), ['hello', 'seen', 'partial', 'transcript', 'format', 'done'], `${path}: ${J(r.events)}`)
      // seen: the session has the picture (its type and size as the model got it, and the client's id)
      assert.deepEqual(r.events[1], { type: 'seen', mediaType: 'image/png', bytes: 69, id: 'frame-1' })
      assert.equal(r.events[3].text, 'mock: what is this? [picture: image/png, 69 bytes]')
      // typed words are in the transcript as the user's
      assert.equal(r.events.at(-1).transcript, 'user: what is this?\nassistant: mock: what is this? [picture: image/png, 69 bytes]')
      assert.ok(r.audio > 0, 'the answer is spoken too')
      assert.equal(r.close, 1000)
    }
  } finally {
    srv.close()
  }
})

test('voice socket: typed words alone are a call without a microphone; each is answered, and end closes it after the reply', async () => {
  const srv = await voiceServer(EYES)
  try {
    const t0 = Date.now()
    const r = await voiceCall(srv.port, '/talk', async (ws, next) => {
      ws.send(J({ type: 'text', text: 'hello' }))
      await next((e) => e.type === 'transcript')
      ws.send(J({ type: 'text', text: 'and again' }))
      await next((e) => e.type === 'transcript' && e.text === 'mock: and again')
      ws.send(J({ type: 'end' }))
    })
    assert.deepEqual(r.events.filter((e) => e.type === 'transcript').map((e) => `${e.role}: ${e.text}`), ['assistant: mock: hello', 'assistant: mock: and again'])
    assert.equal(r.events.at(-1).type, 'done', J(r.events))
    assert.equal(r.events.at(-1).transcript, 'user: hello\nassistant: mock: hello\nuser: and again\nassistant: mock: and again')
    assert.ok(!r.events.some((e) => e.type === 'error'), J(r.events))
    // no trailing quiet after typed words: done comes once the agent has been quiet idleMs (2 s), not 2 s more
    assert.ok(Date.now() - t0 < 4500, `${Date.now() - t0} ms`)
    // nothing said or typed at all: done at once, with an empty transcript
    const t1 = Date.now()
    const empty = await voiceCall(srv.port, '/talk', (ws) => ws.send(J({ type: 'end' })))
    assert.deepEqual(empty.events.map((e) => e.type), ['hello', 'done'])
    assert.equal(empty.events[1].transcript, '')
    assert.ok(Date.now() - t1 < 2000, `${Date.now() - t1} ms`)
  } finally {
    srv.close()
  }
})

test('voice socket: a picture, then a spoken question: the answer to the speech names the picture', async () => {
  const srv = await voiceServer(EYES)
  try {
    const r = await voiceCall(srv.port, '/talk?rate=16000', (ws) => {
      ws.send(J({ type: 'image', url: `data:image/png;base64,${PNG64}` }))
      for (const c of speech()) ws.send(c)
      ws.send(J({ type: 'end' }))
    })
    assert.deepEqual(r.events.find((e) => e.type === 'seen'), { type: 'seen', mediaType: 'image/png', bytes: 69 })
    assert.ok(r.events.findIndex((e) => e.type === 'seen') < r.events.findIndex((e) => e.type === 'transcript'), 'the picture is in before the question is heard')
    assert.equal(r.events.at(-1).transcript, 'user: (1.0 s of speech)\nassistant: mock: (1.0 s of speech) [picture: image/png, 69 bytes]')
  } finally {
    srv.close()
  }
})

test('voice socket: a message it cannot use gets an error of its own, and the call goes on', async () => {
  // a small picture limit, so that an oversized picture is cheap to send
  const srv = await voiceServer(EYES, { limits: { maxImageBytes: 1000 } })
  const jpeg = Buffer.concat([Buffer.from([0xff, 0xd8, 0xff, 0xe0]), Buffer.alloc(60)]).toString('base64')
  const gif = Buffer.from('GIF89a\x01\x00\x01\x00', 'latin1').toString('base64')
  const bad: [unknown, RegExp][] = [
    ['{bad', /^that message is not JSON: send audio as binary PCM16 messages, and as text \{"type":"text","text":"…"\}/],
    ['hello there', /^that message is not JSON/],
    [[1, 2], /^send a JSON object with a "type": "image", "text" or "end"/],
    [{ text: 'no type' }, /^send a JSON object with a "type"/],
    [{ type: 'audio', data: 'AAAA' }, /^unknown message type "audio": send "image", "text" or "end" \(audio goes as binary PCM16 messages\)/],
    [{ type: 'text' }, /^a text message needs "text": the words, as a string$/],
    [{ type: 'text', text: 42 }, /needs "text": the words, as a string/],
    [{ type: 'text', text: '   ' }, /^the text is empty$/],
    [{ type: 'image', id: { x: 1 }, mediaType: 'image/png', data: PNG64 }, /^"id" must be a string or a number/],
    [{ type: 'image', mediaType: 'image/png' }, /^an image needs "data": the picture's bytes in base64 \(or a data: "url"\)$/],
    [{ type: 'image', mediaType: 'image/png', data: 12 }, /^"data" must be a string/],
    [{ type: 'image', mediaType: 7, data: PNG64 }, /^"mediaType" must be a string such as "image\/png"$/],
    [{ type: 'image', data: PNG64 }, /^an image needs "mediaType" \(image\/png, image\/jpeg or image\/webp\): these bytes are a PNG, so "mediaType":"image\/png"$/],
    [{ type: 'image', mediaType: 'image/png', data: 'not base64!' }, /^"data" is not base64/],
    [{ type: 'image', mediaType: 'image/png', data: '' }, /^the picture is empty$/],
    [{ type: 'image', mediaType: 'image/gif', data: gif }, /^a voice socket takes image\/png, image\/jpeg or image\/webp pictures, not image\/gif \(send a frame of it as a PNG\)$/],
    [{ type: 'image', mediaType: 'image/jpg', data: jpeg }, /not image\/jpg \(the type is image\/jpeg\)$/],
    [{ type: 'image', mediaType: 'image/svg+xml', data: PNG64 }, /takes image\/png, image\/jpeg or image\/webp pictures, not image\/svg\+xml$/],
    [{ type: 'image', mediaType: 'image/png', data: jpeg }, /^these bytes are a JPEG picture, not image\/png: send "mediaType":"image\/jpeg"$/],
    [{ type: 'image', mediaType: 'image/png', data: gif }, /^these bytes are a GIF picture, not image\/png: a voice socket takes image\/png, image\/jpeg or image\/webp$/],
    [{ type: 'image', mediaType: 'image/jpeg', data: Buffer.from('<html>hi</html>').toString('base64') }, /^these bytes are not a JPEG picture \(they start 3c 68 74 6d\): send the picture file's bytes$/],
    [{ type: 'image', mediaType: 'image/png', data: Buffer.concat([PNG, Buffer.alloc(2000)]).toString('base64'), id: 7 }, /^the picture is 2 KiB; a voice socket takes pictures up to 1000 bytes/],
    [{ type: 'image', url: 'https://example.com/cat.png' }, /^"url" must be a data: URL \(data:image\/png;base64,…\), not a https: address: the server never fetches a picture; fetch it in the client and send its bytes$/],
    [{ type: 'image', url: '//example.com/cat.png' }, /not an address: the server never fetches a picture/],
    [{ type: 'image', url: `data:image/png,${PNG64}` }, /^the data: URL must hold base64/],
    [{ type: 'image', url: 5 }, /^"url" must be a string/],
    [{ type: 'image', url: `data:image/png;base64,${PNG64}`, data: PNG64 }, /^send the picture as "data" \(with "mediaType"\) or as a data: "url", not both$/],
    [{ type: 'image', url: `data:image/png;base64,${PNG64}`, mediaType: 'image/jpeg' }, /^"mediaType" says image\/jpeg and the data: URL says image\/png: send one of them$/],
  ]
  try {
    const r = await voiceCall(srv.port, '/talk', async (ws, next) => {
      for (const [m] of bad) ws.send(typeof m === 'string' ? m : J(m))
      await next((e) => e.type === 'error' && e.id === 7)
      // still one call: a picture and typed words after all that are answered
      ws.send(J({ type: 'image', mediaType: 'image/png', data: PNG64 }))
      ws.send(J({ type: 'text', text: 'still there?' }))
      ws.send(J({ type: 'end' }))
      // after the end, nothing more goes in
      ws.send(J({ type: 'text', text: 'too late', id: 'late' }))
    })
    const errors = r.events.filter((e) => e.type === 'error')
    assert.equal(errors.length, bad.length + 1, J(errors))
    bad.forEach(([m, re], i) => assert.match(errors[i].message, re, J(m)))
    // the error of a message with an id carries it; the size is said in MiB, with the limit
    const size = errors.find((e) => /KiB/.test(e.message))
    assert.equal(size.id, 7)
    assert.match(size.message, /scale it down, or as a JPEG\)$/)
    assert.deepEqual(errors.at(-1), { type: 'error', message: 'the input has ended ({"type":"end"} came before this): open a new socket for another call', id: 'late' })
    assert.equal(r.events.at(-1).type, 'done')
    assert.equal(r.events.at(-1).transcript, 'user: still there?\nassistant: mock: still there? [picture: image/png, 69 bytes]')
  } finally {
    srv.close()
  }
})

test('voice socket: data: URLs, line breaks and the URL-safe alphabet are taken; the model gets standard base64', async () => {
  const { readPicture } = await import('../src/serve.ts')
  const webp = Buffer.concat([Buffer.from('RIFF\x10\x00\x00\x00WEBPVP8 ', 'latin1'), Buffer.from([0xfb, 0xff, 0xfe])])
  assert.deepEqual(readPicture({ url: `data:IMAGE/PNG;charset=x;base64,${PNG64}` }, 1000), { mediaType: 'image/png', data: PNG64, bytes: 69 })
  assert.deepEqual(readPicture({ mediaType: ' image/webp ', data: webp.toString('base64url') }, 1000), { mediaType: 'image/webp', data: webp.toString('base64'), bytes: webp.length })
  assert.deepEqual(readPicture({ mediaType: 'image/png', data: PNG64.replace(/(.{20})/g, '$1\r\n') }, 1000), { mediaType: 'image/png', data: PNG64, bytes: 69 })
  assert.equal(readPicture({ mediaType: 'image/png', data: PNG64 }, 68), 'the picture is 69 bytes; a voice socket takes pictures up to 68 bytes: send a smaller one (scale it down, or as a JPEG)')
  assert.match(String(readPicture({ mediaType: 'image/png', data: Buffer.alloc(5 << 20).toString('base64') }, 4 << 20)), /^the picture is 5 MiB; a voice socket takes pictures up to 4 MiB/)
  assert.match(String(readPicture({ url: 'file:///etc/passwd' }, 1000)), /not a file: address: the server never fetches a picture/)
})

test('voice socket: the socket takes a message of twice maxImageBytes as base64, so a big picture is refused in words; a bigger one closes it (1009)', async () => {
  const srv = await voiceServer(EYES, { limits: { maxImageBytes: 100_000 } })
  const req = (p: string) => new Request(`http://x${p}`, { headers: { upgrade: 'websocket' } })
  assert.equal(srv.h.messageLimit!(req('/talk')), Math.ceil((100_000 * 8) / 3) + 65536)
  assert.equal(srv.h.messageLimit!(req('/agents/Eyes/ws')), srv.h.messageLimit!(req('/talk')))
  const pic = (n: number) => J({ type: 'image', mediaType: 'image/png', data: Buffer.concat([PNG, Buffer.alloc(n - PNG.length)]).toString('base64') })
  try {
    // 150 kB: over the limit, under the socket's message size: an error, and the call goes on
    const r = await voiceCall(srv.port, '/talk', async (ws, next) => {
      ws.send(pic(150_000))
      await next((e) => e.type === 'error')
      ws.send(pic(90_000))
      ws.send(J({ type: 'end' }))
    })
    assert.match(r.events.find((e) => e.type === 'error').message, /^the picture is 146\.5 KiB; a voice socket takes pictures up to 97\.7 KiB/)
    assert.deepEqual(r.events.find((e) => e.type === 'seen'), { type: 'seen', mediaType: 'image/png', bytes: 90_000 })
    assert.equal(r.events.at(-1).type, 'done')
    // 300 kB: past what the socket reads at all
    const big = await voiceCall(srv.port, '/talk', (ws) => ws.send(pic(300_000)))
    assert.equal(big.close, 1009)
  } finally {
    srv.close()
  }
})

test('voice socket: pictures and typed words count against maxVoiceBytes with the audio; past it the input ends and the call is answered', async () => {
  const srv = await voiceServer(EYES, { limits: { maxVoiceBytes: 200 } })
  try {
    const r = await voiceCall(srv.port, '/talk', (ws) => {
      ws.send(J({ type: 'text', text: 'first' }))
      // 5 + 69 + 69 bytes: in; 69 more: over 200
      ws.send(J({ type: 'image', mediaType: 'image/png', data: PNG64 }))
      ws.send(J({ type: 'image', mediaType: 'image/png', data: PNG64 }))
      ws.send(J({ type: 'image', mediaType: 'image/png', data: PNG64 }))
      ws.send(J({ type: 'text', text: 'after' }))
    })
    const errors = r.events.filter((e) => e.type === 'error')
    assert.deepEqual(errors.map((e) => e.message), ['over 200 bytes sent on one voice socket (audio, pictures and typed words): the input has ended', "the input has ended (the socket's 200 bytes were spent): open a new socket for another call"])
    assert.equal(r.events.filter((e) => e.type === 'seen').length, 2)
    assert.equal(r.events.at(-1).type, 'done', J(r.events))
  } finally {
    srv.close()
  }
})

test('voice socket: a model that cannot see (bedrock-sonic) answers a picture with an error, and the call goes on', async () => {
  const { NovaSonicModel } = await import('../src/nova-sonic.ts')
  // a Bedrock stream that takes everything and says nothing until it is closed
  const open = async () => {
    let close!: () => void
    const closed = new Promise<void>((r) => (close = r))
    return { write() {}, end: () => close(), close: () => close(), response: Promise.resolve({ status: 200 }), body: { async *[Symbol.asyncIterator]() { await closed } } }
  }
  const srv = await voiceServer(`voice agent Ears { model: "bedrock-sonic:amazon.nova-sonic-v1:0" }\nserver S grants [net.listen, model] {\n ws "/talk" = Ears\n}`, {
    voiceModels: () => (name) => (name.startsWith('bedrock-sonic:') ? new NovaSonicModel({ model: name.slice('bedrock-sonic:'.length), credentials: { accessKeyId: 'AKIDEXAMPLE', secretAccessKey: 'x' }, open }) : undefined),
  })
  try {
    const r = await voiceCall(srv.port, '/talk', async (ws, next) => {
      ws.send(J({ type: 'image', mediaType: 'image/png', data: PNG64, id: 'cam' }))
      await next((e) => e.type === 'error')
      ws.send(J({ type: 'end' }))
    })
    assert.deepEqual(r.events.map((e) => e.type), ['hello', 'error', 'done'], J(r.events))
    assert.deepEqual(r.events[1], { type: 'error', message: 'bedrock-sonic takes no pictures: Nova Sonic hears and speaks only', id: 'cam' })
    assert.equal(r.close, 1000)
  } finally {
    srv.close()
  }
})

test('a route returning Result answers Ok as 200 JSON and Err as 400 {error}', async () => {
  const h = handler(`server Api grants [net.listen] {\n get "/n/:x" (req): Result<int, string> {\n  match parseInt(req.params.getOr("x", "")) {\n   Some(n) => Ok(n * 2),\n   None => Err("not a number"),\n  }\n }\n}`)
  const ok = await call(h, 'GET', '/n/21')
  assert.equal(ok.status, 200)
  assert.equal(JSON.parse(ok.text), 42)
  const bad = await call(h, 'GET', '/n/x')
  assert.equal(bad.status, 400)
  assert.deepEqual(JSON.parse(bad.text), { error: 'not a number' })
})

test('examples/server/shop.tin serves its routes', async () => {
  const { readFileSync } = await import('node:fs')
  const h = handler(readFileSync(join(import.meta.dirname, '..', 'examples', 'server', 'shop.tin'), 'utf8'))
  assert.equal(JSON.parse((await call(h, 'GET', '/items')).text).length, 2)
  assert.equal(JSON.parse((await call(h, 'GET', '/items/2')).text).name, 'kettle')
  assert.equal((await call(h, 'GET', '/items/9')).status, 400)
  assert.equal((await call(h, 'POST', '/ask', 'do you sell kettles?')).text, 'mock: do you sell kettles?')
  assert.equal(h.wants(new Request('http://x/phone', { headers: { upgrade: 'websocket' } })), true)
})

test('Request.bodyBytes is the body as it came; respondBytes answers with bytes that are not UTF-8', async () => {
  const h = handler(`server S grants [net.listen] {
  post "/bin" (req) => respondBytes(200, "application/octet-stream", req.bodyBytes)
  post "/len" (req) => "{req.bodyBytes.len} {req.body.len} {req.body == "\\u{FFFD}\\u{FFFD}a"}"
  get "/png" (req) => respondBytes(201, "image/png", hexBytes("89504e470d0a1a0a").unwrap())
}`)
  const bin = new Uint8Array([0xff, 0xfe, 0x61])
  const r = await h.fetch(new Request('http://tin.test/bin', { method: 'POST', body: bin }))
  assert.deepEqual(new Uint8Array(await r.arrayBuffer()), bin)
  assert.equal(r.headers.get('content-type'), 'application/octet-stream')
  assert.equal((await call(h, 'POST', '/len', bin as unknown as string)).text, '3 7 true')
  const png = await h.fetch(new Request('http://tin.test/png'))
  assert.equal(png.status, 201)
  assert.equal(png.headers.get('content-type'), 'image/png')
  assert.deepEqual([...new Uint8Array(await png.arrayBuffer())], [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a])
  // a text body still answers as before: bytesView of an empty body is empty
  assert.equal((await call(h, 'POST', '/len')).text, '0 0 false')
})

test('req.param reads a :name part of the path, as WsPeer.param does ("" for a name the route has none by)', async () => {
  const h = handler(`server S grants [net.listen] {
  get "/items/:id/:part" (req) => "{req.param("id")}|{req.param("part")}|{req.param("nope")}|{req.param("nope").len}"
}`)
  assert.equal(await (await h.fetch(new Request('http://tin.test/items/42/x%20y'))).text(), '42|x y||0')
})

test('cookies: Request.cookie reads one, setCookie sends one Set-Cookie each, and a bad name or value panics', async () => {
  const h = handler(`server S grants [net.listen] {
  get "/c" (req) => respond(200, "{req.cookie("sid")} {req.cookie("q")} {req.cookie("none")}").setCookie(cookie("sid", "abc").path("/").maxAge(90s).httpOnly().secure().sameSite("None")).setCookie(cookie("theme", "dark"))
  get "/bad" (req) => respond(200, "x").setCookie(cookie("a", "b c"))
  get "/badname" (req) => respond(200, "x").setCookie(cookie("a b", "c"))
  get "/none" (req) => respond(200, "x").setCookie(cookie("a", "b").sameSite("None"))
}`)
  const r = await h.fetch(new Request('http://tin.test/c', { headers: { cookie: 'x=1; sid=s1;q="quoted"; sid=s2' } }))
  assert.equal(await r.text(), 'Some("s1") Some("quoted") None')
  assert.deepEqual(r.headers.getSetCookie(), ['sid=abc; Path=/; Max-Age=90; HttpOnly; Secure; SameSite=None', 'theme=dark'])
  for (const [p, msg] of [['/bad', /its value has a space/], ['/badname', /cookie name 'a b' is not a token/], ['/none', /SameSite=None needs \.secure\(\)/]] as const) {
    const b = await h.fetch(new Request('http://tin.test' + p))
    assert.equal(b.status, 500, p)
    assert.equal(b.headers.getSetCookie().length, 0, p)
    void msg
  }
})

test('a *rest route and staticFile: files under a directory, typed by extension; traversal, hidden parts, directories and symbolic links are 404', async () => {
  const { mkdirSync } = await import('node:fs')
  const { nodeFs } = await import('../src/fs-node.ts')
  const dir = mkdtempSync(join(tmpdir(), 'tin-static-'))
  mkdirSync(join(dir, 'public/css'), { recursive: true })
  mkdirSync(join(dir, 'public/.git'))
  writeFileSync(join(dir, 'public/css/a.css'), 'body{}')
  writeFileSync(join(dir, 'public/logo.png'), Buffer.from([0x89, 0x50, 0x4e, 0x47, 0xff]))
  writeFileSync(join(dir, 'public/.git/config'), 'SECRET')
  writeFileSync(join(dir, 'secret.txt'), 'SECRET')
  const { symlinkSync } = await import('node:fs')
  symlinkSync(join(dir, 'secret.txt'), join(dir, 'public/abs.txt'))
  symlinkSync('../secret.txt', join(dir, 'public/up.txt'))
  symlinkSync(dir, join(dir, 'public/root'))
  symlinkSync('css/a.css', join(dir, 'public/inside.css'))
  const h = handler(`server S grants [net.listen, fs.read] {
  get "/assets/*file" (req) => staticFile(${JSON.stringify(join(dir, 'public'))}, req.params.getOr("file", ""))
  get "/n/:a/*rest" (req) => "{req.params.getOr("a", "")} {req.params.getOr("rest", "")}"
  get "/n/x/y" (req) => "fixed"
}`, { fs: nodeFs })
  const get = (p: string) => h.fetch(new Request('http://tin.test' + p))
  const css = await get('/assets/css/a.css')
  assert.equal(css.status, 200)
  assert.equal(css.headers.get('content-type'), 'text/css; charset=utf-8')
  assert.equal(await css.text(), 'body{}')
  const png = await get('/assets/logo.png')
  assert.equal(png.headers.get('content-type'), 'image/png')
  assert.deepEqual([...new Uint8Array(await png.arrayBuffer())], [0x89, 0x50, 0x4e, 0x47, 0xff])
  for (const p of ['/assets/css', '/assets/.git/config', '/assets/css/..%2f..%2f..%2fsecret.txt', '/assets/..%2fsecret.txt', '/assets//css/a.css', '/assets/nope.css', '/assets/%2fetc%2fpasswd', '/assets/a%5c..%5csecret.txt', '/assets/abs.txt', '/assets/up.txt', '/assets/root/secret.txt', '/assets/inside.css']) {
    const r = await get(p)
    assert.equal(r.status, 404, p)
    assert.doesNotMatch(await r.text(), /SECRET/, p)
  }
  assert.equal((await get('/assets/')).status, 404)
  assert.equal(await (await get('/n/q/a/b%20c')).text(), 'q a/b c')
  assert.equal(await (await get('/n/x/y')).text(), 'fixed')
  assert.equal(await (await get('/n/x/y/z')).text(), 'x y/z')
})

test('rest parameters: only last, a name, once; a request path still may not reach readFile', () => {
  fails(`server S grants [net.listen] {\n  get "/a/*rest/b" (req) => "x"\n}`, /'\*rest' takes the rest of the path, so it comes last/)
  fails(`server S grants [net.listen] {\n  get "/a/*" (req) => "x"\n}`, /a rest parameter is '\*' and a name/)
  fails(`server S grants [net.listen] {\n  get "/a/:x/*x" (req) => "x"\n}`, /appears twice/)
  fails(`server S grants [net.listen] {\n  get "/a/*x" (req) => "x"\n  get "/a/*y" (req) => "y"\n}`, /declared twice/)
  fails(`server S grants [net.listen, fs.read] {\n  get "/a/*f" (req) => readFile(req.params.getOr("f", "")).or("")\n}`, /the request's input reaches a file path/)
})
