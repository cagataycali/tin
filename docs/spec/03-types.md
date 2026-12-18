# 3. Types

Tin is statically typed. Every expression has one type, known at compile time; there are no
implicit conversions between types, with the single exception of integer literals
([3.2](#32-numbers)). Local types are inferred; function parameters, record fields and the
return type of a function with a block body are written.

## 3.1 The built-in types

| Type | Values |
|---|---|
| `int` | 32-bit signed integers, −2147483648 to 2147483647 |
| `i64` | 64-bit signed integers |
| `float` | IEEE 754 binary64 |
| `bool` | `true`, `false` |
| `char` | one Unicode scalar value |
| `string` | immutable UTF-8 text |
| `void` | no value; only as a return type (`void` is not an expression) |
| `Duration` | a length of time (`250ms`) |
| `Frequency` | a rate (`135Hz`) |
| `Angle` | an angle (`30deg`) |
| `T[]` | a growable array of `T` |
| `(A, B, ...)` | a tuple of two or more items |
| `(A, B) => C` | a function value |
| `Option<T>` | `Some(T)` or `None` |
| `Result<T, E>` | `Ok(T)` or `Err(E)` |
| `Map<K, V>` | an insertion-ordered hash map |
| `Set<T>` | distinct values in insertion order |
| `Task<T>` | a running task that will produce a `T` ([chapter 10](10-concurrency.md)) |
| `Agent` | an agent value ([chapter 7](07-agents.md)) |

`Option`, `Result`, `Map`, `Set` and many library types (`Json`, `Bytes`, `Image`, `Audio`,
`Request`, `Response`, ...) are declared in the prelude ([chapter 13](13-std.md)) with the same
`type` syntax a program uses. A program may not redeclare a prelude name.

## 3.2 Numbers

`int`, `i64` and `float` never convert implicitly. `float(x)`, `int(x)` and `i64(x)` convert;
`int` of a float truncates toward zero and panics for NaN or a value outside `int`'s range; `int`
of an `i64` panics if the value does not fit.

An integer literal takes the type its context expects: `let x: float = 1` and `2.0 * 3` are
floats, `let n: i64 = 5` is an `i64`. Without such a context it is an `int`. The smallest `int` and
`i64` are written as literals too: `-2147483648`, `-9223372036854775808`.

A float prints so that it reads back as a float: the shortest digits that give the same value, a
whole number with `.0` (`3.0`, `1000000000000000.0`), and from `1e16`, where a float no longer holds
every whole number, in exponent form (`1e+16`, `1.2345678901234568e+20`). `NaN`, `inf` and `-inf`
print as such. Every host prints the same text.

```tin
fn main() {
  let x: float = 1
  let y = 2.0 * 3
  let n = 7
  let half = float(n) / 2
  let big: i64 = 5
  print("{x} {y} {half} {int(half)} {big + 1} {7 / 2} {7 % 2}")
}
```

```tin-error
// error: '*' needs both sides to have the same type, found int and float
fn main() {
  let n = 7
  let y = n * 1.5
}
```

```tin-error
// error: expected int, found i64
fn main() {
  let b: i64 = 5
  let d: int = b + 1
}
```

Integer `+`, `-` and `*` are checked: an overflow between constants is a compile error and at run
time a panic. `/` on integers truncates toward zero and dividing by zero panics; `%` is defined on
integers only. Wrapping arithmetic is spelled out: `x.wrapAdd(y)`, `x.wrapSub(y)`,
`x.wrapMul(y)`, `x.rotl(n)`, `x.rotr(n)`, `x.shl(n)`, `x.shr(n)`, `x.ushr(n)`. Float arithmetic
follows IEEE 754 (`1.0 / 0.0` is infinity).

```tin-error
// error: integer overflow
fn main() {
  let x = 2147483647 + 1
}
```

```tin-error
// error: '%' is not defined for float
fn main() {
  let x = 3 % 2.0
}
```

## 3.3 Unit types

`Duration`, `Frequency` and `Angle` are numbers with a unit in their type. The rules:

| Expression | Type |
|---|---|
| `Duration ± Duration` | `Duration` |
| `Duration * number`, `number * Duration`, `Duration / number` | `Duration` |
| `Duration / Duration` | `float` (how many fit) |
| `number / Duration` | `Frequency` |
| `number / Frequency` | `Duration` (the period) |
| `Frequency * Duration` | `float` (how many ticks) |
| `Angle ± Angle`, `Angle * number`, `number * Angle` | `Angle` |
| `Duration + number` | error |

A unit value compares with `==` `<` ... against the same unit. A unit value is shown in a
readable unit (`1.75s`, `135Hz`). `Angle` has methods `sin()`, `cos()`, `deg()`, `rad()`,
`wrap()` and `clamp(lo, hi)`; the free functions `sin` and `cos` take a `float`.

```tin
fn main() {
  let step: Duration = 250ms * 2
  let fits: float = 1s / 250ms
  let rate: Frequency = 1 / 20ms
  let period: Duration = 1 / 135Hz
  let ticks: float = 10Hz * 2s
  let turn: Angle = 30deg * 2
  print("{step} {fits} {rate} {period} {ticks} {turn.deg()} {turn.sin():.3}")
}
```

```tin-error
// error: '+' cannot combine Duration and int
fn main() {
  let x = 250ms + 1
}
```

## 3.4 Text

A `string` is immutable UTF-8. `+` joins two strings (and nothing else: `"x" + 1` is an error;
use `str(1)` or interpolation). `len` and positions count bytes; `s.chars()` gives a `char[]`.
Strings compare with `==` and order with `<` byte by byte.

A `char` is not a number and not a string: `int(c)` is its code point, `char(n)` the reverse
(panics for a non-character), `str(c)` text.

```tin-error
// error: '+' joins two strings, found string and int
fn main() {
  let s = "x" + 1
}
```

## 3.5 Arrays, tuples, maps and sets

`T[]` is a growable array. `[]` alone needs an expected type. `a[i]` panics when `i` is out of
range. A tuple `(A, B, ...)` has two or more items, read as `t.0`, `t.1`, ... or bound with
`let (a, b) = t`. A one-item `(x)` is just `x`; there is no empty tuple value (`void` is the
type of no value).

`Map<K, V>` is built with `newMap()` or `mapOf(pairs)`; `m[k]` panics when `k` is missing and
`m.get(k)` gives an `Option<V>`. `Set<T>` is built with `newSet()` or `setOf(xs)`. Both count their
entries with `.len`, as arrays and strings do.

```tin
fn main() {
  let xs: int[] = []
  let t: (int, string) = (1, "one")
  let (n, word) = t
  var m = mapOf([("a", 1), ("b", 2)])
  m["c"] = 3
  let s = setOf([1, 2, 2])
  print("{xs} {t.1} {n} {word} {m["c"]} {m.get("z")} {s.has(2)}")
}
```

```tin-error
// error: cannot tell the element type of `[]` here
fn main() {
  let ys = []
}
```

## 3.6 Records and sum types

```tin
/// A record: named fields, all required.
type Point = { x: float, y: float }

/// A sum type: one of its variants. A variant may have named fields, positional fields, or none.
type Shape = Circle { center: Point, r: float } | Rect(Point, Point) | Empty

/// Types may be recursive and generic.
type Tree<T> = Leaf | Node { left: Tree<T>, value: T, right: Tree<T> }

fn main() {
  let p = Point { x: 1.0, y: 2.0 }
  let x = 3.0
  let q = Point { x, y: 0.0 }       // { x } is { x: x }
  let shapes = [Circle { center: p, r: 1.0 }, Rect(p, q), Empty]
  let t: Tree<int> = Node { left: Leaf, value: 1, right: Leaf }
  print("{shapes.len} {t}")
}
```

A record value names its type and gives every field; a missing or unknown field is an error.
There are no default field values. Variants are values in their own right (`Empty`, `Rect(p, q)`)
and are not qualified by the type's name: `Color.Red` is an error. A variant name is defined once in a program, across all its types: two types may not both have a
`Red`. A generic variant with nothing that fixes its type parameters (`Leaf` of a `Tree<T>`) needs
the expected type written: `let t: Tree<int> = Leaf`. Every variant name, like every type name, starts with an
uppercase letter.

```tin-error
// error: missing field 'x' in P
type P = { x: int }
fn main() {
  let p = P { }
}
```

## 3.7 Equality and order

`==` and `!=` are defined on every type except function types and agents: on numbers, units,
`bool`, `char` and strings by value, and on arrays, tuples, records and sum types structurally
(equal when their parts are equal). Two maps or sets are equal when they hold the same entries,
in any order. `fn T.equals(a: T, b: T): bool` replaces the structural equality of `T` (trait `Eq`).

`<`, `>`, `<=`, `>=` are defined on numbers, units, `char` and strings, and on any type with a
`compare` method (trait `Ord`); `bool` has no order.

```tin-error
// error: '==' is not defined for (int) => int
fn main() {
  let f = (x: int) => x + 1
  print(f == f)
}
```

## 3.8 Generics

Functions and types take type parameters: `fn first<T>(xs: T[]): T`, `type Box<T> = { v: T }`.
Type arguments are inferred from the arguments and the expected type; they are never written at a
call. A generic function is checked for each set of type arguments it is used with
(monomorphisation), so an operation the type does not support is reported at the use.

A parameter may carry trait bounds, `<T: Show + Ord>`; a call whose argument type lacks a method
of the trait is an error at the call. A type's own parameters take no bounds.

```tin
type Box<T> = { v: T }
fn wrap<T>(v: T): Box<T> => Box { v }
fn biggest<T: Ord>(xs: T[]): T {
  var best = xs[0]
  for x in xs { if x > best { best = x } }
  best
}
fn main() {
  let b: Box<string> = wrap("s")
  print("{b.v} {biggest([3, 9, 2])} {biggest(["b", "a"])}")
}
```

A generic function used as a value, with nothing to infer its type parameters from, is an error.

## 3.9 Traits

A trait names a set of methods over `Self`:

```tin
trait Named { fn name(x: Self): string }
type Dog = { called: string }
fn Dog.name(d: Dog): string => d.called
fn greet<T: Named>(t: T): string => "hello, {t.name()}"
fn main() { print(greet(Dog { called: "Rex" })) }
```

A type satisfies a trait when a method of each name and signature exists for it; there is no
`impl` declaration. The prelude declares three traits the language itself uses:

| Trait | Method | Gives |
|---|---|---|
| `Ord` | `compare(a: Self, b: Self): int` | `<` `>` `<=` `>=`, `sort`, `min`, `max` |
| `Show` | `show(x: Self): string` | how `print` and `{x}` show the value (every type has a derived one) |
| `Eq` | `equals(a: Self, b: Self): bool` | `==` and `!=` (every comparable type has a derived one) |

```tin-error
// error: Q does not satisfy Named: it has no method 'name'
trait Named { fn name(x: Self): string }
type Q = { x: int }
fn say<T: Named>(t: T): string => t.name()
fn main() { print(say(Q { x: 1 })) }
```

## 3.10 Function types

`(A, B) => C` is the type of a function value: a lambda, or a named function used as a value. A
function that returns nothing has type `(A) => void`. Function values are immutable and
captured variables are copied into them ([chapter 6](06-values.md)).

```tin
fn twice(f: (int) => int, x: int): int => f(f(x))
fn inc(x: int): int => x + 1
fn main() {
  let double: (int) => int = (x) => x * 2
  print("{twice(double, 3)} {twice(inc, 3)} {twice(x => x - 1, 3)}")
}
```

## 3.11 Option and Result

`Option<T>` and `Result<T, E>` are ordinary sum types of the prelude with language support in one
place: the postfix `?` ([4.9](04-expressions.md)). `o.or(x)` is the fallback for both. In a
function that returns `Result<_, E>`, `r?` gives the `Ok` value or returns the `Err`; in one that
returns `Option<_>`, `o?` gives the `Some` value or returns `None`. Using `?` on a `Result` in a
function that returns `Option` (or the other way round), or in a function that returns neither,
is an error.

```tin
fn half(n: int): Result<int, string> {
  if n % 2 != 0 { return Err("{n} is odd") }
  Ok(n / 2)
}
fn quarter(n: int): Result<int, string> {
  let h = half(n)?
  half(h)
}
fn main() {
  print("{quarter(8)} {quarter(6)} {half(3).or(0)}")
}
```

```tin-error
// error: `?` on a Result needs a function that returns Result
fn f(): Option<int> {
  let r: Result<int, string> = Err("no")
  let v = r?
  Some(v)
}
fn main() { print(f()) }
```
