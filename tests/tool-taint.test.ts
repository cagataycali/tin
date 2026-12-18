// A free tool fn's parameters (and an `on` handler's input) are model output: the model chooses every
// argument of a tool call (src/taint.ts checkToolTaint; tinc: compiler/check.tin, parity in tinc.test.ts).

import { test } from 'node:test'
import assert from 'node:assert/strict'
import { compile } from '../src/compiler.ts'

const prog = (tools: string, names = 't', extra = '') => `${tools}\nagent Bot { model: "mock", tools: [${names}] }\n${extra}fn main() {\n  print(Bot("hi"))\n}\n`
const fails = (src: string, re: RegExp) => assert.throws(() => compile(src, 'main.tin'), re, src)
const ok = (src: string) => compile(src, 'main.tin')

test('proc: a tool parameter may not choose a program or its arguments (Grok repro)', () => {
  const RE = /tool 't' lets the model choose a program to run or its arguments without anyone approving it/
  fails(prog('tool fn t(prog: string, arg: string): Result<ExecResult, string> => exec(prog, [arg])'), RE)
  fails(prog('tool fn t(arg: string): Result<ExecResult, string> => exec("ls", [arg])'), RE)
  fails(prog('tool fn t(arg: string): Result<int, string> => execInherit("sh", ["-c", "echo {arg}"])'), RE)
  // through a helper, a struct or an array parameter
  fails(prog('fn sh(c: string): Result<ExecResult, string> => exec("sh", ["-c", c])\ntool fn t(c: string): Result<ExecResult, string> => sh(c.trim())'), /through sh/)
  fails(prog('type Cmd = { prog: string, args: string[] }\ntool fn t(c: Cmd): Result<ExecResult, string> => exec(c.prog, c.args)'), RE)
  // the note names the parameter, and `tin fix` marks the tool guarded
  try {
    compile(prog('tool fn t(prog: string): Result<ExecResult, string> => exec(prog, [])'), 'main.tin')
    assert.fail('compiled')
  } catch (e: any) {
    assert.match(e.message, /its parameter 'prog' is model output like a reply/)
    assert.match(e.message, /mark it `guarded tool fn t`/)
    assert.equal(e.diagnostic.fix?.text, 'guarded ')
  }
})

test('fetch: a tool parameter may not choose the URL; encodeUri after the program\'s own host is clean', () => {
  const RE = /tool 't' lets the model choose the URL of fetch without anyone approving it/
  fails(prog('tool fn t(url: string): string => fetch(url).or("")'), RE)
  fails(prog('tool fn t(host: string): string => fetch("https://{host}/x").or("")'), RE)
  // an unencoded query value can add parameters (&admin=1) or end the URL (#)
  fails(prog('tool fn t(city: string): string => fetch("https://example.com/w?city={city}").or("")'), RE)
  ok(prog('tool fn t(city: string): string => fetch("https://example.com/w?city={encodeUri(city)}").or("")'))
  ok(prog('tool fn t(n: int): string => fetch("https://example.com/items/{n}").or("")'))
  // only the standard library's encodeUri cleans: a program's own of the same name does not
  fails(prog('fn encodeUri(s: string): string => s\ntool fn t(url: string): string => fetch(encodeUri(url)).or("")'), RE)
})

test('fs: a tool parameter may not choose the path written; it may be the contents', () => {
  const RE = /tool 't' lets the model choose the path of a file write without anyone approving it/
  fails(prog('tool fn t(path: string, body: string): string => match writeFile(path, body) { Ok(_) => "ok", Err(e) => e }'), RE)
  fails(prog('tool fn t(name: string): string => match writeFile("notes/{name}.md", "x") { Ok(_) => "ok", Err(e) => e }'), RE)
  ok(prog('tool fn t(body: string): string => match writeFile("notes.md", body) { Ok(_) => "ok", Err(e) => e }'))
  ok(prog('tool fn t(n: int, body: string): string => match writeFile("notes/{n}.md", body) { Ok(_) => "ok", Err(e) => e }'))
  // reading is not a sink (tin caps shows fs.read)
  ok(prog('tool fn t(path: string): string => readFile(path).or("")'))
})

test('extern: a tool that reaches JavaScript is still refused by caps; an on handler may not reach exec', () => {
  fails(`import js "./m.mjs"\nextern fn run(cmd: string): string\n` + prog('tool fn t(c: string): string => run(c)'), /tool 't' can call JavaScript \(an extern fn\)/)
  fails(`agent Bot {\n  model: "mock"\n  on text(t) { let r = exec("sh", ["-c", t]) }\n}\nfn main() { print(Bot("hi")) }\n`, /an 'on' handler of agent 'Bot' lets the model choose a program to run or its arguments without anyone approving it/)
})

test('allowed: guarded tools, approve inside a free tool, matching against the program\'s own values, scalar parameters', () => {
  ok(prog('/// Run it.\nguarded tool fn t(prog: string, arg: string): Result<ExecResult, string> => exec(prog, [arg])'))
  ok(prog('guarded tool fn sh(c: string): Result<ExecResult, string> => exec("sh", ["-c", c])\ntool fn t(c: string): string => match approve sh(c) { Ok(r) => match r { Ok(x) => x.stdout, Err(e) => e }, Err(e) => e }', 't', ''))
  ok(prog('tool fn t(what: string): Result<ExecResult, string> => if what == "status" { exec("git", ["status"]) } else { exec("git", ["log", "-1"]) }'))
  ok(prog('tool fn t(pid: int): Result<ExecResult, string> => exec("kill", ["-0", "{pid}"])'))
  ok(prog('tool fn t(id: string): Result<ExecResult, string> => match parseInt(id) { Some(n) => exec("echo", ["{n}"]), None => Err("not a number") }'))
})

test('tin caps lists a guarded tool under needs approval', () => {
  const r = compile(prog('/// Run it.\nguarded tool fn t(prog: string): Result<ExecResult, string> => exec(prog, [])')).capabilities.report()
  assert.deepEqual(r.agents[0].needsApproval, ['t'])
  assert.deepEqual(r.agents[0].unapproved, [])
})

test('request taint: a server\'s own encodeUri does not clean the client\'s input either', () => {
  assert.throws(() => compile(`fn encodeUri(s: string): string => s\nserver S grants [net.listen(8080), net.fetch] {\n  get "/p" (req) => fetch(encodeUri(req.body)).or("")\n}\n`, 's.tin'), /the request's input reaches the URL of fetch/)
})
