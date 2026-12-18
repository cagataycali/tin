// Who chooses a URL the program fetches (src/taint.ts URL_SINKS; compiler/check.tin the same): fetch, std http() and
// wsConnect. A model's reply in trusted code used to compile (only tool parameters, requests and std/url were checked),
// and std http() was a URL sink for nobody.
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { compile } from '../src/compiler.ts'
import { bundle } from '../src/modules.ts'

const ok = (src: string) => void compile(src)
const fails = (src: string, re: RegExp) => assert.throws(() => compile(src), re)

const head = 'agent A { model: "mock" }\n'
const use = {
  fetch: (url: string) => `match fetch(${url}) { Ok(b) => print(b), Err(e) => print(e) }`,
  http: (url: string) => `match http("GET", ${url}, [], "".bytes()) { Ok(r) => print("{r.status}"), Err(e) => print(e) }`,
  wsConnect: (url: string) => `match wsConnect(${url}, []) { Ok(_) => print("open"), Err(e) => print(e) }`,
}

for (const [call, line] of Object.entries(use)) {
  const refused = new RegExp(`a value from a model's reply chooses the URL of ${call} without anyone approving it`)
  test(`a model's reply may not choose the URL of ${call}`, () => {
    fails(`${head}fn main() { let r = A("url?"); ${line('r')} }`, refused)
    fails(`${head}fn main() { let r = A("host?"); ${line('"https://{r}/x"')} }`, refused)
    fails(`${head}fn main() { let r = A("q?"); ${line('"https://example.com/s?q=" + r')} }`, refused)
    fails(`${head}fn main() { ${line('A("url?")')} }`, refused)
    // through a helper, a struct and a task
    fails(`${head}fn go(u: string) { ${line('u')} }\nfn main() { go(A("url?")) }`, refused)
    fails(`${head}type P = { url: string }\nfn main() { let p: P = A("url?"); ${line('p.url')} }`, refused)
    fails(`${head}fn main() { let t = spawn A("url?"); ${line('await t')} }`, refused)
    // a program's own encodeUri cleans nothing
    fails(`fn encodeUri(s: string): string => s\n${head}fn main() { ${line('encodeUri(A("url?"))')} }`, refused)
  })

  test(`${call}: the program's own URL with the reply encoded, parsed or matched compiles`, () => {
    ok(`${head}fn main() { let r = A("q?"); ${line('"https://example.com/s?q={encodeUri(r)}"')} }`)
    ok(`${head}fn main() { let n = parseInt(A("n?")).or(1); ${line('"https://example.com/items/{n}"')} }`)
    ok(`${head}fn main() { if A("which?") == "a" { ${line('"https://a.example"')} } else { ${line('"https://b.example"')} } }`)
    ok(`${head}fn main() { print(A("hi")); ${line('"https://example.com/"')} }`)
  })
}

test('what is sent may come from a model: an http() body, a header value', () => {
  ok(`${head}fn main() { let r = A("q?"); match http("POST", "https://example.com/in", [], r.bytes()) { Ok(x) => print("{x.status}"), Err(e) => print(e) } }`)
  ok(`${head}fn main() { let r = A("q?"); match http("POST", "https://example.com/in", [("x-note", r)], "".bytes()) { Ok(x) => print("{x.status}"), Err(e) => print(e) } }`)
})

test('std http(): a tool parameter, a request and socket data may not choose the URL either', () => {
  const tool = (body: string) => `tool fn t(url: string): string { ${body} }\nagent B { model: "mock"\n tools: [t] }\nfn main() { print(B("x")) }`
  fails(tool('match http("GET", url, [], "".bytes()) { Ok(_) => "ok", Err(e) => e }'), /tool 't' lets the model choose the URL of http without anyone approving it/)
  ok(tool('match http("GET", "https://example.com/?q={encodeUri(url)}", [], "".bytes()) { Ok(_) => "ok", Err(e) => e }'))
  fails('server S grants [net.listen(8080), net.fetch] {\n  post "/p" (req) {\n    match http("GET", req.body, [], "".bytes()) { Ok(_) => "ok", Err(e) => e }\n  }\n}\n', /the request's input reaches the URL of http/)
  fails('fn main() {\n  let c = tcpConnect("example.com", 80).unwrap()\n  let u = c.readLine().unwrap().or("")\n  match http("GET", u, [], "".bytes()) { Ok(r) => print("{r.status}"), Err(e) => print(e) }\n}\n', /data read from the network reaches the URL of http/)
})

test('a guarded tool called with approve may fetch what the model named', () => {
  ok(`${head}guarded tool fn get(url: string): string => fetch(url).or("")\nfn main() { match approve get(A("url?")) { Ok(b) => print(b), Err(e) => print(e) } }`)
})

test("the standard library's API clients take a model's reply as data; a reply as an id in their path is encoded by them", () => {
  const prog = `import "std/anthropic"
${head}fn main() {
  let c = anthropic.client("k")
  let r = A("q?")
  match c.countText("claude-sonnet-5", "", r) { Ok(n) => print("{n}"), Err(e) => print(e.show()) }
  match c.upload(r, "text/plain", r.bytes(), 0s) { Ok(f) => print(f.id), Err(e) => print(e.show()) }
  match c.file("fixed-id") { Ok(f) => print(f.id), Err(e) => print(e.show()) }
}
`
  const b = bundle(join(tmpdir(), 'taint-url-std.tin'), prog)
  compile(b.src, 'taint-url-std.tin', { segments: b.segments })
})

// encodeUri does not change a host name, and a number can be an address: neither cleans a value that lands in the host.
test('encodeUri and parsing do not let a value choose the host', () => {
  const model = /a value from a model's reply chooses the URL of fetch/
  const get = (url: string) => `${head}fn main() { let r = A("x"); ${use.fetch(url)} }`
  fails(get('"http://{encodeUri(r)}/latest/meta-data/"'), model)
  fails(get('"https://api.example.com{encodeUri(r)}"'), model)
  fails(get('"https://api.example.com:{encodeUri(r)}/"'), model)
  fails(get('"https://{encodeUri(r)}.example.com/"'), model)
  fails(get('"https://user@{encodeUri(r)}/"'), model)
  fails(get('"https:/{encodeUri(r)}"'), model)
  fails(get('"//{encodeUri(r)}"'), model)
  fails(get('encodeUri(r)'), model)
  fails(get('"https://" + encodeUri(r)'), model)
  fails(get('"http://{parseInt(r).or(0)}/"'), model)
  fails(`${head}fn main() { var u = "https://"; u = u + encodeUri(A("x")); ${use.fetch('u')} }`, model)
  fails(`${head}fn at(host: string): string => "https://{host}/x"\nfn main() { ${use.fetch('at(encodeUri(A("x")))')} }`, model)
  fails(`${head}fn go(base: string, r: string) { ${use.fetch('base + encodeUri(r)')} }\nfn main() { go("https://api.example.com", A("x")) }`, model)
  const tool = (url: string, param = 'host: string') => `tool fn look(${param}): string => fetch(${url}).or("")\nagent B { model: "mock"\n tools: [look] }\nfn main() { print(B("x")) }`
  const refused = /tool 'look' lets the model choose the URL of fetch/
  fails(tool('"https://{encodeUri(host)}/"'), refused)
  fails(tool('"http://{host}/"', 'host: int'), refused)
  fails('server S grants [net.listen(8080), net.fetch] {\n  post "/p" (req) => fetch("https://{encodeUri(req.body)}/").or("")\n}\n', /the request's input reaches the URL of fetch/)
})

test('a value after a host the program ended compiles', () => {
  const get = (url: string) => `${head}fn main() { let r = A("x"); ${use.fetch(url)} }`
  ok(get('"https://api.example.com/search?q={encodeUri(r)}"'))
  ok(get('"https://api.example.com?q={encodeUri(r)}"'))
  ok(get('"https://api.example.com/items/{encodeUri(r)}/more"'))
  ok(get('"https://api.example.com" + "/q?x=" + encodeUri(r)'))
  ok(`${head}fn main() { let q = encodeUri(A("x")); ${use.fetch('"https://example.com/w?q={q}"')} }`)
  ok(`${head}fn main() { let base = env("BASE"); ${use.fetch('"{base}/items/{encodeUri(A("x"))}"')} }`)
  ok(`${head}fn main() { var u = "https://example.com/s?"; u = u + "q=" + encodeUri(A("x")); ${use.fetch('u')} }`)
  ok(`${head}fn at(path: string) { ${use.fetch('"https://example.com/{path}"')} }\nfn main() { at(encodeUri(A("x"))) }`)
  ok(`${head}fn at(id: string): string => "https://example.com/u/{id}"\nfn main() { ${use.fetch('at(encodeUri(A("x")))')} }`)
  ok('tool fn t(n: int, q: string): string => fetch("https://example.com/items/{n}?q={encodeUri(q)}").or("")\nagent B { model: "mock"\n tools: [t] }\nfn main() { print(B("x")) }')
})

test('the host rule holds for socket data and the mesh too', () => {
  const net = (url: string) => `fn main() {\n  let c = tcpConnect("example.com", 80).unwrap()\n  let u = c.readLine().unwrap().or("")\n  ${use.fetch(url)}\n}\n`
  fails(net('"https://{encodeUri(u)}/"'), /data read from the network reaches the URL of fetch/)
  ok(net('"https://example.com/?q={encodeUri(u)}"'))
  const mesh = (url: string) => `fn main() {\n  let u = mesh.ask("peer", "where?").unwrap()\n  ${use.fetch(url)}\n}\n`
  const std = (src: string) => {
    const b = bundle(join(tmpdir(), 'taint-url-mesh.tin'), `import "std/mesh"\n${src}`)
    return () => compile(b.src, 'taint-url-mesh.tin', { segments: b.segments })
  }
  assert.throws(std(mesh('"https://{encodeUri(u)}/"')), /a value from the mesh chooses the URL of fetch/)
  std(mesh('"https://example.com/?q={encodeUri(u)}"'))()
})

// The same for a redirect: a response header keeps an encoded value a path, unless the program's text opened a host.
test('a Location header: encodeUri may not choose the host of a redirect', () => {
  const route = (value: string) => `server S grants [net.listen(8080)] {\n  get "/go/:to" (req) {\n    var r = respond(302, "")\n    let to = req.params.getOr("to", "")\n    r.headers.set("location", ${value})\n    r\n  }\n}\n`
  const refused = /the request's input reaches a response header/
  fails(route('"https://{encodeUri(to)}"'), refused)
  fails(route('"//{encodeUri(to)}"'), refused)
  fails(route('"https:" + encodeUri(to)'), refused)
  fails(route('"https://a.example.com{encodeUri(to)}"'), refused)
  fails(route('"https://" + encodeUri(to) + "/x"'), refused)
  fails(`${route('"https://{e}"').replace('r.headers.set', 'let e = encodeUri(to)\n    r.headers.set')}`, refused)
  ok(route('encodeUri(to)'))
  ok(route('"/u/{encodeUri(to)}"'))
  ok(route('"/" + encodeUri(to)'))
  ok(route('"https://example.com/u/{encodeUri(to)}"'))
  ok(route('"https://example.com?next={encodeUri(to)}"'))
  fails(`${head}server S grants [net.listen(8080), model] {\n  get "/go" (req) {\n    var r = respond(302, "")\n    r.headers.set("location", "https://{encodeUri(A("where?"))}")\n    r\n  }\n}\n`, /a value from a model's reply reaches a response header/)
})

// A built server (WASI, native) compiles the agent runtime in, in Tin: under the request rules it is not followed into
// the model client, as a JavaScript host runs it out of sight, so a request's text may be an agent's prompt (it goes in
// the body of the model's call). Before, it was taken for the call's URL and the server did not build.
test('a built server may hand a request to an agent; a request still may not choose a URL', async () => {
  const { spawnSync } = await import('node:child_process')
  const { mkdtempSync, writeFileSync } = await import('node:fs')
  const { fileURLToPath } = await import('node:url')
  const tin = fileURLToPath(new URL('../bin/tin', import.meta.url))
  const dir = mkdtempSync(join(tmpdir(), 'tin-taint-built-'))
  const build = (name: string, src: string) => {
    writeFileSync(join(dir, `${name}.tin`), src)
    return spawnSync(tin, ['build', join(dir, `${name}.tin`), '--target', 'wasi', '-o', join(dir, `${name}.wasm`)], { encoding: 'utf8' })
  }
  const asks = build('asks', 'agent A { model: "openai:gpt-6.3-astra" }\nserver S grants [net.listen, model] {\n  post "/ask" (req) => A(req.body)\n  get "/hi/:name" (req) => A("say hi to {req.param("name")}")\n  agents: [A]\n}\n')
  assert.equal(asks.status, 0, asks.stderr)
  const fetches = build('fetches', 'server S grants [net.listen, net.fetch] {\n  post "/get" (req) => match fetch(req.body) {\n    Ok(b) => b,\n    Err(e) => e,\n  }\n}\n')
  assert.notEqual(fetches.status, 0)
  assert.match(fetches.stderr, /the request's input reaches the URL of fetch/)
})
