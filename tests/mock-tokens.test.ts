// The mock model's token estimate is JSON length / 4; it is now summed without serialising.
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { blockLen, mockChat } from '../src/models.ts'

test('mock tokens: blockLen equals JSON.stringify(x).length on awkward values', () => {
  const values: unknown[] = [
    'plain', '', 'quote " and \\ backslash', 'tabs\tnew\nlines\r\b\f', '\u0001\u001f\u007f', 'ünïcødé €', '😀 pair', '\ud800 lone', 'lone \udc00 low',
    { type: 'text', text: 'hi' }, { type: 'tool_use', id: 'm_1', name: 'add', input: { a: 1, b: -2.5, c: [true, null, 'x'], d: undefined } },
    { type: 'tool_result', id: 'm_1', text: '3', isError: false }, [1, 'two', [3], {}], { 'k"ey': 1e21, n: NaN, i: Infinity, f: () => 1 }, [undefined, () => 1],
    { nested: { deeper: { deepest: ['\u2028', '\u2029'] } } }, 0, -0, 1.5e-7, true, null,
  ]
  for (const v of values) assert.equal(blockLen(v), JSON.stringify(v).length, JSON.stringify(v))
})

test('mock tokens: the counts for a request match the JSON-length formula', async () => {
  const tools = [{ name: 'add', description: 'Add two integers.', schema: { type: 'object', properties: { a: { type: 'integer' }, b: { type: 'integer' } }, required: ['a', 'b'] } }]
  const messages: any[] = [{ role: 'user', content: [{ type: 'text', text: 'add 2 and "3" ünï' }] }]
  const req: any = { model: 'mock', system: 'You are a calculator.', messages, tools, maxTokens: 100 }
  const r1 = await mockChat(req)
  assert.equal(r1.inputTokens, Math.ceil(JSON.stringify([req.system, messages.map((m) => m.content), tools]).length / 4))
  assert.equal(r1.outputTokens, Math.ceil(JSON.stringify(r1.content).length / 4))
  messages.push({ role: 'assistant', content: r1.content }, { role: 'user', content: [{ type: 'tool_result', id: 'x', text: '5', isError: false }] })
  const r2 = await mockChat({ ...req, system: undefined })
  assert.equal(r2.inputTokens, Math.ceil(JSON.stringify([undefined, messages.map((m) => m.content), tools]).length / 4))
})
