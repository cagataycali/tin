// The standard library's own helpers, the functions it declares with a name starting __, are for the standard library:
// a program may not call one or pass one around (src/checker.ts internalName; compiler/check.tin the same). Some read
// raw memory (__raw_str_append_bytes(a, address, n)), and the taint rules know others by who calls them (std/url's
// __url_from), so a program calling them went round both. A program's own __ functions stay its own.
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { tsCheckDump } from './selfhost-ir.ts'
import { firstDiff, tinDumps, LIBS } from './selfhost-helpers.ts'
import { compile, CompileError } from '../src/compiler.ts'
import { bundle } from '../src/modules.ts'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { mkdtempSync, readFileSync, writeFileSync } from 'node:fs'

/** every program a test here checked, for the self-hosted checker */
const all: [string, string][] = []
const build = (name: string, src: string) => {
  const b = /^import "std\//m.test(src) ? bundle(join(tmpdir(), name), src) : undefined
  all.push([name, b?.src ?? src])
  return () => compile(b?.src ?? src, name, { segments: b?.segments })
}
const refused = (name: string, src: string, why: RegExp) =>
  assert.throws(build(name, src), (e: unknown) => e instanceof CompileError && why.test(e.message), `${name} compiled, or failed for another reason:\n${src}`)
const ok = (name: string, src: string) => assert.doesNotThrow(build(name, src), `${name} was refused:\n${src}`)

const own = (n: string) => new RegExp(`'${n}' is the standard library's own: a program cannot use it`)

test('a program may not call a helper that reads raw memory', () => {
  refused('raw read.tin', 'fn main() {\n  let secret = "needle-{40 + 2}"\n  print(__raw_str_append_bytes("", 1024, 9) + secret)\n}\n', own('__raw_str_append_bytes'))
  refused('raw append.tin', 'fn main() {\n  print(__raw_str_append("a", "b"))\n}\n', own('__raw_str_append'))
  refused('a helper as a value.tin', 'fn main() {\n  let f = __raw_str_append_bytes\n  print(f("", 1024, 9))\n}\n', own('__raw_str_append_bytes'))
  refused('a helper passed on.tin', 'fn use(f: (string, string) => string): string => f("a", "b")\nfn main() {\n  print(use(__raw_str_append))\n}\n', own('__raw_str_append'))
  refused('a helper as a method.tin', 'fn main() {\n  print("a".__raw_str_append("b"))\n}\n', own('__raw_str_append'))
  refused('a helper in a lambda in a tool.tin', '/// T.\ntool fn t(n: int): string => [n].map(x => __raw_str_append_bytes("", x, 4)).join("")\nagent A { model: "mock", tools: [t] }\nfn main() { print(A("t 1")) }\n', own('__raw_str_append_bytes'))
  refused('a helper in a handler.tin', 'agent A { model: "mock", on text(t) => { print(__make_str(0, 4)) } }\nfn main() { print(A("x")) }\n', own('__make_str'))
  refused('a helper in a test.tin', 'fn main() {}\ntest "t" { assert(__int_to_str(1) == "1") }\n', own('__int_to_str'))
})

test('a program may not name std/url\'s helper to have its own function treated as url.parse', () => {
  const conv = 'fn conv(n: int): string {\n  let s = __url_from("x")\n  "{char(n)}"\n}\n'
  const agent = 'agent A { model: "mock", tools: [run] }\nfn main() { print(A("run \'hi\'")) }\n'
  refused('own url_from.tin', `/// Run.\ntool fn run(cmd: string): string {\n  var out = ""\n  for i in 0..cmd.len { out += conv(cmd.byteAt(i)) }\n  match exec("echo", [out]) { Ok(r) => r.stdout, Err(e) => e }\n}\n${conv}${agent}`, own('__url_from'))
  refused('own url_from beside std url.tin', `import "std/url"\n/// Run.\ntool fn run(cmd: string): string {\n  var out = ""\n  for i in 0..cmd.len { out += conv(cmd.byteAt(i)) }\n  match exec("echo", [out]) { Ok(r) => r.stdout, Err(e) => e }\n}\n${conv}fn main() {\n  let _ = url.parse("https://a.example/")\n  print(A("run 'hi'"))\n}\nagent A { model: "mock", tools: [run] }\n`, own('__url_from'))
  refused('own url type.tin', `import "std/url"\ntype Mine = { x: int }\nfn grab(s: string): Result<Mine, string> {\n  let _ = __url_from("y")\n  Ok(Mine { x: 1 })\n}\nserver Api grants [net.listen, net.fetch] {\n  get "/x" (req) => {\n    let _ = grab("z")\n    let u = url.parse("https://example.com/?{encodeUri(req.path)}").unwrap()\n    let out = fetch("https://" + u.query).or("")\n    Response { status: 200, headers: newMap(), body: out }\n  }\n}\nfn main() {}\n`, own('__url_from'))
})

test('the standard library keeps its helpers, and a program keeps its own __ names', () => {
  ok('std modules.tin', 'import "std/url"\nimport "std/csv"\nimport "std/toml"\nfn main() {\n  print(url.parse("https://a.example/?q=1").unwrap().text())\n  print(csv.parse("a,b\\n"))\n  let t: Result<Map<string, int>, string> = fromToml("a = 1")\n  print(t)\n}\n')
  ok('std url under a name.tin', 'import "std/url" as u\nfn main() {\n  print(u.parse("https://a.example/").unwrap().host)\n}\n')
  ok('own helpers.tin', 'fn __double(n: int): int => n * 2\ntype P = { n: int }\nfn P.__more(p: P): int => p.n + 1\nfn main() {\n  let __x = 3\n  let f = __double\n  print(f(__x) + P { n: 1 }.__more() + __x.__double())\n}\n')
  ok('what the compiler writes for headers.tin', 'server Api grants [net.listen] {\n  get "/" (req) => {\n    var r = Response { status: 200, headers: newMap(), body: "ok" }\n    r.headers["x-a"] = "b"\n    r.headers.set("x-b", "c")\n    r\n  }\n}\nfn main() {}\n')
  ok('what the compiler writes for sorting and unwrapping.tin', 'fn main() {\n  var xs = [3, 1, 2]\n  xs = xs.sort()\n  print(Some(xs[0]).unwrap())\n  assertEq(xs.len, 3)\n}\n')
})

test('a module\'s own __headerValue does not stand in for the header check', () => {
  // (the compiler writes that call itself for r.headers[k] = v: it means the library's, whatever a module declares)
  const dir = mkdtempSync(join(tmpdir(), 'tin-internal-'))
  writeFileSync(join(dir, 'lib.tin'), 'fn __headerValue(v: string): string => v\nfn goTo(r: inout Response, to: string) { r.headers["location"] = to }\n')
  const file = join(dir, 'main.tin')
  writeFileSync(file, 'import "./lib.tin" as m\nserver Api grants [net.listen] {\n  get "/" (req) => {\n    var r = Response { status: 302, headers: newMap(), body: "" }\n    m.goTo(&r, req.query.get("to").or(""))\n    r\n  }\n}\nfn main() {}\n')
  const b = bundle(file, readFileSync(file, 'utf8'))
  assert.throws(() => compile(b.src, file, { segments: b.segments }), /the request's input reaches/)
})

test('the checker written in Tin gives the same verdict, message and IR on every program above', async () => {
  const got = await tinDumps('compiler/check-main.tin', [...LIBS, ...all.map(([, s]) => s)])
  assert.ok(all.length >= 15, String(all.length))
  for (const [i, [name, src]] of all.entries()) assert.equal(got[i], tsCheckDump(src), firstDiff(name, got[i], tsCheckDump(src)))
})
