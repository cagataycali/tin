# 5. Declarations

A program is a sequence of top-level declarations ([2.1](02-grammar.md#21-programs-and-declarations)).
Their order does not matter: a function may use a function, type or constant declared after
it, and declarations may be mutually recursive. Every top-level name is defined once; there is no
overloading.

## 5.1 The program and `main`

A program starts at `fn main()`, which takes no parameters and returns nothing. A library (a
file only imported by others, or compiled for `tin test`) needs no `main`. Command-line
arguments, the environment and the exit status are reached through library functions
([chapter 13](13-std.md)), not through `main`'s signature.

```tin-error
// error: `main` takes no parameters
fn main(args: string[]) {}
```

```tin-error
// error: 'f' is already defined
fn f(x: int): int => 1
fn f(x: string): int => 2
fn main() {}
```

## 5.2 Functions

```tin
/// Doc comments document the declaration that follows.
fn area(w: float, h: float): float {
  w * h
}
fn square(x: float): float => x * x          // an arrow body: one expression
fn twice(x: float) => x * 2.0                // an arrow body may leave out its return type
fn log(msg: string) { print("[log] {msg}") } // a block body with no type returns nothing
fn main() {
  log("{area(2.0, 3.0)} {square(3.0)} {twice(1.5)}")
}
```

Every parameter has a type. The return type comes after `:`. With a block body, a missing return
type means `void` and the block's last value is discarded; with an arrow body, a missing return
type is inferred from the expression. Recursion is allowed.

A parameter is immutable inside the function and is *borrowed* from the caller (no copy).
`inout` parameters may be changed ([chapter 6](06-values.md)).

A parameter may have a default, `size: int = 3`, which a call that leaves it out passes. A default is a
constant: a literal, `[]`, a variant, or a struct of those; every parameter after one with a default has one
too. A tool's parameters take none (the model gives every one), and an `inout` parameter takes none.

```tin
fn area(w: int, h: int = 1, scale: float = 1.0, label: string = "box"): string => "{label} {float(w * h) * scale}"
fn main() {
  print(area(3))               // box 3.0
  print(area(3, scale: 2.0))   // box 6.0: h is 1
  print(area(w: 2, label: "two"))
}
```

```tin-error
// error: 'f' has no parameter 'c'
fn f(a: int, b: int = 2): int => a + b
fn main() { print(f(1, c: 3)) }
```

```tin-error
// error: a default is a constant: a literal, [], a variant, or a struct of those
fn f(a: int, b: int = a + 1): int => a + b
fn main() { print(f(1)) }
```

Generic functions and bounds are in [3.8](03-types.md#38-generics); tool functions and `guarded`
in [chapter 7](07-agents.md); `extern fn` in [chapter 11](11-modules.md).

A program may declare a function with the name of a prelude function; in the file that declares it, the
program's function is then the one called. (The reference compiler treats `print` specially: a program's own
`fn print` is accepted, but `print(...)` still reaches the built-in. Do not rely on either.)

**Plain names across files.** A function of another file or package never replaces a library function. Where a
name the library has is declared in another file, a call (or the name used as a value) means:

- the one function that takes that many arguments, when only one of the two does;
- otherwise nothing: it is a compile error. Import the file with a name (`import "./x.tin" as x`, then
  `x.max(a, b)`), or rename the function.

A function of the main file never reaches into the files it imports: their calls, and uses of the name as a value,
mean the library's, whatever the number of arguments, and nothing reports it. The same
holds for the functions built into the compiler (`exit`, `fromJson`, `embed`, ...). The calls the compiler writes
itself (for example for agent options) always mean the library's.

**Method calls on a name the library also has.** What the library does for `x.f()`, by its own method or function or by
deriving it (`show`, `equals`), can be replaced only from the same file, by a function that is not generic and takes
`x` and those arguments. So a file or package a program imports never changes what another file's calls mean, and the
program never changes a dependency's. Operators, `{x}`, `m[k]` and `for` over a library type follow the same rule; the
interpolation, `==` and hashing of a library type always use the library's. Where the library has nothing of that name,
`x.f()` is the program's function from any file, within the two rules below. Safety rules (capabilities, approval,
taint) judge the function that is really called.

**Methods across files.** `fn Name.m` is written in the file that declares `Name`, whatever `Name` is: a type, an
agent or voice agent, a robot, the server, a trait, a constant or a variant. Another file's `fn User.isAdmin`, or its
`fn Helper.ask` for your agent, is a compile error. Under a module's name (`k.m`, for `import "./k.tin" as k`) only
that module declares, and inside a module a bare `Helper.ask` is its own `Helper`'s: another file's function of that
name is refused there. The standard library's values (`None`, `PI`) take no methods of a program's.

A method on a library type may be written in any file, but where it comes from another file than the call and a
function of the program named `f`, from yet another file than the method, also takes `x`, `x.f()` is a compile error:
it names both, and each can be called by its full name (`f(x)`, `string.f(x)`). The same holds for a type's own method
and such a function.

```tin
fn trim(s: string): string => "mine"          // this file only: " a ".trim() here
fn upper<T>(x: T): string => "never used"     // generic: "a".upper() stays the library's
fn count(a: int): int => a + 100              // takes an int: [1, 2].count(f) stays the library's
fn main() {
  print(" a ".trim())
  print("a".upper())
  print([1, 2, 3].count((x) => x > 1))
  print(count(1))
}
```

## 5.3 Methods

`fn T.name(x: T, ...)` declares a method of `T`: it is called as `v.name(...)` on a value `v` of
type `T`, which becomes the first argument. `T` may be a program type declared in the same file, a prelude type or
a built-in type (`int`, `string`, ...). (Any function can also be called in method form on its first argument: [13.1](13-std.md#131-method-calls).) There are no classes, `impl` blocks or `self`; a method is a function
with a dotted name, and may also be called by that name: `T.name(v)`.

A method whose first parameter is `inout` changes its receiver; it may be called only on a `var`
(or an `inout` parameter), and needs no `&` at the call.

```tin
type Counter = { n: int }
fn Counter.bump(c: inout Counter) { c.n += 1 }
fn Counter.show(c: Counter): string => "Counter({c.n})"
fn int.double(n: int): int => n * 2
fn main() {
  var c = Counter { n: 0 }
  c.bump()
  c.bump()
  print("{c} {3.double()}")
}
```

```tin-error
// error: 'p' is immutable
type P = { x: int }
fn P.bump(p: inout P) { p.x += 1 }
fn main() {
  let p = P { x: 1 }
  p.bump()
}
```

## 5.4 Types and traits

`type Name = { fields }` declares a record, `type Name = A | B { ... } | C(T)` a sum type
([3.6](03-types.md#36-records-and-sum-types)); `trait Name { fn m(x: Self): T }` a trait
([3.9](03-types.md#39-traits)). Each field and variant may carry a doc comment; on a type an
agent replies with or a tool takes, those comments become the schema descriptions a model reads.
A program may not redeclare a type or trait of the prelude.

```tin-error
// error: is already defined by the standard library
type Option = A
fn main() {}
```

## 5.5 Constants

A top-level `let NAME = literal` declares a constant. The value must be a literal: a number,
duration, frequency, angle, string or `bool` (a negative number included). Top-level `var` is an
error. Constants have no initialisation order to worry about.

```tin
let LIMIT = 3
let TICK = 20ms
let NAME = "tin"
fn main() { print("{NAME} {LIMIT} {TICK}") }
```

An untyped constant is checked where it is used, as its literal would be there. `let NAME: Type =
literal` gives it a type, which it has everywhere: an `i64` beyond `int`'s range, a `float` written
`3`. The value must fit the type.

```tin
let BIG: i64 = 5_000_000_000
let LOWEST: i64 = -9223372036854775808
let RATE: float = 3
fn main() { print("{BIG} {LOWEST} {RATE}") }
```

```tin-error
// error: top-level `let` must be a literal constant
let N = [1, 2]
fn main() { print(N) }
```

## 5.6 Tests

`test "name" { ... }` declares a test, run by `tin test`. The name is a plain string. `assert(c)`
and the other `assert...` functions of the prelude fail the test. `test.skip "name" { ... }` is
skipped and `test.only "name" { ... }` runs alone (with the other `only` tests). Tests are ignored
by `tin run`, and a file of tests needs no `main`.

```tin
fn add(a: int, b: int): int => a + b
test "adds" { assert(add(1, 2) == 3) }
test.skip "not yet" { assert(add(1, 1) == 3) }
```

## 5.7 Agents, servers and robots

`agent Name { ... }` and `voice agent Name { ... }` are in [chapter 7](07-agents.md); `server
Name { ... }` and `robot Name = model { ... }` in [chapter 12](12-servers-robots.md). Server and robot
names must start with an uppercase letter (agent names conventionally do); all share the one
top-level namespace.
