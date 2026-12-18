// Compile errors: the message, where it points, and the fix it offers.

import { test } from 'node:test'
import assert from 'node:assert/strict'
import { compile, CompileError } from '../src/compiler.ts'
import { main } from './helpers.ts'

function diagnose(src: string) {
  try {
    compile(src, 'test.tin')
  } catch (e) {
    if (e instanceof CompileError) return e
    throw e
  }
  assert.fail('expected a compile error, but the program compiled:\n' + src)
}

/** `rejects(name, source, /message/, 'text the error points at')` */
function rejects(name: string, src: string, message: RegExp, at?: string, note?: RegExp) {
  test(name, () => {
    const e = diagnose(src)
    assert.match(e.diagnostic.message, message)
    if (at !== undefined) {
      const lines = src.split('\n')
      const d = e.diagnostic
      const pointed = d.line === d.endLine ? lines[d.line - 1].slice(d.col - 1, d.endCol - 1) : lines[d.line - 1].slice(d.col - 1)
      assert.ok(pointed.startsWith(at), `error points at ${JSON.stringify(pointed)}, expected ${JSON.stringify(at)}\n${e.message}`)
    }
    if (note) assert.match(e.diagnostic.notes.join('\n'), note)
  })
}

/** The offered fix, applied, must make the program compile. */
function fixes(name: string, src: string, expected: string) {
  test(`fix: ${name}`, () => {
    const fix = diagnose(src).diagnostic.fix
    assert.ok(fix, 'no fix offered')
    const fixed = src.slice(0, fix.start) + fix.text + src.slice(fix.end)
    assert.equal(fixed, expected)
    compile(fixed, 'test.tin')
  })
}

// ── types ────────────────────────────────────────────────────────────────
rejects('type mismatch in let', main('let x: int = "hi"'), /expected int, found string/, '"hi"')
rejects('mixed int and float', main('let a = 1\nprint(a + 2.5)'), /needs both sides to have the same type, found int and float/, 'a + 2.5', /float\(x\)/)
rejects('wrong argument type', main('print(sq("a"))', 'fn sq(x: int): int => x * x'), /expected int, found string/, '"a"')
rejects('wrong argument count', main('print(sq(1, 2))', 'fn sq(x: int): int => x * x'), /sq takes 1 argument\(s\), found 2/, 'sq(1, 2)', /signature: sq\(x: int\)/)
rejects('wrong return type', 'fn f(): int => "s"\nfn main() {}', /expected int, found string/, '"s"')
rejects('missing return value', 'fn f(x: int): int {\n  let y = x\n}\nfn main() {}', /must return int, but its body ends without a value/)
rejects('if branches disagree', main('let x = if true { 1 } else { "a" }'), /expected int, found string|branches have different types/)
rejects('condition must be bool', main('if 1 { print(1) }'), /expected bool, found int/, '1')
rejects('void has no value', main('let x = print(1)'), /would have no value/)
rejects('unknown type with a hint', 'fn f(x: number) {}\nfn main() {}', /unknown type 'number' \(did you mean int or float\?\)/, 'number')
rejects('not callable', main('let x = 1\nx(2)'), /cannot call a value of type int/)
rejects('no such field', main('let p = P { x: 1 }\nprint(p.y)', 'type P = { x: int }'), /P has no field 'y'/, 'p.y', /fields: x/)
rejects('no such method', main('print((1).frobnicate())'), /no method 'frobnicate' for int/)
rejects('missing struct field', main('let p = P { x: 1 }', 'type P = { x: int, y: int }'), /missing field 'y' in P/)
rejects('unknown struct field', main('let p = P { x: 1, z: 2 }', 'type P = { x: int }'), /P has no field 'z'/, 'z')
// == is structural now; ordering is still undefined for structs
rejects('operator not defined', main('print(P { x: 1 } < P { x: 1 })', 'type P = { x: int }'), /'<' is not defined for P/)
rejects('index a non-array', main('let s = "abc"\nprint(s[0])'), /cannot index into string/, 's[0]', /charAt/)
rejects('empty array needs a type', main('let xs = []'), /cannot tell the element type/)

// ── names and mutability ─────────────────────────────────────────────────
rejects('unknown name with a suggestion', main('let count = 1\nprint(cuont)'), /unknown name 'cuont'/, 'cuont', /did you mean 'count'\?/)
rejects('unknown function with a suggestion', main('pritn("x")'), /unknown function 'pritn'/, 'pritn', /did you mean 'print'\?/)
rejects('null does not exist', main('let a = null'), /unknown name 'null'/, 'null', /Option<T>/)
rejects('assign to let', main('let a = 1\na = 2'), /'a' is immutable/, 'a', /var a/)
rejects('assign to a parameter', 'fn f(x: int) {\n  x = 2\n}\nfn main() {}', /'x' is immutable/)
rejects('duplicate declaration', 'fn f() {}\nfn f() {}\nfn main() {}', /'f' is already defined/)
// a program's fn may now shadow a stdlib fn; a stdlib *type* still can't be redefined
rejects('shadowing the standard library', 'type Map = { x: int }\nfn main() {}', /'Map' is already defined by the standard library/)
rejects('no main', 'fn helper() {}', /no `fn main\(\)` found/)
rejects('no main, only an agent: the note says how to deploy or run it', 'agent Hello {\n  model: "mock"\n}', /no `fn main\(\)` found/, undefined, /only has agents: `tin deploy` or `tin serve` it as is, or add  fn main\(\) \{ print\(Hello\("hi"\)\) \}  to run it/)
rejects('closures cannot capture a var', main('var n = 1\nlet f = (x: int) => x + n\nprint(f(1))'), /closures capture by value, and 'n' is a `var`/, 'n')
rejects('lambda parameter needs a type', main('let f = x => x + 1'), /cannot tell the type of 'x'/)
rejects('break outside a loop', main('break'), /`break` outside of a loop/)
rejects('intrinsics are private', main('print(__alloc(8))'), /compiler intrinsic/)

// ── match and sum types ──────────────────────────────────────────────────
const LIGHT = 'type Light = | Red | Amber | Green'
rejects('non-exhaustive match', main('print(match Red { Red => 1, Green => 2 })', LIGHT), /match is not exhaustive: missing Amber/)
rejects('match on int needs a catch-all', main('print(match 3 { 1 => "a" })'), /needs a catch-all arm/)
rejects('unknown variant in a pattern', main('print(match Red { Blue => 1, _ => 2 })', LIGHT), /Light has no variant 'Blue'/, 'Blue', /variants: Red, Amber, Green/)
rejects('unreachable arm', main('print(match Red { _ => 1, Red => 2 })', LIGHT), /can never match/)
rejects('duplicate arm', main('print(match Red { Red => 1, Red => 2, _ => 3 })', LIGHT), /Red is already handled/)
rejects('variant built the wrong way', main('let s = Circle(1.0)', 'type S = | Circle { r: float }'), /Circle is built like this: Circle \{ r: \.\.\. \}/)
rejects('generic type cannot be inferred', main('let x = None'), /cannot infer the type parameter T of Option/)
rejects('? outside a Result function', 'fn f(): int {\n  let x = parseInt("1")?\n  x\n}\nfn main() {}', /`\?` can only be used in a function that returns Option/)
rejects('? with a different error type', 'fn a(): Result<int, string> => Ok(1)\nfn b(): Result<int, int> {\n  let x = a()?\n  Ok(x)\n}\nfn main() {}', /error of type string, but this function's error type is int/)

// ── units and overflow ───────────────────────────────────────────────────
rejects('a Duration plus a bare number', main('print(250ms + 3)'), /'\+' cannot combine Duration and int/, '250ms + 3', /write 3ms or 3s/)
rejects('sleep needs a unit', main('sleep(100)'), /expected Duration, found int/, '100', /needs a unit/)
rejects('Duration times Duration', main('print(2s * 2s)'), /'\*' is not defined for two Durations/)
// 10 / 2s is now a Frequency (5Hz); subtracting is still meaningless
rejects('number minus a Duration', main('print(10 - 2s)'), /'-' cannot combine int and Duration/)
rejects('constant overflow', main('print(2147483647 + 1)'), /integer overflow: 2147483647 \+ 1 does not fit/)
rejects('literal too large', main('print(3000000000)'), /does not fit in int/)

rejects('a wrong receiver of x.f() points at it', main('print([1].join(","))'), /expected string\[\], found int\[\]/, '[1]', /parameter 'parts' of join is string\[\]/)
rejects('find is not a string method', main('print("abc".find("b"))'), /no method 'find' for string/, '"abc".find', /indexOf\(sub\)/)
rejects('a function of arrays is no method of an int', main('print(3.join(","))'), /no method 'join' for int/, '3.join', /'join' works on arrays/)
fixes('find in a string is indexOf', main('print("abc".find("b"))'), main('print("abc".indexOf("b"))'))
rejects('an unknown top-level word lists every declaration', 'whatever\nfn main() {}', /expected a declaration \(fn, tool fn, type, trait, agent, voice agent, server, robot, import, let, test\), found 'whatever'/, 'whatever')

// ── agents ───────────────────────────────────────────────────────────────
rejects('plain fn in tools', 'fn helper(): int => 1\nagent A { model: "mock", tools: [helper] }\nfn main() {}', /'helper' is a plain fn; mark it `tool fn helper`/, 'helper')
rejects('unknown tool', 'agent A { model: "mock", tools: [nothing] }\nfn main() {}', /unknown tool 'nothing'/)
rejects('unknown agent field', 'agent A { modle: "mock" }\nfn main() {}', /unknown agent field 'modle'/)
rejects('unknown agent event', 'agent A { model: "mock"\n on done() => print(1) }\nfn main() {}', /unknown agent event 'done'/, undefined, /events: text, toolCall, toolResult/)
rejects('generic tool', '/// x\ntool fn id<T>(x: T): T => x\nfn main() {}', /a tool fn cannot be generic/)
rejects('tool taking a function', '/// x\ntool fn run(f: (int) => int): int => f(1)\nfn main() {}', /cannot cross the agent boundary/)
rejects('an agent takes one prompt', 'agent A { model: "mock" }\nfn main() { A("a", "b") }', /an agent takes one argument: the prompt/)
rejects('prompt must be a string', 'agent A { model: "mock" }\nfn main() { A(42) }', /expected string, found int/)
rejects('unguarded tool reaching guarded code', '/// pay\nguarded fn pay(): string => "paid"\n/// buy\ntool fn buy(): string => pay()\nagent A { model: "mock", tools: [buy] }\nfn main() {}', /tool 'buy' can run 'pay', which is guarded/, undefined, /path: buy → pay/)

// ── syntax ───────────────────────────────────────────────────────────────
rejects('missing name after let', main('let = 5'), /expected a variable name, found '='/, '=')
rejects('uninitialised variable', main('let x: int'), /variables must be initialised/)
rejects('missing closing brace', 'fn main() {\n  print(1)\n', /missing '}'|unexpected end/)
rejects('unterminated string', main('print("abc)'), /unterminated string/)
rejects('unknown escape', main('print("a\\qb")'), /unknown escape \\q/)
rejects('two statements on one line', main('let a = 1 let b = 2'), /expected a new line or ';'/, 'let')
rejects('parameter without a type', 'fn f(x) {}\nfn main() {}', /parameters need types/)
rejects('nested fn', main('fn inner() {}'), /functions are declared at the top level/)
rejects('top-level var', 'var x = 1\nfn main() {}', /top-level variables must be constants/)
rejects('stray character', main('let a = 1 @ 2'), /unexpected character '@'/, '@')
rejects('bad number suffix', main('let a = 12abc'), /unexpected 'a' after number/, 'a', /duration units/)
rejects('lowercase type name', 'type point = { x: int }\nfn main() {}', /type names start with an uppercase letter/, 'point')

// ── fixes ────────────────────────────────────────────────────────────────
fixes('let to var', main('let a = 1\na = 2\nprint(a)'), main('var a = 1\na = 2\nprint(a)'))
fixes('wrap in float()', main('let a = 2\nprint(a * 1.5)'), main('let a = 2\nprint(float(a) * 1.5)'))
fixes('wrap in str()', main('let s: string = 42\nprint(s)'), main('let s: string = str(42)\nprint(s)'))
fixes('wrap in Some()', main('let o: Option<int> = 5\nprint(o)'), main('let o: Option<int> = Some(5)\nprint(o)'))
// a unit is not invented (sleep(5) may mean seconds): the note says how to write it, and only zero gets a fix
fixes('add a duration unit to zero', main('sleep(0)'), main('sleep(0ms)'))
rejects('a duration without a unit', main('sleep(100)'), /expected Duration, found int/, '100', /write 100ms or 2s/)
rejects('a number variable as a duration', main('let n = 5\nsleep(n)'), /expected Duration, found int/, 'n', /n \* 1ms/)
fixes('null to None', main('let o: Option<int> = null\nprint(o)'), main('let o: Option<int> = None\nprint(o)'))
fixes('type name', 'fn f(x: i32): bool => x > 0\nfn main() { print(f(1)) }', 'fn f(x: int): bool => x > 0\nfn main() { print(f(1)) }')
fixes('missing match arms, multi-line', `${LIGHT}\nfn f(l: Light): int => match l {\n  Red => 1\n}\nfn main() { print(f(Red)) }`, `${LIGHT}\nfn f(l: Light): int => match l {\n  Red => 1\n  Amber => panic("todo: handle Amber")\n  Green => panic("todo: handle Green")\n}\nfn main() { print(f(Red)) }`)
fixes('missing match arms, one line', `${LIGHT}\nfn main() { print(match Red { Red => 1, Amber => 2 }) }`, `${LIGHT}\nfn main() { print(match Red { Red => 1, Amber => 2, Green => panic("todo: handle Green") }) }`)
fixes('declare a tool', 'fn helper(): int => 1\nagent A { model: "mock", tools: [helper] }\nfn main() {}', 'tool fn helper(): int => 1\nagent A { model: "mock", tools: [helper] }\nfn main() {}')
fixes('guard a tool', 'guarded fn pay(): string => "paid"\ntool fn buy(): string => pay()\nagent A { model: "mock", tools: [buy] }\nfn main() {}', 'guarded fn pay(): string => "paid"\nguarded tool fn buy(): string => pay()\nagent A { model: "mock", tools: [buy] }\nfn main() {}')

// What, why and a fix for the diagnostics tests/diag found weak (scripts/diag-audit.mjs)
rejects('sum type as a value lists its variants', 'type C = Red | Green\nfn main() { let c = C\n print(1) }', /'C' is a sum type, not a value — use one of its variants: Red, Green/, 'C', /let x = Red/)
rejects('struct type as a value shows the literal', 'type P = { x: int, y: int }\nfn main() { let p = P\n print(1) }', /'P' is a type, not a value/, 'P', /P \{ x: \.\.\., y: \.\.\. \}/)
fixes('= in an if condition', 'fn main() { var x = 1\n if x = 2 { print(x) } }', 'fn main() { var x = 1\n if x == 2 { print(x) } }')
fixes('= in a while condition', 'fn main() { var x = 1\n while x = 2 { x += 1 } }', 'fn main() { var x = 1\n while x == 2 { x += 1 } }')
fixes('a typo of a built-in type, any case', 'fn f(x: Strin): int => 1\nfn main() { print(f("a")) }', 'fn f(x: string): int => 1\nfn main() { print(f("a")) }')
fixes('a typo of a declared type', 'type Point = { x: int }\nfn f(p: Piont): int => p.x\nfn main() { print(f(Point { x: 1 })) }', 'type Point = { x: int }\nfn f(p: Point): int => p.x\nfn main() { print(f(Point { x: 1 })) }')
rejects('an unknown type with nothing close lists the types', 'fn f(x: Wibble): int => 1\nfn main() { print(1) }', /unknown type 'Wibble'$/, 'Wibble', /the types are int/)
rejects('a wrong argument names the parameter', 'fn f(x: int): int => x\nfn main() { print(f("a")) }', /expected int, found string/, '"a"', /parameter 'x' of f is int/)
rejects('a wrong tail value names the declared return type', 'fn f(): int { "a" }\nfn main() { print(f()) }', /expected int, found string/, '"a"', /f is declared to return int/)
rejects('a wrong return value names the declared return type', 'fn f(x: int): int {\n  if x > 0 { return "pos" }\n  0\n}\nfn main() { print(f(1)) }', /expected int, found string/, '"pos"', /declared to return int/)
rejects('a wrong let value names the annotation', 'fn main() { let n: int = "five"\n print(n) }', /expected int, found string/, '"five"', /'n' is declared as int/)
rejects('branches of different types say how to agree', main('let x = if true { 1 } else { "a" }\nprint(x)'), /branches have different types: int and string/, undefined, /convert one side/)
fixes('a field given twice', 'type P = { x: int }\nfn main() { let p = P { x: 1, x: 1 }\n print(p.x) }', 'type P = { x: int }\nfn main() { let p = P { x: 1 }\n print(p.x) }')
rejects('a field given two values', 'type P = { x: int }\nfn main() { let p = P { x: 1, x: 2 }\n print(p.x) }', /field 'x' given twice/, undefined, /keep the value you mean/)
rejects('too many type arguments show the declaration', 'type Box<T> = { v: T }\nfn main() { let b: Box<int, int> = Box { v: 1 }\n print(b.v) }', /Box takes 1 type argument\(s\), found 2/, undefined, /declared as Box<T>/)
rejects('indexing an int says what can be indexed', main('let x = 5\nprint(x[0])'), /cannot index into int/, undefined, /array \(xs\[i\]\) or a Map/)
fixes('-bool → !bool', 'fn main() { print(-true) }', 'fn main() { print(!true) }')
rejects('negating a string lists what negates', 'fn main() { print(-"a") }', /cannot negate a string/, undefined, /negates int, i64, float/)
rejects('a recursive fn without a return type says where to write it', 'fn f(n: int) => if n == 0 { 0 } else { f(n - 1) }\nfn main() { print(f(3)) }', /is recursive/, undefined, /fn f\(\.\.\.\): T/)
fixes('let of a void call', 'fn g() {}\nfn main() { let x = g()\n print(1) }', 'fn g() {}\nfn main() { g()\n print(1) }')
fixes('a ( left open before }', 'fn main() { print(1 }', 'fn main() { print(1) }')
fixes('a [ left open at the end of a line', 'fn main() {\n  let xs = [1, 2\n  print(xs)\n}', 'fn main() {\n  let xs = [1, 2]\n  print(xs)\n}')
fixes('empty {} in a string', 'fn main() { print("a {} b") }', 'fn main() { print("a \\{\\} b") }')
rejects('a stray $ says how Tin interpolates', 'fn main() { let x = 1 $ 2\n print(x) }', /unexpected character '\$'/, '$', /\{x\}/)
rejects('an unterminated block comment says how it ends', 'fn main() {\n  /* never closed\n}', /unterminated block comment/, '/*', /ends with \*\//)
rejects('no main says how to add one', 'fn helper() {}', /no `fn main\(\)` found/, undefined, /fn main\(\) \{ print\("hi"\) \}/)
rejects('int overflow says to use i64', main('print(2147483647 + 1)'), /integer overflow/, undefined, /compute in i64/)
rejects('let reassigned says only the keyword changes', main('let x = 1\nx = 2\nprint(x)'), /'x' is immutable/, undefined, /`let x` becomes `var x`/)
rejects('a closure changing a var shows the typed parameter', main('var n = 1\nlet f = () => { n += 1 }\nf()\nprint(n)'), /closures capture by value/, undefined, /\(v: int\) => \.\.\./)
rejects('inout int shows the returning signature', 'fn bump(x: inout int) { x += 1 }\nfn main() { var n = 1\n bump(&n)\n print(n) }', /only arrays and structs can be `inout`/, undefined, /fn bump\(x: int\): int/)
fixes('& on bools → &&', main('let a = true\nif a & a { print(1) }'), main('let a = true\nif a && a { print(1) }'))
