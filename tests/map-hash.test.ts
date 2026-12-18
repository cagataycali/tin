// The hash index under Map and Set (src/prelude.ts): string hashing and == read eight bytes at a time, the index keeps
// each key's hash beside its entry, growing and removing move slots by those hashes. Every case is checked against a
// JavaScript Map or plain counting: lengths 0 to 80 with one byte changed anywhere, equal strings in separate blocks,
// non-ASCII and empty keys, keys whose hashes collide, growth through many sizes, removes then reinserts.

import { test } from 'node:test'
import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { mkdtempSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { lines, onInstance } from './helpers.ts'

const tin = join(import.meta.dirname, '..', 'bin', 'tin')

test('string ==: every length to 80, one byte changed at every position, equal text in separate blocks', async () => {
  const src = `fn main() {
  var bad = 0
  var pairs = 0
  for n in 0..81 {
    let a = "x".repeat(n)
    let b = "x".repeat(n)
    if a != b || !(a == b) { bad += 1 }
    if n > 0 && a == "x".repeat(n - 1) { bad += 1 }
    for p in 0..n {
      let c = a.slice(0, p) + "y" + a.slice(p + 1, n)
      if a == c || c == a || !(c == a.slice(0, p) + "y" + a.slice(p + 1, n)) { bad += 1 }
      pairs += 1
    }
  }
  print("{bad} {pairs}")
}`
  assert.deepEqual(await lines(src), ['0 3240'])
})

test('map: keys of every length to 80 that differ in one byte are distinct entries, found from fresh copies', async () => {
  const src = `fn main() {
  var m: Map<string, int> = newMap()
  var want = 0
  for n in 0..81 {
    let a = "k".repeat(n)
    m.set(a, n * 1000)
    want += 1
    for p in 0..n {
      m.set(a.slice(0, p) + "#" + a.slice(p + 1, n), n * 1000 + p + 1)
      want += 1
    }
  }
  var bad = 0
  for n in 0..81 {
    let a = "k".repeat(n)
    if m.get("k".repeat(n)).or(-1) != n * 1000 { bad += 1 }
    for p in 0..n {
      if m.get(a.slice(0, p) + "#" + a.slice(p + 1, n)).or(-1) != n * 1000 + p + 1 { bad += 1 }
      if m.has(a.slice(0, p) + "%" + a.slice(p + 1, n)) { bad += 1 }
    }
  }
  print("{m.len} {want} {bad} {m.get("").or(-1)} {m.has("k".repeat(81))}")
}`
  assert.deepEqual(await lines(src), ['3321 3321 0 0 false'])
})

test('map: the empty string, non-ASCII and long keys, the same bytes at another length', async () => {
  const keys = ['', 'é', 'ée', '日本', '日本語のキー', '😀', '😀😀😀', 'naïve café', 'a', 'a\\0', 'ab', 'ab\\0', 'Ω'.repeat(30), 'https://example.com/catalog/items/12345/details?lang=en', 'https://example.com/catalog/items/12346/details?lang=en', 'z'.repeat(64), 'z'.repeat(65)]
  const lit = (k: string) => `"${k}"`
  const src = `fn main() {
  var m: Map<string, int> = newMap()
  var s: Set<string> = newSet()
${keys.map((k, i) => `  m.set(${lit(k)}, ${i})\n  s.add(${lit(k)})\n  s.add(${lit(k)})`).join('\n')}
  var bad = 0
${keys.map((k, i) => `  if m.get(${lit(k)}).or(-1) != ${i} || !s.has(${lit(k)}) { bad += 1 }`).join('\n')}
  print("{m.len} {s.len} {bad} {m.has("日")} {s.has("😀😀")} {m.get("a").or(-1)} {m.get("a\\0").or(-1)}")
  print(m.keys().len)
  m.remove("")
  m.remove("日本")
  print("{m.len} {m.has("")} {m.get("日本語のキー").or(-1)} {m.keys()[0]}")
}`
  assert.deepEqual(await lines(src), [`${keys.length} ${keys.length} 0 false false 8 9`, `${keys.length}`, `${keys.length - 2} false 4 é`])
})

test('map: keys whose hashes collide (a type hashing to three values) under random sets and removes, as a JavaScript Map', async () => {
  let seed = 11
  const rand = (n: number) => ((seed = (seed * 1103515245 + 12345) >>> 0) % n)
  const ref = new Map<number, number>()
  const ops: string[] = []
  const expect: string[] = []
  for (let i = 0; i < 2500; i++) {
    const k = rand(90)
    const r = rand(5)
    if (r === 0) {
      ops.push(`print(m.remove(K { v: ${k} }))`)
      expect.push(ref.has(k) ? `Some(${ref.get(k)})` : 'None')
      ref.delete(k)
    } else if (r === 1) {
      ops.push(`print(m.get(K { v: ${k} }).or(-1))`)
      expect.push(String(ref.get(k) ?? -1))
    } else {
      ops.push(`m.set(K { v: ${k} }, ${i})`)
      ref.set(k, i)
    }
    if (i % 200 === 0) {
      ops.push('print("{m.len} {m.keys().map(k => k.v)}")')
      expect.push(`${ref.size} [${[...ref.keys()].join(', ')}]`)
    }
  }
  ops.push('print(m.values())')
  expect.push(`[${[...ref.values()].join(', ')}]`)
  const src = `type K = { v: int }
fn K.hash(k: K): int => k.v % 3
fn main() {
  var m: Map<K, int> = newMap()
${ops.map((o) => '  ' + o).join('\n')}
}
`
  assert.deepEqual(await lines(src), expect)
})

test('map and set: growth through every size to 700, string and int keys, then removes in three orders and reinserts', async () => {
  const src = `fn check(n: int): int {
  var ms: Map<string, int> = newMap()
  var mi: Map<int, int> = newMap()
  var s: Set<string> = newSet()
  for i in 0..n {
    let k = (i * 7919) % n
    ms.set("key-{k}", k)
    mi.set(k * 65536, k)
    s.add("key-{k}")
  }
  var bad = 0
  for k in 0..n {
    if ms.get("key-{k}").or(-1) != k || mi.get(k * 65536).or(-1) != k || !s.has("key-{k}") { bad += 1 }
  }
  if ms.has("key-{n}") || mi.has(n * 65536) || s.has("key-{n}") || ms.len != n || mi.len != n || s.len != n { bad += 1 }
  // remove every other key front to back, then the rest back to front: the index stays whole
  for k in 0..n { if k % 2 == 0 { if ms.remove("key-{k}").or(-1) != k || mi.remove(k * 65536).or(-1) != k || !s.remove("key-{k}") { bad += 1 } } }
  for k in 0..n {
    let has = k % 2 == 1
    if ms.has("key-{k}") != has || mi.has(k * 65536) != has || s.has("key-{k}") != has { bad += 1 }
  }
  var k = n - 1
  while k >= 0 {
    if k % 2 == 1 { ms.remove("key-{k}"); mi.remove(k * 65536); s.remove("key-{k}") }
    k -= 1
  }
  if ms.len != 0 || mi.len != 0 || s.len != 0 { bad += 1 }
  // reinserted keys come back in their new order
  for i in 0..n { ms.set("key-{n - 1 - i}", i); mi.set(n - 1 - i, i); s.add("key-{n - 1 - i}") }
  for i in 0..n {
    if ms.get("key-{n - 1 - i}").or(-1) != i || mi.get(n - 1 - i).or(-1) != i || !s.has("key-{n - 1 - i}") { bad += 1 }
  }
  if n > 0 && (ms.keys()[0] != "key-{n - 1}" || s.values()[n - 1] != "key-0") { bad += 1 }
  bad
}
fn main() {
  var bad = 0
  for n in 0..700 { bad += check(n) }
  print(bad)
}`
  assert.deepEqual(await lines(src), ['0'])
})

test('set: random adds, removes and has against a JavaScript Set, in order', async () => {
  let seed = 5
  const rand = (n: number) => ((seed = (seed * 1103515245 + 12345) >>> 0) % n)
  const ref = new Set<string>()
  const ops: string[] = []
  const expect: string[] = []
  for (let i = 0; i < 3000; i++) {
    const k = rand(4) === 0 ? `long key number ${rand(40)} with more than forty bytes in it` : `s${rand(80)}`
    const r = rand(4)
    if (r === 0) {
      ops.push(`print(s.remove("${k}"))`)
      expect.push(String(ref.has(k)))
      ref.delete(k)
    } else if (r === 1) {
      ops.push(`print(s.has("${k}"))`)
      expect.push(String(ref.has(k)))
    } else {
      ops.push(`s.add("${k}")`)
      ref.add(k)
    }
  }
  ops.push('print(s.values())')
  expect.push(`[${[...ref].map((x) => `"${x}"`).join(', ')}]`)
  const src = `fn main() {\n  var s: Set<string> = newSet()\n${ops.map((o) => '  ' + o).join('\n')}\n}\n`
  assert.deepEqual(await lines(src), expect)
})

test('map: a big map that came from JavaScript (no index yet) is found by scanning, then indexed by its first set', () => {
  const dir = mkdtempSync(join(tmpdir(), 'tin-maphash-'))
  writeFileSync(join(dir, 'm.mjs'), `export const big = () => Object.fromEntries(Array.from({ length: 40 }, (_, i) => ['k' + i, i]))
export const pairs = () => Array.from({ length: 30 }, (_, i) => [i * 3, 'v' + i])
`)
  writeFileSync(join(dir, 'main.tin'), `import js "./m.mjs"
extern fn big(): Map<string, int>
extern fn pairs(): Map<int, string>
fn main() {
  var m = big()
  print("{m.get("k17").or(-1)} {m.has("k40")} {m.len}")
  m["new"] = 99
  var bad = 0
  for i in 0..40 { if m.get("k{i}").or(-1) != i { bad += 1 } }
  print("{bad} {m.get("new").or(-1)} {m.len} {m.remove("k0")} {m.has("k0")} {m.get("k39").or(-1)}")
  var p = pairs()
  p.set(1, "one")
  print("{p.get(87).or("?")} {p.get(1).or("?")} {p.has(2)} {p.len}")
}
`)
  const out = execFileSync(tin, ['run', join(dir, 'main.tin')], { encoding: 'utf8' })
  assert.deepEqual(out.trimEnd().split('\n'), ['17 false 40', '0 99 41 Some(0) false 39', 'v29 one false 31'])
})

test('consecutive integer keys survive copies, edits at both ends, gaps and signed wraparound', async () => {
  const src = `fn main() {
  var m: Map<int, string[]> = newMap()
  for i in 0..13 { m[i - 6] = ["{i}"] }
  var copy = m
  copy[0] = ["new"]
  print(copy.remove(-6))
  print(copy.remove(6))
  print("{copy[0]} {m[0]} {copy[-5]} {copy[5]} {copy.has(-6)} {copy.has(6)}")
  print(copy.remove(1))
  copy[1] = ["again"]
  print("{copy.keys()} {copy[1]} {copy[2]}")
  m[-8] = ["gap"]
  print("{m[-8]} {m[-6]} {m[6]} {m.get(-7)}")
  var edge: Map<int, int> = newMap()
  let keys = [2147483644, 2147483645, 2147483646, 2147483647, -2147483648, -2147483647, -2147483646, -2147483645, -2147483644]
  for i, k in keys { edge[k] = i }
  print("{edge[2147483647]} {edge[-2147483648]} {edge.has(0)} {edge.has(-2147483643)}")
  edge.remove(2147483644)
  edge.remove(-2147483644)
  edge[-2147483644] = 88
  print("{edge[2147483645]} {edge[-2147483644]} {edge.len}")
}`
  assert.deepEqual(await lines(src), [
    'Some(["0"])', 'Some(["12"])', '["new"] ["6"] ["1"] ["11"] false false', 'Some(["7"])',
    '[-5, -4, -3, -2, -1, 0, 2, 3, 4, 5, 1] ["again"] ["8"]',
    '["gap"] ["0"] ["12"] None', '3 4 false false', '1 88 8',
  ])
})

test('consecutive integer keys avoid the hash table that sparse keys need', async () => {
  const bytes = async (step: number) => {
    let memory!: WebAssembly.Memory
    const undo = onInstance((ex) => (memory = ex.memory))
    try {
      const out = await lines(`fn main() {
  var m: Map<int, int> = newMap()
  for i in 0..50000 { m[i * ${step} - 1000] = i }
  print("{m.len} {m[49999 * ${step} - 1000]}")
}`)
      assert.deepEqual(out, ['50000 49999'])
      return memory.buffer.byteLength
    } finally { undo() }
  }
  const dense = await bytes(1)
  const sparse = await bytes(3)
  assert.ok(dense < sparse, `dense ${dense}, sparse ${sparse}`)
})

test('sparse int keys keep their high bit and colliding i64 keys still compare in full', async () => {
  // An i64 whose halves are equal hashes to zero. It needs a key comparison even
  // when its entire stored hash matches. A 32-bit int cannot have this collision.
  const src = `fn key(i: int): i64 => i64(i) * i64(4294967297)
fn main() {
  var wide: Map<i64, int> = newMap()
  var narrow: Map<int, int> = newMap()
  for i in 0..256 {
    wide[key(i)] = i
    narrow[i] = i
    narrow[-2147483648 + i] = -i
  }
  for i in 0..256 {
    if i % 3 == 0 {
      wide.remove(key(i))
      narrow.remove(-2147483648 + i)
    } else {
      wide[key(i)] = wide[key(i)] + 1
      narrow[-2147483648 + i] = narrow[-2147483648 + i] - 1
    }
  }
  var bad = 0
  for i in 0..256 {
    if narrow[i] != i { bad += 1 }
    let v = if i % 3 == 0 { 0 } else { i + 1 }
    if wide.get(key(i)).or(0) != v || narrow.get(-2147483648 + i).or(0) != -v { bad += 1 }
  }
  print("{bad} {wide.len} {narrow.len}")
}`
  assert.deepEqual(await lines(src), ['0 170 426'])
})
