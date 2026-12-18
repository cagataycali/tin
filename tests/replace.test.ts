// Check the entire replacement, including bytes copied on either side of word boundaries.
import { readFileSync } from 'node:fs'
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { lines, runTin } from './helpers.ts'

const fixture = readFileSync(new URL('./fixtures/replace.tin', import.meta.url), 'utf8')

test('string.replace counts non-overlapping matches and writes exactly the expected bytes', async () => {
  const cases: [string, string, string][] = [
    ['', 'x', 'longer'], ['no match', '🐈', ''], ['a💡b', '', '.'], ['aa', 'a', 'aaaa'],
    ['pqpqpqpqpqpqpqpqpq', 'p', ''], ['1\r\n2\r\n3\r\n4\r\n5\r\n', '\r\n', '\n'],
    ['\0a\0b\0c\0d\0e\0f\0g\0h\0', '\0', '|!'], ['abab'.repeat(30), 'aba', 'x'],
    ['猫🌱猫🌱', '🌱', '💡'], ['a💡baa💡b', 'a💡b', '漢字'], ['abc'.repeat(20), 'abc', '$&!'],
    ['aba'.repeat(30), 'abaa', 'x'], ['ab'.repeat(30), 'abab', 'x'], ['a'.repeat(51), 'aa', ''],
  ]
  for (const n of [1, 2, 3, 4, 8, 16, 17, 64]) {
    const word = 'x'.repeat(n)
    cases.push([word + 'prefix' + word.repeat(3) + 'tail', word, 'y'.repeat(n)])
  }
  // Each alignment and each tail size. The q after a p can be a false positive
  // in a word that checks for p by subtraction, since their byte values differ by 1.
  for (const [from, to] of [['p', '🐾'], ['pq', ''], ['cat', 'lion'], ['book', '📕s'], ['é', 'e'], ['茶', 'tea!'], ['💡', '*'], ['longer', '€']]) {
    for (let i = 0; i < 8; i++) for (let tail = 0; tail < 8; tail++) {
      const text = 'x'.repeat(i) + from.repeat(10) + 'q' + from + 'y'.repeat(tail)
      cases.push([text, from, to])
    }
    // A sparse run switches back to the general search. Its first match may cross a word boundary.
    for (let gap = 24; gap <= 48; gap++) cases.push([from + '-'.repeat(gap) + from.repeat(3), from, to])
  }
  const hex = (s: string) => Buffer.from(s).toString('hex')
  const input = cases.flat().map(hex)
  let i = 0
  const got = await lines(fixture, { input: async () => input[i++] ?? null })
  assert.equal(got.length, cases.length)
  for (const [j, [text, from, to]] of cases.entries()) {
    const expected = (from === '' ? [...text] : text.split(from)).join(to)
    assert.equal(got[j], hex(expected), JSON.stringify({ text, from, to }))
  }
})

test('string.replace checks the growth and the final length before allocating', async () => {
  // 65536 matches. At 32768 bytes each, adding the growth to the input length
  // overflows int. One byte more and the growth itself already overflows.
  for (const width of [32768, 32769]) {
    const input = ['61'.repeat(65536), '61', '62'.repeat(width)]
    const result = await runTin(fixture, { input: async () => input.shift() ?? null })
    assert.equal(result.kind, 'panic')
    assert.equal(result.error, 'integer overflow')
  }
})
