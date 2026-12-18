// Tools that can never pause are called directly by the runtime (meta.tools[i].sync).
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { compile } from '../src/compiler.ts'
import { lines } from './helpers.ts'

const SRC = `/// adds
tool fn add(a: int, b: int): int => helper(a) + b
fn helper(x: int): int => if x > 1000000 { helper(x - 1) } else { x }
/// waits
tool fn slow(ms: int): int {
  sleep(1ms)
  ms
}
/// via a helper that waits
tool fn indirect(n: int): int => nap(n)
fn nap(n: int): int {
  sleep(1ms)
  n
}
/// calls a closure
tool fn viaClosure(n: int): int {
  let f = (x: int) => x + 1
  f(n)
}
/// panics
tool fn boom(n: int): int => n / (n - n)
agent A {
  model: "mock"
  tools: [add, slow, indirect, viaClosure, boom]
}
fn main() {
  print(A("add 2 and 3"))
  A.reset()
  print(A("boom 4"))
  A.reset()
  print(A("slow 7"))
}`

test('sync tools: only tools that reach nothing that can pause are marked', () => {
  const { meta } = compile(SRC)
  const sync = Object.fromEntries(meta.tools.map((t) => [t.name, !!t.sync]))
  assert.deepEqual(sync, { add: true, slow: false, indirect: false, viaClosure: false, boom: true })
})

test('sync tools: results and errors are the same as on their own stack', async () => {
  const out = await lines(SRC)
  assert.equal(out[0], 'mock: 5')
  assert.match(out[1], /^mock: error: Error: .*division by zero/i)
  assert.equal(out[2], 'mock: 7')
})
