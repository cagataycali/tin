# 6. Values and memory

Tin has *mutable value semantics*: every variable holds its own value, and no two variables
ever share mutable state. There are no references, no pointers, no `null`, no garbage collector
and no borrow annotations. This chapter gives the observable rules; how the reference compiler
implements them is in `DESIGN.md` (ownership with copy-on-share; deterministic frees).

## 6.1 Copies

Assigning a value, passing it, storing it in a record, array or map, capturing it in a lambda or
returning it gives the receiver a value that later changes to the original cannot reach, and
vice versa. This holds for every type: numbers, strings, arrays, maps, sets, records and sum
types alike.

```tin
fn withZero(xs: int[]): int[] {
  var copy = xs
  copy.push(0)
  copy
}
fn main() {
  var a = [1, 2]
  let b = a
  a.push(3)
  var grid = [[1]]
  var row = grid[0]
  row.push(2)
  print("{a} {b} {withZero(b)} {b} {grid} {row}")
}
```

prints `[1, 2, 3] [1, 2] [1, 2, 0] [1, 2] [[1]] [1, 2]`.

Equality (`==`) is therefore always equality of values ([3.7](03-types.md#37-equality-and-order));
there is no identity to compare.

## 6.2 `let`, `var` and parameters

A `let` binding and a parameter are read-only: neither the name nor anything reachable from it
can be changed. A `var` can be reassigned and changed in place (`v.push(x)`, `v.f = y`,
`v[i] = z`). The item of a `for` loop is a read-only view of the element.

## 6.3 `inout`

An `inout` parameter lets a function change a variable of its caller in place:

- the parameter's type is written `inout T` (`fn add(xs: inout int[], x: int)`);
- `T` must be an array or a record type (a `Map` and a `Set` included). A number, `bool`, `char`,
  string, function or sum type cannot be `inout`; return the new value instead;
- at the call, the argument is a `var`, an `inout` parameter, or a field or element path rooted in
  one, and is marked with `&`: `add(&xs, 1)`, `add(&p.items, 1)`, `add(&rows[0], 1)`. A method call
  on such a root needs no mark: `xs.push(1)`;
- the callee may change the value or replace it outright (`xs = [0]`); either way the caller's
  variable holds the result after the call;
- an `inout` argument is exclusive: the same variable cannot be passed `inout` twice, or `inout`
  and also as another argument, in one call. A scalar computed from it first (`xs.len`) is fine.

```tin
type Bag = { items: string[] }
fn addTwice(xs: inout string[], s: string) {
  xs.push(s)
  xs.push(s)
}
fn reset(xs: inout string[]) { xs = ["fresh"] }
fn main() {
  var bag = Bag { items: [] }
  addTwice(&bag.items, "a")
  var rows = [["x"], ["y"]]
  reset(&rows[1])
  print("{bag} {rows}")
}
```

```tin-error
// error: mark it at the call: &a
fn push0(xs: inout int[]) { xs.push(0) }
fn main() {
  var a = [1]
  push0(a)
}
```

```tin-error
// error: only arrays and structs can be `inout`
fn bump(n: inout int) { n += 1 }
fn main() {}
```

```tin-error
// error: is passed `inout` and also as another argument
fn f(xs: inout int[], ys: int[]) {}
fn main() {
  var a = [1]
  f(&a, a)
}
```

`&` is only an argument mark: `&int` is not a type, and `&x` outside a call argument is an error.

## 6.4 Closures

A lambda captures by value when it is created, and is itself immutable; copies of a function
value share its (immutable) environment. A lambda may not capture a `var`
([4.6](04-expressions.md#46-lambdas)), so nothing a lambda sees can change after it is made.

## 6.5 Lifetime

A value lives as long as the variable, field or element that holds it, and is freed
deterministically when its owner goes out of scope, is reassigned, or is replaced; leaving a
block early (`return`, `break`, `continue`, `?`) frees what the block owned. There are no pauses
for collection, so a control loop that makes a value each tick runs in constant memory.

Running out of memory panics with `out of memory`. A Tin program cannot observe a dangling value,
a use after free or a data race: there is no syntax that could create one.

## 6.6 Resources

`resource type Name = { fields }` declares a value with identity: a robot, a connection, a stream. A copy of a
resource is the same resource, so a change made through any holder (a `let`, a parameter, a closure, a task, a
field) is seen by all of them, and `let` fixes only which resource a name holds. The last holder frees it, with
what its fields own, at the point it lets go, as for any value.

What is read out of a resource is a copy, because another holder may change the resource meanwhile; a loop or
`match` over a part of one takes a copy too. A resource cannot be compared with `==`, cannot cross the agent
boundary (a model would get a different thing with the same fields), and cannot be replaced through an `inout`
parameter: its fields change instead. Only a struct can be a resource. `Robot<R>` and `Stream<T>` are resources
of the standard library.

```tin
resource type Counter = { n: int }
fn bump(c: Counter) { c.n += 1 }
fn main() {
  let a = Counter { n: 0 }
  let b = a
  bump(b)
  print(a.n)
}
```
