// Map after remove (QA lane): a map that shrank keeps its hash index, so later sets, gets and
// removes must use it; remove moves entries in place. Checked against a JavaScript Map.

import { test } from 'node:test'
import assert from 'node:assert/strict'
import { lines } from './helpers.ts'

test('map: a key set after removes is found again, not added twice (QA repro)', async () => {
  // repro: 10 sets, 5 removes, then m["new"] = 1; has("new") was false and a second set made a duplicate key
  const src = 'fn main() {\n  var m: Map<string, int> = newMap()\n  for i in 0..10 { m["k{i}"] = i }\n  for i in 0..5 { m.remove("k{i}") }\n  m["new"] = 1\n  print(m.has("new"))\n  m["new"] = 2\n  print(m.len)\n  print(m)\n}\n'
  assert.deepEqual(await lines(src), ['true', '6', '{"k5": 5, "k6": 6, "k7": 7, "k8": 8, "k9": 9, "new": 2}'])
})

test('map: random sets and removes agree with a JavaScript Map, in order', async () => {
  let seed = 7
  const rand = (n: number) => ((seed = (seed * 1103515245 + 12345) >>> 0) % n)
  const ref = new Map<string, number>()
  const ops: string[] = []
  const expect: string[] = []
  for (let i = 0; i < 3000; i++) {
    const k = `k${rand(60)}`
    if (rand(3) === 0) {
      ops.push(`print(m.remove("${k}"))`)
      expect.push(ref.has(k) ? `Some(${ref.get(k)})` : 'None')
      ref.delete(k)
    } else {
      ops.push(`m["${k}"] = ${i}`)
      ref.set(k, i)
    }
    if (i % 250 === 0) {
      ops.push('print("{m.len} {m.keys()}")')
      expect.push(`${ref.size} [${[...ref.keys()].map((x) => `"${x}"`).join(', ')}]`)
    }
  }
  ops.push('print(m)')
  expect.push(`{${[...ref].map(([k, v]) => `"${k}": ${v}`).join(', ')}}`)
  const src = `fn main() {\n  var m: Map<string, int> = newMap()\n${ops.map((o) => '  ' + o).join('\n')}\n}\n`
  assert.deepEqual(await lines(src), expect)
})

test('map: removing values that own memory frees them and keeps the rest intact', async () => {
  const src = 'type Big = { xs: int[], name: string }\nfn main() {\n  var m: Map<string, Big> = newMap()\n  for round in 0..30 {\n    for i in 0..200 { m["k{i}"] = Big { xs: [i, round], name: "n{i}" } }\n    for i in 0..199 { m.remove("k{i}") }\n  }\n  print(m)\n}\n'
  assert.deepEqual(await lines(src), ['{"k199": Big { xs: [199, 29], name: "n199" }}'])
})

test('map entries change in place as statements: m[k].push(x), m[k][j] = v, m[k].f += 1, f(&m[k]) (QA repro)', async () => {
  // repro: arrs["x"].push(3) and mm["a"]["b"] = 1 changed a copy and were silently lost
  const src = `type Stat = { n: int, tags: string[] }
fn addZero(xs: inout int[]) { xs.push(0) }
fn bump(m: inout Map<string, Stat>, k: string) {
  m[k].n += 1
  m[k].tags.push("t{m[k].n}")
}
fn main() {
  var groups: Map<int, int[]> = newMap()
  for w in [1, 2, 3, 4, 5, 6] {
    if !groups.has(w % 3) { groups[w % 3] = [] }
    groups[w % 3].push(w)
  }
  groups[1][0] = 10
  addZero(&groups[2])
  print(groups)
  var mm: Map<string, Map<string, Map<string, int>>> = newMap()
  mm["a"] = newMap()
  mm["a"]["b"] = newMap()
  mm["a"]["b"]["c"] = 1
  mm["a"]["b"]["c"] += 41
  print(mm)
  var st: Map<string, Stat> = newMap()
  st["x"] = Stat { n: 0, tags: [] }
  bump(&st, "x")
  bump(&st, "x")
  print(st)
  var sets: Map<string, Set<int>> = newMap()
  sets["a"] = newSet()
  sets["a"].add(3)
  var ms = [mapOf([("a", [1])])]
  ms[0]["a"].push(2)
  print("{sets} {ms}")
}`
  assert.deepEqual(await lines(src), [
    '{1: [10, 4], 2: [2, 5, 0], 0: [3, 6]}',
    '{"a": {"b": {"c": 42}}}',
    '{"x": Stat { n: 2, tags: ["t1", "t2"] }}',
    '{"a": {3}} [{"a": [1, 2]}]',
  ])
})

test('changing a map entry inside an expression is an error, not a silent change to a copy', async () => {
  const src = 'fn main() {\n  var m: Map<string, int[]> = newMap()\n  m["a"] = [1, 2]\n  let last = m["a"].pop()\n}\n'
  await assert.rejects(lines(src), /cannot pop from a map entry inside an expression: it would change a copy/)
})

test('== on Maps and Sets ignores insertion order, and hashing agrees (QA repro)', async () => {
  // repro: mapOf([("x", 1), ("y", 2)]) == mapOf([("y", 2), ("x", 1)]) and setOf([1, 2]) == setOf([2, 1]) were false
  const src = `fn main() {
  print(mapOf([("x", 1), ("y", 2)]) == mapOf([("y", 2), ("x", 1)]))
  print(setOf([1, 2]) == setOf([2, 1]))
  print(mapOf([("a", [1])]) == mapOf([("a", [2])]))
  print(mapOf([("a", 1)]) != mapOf([("a", 1), ("b", 2)]))
  var seen: Set<Set<int>> = newSet()
  seen.add(setOf([1, 2]))
  seen.add(setOf([2, 1]))
  var mm: Map<Map<string, int>, string> = newMap()
  mm[mapOf([("a", 1), ("b", 2)])] = "first"
  mm[mapOf([("b", 2), ("a", 1)])] = "second"
  print("{seen.len} {mm.len} {mm}")
}`
  assert.deepEqual(await lines(src), ['true', 'true', 'false', 'true', '1 1 {{"a": 1, "b": 2}: "second"}'])
})
