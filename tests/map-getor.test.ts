// m.get(k).or(d) with a variable m holding a Map, k a variable or literal of its key type and d a literal of its value
// type is checked as m.getOr(k, d) (src/checker.ts mapGetOr, compiler/check.tin mapGetOr): no Option is made between
// the lookup and the default. The result, the errors and what taint follows must be what get then or gave.

import { test } from 'node:test'
import assert from 'node:assert/strict'
import { check, compile } from '../src/compiler.ts'
import { lines, runTin } from './helpers.ts'

const fns = (src: string) => check(src).funcs.map((f) => f.name)

test('m.get(k).or(literal) calls Map.getOr: no Option<V> between the two', () => {
  const src = `fn main() {
  var m: Map<string, int> = newMap()
  let k = "a"
  m.set(k, m.get(k).or(0) + 1)
  print(m.get("a").or(-1))
}`
  const names = fns(src)
  assert.ok(names.some((n) => n.startsWith('Map.getOr<')), names.join(' '))
  assert.ok(!names.some((n) => n.startsWith('Map.get<') || n.startsWith('Option.or<')), names.join(' '))
})

test('only the safe shapes are rewritten: a computed key, a default that is not a literal of the value type', () => {
  for (const body of ['print(m.get(k.trim()).or(0))', 'let d = 0\n  print(m.get(k).or(d))', 'print(m.get(k).or(1 + 1))', 'print(m.get(k).or(0 - 1))', 'print(m.get(k).or(-k.len))']) {
    const names = fns(`fn main() {\n  var m: Map<string, int> = newMap()\n  let k = "a"\n  ${body}\n}`)
    assert.ok(names.some((n) => n.startsWith('Map.get<')), body)
  }
})

test('get then or and the rewritten call give the same values, for every value type and absent keys', async () => {
  const src = `type P = { x: int }
fn main() {
  var a: Map<string, int> = newMap()
  var b: Map<int, string> = newMap()
  var c: Map<string, float> = newMap()
  var d: Map<bool, bool> = newMap()
  var big: Map<string, int> = newMap()
  for i in 0..40 { big.set("k{i}", i * 10) }
  a.set("x", 7)
  b.set(3, "three")
  c.set("pi", 3.25)
  d.set(true, false)
  let s = "x"
  let n = 3
  let t = true
  print("{a.get("x").or(0)} {a.get("y").or(0)} {a.get(s).or(9)} {b.get(3).or("none")} {b.get(4).or("none")} {b.get(n).or("?")}")
  print("{c.get("pi").or(0.5)} {c.get("e").or(0.5)} {d.get(true).or(true)} {d.get(false).or(true)} {d.get(t).or(true)}")
  var hits = 0
  for i in 0..60 {
    let k = "k{i}"
    hits += big.get(k).or(-1000)
    big.set(k, big.get(k).or(0) + 1)
  }
  print("{hits} {big.len} {big.get("k39").or(0)} {big.get("k59").or(0)}")
}`
  assert.deepEqual(await lines(src), ['7 0 7 three none three', '3.25 0.5 false true false', '-12200 60 391 1'])
})

test('a key of another type is the same error as before', async () => {
  for (const body of ['let k = 1\n  print(m.get(k).or(0))', 'print(m.get(1).or(0))', 'print(m.get("a").or("zero"))']) {
    const src = `fn main() {\n  var m: Map<string, int> = newMap()\n  ${body}\n}`
    const r = await runTin(src)
    assert.equal(r.kind, 'compile', body)
    assert.match(r.error!, /expected|mismatch|cannot|type/, body)
    assert.doesNotMatch(r.error!, /getOr/, body)
  }
})

test('taint: a reply as the key or as a value reaches an extern the same way through get().or() as before', () => {
  const head = `import js "./m.mjs"
extern fn run(cmd: string): string
agent Planner { model: "x", system: "plan" }
`
  const verdict = (body: string) => {
    try {
      compile(head + `fn main() {\n  var m: Map<string, string> = newMap()\n  m.set("a", "ls")\n${body}\n}\n`, 'main.tin')
      return 'ok'
    } catch (e) {
      return /reaches extern fn run/.test((e as Error).message) ? 'tainted' : (e as Error).message
    }
  }
  // the same program with a key the rewrite takes (a variable, a literal) and one it does not (a call): the same verdict
  const pairs = [
    ['  let r = Planner.ask("x")\n  print(run(m.get(r).or("date")))', '  let r = Planner.ask("x")\n  print(run(m.get(r.trim()).or("date")))'],
    ['  m.set("b", Planner.ask("x"))\n  print(run(m.get("b").or("date")))', '  m.set("b", Planner.ask("x"))\n  print(run(m.get("b".trim()).or("date")))'],
    ['  let k = "a"\n  print(run(m.get(k).or("date")))', '  let k = "a"\n  print(run(m.get(k.trim()).or("date")))'],
  ]
  for (const [rewritten, plain] of pairs) assert.equal(verdict(rewritten), verdict(plain), rewritten)
  assert.equal(verdict(pairs[0][0]), 'tainted')
  assert.equal(verdict(pairs[1][0]), 'tainted')
  assert.equal(verdict(pairs[2][0]), 'ok')
})
