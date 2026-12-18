// One-shot fixes (plan #10): habits from other languages, each rejected with a fix that, applied
// once, gives a program that compiles. The corpus is what a model or a newcomer types first.

import { test } from 'node:test'
import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { mkdtempSync, readFileSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { compile, CompileError } from '../src/compiler.ts'
import { runTin } from './helpers.ts'

const CASES: [string, string, string][] = [
  // [what, source, text the fixed source must contain]
  ['string + int', 'fn main() {\n  let n = 3\n  print("total: " + n)\n}\n', 'print("total: {n}")'],
  ['C-style for', 'fn main() {\n  for (let i = 0; i < 3; i++) { print(i) }\n}\n', 'for i in 0..3 {'],
  ['map literal', 'fn main() {\n  let m = {"a": 1, "b": 2}\n  print(m)\n}\n', 'let m = mapOf([("a", 1), ("b", 2)])'],
  ['and / or', 'fn main() {\n  print(true and false)\n}\n', 'print(true && false)'],
  ['match on int without _', 'fn main() {\n  match 3 { 1 => print(1) }\n}\n', '_ => panic('],
  ['a misspelt field in a literal', 'type P = { name: string }\nfn main() { print(P { nmae: "a" }) }\n', 'P { name: "a" }'],
  ['print("label:", value)', 'fn main() {\n  let n = 3\n  print("total:", n + 1)\n}\n', 'print("total: {n + 1}")'],
  ['print with a call that takes a string', 'fn f(s: string): string => s + "!"\nfn main() {\n  print("got", f("y"), 2)\n}\n', 'print("got {f("y")} {2}")'],
  ['within(1s, () => work())', 'fn slow(n: int): int => n * 2\nfn main() {\n  let r = within(1s, () => slow(4))\n  print(r)\n}\n', 'let r = spawn slow(4) |> within(1s)'],
  ['within(...) in a longer expression', 'fn slow(n: int): int => n * 2\nfn main() {\n  print(within(1s, () => slow(4)).or(0))\n}\n', 'print((spawn slow(4) |> within(1s)).or(0))'],
  ['an inout item and its neighbour', 'type P = { x: int }\nfn add(a: inout P, b: P) {\n  a.x += b.x\n}\nfn main() {\n  var ps = [P { x: 1 }, P { x: 2 }]\n  add(&ps[0], ps[1])\n  print(ps[0].x)\n}\n', '  let psBefore = ps[1]\n  add(&ps[0], psBefore)'],
  ['Option getOr', 'fn main() {\n  let o: Option<int> = None\n  print(o.getOr(0))\n}\n', 'print(o.or(0))'],
  ['x as int', 'fn main() {\n  let x = 3.7\n  print(x as int)\n}\n', 'print(int(x))'],
  ['(a + b) as float', 'fn main() {\n  let a = 1\n  let b = 2\n  print((a + b) as float)\n}\n', 'print(float(a + b))'],
  ['x << n', 'fn main() {\n  var x = 1\n  print(x << 4)\n}\n', 'print(x.shl(4))'],
  ['a * 2 << 1 + 1, grouped as C groups it', 'fn main() {\n  let a = 3\n  print(a * 2 << 1 + 1)\n}\n', 'print((a * 2).shl(1 + 1))'],
  ['x >>> n', 'fn main() {\n  var x = -16\n  print(x >>> 28)\n}\n', 'print(x.ushr(28))'],
  ['if let ... else', 'fn main() {\n  if let Some(y) = parseInt("3") { print(y) } else { print("none") }\n}\n', 'match parseInt("3") { Some(y) => { print(y) }, _ => { print("none") } }'],
  ['x %= n', 'fn main() {\n  var x = 12\n  x %= 5 + 1\n  print(x)\n}\n', 'x = x % (5 + 1)'],
  ['code after return', 'fn f(): int {\n  return 1\n  print("never")\n  let y = 2\n}\nfn main() { print(f()) }\n', '  return 1\n}'],
  ['a missing field', 'type P = { x: int, y: float, tags: string[] }\nfn main() { print(P { x: 1 }) }\n', 'P { x: 1, y: panic("todo: P.y"), tags: panic("todo: P.tags") }'],
  ['indexing a string', 'fn main() {\n  let s = "abc"\n  print(s[0])\n}\n', 's.charAt(0)'],
  ['Math.sqrt', 'fn main() { print(Math.sqrt(4.0)) }\n', 'print(sqrt(4.0))'],
  ['x.toString()', 'fn main() {\n  let x = 3\n  print(x.toString())\n}\n', 'print(str(x))'],
  ['struct literal in a header', 'type C = { n: int }\nfn main() {\n  if C { n: 1 } == C { n: 1 } { print(1) }\n}\n', '(C { n: 1 })'],
  ['-> return type', 'fn f(): int -> 1\nfn main() {}\n', ''],
  ['m.size() on a Map', 'fn main() {\n  let m = mapOf([("a", 1)])\n  print(m.size())\n}\n', 'print(m.len)'],
  ['s.size() on a Set', 'fn main() {\n  print(setOf([1, 2]).size() + 1)\n}\n', 'print(setOf([1, 2]).len + 1)'],
  ['the field m.size', 'fn main() {\n  let m = mapOf([("a", 1)])\n  print(m.size)\n}\n', 'print(m.len)'],
  ['m.length() on a Map', 'fn main() {\n  let m = mapOf([("a", 1)])\n  print(m.length())\n}\n', 'print(m.len)'],
  ['Map.size(m)', 'fn main() {\n  let m = mapOf([("a", 1)])\n  print(Map.size(m))\n}\n', 'print(m.len)'],
  ['size(s) on a Set', 'fn main() {\n  let s = setOf([1])\n  print(size(s))\n}\n', 'print(s.len)'],
  ['b.find(byte, from) on Bytes', 'fn main() {\n  let b = "abc".bytes()\n  print(b.find(98, 0))\n}\n', 'print(b.indexOf(98, 0))'],
  ['Bytes.find(b, byte, from)', 'fn main() {\n  print(Bytes.find("abc".bytes(), 98, 0))\n}\n', 'print(Bytes.indexOf("abc".bytes(), 98, 0))'],
  ['a plain fn in tools', 'fn helper(): int => 1\nagent A { model: "mock", tools: [helper] }\nfn main() {}\n', 'tool fn helper(): int => 1'],
  ['a guarded fn in tools', '/// pay\nguarded fn pay(): string => "paid"\nagent A { model: "mock", tools: [pay] }\nfn main() {}\n', 'guarded tool fn pay()'],
  ['a guarded fn without docs in tools', 'guarded fn pay(): string => "paid"\nagent A { model: "mock", tools: [pay] }\nfn main() {}\n', 'guarded tool fn pay()'],
  ['a guarded fn in a voice agent\'s tools', 'guarded fn pay(): string => "paid"\nvoice agent V { model: "mock", tools: [pay] }\nfn main() {}\n', 'guarded tool fn pay()'],
  ['cached("5m")', 'fn main() {\n  let p = text("a").cached("5m")\n  print(1)\n}\n', 'text("a").cached(5min)'],
  ['cached("1h")', 'fn main() {\n  let p = text("a").cached("1h")\n  print(1)\n}\n', 'text("a").cached(1h)'],
  ['cached("60min")', 'fn main() {\n  let p = text("a").cached("60min")\n  print(1)\n}\n', 'text("a").cached(1h)'],
]

// Errors whose only repairs would change what the program means (a limit, a cost, a value the writer chose): the
// message says what to do and no edit is offered (newcomer report 2026-11-28).
const NO_FIX: [string, string, RegExp][] = [
  ['maxTokens was a limit on one reply; tokenBudget is another', 'agent A {\n  model: "mock"\n  maxTokens: 500\n}\nfn main() {}\n', /`maxTokens` is now `tokenBudget`/],
  ['maxTokens on a voice agent', 'voice agent V { model: "mock", maxTokens: 500 }\nfn main() {}\n', /a voice agent has no maxTokens/],
  ['tokenBudget on a voice agent, first and on its own line', 'voice agent V {\n  tokenBudget: (200 + 300)\n  model: "mock"\n}\nfn main() {}\n', /a voice agent has no tokenBudget/],
  ['tokenBudget on a voice agent before a comma', 'voice agent V { tokenBudget: 5, model: "mock" }\nfn main() {}\n', /a voice agent has no tokenBudget/],
  ['cached(10min)', 'fn main() {\n  let p = text("a").cached(10min)\n  print(1)\n}\n', /cached\(\) takes 5min or 1h/],
  ['cached(30s), called by its full name', 'fn main() {\n  let p = MessagePart.cached(text("a"), 30s)\n  print(1)\n}\n', /cached\(\) takes 5min or 1h/],
]

for (const [what, src, message] of NO_FIX) {
  test(`no fix: ${what}`, () => {
    assert.throws(() => compile(src, 'x.tin'), (e) => e instanceof CompileError && message.test(e.diagnostic.message) && e.diagnostics.every((d) => !d.fix))
  })
}

function fixAll(src: string): string {
  for (let round = 0; round < 10; round++) {
    try {
      compile(src, 'x.tin')
      return src
    } catch (e) {
      if (!(e instanceof CompileError)) throw e
      const d = e.diagnostics.find((x) => x.fix)
      assert.ok(d?.fix, `no fix for: ${e.diagnostic.message}\n${src}`)
      src = src.slice(0, d!.fix!.start) + d!.fix!.text + src.slice(d!.fix!.end)
    }
  }
  assert.fail(`still failing after 10 fixes:\n${src}`)
}

for (const [what, src, want] of CASES) {
  if (!want) continue
  test(`fix: ${what}`, () => {
    let first: CompileError | undefined
    try {
      compile(src, 'x.tin')
    } catch (e) {
      if (e instanceof CompileError) first = e
      else throw e
    }
    assert.ok(first, 'should not compile as written')
    assert.ok(first!.diagnostic.fix, `the first error has no fix: ${first!.diagnostic.message}`)
    const fixed = fixAll(src)
    assert.ok(fixed.includes(want), `${fixed}\nshould contain ${want}`)
  })
}

test('cached() takes 5min or 1h: both compile and run, a computed Duration that is neither panics', async () => {
  const ok = await runTin('fn main() {\n  for t in [5min, 1h, 60min] { let p = text("a").cached(t) }\n  print("ok")\n}\n')
  assert.equal(ok.error, undefined)
  assert.equal(ok.out, 'ok\n')
  const bad = await runTin('fn main() {\n  let t = 10min\n  let p = text("a").cached(t)\n  print("no")\n}\n')
  assert.equal(bad.kind, 'panic')
  assert.match(bad.error ?? '', /cached\(\) takes 5min or 1h/)
  const text = await runTin('fn main() {\n  let t = "1h"\n  let p = text("a").cached(t)\n}\n')
  assert.match(text.error ?? '', /expected Duration, found string/)
})

test('.len counts a Map and a Set, as it counts arrays, strings and Bytes; a program\'s own size() stays', async () => {
  const r = await runTin(`type Bag = { items: int[] }
fn Bag.size(b: Bag): int => b.items.len
fn main() {
  var m: Map<string, int> = newMap()
  print(m.len)
  m.set("a", 1)
  m.set("b", 2)
  m.set("a", 3)
  var s = setOf([1, 2, 2])
  print("{m.len} {s.len} {mapOf([("x", 1)]).len} {setOf(["y"]).len} {"ab".len} {"ab".bytes().len} {Bag { items: [7] }.size()}")
  s.remove(1)
  print(s.len)
}`)
  assert.equal(r.error, undefined)
  assert.equal(r.out, '0\n2 2 1 1 2 2 1\n1\n')
  assert.match((await runTin('fn main() { var m = mapOf([("a", 1)])\n m.len = 0 }')).error ?? '', /len/)
})

test('tin fix rewrites every size() of a Map or a Set to .len', () => {
  const dir = mkdtempSync(join(tmpdir(), 'tin-fix-size-'))
  const file = join(dir, 'a.tin')
  writeFileSync(file, 'fn main() {\n  let m = mapOf([("a", 1)])\n  let s = setOf([1, 2])\n  print("{m.size()} {s.size()}")\n  print(Set.size(s) + m.size())\n}\n')
  const tin = join(import.meta.dirname, '..', 'bin/tin')
  execFileSync(process.execPath, [tin, 'fix', file], { stdio: 'pipe' })
  assert.equal(readFileSync(file, 'utf8'), 'fn main() {\n  let m = mapOf([("a", 1)])\n  let s = setOf([1, 2])\n  print("{m.len} {s.len}")\n  print(s.len + m.len)\n}\n')
  assert.equal(execFileSync(process.execPath, [tin, 'run', file], { encoding: 'utf8' }), '1 2\n3\n')
})

test('the token budget: a voice agent refuses it by name; an agent\'s old maxTokens says what it is now', async () => {
  const voice = await runTin('voice agent V { model: "mock", tokenBudget: 9 }\nfn main() {}')
  assert.match(voice.error ?? '', /a voice agent has no tokenBudget: no token budget is counted in a live session/)
  const old = await runTin('agent A { model: "mock", maxTokens: 9 }\nfn main() {}')
  assert.match(old.error ?? '', /`maxTokens` is now `tokenBudget`/)
})

test('a record spread and enumerate() say how Tin does it, where no one edit could', () => {
  const said = (src: string) => {
    try {
      compile(src, 'x.tin')
    } catch (e) {
      if (e instanceof CompileError) return [e.diagnostic.message, ...(e.diagnostic.notes ?? [])].join('\n')
      throw e
    }
    assert.fail('should not compile')
  }
  assert.match(said('type P = { x: int, y: int }\nfn main() { let p = P { x: 1, y: 2 }\n  print(P { ...p, x: 5 }) }\n'), /^Tin has no spread in a record[\s\S]*`var q = p` then `q.x = 5`/)
  assert.match(said('fn main() {\n  for (i, x) in [1, 2].enumerate() { print(i) }\n}\n'), /no method 'enumerate'[\s\S]*`for i, x in xs`/)
})
