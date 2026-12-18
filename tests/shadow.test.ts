// A program may reuse a standard-library function name (sum, count, max, join...), the
// names users and models pick for tools. The program's function wins in the program; the
// standard library keeps using its own.

import { test } from 'node:test'
import assert from 'node:assert/strict'
import { lines, runTin } from './helpers.ts'

test('a tool fn named like a stdlib fn', async () => {
  const src = '/// Count the items in stock.\ntool fn count(item: string): int => 7\nagent Clerk { model: "mock"\n tools: [count] }\nfn main() {\n  print(count("spool"))\n  print(Clerk("count \'spool\'"))\n}'
  assert.deepEqual(await lines(src), ['7', 'mock: 7'])
})

test('the standard library still uses its own max, min and join', async () => {
  const src = 'fn max(a: int, b: int): int => 0\nfn min(a: int, b: int): int => 0\nfn join(parts: string[], sep: string): string => "mine"\nfn main() {\n  var xs: int[] = []\n  for i in 0..100 { xs.push(i) }\n  print(xs.len)\n  print("a-b-c".replace("-", "+"))\n  print("hello".slice(1, 3))\n  print(max(3, 4))\n  print(join(["x"], ","))\n}'
  assert.deepEqual(await lines(src), ['100', 'a+b+c', 'el', '0', 'mine'])
})

test('a stdlib type cannot be redefined', async () => {
  const r = await runTin('type Option = { x: int }\nfn main() {}')
  assert.equal(r.kind, 'compile')
  assert.match(r.error!, /already defined by the standard library/)
})
