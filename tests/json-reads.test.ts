// Reading a part of a Json where it is (j.items().len, j.field("k").asInt(), for x in j.items(): src/checker.ts,
// "Json reads") prints what the copying reads printed: the expected text below is the output of the compiler before
// the change, on every shape of tests/poison/json-reads.tin (which also runs with freed memory poisoned).
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { runTin } from './helpers.ts'
import { analyze, hover } from '../src/analysis.ts'

const WANT = [
  "6",
  "0",
  "Some(1) Some(\"ada\") Some(false) Some(2.5) 2 0 0",
  "Some(2) Some(\"bo\") Some(true) None 0 1 0",
  "Some(3) None None None 0 0 0",
  "None None None None 0 0 0",
  "None None None None 0 0 0",
  "None None None None 0 0 0",
  "tag 0.0 \"a\"",
  "tag 0.1 \"b\"",
  "id",
  "name",
  "ok",
  "score",
  "tags",
  "id",
  "tags",
  "3",
  "{\"id\":2,\"name\":\"bo\",\"ok\":true,\"tags\":{\"x\":1}}",
  "Some(1) 1 5",
  "Some(2) 1 4",
  "Some(3) 1 2",
  "None 1 0",
  "None 1 0",
  "None 1 0",
  "{\"gone\":null}",
  "Some(\"bo\")",
  "[4, -1, 4, -2, 0]",
  "None Some(\"two\") 1 4",
  "[2, \"bo\", true, {\"x\":1}, 1, 2, 3]",
  "5"
]

test('in-place Json reads print what copying reads printed', async () => {
  const r = await runTin(readFileSync(new URL('./poison/json-reads.tin', import.meta.url), 'utf8'))
  assert.deepEqual(r.out.trimEnd().split('\n'), WANT)
})

test('a loop whose body can change the Json it walks still walks what it held', async () => {
  const r = await runTin('fn main() {\n  var d = Arr([Num(1.0), Num(2.0)])\n  for x in d.items() {\n    d = Null\n    print("{x} {d.items().len}")\n  }\n}\n')
  assert.equal(r.out, '1 0\n2 0\n')
})

test('the editor still names every method of an in-place read', () => {
  const src = 'fn main() {\n  let j = parseJson("[1]").unwrap()\n  print(j.field("a").asInt())\n  print(j.field("a").items().len)\n}\n'
  const a = analyze(src, 'm.tin')
  assert.match(hover(a, src.indexOf('asInt'))!.markdown, /fn Json\.asInt/)
  assert.match(hover(a, src.indexOf('items'))!.markdown, /fn Json\.items/)
})
