// Per-model limits at compile time (src/anthropic-models.ts from the live /v1/models; src/agent-opts.ts
// modelLimits). With a literal Claude model, a thinking type or effort level the API would answer 400
// is a compile error with the fix; a model computed at run time, another provider or a model the table does not
// know keeps the runtime path. Live 2026-11-16 on api.anthropic.com, each refused case below was a 400:
//   haiku-5-5 thinking enabled  → "thinking.type.enabled is not supported for this model. Use thinking.type.adaptive…"
//   haiku-5-5 between_tools     → "thinking.type.between_tools is not supported for this model."
//   haiku-4-5 effort            → "This model does not support the effort parameter."
//   opus-5-5 thinking disabled  → "thinking.type.disabled is not supported for this model…"
//   opus-4-5 effort xhigh       → "This model does not support effort level 'xhigh'. Supported levels: high, low, medium."
//   haiku-5-5 adaptive + effort low → 200
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { compile } from '../src/compiler.ts'
import { modelLimits } from '../src/agent-opts.ts'
import { ANTHROPIC_MODELS } from '../src/anthropic-models.ts'

const err = (model: string, body: string, call = 'A("hi")') => {
  try {
    compile(`agent A {\n  model: ${model}\n${body}\n}\nfn main() { print(${call}) }\n`)
  } catch (e: any) {
    return String(e.message) + '\n' + ((e.notes ?? []) as string[]).join('\n')
  }
  return 'compiled'
}

test('model limits: the table has the models the live API listed, with their capabilities', () => {
  for (const id of ['claude-haiku-5-5', 'claude-sonnet-5-5', 'claude-opus-5-5', 'claude-haiku-4-5-20251001']) assert.ok(ANTHROPIC_MODELS[id], id)
  assert.deepEqual(ANTHROPIC_MODELS['claude-haiku-5-5'].thinking.sort(), ['adaptive', 'off'])
  assert.deepEqual(ANTHROPIC_MODELS['claude-haiku-4-5-20251001'].effort, [])
  assert.equal(modelLimits('claude-haiku-4-5')?.id, 'claude-haiku-4-5-20251001', 'an alias finds its dated id')
  assert.equal(modelLimits('anthropic:claude-haiku-5-5')?.id, 'claude-haiku-5-5')
  assert.equal(modelLimits('bedrock:us.anthropic.claude-haiku-4-5-20251001-v1:0'), undefined, 'Bedrock keeps its own path')
  assert.equal(modelLimits('claude-haiku-9-9'), undefined, 'a model newer than the table: runtime path')
})

test('model limits: thinking the model does not take is a compile error with the fix', () => {
  const b = err('"claude-haiku-5-5"', '  thinking: budget(2048)')
  assert.match(b, /thinking: budget\(n\) is not available on claude-haiku-5-5/)
  assert.match(b, /use thinking: adaptive, and effort: to spend more or less/)
  assert.match(err('"anthropic:claude-haiku-5-5"', '  thinking: betweenTools'), /betweenTools is not available on anthropic:claude-haiku-5-5[\s\S]*models with betweenTools: claude-sonnet-5-5/)
  assert.match(err('"claude-opus-5-5"', '  thinking: off'), /thinking: off is not available on claude-opus-5-5[\s\S]*takes thinking: adaptive/)
  assert.match(err('"claude-haiku-4-5"', '  thinking: adaptive'), /adaptive is not available on claude-haiku-4-5[\s\S]*budget\(n\) \| off/)
})

test('model limits: effort the model does not take is a compile error with the fix', () => {
  assert.match(err('"claude-haiku-4-5"', '  effort: high'), /effort: claude-haiku-4-5 has no effort setting[\s\S]*remove effort:, and steer with thinking: budget\(n\)/)
  assert.match(err('"anthropic:claude-opus-4-5"', '  effort: xhigh'), /effort: xhigh is not available[\s\S]*takes effort: low \| medium \| high/)
})

test('model limits: tokenBudget is not the model\'s output ceiling: a budget over it compiles', () => {
  assert.equal(err('"claude-haiku-4-5"', '  tokenBudget: 500000'), 'compiled')
})

test('model limits: A.with { ... } is checked against the declaration model', () => {
  assert.match(err('"claude-haiku-5-5"', '', 'A.with { thinking: budget(4096) }.ask("x")'), /budget\(n\) is not available on claude-haiku-5-5/)
  assert.equal(err('"claude-haiku-5-5"', '', 'A.with { effort: low }.ask("x")'), 'compiled')
})

test('model limits: what the model takes compiles; dynamic models and other providers keep the runtime path', () => {
  assert.equal(err('"claude-haiku-5-5"', '  thinking: adaptive\n  effort: xhigh\n  tokenBudget: 128000'), 'compiled')
  assert.equal(err('"claude-sonnet-4-6"', '  thinking: budget(4096)\n  effort: max'), 'compiled')
  assert.equal(err('"claude-sonnet-5-5"', '  thinking: betweenTools'), 'compiled')
  assert.equal(err('env("MODEL")', '  thinking: budget(2048)\n  effort: high'), 'compiled')
  assert.equal(err('"bedrock-anthropic:us.anthropic.claude-haiku-4-5-20251001-v1:0"', '  thinking: budget(2048)'), 'compiled')
  assert.equal(err('"claude-haiku-9-9"', '  thinking: budget(2048)'), 'compiled')
})
