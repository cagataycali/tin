// `f(a, size: 3)` and `fn f(a: int, size: int = 1)`: a name before a value names the parameter it fills, in the declared
// order, so it can never swap two values; a parameter a call leaves out takes its default, a constant written where the
// function is declared (src/checker.ts labeledArgs, checkDefault; compiler/check.tin the same).
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { lines } from './helpers.ts'
import { compile, CompileError } from '../src/compiler.ts'

const err = (src: string) => {
  try { compile(src) } catch (e) {
    if (!(e instanceof CompileError)) throw e
    return { message: e.diagnostic.message, notes: e.diagnostic.notes, fix: e.diagnostic.fix?.text }
  }
  throw new Error('compiled')
}

test('defaults fill what a call leaves out; a name skips to the parameter it fills', async () => {
  assert.deepEqual(await lines(`type Box = { w: int, h: int }
fn area(w: int, h: int = 1, scale: float = 1.0, label: string = "box"): string => "{label} {float(w * h) * scale}"
fn wrap(b: Box = Box { w: 1, h: 2 }, tags: string[] = [], o: Option<int> = None): string => "{b.w}x{b.h} {tags.len} {o}"
fn main() {
  print(area(3))
  print(area(3, 4))
  print(area(3, h: 4))
  print(area(3, scale: 2.0))
  print(area(w: 2, label: "two"))
  print(wrap())
  print(wrap(tags: ["a"], o: Some(3)))
  print([1, 2].map(x => area(x, label: "n")))
}`), ['box 3.0', 'box 12.0', 'box 12.0', 'box 6.0', 'two 2.0', '1x2 0 None', '1x2 1 Some(3)', '["n 1.0", "n 2.0"]'])
})

test('methods take names and defaults too, after the receiver', async () => {
  assert.deepEqual(await lines(`type Pt = { x: int, y: int }
fn Pt.moved(p: Pt, dx: int = 0, dy: int = 0): Pt => Pt { x: p.x + dx, y: p.y + dy }
fn main() {
  let p = Pt { x: 1, y: 1 }
  print(p.moved(dy: 5))
  print(p.moved(2))
}`), ['Pt { x: 1, y: 6 }', 'Pt { x: 3, y: 1 }'])
})

test('a wrong name, a value given twice, a skipped parameter without a default: each says so', () => {
  const two = 'fn f(a: int, b: int = 2): int => a + b\n'
  assert.deepEqual(err(two + 'fn main() { print(f(1, c: 3)) }'), { message: "'f' has no parameter 'c'", notes: ['its parameters: a, b'], fix: undefined })
  assert.equal(err('fn g(size: int = 1): int => size\nfn main() { print(g(sise: 2)) }').fix, 'size')
  assert.equal(err(two + 'fn main() { print(f(1, a: 3)) }').message, "'a' is given twice in this call to 'f'")
  assert.equal(err('fn f(a: int, b: int): int => a + b\nfn main() { print(f(b: 3)) }').message, "'a' comes before 'b' in 'f' and has no default: give it first")
  assert.equal(err('fn f(a: int = 1, b: int = 2): int => a + b\nfn main() { print(f(b: 3, 1)) }').message, "a value without a name comes after a named one in this call to 'f'")
  assert.deepEqual(err('fn main() { let g = (x: int) => x\n print(g(x: 1)) }'), { message: "'x:' names a parameter of the function called, and this call takes its values in order", notes: ['a function value, an agent, a variant and a type take their values without names'], fix: '' })
})

test('a default is a constant, last, and not on a tool or an inout parameter', () => {
  assert.equal(err('fn f(a: int = 1, b: int): int => a + b\nfn main() { print(f(1, 2)) }').message, "'b' comes after 'a', which has a default, so it needs one too")
  assert.equal(err('fn f(a: int, b: int = a + 1): int => a + b\nfn main() { print(f(1)) }').message, 'a default is a constant: a literal, [], a variant, or a struct of those')
  assert.equal(err('fn f(a: int, b: string = 3): int => a\nfn main() { print(f(1)) }').message, 'expected string, found int')
  assert.equal(err('/// T.\ntool fn t(a: int, b: int = 2): int => a\nfn main() { print(t(1)) }').message, "a tool's parameters take no default: the model gives every one")
  assert.equal(err('fn f(xs: inout int[] = []) {}\nfn main() {}').message, 'an inout parameter takes no default: the call changes what it is given')
})
