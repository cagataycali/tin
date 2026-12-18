// A fixed slice of scripts/fuzz.ts on every run: mutated examples must compile or fail
// with a CompileError, and `tin fmt` must never crash, change a program or flip-flop.
// For a long run:  npm run fuzz -- 50000 3

import { test } from 'node:test'
import assert from 'node:assert/strict'
import { fuzz, runFuzz } from '../scripts/fuzz.ts'
import { format } from '../src/fmt.ts'

test('1500 mutated examples: no crashes, no slow inputs, fmt safe and stable', () => {
  const found = fuzz(1500, 7)
  assert.deepEqual(found.map((f) => f.problem.split('\n')[0]), [])
})

test('fmt regressions the fuzzer found', () => {
  // `8 .8` would become the float 8.8
  assert.equal(format('fn main() {\n  for i in 0..8 .8 { }\n}\n'), 'fn main() {\n  for i in 0..8 .8 {}\n}\n')
  // a stray `}` inside a string is just a character
  const s = 'fn main() {\n  print("a}b {1 + 1}")\n}\n'
  assert.equal(format(s), s)
  // `<` before a comment or another `<` is stable
  const once = format('fn main() {\n  let x = 1 << 2\n}\n')
  assert.equal(format(once), once)
  // a string whose interpolation spans lines is left as written
  const multi = 'fn main() {\n  print("{1 +\n 2}")\n}\n'
  assert.equal(format(multi), multi)
})

test('300 mutated examples run with poisoned frees: panics allowed, traps never', async () => {
  const found = await runFuzz(300, 7)
  assert.deepEqual(found.map((f) => f.problem), [])
})
