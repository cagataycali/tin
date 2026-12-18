// Value semantics: arrays and structs are values. Assigning, passing and
// capturing copy (logically); only a `var` or an `inout` parameter changes in
// place. A test per bug found.

import { test } from 'node:test'
import assert from 'node:assert/strict'
import { lines, main, runTin } from './helpers.ts'

const P = 'type P = { x: int }\ntype Bag = { items: int[] }'

async function rejects(src: string, ...want: string[]) {
  const r = await runTin(src)
  assert.equal(r.kind, 'compile', `expected a compile error, got: ${r.error ?? r.out}`)
  for (const w of want) assert.ok(r.error!.includes(w), `missing "${w}" in:\n${r.error}`)
}

test('blocker 1: arrays do not alias through let or var', async () => {
  assert.deepEqual(await lines(main('var xs = [1, 2]\nlet ys = xs\nvar zs = xs\nzs.push(4)\nxs.push(3)\nprint(xs.len)\nprint(ys.len)\nprint(zs.len)')), ['3', '2', '3'])
})

test('blocker 2: a callee cannot change the caller\'s value', async () => {
  await rejects('fn push3(xs: int[]) { xs.push(3) }\nfn main() { let xs = [1, 2]\n push3(xs)\n print(xs.len) }',
    "cannot push onto this: 'xs' is immutable", 'xs: inout int[]')
  await rejects(`${P}\nfn bump(p: P) { p.x = 99 }\nfn main() { let a = P { x: 1 }\n bump(a)\n print(a.x) }`, "'p' is immutable")
})

test('blocker 2: inout changes the caller\'s var, and needs one', async () => {
  const fns = `${P}\nfn bump(p: inout P) { p.x = 99 }\nfn push3(xs: inout int[]) { xs.push(3) }`
  assert.deepEqual(await lines(main('var a = P { x: 1 }\nbump(&a)\nvar xs = [1]\npush3(&xs)\nprint(a.x)\nprint(xs.len)', fns)), ['99', '2'])
  await rejects(main('let a = P { x: 1 }\nbump(a)', fns), "cannot call 'bump', which changes its argument: 'a' is immutable")
  await rejects(main('push3(&[1, 2])', fns), 'it is a temporary value')
})

test('blocker 3: struct assignment copies', async () => {
  assert.deepEqual(await lines(main('let a = P { x: 1 }\nvar b = a\nb.x = 2\nprint(a.x)\nprint(b.x)', P)), ['1', '2'])
})

test('blocker 4: closures capture a value, not a reference', async () => {
  assert.deepEqual(await lines(main('let xs = [3, 1, 2]\nlet f = () => xs.len\nvar ys = xs\nys.push(9)\nprint(f())\nprint(ys.len)')), ['3', '4'])
})

test('copies are deep: nested arrays and arrays inside structs', async () => {
  assert.deepEqual(await lines(main('var g = [[1], [2]]\nlet snap = g\ng[0].push(5)\nprint(snap[0].len)\nprint(g[0].len)')), ['1', '2'])
  assert.deepEqual(await lines(main('var b = Bag { items: [1] }\nlet before = b\nb.items.push(2)\nprint(before.items.len)\nprint(b.items.len)', P)), ['1', '2'])
  assert.deepEqual(await lines(main('let row = [1]\nvar grid = [row, row]\ngrid[0].push(2)\nprint(row.len)\nprint(grid[1].len)')), ['1', '1'])
})

test('a value read out of a parameter cannot be changed behind its back', async () => {
  const fns = `${P}\nfn itemsOf(b: Bag): int[] => b.items`
  assert.deepEqual(await lines(main('let bag = Bag { items: [1] }\nvar mine = itemsOf(bag)\nmine.push(2)\nprint(bag.items.len)\nprint(mine.len)', fns)), ['1', '2'])
})

test('returning an inout parameter returns a copy', async () => {
  const fns = 'fn grow(xs: inout int[]): int[] {\n xs.push(0)\n xs\n}'
  assert.deepEqual(await lines(main('var xs = [1]\nlet r = grow(&xs)\nxs.push(7)\nprint(r.len)\nprint(xs.len)', fns)), ['2', '3'])
})

test('iterating a var sees the array as it was when the loop started', async () => {
  assert.deepEqual(await lines(main('var xs = [1, 2]\nfor x in xs { xs.push(x) }\nprint(xs.len)')), ['4'])
})

test('Map.set needs a var, and stored values are copies', async () => {
  await rejects(main('let m: Map<string, int> = newMap()\nm.set("a", 1)'), "'m' is immutable")
  assert.deepEqual(await lines(main('var m: Map<string, int[]> = newMap()\nvar xs = [1]\nm.set("a", xs)\nxs.push(2)\nprint(m.get("a").unwrap().len)')), ['1'])
})

test('inout is exclusive and only for arrays and structs', async () => {
  const fns = `${P}\nfn swapX(a: inout P, b: inout P) { let t = a.x\n a.x = b.x\n b.x = t }`
  assert.deepEqual(await lines(main('var a = P { x: 1 }\nvar b = P { x: 2 }\nswapX(&a, &b)\nprint("{a.x} {b.x}")', fns)), ['2 1'])
  await rejects(main('var a = P { x: 1 }\nswapX(&a, &a)', fns), "'a' is passed as `inout` twice")
  await rejects('fn inc(n: inout int) { }\nfn main() { }', 'only arrays and structs can be `inout`')
})

test('inout goes before any type: a tuple is changed in place, a function type gets the rule and its fix', async () => {
  assert.deepEqual(await lines('fn bump(p: inout (int, string)) { p = (p.0 + 1, p.1 + "!") }\nfn main() {\n  var t = (1, "a")\n  bump(&t)\n  bump(&t)\n  print(t)\n}\n'), ['(3, "a!!")'])
  // it used to stop at the parser: expected ')', found '('
  await rejects('fn swap(f: inout (int) => int) { }\nfn main() { }', 'only arrays and structs can be `inout`; return the new (int) => int instead')
})

test('an inout argument is marked with & at the call, and only there', async () => {
  const fns = `${P}\nfn bump(p: inout P) { p.x += 1 }\nfn show(p: P): int => p.x\nfn P.bumped(p: inout P) { p.x += 10 }`
  await rejects(main('var a = P { x: 1 }\nbump(a)', fns), "'bump' changes this argument in place; mark it at the call: &a")
  await rejects(main('var a = P { x: 1 }\nprint(show(&a))', fns), "'show' does not change its 'p' argument, so it takes no `&`")
  await rejects(main('var a = P { x: 1 }\nlet r = &a', fns), '`&` marks an argument')
  // a method receiver needs no mark: the call reads as an action already
  assert.deepEqual(await lines(main('var a = P { x: 1 }\nbump(&a)\na.bumped()\nprint(a.x)', fns)), ['12'])
})

test('a number read from an inout argument may be passed alongside it', async () => {
  const fns = 'fn grow(a: inout int[], n: int): int {\n a.push(n)\n a.len\n}\nfn both(a: inout int[], b: int[]) { a.push(b.len) }'
  assert.deepEqual(await lines(main('var xs = [5, 6]\nprint(grow(&xs, xs.len))\nprint(grow(&xs, xs[0]))\nprint(xs)', fns)), ['3', '4', '[5, 6, 2, 5]'])
  await rejects(main('var xs = [1]\nboth(&xs, xs)', fns), 'passed `inout` and also as another argument')
})

test('an inout parameter can be replaced: the caller sees the new value', async () => {
  const fns = `${P}\nfn reset(xs: inout int[]) { xs = [0] }\nfn grow(xs: inout int[]) { xs = xs.concat(xs) }\nfn rows(g: inout int[][]) { g = [[1], g[0]] }\nfn move(p: inout Bag) { p = Bag { items: [7, 7] } }`
  const out = await lines(main('var a = [1, 2, 3]\nreset(&a)\nprint(a)\nvar b = [4, 5]\ngrow(&b)\ngrow(&b)\nprint(b)\nvar g = [[9, 9]]\nrows(&g)\nprint(g)\nvar bag = Bag { items: [1] }\nmove(&bag)\nprint(bag.items)', fns))
  assert.deepEqual(out, ['[0]', '[4, 5, 4, 5, 4, 5, 4, 5]', '[[1], [9, 9]]', '[7, 7]'])
})

test('a temporary cannot be changed in place', () =>
  rejects(main('[1, 2].push(3)'), 'cannot push onto this: it is a temporary value'))

test('for i, x in xs gives the index too; loop runs until break', async () => {
  assert.deepEqual(await lines(main('for i, x in ["a", "b"] { print("{i}{x}") }\nvar n = 0\nloop {\n  n += 1\n  if n == 3 { break }\n}\nprint(n)\nlet loop = 1\nprint(loop)')), ['0a', '1b', '3', '1'])
  await rejects(main('for i, x in 0..3 { }'), 'a range already is the index')
})

test('a loop with no break never finishes, so a function may end in one', async () => {
  const fns = 'fn firstOver(xs: int[], n: int): int {\n  var i = 0\n  loop {\n    if xs[i] > n { return xs[i] }\n    i += 1\n  }\n}'
  assert.deepEqual(await lines(main('print(firstOver([1, 5, 9], 4))\nvar k = 0\nloop {\n  k += 1\n  for j in 0..3 { if j == 1 { break } }\n  if k == 2 { break }\n}\nprint(k)', fns)), ['5', '2'])
})

test('s.chars() walks a string by character; for over a string points there', async () => {
  assert.deepEqual(await lines(main('for i, c in "añ€".chars() { print("{i}{c}") }\nprint("abc".chars().len)')), ['0a', '1ñ', '2€', '3'])
  await rejects(main('for c in "ab" { }'), 'for c in s.chars()')
})

test('parentheses group a type: arrays of functions', async () => {
  assert.deepEqual(await lines(main('var fs: (() => string)[] = []\nfs.push(() => "a")\nlet hs: ((int) => int)[] = [x => x + 1, x => x * 2]\nprint("{fs[0]()} {hs[1](5)}")')), ['a 10'])
  await rejects(main('var j = Err("e")'), 'write the full type: `var r: Result<int, string>')
})

test('match arms can have guards; a guarded arm does not count toward exhaustiveness', async () => {
  const decls = 'type Reading = | Temp(float) | Off\nfn label(r: Reading): string => match r {\n  Temp(c) if c > 80.0 => "hot"\n  Temp(c) if c < 0.0 => "freezing"\n  Temp(c) => "ok {c}"\n  Off => "off"\n}'
  assert.deepEqual(await lines(main('for r in [Temp(90.0), Temp(-3.0), Temp(20.0), Off] { print(label(r)) }\nprint(match 7 { x if x % 2 == 0 => "even", _ => "odd" })', decls)), ['hot', 'freezing', 'ok 20.0', 'off', 'odd'])
  await rejects('type R = | A(int) | B\nfn main() {\n  print(match A(1) { A(x) if x > 0 => 1, B => 2 })\n}', 'match is not exhaustive: missing A')
})
