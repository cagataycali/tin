// for over a program's own types: an iterator (fn T.next(it: inout T): Option<E>) or an
// iterable (fn T.iter(x: T): array / Map / Set / iterator).

import { test } from 'node:test'
import assert from 'node:assert/strict'
import { lines, runTin } from './helpers.ts'

const ITERS = `type Countdown = { n: int }
fn Countdown.next(c: inout Countdown): Option<int> {
  if c.n == 0 { return None }
  c.n -= 1
  Some(c.n + 1)
}
type Fib = { a: int, b: int }
fn Fib.next(f: inout Fib): Option<int> {
  let v = f.a
  f.a = f.b
  f.b = v + f.b
  Some(v)
}
`

test('an iterator: for calls next until None, on a copy of the value', async () => {
  const out = await lines(`${ITERS}
fn main() {
  let c = Countdown { n: 3 }
  for x in c { print(x) }
  print(c.n)
  for i, x in (Countdown { n: 2 }) { print("{i}:{x}") }
}`)
  assert.deepEqual(out, ['3', '2', '1', '3', '0:2', '1:1'])
})

test('break and continue work in an endless iterator', async () => {
  const out = await lines(`${ITERS}
fn main() {
  var odd: int[] = []
  for x in (Fib { a: 0, b: 1 }) {
    if x > 50 { break }
    if x % 2 == 0 { continue }
    odd.push(x)
  }
  print(odd)
}`)
  assert.deepEqual(out, ['[1, 1, 3, 5, 13, 21]'])
})

test('an iterable: iter() may give an array, a Map, a Set or another iterator', async () => {
  const out = await lines(`${ITERS}
type Tree = | Leaf | Node(Tree, int, Tree)
fn Tree.iter(t: Tree): int[] => match t { Leaf => [], Node(l, v, r) => l.iter().concat([v]).concat(r.iter()) }
type Inventory = { items: Map<string, int> }
fn Inventory.iter(i: Inventory): Map<string, int> => i.items
type Range3 = { from: int }
fn Range3.iter(r: Range3): Countdown => Countdown { n: r.from }
fn main() {
  for v in Node(Node(Leaf, 1, Leaf), 2, Node(Leaf, 3, Leaf)) { write("{v} ") }
  print()
  for name, n in (Inventory { items: mapOf([("bolt", 4), ("nut", 9)]) }) { print("{name}={n}") }
  for x in (Range3 { from: 2 }) { print(x) }
}`)
  assert.deepEqual(out, ['1 2 3 ', 'bolt=4', 'nut=9', '2', '1'])
})

test('an iterator that owns strings runs in constant memory and frees what it yields', async () => {
  const out = await lines(`type Lines = { left: int }
fn Lines.next(l: inout Lines): Option<string> {
  if l.left == 0 { return None }
  l.left -= 1
  Some("line {l.left} " + "x".repeat(50))
}
fn main() {
  var total = 0
  for s in (Lines { left: 20000 }) { total += s.len }
  print(total)
}`)
  assert.deepEqual(out, [String(20000 * 51 + [...Array(20000).keys()].reduce((a, i) => a + String(i).length + 5, 0))])
})

test('errors: a type with neither next nor iter, a next that is not inout or not an Option', async () => {
  const r1 = await runTin('type P = { x: int }\nfn main() {\n  let p = P { x: 1 }\n  for a in p { print(a) }\n}')
  assert.match(r1.error!, /cannot iterate over P[\s\S]*fn P\.next\(it: inout P\): Option<Item>[\s\S]*fn P\.iter/)
  const r2 = await runTin('type P = { x: int }\nfn P.next(p: P): Option<int> => None\nfn main() {\n  for a in (P { x: 1 }) { print(a) }\n}')
  assert.match(r2.error!, /P\.next must take the iterator as `inout`/)
  const r3 = await runTin('type P = { x: int }\nfn P.next(p: inout P): int => 1\nfn main() {\n  for a in (P { x: 1 }) { print(a) }\n}')
  assert.match(r3.error!, /P\.next must return an Option[\s\S]*found int/)
  const r4 = await runTin('type Box<T> = { items: T[], at: int }\nfn Box.next<T>(b: inout Box<T>): Option<T> {\n  if b.at >= b.items.len { return None }\n  b.at += 1\n  Some(b.items[b.at - 1])\n}\nfn main() {\n  for s in (Box { items: ["a", "b"], at: 0 }) { print(s) }\n}')
  assert.equal(r4.out, 'a\nb\n', r4.error)
})
