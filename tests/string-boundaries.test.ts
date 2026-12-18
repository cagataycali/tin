// URL components and string boundaries in the prelude. Check the byte tables and the
// short copies against independent JavaScript operations, including full UTF-8 sequences.
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { lines, runTin } from './helpers.ts'
import { PRELUDE } from '../src/prelude.ts'

test('encodeUri uses the unreserved set for all bytes and encodes UTF-8 in uppercase', async () => {
  // A fixed-length table matters even for bytes that cannot start a valid UTF-8 character.
  const widths = PRELUDE.match(/let widths = __ptr\("([13]+)"\)/)?.[1]
  const ascii = Array.from({ length: 256 }, (_, i) => String.fromCharCode(i))
  assert.equal(widths, ascii.map(c => /[a-zA-Z0-9._~-]/.test(c) ? '1' : '3').join(''))
  const chars = [...Array.from({ length: 2049 }, (_, i) => i), 0x20ac, 0xd7ff, 0xe000, 0xffff, 0x10000, 0x10ffff]
  const expected = encodeURIComponent(String.fromCodePoint(...chars)).replace(/[!'()*]/g, c => '%' + c.charCodeAt(0).toString(16).toUpperCase())
  assert.deepEqual(await lines(`fn main() {
  var text = ""
  for i in 0..2049 { text = text + str(char(i)) }
  for i in [8364, 55295, 57344, 65535, 65536, 1114111] { text = text + str(char(i)) }
  let plain = "A-0.z_~".repeat(20)
  print(encodeUri(text))
  print(encodeUri(plain))
  print(plain)
  print(encodeUri("").len)
}`), [expected, 'A-0.z_~'.repeat(20), 'A-0.z_~'.repeat(20), '0'])
})

test('trim and slice preserve character boundaries around every short copy length', async () => {
  const rows = await lines(`fn main() {
  for i in 0..41 {
    let s = "x".repeat(i)
    let t = "  \\r\\n\\t" + s + "\\t  "
    print("[{t.trim()}][{t.slice(5, t.len - 3)}]")
  }
  print(" \\t😄é \\r\\n".trim() + "!")
  print("a😄b".slice(-1, 5) + "a😄b".slice(5, 99))
}`)
  assert.deepEqual(rows, [...Array.from({length: 41}, (_, i) => `[${'x'.repeat(i)}][${'x'.repeat(i)}]`), '😄é\u00a0!', 'a😄b'])
  for (const i of [2, 3, 4]) for (const [a, b] of [[i, 5], [1, i], [i, 0]]) {
    const result = await runTin(`fn main() { print("a😄b".slice(${a}, ${b})) }`)
    assert.equal(result.kind, 'panic')
    assert.ok(result.error?.includes(`slice(${a}, ${b}): byte ${i} is inside a character`), result.error)
  }
})

test('ASCII case conversion covers each byte, each tail and Unicode at each alignment', async () => {
  const all = Array.from({ length: 128 }, (_, i) => String.fromCharCode(i)).join('')
  const input = [
    ...Array.from({ length: 100 }, (_, i) => all.slice(30, 30 + i)),
    ...Array.from({ length: 64 }, (_, i) => 'a'.repeat(i) + all + 'Z'.repeat(i)),
    ...Array.from({ length: 64 }, (_, i) => 'Z'.repeat(i) + 'éÑΩя🐾' + 'a'.repeat(64 - i)),
  ]
  const hex = (s: string) => Buffer.from(s).toString('hex')
  const encoded = input.map(hex)
  const got = await lines(`fn main() {
  for i in 0..${input.length} {
    let s = hexBytes(readLine().unwrap()).unwrap().text().unwrap()
    print(s.lower().bytes().hex() + " " + s.upper().bytes().hex())
  }
}`, { input: async () => encoded.shift() ?? null })
  assert.deepEqual(got, input.map(s => hex(s.toLowerCase()) + ' ' + hex(s.toUpperCase())))
})
