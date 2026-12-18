// An agent answers one question at a time, so a question that comes back to its own agent could never be answered:
// a compile error where the code says so by name, a named runtime error where it does not (tests/agent-exits.test.ts),
// and tin run / tin test fail when main never finishes, instead of exiting with status 0.

import { test } from 'node:test'
import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { mkdtempSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { compile, CompileError } from '../src/compiler.ts'
import { lines } from './helpers.ts'

const tin = join(dirname(fileURLToPath(import.meta.url)), '..', 'bin/tin')

function refused(src: string): CompileError {
  try {
    compile(src, 'test.tin')
  } catch (e) {
    if (e instanceof CompileError) return e
    throw e
  }
  assert.fail('compiled')
}
/** The note names the rewrite, and no fix is offered: which question to move to a new conversation changes what the
 *  program means, so a person writes it. */
function namesRewrite(e: CompileError, why?: string) {
  assert.equal(e.diagnostic.fix, undefined, why)
  assert.match(e.diagnostic.notes.join('\n'), /ask a separate conversation instead: `A\.fresh\(\)\.ask\(\.\.\.\)`/, why)
}

const SELF = `
/// Think harder.
tool fn think(q: string): string => A(q)
agent A { model: "mock", tools: [think] }
fn main() { print(A("think about 'x'")) }
`

test('a tool that asks the agent offering it is a compile error, and the note says to ask a fresh one', async () => {
  const e = refused(SELF)
  assert.match(e.message, /A can be asked while it is answering \(A → A\): that question could never be answered/)
  assert.match(e.message, /A runs think, which asks A/)
  namesRewrite(e)
  // written as the note says, it is bounded by the depth limit instead: the 16th level gets an error back, and the
  // program ends
  const rewritten = SELF.replace('=> A(q)', '=> A.fresh().ask(q)')
  assert.notEqual(rewritten, SELF)
  assert.equal((await lines(rewritten)).length, 1)
})

test('.ask, .try, .with and spawn are asks too; a helper function on the way is named', () => {
  for (const ask of ['A.ask(q)', 'A.with { stop: ["."] }.ask(q)', 'str(A.try(q).isOk())', '{ let t = spawn A.ask(q)\n await t }']) {
    const program = (body: string) => `
fn helper(q: string): string => ${body}
/// Think harder.
tool fn think(q: string): string => helper(q)
agent A { model: "mock", tools: [think] }
fn main() { print(A("x")) }
`
    const e = refused(program(ask))
    assert.match(e.message, /A runs think → helper.*, which asks A/, ask)
    namesRewrite(e, ask)
    compile(program(ask.replace('A.', 'A.fresh().')), 'test.tin')
  }
})

test('two and three agents in a circle, through tools: lists', () => {
  const two = refused(`
agent A { model: "mock", tools: [B] }
agent B { model: "mock", tools: [A] }
fn main() { print(A("x")) }
`)
  assert.match(two.message, /A can be asked while it is answering \(A → B → A\)/)
  const three = refused(`
agent A { model: "mock", tools: [B] }
agent B { model: "mock", tools: [C] }
/// Back to the first.
tool fn back(q: string): string => A(q)
agent C { model: "mock", tools: [back] }
fn main() { print(A("x")) }
`)
  assert.match(three.message, /A can be asked while it is answering \(A → B → C → A\)/)
})

test('an on handler that asks its own agent is a compile error', () => {
  const e = refused(`
agent A {
  model: "mock"
  on text(t) => { print(A("again")) }
}
fn main() { print(A("x")) }
`)
  assert.match(e.message, /A can be asked while it is answering/)
})

test('what is not a circle compiles: a fresh agent, a tool main calls, an agent asked from outside', () => {
  compile(`
/// A second opinion.
tool fn second(q: string): string => A.fresh().ask(q)
/// Not offered to A.
tool fn outside(q: string): string => A(q)
agent A { model: "mock", tools: [second] }
agent B { model: "mock", tools: [outside, A] }
fn main() {
  print(B("x"))
  print(outside("y"))
  print(A("turns {A.turns()}"))
}
`, 'test.tin')
})

const dir = mkdtempSync(join(tmpdir(), 'tin-settle-'))
writeFileSync(join(dir, 'never.mjs'), 'export const never = () => new Promise(() => {})\n')

test('tin run and tin test fail when main never finishes', () => {
  const run = join(dir, 'run.tin')
  writeFileSync(run, `import js "./never.mjs" {
  extern fn never(): string
}
fn main() {
  print("before")
  print(never())
  print("after")
}
`)
  const r = spawnSync(tin, ['run', run], { encoding: 'utf8' })
  assert.equal(r.stdout, 'before\n')
  assert.match(r.stderr, /panic: main never finished: it waits for something that can no longer happen/)
  assert.equal(r.status, 1)

  const tests = join(dir, 'never.test.tin')
  writeFileSync(tests, `import js "./never.mjs" {
  extern fn never(): string
}
test "never reached" { assertEq(never(), "x") }
test "also run" { assertEq(1, 2) }
test "and this one" { assertEq(1, 1) }
fn main() {}
`)
  const t = spawnSync(tin, ['test', tests], { encoding: 'utf8' })
  assert.match(t.stdout, /✖ never reached\n {4}main never finished/)
  assert.match(t.stdout, /✖ also run/)
  assert.match(t.stdout, /✔ and this one/)
  assert.match(t.stdout, /1 passed, 2 failed/)
  assert.equal(t.status, 1)
})
