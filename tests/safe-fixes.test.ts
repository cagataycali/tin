// `tin fix`, and every edit a diagnostic offers (`check --json` and the LSP give the same ones), never changes what
// a program means or makes a failing test pass. A fix is offered only when the source has one reading; a guess is a
// note. And a statement that does nothing is a compile error, so `assert; x == 1` cannot pass for a test.
// Newcomer report 2026-11-28 (issues 1 and 6).

import { test } from 'node:test'
import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { mkdtempSync, readFileSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { compile, CompileError } from '../src/compiler.ts'
import { nativeAvailable } from '../src/native.ts'
import { nativeTinc } from './tinc-native.ts'
import { lines } from './helpers.ts'

const root = join(dirname(fileURLToPath(import.meta.url)), '..')
const tinBin = join(root, 'bin/tin')
const skip = nativeAvailable() ? false : 'wasm2c (wabt) is not installed'

function diagnose(src: string) {
  try {
    compile(src, 'x.tin', { tests: true })
  } catch (e) {
    if (e instanceof CompileError) return e.diagnostic
    throw e
  }
  return undefined
}

/** What `tin fix` does: apply the first offered fix until the program compiles or nothing is offered. */
function fixAll(src: string): { src: string; compiles: boolean; labels: string[] } {
  const labels: string[] = []
  for (let round = 0; round < 20; round++) {
    let found
    try {
      compile(src, 'x.tin', { tests: true })
      return { src, compiles: true, labels }
    } catch (e) {
      if (!(e instanceof CompileError)) throw e
      found = e.diagnostics.find((d) => d.fix && src.slice(d.fix.start, d.fix.end) !== d.fix.text)
    }
    if (!found?.fix) return { src, compiles: false, labels }
    labels.push(found.fix.label)
    src = src.slice(0, found.fix.start) + found.fix.text + src.slice(found.fix.end)
  }
  assert.fail(`still changing after 20 fixes:\n${src}`)
}

/** `fixed` is the whole program the fixes must give. */
function becomes(name: string, src: string, fixed: string) {
  test(`fix: ${name}`, () => {
    const r = fixAll(src)
    assert.equal(r.src, fixed, r.labels.join(' / '))
    assert.ok(r.compiles, `the fixed program does not compile: ${diagnose(r.src)?.message}`)
  })
}

/** No edit at all: the error says what to do in words. */
function noFix(name: string, src: string, message: RegExp, note?: RegExp) {
  test(`no edit: ${name}`, () => {
    const d = diagnose(src)
    assert.ok(d, `compiled:\n${src}`)
    assert.match(d.message, message)
    assert.equal(d.fix, undefined, `offered ${JSON.stringify(d.fix)}`)
    if (note) assert.match(d.notes.join('\n'), note)
  })
}

const inMain = (body: string, decls = '') => `${decls}fn main() {\n${body}\n}\n`

// ── assert and the other calls written without parentheses ───────────────
const HALF = 'fn half(n: int): int => n / 2\n\nfn main() { print(half(10)) }\n\ntest "this must fail" {\n  assert half(10) == 999\n}\n'
becomes('assert x == y keeps the comparison inside assert', HALF, HALF.replace('assert half(10) == 999', 'assert(half(10) == 999)'))
becomes('assert ok', inMain('  let ok = false\n  assert ok'), inMain('  let ok = false\n  assert(ok)'))
becomes('assert !ok', inMain('  let ok = false\n  assert !ok'), inMain('  let ok = false\n  assert(!ok)'))
becomes('assert with a message', inMain('  let n = 1\n  assert n == 2, "n is two"'), inMain('  let n = 1\n  assert(n == 2, "n is two")'))
becomes('assert of a method call', inMain('  let xs = [2]\n  assert xs.contains(1)'), inMain('  let xs = [2]\n  assert(xs.contains(1))'))
becomes('assert a and b', inMain('  let n = 1\n  assert n > 0 and n < 2'), inMain('  let n = 1\n  assert(n > 0 && n < 2)'))
becomes('print msg keeps printing msg', inMain('  let msg = "hello"\n  print msg'), inMain('  let msg = "hello"\n  print(msg)'))
becomes('print "text"', inMain('  print "hello"'), inMain('  print("hello")'))
becomes('eprint msg', inMain('  let msg = "hello"\n  eprint msg'), inMain('  let msg = "hello"\n  eprint(msg)'))
becomes('sleep delay', inMain('  let delay = 1ms\n  sleep delay'), inMain('  let delay = 1ms\n  sleep(delay)'))
becomes('two calls on a line still get a ;', inMain('  print(1) print(2)'), inMain('  print(1); print(2)'))
becomes('two lets on a line still get a ;', inMain('  let a = 1 let b = 2\n  print(a + b)'), inMain('  let a = 1; let b = 2\n  print(a + b)'))
noFix('a name followed by a name is not split in two', inMain('  let delay = 1ms\n  pause delay', 'fn pause(d: Duration) {}\n'), /unexpected 'delay'/, /pause\(\.\.\.\)/)
noFix('a call followed by a bare name is not split', inMain('  let b = 1\n  print(b) b'), /unexpected 'b'/)
noFix('a bare name at the start of a line with words after it', inMain('  let ok = true\n  check ok now'), /unexpected 'ok'/)
noFix('elsif is not split in two', inMain('  if true { print(1) } elsif false { print(2) }').replace('elsif', 'elsf'), /unexpected 'elsf'/)
becomes('elsif', inMain('  if false { print(1) } elsif true { print(2) }'), inMain('  if false { print(1) } else if true { print(2) }'))

// ── a statement that does nothing is an error ────────────────────────────
const nothing = (name: string, body: string, message: RegExp, decls = '') => {
  test(`an effect-free statement is an error: ${name}`, () => {
    const d = diagnose(inMain(body, decls))
    assert.ok(d, `compiled:\n${body}`)
    assert.match(d.message, message)
  })
}
nothing('a comparison', '  let xs = [1]\n  xs.len == 99\n  print(xs)', /result of `==` is not used/)
nothing('a comparison that ends main', '  let n = 1\n  n == 2', /result of `==` is not used/)
nothing('a comparison with a call', '  half(10) == 999', /result of `==` is not used/, 'fn half(n: int): int => n / 2\n')
nothing('a comparison that ends an if without else', '  let n = 1\n  if n > 0 {\n    n < 2\n  }', /result of `<` is not used/)
nothing('a comparison that ends a loop body', '  for i in 0..2 {\n    i != 0\n  }', /result of `!=` is not used/)
nothing('a function named and not called', '  assert\n  print(1)', /`assert` is a function: this line does not call it/)
nothing('a function of the program named and not called', '  save\n  print(1)', /`save` is a function: this line does not call it/, 'fn save() {}\n')
nothing('a string', '  "hello"\n  print(1)', /this value is not used/)
nothing('a number at the end of main', '  42', /this value is not used/)
nothing('a variable', '  let ok = true\n  ok\n  print(1)', /this value is not used/)
nothing('a field', '  let xs = [1]\n  xs.len\n  print(1)', /this value is not used/)
nothing('a negation', '  let ok = true\n  !ok\n  print(1)', /result of `!` is not used/)
nothing('a subtraction on its own line', '  let a = 1\n  let b = a\n    - 1\n  print(b)', /result of `-` is not used/)
nothing('arithmetic', '  let n = 1\n  n + 1\n  print(n)', /result of `\+` is not used/)
nothing('a lambda', '  (x: int) => x + 1\n  print(1)', /this value is not used/)
nothing('an array', '  [1, 2]\n  print(1)', /this value is not used/)
nothing('sort(xs)', '  var xs = [2, 1]\n  sort(xs)\n  print(xs)', /sort\(\) returns a new array; it does not change xs/)
nothing('xs.contains(1)', '  let xs = [1]\n  xs.contains(1)\n  print(xs)', /result of contains\(\) is not used/)
nothing('a comparison in a test', '  print(1)', /result of `==` is not used/, 'test "t" {\n  1 + 1 == 3\n}\n')

test('statements with an effect, and values that are used, still compile and run', async () => {
  assert.deepEqual(await lines(`type P = { n: int }
fn fail(): bool { print("failed"); false }
fn pick(c: bool): int => if c { 1 } else { 2 }
fn check(s: string): Result<int, string> {
  parseInt(s).okOr("bad")?
  Ok(1)
}
fn last(xs: int[]): bool {
  var seen = false
  for x in xs { seen = x == 2 }
  seen
}
fn main() {
  let ok = true
  let first = [1, 2]
  first[0]
  if ok { 1 } else if ok { 2 }
  match ok { true => { print("t"); 0 }, false => { 1 } }
  ok || fail()
  !ok && fail()
  match pick(ok) { 1 => print("one"), _ => {} }
  let v = { let n = 2; n }
  let w = match v { 2 => "two", _ => "other" }
  print("{w} {check("1")} {last([1, 2])}")
  var m: Map<string, int[]> = newMap()
  m["a"] = [1]
  m["a"].push(2)
  let xs = [3, 1]
  let _ = xs.contains(1)
  parseInt("1").isSome()
  check("2").isOk()
  let _ = sort(xs)
  print(m)
}`), ['t', 'one', 'two Ok(1) true', '{"a": [1, 2]}'])
})

// ── the other fixes that changed or broke a program ──────────────────────
becomes('.len() on a string is the field, not ln', inMain('  let s = "abc"\n  print(s.len())'), inMain('  let s = "abc"\n  print(s.len)'))
becomes('.len() on an array', inMain('  let xs = [1]\n  print(xs.len())'), inMain('  let xs = [1]\n  print(xs.len)'))
becomes(':= declares a name that is not there yet', inMain('  count := 0\n  print(count)'), inMain('  let count = 0\n  print(count)'))
becomes(':= then a change makes it a var', inMain('  count := 0\n  count += 1\n  print(count)'), inMain('  var count = 0\n  count += 1\n  print(count)'))
becomes(':= on a var of the same block assigns it', inMain('  var x = 0\n  x := 1\n  print(x)'), inMain('  var x = 0\n  x = 1\n  print(x)'))
noFix(':= on a name of an outer block could mean either', inMain('  var x = 0\n  if true {\n    x := 5\n    print(x)\n  }\n  print(x)'), /not :=/)
noFix('maxTokens is not tokenBudget', 'agent A {\n  model: "mock"\n  maxTokens: 500\n}\nfn main() {}\n', /`maxTokens` is now `tokenBudget`/, /tokenBudget: /)
noFix('a voice agent\'s budget is not dropped', 'voice agent V { model: "mock", tokenBudget: 5 }\nfn main() {}\n', /a voice agent has no tokenBudget/)
becomes('-> before a block when the return type is written already', 'fn f(): int -> { 1 }\nfn main() { print(f()) }\n', 'fn f(): int { 1 }\nfn main() { print(f()) }\n')
becomes('-> before a value when the return type is written already', 'fn f(): int -> 1\nfn main() { print(f()) }\n', 'fn f(): int => 1\nfn main() { print(f()) }\n')
becomes('-> for the return type', 'fn f() -> int { 1 }\nfn main() { print(f()) }\n', 'fn f(): int { 1 }\nfn main() { print(f()) }\n')
noFix('interface Show would become a standard library name', 'interface Show { fn show(x: Self): string }\nfn main() {}\n', /calls an interface a trait/, /Show is the standard library's/)
test('the trait example in the message is a name a program may use', () => {
  const d = diagnose('interface Named { fn name(x: Self): string }\nfn main() {}\n')!
  const example = /`(trait \w+ \{[^`]*\})`/.exec(d.message)![1]
  assert.equal(diagnose(`${example}\nfn main() {}\n`), undefined, example)
})
noFix('an extern fn in tools is not made a tool extern fn', 'import js "m" {\n  extern fn addItem(title: string): string\n}\nagent M { model: "mock", tools: [addItem] }\nfn main() {}\n', /'addItem' is/, /guarded tool fn/)
noFix('hexByte is not hexBytes', inMain('  print(hexByte("ff"))'), /unknown function 'hexByte'/)
noFix('print as a value is not eprint', inMain('  [1].each(print)'), /unknown name 'print'/, /x => print\(x\)/)
becomes('a transposed name is still fixed', inMain('  let count = 1\n  print(cuont)'), inMain('  let count = 1\n  print(count)'))
becomes('a transposed call', inMain('  pritn("x")'), inMain('  print("x")'))
becomes('a doubled letter', inMain('  let total = 1\n  print(totall)'), inMain('  let total = 1\n  print(total)'))
noFix('one letter more at the end is another name', inMain('  let item = 1\n  print(items)'), /unknown name 'items'/, /did you mean 'item'/)
noFix('one letter changed is another name', inMain('  print(maxim())', 'fn maxis(): int => 1\n'), /unknown function 'maxim'/, /did you mean 'maxis'/)
noFix('a float where an int goes is not truncated', inMain('  let n: int = 5.0 / 2.0\n  print(n)'), /expected int, found float/, /int\(x\)/)
noFix('integer division is not made a float after the fact', inMain('  let a = 5\n  let b = 2\n  let r: float = a / b\n  print(r)'), /expected float, found int/, /float\(x\)/)
becomes('an int where a float goes is widened', inMain('  let a = 5\n  let r: float = a\n  print(r)'), inMain('  let a = 5\n  let r: float = float(a)\n  print(r)'))
noFix('an Option is not turned into its text', inMain('  let m = mapOf([("a", "b")])\n  let s: string = m.get("a")\n  print(s)'), /expected string, found Option<string>/)
noFix('Option<bool> is not its isSome', inMain('  let o: Option<bool> = Some(false)\n  let b: bool = o\n  print(b)'), /expected bool, found Option<bool>/)
noFix('no conversion inside an assert', inMain('  print(1)', 'fn id(n: int): int => n\ntest "t" {\n  assertEq(str(1), id(1))\n}\n'), /expected string, found int/)
noFix('no conversion inside a test', inMain('  print(1)', 'fn id(n: int): int => n\ntest "t" {\n  let s: string = id(1)\n  assert(s == "1")\n}\n'), /expected string, found int/)
noFix('a Duration unit is not invented: sleep(5) may mean seconds', inMain('  sleep(5)'), /expected Duration, found int/, /needs a unit/)
becomes('zero is zero in every unit', inMain('  sleep(0)'), inMain('  sleep(0ms)'))
noFix('an Angle unit is not invented', inMain('  let a: Angle = 90\n  print(a)'), /expected Angle, found int/, /0\.5rad or 30deg/)
test('a missing field is added as a value that panics, never a made-up one', async () => {
  const src = 'type P = { x: int, y: float }\nfn main() { print(P { x: 1 }) }\n'
  const r = fixAll(src)
  assert.equal(r.src, 'type P = { x: int, y: float }\nfn main() { print(P { x: 1, y: panic("todo: P.y") }) }\n')
  assert.ok(r.compiles)
  await assert.rejects(lines(r.src), /todo: P\.y/)
})
becomes('= in a condition against a literal', inMain('  let x = 1\n  if x = 2 { print(x) }'), inMain('  let x = 1\n  if x == 2 { print(x) }'))
noFix('= in a condition may be an assignment', inMain('  var line = ""\n  while line = next() { print(line) }', 'fn next(): bool => false\n'), /`=` assigns/)
becomes('a char literal of several characters is a string', inMain('  print(\'hi\')'), inMain('  print("hi")'))
becomes('braces stay text when single quotes become double', inMain('  print(\'{x}\')'), inMain('  print("\\{x\\}")'))
noFix('escapes in single quotes are not doubled', inMain('  print(\'a\\nb\')'), /a char holds one character/)
noFix('{} followed by arguments is a format string', inMain('  let n = 1\n  print("{}", n)'), /empty \{\}/)
noFix('f-string braces', inMain('  print(f"{{x}}")'), /without the f/)
noFix('printf formats are not joined', inMain('  print("%d items", 3)'), /print takes one value/)
noFix('a field given twice with two values', inMain('  print(P { x: 1, x: 2 })', 'type P = { x: int }\n'), /given twice/)
becomes('a field given twice with one value', inMain('  print(P { x: 1, x: 1 })', 'type P = { x: int }\n'), inMain('  print(P { x: 1 })', 'type P = { x: int }\n'))
noFix('cached(10min) is neither lifetime', inMain('  let p = text("a").cached(10min)'), /cached\(\) takes 5min or 1h/)
noFix('Map(pairs) is not an empty map', inMain('  let m = Map([("a", 1)])\n  print(m)'), /a Map is made with newMap\(\)/, /mapOf/)
noFix('substr takes a length, slice an end', inMain('  print("abcdef".substr(2, 3))'), /no method 'substr'/, /slice/)
noFix('map as a statement is not assigned back', inMain('  var xs = [1]\n  xs.map((x) => x + 1)\n  print(xs)'), /map\(\) returns a new array/)
noFix('s[1] counts bytes or characters', inMain('  let s = "héllo"\n  print(s[1])'), /cannot index into string/, /charAt/)
becomes('s[0] is the first character either way', inMain('  let s = "abc"\n  print(s[0])'), inMain('  let s = "abc"\n  print(s.charAt(0))'))
noFix('a missing ) with two readings', inMain('  assert(even(1 == 1)', 'fn even(b: bool): bool => b\n'), /expected '\)'/)
noFix('a missing ) after a nested call with two arguments', inMain('  print(max(1, 2)'), /expected '\)'/)
becomes('a missing ) with one reading', inMain('  print(str(1)'), inMain('  print(str(1))'))
noFix('a grant is not added by itself', 'agent S { model: "mock" }\nserver Api grants [net.listen] { post "/a" (req) => S(req.body) }\n', /needs 'model'/, /grants \[net\.listen, model\]/)
noFix('net.listen is not granted by itself either', 'server Api grants [env] { get "/" => "x" }\n', /must grant net\.listen/, /grants \[env, net\.listen\]/)
noFix('a voice agent call keeps its question', 'voice agent V { model: "mock" }\nfn main() { V("hi") }\n', /is a voice agent/)

// ── the report's reproducers, through the real commands ──────────────────
const REPRO: [string, string][] = [
  ['assert', HALF],
  ['print', 'fn main() {\n  let msg = "hello"\n  print msg\n}\n'],
  ['len', 'fn main() {\n  let s = "abc"\n  print(s.len())\n}\n'],
  ['walrus', 'fn main() {\n  count := 0\n  print(count)\n}\n'],
  ['interface', 'interface Show { fn show(x: Self): string }\nfn main() {}\n'],
]

function cli(exe: string, pre: string[], env: Record<string, string>, src: string) {
  const dir = mkdtempSync(join(tmpdir(), 'tin-safe-'))
  writeFileSync(join(dir, 'a.tin'), src)
  const run = (...args: string[]) => spawnSync(exe, [...pre, ...args], { cwd: dir, encoding: 'utf8', env: { ...env, PWD: dir, TINC_AS: 'tin' } })
  const checked = run('check', 'a.tin', '--json')
  const fix = run('fix', 'a.tin')
  const tests = run('test', 'a.tin')
  const ran = run('run', 'a.tin')
  return { checked: checked.stdout, fix: fix.stdout + fix.stderr, file: readFileSync(join(dir, 'a.tin'), 'utf8'), testStatus: tests.status, test: tests.stdout + tests.stderr, ran: ran.stdout }
}

function reproducers(name: string, how: () => { exe: string; pre: string[]; env: Record<string, string> }, opts: { skip: string | false }) {
  test(`${name}: tin fix on the report's programs keeps their meaning`, opts, () => {
    const { exe, pre, env } = how()
    const got = Object.fromEntries(REPRO.map(([what, src]) => [what, cli(exe, pre, env, src)]))
    assert.match(got.assert.file, /assert\(half\(10\) == 999\)/)
    assert.notEqual(got.assert.testStatus, 0, got.assert.test)
    assert.match(got.assert.test, /1 failed/)
    assert.doesNotMatch(got.assert.checked, /"text": ?";"/)
    assert.equal(got.print.ran, 'hello\n')
    assert.equal(got.len.ran, '3\n')
    assert.equal(got.walrus.ran, '0\n')
    assert.match(got.interface.file, /^interface Show/)
    assert.doesNotMatch(got.interface.checked, /"fix"/)
  })
}
reproducers('tin (Node)', () => ({ exe: process.execPath, pre: [tinBin], env: process.env as Record<string, string> }), { skip: false })
reproducers('tin (native)', () => {
  const t = nativeTinc()
  return { exe: t.exe, pre: [], env: t.env }
}, { skip })
