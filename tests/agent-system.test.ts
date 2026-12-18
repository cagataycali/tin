// system: that is not a literal is a closure the agent runs before every model call (B26; tests/agent-exits.test.ts runs it
// on every host). What the compiler checks of it stays as when the expression ran at once.

import { test } from 'node:test'
import assert from 'node:assert/strict'
import { compile, CompileError } from '../src/compiler.ts'
import { lines } from './helpers.ts'

const refused = (src: string, why: RegExp) => assert.throws(() => compile(src, 'test.tin'), (e: unknown) => e instanceof CompileError && why.test(e.message))

test('system: may read a var: its value when the agent is made', async () => {
  const out = await lines(`
agent Echo { model: "mock" }
fn main() {
  var style = "terse"
  let a = agent { model: "mock", system: style }
  style = "loud"
  print(a("hi"))
  print(style)
}
`)
  assert.deepEqual(out, ['mock: hi', 'loud'])
})

test("a model's reply captured by system: cannot reach outside code through it", () => {
  refused(`
import js "./x.mjs" { extern fn run(s: string): string }
agent B { model: "mock" }
fn main() {
  let said = B("x")
  let a = agent { model: "mock", system: run(said) }
  print(a("q"))
}
`, /a value from a model's reply reaches extern fn run/)
})

test('system: cannot run a guarded tool, and cannot ask its own agent', () => {
  refused(`
/// Remove everything.
guarded tool fn wipe(): string => "gone"
agent A { model: "mock", system: wipe() }
fn main() { print(A("x")) }
`, /'wipe' is a guarded tool, and this call skips approval/)
  refused(`
agent A { model: "mock", system: "{A("who am i")}" }
fn main() { print(A("x")) }
`, /A can be asked while it is answering/)
})

test('agents made with their own system: are freed with it', async () => {
  const out = await lines(`
fn named(name: string): Agent => agent { model: "mock", system: "user {name}" }
fn main() {
  for i in 0..300 {
    let a = named("n{i}")
    let b = a.fresh()
    let _ = b("y")
  }
  print(named("ada")("hi"))
}
`)
  assert.deepEqual(out, ['mock: hi'])
})
