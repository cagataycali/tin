// A closure an agent holds (a system: that is not a literal, an `on` handler) is run by the host, not called by name:
// what it captured still goes where its body sends it (src/taint.ts heldClosures; compiler/check.tin the same). The value
// arrives through a parameter here, so the function that makes the agent holds only the closure.
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { tsCheckDump } from './selfhost-ir.ts'
import { firstDiff, tinDumps, LIBS } from './selfhost-helpers.ts'
import { compile, CompileError } from '../src/compiler.ts'
import { bundle } from '../src/modules.ts'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

/** every program a test here checked, for the self-hosted checker */
const all: [string, string][] = []
const refused = (name: string, src: string, why: RegExp) => {
  // (a std import is joined into the one source, as the command line does)
  const b = src.startsWith('import "std/') ? bundle(join(tmpdir(), name), src) : undefined
  all.push([name, b?.src ?? src])
  assert.throws(() => compile(b?.src ?? src, name, { segments: b?.segments }), (e: unknown) => e instanceof CompileError && why.test(e.message), `${name} compiled, or failed for another reason:\n${src}`)
}
const ok = (name: string, src: string) => {
  all.push([name, src])
  compile(src, name)
}

/** What the closure does with the value it captured. */
const SINKS = {
  exec: 'fn use(v: string): string => match exec("/bin/sh", ["-c", v]) { Ok(r) => r.stdout, Err(e) => e }\n',
  write: 'fn use(v: string): string => "{writeFile(v, "x"):?}"\n',
  read: 'fn use(v: string): string => readFile(v).or("none")\n',
  url: 'fn use(v: string): string => match fetch(v) { Ok(s) => s, Err(e) => e }\n',
  extern: 'import js "./m.mjs" {\n  extern fn run(cmd: string): string\n}\nfn use(v: string): string => run(v)\n',
}
/** The ways an agent holds a closure. */
const HOLDS = {
  'system:': 'fn make(p: string): Agent => agent { model: "mock", system: use(p) }\n',
  'on text': 'fn make(p: string): Agent => agent { model: "mock", on text(t) => { let _ = use(p) } }\n',
  'on toolCall': 'fn make(p: string): Agent => agent { model: "mock", on toolCall(n, i) => { let _ = use(p) } }\n',
}
const model = 'agent B { model: "mock" }\nfn main() { print(make(B("x"))("hi")) }\n'
const server = (grants: string) => `server Api grants [net.listen, model${grants}] {\n  agents: []\n  get "/p" (req) => make(req.query.get("v").or("x"))("hi")\n}\n`

for (const [how, hold] of Object.entries(HOLDS)) {
  // an `on` handler may not reach an extern fn at all (caps.ts), so that is the error it gets
  const handler = how !== 'system:'
  const externRefused = (taint: RegExp) => (handler ? /can call JavaScript \(an extern fn\)/ : taint)
  test(`${how}: a model's reply may not reach outside code through what it captured`, () => {
    refused(`${how} model exec.tin`, SINKS.exec + hold + model, /a value from a model's reply chooses a program to run/)
    refused(`${how} model write.tin`, SINKS.write + hold + model, /a value from a model's reply chooses the path of a file write/)
    refused(`${how} model url.tin`, SINKS.url + hold + model, /a value from a model's reply chooses the URL of fetch/)
    refused(`${how} model extern.tin`, SINKS.extern + hold + model, externRefused(/a value from a model's reply reaches extern fn run/))
  })
  test(`${how}: a request may not choose a file, a URL or a program through what it captured`, () => {
    refused(`${how} request read.tin`, SINKS.read + hold + server(', fs.read'), /the request's input reaches a file path/)
    refused(`${how} request url.tin`, SINKS.url + hold + server(', net.fetch'), /the request's input reaches the URL of fetch/)
    refused(`${how} request exec.tin`, SINKS.exec + hold + server(', proc'), /the request's input reaches a program to run/)
  })
  test(`${how}: a tool's parameter, the mesh, a socket and a fetched body, through what it captured`, () => {
    const tool = 'tool fn t(p: string): string => make(p)("hi")\nagent B { model: "mock", tools: [t] }\nfn main() { print(B("x")) }\n'
    refused(`${how} tool write.tin`, SINKS.write + hold + tool, /tool 't' lets the model choose the path of a file write/)
    refused(`${how} tool url.tin`, SINKS.url + hold + tool, /tool 't' lets the model choose the URL of fetch/)
    refused(`${how} mesh extern.tin`, `import "std/mesh"\n${SINKS.extern}${hold}fn main() { print(make(mesh.ask("h", "what?").unwrap())("hi")) }\n`, externRefused(/a value from the mesh chooses what extern fn run gets/))
    refused(`${how} socket exec.tin`, SINKS.exec + hold + 'fn main() {\n  let c = tcpConnect("example.com", 80).unwrap()\n  print(make(c.readLine().unwrap().or(""))("hi"))\n}\n', /data read from the network reaches a program to run/)
    refused(`${how} fetched exec.tin`, SINKS.exec + hold + 'fn main() {\n  print(make(fetch("https://example.com/c").unwrap())("hi"))\n}\n', /data fetched from the network reaches a program to run/)
  })
  test(`${how}: the program's own text, and a reply that is only text, compile`, () => {
    ok(`${how} own.tin`, SINKS.write + hold + 'agent B { model: "mock" }\nfn main() { let _ = B("x")\n  print(make("notes.txt")("hi")) }\n')
    ok(`${how} text.tin`, 'fn use(v: string): string => "about {v}"\n' + hold + model)
    // a captured URL the program wrote is the program's (a handler's closure was once taken for the model's input)
    ok(`${how} own url.tin`, SINKS.url + hold + 'fn main() { print(make("https://example.com/ping")("hi")) }\n')
  })
}

test('a captured value is followed through a record, a function value and a task', () => {
  refused('record.tin', SINKS.write + 'type C = { path: string }\nfn make(c: C): Agent => agent { model: "mock", system: use(c.path) }\nagent B { model: "mock" }\nfn main() { print(make(C { path: B("x") })("hi")) }\n', /chooses the path of a file write/)
  refused('value.tin', SINKS.write + HOLDS['system:'] + 'fn go(f: (string) => Agent, p: string) { print(f(p)("hi")) }\nagent B { model: "mock" }\nfn main() { go(make, B("x")) }\n', /chooses the path of a file write/)
  refused('task.tin', SINKS.write + HOLDS['system:'] + 'agent B { model: "mock" }\nfn main() { let t = spawn make(B("x"))\n  print((await t)("hi")) }\n', /chooses the path of a file write/)
})

test('the checker written in Tin gives the same verdict, message and IR on every program above', async () => {
  const got = await tinDumps('compiler/check-main.tin', [...LIBS, ...all.map(([, s]) => s)])
  assert.ok(all.length >= 35, String(all.length))
  for (const [i, [name, src]] of all.entries()) assert.equal(got[i], tsCheckDump(src), firstDiff(name, got[i], tsCheckDump(src)))
})
