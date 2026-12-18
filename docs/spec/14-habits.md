# 14. Appendix: spellings from other languages

The parser recognises spellings that other languages use and refuses them with Tin's spelling,
usually with a fix (`tin fix` applies it). None of these words is reserved: each is an ordinary
identifier everywhere else (a variable may be called `record` or `new`). This appendix lists every
such spelling the reference parser answers; `tests/spec.test.ts` fails if the parser learns one
that is not here.

## 14.1 Declarations

| Written | Tin | Fix |
|---|---|---|
| `func f`, `function f`, `def f`, `fun f` | `fn f` | yes |
| `const N = 1` (top level or in a block) | `let N = 1` | yes |
| `interface Named { ... }`, `protocol Named { ... }` | `trait Named { fn name(x: Self): string }` | yes, unless the name is the standard library's |
| `struct P { ... }`, `class P { ... }`, `record P { ... }` | `type P = { x: int }` (a `class` also hears that methods are `fn P.name(p: P)`) | yes |
| `type P { ... }` | `type P = { ... }` | yes |
| `enum C { ... }` | a sum type, `type C = Red \| Green` | no |
| `impl P { ... }` | a method is `fn P.area(p: P): float` | no |
| `pub fn`, `export fn` (before any declaration keyword) | nothing: every top-level name is visible to importers | yes |
| `fn f() -> int`, `fn f(): int -> ...` | `fn f(): int`, `fn f(): int => ...` | yes |
| `fn` inside a block | a lambda: `let f = (x: int) => x + 1` | no |
| `var` at the top level | `let` (top-level values are constants) | no |

## 14.2 Types

| Written | Tin | Fix |
|---|---|---|
| `fn(int) -> int`, `fn(int): int` as a type | `(int) => int` | yes |
| `(int) -> int` | `(int) => int` | yes |
| `[int]` | `int[]` | yes |
| `agent` as a type | `Agent` | yes |

## 14.3 Statements and expressions

| Written | Tin | Fix |
|---|---|---|
| `let mut x = 1` | `var x = 1` | yes |
| `x := 1` | `let x = 1`, or `x = 1` when this block declares `x` | yes; none when only an outer block does |
| `a and b`, `a or b` | `a && b`, `a \|\| b` | yes |
| `not x` | `!x` (recognised where the parser then expects a fixed token, e.g. `while not done {`; after `if` the error is the generic one) | yes |
| `elif`, `elsif` | `else if` | yes |
| `assert x`, `print x`, `eprint x`, `write x`, `sleep x`, `panic x`, `exit x` | the call: `assert(x)`, `print(x)`, ... | yes, when `x` runs to the end of the line |
| `x++`, `x--` | `x += 1`, `x -= 1` | yes |
| `a === b`, `a !== b` | `==`, `!=` (they compare values; there is no identity) | yes |
| `a ** b` | `pow(a, b)` | no |
| `o ?? x`, `o ?: x` | `o.or(x)` | yes, when the right side is simple |
| `c ? a : b` | `if c { a } else { b }` | no |
| `a if c else b` | `if c { a } else { b }` | no |
| `new P { ... }` | `P { ... }` | yes |
| `{ x: 1 }` with no type name | `P { x: 1 }` | no |
| `{"a": 1}` | `mapOf([("a", 1)])` | yes |
| `[x; n]` | `filled(n, x)` | yes |
| `xs[1:3]` | `xs.slice(1, 3)` | no |
| `for (i = 0; i < n; i++)` | `for i in 0..n` | yes, for that shape |
| `f"{x}"` | `"{x}"` (every string interpolates) | yes |
| `x -> e` in a match arm | `x => e` | yes |
| `fn(x: int) => ...` as a value | `(x: int) => ...` | no |

## 14.4 Examples

```tin-error
// error: Tin declares a function with `fn`, not `func`
func add(a: int, b: int): int => a + b
fn main() {}
```

```tin-error
// error: Tin declares a record type as `type P = { x: int }`, not `struct P { ... }`
struct P { x: int }
fn main() {}
```

```tin-error
// error: Tin writes an enum as a sum type
enum Color { Red, Green }
fn main() {}
```

```tin-error
// error: Tin has no `pub`
pub fn f() {}
fn main() {}
```

```tin-error
// error: Tin writes a variable that can change as `var`, not `let mut`
fn main() { let mut x = 1 }
```

```tin-error
// error: Tin writes elif as `else if`
fn main() {
  if true { print("a") } elif false { print("b") }
}
```

```tin-error
// error: Tin has no `??`: the fallback for an Option is `o.or(x)`
fn main() {
  let o: Option<int> = None
  let x = o ?? 1
}
```

```tin-error
// error: Tin has no `c ? a : b`
fn main() { let x = true ? 1 : 2 }
```

```tin-error
// error: every Tin string interpolates
fn main() {
  let n = 1
  print(f"{n}")
}
```

```tin-error
// error: Tin writes not as !
fn main() {
  let done = false
  while not done { print("working") }
}
```
