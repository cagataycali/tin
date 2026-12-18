// Map is a hash map (from 8 entries) that keeps insertion order; equal keys (==) are one entry.
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { lines, runTin } from './helpers.ts'

test('map: 5000 string keys, insertion order kept, updates in place, same as a linear search', async () => {
  const src = `fn main() {
  var m: Map<string, int> = newMap()
  var ks: string[] = []
  for i in 0..5000 {
    let k = "k{(i * 7919) % 5000}"
    m.set(k, i)
    ks.push(k)
  }
  for i in 0..5000 { m.set(ks[i], m.get(ks[i]).or(0) + 1) }
  var bad = 0
  let keys = m.keys()
  let vals = m.values()
  for i in 0..5000 {
    var want = -1
    for j in 0..keys.len { if keys[j] == ks[i] { want = j } }
    if want < 0 || vals[want] != i + 1 || !m.has(ks[i]) { bad += 1 }
  }
  print("{m.len} {bad} {keys[0]} {keys[4999]} {m.has("nope")} {m.get("nope").or(-7)}")
}`
  assert.deepEqual(await lines(src), ['5000 0 k0 k2081 false -7'])
})

test('map: int, i64, bool, float (0.0 == -0.0), tuple, enum and array keys', async () => {
  const src = `type Dir = | North | East | At(int, int)
fn main() {
  var a: Map<int, int> = newMap()
  for i in 0..100 { a.set(i * 65536, i) }
  var b: Map<i64, int> = newMap()
  for i in 0..20 { b.set(i64(i) * i64(4294967296), i) }
  var c: Map<float, string> = newMap()
  for i in 0..20 { c.set(float(i) / 4.0, "f{i}") }
  c.set(-0.0, "neg zero")
  var d: Map<(int, string), int> = newMap()
  for i in 0..20 { d.set((i, "x{i % 3}"), i) }
  var e: Map<Dir, int> = newMap()
  e.set(North, 1)
  e.set(East, 2)
  for i in 0..20 { e.set(At(i, i), i) }
  e.set(At(3, 3), 99)
  var f: Map<int[], int> = newMap()
  for i in 0..20 { f.set([i, i + 1], i) }
  var g: Map<bool, int> = newMap()
  g.set(true, 1)
  g.set(false, 2)
  g.set(true, 3)
  print("{a.get(65536 * 42).or(-1)} {a.len} {b.get(i64(17) * i64(4294967296)).or(-1)} {c.get(0.0).or("?")} {c.len} {c.get(2.25).or("?")}")
  print("{d.get((7, "x1")).or(-1)} {d.get((7, "x2")).or(-1)} {e.get(At(3, 3)).or(-1)} {e.get(East).or(-1)} {e.len} {f.get([5, 6]).or(-1)} {f.has([5, 5])} {g.get(true).or(-1)} {g.len}")
}`
  assert.deepEqual(await lines(src), ['42 100 17 neg zero 20 f9', '7 -1 99 2 22 5 false 3 2'])
})

test('map: a type with its own equals is found by it (hash stays consistent with ==)', async () => {
  const src = `type Name = { s: string }
fn Name.equals(a: Name, b: Name): bool => a.s.lower() == b.s.lower()
fn main() {
  var m: Map<Name, int> = newMap()
  for i in 0..30 { m.set(Name { s: "n{i}" }, i) }
  m.set(Name { s: "N7" }, 70)
  print("{m.len} {m.get(Name { s: "n7" }).or(-1)} {m.get(Name { s: "N29" }).or(-1)}")
}`
  assert.deepEqual(await lines(src), ['30 70 29'])
})

test('map: the hash index is not part of the value a program sees', async () => {
  const src = `fn main() {
  var m: Map<string, int> = newMap()
  for i in 0..10 { m.set("k{i}", i) }
  print(m)
}`
  assert.deepEqual(await lines(src), ['{"k0": 0, "k1": 1, "k2": 2, "k3": 3, "k4": 4, "k5": 5, "k6": 6, "k7": 7, "k8": 8, "k9": 9}'])
  const r = await runTin('fn main() {\n  var m: Map<string, int> = newMap()\n  print(m.__index.len)\n}')
  assert.equal(r.kind, 'compile')
  assert.match(r.error!, /no field '__index'/)
  assert.doesNotMatch(r.error!, /fields: .*__index/)
})
