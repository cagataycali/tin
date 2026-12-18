// A run in a page streams: the model's text reaches the page piece by piece while the engine is still producing it
// (webllm fetch → the openai provider written in Tin → the runtime's events → docs/src/lib/live-reply.ts), tool calls
// show between the replies, and print() still writes the reply once, exactly. Offline: a scripted engine.
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { compile } from '../src/compiler.ts'
import { instantiate, type AgentEvent } from '../src/runtime.ts'
import { envModels } from '../src/env-models.ts'
import { webllmFetch } from '../src/webllm-local.ts'
import { standInModels } from '../src/stand-in.ts'

const ANSWER = 'There are two open jobs: write and test. Pick one and start.'
const CALL = '<tool_call>\n<function=jobs>\n</function>\n</tool_call>'
const program = (model: string) => `/// List the open jobs.\ntool fn jobs(): string[] => ["write", "test"]\nagent Helper { model: "${model}", tools: [jobs] }\nfn main() { print(Helper("What jobs are open?")) }\n`

test('a Tin reply streams to the page while the engine is still writing, around the tool call, and prints once', async () => {
  const log: string[] = []
  let turn = 0
  const engine = {
    completions: {
      async create() {
        const reply = turn++ ? ANSWER : CALL
        return (async function* () {
          for (let i = 0; i < reply.length; i += 7) {
            log.push(`engine ${turn} ${i}`)
            yield { choices: [{ text: reply.slice(i, i + 7), finish_reason: i + 7 >= reply.length ? 'stop' : null }] }
            await new Promise((r) => setTimeout(r, 5))
          }
        })()
      },
    },
  }
  let out = ''
  const events: AgentEvent[] = []
  const models = envModels(() => undefined, { fetch: webllmFetch(async () => engine) })
  await (await instantiate(compile(program('tin:2b'), 's.tin').wasm, { write: (t) => { out += t; log.push('print') }, models, events: (e) => { events.push(e); log.push(e.type) } })).run()
  const texts = events.filter((e) => e.type === 'text').map((e) => (e as { text: string }).text)
  assert.equal(texts.join(''), ANSWER, 'the deltas are the reply, with no tool markup')
  assert.ok(texts.length >= 4, `several pieces, not one at the end: ${texts.length}`)
  assert.deepEqual(events.filter((e) => e.type !== 'text').map((e) => e.type), ['tool', 'tool_result'])
  assert.ok(events.findIndex((e) => e.type === 'tool_result') < events.findIndex((e) => e.type === 'text'))
  // the first piece arrived before the engine had produced the last one
  const firstText = log.indexOf('text'), lastChunk = log.lastIndexOf(`engine 2 ${Math.floor((ANSWER.length - 1) / 7) * 7}`)
  assert.ok(firstText > 0 && firstText < lastChunk, log.join(', '))
  assert.equal(out, ANSWER + '\n', 'print() writes the whole reply, once')
})

test('the mock streams through the same events, and prints once', async () => {
  let out = ''
  const events: AgentEvent[] = []
  await (await instantiate(compile(program('tin:2b'), 's.tin').wasm, { write: (t) => (out += t), models: standInModels(), events: (e) => events.push(e) })).run()
  assert.equal(events.filter((e) => e.type === 'text').map((e) => (e as { text: string }).text).join(''), 'mock: ["write","test"]')
  assert.equal(out, 'mock: ["write","test"]\n')
})
