// A failed or incomplete benchmark must leave the previous report intact.
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { checkedResults } from '../bench/std/check.mjs'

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
