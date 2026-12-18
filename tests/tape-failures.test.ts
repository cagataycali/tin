// Found live (agenttest): a run whose model call failed (an all-broken fallback chain) recorded
// nothing for that call, so its tape could not be replayed. Failures are on the tape now.
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { emptyTape } from '../src/tape.ts'
import { ModelError } from '../src/fetch-provider.ts'
import type { ModelResolver } from '../src/models.ts'
import { runTin } from './helpers.ts'

const src = `agent A { model: "flaky" }
fn main() {
  match A.try("first") {
    Ok(s) => print("ok {s}")
    Err(e) => print("err {e}")
  }
  print(A("second"))
}
`

test('tape: a failed model call is recorded and fails the same way on replay', async () => {
  let n = 0
  const models: ModelResolver = (name) => (name === 'flaky' ? { model: 'flaky', chat: async () => { if (n++ === 0) throw new ModelError('flaky is down (503)'); return { content: [{ type: 'text', text: 'fine' }], stop: 'end', inputTokens: 1, outputTokens: 1 } } } : undefined)
  const tape = emptyTape()
  const live = await runTin(src, { models, record: tape })
  assert.equal(live.out, 'err Failed("flaky is down (503)")\nfine\n')
  assert.equal(tape.model[0].error, 'flaky is down (503)')
  const again = await runTin(src, { replay: JSON.parse(JSON.stringify(tape)) })
  assert.equal(again.error, undefined)
  assert.equal(again.out, live.out)
})
