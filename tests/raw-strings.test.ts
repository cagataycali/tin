// r"..." and r#"..."#: raw strings, no escapes and no {holes}, may span lines.

import { test } from 'node:test'
import assert from 'node:assert/strict'
import { lines, runTin } from './helpers.ts'
import { tokenize } from '../src/lexer.ts'
import { format } from '../src/fmt.ts'

test('raw strings keep backslashes, braces and newlines; r#"..."# holds quotes', async () => {
  assert.deepEqual(await lines(String.raw`
fn main() {
  print(r"C:\temp\{name}")
  print(r#"{"cmd": "go", "n": 1}"#)
  let two = r"a
b"
  print(two.len)
  print(r"" == "")
  print(r"\n".len)
  let x = 5
  print("{x} {r"{x}"}")
}`), ['C:\\temp\\{name}', '{"cmd": "go", "n": 1}', '3', 'true', '2', '5 {x}'])
})

test('raw strings: tokens, errors, and fmt leaves them alone', async () => {
  const [t] = tokenize('r#"a"b"#')
  assert.deepEqual([t.kind, t.parts, t.e], ['str', ['a"b'], 8])
  let r = await runTin('fn main() { print(r"open) }')
  assert.match(r.error!, /unterminated raw string/)
  r = await runTin('fn main() { print(r#"open") }')
  assert.match(r.error!, /unterminated raw string[\s\S]*ends at the next "#/)
  // `r "x"` with a space is still a name and a string
  r = await runTin('fn main() { let r = 1\n print(r "x") }')
  assert.equal(r.kind, 'compile')
  const src = 'fn main() {\n  let j = r#"{"a": [1, 2]}"#\n  let p = r"multi\n   line  {kept}"\n  print(j + p)\n}\n'
  assert.equal(format(src), src)
})
