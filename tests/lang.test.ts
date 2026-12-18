// Language semantics, one small program per behaviour.

import { test } from 'node:test'
import assert from 'node:assert/strict'
import { lines, main, runTin } from './helpers.ts'

/** Run `fn main() { body }` and compare what it prints. */
function prints(name: string, body: string, expected: string[], decls = '') {
  test(name, async () => assert.deepEqual(await lines(main(body, decls)), expected))
}

// ── numbers ──────────────────────────────────────────────────────────────
prints('integer arithmetic and precedence', 'print(2 + 3 * 4)\nprint((2 + 3) * 4)\nprint(17 / 5)\nprint(17 % 5)\nprint(-17 / 5)\nprint(-17 % 5)', ['14', '20', '3', '2', '-3', '-2'])
prints('float arithmetic', 'print(1.5 + 2.25)\nprint(10.0 / 4.0)\nprint(1e3)\nprint(0.1 + 0.2)\nprint(2.0 * 3)', ['3.75', '2.5', '1000.0', '0.30000000000000004', '6.0'])
prints('int literal adapts to float context', 'let x: float = 3\nprint(x)\nlet y = 2 * 1.5\nprint(y)\nprint(x / 2)', ['3.0', '3.0', '1.5'])
prints('conversions', 'print(int(3.99))\nprint(int(-3.99))\nprint(float(7) / 2.0)\nprint(int(true))\nprint(str(42) + "!")', ['3', '-3', '3.5', '1', '42!'])
prints('comparison and logic', 'print(1 < 2 && 2 <= 2)\nprint(1 > 2 || !(3 == 3))\nprint(1 != 2)\nprint(2.5 >= 2.5)\nprint(true == false)', ['true', 'false', 'true', 'true', 'false'])
prints('short circuit', 'var n = 0\nlet a = false && boom()\nlet b = true || boom()\nprint(a)\nprint(b)', ['false', 'true'], 'fn boom(): bool { panic("evaluated") }')
prints('int limits', 'print(2147483647)\nprint(-2147483647 - 1)\nprint(0x7fffffff)\nprint(1_000_000)', ['2147483647', '-2147483648', '2147483647', '1000000'])
prints('math functions', 'print(sqrt(16.0))\nprint(floor(2.7))\nprint(ceil(2.1))\nprint(round(2.5))\nprint(abs(-3))\nprint(abs(-2.5))\nprint(min(3, 1))\nprint(max(1.5, 2.5))\nprint(pow(2.0, 10.0))', ['4.0', '2.0', '3.0', '3.0', '3', '2.5', '1', '2.5', '1024.0'])
prints('float formatting', 'print(1.0)\nprint(-0.5)\nprint(1.0 / 3.0)\nprint((2.0 / 3.0).fixed(3))\nprint(1e21)\nprint(1.0 / 0.0)\nprint(100.0.fixed(0))', ['1.0', '-0.5', '0.3333333333333333', '0.667', '1e+21', 'inf', '100'])

test('integer overflow panics at run time', async () => {
  for (const expr of ['big + 1', 'big * 2', '0 - big - 2', '-(0 - big - 1)']) {
    const r = await runTin(main(`var big = 2147483647\nprint(${expr})`))
    assert.equal(r.kind, 'panic', expr)
    assert.match(r.error!, /^integer overflow at line 4:\d+$/)
  }
})
test('division by zero and overflow in division panic, saying where, as an index out of range does', async () => {
  assert.match((await runTin(main('var z = 0\nprint(1 / z)'))).error!, /^division by zero at line \d+:\d+$/)
  assert.match((await runTin(main('var z = 0\nprint(1 % z)'))).error!, /^division by zero at line \d+:\d+$/)
  assert.match((await runTin(main('var m = -2147483647 - 1\nvar n = -1\nprint(m / n)'))).error!, /^integer overflow in division at line \d+:\d+$/)
  // dividing by -1 is fine otherwise, and % by -1 is 0
  assert.deepEqual(await lines(main('var a = 7\nvar d = -1\nprint("{a / d} {a % d}")')), ['-7 0'])
})

// ── strings ──────────────────────────────────────────────────────────────
prints('interpolation', 'let n = 3\nlet s = "x"\nprint("{n} {s} {n + 1} {s + s} {n > 2}")\nprint("a\\tb\\\\c\\"d\\{e\\}")\nprint("nested {"in {n}"}")', ['3 x 4 xx true', 'a\tb\\c"d{e}', 'nested in 3'])
prints('string operations', 'let s = "Hello, World"\nprint(s.len)\nprint(s.upper())\nprint(s.lower())\nprint(s.slice(7, 12))\nprint(s.slice(-5, 99))\nprint(s.indexOf("World"))\nprint(s.indexOf("zzz"))\nprint(s.contains("lo, W"))\nprint(s.startsWith("Hell"))\nprint(s.endsWith("d"))\nprint(s.charAt(4))\nprint(s.byteAt(0))', ['12', 'HELLO, WORLD', 'hello, world', 'World', 'Hello, World', '7', '-1', 'true', 'true', 'true', 'o', '72'])
prints('split("") makes characters, not bytes', 'print("añ€😀x".split(""))\nprint("añ".replace("", "-"))', ['["a", "ñ", "€", "😀", "x"]', 'a-ñ'])
prints('split, join, trim, repeat, replace, pad', 'print("a,b,,c".split(","))\nprint("abc".split(""))\nprint(["x", "y"].join("-"))\nprint("[" + "  hi \\n".trim() + "]")\nprint("ab".repeat(3))\nprint("a-b-c".replace("-", "+"))\nprint("7".padLeft(3, "0"))\nprint("7".padRight(3, "."))\nprint("".isEmpty())\nprint("".split(","))', ['["a", "b", "", "c"]', '["a", "b", "c"]', 'x-y', '[hi]', 'ababab', 'a+b+c', '007', '7..', 'true', '[""]'])
prints('string comparison', 'print("apple" < "banana")\nprint("b" > "abc")\nprint("same" == "same")\nprint("a" != "b")\nprint("" < "a")\nprint("abc" <= "abc")', ['true', 'true', 'true', 'true', 'true', 'true'])
prints('unicode is utf-8 bytes', 'let s = "héllo 🌍"\nprint(s)\nprint(s.len)\nprint(s.upper())', ['héllo 🌍', '11', 'HÉLLO 🌍'])
prints('parseInt and parseFloat', 'print(parseInt("42"))\nprint(parseInt("-7"))\nprint(parseInt("+3"))\nprint(parseInt("4x"))\nprint(parseInt(""))\nprint(parseInt("-"))\nprint(parseFloat("2.5"))\nprint(parseFloat("nope"))', ['Some(42)', 'Some(-7)', 'Some(3)', 'None', 'None', 'None', 'Some(2.5)', 'None'])

// ── variables, blocks, control flow ──────────────────────────────────────
prints('let, var, shadowing, block values', 'let a = 1\nvar b = a + 1\nb += 10\nb -= 1\nb *= 2\nb /= 4\nlet a = "shadow"\nlet c = { let t = b * 2\n t + 1 }\nprint(a)\nprint(b)\nprint(c)', ['shadow', '5', '11'])
prints('if else chains as expressions', 'for n in [1, 15, 30] {\n  let size = if n < 10 { "small" } else if n < 20 { "medium" } else { "large" }\n  print(size)\n}', ['small', 'medium', 'large'])
prints('while, break, continue', 'var i = 0\nvar out = ""\nwhile true {\n  i += 1\n  if i == 3 { continue }\n  if i > 6 { break }\n  out = out + str(i)\n}\nprint(out)', ['12456'])
prints('for over ranges and arrays, nested', 'var total = 0\nfor i in 0..4 { for j in i..4 { total += 1 } }\nprint(total)\nfor i in 3..3 { print("never") }\nfor i in 5..2 { print("never") }\nfor x in ["a", "b"] { for y in [1, 2] { write("{x}{y} ") } }\nprint()', ['10', 'a1 a2 b1 b2 '])
prints('break and continue in for loops', 'var seen: int[] = []\nfor i in 0..10 {\n  if i % 2 == 0 { continue }\n  if i > 7 { break }\n  seen.push(i)\n}\nprint(seen)', ['[1, 3, 5, 7]'])
prints('early return', 'print(classify(-1))\nprint(classify(0))\nprint(classify(5))', ['negative', 'zero', 'positive'], 'fn classify(n: int): string {\n  if n < 0 { return "negative" }\n  if n == 0 { return "zero" }\n  "positive"\n}')
prints('recursion and mutual recursion', 'print(fact(10))\nprint(isEven(10))\nprint(isOdd(7))', ['3628800', 'true', 'true'], 'fn fact(n: int): int => if n <= 1 { 1 } else { n * fact(n - 1) }\nfn isEven(n: int): bool => if n == 0 { true } else { isOdd(n - 1) }\nfn isOdd(n: int): bool => if n == 0 { false } else { isEven(n - 1) }')
prints('top-level constants', 'print(LIMIT * 2)\nprint(NAME)\nprint(RATE)\nprint(ON)\nprint(WAIT)\nprint(NEG)', ['20', 'tin', '0.5', 'true', '250ms', '-4'], 'let LIMIT = 10\nlet NAME = "tin"\nlet RATE = 0.5\nlet ON = true\nlet WAIT = 250ms\nlet NEG = -4')
prints('semicolons and one-liners', 'let a = 1; let b = 2; print(a + b)\nif a < b { print("lt") } else { print("ge") }', ['3', 'lt'])
prints('comments', '// line\n/* block\n   comment */ print(1) // trailing\n/// doc comment on a statement\nprint(2)', ['1', '2'])

// ── structs ──────────────────────────────────────────────────────────────
const POINT = 'type Point = { x: float, y: float }\nfn Point.len(p: Point): float => sqrt(p.x * p.x + p.y * p.y)\nfn Point.add(a: Point, b: Point): Point => Point { x: a.x + b.x, y: a.y + b.y }'
prints('struct literals, fields, methods', 'let p = Point { x: 3.0, y: 4.0 }\nprint(p.len())\nprint(p.add(p))\nprint(Point.len(p))\nlet x = 1.0\nlet y = 2.0\nprint(Point { x, y })', ['5.0', 'Point { x: 6.0, y: 8.0 }', '5.0', 'Point { x: 1.0, y: 2.0 }'], POINT)
prints('field mutation and compound assignment', 'var p = Point { x: 1.0, y: 1.0 }\np.x = 5.0\np.y += 2.5\np.x *= 2\nprint(p)', ['Point { x: 10.0, y: 3.5 }'], POINT)
prints('structs are values: assignment copies', 'let a = Point { x: 1.0, y: 1.0 }\nvar b = a\nb.x = 9.0\nprint(a.x)\nprint(b.x)', ['1.0', '9.0'], POINT)
prints('nested structs and arrays of structs', 'var l = Line { from: Point { x: 0.0, y: 0.0 }, to: Point { x: 3.0, y: 4.0 }, tags: ["a"] }\nl.to.x = 6.0\nl.tags.push("b")\nprint(l)\nvar ps = [Point { x: 1.0, y: 2.0 }]\nps[0].y = 7.0\nprint(ps[0].y)', ['Line { from: Point { x: 0.0, y: 0.0 }, to: Point { x: 6.0, y: 4.0 }, tags: ["a", "b"] }', '7.0'], POINT + '\ntype Line = { from: Point, to: Point, tags: string[] }')
prints('struct with every field type', 'let r = Rec { i: 1, f: 2.5, b: true, s: "s", d: 2s, xs: [1], o: Some(3), g: (x) => x + 1 }\nprint(r.i)\nprint(r.f)\nprint(r.b)\nprint(r.s)\nprint(r.d)\nprint(r.xs)\nprint(r.o)\nprint(r.g(41))', ['1', '2.5', 'true', 's', '2s', '[1]', 'Some(3)', '42'], 'type Rec = { i: int, f: float, b: bool, s: string, d: Duration, xs: int[], o: Option<int>, g: (int) => int }')

// ── sum types and match ──────────────────────────────────────────────────
const SHAPE = 'type Shape = | Circle { r: float } | Rect { w: float, h: float } | Dot\ntype Tok = | Num(int) | Op(string, int) | End'
prints('variants: named, positional, unit', 'print(Circle { r: 1.5 })\nprint(Rect { w: 1.0, h: 2.0 })\nprint(Dot)\nprint(Num(7))\nprint(Op("+", 2))\nprint(End)', ['Circle { r: 1.5 }', 'Rect { w: 1.0, h: 2.0 }', 'Dot', 'Num(7)', 'Op("+", 2)', 'End'], SHAPE)
prints('match binds fields', 'for s in [Circle { r: 2.0 }, Rect { w: 2.0, h: 3.0 }, Dot] {\n  print(match s { Circle { r } => r * r, Rect { w, h: height } => w * height, Dot => 0.0 })\n}\nfor t in [Num(5), Op("*", 3), End] {\n  print(match t { Num(n) => "num {n}", Op(sym, _) => "op {sym}", End => "end" })\n}', ['4.0', '6.0', '0.0', 'num 5', 'op *', 'end'], SHAPE)
prints('match with wildcard and binding', 'for t in [Num(1), End] {\n  print(match t { Num(n) => n, _ => -1 })\n  print(match t { End => "end", other => "not end: {other}" })\n}', ['1', 'not end: Num(1)', '-1', 'end'], SHAPE)
prints('match on ints, strings, bools', 'for n in [0, 1, 7] { print(match n { 0 => "zero", 1 => "one", _ => "many" }) }\nfor s in ["yes", "no", "?"] { print(match s { "yes" => 1, "no" => 0, _ => -1 }) }\nprint(match 3 > 2 { true => "t", false => "f" })\nprint(match -5 { -5 => "neg five", _ => "other" })', ['zero', 'one', 'many', '1', '0', '-1', 't', 'neg five'])
prints('match as statement with blocks', 'var log: string[] = []\nfor t in [Num(1), End] {\n  match t {\n    Num(n) => {\n      log.push("n")\n      log.push(str(n))\n    }\n    Op(_, _) => {}\n    End => log.push("e")\n  }\n}\nprint(log)', ['["n", "1", "e"]'], SHAPE)
prints('recursive sum type', 'let e = Add(Lit(2), Mul(Lit(3), Neg(Lit(4))))\nprint(eval(e))\nprint(e)', ['-10', 'Add(Lit(2), Mul(Lit(3), Neg(Lit(4))))'], 'type Expr = | Lit(int) | Add(Expr, Expr) | Mul(Expr, Expr) | Neg(Expr)\nfn eval(e: Expr): int => match e {\n  Lit(n) => n\n  Add(a, b) => eval(a) + eval(b)\n  Mul(a, b) => eval(a) * eval(b)\n  Neg(a) => 0 - eval(a)\n}')

// ── Option, Result, ? ────────────────────────────────────────────────────
prints('Option helpers', 'let a: Option<int> = Some(3)\nlet b: Option<int> = None\nprint(a.isSome())\nprint(b.isNone())\nprint(a.or(0))\nprint(b.or(0))\nprint(a.unwrap())', ['true', 'true', '3', '0', '3'])
prints('Result helpers', 'let a: Result<int, string> = Ok(3)\nlet b: Result<int, string> = Err("bad")\nprint(a.isOk())\nprint(b.isErr())\nprint(a.or(0))\nprint(b.or(0))\nprint(a.unwrap())\nprint(b)', ['true', 'true', '3', '0', '3', 'Err("bad")'])
prints('? on Result and Option', 'print(sum2("1", "2"))\nprint(sum2("1", "x"))\nprint(firstPlus([5], 1))\nprint(firstPlus([], 1))\nprint(convert("9"))\nprint(convert("q"))', ['Ok(3)', 'Err("not a number: x")', 'Some(6)', 'None', 'Ok("9!")', 'Err("not a number: q")'], 'fn num(s: string): Result<int, string> => match parseInt(s) { Some(n) => Ok(n), None => Err("not a number: {s}") }\nfn sum2(a: string, b: string): Result<int, string> {\n  let x = num(a)?\n  let y = num(b)?\n  Ok(x + y)\n}\nfn firstPlus(xs: int[], n: int): Option<int> {\n  let f = first(xs)?\n  Some(f + n)\n}\nfn convert(s: string): Result<string, string> {\n  let n = num(s)?\n  Ok("{n}!")\n}')
test('unwrap on None and Err panics', async () => {
  assert.equal((await runTin(main('let a: Option<int> = None\nprint(a.unwrap())'))).error, 'unwrap() on None at line 4:7')
  assert.equal((await runTin(main('let a: Result<int, string> = Err("why")\nprint(a.unwrap())'))).error, 'unwrap() on Err(why) at line 4:7')
})

// ── arrays ───────────────────────────────────────────────────────────────
prints('array basics', 'var xs = [3, 1, 2]\nxs.push(9)\nprint(xs)\nprint(xs.len)\nprint(xs[0] + xs[3])\nxs[1] = 100\nprint(xs.pop())\nprint(xs)\nlet empty: string[] = []\nprint(empty)\nprint(empty.len)\nprint(empty.isEmpty())', ['[3, 1, 2, 9]', '4', '12', '9', '[3, 100, 2]', '[]', '0', 'true'])
prints('arrays grow', 'var xs: int[] = []\nfor i in 0..1000 { xs.push(i * 2) }\nprint(xs.len)\nprint(xs[999])\nprint(sum(xs))\nvar fs: float[] = []\nfor i in 0..100 { fs.push(float(i) / 2.0) }\nprint(fs[99])', ['1000', '1998', '999000', '49.5'])
prints('array helpers', 'let xs = [5, 3, 8, 1]\nprint(xs.map(x => x * 2))\nprint(xs.filter(x => x > 3))\nprint(xs.reduce(0, (a, x) => a + x))\nprint(sort(xs))\nprint(xs.sortBy((a, b) => a > b))\nprint(xs.reverse())\nprint(xs.slice(1, 3))\nprint(xs.concat([0]))\nprint(xs.indexOf(8))\nprint(xs.contains(4))\nprint(first(xs))\nprint(last(xs))\nprint(xs.count(x => x % 2 == 1))\nprint(xs.any(x => x > 7))\nprint(xs.all(x => x > 1))\nprint(xs.find(x => x > 4))\nprint(range(2, 5))\nprint(xs)', ['[10, 6, 16, 2]', '[5, 8]', '17', '[1, 3, 5, 8]', '[8, 5, 3, 1]', '[1, 8, 3, 5]', '[3, 8]', '[5, 3, 8, 1, 0]', '2', 'false', 'Some(5)', 'Some(1)', '3', 'true', 'false', 'Some(5)', '[2, 3, 4]', '[5, 3, 8, 1]'])
prints('nested arrays', 'var grid = [[1, 2], [3, 4]]\ngrid[1][0] = 30\ngrid[0].push(9)\nprint(grid)\nprint(grid.map(row => sum(row)))', ['[[1, 2, 9], [30, 4]]', '[12, 34]'])
prints('arrays of floats, bools, durations', 'print([1.5, 2.5].map(x => x * 2))\nprint([true, false].map(b => !b))\nprint(sort([3s, 100ms, 1min]))\nprint(sum([1.5, 2.5]))', ['[3.0, 5.0]', '[false, true]', '[100ms, 3s, 1min]', '4.0'])
test('array index out of bounds panics', async () => {
  for (const idx of ['3', '-1', '100000']) {
    const r = await runTin(main(`let xs = [1, 2, 3]\nvar i = ${idx}\nprint(xs[i])`))
    assert.match(r.error ?? '', /out of bounds for an array of length 3/)
  }
  assert.match((await runTin(main('var xs = [1]\nvar i = 5\nxs[i] = 2'))).error ?? '', /out of bounds/)
  assert.equal((await runTin(main('var xs: int[] = []\nprint(xs.pop())'))).error, 'pop() on an empty array')
})

// ── functions, closures, pipelines ───────────────────────────────────────
prints('functions as values', 'let f = double\nprint(f(4))\nprint(apply(double, 5))\nprint(apply(x => x + 1, 5))\nprint([1, 2].map(double))', ['8', '10', '6', '[2, 4]'], 'fn double(x: int): int => x * 2\nfn apply(f: (int) => int, x: int): int => f(x)')
prints('closures capture values', 'let base = 10\nlet add = (x: int) => x + base\nlet greet = (name: string) => "{name}@{base}"\nprint(add(5))\nprint(greet("a"))\nlet fs = [1, 2, 3].map(n => (x: int) => x * n)\nprint(fs.map(f => f(10)))', ['15', 'a@10', '[10, 20, 30]'])
prints('nested closures', 'let a = 1\nlet outer = (b: int) => {\n  let inner = (c: int) => a + b + c\n  inner(100)\n}\nprint(outer(10))\nprint(curry(1)(2)(3))', ['111', '6'], 'fn curry(a: int): (int) => (int) => int => b => c => a + b + c')
prints('closures with float and string captures', 'let rate = 0.5\nlet unit = "ms"\nlet fmt = (n: int) => "{float(n) * rate}{unit}"\nprint(fmt(3))', ['1.5ms'])
prints('pipelines', 'print(5 |> double |> double)\nprint([1, 2, 3] |> map(double) |> sum)\nprint("a b" |> shout)\nprint(3 |> add(4))', ['20', '12', 'A B!', '7'], 'fn double(x: int): int => x * 2\nfn shout(s: string): string => s.upper() + "!"\nfn add(a: int, b: int): int => a + b')
prints('multi-line pipelines and method chains', 'let r = [1, 2, 3, 4]\n  |> filter(x => x % 2 == 0)\n  |> map(x => x * 10)\nprint(r)\nlet s = "  a,b  "\n  .trim()\n  .split(",")\n  .join("+")\nprint(s)', ['[20, 40]', 'a+b'])
prints('lambdas with block bodies and no parameters', 'let f = () => {\n  let x = 20\n  x + 1\n}\nprint(f())\nlet g = (a: int, b: int) => { if a > b { a } else { b } }\nprint(g(3, 9))\neach([1, 2], x => { write("{x};") })\nprint()', ['21', '9', '1;2;'])

// ── generics ─────────────────────────────────────────────────────────────
prints('generic functions', 'print(id(1))\nprint(id("s"))\nprint(pair(1, "a"))\nprint(firstOr([], 9))\nprint(firstOr(["x"], "y"))\nprint(twice(x => x + 1, 5))\nprint(twice(s => s + "!", "hi"))', ['1', 's', 'Pair { a: 1, b: "a" }', '9', 'x', '7', 'hi!!'], 'type Pair<A, B> = { a: A, b: B }\nfn id<T>(x: T): T => x\nfn pair<A, B>(a: A, b: B): Pair<A, B> => Pair { a, b }\nfn firstOr<T>(xs: T[], d: T): T => if xs.len > 0 { xs[0] } else { d }\nfn twice<T>(f: (T) => T, x: T): T => f(f(x))')
prints('generic types', 'let b: Box<int> = Box { value: 1 }\nlet c = Box { value: "s" }\nprint(b)\nprint(c.value)\nprint(mapBox(b, x => x > 0))\nlet t: Tree<string> = Node(Leaf, "m", Node(Leaf, "z", Leaf))\nprint(size(t))', ['Box { value: 1 }', 's', 'Box { value: true }', '2'], 'type Box<T> = { value: T }\nfn mapBox<T, U>(b: Box<T>, f: (T) => U): Box<U> => Box { value: f(b.value) }\ntype Tree<T> = | Leaf | Node(Tree<T>, T, Tree<T>)\nfn size<T>(t: Tree<T>): int => match t { Leaf => 0, Node(l, _, r) => size(l) + 1 + size(r) }', )
prints('Map', 'var m: Map<string, int> = newMap()\nm.set("a", 1)\nm.set("b", 2)\nm.set("a", 3)\nprint(m.get("a"))\nprint(m.get("z"))\nprint(m.has("b"))\nprint(m.len)\nprint(m.keys())\nvar n: Map<int, string> = newMap()\nn.set(7, "seven")\nprint(n.get(7).or("?"))', ['Some(3)', 'None', 'true', '2', '["a", "b"]', 'seven'])

// ── durations ────────────────────────────────────────────────────────────
prints('duration arithmetic and printing', 'print(250ms + 1s)\nprint(1s - 250ms)\nprint(250ms * 4)\nprint(3 * 250ms)\nprint(1s / 4)\nprint(1s / 250ms)\nprint(1500us)\nprint(90s)\nprint(2h + 30min)\nprint(-(5ms))\nprint(1s > 999ms)\nprint(0.5s == 500ms)', ['1.25s', '750ms', '1s', '750ms', '250ms', '4.0', '1.5ms', '1.5min', '2.5h', '-5ms', 'true', 'true'])

// ── concurrency ──────────────────────────────────────────────────────────
// a sleeps 20x longer than b, so b prints first even on a loaded machine
prints('spawn and await', 'let a = spawn slow("a", 200ms)\nlet b = spawn slow("b", 10ms)\nprint(await a)\nprint(await b)\nlet t = spawn square(7)\nprint(await t + 1)\nlet done = spawn noop()\nawait done\nprint("ok")', ['b', 'a', 'a!', 'b!', '50', 'ok'], 'fn slow(name: string, d: Duration): string {\n  sleep(d)\n  print(name)\n  name + "!"\n}\nfn square(n: int): int => n * n\nfn noop() {}')
// one by one, five 100 ms sleeps take >= 500 ms; overlapped they take ~100 ms. 450 ms leaves room for a loaded machine.
prints('tasks run concurrently and the program waits for them', 'let t0 = now()\nlet tasks = range(0, 5).map(i => spawn work(i))\nvar total = 0\nfor t in tasks { total += await t }\nprint(total)\nprint(now() - t0 < 450ms)\nspawn late()', ['10', 'true', 'late'], 'fn work(i: int): int {\n  sleep(100ms)\n  i\n}\nfn late() {\n  sleep(20ms)\n  print("late")\n}')
prints('spawn closures and floats', 'let f = (x: float) => x * 2.0\nlet t = spawn f(1.25)\nprint(await t)\nlet u = spawn half(9)\nprint(await u)', ['2.5', '4.5'], 'fn half(n: int): float => float(n) / 2.0')
prints('awaiting a finished task twice', 'let t = spawn one()\nsleep(5ms)\nprint(await t)\nprint(await t)', ['1', '1'], 'fn one(): int => 1')

test('a panic in a spawned task fails the program', async () => {
  const r = await runTin(main('spawn bad()\nsleep(200ms)\nprint("should not get here")', 'fn bad() {\n  sleep(5ms)\n  panic("task failed")\n}'))
  assert.equal(r.error, 'task failed')
  assert.equal(r.out, '')
})
test('panic and assert', async () => {
  assert.equal((await runTin(main('panic("stop {1 + 1}")'))).error, 'stop 2')
  assert.equal((await runTin(main('assert(1 > 2, "math")'))).error, 'assertion failed: math')
  assert.equal((await runTin(main('assert(2 > 1, "math")\nprint("fine")'))).out, 'fine\n')
})
test('stack overflow is reported, not a crash', async () => {
  const r = await runTin(main('print(deep(1))', 'fn deep(n: int): int => deep(n + 1) + 1'))
  assert.equal(r.kind, 'trap')
  assert.match(r.error ?? '', /stack overflow/)
})
test('recursion goes as deep under tin run as in a native build: a million calls, in main and in a task', async () => {
  // V8's stacks for a JSPI program held ~15,000 calls (runtime.ts raiseStacks)
  const out = await lines(main('print(depth(1000000))\nlet t = spawn depth(500000)\nprint(await t)', 'fn depth(n: int): int => if n == 0 { 0 } else { 1 + depth(n - 1) }'))
  assert.deepEqual(out, ['1000000', '500000'])
})
test('large allocations grow memory', async () => {
  const out = await lines(main('var xs: int[] = []\nfor i in 0..3000000 { xs.push(i) }\nprint(xs.len)\nvar s = ""\nfor i in 0..2000 { s = s + "0123456789" }\nprint(s.len)'))
  assert.deepEqual(out, ['3000000', '20000'])
})
