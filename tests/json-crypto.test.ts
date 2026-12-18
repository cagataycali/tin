// std JSON, SHA-256 and HMAC, written in Tin: what the model providers in Tin are built on.
// JSON is checked against JavaScript's JSON.parse/JSON.stringify on every tape in tests/tapes
// (real model traffic) plus edge cases; hashes against the published test vectors.

import { test } from 'node:test'
import assert from 'node:assert/strict'
import { readdirSync, readFileSync } from 'node:fs'
import { createHash, createHmac } from 'node:crypto'
import { lines, main } from './helpers.ts'

/** Run a Tin program once per input line (fed through input()). */
async function each(body: string, inputs: string[]): Promise<string[]> {
  const queue = [...inputs]
  return lines(main(`for _ in 0..${inputs.length} {\n  let t = input("")\n${body}\n}`), { input: async () => queue.shift()! })
}

test('JSON: parse then stringify gives what JavaScript gives, on every tape and edge case', async () => {
  const dir = new URL('./tapes/', import.meta.url)
  const texts = readdirSync(dir).filter((f) => f.endsWith('.json')).map((f) => JSON.stringify(JSON.parse(readFileSync(new URL(f, dir), 'utf8'))))
  const edge = [
    ' { "a" : [ 1 , 2.5e3 , -0.125 , 1e21 , 1e-7 , 0 ] , "b" : "\\u00e9\\ud83d\\ude00\\n\\t\\"\\\\\\/" } ',
    '"\\u0001\\u001f\\b\\f"', '[]', '{}', '[[[]]]', 'null', 'true', '12345678901234', '-0', '{"a":1,"a":2}',
    // whole numbers JavaScript writes in full up to 10^21, the shortest digits then zeros past 2^53
    '[1e15, 999999999999999, 1e16, -1e16, 1e20, 123456789012345680000, 9007199254740993, 1.5e17, 1e22, -2147483649]',
    // numbers read straight from their digits (at most 15, at most 22 after the point) and the rest the host reads
    '[0.1, 12.5, -0.30000000000000004, 123456789012345, 1234567890123456, 999999999999999.9, 0.000001, 4.35, 3.141592653589793, 0.12345678901234, 12345678901234.5, 0.0000000000000000000001, -0.0]',
  ]
  const all = [...texts, ...edge]
  const got = await each('  print(parseJson(t).unwrap().stringify())', all)
  assert.equal(got.length, all.length)
  all.forEach((t, i) => assert.equal(got[i], JSON.stringify(JSON.parse(t)), `input ${i}: ${t.slice(0, 80)}`))
})

// stringify writes into a block of its own and skips eight plain bytes at a time; parse reads plain strings straight
// from the text and finds a repeated key by an index past 16 keys: random strings put escapes, quotes, control bytes
// and multi-byte characters at every offset of a word, and objects of many keys repeat some
test('JSON: 2,000 random strings and objects of up to 60 keys read and write as JavaScript reads and writes them', async () => {
  let seed = 7
  const r = () => (seed = (seed * 1103515245 + 12345) % 2147483648) / 2147483648
  const pool = ['a', 'b', 'Z', ' ', '"', '\\', '\n', '\t', '\u0001', '\u001f', 'é', '😀', '\u2028', 'x', '/', '\u007f']
  const str = () => Array.from({ length: Math.floor(r() * 40) }, () => pool[Math.floor(r() * pool.length)]).join('')
  const texts: string[] = []
  for (let i = 0; i < 2000; i++) {
    const keys = Math.floor(r() * 60)
    const pairs = Array.from({ length: keys }, (_, k) => `${JSON.stringify(r() < 0.1 ? 'k' + (k % 7) : 'k' + k)}:${r() < 0.5 ? JSON.stringify(str()) : Math.floor(r() * 2e6) - 1e6}`)
    texts.push(`[${JSON.stringify(str())},{${pairs.join(',')}}]`)
  }
  const got = await each('  print(parseJson(t).unwrap().stringify())', texts)
  const bad = texts.filter((t, i) => got[i] !== JSON.stringify(JSON.parse(t)))
  assert.deepEqual(bad.slice(0, 3), [])
})

test('JSON: a lone surrogate escape becomes U+FFFD (a Tin string is always UTF-8)', async () => {
  assert.deepEqual(await each('  print(parseJson(t).unwrap().asStr().unwrap().chars().map((c) => int(c)))', ['"\\ud800x"', '"\\udc00"']), ['[65533, 120]', '[65533]'])
})

test('JSON: every text JSON.parse rejects is an Err (numbers by RFC 8259)', async () => {
  const bad = ['01', '1.', '1.e5', '00.5', '-01', '-', '.5', '1e', '1e+', '+1', '0x10', 'NaN', 'Infinity', '[1,]', '{"a":1,}', "'a'", '[1 2]']
  for (const t of bad) assert.throws(() => JSON.parse(t), undefined, t)
  const got = await each('  print(parseJson(t).isErr())', bad)
  assert.deepEqual(got, bad.map(() => 'true'))
})

test('JSON: bad text is an Err that says where', async () => {
  const bad = ['[1,', '{"a" 1}', '1 2', '"abc', '{"a":}', 'tru', '"\\x"', '[01x]', '"\t"', '']
  const got = await each('  match parseJson(t) {\n    Ok(j) => print("ok {j}")\n    Err(e) => print(e)\n  }', bad)
  assert.deepEqual(got, [
    'JSON: the text ends where a value should be',
    "JSON: expected ':' at byte 5, found '1'",
    "JSON: unexpected '2' after the value at byte 2",
    'JSON: the string that starts at byte 0 never ends',
    "JSON: expected a value at byte 5, found '}'",
    "JSON: expected a value at byte 0, found 't'",
    "JSON: unknown escape '\\x' at byte 1",
    'JSON: a number cannot start with 0 at byte 1',
    'JSON: a control character (byte 9) inside a string at byte 1; write it as an escape',
    'JSON: the text ends where a value should be',
  ])
})

test('JSON: reading and building values', async () => {
  assert.deepEqual(await lines(main(`let j = parseJson("\\{\\"usage\\": \\{\\"input_tokens\\": 12}, \\"content\\": [\\{\\"type\\": \\"text\\", \\"text\\": \\"hi\\"}]}").unwrap()
print(j.field("usage").field("input_tokens").asInt())
print(j.field("content").item(0).field("text").asStr().or(""))
print(j.field("nope").field("deeper").isNull())
print(j.field("content").items().len)
print(j.has("usage"))
print(parseJson("\\{\\"a\\": 1, \\"a\\": 2}").unwrap().field("a"))
let built = Obj([("model", Str("m")), ("max_tokens", Num(64.0))]).with("stream", Bool(true)).with("model", Str("n"))
print(built)
print(built == parseJson(built.stringify()).unwrap())
print(Num(1.5).asInt())
print(jsonQuote("say \\"hi\\"\\n"))`)), [
    'Some(12)', 'hi', 'true', '1', 'true', '2', '{"model":"n","max_tokens":64,"stream":true}', 'true', 'None', '"say \\"hi\\"\\n"',
  ])
})

test('a program may reuse a library variant name (its own Num, Str, Null, Failed)', async () => {
  assert.deepEqual(await lines(`type Expr = | Num(int) | Add(Expr, Expr)
type Outcome = | Failed(string) | Null
fn eval(e: Expr): int => match e {
  Num(n) => n,
  Add(a, b) => eval(a) + eval(b),
}
fn main() {
  print(eval(Add(Num(2), Num(3))))
  print(Failed("x"))
  print(Null)
  print(parseJson("[1]").unwrap().item(0))
}`), ['5', 'Failed("x")', 'Null', '1'])
  // a type or function of that name hides the library variant too (tests/live/04-typed.tin has type Num)
  assert.deepEqual(await lines(`type Num = { value: float }
fn Str(x: int): int => x + 1
fn main() {
  print(Num { value: 1.5 }.value)
  print(Str(2))
  print(parseJson("[1, \\"a\\"]").unwrap())
}`), ['1.5', '3', '[1,"a"]'])
})

test('SHA-256 and HMAC-SHA256 match the test vectors and node:crypto', async () => {
  const inputs = ['', 'abc', 'abcdbcdecdefdefgefghfghighijhijkijkljklmklmnlmnomnopnopq', 'é€😀', 'x'.repeat(55), 'x'.repeat(56), 'x'.repeat(64), 'y'.repeat(1000)]
  const got = await each('  print(sha256(t.bytes()).hex())\n  print(hmacSha256("key".bytes(), t.bytes()).hex())\n  print(hmacSha256(t.repeat(3).bytes(), "msg".bytes()).hex())', inputs)
  const want = inputs.flatMap((t) => [
    createHash('sha256').update(t).digest('hex'),
    createHmac('sha256', 'key').update(t).digest('hex'),
    createHmac('sha256', t.repeat(3)).update('msg').digest('hex'),
  ])
  assert.deepEqual(got, want)
  assert.equal(got[3], 'ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad')
})
