// Model output may not reach an extern fn (JavaScript, MCP, Python) unapproved, in trusted code too.

import { test } from 'node:test'
import assert from 'node:assert/strict'
import { compile } from '../src/compiler.ts'

const HEAD = `import js "./m.mjs"
extern fn run(cmd: string): string
type Plan = { cmd: string, why: string }
type Action = | List | Status
agent Planner { model: "x", system: "plan" }
`
const check = (body: string, extra = '') => () => compile(HEAD + extra + `fn main() {\n${body}\n}\n`, 'main.tin')
const TAINT = /in main: a value from a model's reply reaches extern fn run without anyone approving it/

test('a reply, or anything computed from it, may not reach an extern', () => {
  for (const body of [
    '  let r = Planner.ask("x")\n  print(run(r))',
    '  let p: Plan = Planner.ask("x")\n  print(run(p.cmd))',
    '  let r = Planner.ask("x")\n  print(run("sh -c {r}"))',
    '  let r = Planner.ask("x")\n  print(run("sh " + r.upper()))',
    '  let r = Planner.ask("x")\n  var xs: string[] = []\n  xs.push(r)\n  print(run(xs[0]))',
    '  let r = Planner.ask("x")\n  let n = r.len\n  print(run("{n}"))',
    '  match Planner.try("x") {\n    Ok(r) => print(run(r)),\n    Err(e) => print(e),\n  }',
  ]) assert.throws(check(body), TAINT, body)
})

test('through helpers: a function that returns a reply, and one that passes its argument on', () => {
  assert.throws(check('  print(run(plan()))', 'fn plan(): string => Planner.ask("x")\n'), TAINT)
  assert.throws(check('  print(shell(Planner.ask("x")))', 'fn shell(c: string): string => run("sh -c " + c)\n'), (e: Error) => TAINT.test(e.message) && /through shell/.test(e.message))
})

test('allowed: matching a reply and calling with the program\'s own values; approve; guarded tool bodies', () => {
  check('  let a: Action = Planner.ask("x")\n  match a {\n    List => print(run("ls")),\n    Status => print(run("git status")),\n  }')()
  check(
    '  let r = Planner.ask("x")\n  match approve runCmd(r) {\n    Ok(out) => print(out),\n    Err(e) => print(e),\n  }',
    '/// Run it (a person approves).\nguarded tool fn runCmd(cmd: string): string => run(cmd)\n',
  )()
  check('  let r = Planner.ask("x")\n  print(r)\n  print(run("date"))')()
})

test('MCP and Python externs are sinks too; programs without agents are not analysed', () => {
  const mcp = `import mcp "node server.mjs" {\n  extern fn exec(cmd: string): string\n}\nagent A { model: "x" }\nfn main() {\n  print(exec(A.ask("cmd?")))\n}\n`
  assert.throws(() => compile(mcp, 'm.tin'), /reaches extern fn exec/)
  const py = `import py "os" {\n  extern fn system(command: string): int\n}\nagent A { model: "x" }\nfn main() {\n  print(system(A.ask("cmd?")))\n}\n`
  assert.throws(() => compile(py, 'p.tin'), /reaches extern fn system/)
  compile(`import js "./m.mjs"\nextern fn run(cmd: string): string\nfn main() {\n  let x = run("a")\n  print(run(x))\n}\n`, 'n.tin')
})

test('the error says what to do', () => {
  try {
    check('  print(run(Planner.ask("x")))')()
    assert.fail('compiled')
  } catch (e) {
    const m = (e as Error).message
    assert.match(m, /put the call in a `guarded tool fn` and call it with `approve`/)
    assert.match(m, /match on the reply and call inside each case/)
  }
})

// Model output passed as an argument to a function value that reaches an extern
test('a lambda that calls an extern is followed when model output is its argument', () => {
  const head = 'import js "node:child_process" { extern fn execSync(command: string): string }\nagent P { model: "x", system: "cmd" }\n'
  assert.throws(() => compile(`${head}fn main() {\n  let c = P.ask("?")\n  let f = (x: string) => execSync(x)\n  print(f(c))\n}\n`, 'a.tin'), /reaches extern fn execSync/)
  assert.throws(() => compile(`${head}fn main() {\n  print([P.ask("?")].map((s) => execSync(s)))\n}\n`, 'b.tin'), /reaches extern fn execSync[\s\S]*map/)
  assert.throws(() => compile(`${head}fn run(x: string): string => execSync(x)\nfn main() {\n  let g = run\n  print(g(P.ask("?")))\n}\n`, 'c.tin'), /reaches extern fn execSync/)
  // the program's own values through the same lambda, and a lambda of another type, are fine
  compile(`${head}fn main() {\n  let c = P.ask("?")\n  let f = (x: string) => execSync(x)\n  print(f("ls"))\n  print([c].map((s) => s.len))\n}\n`, 'd.tin')
})
