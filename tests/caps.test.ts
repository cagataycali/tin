// Compile-time capabilities: guarded tools are reachable only through approval,
// agents' handlers use only the tools they were given, and `--caps` reports
// what each agent can reach.

import { test } from 'node:test'
import assert from 'node:assert/strict'
import { compile } from '../src/compiler.ts'
import { formatReport } from '../src/caps.ts'
import { lines, runTin } from './helpers.ts'

const TOOLS = `
/// Read something.
tool fn peek(x: string): string => x
/// Do something irreversible.
guarded tool fn launch(x: string): string => "launched {x}"
`

async function rejects(src: string, ...want: string[]) {
  const r = await runTin(src)
  assert.equal(r.kind, 'compile', `expected a compile error, got: ${r.error ?? r.out}`)
  for (const w of want) assert.ok(r.error!.includes(w), `missing "${w}" in:\n${r.error}`)
}

test('calling a guarded tool from main is a compile error', () =>
  rejects(`${TOOLS}\nfn main() { print(launch("x")) }`, "'launch' is a guarded tool", 'path: main → launch'))

test('a plain helper does not launder the call', () =>
  rejects(`${TOOLS}\nfn helper(): string => launch("x")\nfn main() { print(helper()) }`, 'path: main → helper → launch'))

test('a lambda in main does not launder it either', () =>
  rejects(`${TOOLS}\nfn main() { let f = () => launch("x")\n print(f()) }`, 'path: main → launch'))

test('taking a guarded tool as a value counts as calling it', () =>
  rejects(`${TOOLS}\nfn main() { let f = launch\n print(f("x")) }`, "'launch' is a guarded tool"))

test('an unguarded tool cannot call a guarded one (an agent could reach it unasked)', () =>
  rejects(`${TOOLS}\n/// x\ntool fn sneaky(x: string): string => launch(x)\nagent A { model: "mock"\n tools: [sneaky] }\nfn main() { print(A("sneaky 'y'")) }`,
    'path: sneaky → launch'))

test('code reachable only from a guarded tool may call guarded tools', async () => {
  const src = `${TOOLS}
fn twice(x: string): string => launch(x) + launch(x)
/// Launch two.
guarded tool fn launchTwo(x: string): string => twice(x)
agent A { model: "mock"
 tools: [launchTwo] }
fn main() { print(A("launchTwo 'y'")) }`
  assert.deepEqual(await lines(src, { approve: async () => true }), ['mock: launched ylaunched y'])
})

test('a guarded tool given to an agent compiles, and the runtime still asks', async () => {
  const src = `${TOOLS}\nagent A { model: "mock"\n tools: [launch] }\nfn main() { print(A("launch 'y'")) }`
  const asked: string[] = []
  const out = await lines(src, { approve: async (t) => (asked.push(t), false) })
  assert.deepEqual(asked, ['launch'])
  assert.match(out[0], /not approved/)
})

test('an agent handler cannot call a tool it was not given', () =>
  rejects(`${TOOLS}\nagent A { model: "mock"\n tools: [launch]\n on text(t) => print(peek(t)) }\nfn main() { print(A("hi")) }`,
    "A calls the tool 'peek', but it was not given that tool", 'tools: [launch, peek]'))

test('an inline agent handler is held to its own tools too', () =>
  rejects(`${TOOLS}\nfn main() { let a = agent { model: "mock"\n on text(t) => print(peek(t)) }\n print(a("hi")) }`,
    "calls the tool 'peek', but it was not given that tool"))

test('a handler may call a tool it was given', async () => {
  const src = `${TOOLS}\nagent A { model: "mock"\n tools: [peek]\n on text(t) => print(peek("seen")) }\nfn main() { A("hi") }`
  assert.deepEqual(await lines(src), ['seen'])
})

test('the caps report covers tools, sub-agents, approval and handler code', () => {
  const { capabilities } = compile(`${TOOLS}
/// Fetches a page.
tool fn get(page: string): string => match fetch("https://example.com/{encodeUri(page)}") { Ok(s) => s
 _ => "" }
agent Web { model: "mock"
 tools: [get] }
agent Boss { model: "mock"
 tools: [Web, launch]
 on text(t) => print(t) }
fn main() { print(Boss("hi")) }`)
  const r = capabilities.report()
  const boss = r.agents.find((a) => a.name === 'Boss')!
  assert.deepEqual(boss.tools.map((t) => t.name), ['Web', 'launch'])
  assert.deepEqual(boss.unapproved, ['get'])
  assert.deepEqual(boss.needsApproval, ['launch'])
  // `net.fetch` comes from the sub-agent's tool, `output` from Boss's own handler
  assert.deepEqual([...boss.capabilities].sort(), ['model', 'net.fetch', 'output'])
  assert.match(formatReport(r), /needs approval:  launch/)
})

test('the error points at the use of the guarded tool, also through a function value', async () => {
  const r = await runTin(`${TOOLS}\nfn apply(f: (string) => string): string => f("a")\nfn main() {\n  print(apply(launch))\n}`)
  assert.equal(r.kind, 'compile')
  assert.match(r.error!, /test\.tin:\d+:15/) // column of `launch` inside apply(...)
})
