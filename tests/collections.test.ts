// Map's storage is hidden; Map and Set have a full API, for-loops, printing,
// and cross the JS/agent boundary as JSON objects and arrays.

import { test } from 'node:test'
import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { mkdtempSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { compile } from '../src/compiler.ts'
import { schemaOf } from '../src/runtime.ts'
import { lines, runTin } from './helpers.ts'

const tin = join(dirname(fileURLToPath(import.meta.url)), '..', 'bin', 'tin')

test('map API: keys, values, entries, getOr, remove, mapOf, printing', async () => {
  const out = await lines(`fn main() {
  var m = mapOf([("a", 1), ("b", 2), ("c", 3), ("a", 10)])
  print(m)
  print(m.keys())
  print(m.values())
  print(m.entries())
  print(m.getOr("z", -1))
  print(m.remove("b"))
  print(m.remove("b"))
  print(m)
  print(m.len)
}`)
  assert.deepEqual(out, ['{"a": 10, "b": 2, "c": 3}', '["a", "b", "c"]', '[10, 2, 3]', '[("a", 10), ("b", 2), ("c", 3)]', '-1', 'Some(2)', 'None', '{"a": 10, "c": 3}', '2'])
})

test('map API: remove keeps a big (hashed) map consistent', async () => {
  const out = await lines(`fn main() {
  var m: Map<int, int> = newMap()
  for i in 0..100 { m[i] = i * i }
  for i in 0..100 { if i % 3 == 0 { m.remove(i) } }
  var bad = 0
  for i in 0..100 {
    let want = i % 3 != 0
    if m.has(i) != want { bad += 1 }
    if want && m[i] != i * i { bad += 1 }
  }
  print("{m.len} {bad}")
}`)
  assert.deepEqual(out, ['66 0'])
})

test('for k in m, for k, v in m, and changing the map inside the loop', async () => {
  const out = await lines(`fn main() {
  var m = mapOf([("x", 1), ("y", 2)])
  for k in m { print(k) }
  for k, v in m { print("{k}={v}") }
  for k, v in m { m[k] = v * 10; m["new"] = 0 }
  print(m)
}`)
  assert.deepEqual(out, ['x', 'y', 'x=1', 'y=2', '{"x": 10, "y": 20, "new": 0}'])
})

test("Map's storage is not visible to programs", async () => {
  for (const body of ['print(m.keys[0])', 'm.keys.push("ghost")', 'print(m.__keys)', 'print(m.vals)']) {
    const r = await runTin(`fn main() {\n  var m = mapOf([("a", 1)])\n  ${body}\n}`)
    assert.equal(r.kind, 'compile', body)
  }
  const r = await runTin('fn main() {\n  var m = mapOf([("a", 1)])\n  print(m.vals)\n}')
  assert.match(r.error!, /no field 'vals'/)
  assert.doesNotMatch(r.error!, /__/)
})

test('Set: add, has, remove, size, values, union, intersect, for, printing', async () => {
  const out = await lines(`fn main() {
  var s = setOf([3, 1, 3, 2])
  s.add(9)
  s.add(1)
  print(s)
  print("{s.has(1)} {s.has(7)} {s.len}")
  print(s.remove(1))
  print(s.remove(1))
  for x in s { write("{x} ") }
  print()
  for i, x in s { write("{i}:{x} ") }
  print()
  print(s.union(setOf([100, 2])).values())
  print(s.intersect(setOf([2, 9, 5])))
  var words: Set<string> = newSet()
  for w in "a b a c b".split(" ") { words.add(w) }
  print(words)
}`)
  assert.deepEqual(out, ['{3, 1, 2, 9}', 'true false 4', 'true', 'false', '3 2 9 ', '0:3 1:2 2:9 ', '[3, 2, 9, 100]', '{2, 9}', '{"a", "b", "c"}'])
})

test('Set() and Set {} point at newSet(), with a fix', async () => {
  const r = await runTin('fn main() {\n  var s: Set<int> = Set()\n}')
  assert.match(r.error!, /a Set is made with newSet\(\) or setOf/)
})

test('Map and Set cross the JS boundary as objects, pair lists and arrays', () => {
  const dir = mkdtempSync(join(tmpdir(), 'tin-coll-'))
  writeFileSync(join(dir, 'm.mjs'), `export const stock = () => ({ tea: 2, jam: 5 })
export const total = (m) => Object.values(m).reduce((a, b) => a + b, 0)
export const byId = () => [[7, "seven"], [3, "three"], [7, "SEVEN"]]
export const tags = () => ["b", "a", "b"]
export const count = (s) => s.length
`)
  writeFileSync(join(dir, 'main.tin'), `import js "./m.mjs"
extern fn stock(): Map<string, int>
extern fn total(m: Map<string, int>): int
extern fn byId(): Map<int, string>
extern fn tags(): Set<string>
extern fn count(s: Set<string>): int
fn main() {
  var m = stock()
  m["bun"] = 1
  print(m)
  print(total(m))
  print(byId())
  let t = tags()
  print(t)
  print(t.has("a"))
  print(count(t))
}
`)
  const out = execFileSync(tin, ['run', join(dir, 'main.tin')], { encoding: 'utf8' })
  assert.deepEqual(out.trimEnd().split('\n'), ['{"tea": 2, "jam": 5, "bun": 1}', '8', '{7: "SEVEN", 3: "three"}', '{"b", "a"}', 'true', '2'])
})

test('a tool schema: Map<string, V> is an object, other keys a pair list, Set a unique array', () => {
  const src = `/// Prices.
tool fn price(stock: Map<string, float>, ids: Map<int, bool>, tags: Set<string>): int => stock.len
fn main() {}
`
  const { meta } = compile(src, 'x.tin')
  const tool = meta.tools.find((t) => t.name === 'price')!
  const props = Object.fromEntries(tool.params.map((p) => [p.name, schemaOf(meta.types, p.type)])) as any
  assert.deepEqual(props.stock, { type: 'object', additionalProperties: { type: 'number' } })
  assert.equal(props.ids.type, 'array')
  assert.deepEqual(props.ids.items.prefixItems, [{ type: 'integer' }, { type: 'boolean' }])
  assert.deepEqual(props.tags, { type: 'array', items: { type: 'string' }, uniqueItems: true })
})
