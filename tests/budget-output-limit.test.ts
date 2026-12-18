// What the agent loop asks for: no output limit (maxTokens 0) unless a tokenBudget binds, then what is left of it. A
// reply that was cut at that limit is the budget's doing (OverBudget); one cut short of it is the model's (Cut).

import { test } from 'node:test'
import assert from 'node:assert/strict'
import { lines } from './helpers.ts'

const asked = async (budget: string) => {
  const seen: number[] = []
  await lines(`agent A { model: "x"${budget} }\nfn main() {\n  A("one")\n  A("two")\n}\n`, { models: () => ({ chat: async (req) => (seen.push(req.maxTokens), { content: [{ type: 'text', text: 'ok' }], stop: 'end', inputTokens: 30, outputTokens: 10 }), model: 'x' }) })
  return seen
}

test('no tokenBudget: no output limit is set', async () => {
  assert.deepEqual(await asked(''), [0, 0])
})

test('a tokenBudget caps each question\'s output at what is left, with no number of Tin\'s own', async () => {
  assert.deepEqual(await asked(', tokenBudget: 100'), [100, 100])
  assert.deepEqual(await asked(', tokenBudget: 900000'), [900000, 900000])
})

for (const [budget, written, expected] of [
  [', tokenBudget: 900000', 16, 'Cut'],
  [', tokenBudget: 50', 50, 'OverBudget(50)'],
  [', tokenBudget: 900000', 900000, 'OverBudget(900000)'],
  ['', 16, 'Cut'],
] as [string, number, string][]) {
  test(`a reply cut after ${written} output tokens${budget} is ${expected}`, async () => {
    const src = `agent A { model: "x"${budget} }\nfn main() {\n  match A.try("one") {\n    Ok(s) => print("ok")\n    Err(e) => print("{e}")\n  }\n}\n`
    const out = await lines(src, { models: () => ({ chat: async () => ({ content: [{ type: 'text', text: 'and th' }], stop: 'max_tokens', inputTokens: 1, outputTokens: written }), model: 'x' }) })
    assert.deepEqual(out, [expected])
  })
}
