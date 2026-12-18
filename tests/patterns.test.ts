// Nested patterns, exhaustiveness and redundancy (src/patterns.ts), checked end to end.

import { test } from 'node:test'
import assert from 'node:assert/strict'
import { lines, runTin } from './helpers.ts'

const E = 'type E = | Low | High\nfn f(n: int): Result<int, E> { if n < 0 { Err(Low) } else if n > 9 { Err(High) } else { Ok(n) } }\n'

test('a unit variant inside a pattern matches that variant, never binds a name', async () => {
  const src = E + 'fn main() {\n  for n in [-1, 5, 20] {\n    print(match f(n) { Ok(v) => "ok {v}", Err(Low) => "low", Err(High) => "high" })\n  }\n}\n'
  assert.deepEqual(await lines(src), ['low', 'ok 5', 'high'])
  // the critic's repro: missing Err(High) is now a compile error, not a silent "low"
  const r = await runTin(E + 'fn main() {\n  match f(20) {\n    Ok(v) => print("ok {v}")\n    Err(Low) => print("low")\n  }\n}')
  assert.equal(r.kind, 'compile')
  assert.match(r.error!, /match is not exhaustive: missing Err\(High\)/)
  // an uppercase name that is not a variant of the type is an error, not a binding
  const typo = await runTin(E + 'fn main() { match f(1) { Ok(v) => print(v), Err(Lw) => print(0), Err(_) => print(1) } }')
  assert.match(typo.error!, /E has no variant 'Lw'/)
})

test('nested patterns: variants, literals and field patterns at any depth', async () => {
  const src = `
type Shape = | Circle { r: int } | Rect { w: int, h: int } | Dot
type E = | Low | High
fn main() {
  for s in [Circle { r: 0 }, Circle { r: 2 }, Rect { w: 4, h: 0 }, Rect { w: 1, h: 1 }, Dot] {
    print(match s {
      Circle { r: 0 } => "a point"
      Circle { r } => "circle {r}"
      Rect { h: 0, w } => "flat {w}"
      Rect { w, h: height } => "rect {w}x{height}"
      Dot => "dot"
    })
  }
  let xs: Option<Result<int, E>>[] = [Some(Ok(1)), Some(Ok(7)), Some(Err(High)), None]
  for o in xs {
    print(match o { Some(Ok(1)) => "one", Some(Ok(n)) if n > 5 => "big {n}", Some(Ok(_)) => "small", Some(Err(e)) => "err {e}", None => "none" })
  }
  let words: Option<string>[] = [Some("yes"), Some("no"), None]
  for w in words { print(match w { Some("yes") => true, Some(_) => false, None => false }) }
}
`
  assert.deepEqual(await lines(src), ['a point', 'circle 2', 'flat 4', 'rect 1x1', 'dot', 'one', 'big 7', 'err High', 'none', 'true', 'false', 'false'])
})

test('exhaustiveness names the nested case that is missing, and the fix adds it', async () => {
  const miss = async (body: string, want: RegExp) => {
    const r = await runTin(`type E = | Low | High\nfn main() {\n${body}\n}`)
    assert.equal(r.kind, 'compile', body)
    assert.match(r.error!, want)
  }
  await miss('let o: Option<Option<bool>> = None\nmatch o { Some(Some(true)) => print(1), None => print(2) }', /missing Some\((Some\(false\)|None)\)/)
  await miss('let o: Option<Option<bool>> = None\nmatch o { Some(Some(_)) => print(1), None => print(2) }', /missing Some\(None\)/)
  await miss('let r: Result<int, E> = Ok(1)\nmatch r { Ok(1) => print(1), Err(_) => print(2) }', /missing Ok\(_\)/)
  // a guarded arm covers nothing
  await miss('let r: Result<int, E> = Ok(1)\nmatch r { Ok(n) if n > 0 => print(1), Err(_) => print(2) }', /missing Ok/)
  // redundancy is found through nesting too
  const red = await runTin('type E = | Low | High\nfn main() {\n  let r: Result<int, E> = Ok(1)\n  match r { Ok(_) => print(1), Err(e) => print(2), Err(Low) => print(3) }\n}')
  assert.match(red.error!, /Err\(Low\) is already handled by an earlier arm/)
  const fixed = await runTin('type S = | C { r: int } | N(int, int) | D\nfn main() { match D { D => print(1) } }')
  assert.match(fixed.error!, /missing C, N/)
  assert.match(fixed.error!, /fix: add arms for C, N/)
})

test('recursive sum types: coverage terminates and needs only the constructors', async () => {
  const src = `
type Tree = | Leaf | Node { left: Tree, value: int, right: Tree }
fn depth(t: Tree): int => match t {
  Leaf => 0
  Node { left: Leaf, right: Leaf } => 1
  Node { left, right } => 1 + max(depth(left), depth(right))
}
fn main() {
  print(depth(Node { left: Node { left: Leaf, value: 1, right: Leaf }, value: 2, right: Leaf }))
}
`
  assert.deepEqual(await lines(src), ['2'])
})

test('a tuple return type with an arrow body; a function-returning one still works', async () => {
  assert.deepEqual(await lines('fn pair(): (int, int) => (1, 2)\nfn adder(n: int): (int) => int => x => x + n\nfn main() {\n  print(pair())\n  print(adder(2)(3))\n}'), ['(1, 2)', '5'])
})

test('a guard that ends in a name ends at the arm\'s =>, not in a lambda; inside brackets a lambda is still one', async () => {
  const src = `type Shape = Rect { w: float, h: float } | Dot

fn kind(s: Shape, flat: bool): string => match s {
  Rect { w, h } if w == h => "square"
  Rect { w, h } if flat => "flat {w}x{h}"
  Rect { w, h } if [w, h].any(x => x > 9.0) => "big"
  Rect { w, h } => "rect"
  Dot => "dot"
}

fn main() {
  for s in [Rect { w: 2.0, h: 2.0 }, Rect { w: 1.0, h: 3.0 }, Rect { w: 10.0, h: 1.0 }, Dot] {
    print("{kind(s, false)} {kind(s, true)}")
  }
  let pick = (n: int) => match n {
    0 => "zero"
    k if k > 0 => "positive"
    _ => "negative"
  }
  print(pick(-2))
}`
  assert.deepEqual(await lines(src), ['square square', 'rect flat 1.0x3.0', 'big flat 10.0x1.0', 'dot dot', 'negative'])
})
