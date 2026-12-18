# 4. Expressions and statements

Tin is expression-oriented: blocks, `if` and `match` have values. Loops, assignments and
declarations have type `void`.

## 4.1 Evaluation order

Operands and arguments are evaluated left to right, each exactly once. In a call `f(a, b)`, `a`
is evaluated before `b`; in `l + r`, `l` before `r`; in an assignment `xs[i] = v`, the target's
index `i` before the value `v`. `&&` and `||` evaluate their right side only when needed.

```tin
fn say(s: string, v: int): int {
  print(s)
  v
}
fn add(a: int, b: int): int => a + b
fn main() {
  let r = add(say("first", 1), say("second", 2))
  let skipped = false && say("never", 1) == 1
  print("{r} {skipped}")
}
```

## 4.2 Blocks and variables

A block `{ ... }` is a sequence of statements; its value is the value of its last statement
when that statement is an expression, and `void` otherwise. A block opens a scope.

`let name = e` binds an immutable name; `var name = e` a variable that may be assigned and
changed in place. Both must be initialised; the type may be written (`let x: float = 1`).
`let (a, b) = pair` binds the items of a tuple. A later `let` or `var` of the same name in the
same or an inner scope *shadows* the earlier one; the earlier binding is unchanged.

Binding a `void` expression (an `if` without `else`, a loop, a call of a function returning
nothing) is an error.

```tin
fn main() {
  let x = 1
  let x = "now a string"
  var n = 1
  {
    var n = 2
    n += 1
  }
  let area = {
    let w = 3
    let h = 4
    w * h
  }
  print("{x} {n} {area}")
}
```

```tin-error
// error: 'x' is immutable
fn main() {
  let x = 1
  x = 2
}
```

```tin-error
// error: would have no value
fn main() {
  let x = if true { 1 }
}
```

## 4.3 Assignment

```ebnf
target ::= ident | target "." fieldName | target "[" expr "]"
```

An assignment `target = e` (and `+=` `-=` `*=` `/=`) changes a `var`, a field or element
reachable from a `var` or an `inout` parameter, or an entry of a map (`m[k] = v` inserts or
replaces). Changing anything rooted in a `let` is an error. An assignment is a statement, not an
expression; it may also be the body of a `match` arm.

```tin
type P = { x: int, tags: string[] }
fn main() {
  var p = P { x: 1, tags: [] }
  p.x += 1
  p.tags.push("a")
  var m = mapOf([("a", 1)])
  m["b"] = 2
  var xs = [1, 2]
  xs[0] = 5
  print("{p} {m} {xs}")
}
```

```tin-error
// error: 'p' is immutable
type P = { x: int }
fn main() {
  let p = P { x: 1 }
  p.x = 2
}
```

## 4.4 Operators

The precedence table is in [2.7](02-grammar.md#27-expressions); operand types are in
[chapter 3](03-types.md). Prefix `-` negates a number, unit or `i64`; `!` negates a `bool`; `&`
marks an `inout` argument ([chapter 6](06-values.md)). `await` and `spawn` are in
[chapter 10](10-concurrency.md).

`x |> f(a, b)` is `f(x, a, b)`; `x |> f` is `f(x)`. The right side is a call or a function value.

```tin
fn add(a: int, b: int): int => a + b
fn double(n: int): int => n * 2
fn main() {
  print(10 |> add(5) |> double)
}
```

## 4.5 Calls, fields and methods

`f(args)` calls a function or a function value. Arguments go in order; a call to a named function may name
the parameter a value fills, `area(3, scale: 2.0)`, and leave out any parameter that has a default
([5.2](05-declarations.md#52-functions)). A name skips forward to its parameter, filling the ones between with
their defaults; it never reorders: each named value comes in the declared order, after every value without a
name. A function value, an agent, a variant and a type take their values in order, without names. `x.name` reads a field of a record or variant, an item of a tuple
(`t.0`), or a built-in property (`xs.len`, `s.len`, and `.len` of a `Bytes`, `Map` or `Set`). `x.name(args)` calls `name` with `x` as the first argument:
a method `fn T.name(x: T, ...)` of `x`'s type ([chapter 5](05-declarations.md)), or any function whose
first parameter takes `x` (`xs.map(f)` is `map(xs, f)`; [13.1](13-std.md#131-method-calls)).

`a[i]` indexes an array (an `int`, panics out of range) or a map (panics on a missing key). A
string cannot be indexed and has no slice syntax; use its methods ([chapter 13](13-std.md)).

## 4.6 Lambdas

`(x: int, y: int) => x + y`, `(x) => x * 2` and `x => x * 2` are function values. A parameter's
type may be left out where the expected type gives it (an argument to `map`, a `let` with a
function type); otherwise it is an error. The body is an expression, often a block; its value is
the lambda's result. `return` is allowed only in a lambda whose return type is written, so a
lambda normally ends with its value.

A lambda captures the variables it uses *by value*, at the moment it is created. Capturing a
`var` is an error, because a later change would not be seen: bind the current value with `let`
first.

```tin
fn main() {
  let base = 10
  let add = (x: int) => x + base
  let xs = [1, 2, 3].map(x => x * 2).filter(x => x > 2)
  print("{add(1)} {xs}")
}
```

```tin-error
// error: closures capture by value, and 'n' is a `var`
fn main() {
  var n = 0
  let f = () => n + 1
}
```

## 4.7 Conditionals

`if c { a } else { b }` evaluates `c` (a `bool`; there is no truthiness) and then one branch.
With an `else`, its value is the branch's value, and both branches must have the same type; a
branch that ends in `return`, `break`, `continue` or a panic fits any type. `else if` chains.
There is no ternary operator.

```tin-error
// error: branches have different types: int and string
fn main() {
  let x = if true { 1 } else { "a" }
}
```

## 4.8 Match

`match s { pattern => value, ... }` evaluates `s` once, then the first arm whose pattern matches
(and whose `if` guard, when present, is true). Arms are separated by commas or line breaks. Every
arm's value has the same type.

| Pattern | Matches |
|---|---|
| `_` | anything |
| `name` (lowercase) | anything, binding it to `name` |
| `3`, `-1`, `'a'`, `"text"`, `true` | that literal |
| `(p, q)` | a tuple whose items match |
| `Variant`, `Variant(p, q)`, `Variant { field: p, other }` | that variant, with its fields matching |
| `p \| q` | either; both sides bind the same names |

A match must be *exhaustive*: on a sum type every variant must be covered (or a `_` / binding arm
given), on `bool` both values, and on `int`, `char` and `string` a catch-all arm is required. A
guarded arm does not count toward exhaustiveness.

```tin
type Shape = Circle { r: float } | Square(float) | Dot
fn describe(s: Shape, n: int): string {
  let size = match n {
    0 => "none"
    1 | 2 => "few"
    k if k < 0 => "negative"
    _ => "many"
  }
  let kind = match s {
    Circle { r } if r > 10.0 => "big circle"
    Circle { r } => "circle {r}"
    Square(side) => "square {side}"
    Dot => "dot"
  }
  "{size} {kind}"
}
fn main() { print(describe(Square(2.0), 2)) }
```

```tin-error
// error: match is not exhaustive: missing Blue
type C = Red | Green | Blue
fn main() {
  let n = match Red { Red => 1, Green => 2 }
}
```

```tin-error
// error: match on int needs a catch-all arm
fn main() {
  let s = match 5 { 0 => "zero", 1 => "one" }
}
```

## 4.9 Error propagation: `?`

`e?` on a `Result<T, E>` gives the `T` of an `Ok`, or returns the `Err` from the enclosing function,
which must return a `Result` with the same error type. On an `Option<T>` it gives the `T` of a
`Some`, or returns `None` from a function that returns an `Option`. Anything the enclosing blocks
own is freed on the way out. See [3.11](03-types.md#311-option-and-result).

## 4.10 Loops

| Form | Runs |
|---|---|
| `while c { ... }` | while `c` is true |
| `loop { ... }` | until a `break` or `return` |
| `for i in a..b { ... }` | `i` = `a`, `a+1`, ..., `b-1` (`int`; nothing when `a >= b`) |
| `for x in xs { ... }` | each element of an array, or each value of a `Set` |
| `for i, x in xs { ... }` | each index and element of an array |
| `for k in m { ... }`, `for k, v in m { ... }` | each key (and value) of a `Map`, in insertion order |
| `for (a, b) in pairs { ... }` | each tuple, with its items bound |

A range's bounds are evaluated once; a range is only written in a `for`. `break` leaves the
innermost loop and `continue` starts its next iteration; outside a loop either is an error.
Loops have type `void`; `break` carries no value. The loop variable is a fresh immutable binding in
each iteration (it borrows the element). A string is not iterable; use `s.chars()`.

```tin
fn main() {
  var total = 0
  for i in 0..10 {
    if i % 2 == 0 { continue }
    if i > 7 { break }
    total += i
  }
  for i, w in ["a", "b"] { print("{i}={w}") }
  for (n, name) in [(1, "one"), (2, "two")] { print("{n}:{name}") }
  var k = 0
  while k < 3 { k += 1 }
  print("{total} {k}")
}
```

```tin-error
// error: cannot iterate over string
fn main() {
  for c in "abc" { print(c) }
}
```

## 4.11 Return

`return e` leaves the function with the value `e`; `return` alone leaves a function that returns
`void`. The value of `return` must start on the same line. A function with a declared return type
and a block body must produce a value on every path: either its last expression or a `return`.

```tin-error
// error: 'f' must return int, but its body ends without a value
fn f(x: int): int {
  if x > 0 { return 1 }
}
fn main() {}
```
