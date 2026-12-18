// A model's reply stays a model's reply when a function stores it into what the caller gave it, when it comes back from
// an approved guarded tool, and when it is read from the conversation (src/taint.ts; compiler/check.tin the same). All
// of these used to compile. The precise rules that came with it must not lose a flow, nor taint what a value is not in.
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { compile } from '../src/compiler.ts'

const head = 'import js "node:child_process" { extern fn execSync(cmd: string): string }\nagent A { model: "mock" }\ntype P = { items: string[], name: string }\nfn fill(xs: inout string[]) { xs.push(A("x")) }\nfn put(xs: inout string[], v: string) { xs.push(v) }\n'
const refused = /a value from a model's reply reaches extern fn execSync/

const laundered: [string, string][] = [
  ['pushed into an inout array', 'fn main() { var p = ["ls"]; fill(&p); print(execSync(p[1])) }'],
  ['two calls deep', 'fn outer(xs: inout string[]) { fill(&xs) }\nfn main() { var p = ["ls"]; outer(&p); print(execSync(p[1])) }'],
  ['through recursion', 'fn go(n: int, xs: inout string[]) { if n == 0 { fill(&xs) } else { go(n - 1, &xs) } }\nfn main() { var p = ["ls"]; go(3, &p); print(execSync(p[1])) }'],
  ['into a field of an inout struct', 'fn set(p: inout P) { p.name = A("x") }\nfn main() { var p = P { items: [], name: "ls" }; set(&p); print(execSync(p.name)) }'],
  ['into a field passed inout', 'fn main() { var p = P { items: [], name: "n" }; fill(&p.items); print(execSync(p.items[0])) }'],
  ['into an element passed inout', 'fn main() { var m: string[][] = [[]]; fill(&m[0]); print(execSync(m[0][0])) }'],
  ['by a method', 'fn P.set(p: inout P) { p.name = A("x") }\nfn main() { var p = P { items: [], name: "ls" }; p.set(); print(execSync(p.name)) }'],
  ['into a map', 'fn keep(m: inout Map<string, string>) { m.set("c", A("x")) }\nfn main() { var m: Map<string, string> = newMap(); keep(&m); print(execSync(m.get("c").or("ls"))) }'],
  ['by a closure the function was given', 'fn add<T>(xs: inout T[], v: () => T) { xs.push(v()) }\nfn main() { var p = ["ls"]; add(&p, () => A("x")); print(execSync(p[1])) }'],
  ['a task pushed into an inout array', 'fn start(ts: inout Task<string>[]) { ts.push(spawn A("x")) }\nfn main() { var ts: Task<string>[] = []; start(&ts); for t in ts { print(execSync(await t)) } }'],
  ['from one parameter into another', 'fn main() { var xs: string[] = []; put(&xs, A("x")); print(execSync(xs[0])) }'],
  ['from one parameter into another, two deep', 'fn mv(p: inout P, v: string) { put(&p.items, v) }\nfn main() { var a = P { items: [], name: "n" }; mv(&a, A("x")); print(execSync(a.items[0])) }'],
  ['what an approved guarded tool returns', 'guarded tool fn plan(): string => A("what")\nfn main() { match approve plan() { Ok(c) => print(execSync(c)), Err(_) => {} } }'],
  ['a field of what an approved guarded tool returns', 'guarded tool fn plan(q: string): P => P { items: [], name: A(q) }\nfn main() { match approve plan("q") { Ok(p) => print(execSync(p.name)), Err(_) => {} } }'],
  ['A.save()', 'fn main() { let _ = A("x"); print(execSync(A.save())) }'],
  ['A.lastReply()', 'fn main() { let _ = A("x"); print(execSync(A.lastReply().raw.stringify())) }'],
  ['a value a user function returned, then pushed to', 'fn none(): string[] => []\nfn main() { var ys = none(); ys.push(A("x")); let zs = ys; print(execSync(zs[0])) }'],
  ['a number round trip', 'fn main() { var n = 0; n = A("x").len; print(execSync("{n}")) }'],
]
for (const [name, body] of laundered) {
  test(`a model reply reaching an extern fn is refused: ${name}`, () => {
    assert.throws(() => compile(head + body), refused)
  })
}

test('what a reply was not stored into stays the program\'s own', () => {
  const ok = (body: string) => void compile(head + body)
  // the reply goes into the body, not into the other parameter
  ok('fn both(xs: inout string[], p: P) { xs.push(A("x")) }\nfn main() { var xs: string[] = []; let p = P { items: [], name: "ls" }; both(&xs, p); print(execSync(p.name)) }')
  // a number computed from a field, later assigned from the reply, does not make the record the model's
  ok('type C = { delay: float, cmd: string }\nfn main() { let c = C { delay: 1.0, cmd: "ls" }; var wait = c.delay; wait = float(A("x").len); print(wait); print(execSync(c.cmd)) }')
  // an approved guarded call that returns the program's own text
  ok('guarded tool fn pick(n: int): string => "ls"\nfn main() { match approve pick(1) { Ok(c) => print(execSync(c)), Err(_) => {} } }')
})
