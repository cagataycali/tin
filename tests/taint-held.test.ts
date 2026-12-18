// An `on` handler is run by the host, not called by name: what it captured still goes where its body sends it
// (src/taint.ts heldClosures; compiler/check.tin the same). Every program under `refused` compiled on 959b511c.
// Only `echo` is ever named, and nothing here is run.
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { tsCheckDump } from './selfhost-ir.ts'
import { firstDiff, tinDumps, LIBS } from './selfhost-helpers.ts'
import { compile, CompileError } from '../src/compiler.ts'

const all: [string, string][] = []
const refused = (name: string, src: string, why: RegExp) => {
  all.push([name, src])
  assert.throws(() => compile(src, name), (e: unknown) => e instanceof CompileError && why.test(e.message), `${name} compiled, or failed for another reason:\n${src}`)
}
const ok = (name: string, src: string) => {
  all.push([name, src])
  assert.doesNotThrow(() => compile(src, name), `${name} was refused:\n${src}`)
}

const B = 'agent B { model: "mock" }\n'
const run = (v: string) => `let _ = exec("echo", [${v}])`
const HOLDS: [string, (v: string) => string][] = [
  ['on text', (v) => `agent { model: "mock", on text(t) => { ${run(v)} } }`],
  ['on toolCall', (v) => `agent { model: "mock", on toolCall(n, i) => { ${run(v)} } }`],
  ['on toolResult', (v) => `agent { model: "mock", on toolResult(n, o, k) => { ${run(v)} } }`],
]

for (const [how, hold] of HOLDS) {
  test(`${how}: outside text may not reach a program through what the handler captured`, () => {
    refused(`${how} reply.tin`, `${B}fn main() { let cmd = B("x")\n  let a = ${hold('cmd')}\n  print(a("hi")) }\n`, /a value from a model's reply chooses a program to run/)
    refused(`${how} reply through a maker.tin`, `${B}fn make(cmd: string): Agent => ${hold('cmd')}\nfn main() { print(make(B("x"))("hi")) }\n`, /a value from a model's reply chooses a program to run/)
    refused(`${how} request.tin`, `fn make(cmd: string): Agent => ${hold('cmd')}\nserver P grants [net.listen, model, proc] {\n  agents: []\n  get "/x" (req) => make(req.query["c"])("hi")\n}\nfn main() {}\n`, /the request's input reaches a program to run/)
    refused(`${how} socket.tin`, `fn main() {\n  let c = tcpConnect("127.0.0.1", 9).unwrap()\n  let cmd = c.readLine().unwrap().or("")\n  let a = ${hold('cmd')}\n  print(a("hi"))\n}\n`, /data read from the network reaches a program to run/)
    refused(`${how} a number made into text.tin`, `/// Run.\ntool fn go(code: int): string {\n  let a = ${hold('"{char(code)}"')}\n  a("hi")\n}\nagent A { model: "mock", tools: [go] }\nfn main() { print(A("go 59")) }\n`, /lets the model choose a program to run/)
    ok(`${how} own text.tin`, `${B}fn main() { let cmd = "status"\n  let a = ${hold('cmd')}\n  print(a(B("x"))) }\n`)
  })
}

test('approval covers a guarded call, not code the call hands back', () => {
  const why = /a value from a model's reply chooses a program to run/
  const ran = 'exec("echo", [cmd])'
  refused('agent handed back.tin', `${B}guarded fn watcher(): Agent {\n  let cmd = B("x")\n  agent { model: "mock", on text(t) => { let _ = ${ran} } }\n}\nfn main() { match approve watcher() { Ok(a) => print(a("one")), Err(e) => print(e) } }\n`, why)
  refused('closure handed back.tin', `${B}guarded fn maker(): () => bool {\n  () => exec("echo", [B("x")]).isOk()\n}\nfn main() { match approve maker() { Ok(f) => print(f()), Err(e) => print(e) } }\n`, why)
  refused('closure handed back in a record.tin', `${B}type Box = { go: () => bool }\nguarded fn maker(): Box => Box { go: () => exec("echo", [B("x")]).isOk() }\nfn main() { match approve maker() { Ok(b) => { let f = b.go\n  print(f()) }, Err(e) => print(e) } }\n`, why)
  // what runs during the approved call is covered, handlers of an agent it makes and uses included
  ok('guarded body.tin', `${B}guarded fn once(): string {\n  let cmd = B("x")\n  let a = agent { model: "mock", on text(t) => { let _ = ${ran} } }\n  a("hi")\n}\nfn main() { print(approve once()) }\n`)
})

// (review of the security fixes, FP1: a handler's first parameter is its closure, and was judged as the model's input)
test('a handler that takes apart the program\'s own captured values compiles; a captured tool parameter is still refused', () => {
  ok('own text split.tin', 'fn main() {\n  let cmd = "echo hello"\n  let a = agent { model: "mock", on text(t) => {\n    let words = cmd.split(" ")\n    let r = exec(words[0], words.slice(1, words.len))\n    print("{r:?}")\n  } }\n  print(a("hi"))\n}\n')
  ok('own path made.tin', 'fn main() {\n  let dir = "/tmp/tin-review-logs"\n  let turn = 3\n  let a = agent { model: "mock", on toolCall(name) => {\n    let _ = appendFile("{dir.trim()}/{turn:x}.log", "call\\n")\n  } }\n  print(a("hi"))\n}\n')
  refused('tool text captured.tin', `/// Run.\ntool fn go(cmd: string): string {\n  let a = agent { model: "mock", on text(t) => { let words = cmd.split(" ")\n    ${run('words[0]')} } }\n  a("hi")\n}\nagent A { model: "mock", tools: [go] }\nfn main() { print(A("go 'ls'")) }\n`, /lets the model choose a program to run/)
})

test('the checker written in Tin gives the same verdict, message and IR on every program above', async () => {
  const got = await tinDumps('compiler/check-main.tin', [...LIBS, ...all.map(([, s]) => s)])
  assert.ok(all.length >= 18, String(all.length))
  for (const [i, [name, src]] of all.entries()) assert.equal(got[i], tsCheckDump(src), firstDiff(name, got[i], tsCheckDump(src)))
})
