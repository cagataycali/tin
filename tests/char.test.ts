// char: one Unicode character ('a'), s.chars() → char[], int(c) / char(n), and its errors.

import { test } from 'node:test'
import assert from 'node:assert/strict'
import { compile, CompileError } from '../src/compiler.ts'
import { lines, runTin } from './helpers.ts'

test('char literals, escapes, comparison, printing', async () => {
  const out = await lines(`fn main() {
  print('a')
  print(['a', '\\'', '\\\\', '\\u{e9}', '😀'])
  print(int('\\n'))
  print('a' < 'b' && 'z' > 'y' && 'q' == 'q' && 'q' != 'r')
  print("[{'x'}]")
  print(str('€') + "!")
  print(Some('c'))
}`)
  assert.deepEqual(out, ['a', "['a', ''', '\\', 'é', '😀']", '10', 'true', '[x]', '€!', "Some('c')"])
})

test('s.chars() decodes UTF-8 into chars, and fromChars encodes them back', async () => {
  const out = await lines(`fn main() {
  let cs = "añ€😀".chars()
  print(cs.len)
  print(cs.map((c) => int(c)))
  print(fromChars(cs) == "añ€😀")
  print(fromChars(['h', 'i']))
  print("".chars().len)
}`)
  assert.deepEqual(out, ['4', '[97, 241, 8364, 128512]', 'true', 'hi', '0'])
})

test('int(c) and char(n); char(n) refuses what is not a character', async () => {
  assert.deepEqual(await lines('fn main() {\n  print(int(\'A\'))\n  print(char(955))\n  print(char(int(\'a\') + 1))\n}'), ['65', 'λ', 'b'])
  const r = await runTin('fn main() {\n  let n = 55296\n  print(char(n))\n}')
  assert.equal(r.kind, 'panic')
  assert.match(r.error!, /not a Unicode character/)
  const c = await runTin('fn main() { print(char(-1)) }')
  assert.equal(c.kind, 'compile')
})

test('char methods, match on chars, sort/Set/Map keys', async () => {
  const out = await lines(`fn kind(c: char): string => match c {
  'a' => "first",
  ' ' => "space",
  _ => if c.isDigit() { "digit" } else { "other" },
}
fn main() {
  print("{'7'.isDigit()} {'x'.isLetter()} {'é'.isLetter()} {' '.isSpace()} {'Q'.isUpper()} {'q'.isLower()}")
  print("{'q'.upper()}{'Q'.lower()}{'é'.upper()}")
  print("{kind('a')} {kind(' ')} {kind('5')} {kind('?')}")
  print(sort("tin".chars()))
  print(setOf("hello".chars()))
  var m: Map<char, int> = newMap()
  for c in "abca".chars() { m[c] = m.getOr(c, 0) + 1 }
  print(m)
}`)
  assert.deepEqual(out, ['true true true true true true', 'QqÉ', 'first space digit other', "['i', 'n', 't']", "{'h', 'e', 'l', 'o'}", "{'a': 2, 'b': 1, 'c': 1}"])
})

test('char errors say what to write, with fixes', () => {
  const cases: [string, RegExp, string?][] = [
    ['fn main() { print(\'ab\') }\n', /a char holds one character; text goes in double quotes/, 'print("ab")'],
    ['fn main() {\n  let c = "x".chars()[0]\n  print(c == "x")\n}\n', /compares a char with a string/, "print(c == 'x')"],
    ['fn main() { print(\'a\' + 1) }\n', /a char is a character, not a number/],
    ['fn main() { print(\'a\' * \'b\') }\n', /'\*' is not defined for char/],
    ['fn main() { print("s" + \'c\') }\n', /interpolate it/],
    ['fn main() {\n  let c: char = "x"\n}\n', /expected char, found string/],
  ]
  for (const [src, re, want] of cases) {
    try {
      compile(src, 'x.tin')
      assert.fail(`expected an error: ${src}`)
    } catch (e) {
      if (!(e instanceof CompileError)) throw e
      assert.match(e.message, re, src)
      if (want) {
        const f = e.diagnostic.fix!
        assert.ok(f, `no fix: ${src}`)
        const fixed = src.slice(0, f.start) + f.text + src.slice(f.end)
        assert.ok(fixed.includes(want), fixed)
        compile(fixed, 'x.tin')
      }
    }
  }
})

test('a char crosses the agent boundary as a one-character string', async () => {
  const { schemaOf } = await import('../src/runtime.ts')
  const { meta } = compile('tool fn grade(c: char): char => c.upper()\nfn main() {}\n', 'x.tin')
  const tool = meta.tools.find((t) => t.name === 'grade')!
  assert.equal(schemaOf(meta.types, tool.params[0].type).type, 'string')
})
