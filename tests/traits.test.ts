// Traits: named sets of methods, used as bounds on generic type parameters.
// A type satisfies a trait by having its methods (no impl block); a bound is checked at the call.

import { test } from 'node:test'
import assert from 'node:assert/strict'
import { compile, CompileError } from '../src/compiler.ts'
import { lines, runTin } from './helpers.ts'

const SHAPE = `trait Shape {
  fn area(s: Self): float
  fn name(s: Self): string
}
type Circle = { r: float }
type Square = { side: float }
fn Circle.area(c: Circle): float => 3.0 * c.r * c.r
fn Circle.name(c: Circle): string => "circle"
fn Square.area(s: Square): float => s.side * s.side
fn Square.name(s: Square): string => "square"
fn describe<T: Shape>(x: T): string => "{x.name()} {x.area()}"
`

function fixOnce(src: string): string {
  try {
    compile(src, 'x.tin')
  } catch (e) {
    if (!(e instanceof CompileError)) throw e
    const fix = e.diagnostic.fix
    assert.ok(fix, `no fix offered for: ${e.diagnostic.message}`)
    return src.slice(0, fix.start) + fix.text + src.slice(fix.end)
  }
  assert.fail('expected a compile error')
}

test('traits: a bounded generic works for every type that has the methods', async () => {
  const out = await lines(`${SHAPE}
fn total<T: Shape>(xs: T[]): float {
  var t = 0.0
  for x in xs { t += x.area() }
  t
}
fn main() {
  print(describe(Circle { r: 1.0 }))
  print(describe(Square { side: 2.0 }))
  print(total([Square { side: 1.0 }, Square { side: 2.0 }]))
}`)
  assert.deepEqual(out, ['circle 3.0', 'square 4.0', '5.0'])
})

test('traits: built-in types and generic types satisfy traits through their methods', async () => {
  const out = await lines(`trait Label { fn label(x: Self): string }
type Box<T> = { v: T }
fn Box.label<T>(b: Box<T>): string => "Box({b.v})"
fn int.label(n: int): string => "#{n}"
fn twice<T: Label>(x: T): string => "{x.label()} {x.label()}"
fn main() {
  print(twice(Box { v: "a" }))
  print(twice(7))
}`)
  assert.deepEqual(out, ['Box(a) Box(a)', '#7 #7'])
})

test('traits: several bounds with +, on several parameters', async () => {
  const out = await lines(`trait Named { fn name(x: Self): string }
trait Sized { fn size(x: Self): int }
type Dog = { n: string }
fn Dog.name(d: Dog): string => d.n
fn Dog.size(d: Dog): int => 3
fn int.name(n: int): string => "n{n}"
fn tag<A: Named + Sized, B: Named>(a: A, b: B): string => "{a.name()}:{a.size()}/{b.name()}"
fn main() { print(tag(Dog { n: "rex" }, 4)) }`)
  assert.deepEqual(out, ['rex:3/n4'])
})

test('traits: a missing method is an error at the argument, with a fix that compiles', async () => {
  const src = `${SHAPE}type Tri = { b: float, h: float }
fn Tri.name(t: Tri): string => "tri"
fn main() { print(describe(Tri { b: 1.0, h: 2.0 })) }
`
  const r = await runTin(src)
  assert.equal(r.kind, 'compile')
  assert.match(r.error!, /Tri does not satisfy Shape: it has no method 'area'/)
  assert.match(r.error!, /fn Tri\.area\(s: Tri\): float/)
  assert.match(r.error!, /test\.tin:14:28/, 'points at the argument, not the call')
  const fixed = fixOnce(src)
  assert.match(fixed, /fn Tri\.area\(s: Tri\): float \{\n  panic\("Tri\.area is not written yet"\)\n\}\n$/)
  compile(fixed, 'x.tin')
})

test('traits: a method with the wrong types does not satisfy the trait', async () => {
  const r = await runTin(`trait Label { fn label(x: Self): string }
type P = { x: int }
fn P.label(p: P): int => p.x
fn f<T: Label>(x: T): string => x.label()
fn main() { print(f(P { x: 1 })) }`)
  assert.equal(r.kind, 'compile')
  assert.match(r.error!, /P does not satisfy Label: a method has the wrong signature/)
  assert.match(r.error!, /P\.label must be `fn P\.label\(x: P\): string`/)
})

test('traits: inout methods must be inout in the type too', async () => {
  const ok = await lines(`trait Counter { fn bump(c: inout Self) }
type C = { n: int }
fn C.bump(c: inout C) { c.n += 1 }
fn thrice<T: Counter>(x: T): T {
  var y = x
  y.bump()
  y.bump()
  y.bump()
  y
}
fn main() { print(thrice(C { n: 1 }).n) }`)
  assert.deepEqual(ok, ['4'])
  const r = await runTin(`trait Counter { fn bump(c: inout Self) }
type C = { n: int }
fn C.bump(c: C): C => C { n: c.n + 1 }
fn f<T: Counter>(x: T) {}
fn main() { f(C { n: 1 }) }`)
  assert.match(r.error!, /C\.bump must be `fn C\.bump\(c: inout C\)`/)
})

test('traits: errors for misused names each say what to write', async () => {
  const cases: [string, RegExp][] = [
    ['trait S { fn a(x: Self): int }\nfn f<T: Sx>(x: T): int => 1\nfn main() {}', /unknown trait 'Sx'[\s\S]*did you mean S\?/],
    ['trait S { fn a(x: Self): int }\nfn f(x: S): int => 1\nfn main() {}', /'S' is a trait, not a type[\s\S]*fn f<T: S>\(x: T\)/],
    ['fn f(x: Self): int => 1\nfn main() {}', /`Self` only means something inside a trait/],
    ['type P = { x: int }\nfn f<T: P>(x: T): int => 1\nfn main() {}', /'P' is a type, not a trait/],
    ['trait S { fn a(x: int): int }\nfn main() {}', /a trait method takes the value first, typed `Self`/],
    ['trait S { fn a(x: Self): int { 1 } }\nfn main() {}', /a trait method has no body/],
    ['trait S { fn a(x: Self): int\n fn a(x: Self): int }\nfn main() {}', /trait S lists 'a' twice/],
    ['type B<T: S> = { v: T }\nfn main() {}', /a type's parameters take no bounds/],
    ['trait S { fn a(x: Self): int }\ntype S = { x: int }\nfn main() {}', /'S' is already defined/],
  ]
  for (const [src, re] of cases) {
    const r = await runTin(src)
    assert.equal(r.kind, 'compile', src)
    assert.match(r.error!, re, src)
  }
})

test('traits: trait is only a keyword before a declaration, so old names keep working', async () => {
  const out = await lines(`fn main() {
  let trait = 3
  print(trait + 1)
}`)
  assert.deepEqual(out, ['4'])
})

test('traits: the fix fills in every missing method at once', () => {
  const src = `${SHAPE}type Tri = { b: float }
fn main() { print(describe(Tri { b: 1.0 })) }
`
  const fixed = fixOnce(src)
  assert.match(fixed, /fn Tri\.area\(s: Tri\): float/)
  assert.match(fixed, /fn Tri\.name\(s: Tri\): string/)
  compile(fixed, 'x.tin')
})

// A bounded generic is checked where it is written: its type parameters
// have only the methods of their bounds, so a library's mistake is not found in a caller's build.
test('bounds: a bounded generic body is checked at its definition, with no caller', async () => {
  const r = await runTin('trait A { fn f(x: Self): int }\nfn g<T: A>(x: T): int => x.f() + x.nope()\nfn main() {}')
  assert.equal(r.kind, 'compile')
  assert.match(r.error!, /no method 'nope' for T/)
  assert.match(r.error!, /T is a type parameter of g: it has only the methods of its bounds \(A\)/)
  assert.match(r.error!, /while checking g against its bounds/)
})

test('bounds: <, == and contains on a type parameter need Ord / Eq, and the fix adds the bound', () => {
  const cases: [string, RegExp, string][] = [
    ['trait A { fn f(x: Self): int }\nfn g<T: A>(a: T, b: T): bool => a < b\nfn main() {}\n', /'<' needs T: Ord/, 'fn g<T: A + Ord>'],
    ['fn g<T: Show, U>(a: T, b: T, u: U): bool => a == b\nfn main() {}\n', /'==' needs T: Eq/, 'fn g<T: Show + Eq, U>'],
    ['fn g<T: Show>(xs: T[], y: T): bool => xs.contains(y)\nfn main() {}\n', /T is not known to satisfy Eq[\s\S]*Array\.contains<T: Eq> needs it/, 'fn g<T: Show + Eq>'],
    ['fn g<A: Show, T>(a: A, x: T, y: T): T => max(x, y)\nfn main() {}\n', /T is not known to satisfy Ord/, 'fn g<A: Show, T: Ord>'],
  ]
  for (const [src, re, want] of cases) {
    let fixed = ''
    try {
      compile(src, 'x.tin')
      assert.fail(`expected an error: ${src}`)
    } catch (e) {
      if (!(e instanceof CompileError)) throw e
      assert.match(e.message, re, src)
      fixed = fixOnce(src)
    }
    assert.ok(fixed.includes(want), `${fixed} should contain ${want}`)
    compile(fixed, 'x.tin')
  }
})

test('bounds: correct bounded code still compiles and runs, and the check leaves no code behind', async () => {
  const src = `trait Named { fn name(x: Self): string }
type Dog = { n: string }
fn Dog.name(d: Dog): string => d.n
fn Dog.compare(a: Dog, b: Dog): int => a.n.compare(b.n)
fn first<T: Named + Ord>(xs: T[]): string => sort(xs)[0].name()
fn same<T: Eq + Show>(a: T, b: T): string => if a == b { "{a}" } else { "different" }
fn main() {
  print(first([Dog { n: "rex" }, Dog { n: "ada" }]))
  print(same(3, 3))
}`
  assert.deepEqual(await lines(src), ['ada', '3'])
  // only the real instantiations are compiled: same size as without the bounds check
  const unused = src.replace('fn main() {', 'fn unused<T: Named>(x: T): string => x.name()\nfn main() {')
  assert.equal(compile(unused, 'x.tin').wasm.length, compile(src, 'x.tin').wasm.length)
})

test('bounds: unbounded generics keep being checked per use', async () => {
  const r = await runTin('fn g<T>(x: T): int => x.nope()\nfn main() {}')
  assert.equal(r.error, undefined)
})
