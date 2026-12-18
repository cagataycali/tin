// The BENCH lane's loop outlining (src/opt.ts): the outermost loops of main and of test
// blocks move into their own re-entrant functions, so the engine can optimize them. These
// programs must print the same with the pass on and off, across chunk boundaries.

import { test } from 'node:test'
import assert from 'node:assert/strict'
import { lines, main, runTin } from './helpers.ts'
import { CHUNK } from '../src/opt.ts'
import { compile } from '../src/compiler.ts'

async function both(src: string): Promise<string[]> {
  const on = await lines(src)
  process.env.TIN_NO_OUTLINE = '1'
  try {
    assert.deepEqual(await lines(src), on, 'outlined and plain code disagree')
  } finally {
    delete process.env.TIN_NO_OUTLINE
  }
  return on
}

const N = CHUNK * 3 + 7 // crosses several hand-backs and ends mid-chunk

test('a long counting loop keeps every local it changes: int, float, i64, bool, string, array', async () => {
  const out = await both(main(`
var sum = 0
var f = 0.5
var big: i64 = 0
var flag = false
var s = "x"
var xs: int[] = []
for i in 0..${N} {
  sum = (sum + i) % 1000003
  f = f * 1.0000001
  big += i64(i)
  flag = !flag
  if i % 10000 == 0 { s = s + "y"; xs.push(i) }
}
print(sum)
print(f.fixed(6))
print(big)
print(flag)
print(s)
print(xs.len)`))
  let sum = 0
  let big = 0n
  let f = 0.5
  for (let i = 0; i < N; i++) {
    sum = (sum + i) % 1000003
    f *= 1.0000001
    big += BigInt(i)
  }
  assert.deepEqual(out, [String(sum), f.toFixed(6), String(big), String(N % 2 === 1), 'x' + 'y'.repeat(Math.ceil(N / 10000)), String(Math.ceil(N / 10000))])
})

test('break, continue and a while condition with a side effect behave the same across hand-backs', async () => {
  const out = await both(main(`
var calls = Counter { n: 0 }
var n = 0
var odd = 0
while bump(&calls) < ${N} {
  n += 1
  if n % 2 == 0 { continue }
  odd += 1
  if n == ${N - 100} { break }
}
print("{calls.n} {n} {odd}")`, `type Counter = { n: int }\nfn bump(c: inout Counter): int {\n  c.n += 1\n  c.n\n}`))
  // the condition runs once per pass: N - 100 passes, then the break
  assert.deepEqual(out, [`${N - 100} ${N - 100} ${(N - 100 + 1) >> 1}`])
})

test('nested loops, for-in over an array, and a loop that never runs', async () => {
  const out = await both(main(`
var xs: int[] = []
for i in 0..${N} { xs.push(i % 7) }
var total = 0
for x in xs {
  for j in 0..x { total += j }
}
var never = 1
for i in 5..2 { never = 99 }
print("{total} {never}")`))
  let total = 0
  for (let i = 0; i < N; i++) for (let j = 0; j < i % 7; j++) total += j
  assert.deepEqual(out, [`${total} 1`])
})

test('a loop with a return inside stays in place, and still returns', async () => {
  const out = await both(main(`
for i in 0..${N} {
  if i == ${N - 1} {
    print("returning at {i}")
    return
  }
}
print("not reached")`))
  assert.deepEqual(out, [`returning at ${N - 1}`])
})

test('a panic inside an outlined loop is still a panic, and test blocks are outlined too', async () => {
  const r = await runTin(main(`var xs = [1, 2, 3]\nfor i in 0..${N} { if i == ${N - 1} { print(xs[i]) } }`))
  assert.equal(r.kind, 'panic')
  assert.match(r.error!, /index \d+ out of bounds|out of bounds/)
  const names = (w: Uint8Array) => new TextDecoder().decode(w)
  assert.ok(names(compile(main(`for i in 0..3 { print(i) }`)).wasm).includes('main:loop0'), 'main was not outlined')
  const { meta, wasm } = compile(`test "long" {\n  var s = 0\n  for i in 0..${N} { s = (s + i) % 97 }\n  assertEq(s, ${Array.from({ length: N }, (_, i) => i).reduce((a, i) => (a + i) % 97, 0)})\n}\n`, 't.tin', { tests: true })
  assert.equal(meta.tests?.length, 1)
  assert.ok(names(wasm).includes('test:0:loop0'), 'the test block was not outlined')
  const ran = await runTin(`test "long" {}\nfn main() {}\n`)
  assert.equal(ran.kind, undefined)
})
