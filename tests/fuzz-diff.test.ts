// The differential fuzzer (tools/fuzz; the mutation fuzzer is scripts/fuzz.ts, tests/fuzz.test.ts): its generator is deterministic and its programs run under tin run,
// and every mismatch it found is pinned here, minimized.
//   node tools/fuzz/run.mjs <fromSeed> <count>    tin run vs --native vs WASI (wasmtime) vs tinc

import { test } from 'node:test'
import assert from 'node:assert/strict'
import { lines, main, runTin } from './helpers.ts'
// @ts-ignore — plain ESM tool
import { generate } from '../tools/fuzz/gen.mjs'

test('fuzz generator is deterministic per seed', () => {
  assert.equal(generate(7), generate(7))
  assert.notEqual(generate(7), generate(8))
})

test('fuzz programs compile or are refused with a compile error, and never trap under tin run', async () => {
  for (let seed = 1; seed <= 12; seed++) {
    const r = await runTin(generate(seed))
    assert.notEqual(r.kind, 'trap', `seed ${seed}: ${r.error}`)
  }
})

// fuzz seed 30 (minimized): an int literal inside i64(...) / float(...) takes the conversion's type, so
// `i64(32 - v)` with v: int is refused ("found i64 and int"), and float(...) even suggests wrapping it in float(...).
// `i64(v - 32)` compiles. tin and tinc agree, so parity does not catch it.
test('a literal inside a conversion keeps the type of the other operand', async () => {
  assert.deepEqual(await lines(main('let v = 3\nprint(i64(32 - v))\nprint(float(32 - v))\nprint(i64(v - 32))')), ['29', '29.0', '-29'])
  // fuzz seed 28 (same root cause): an int match arm literal inside float(...) is typed float → "branches have different types"
  assert.deepEqual(await lines(main('let k = 2\nprint(float(match k { 0 => k\n _ => (-23) }))')), ['-23.0'])
  // nested, in an if (either branch), and with literals only (which still take the target type)
  assert.deepEqual(await lines(main('let v = 3\nprint(i64((1 + 2 - v) * 2))\nprint(float(2 * (32 - v)))\nprint(float(if v > 0 { 1 } else { v }))\nprint(float(if v < 0 { v } else { 1 }))\nprint(i64(100000 * 100000))\nlet x: float = 2 * 3\nprint(x)')), ['0', '58.0', '1.0', '1.0', '10000000000', '6.0'])
})

// FUZZ finding 2 (tools/fuzz/findings/2-await-finished-task.tin). A synchronous child finishes inside
// spawn. Awaiting it must leave siblings in the same order as native and WASI.
test('await on a finished task does not let a sibling run first', async () => {
  const src = 'fn leaf(): int => 1\nfn waits(): int {\n  let h = spawn leaf()\n  let x = await h\n  print("waits done")\n  x\n}\nfn plain(): int {\n  print("plain done")\n  2\n}\nfn parent(): int {\n  spawn waits()\n  spawn plain()\n  0\n}\nfn main() {\n  print(await spawn parent())\n}\n'
  assert.deepEqual(await lines(src), ['waits done', 'plain done', '0'])
})

test('within on a finished task preserves the order of sibling tasks', async () => {
  const src = `
fn leaf(): int => 1
fn waits() {
  let h = spawn leaf()
  print(h.within(2s))
  print(h.within(2s))
}
fn sibling() { print("sibling") }
fn main() {
  spawn waits()
  spawn sibling()
}`
  assert.deepEqual(await lines(src), ['Some(1)', 'Some(1)', 'sibling'])
})
