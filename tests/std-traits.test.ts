// The standard library's traits: Ord (compare → < > <= >=, sort, min, max), Show (show → print,
// "{x}", str) and Eq (equals → ==, contains). A type's own method replaces the derived behaviour.

import { test } from 'node:test'
import assert from 'node:assert/strict'
import { compile, CompileError } from '../src/compiler.ts'
import { lines, runTin } from './helpers.ts'

const V = `type V = { major: int, minor: int }
fn V.compare(a: V, b: V): int => if a.major != b.major { a.major - b.major } else { a.minor - b.minor }
`

test('Ord: compare gives a struct < > <= >=, sort, min and max', async () => {
  const out = await lines(`${V}
fn main() {
  let a = V { major: 1, minor: 4 }
  let b = V { major: 1, minor: 0 }
  print(a < b)
  print(a > b)
  print(a >= a)
  print(b <= a)
  print(sort([a, b, V { major: 0, minor: 9 }]))
  print(min(a, b))
  print(max(a, b).minor)
}`)
  assert.deepEqual(out, ['false', 'true', 'true', 'true', '[V { major: 0, minor: 9 }, V { major: 1, minor: 0 }, V { major: 1, minor: 4 }]', 'V { major: 1, minor: 0 }', '4'])
})

test('Ord: built-in types have compare, so T: Ord takes numbers, strings and durations', async () => {
  const out = await lines(`fn larger<T: Ord>(a: T, b: T): T => if a.compare(b) >= 0 { a } else { b }
fn main() {
  print(larger(3, 9))
  print(larger("pear", "apple"))
  print(larger(1.5, 0.5))
  print(larger(2s, 300ms))
  print(larger(i64(5), i64(-5)))
  print(larger(10Hz, 1kHz))
  print(3.compare(3))
}`)
  assert.deepEqual(out, ['9', 'pear', '1.5', '2s', '5', '1000Hz', '0'])
})

test('Ord: enums and generic types order through their own compare', async () => {
  const out = await lines(`type Level = | Low | Mid | High
fn Level.rank(l: Level): int => match l { Low => 0, Mid => 1, High => 2 }
fn Level.compare(a: Level, b: Level): int => a.rank() - b.rank()
type Box<T> = { v: T }
fn Box.compare<T: Ord>(a: Box<T>, b: Box<T>): int => a.v.compare(b.v)
fn main() {
  print(sort([High, Low, Mid]))
  print(sort([Box { v: "b" }, Box { v: "a" }]))
  print(max(Box { v: 2 }, Box { v: 7 }).v)
}`)
  assert.deepEqual(out, ['[Low, Mid, High]', '[Box { v: "a" }, Box { v: "b" }]', '7'])
})

test('Ord: a type without compare is rejected at the call to sort, with a fix that compiles', async () => {
  const src = 'type P = { x: int }\nfn main() { print(sort([P { x: 2 }, P { x: 1 }])) }\n'
  const r = await runTin(src)
  assert.equal(r.kind, 'compile')
  assert.match(r.error!, /P does not satisfy Ord: it has no method 'compare'/)
  assert.match(r.error!, /test\.tin:2:24/)
  assert.match(r.error!, /sort<T: Ord> needs it/)
})

test("Ord: '<' on a struct without compare says how to give it an order, and the fix compiles", () => {
  const src = 'type P = { x: int }\nfn main() { print(P { x: 1 } < P { x: 2 }) }\n'
  let fixed = ''
  try {
    compile(src, 'x.tin')
    assert.fail('expected a compile error')
  } catch (e) {
    if (!(e instanceof CompileError)) throw e
    assert.match(e.message, /'<' is not defined for P: it has no order/)
    assert.match(e.message, /fn P\.compare\(a: P, b: P\): int/)
    const fix = e.diagnostic.fix!
    fixed = src.slice(0, fix.start) + fix.text + src.slice(fix.end)
  }
  compile(fixed, 'x.tin')
})

test('Ord: a compare with the wrong types is an error', async () => {
  const r = await runTin('type P = { x: int }\nfn P.compare(a: P, b: P): bool => a.x < b.x\nfn main() { print(P { x: 1 } < P { x: 2 }) }')
  assert.match(r.error!, /P\.compare must be `fn P\.compare\(a: P, b: P\): int`/)
})

test('Show: a type\'s show is used by print, interpolation, str and inside arrays and options', async () => {
  const out = await lines(`type V = { major: int, minor: int }
fn V.show(v: V): string => "v{v.major}.{v.minor}"
type Wrap = { v: V }
fn main() {
  let v = V { major: 2, minor: 1 }
  print(v)
  print("got {v}")
  print(str(v) + "!")
  print([v, v])
  print(Some(v))
  print(Wrap { v: v })
  print(v.show())
}`)
  assert.deepEqual(out, ['v2.1', 'got v2.1', 'v2.1!', '[v2.1, v2.1]', 'Some(v2.1)', 'Wrap { v: v2.1 }', 'v2.1'])
})

test('Show: show may use the derived printer of its own type without recursing', async () => {
  const out = await lines(`type P = { x: int }
fn P.show(p: P): string => "<{p}>"
fn main() { print(P { x: 1 }) }`)
  assert.deepEqual(out, ['<P { x: 1 }>'])
})

test('Show and Eq: every type has show() and equals() without writing them', async () => {
  const out = await lines(`type P = { x: int }
fn twice<T: Show>(x: T): string => x.show() + x.show()
fn same<T: Eq>(a: T, b: T): bool => a.equals(b)
fn main() {
  print(twice(P { x: 1 }))
  print(twice(4))
  print(same([1, 2], [1, 2]))
  print(same(P { x: 1 }, P { x: 2 }))
}`)
  assert.deepEqual(out, ['P { x: 1 }P { x: 1 }', '44', 'true', 'false'])
})

test('Eq: equals replaces == everywhere, including inside other structs and contains', async () => {
  const out = await lines(`type Name = { first: string, last: string }
fn Name.equals(a: Name, b: Name): bool => a.last.lower() == b.last.lower()
type Row = { n: Name, id: int }
fn main() {
  let a = Name { first: "A", last: "Lovelace" }
  let b = Name { first: "Ada", last: "LOVELACE" }
  print(a == b)
  print(a != b)
  print([b].contains(a))
  print(Row { n: a, id: 1 } == Row { n: b, id: 1 })
  print([a].indexOf(Name { first: "x", last: "y" }))
}`)
  assert.deepEqual(out, ['true', 'false', 'true', 'true', '-1'])
})

test('Eq: a function value is not Eq, so contains on functions fails at the call', async () => {
  const r = await runTin('fn main() {\n  let fs = [(x: int) => x]\n  let g = (x: int) => x\n  print(fs.contains(g))\n}')
  assert.equal(r.kind, 'compile')
  assert.match(r.error!, /does not satisfy Eq/)
})

test('std traits: the names Ord, Show and Eq belong to the standard library', async () => {
  const r = await runTin('trait Show { fn show(x: Self): string }\nfn main() {}')
  assert.match(r.error!, /'Show' is already defined by the standard library/)
})

// `float` satisfies Ord, so its order must be total.
test('Ord: floats sort in a total order with NaN last, and min/max follow it', async () => {
  const out = await lines(`fn main() {
  let n = 0.0 / 0.0
  print(sort([3.0, n, 1.0, n, 0.5]))
  print(min(n, 1.0))
  print(min(1.0, n))
  print(max(n, 1.0))
  print(n.compare(n))
  print(1.0.compare(n))
  print(n.compare(1.0))
  print((0.0 - 0.0).compare(0.0))
  print(sort([2s, n * 1s, 5ms]))
}`)
  assert.deepEqual(out, ['[0.5, 1.0, 3.0, NaN, NaN]', '1.0', '1.0', 'NaN', '0', '-1', '1', '0', '[5ms, 2s, NaNh]'])  // NaNh: Duration NaN text is a host/shim issue, left to REACH
})
