// parseJson, Json.stringify and the field readers work in place (src/prelude.ts, "json"): the parser keeps its place in
// locals, makes each array and object at its end and shares a repeated key (and true and false) from a table; the
// writer stores a short string as two words; a key is compared by length, then by two loads. What they give is still
// what JavaScript's JSON.parse and JSON.stringify give, checked here on the shapes those paths take; the blocks a parse
// holds are counted (shared keys), and no parse that fails part way leaves a block behind, poisoned frees or not.

import { test } from 'node:test'
import assert from 'node:assert/strict'
import { compile } from '../src/compiler.ts'
import { instantiate } from '../src/runtime.ts'
import { lines, main, onInstance } from './helpers.ts'

/** Run a Tin program once per input line (fed through input()). */
async function each(body: string, inputs: string[]): Promise<string[]> {
  const queue = [...inputs]
  return lines(main(`for _ in 0..${inputs.length} {\n  let t = input("")\n${body}\n}`), { input: async () => queue.shift()! })
}

const SPECIAL = ['"', '\\', '\n', '\u0001', '\u001f', '\t', 'é', '😀', '\u007f']

test('a string with an escape, a quote or a control byte at any place of a word reads and writes as JavaScript does', async () => {
  const texts: string[] = []
  for (let len = 0; len <= 20; len++) {
    for (let at = 0; at < Math.max(len, 1); at++) {
      for (const c of SPECIAL) {
        const s = Array.from({ length: len }, (_, i) => (i === at ? c : String.fromCharCode(97 + (i % 26)))).join('')
        texts.push(JSON.stringify([s, { [s]: s }]))
      }
    }
  }
  const got = await each('  print(parseJson(t).unwrap().stringify())', texts)
  const bad = texts.filter((t, i) => got[i] !== JSON.stringify(JSON.parse(t)))
  assert.deepEqual(bad.slice(0, 3), [])
})

test('numbers write as JavaScript writes them, in and past int and past 10^15', async () => {
  const nums = [0, -0, 1, -1, 9, 10, 99, 100, 2147483647, 2147483648, -2147483648, -2147483649, 999999999999999, -999999999999999, 1e15, 1e16, 1e21, 0.5, -0.5, 1e-7, 123456789.125, 5e-324, 1.7976931348623157e308]
  const text = JSON.stringify(nums)
  assert.deepEqual(await each('  print(parseJson(t).unwrap().stringify())', [text]), [JSON.stringify(JSON.parse(text))])
})

test('a field read in place gives what field().asInt() and the others give, at the edges of int and with a repeated key', async () => {
  const out = await lines(main(`let j = parseJson("\\{\\"a\\":2147483647,\\"b\\":2147483648,\\"c\\":-2147483648,\\"d\\":-2147483649,\\"e\\":1.5,\\"f\\":-0.0,\\"g\\":\\"s\\",\\"h\\":true,\\"abcdefghijklmnopq\\":7}").unwrap()
  for k in ["a", "b", "c", "d", "e", "f", "g", "h", "abcdefghijklmnopq", "abcdefghijklmnopr", "zz"] {
    print("{k} {j.field(k).asInt()} {j.field(k).asInt().or(-9)} {j.field(k).asNum().or(-9.0)} {j.field(k).asStr().or("-")} {j.field(k).asBool().or(false)} {j.has(k)}")
  }
  print(j.field("a").asInt().or(0) + j.field("c").asInt().or(0))
  let o = Obj([("k", Num(1.0)), ("kk", Num(2.0)), ("k", Num(3.0))])
  print("{o.field("k").asInt().or(0)} {o.field("k")} {o.has("kk")} {o.field("kk").asNum().or(0.0)}")`))
  assert.deepEqual(out, [
    'a Some(2147483647) 2147483647 2147483647.0 - false true',
    'b None -9 2147483648.0 - false true',
    'c Some(-2147483648) -2147483648 -2147483648.0 - false true',
    'd None -9 -2147483649.0 - false true',
    'e None -9 1.5 - false true',
    'f Some(0) 0 0.0 - false true',
    'g None -9 -9.0 s false true',
    'h None -9 -9.0 - true true',
    'abcdefghijklmnopq Some(7) 7 7.0 - false true',
    'abcdefghijklmnopr None -9 -9.0 - false false',
    'zz None -9 -9.0 - false false',
    '-1',
    '3 3 true 2.0',
  ])
})

// ── blocks held ──────────────────────────────────────────────────────────

let exported: any
// (blocks are counted only where freed ones are reused and copies share: not under TIN_POISON=1 or TIN_SHARE=0)
const counting = process.env.TIN_POISON !== '1' && process.env.TIN_SHARE !== '0'
onInstance((ex) => (exported = ex))

/** Run a program's main and count the blocks the allocator has handed out and not taken back when it ends. */
async function live(src: string, args: string[], poison = false): Promise<{ out: string; blocks: number }> {
  let out = ''
  const instance = await instantiate(compile(src, 'test.tin', { poison }).wasm, { write: (t) => (out += t), args })
  const ex = exported
  let base = 0
  if (!poison) {
    const p = ex.__alloc(1)
    base = p - 8
    ex.__free(p)
  }
  // (a program that stops with exit() while it holds what it parsed)
  await instance.run().catch((e: Error) => assert.match(String(e?.message ?? e), /exit/))
  if (poison) return { out, blocks: 0 }
  const memory = new DataView(ex.memory.buffer)
  let blocks = 0
  for (let p = base; p + 8 <= memory.byteLength; ) {
    const c = memory.getUint32(p, true)
    if (c < 4 || c > 30) break
    blocks++
    p += 2 ** c
  }
  for (let c = 0; c < 32; c++) for (let q = memory.getUint32(base - 128 + c * 4, true); q; q = memory.getUint32(q + 4, true)) blocks--
  return { out, blocks }
}

const RECORDS = `fn records(n: int): string => "[" + join(range(0, n).map(i => "\\{\\"id\\":{i},\\"name\\":\\"user{i}\\",\\"tags\\":[\\"t{i % 7}\\",\\"t{i % 11}\\"],\\"score\\":{i * 7 % 1000},\\"ok\\":{i % 3 == 0}}"), ",") + "]"`

test('an array of records shares its keys, true and false: 19 blocks a record, not the 25 a block for each key and bool took', async () => {
  const src = `${RECORDS}
fn main() {
  let n = parseInt(args()[0]).or(0)
  let text = records(400)
  let j = if n > 0 { parseJson(records(n)).unwrap() } else { Null }
  print(j.items().len + text.len)
  // still held here: the parsed records
  let _ = j.stringify().len
  exit(0)
}`
  const none = await live(src, ['0'])
  const some = await live(src, ['400'])
  const perRecord = (some.blocks - none.blocks) / 400
  if (counting) assert.ok(perRecord <= 19.1, `${perRecord} blocks a record`)
})

const BAD = [
  '[1,{"a":[1,2', '{"a":[1,2]', '[{"a":1,"b":', '{"a":"\\q"}', '{"a":1 "b":2}', '[[[[[[[[[[1]]]]]]]]]', '{"a":1,"b":01}',
  '{"k":[{"k":[{"k":1}]}]', '{"k": {"k": {"k": tru}}}', '["a",', '[true,false,{"x":true,"y":fals}]', '{"x":"y","x":"z","x":}',
  // past 16 keys (the index), repeated, then broken
  '{' + Array.from({ length: 40 }, (_, i) => `"k${i % 25}":[${i},true,"s${i}"]`).join(',') + ',"k3":}',
  '{' + Array.from({ length: 40 }, (_, i) => `"k${i % 25}":{"v":${i}}`).join(',') + ',"k3":[1,2,{"z":"\\x"}]}',
]

test('a parse that fails part way frees all it built (keys, values, nested arrays, the key index), poisoned or not', async () => {
  const src = `fn main() {
  let docs = [${BAD.map((t) => JSON.stringify(t).replaceAll('{', '\\{')).join(', ')}]
  let rounds = parseInt(args()[0]).or(0)
  var t = 0
  for i in 0..rounds {
    for d in docs {
      match parseJson(d) {
        Ok(j) => t += j.stringify().len,
        Err(e) => t += e.len,
      }
    }
  }
  print(t)
}`
  const few = await live(src, ['2'])
  const many = await live(src, ['40'])
  if (counting) assert.equal(many.blocks, few.blocks)
  const poisoned = await live(src, ['40'], true)
  assert.equal(poisoned.out, many.out)
  for (const t of BAD) assert.throws(() => JSON.parse(t), undefined, t)
  const got = await each('  match parseJson(t) {\n    Ok(j) => print("ok {j}")\n    Err(e) => print(e)\n  }', BAD)
  assert.deepEqual(got.slice(0, 12), [
    "JSON: the text ends where ',' or ']' should be",
    "JSON: the text ends where ',' or '}' should be",
    'JSON: the text ends where a value should be',
    "JSON: unknown escape '\\q' at byte 6",
    "JSON: expected ',' or '}' at byte 7, found '\"'",
    "JSON: the text ends where ',' or ']' should be",
    'JSON: a number cannot start with 0 at byte 11',
    "JSON: the text ends where ',' or '}' should be",
    "JSON: expected a value at byte 18, found 't'",
    'JSON: the text ends where a value should be',
    "JSON: expected a value at byte 26, found 'f'",
    "JSON: expected a value at byte 21, found '}'",
  ])
  assert.deepEqual(got.slice(12), ["JSON: expected a value at byte 846, found '}'", "JSON: unknown escape '\\x' at byte 587"])
})
