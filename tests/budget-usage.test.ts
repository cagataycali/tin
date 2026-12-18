// A tokenBudget counts the usage the provider reports (Tin counts no tokens itself). A reply without usage fails the
// question when a budget binds, instead of passing for free for ever; without a budget it counts 0 and the program goes
// on. tin run and a native executable behave the same. No network beyond 127.0.0.1.

import { test } from 'node:test'
import assert from 'node:assert/strict'
import { execFile } from 'node:child_process'
import { mkdtempSync, writeFileSync } from 'node:fs'
import { createServer, type Server } from 'node:http'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { promisify } from 'node:util'
import { findWasm2c } from '../src/native.ts'
import { lines } from './helpers.ts'

const run = promisify(execFile)

const program = (budget: string) => `agent A { model: "openai:fake"${budget} }
agent Boss { model: "openai:fake", tokenBudget: 1000 }
fn main() {
  for i in 0..3 {
    match A.try("question {i}") {
      Ok(s) => print("answered {s} {A.tokens()}")
      Err(e) => print("failed {e}")
    }
  }
}
`

const chat = (usage: object | undefined, text = 'ok') => async () => ({ content: [{ type: 'text' as const, text }], stop: 'end' as const, inputTokens: (usage as any)?.input ?? 0, outputTokens: (usage as any)?.output ?? 0 })
const run3 = (budget: string, usage?: object, text?: string) => lines(program(budget), { models: () => ({ chat: chat(usage, text), model: 'fake' }) })

test('no budget: a reply without usage is answered and counts 0', async () => {
  assert.deepEqual(await run3(''), ['answered ok 0', 'answered ok 0', 'answered ok 0'])
})

for (const [what, usage] of [['no usage', undefined], ['no input count', { output: 3 }], ['no output count', { input: 7 }]] as const) {
  test(`a budget: a reply with ${what} fails the question and says why`, async () => {
    const out = await run3(', tokenBudget: 5', usage)
    assert.equal(out.length, 3)
    for (const line of out) assert.match(line, /failed .*the model reported no token usage, so the tokenBudget of 5 cannot be kept/)
  })
}

test('a budget: an empty reply may have written 0 tokens', async () => {
  const out = await run3(', tokenBudget: 1000', { input: 7 }, '')
  assert.doesNotMatch(out.join('\n'), /no token usage/)
})

test('a budget: reported usage is counted as before', async () => {
  const out = await run3(', tokenBudget: 1000', { input: 7, output: 3 })
  assert.deepEqual(out, ['answered ok 10', 'answered ok 20', 'answered ok 30'])
})

/** An OpenAI-compatible server on 127.0.0.1 that sends usage only for a model id with "usage" in it. */
async function server(): Promise<{ url: string; server: Server }> {
  const s = createServer((req, res) => {
    let body = ''
    req.on('data', (d) => (body += d))
    req.on('end', () => {
      const usage = JSON.parse(body).model.includes('usage')
      res.writeHead(200, { 'content-type': 'text/event-stream' })
      res.end(`data: ${JSON.stringify({ choices: [{ index: 0, delta: { content: 'ok' }, finish_reason: 'stop' }] })}\n\n` + (usage ? `data: ${JSON.stringify({ choices: [], usage: { prompt_tokens: 7, completion_tokens: 3 } })}\n\n` : '') + 'data: [DONE]\n\n')
    })
  })
  await new Promise<void>((ok) => s.listen(0, '127.0.0.1', () => ok()))
  return { url: `http://127.0.0.1:${(s.address() as any).port}/v1`, server: s }
}

test('a native executable: the same rule', { skip: !findWasm2c() && 'needs wasm2c' }, async () => {
  const dir = mkdtempSync(join(tmpdir(), 'tin-budget-'))
  const { url, server: s } = await server()
  try {
    for (const [name, model, budget, expect] of [
      ['free', 'fake', '', /^answered ok 0\nanswered ok 0\nanswered ok 0\n$/],
      ['bound', 'fake', ', tokenBudget: 5', /^(failed .*the model reported no token usage, so the tokenBudget of 5 cannot be kept.*\n){3}$/],
      ['counted', 'usage', ', tokenBudget: 1000', /^answered ok 10\nanswered ok 20\nanswered ok 30\n$/],
    ] as const) {
      const file = join(dir, `${name}.tin`)
      writeFileSync(file, program(budget).replaceAll('openai:fake', `openai:${model}`))
      await run(process.execPath, [new URL('../bin/tin', import.meta.url).pathname, 'build', file, '--native', '-o', join(dir, name)])
      const { stdout } = await run(join(dir, name), [], { env: { OPENAI_API_KEY: 'test-key', OPENAI_BASE_URL: url, TIN_MESH_SCOUTING: 'off' } })
      assert.match(stdout, expect, name)
    }
  } finally {
    s.close()
  }
})
