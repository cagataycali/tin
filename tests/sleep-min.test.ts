// sleep(d) never returns before d has passed by now(): timers can fire early, the runtime re-arms.
// (A CI runner printed `false` for examples/learn/12-units/sleep.tin and blocked the Pages deploy.)
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { compile } from '../src/compiler.ts'
import { instantiate } from '../src/runtime.ts'

test('sleep waits at least its duration, every time', async () => {
  const src = `fn main() {\n  var early = 0\n  for i in range(0, 40) {\n    let t = now()\n    sleep(3ms)\n    if now() - t < 3ms { early += 1 }\n  }\n  print(early)\n}\n`
  let out = ''
  await (await instantiate(compile(src, 'sleep.tin').wasm, { write: (t) => (out += t) })).run()
  assert.equal(out.trim(), '0')
})
