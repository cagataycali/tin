// The flagship fleet example, driven by a scripted model.
//
// The script below plays each agent's side of the conversation, keyed by the
// agent's system prompt. It runs the example end to end with no network, and
// it is also what recorded tests/tapes/agents-08-fleet.json, which
// `tin run examples/agents/08-fleet.tin --replay ...` and the examples test use.
// Regenerate the tape and expected output with:  TIN_UPDATE=1 npm test

import { test } from 'node:test'
import assert from 'node:assert/strict'
import { existsSync, readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import type { Block, ChatRequest, ChatResponse, ModelResolver } from '../src/models.ts'
import { emptyTape } from '../src/tape.ts'
import { runTin } from './helpers.ts'

const root = join(import.meta.dirname, '..')
const src = readFileSync(join(root, 'examples/agents/08-fleet.tin'), 'utf8')
const tapePath = join(root, 'tests/tapes/agents-08-fleet.json')

type Turn = (req: ChatRequest) => Block[]
const call = (name: string, input: unknown): Block => ({ type: 'tool_use', id: `script_${name}_${JSON.stringify(input).length}`, name, input })
const say = (text: string): Block => ({ type: 'text', text })
const lastToolResult = (req: ChatRequest) => {
  const last = req.messages[req.messages.length - 1]
  return last.content.filter((b) => b.type === 'tool_result').map((b: any) => b.text as string)
}

/** Each agent's turns, in order. */
function fleetScript(): Record<string, Turn[]> {
  return {
    Plan: [
      () => [
        call('answer', {
          goal: 'filament on the bench, cracked spool gone',
          steps: [
            { crew: 'Wheels', task: 'drive to the Shelves and check the filament stock' },
            { crew: 'Hands', task: 'pick 2 filament spools onto the bench' },
            { crew: 'Wheels', task: 'drive back to the Dock' },
            { crew: 'Hands', task: 'scrap the cracked spool' },
          ],
        }),
      ],
    ],
    'You are the rover': [
      () => [call('drive', { to: 'Shelves' }), call('stock', { item: 'filament' })],
      (req) => [say(`At the shelves: ${lastToolResult(req)[1]} spools of filament in stock.`)],
      () => [call('drive', { to: 'Dock' })],
      (req) => [say(`Back home, ${lastToolResult(req)[0]}.`)],
    ],
    'You are the arm': [
      () => [call('pick', { item: 'filament', quantity: 2 })],
      (req) => [say(`Done: ${lastToolResult(req)[0]}.`)],
      () => [call('scrap', { item: 'cracked spool', reason: 'cracked' })],
      (req) => {
        const r = lastToolResult(req)[0]
        return [say(r.startsWith('Tool call not approved') ? 'Left the cracked spool alone: scrapping was not approved.' : `Done: ${r}.`)]
      },
    ],
  }
}

/** A model provider that plays a script instead of calling a model. */
export function scripted(script: Record<string, Turn[]>): ModelResolver {
  const cursors = new Map<string, number>()
  const chat = async (req: ChatRequest): Promise<ChatResponse> => {
    const who = Object.keys(script).find((k) => req.system.includes(k))
    if (!who) throw new Error(`script: no agent matches system prompt ${JSON.stringify(req.system.slice(0, 60))}`)
    const i = cursors.get(who) ?? 0
    const turn = script[who][i]
    if (!turn) throw new Error(`script: ${who} has no turn ${i + 1}`)
    cursors.set(who, i + 1)
    const content = turn(req)
    for (const b of content) if (b.type === 'text') req.onText?.(b.text)
    return { content, stop: content.some((b) => b.type === 'tool_use') ? 'tool_use' : 'end', inputTokens: 0, outputTokens: 0 }
  }
  return () => ({ chat, model: 'script' })
}

test('fleet: planner plans, workers act in parallel, approved scrap runs', async () => {
  const asked: string[] = []
  const r = await runTin(src, {
    models: scripted(fleetScript()),
    approve: async (tool, input) => (asked.push(`${tool} ${JSON.stringify(input)}`), true),
  })
  assert.equal(r.error, undefined, r.error)
  assert.deepEqual(asked, ['scrap {"item":"cracked spool","reason":"cracked"}'], 'exactly one approval, for the guarded tool')
  assert.match(r.out, /1\. rover: drive to the Shelves/)
  assert.match(r.out, /4\. arm: scrap the cracked spool/)
  assert.match(r.out, /rover: Back home, arrived at Dock after 40s\./)
  assert.match(r.out, /arm: {3}Done: scrapped cracked spool \(cracked\)\./)
  // parallel: both robots' first tool calls happen before either one's second
  const calls = r.out.split('\n').filter((l) => /^ {4}(rover|arm) /.test(l)).map((l) => l.trim().split(/\s+/)[0])
  assert.deepEqual(calls.slice(0, 3).sort(), ['arm', 'rover', 'rover'], `expected interleaved work, got ${calls}`)
})

test('fleet: a denied scrap never runs, and the arm says so', async () => {
  const r = await runTin(src, { models: scripted(fleetScript()), approve: async () => false })
  assert.equal(r.error, undefined, r.error)
  assert.doesNotMatch(r.out, /scrapped/)
  assert.match(r.out, /arm: {3}Left the cracked spool alone/)
})

test('fleet: the replay tape matches the script', async () => {
  // Record both endings, approved and denied, so `--replay` works with or without --yes.
  const tape = emptyTape()
  for (const approved of [false, true]) {
    const record = emptyTape()
    const r = await runTin(src, { models: scripted(fleetScript()), record, approve: async () => approved })
    assert.equal(r.error, undefined, r.error)
    for (const m of record.model) if (!tape.model.some((t) => t.key === m.key)) tape.model.push(m)
  }
  // the two robots run concurrently, so keep the tape in a stable order
  tape.model.sort((a, b) => a.key.localeCompare(b.key))
  const text = JSON.stringify(tape, null, 1) + '\n'
  if (process.env.TIN_UPDATE) writeFileSync(tapePath, text)
  assert.ok(existsSync(tapePath), 'no fleet tape: run TIN_UPDATE=1 npm test')
  assert.equal(text, readFileSync(tapePath, 'utf8'), 'tape is stale: run TIN_UPDATE=1 npm test')
})
