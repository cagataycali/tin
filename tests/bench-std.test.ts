// A failed or incomplete benchmark must leave the previous report intact.
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { checkedResults } from '../bench/std/check.mjs'
import { measure } from '../bench/std/measure.mjs'

test('the standard library benchmark refuses incomplete, invalid or disagreeing results', () => {
  const ok = 'a\t25.1\t0\nb\t5\t-1\n'
  const comparison = (out: string) => checkedResults([['native', ok], ['node', out]])
  assert.equal(comparison('b\t4\t-1\r\na\t8\t0\r\n').a.node.ns, 8)
  assert.throws(() => comparison(''), /no matching workloads/)
  assert.throws(() => comparison('b\t4\t-1'), /missing workload a/)
  assert.throws(() => comparison(ok + 'c\t1\t2'), /missing workload c/)
  assert.throws(() => comparison(ok + ok), /duplicate workload/)
  assert.throws(() => comparison(ok.replace('-1', '1')), /checks differ/)
  for (const t of ['NaN', 'Infinity', '', '-1', '0']) assert.throws(() => comparison(ok.replace('25.1', t)), /invalid benchmark row/)
})

test('prebuilt benchmarks alternate lanes, compare medians and reject a single bad round', () => {
  const order: string[] = []
  const lanes = () => Object.entries({ before: [6, 50, 4], after: [3, 2, 40], control: [3, 7, 1] }).map(([key, samples]) =>
    [key, () => { order.push(key); return `sample\t${samples.shift()}\t42\n` }] as const)
  const { results } = measure(lanes(), 3)
  assert.deepEqual(order, ['before', 'after', 'control', 'control', 'after', 'before', 'before', 'after', 'control'])
  assert.equal(results.sample.native, 2)
  assert.equal(results.sample.control, 1)
  assert.equal(results.sample.tinRun, undefined)
  assert.deepEqual(results.sample.times.after.runs, [3, 2, 40])
  assert.throws(() => measure(lanes(), 4), /odd number/)
  let round = 0
  const bad = lanes()
  bad[1] = ['after', () => `sample\t2\t${++round === 2 ? 43 : 42}\n`]
  assert.throws(() => measure(bad, 3), /checks differ/)
})
