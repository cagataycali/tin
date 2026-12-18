// A guarded tool runs only after a person approves it, from every way into a program (src/caps.ts entryPoints;
// compiler/check.tin the same). Server routes, ws handlers and agent endpoints used to be no roots: GET /go/x ran the
// guarded tool with nobody asked.
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { compile } from '../src/compiler.ts'
import { createHandler } from '../src/serve.ts'

const head = 'guarded tool fn wipe(path: string): string {\n  print("WIPE RAN for {path}")\n  "wiped {path}"\n}\n'
const refused = /'wipe' is a guarded tool, and this call skips approval/
const server = (body: string, top = '') => `${head}${top}server S grants [net.listen(8080)] {\n${body}\n}\n`

const unapproved: [string, string][] = [
  ['a route', server('  get "/go/:p" (req) => wipe(req.params["p"])')],
  ['a route through a helper', server('  get "/go/:p" (req) => go(req.params["p"])', 'fn go(p: string): string => wipe(p)\n')],
  ['a route that spawns it', server('  get "/go/:p" (req) {\n    let t = spawn wipe(req.params["p"])\n    await t\n  }')],
  ['a route that takes it as a value', server('  get "/go/:p" (req) {\n    let f = wipe\n    f(req.params["p"])\n  }')],
  ['a post route beside a main', server('  post "/go" (req) => wipe(req.body)', 'fn main() { print("hi") }\n')],
  ['a ws message handler', server('  ws "/w" {\n    message(c, m) { let _ = wipe("x") }\n  }')],
  ['a ws open handler', server('  ws "/w" {\n    open(c) { let _ = wipe("x") }\n    message(c, m) {}\n  }')],
  ['a ws close handler', server('  ws "/w" {\n    message(c, m) {}\n    close(c, code, reason) { let _ = wipe("x") }\n  }')],
  ['the fields of an agent with an endpoint', `${head}fn who(): string { let _ = wipe("x")\n "hi" }\nagent A { model: "mock"\n system: who() }\nserver S grants [net.listen(8080), model] {\n  agents: [A]\n}\n`],
]
for (const [name, src] of unapproved) {
  test(`a guarded tool is refused from ${name}`, () => {
    assert.throws(() => compile(src, 's.tin'), refused)
  })
}

test('approve compiles in a route and is denied there: nobody is on a server to ask', async () => {
  const src = server('  get "/go/:p" (req) => match approve wipe(req.params["p"]) {\n    Ok(out) => out,\n    Err(why) => why,\n  }')
  const { wasm } = compile(src, 's.tin')
  let out = ''
  const h = createHandler({ wasm: new WebAssembly.Module(wasm as BufferSource), log: (line: string) => (out += line) })
  const res = await h.fetch(new Request('http://x/go/everything'))
  assert.match(await res.text(), /denied/)
  assert.doesNotMatch(out, /WIPE RAN/)
})

test('a server may offer a guarded tool to an agent (the loop asks), and call it from another guarded tool', () => {
  compile(`${head}agent A { model: "mock"\n tools: [wipe] }\nserver S grants [net.listen(8080), model] {\n  get "/a" (req) => A(req.body)\n}\n`, 's.tin')
  compile(`${head}guarded tool fn both(p: string): string => wipe(p)\nagent A { model: "mock"\n tools: [both] }\nfn main() { print(A("x")) }\n`, 'm.tin')
})
