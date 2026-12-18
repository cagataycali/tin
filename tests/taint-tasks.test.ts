// A model's reply stays a model's reply on its way through a task or a function value (src/taint.ts;
// compiler/check.tin the same): spawn → await, closures, fn values, map. All of these used to compile.
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { compile } from '../src/compiler.ts'

const head = 'import js "node:child_process" { extern fn execSync(cmd: string): string }\nagent A { model: "mock" }\n'
const refused = /a value from a model's reply reaches extern fn execSync/

const laundered: [string, string][] = [
  ['spawn then await', 'fn main() { let t = spawn A("x"); print(execSync(await t)) }'],
  ['a reply as a spawned call\'s argument', 'fn main() { let r = A("x"); let t = spawn execSync(r); print(await t) }'],
  ['through a spawned function', 'fn id(s: string): string => s\nfn main() { let r = A("x"); let t = spawn id(r); print(execSync(await t)) }'],
  ['within', 'fn main() { match within(spawn A("x"), 1s) { Some(s) => print(execSync(s)), None => {} } }'],
  ['a task passed to a function', 'fn run(t: Task<string>): string => execSync(await t)\nfn main() { print(run(spawn A("x"))) }'],
  ['a spawned function that asks', 'fn ask(q: string): string => A(q)\nfn main() { let t = spawn ask("x"); print(execSync(await t)) }'],
  ['an array of tasks', 'fn main() { var ts: Task<string>[] = []; ts.push(spawn A("x")); for t in ts { print(execSync(await t)) } }'],
  ['a closure', 'fn main() { let f = () => A("x"); print(execSync(f())) }'],
  ['a function value', 'fn ask(q: string): string => A(q)\nfn main() { let f = ask; print(execSync(f("x"))) }'],
  ['map', 'fn main() { for r in map(["a"], (q: string) => A(q)) { print(execSync(r)) } }'],
  ['map of tasks', 'fn main() { for t in map(["a"], (q: string) => spawn A(q)) { print(execSync(await t)) } }'],
]

for (const [name, body] of laundered) {
  test(`a model reply reaching an extern fn is refused: ${name}`, () => {
    assert.throws(() => compile(head + body), refused)
  })
}

test('the program\'s own values still pass through tasks and function values', () => {
  for (const body of [
    'fn work(s: string): string => execSync(s)\nfn main() { let t = spawn work("ls"); let u = spawn A("x"); print(await t); print(await u) }',
    'fn work(s: string): string { let r = A("q"); print(execSync(s)); r }\nfn main() { let t = spawn work("ls"); print(await t) }',
    'fn main() { let f = () => "ls"; print(execSync(f())); print(A("x")) }',
  ]) compile(head + body)
})
