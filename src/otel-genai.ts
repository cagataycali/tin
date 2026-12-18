// GenAI semantic-convention helpers for the agent loop (runtime.ts): the attribute names and values the
// OpenTelemetry GenAI conventions give (semantic-conventions-genai, main, 2026-11-16) for invoke_agent,
// chat (client inference) and execute_tool spans. Browser-safe, no dependencies.
//
// Decisions:
// - gen_ai.provider.name uses the convention's well-known values where one exists (anthropic, openai,
//   aws.bedrock, gcp.gemini, mistral_ai); otherwise the Tin provider prefix (ollama, llamacpp…). A model
//   string with no prefix is a Claude name (anthropic) or "mock" (tin.mock).
// - Usage: Tin's ChatResponse.inputTokens already INCLUDES cache read/write tokens (std/models/anthropic.tin
//   sums them), which is what the convention asks for gen_ai.usage.input_tokens.
// - Content (prompts, replies, tool arguments/results) is added only when the caller says so
//   (OTEL_INSTRUMENTATION_GENAI_CAPTURE_MESSAGE_CONTENT); see contentAttrs.

import type { Attrs, Span } from './otel.ts'
import type { Meter } from './otel-metrics.ts'
import type { ChatRequest, ChatResponse, Message } from './models.ts'

/** Tin's provider prefixes (model-names.ts PROVIDERS; not imported: it would close an import cycle in the
 * run bundle; tests/otel-agents.test.ts checks the two lists match). */
export const PREFIXES = ['anthropic', 'openai', 'openai-responses', 'gemini', 'mistral', 'ollama', 'llamacpp', 'llamaapi', 'litellm', 'writer', 'vercel', 'bedrock', 'bedrock-anthropic', 'tin', 'vertex', 'cosmos']
const splitModel = (name: string): { provider?: string; model: string } => {
  const i = name.indexOf(':')
  const p = i > 0 ? name.slice(0, i).toLowerCase() : ''
  return PREFIXES.includes(p) ? { provider: p, model: name.slice(i + 1) } : { model: name }
}

const WELL_KNOWN: Record<string, string> = {
  anthropic: 'anthropic',
  openai: 'openai',
  'openai-responses': 'openai',
  gemini: 'gcp.gemini',
  vertex: 'gcp.vertex_ai',
  mistral: 'mistral_ai',
  bedrock: 'aws.bedrock',
  'bedrock-anthropic': 'aws.bedrock',
}

/** gen_ai.provider.name and gen_ai.request.model for a Tin model string. */
export function providerOf(wanted: string): { provider: string; model: string } {
  if (wanted === 'mock') return { provider: 'tin.mock', model: 'mock' }
  if (wanted.includes('|') || wanted.startsWith('route(')) return { provider: 'tin.routing', model: wanted }
  if (wanted === 'tin') return { provider: 'tin', model: '2b' }
  const { provider, model } = splitModel(wanted)
  if (!provider) return { provider: 'anthropic', model }
  return { provider: WELL_KNOWN[provider] ?? provider, model }
}

/** The convention's finish reasons are the provider's own when known, else Tin's stop. */
const FINISH: Record<ChatResponse['stop'], string> = { end: 'stop', tool_use: 'tool_call', max_tokens: 'length', refusal: 'content_filter', pause: 'pause', context: 'length' }

/** Attributes known after a model call (gen_ai.response.*, gen_ai.usage.*). */
export function responseAttrs(res: ChatResponse): Attrs {
  const a: Attrs = {
    'gen_ai.response.finish_reasons': [res.stopReason ?? FINISH[res.stop] ?? res.stop],
    'gen_ai.usage.input_tokens': res.inputTokens,
    'gen_ai.usage.output_tokens': res.outputTokens,
  }
  if (res.cacheReadTokens) a['gen_ai.usage.cache_read.input_tokens'] = res.cacheReadTokens
  if (res.cacheWriteTokens) a['gen_ai.usage.cache_write.input_tokens'] = res.cacheWriteTokens
  if (res.reasoningTokens) a['gen_ai.usage.reasoning.output_tokens'] = res.reasoningTokens
  if (res.responseId) a['gen_ai.response.id'] = res.responseId
  if (res.responseModel) a['gen_ai.response.model'] = res.responseModel
  if (res.streamed) a['gen_ai.request.stream'] = true
  return a
}

/** Running totals for an invoke_agent span (the convention puts the sum of its calls there). */
export class Usage {
  input = 0
  output = 0
  cacheRead = 0
  cacheWrite = 0
  reasoning = 0
  calls = 0
  tools = 0
  add(res: ChatResponse) {
    this.calls++
    this.input += res.inputTokens
    this.output += res.outputTokens
    this.cacheRead += res.cacheReadTokens ?? 0
    this.cacheWrite += res.cacheWriteTokens ?? 0
    this.reasoning += res.reasoningTokens ?? 0
  }
  attrs(): Attrs {
    const a: Attrs = { 'gen_ai.usage.input_tokens': this.input, 'gen_ai.usage.output_tokens': this.output, 'tin.agent.model_calls': this.calls, 'tin.agent.tool_calls': this.tools }
    if (this.cacheRead) a['gen_ai.usage.cache_read.input_tokens'] = this.cacheRead
    if (this.cacheWrite) a['gen_ai.usage.cache_write.input_tokens'] = this.cacheWrite
    if (this.reasoning) a['gen_ai.usage.reasoning.output_tokens'] = this.reasoning
    return a
  }
}

/** The convention's message shape (gen_ai.input.messages / gen_ai.output.messages), as JSON text. */
export function messagesJson(messages: Message[]): string {
  return JSON.stringify(
    messages.map((m) => ({
      role: m.role === 'user' && m.content.length && m.content.every((b) => b.type === 'tool_result') ? 'tool' : m.role,
      parts: m.content.map((b) => {
        if (b.type === 'text') return { type: 'text', content: b.text }
        if (b.type === 'tool_use') return { type: 'tool_call', id: b.id, name: b.name, arguments: b.input }
        if (b.type === 'tool_result') return { type: 'tool_call_response', id: b.id, response: b.text }
        // Cached text is wrapped in a part too. For attachments keep only the kind, never bytes, URLs or file ids.
        if (b.block.type === 'text' && typeof b.block.text === 'string') return { type: 'text', content: b.block.text }
        return { type: typeof b.block.type === 'string' ? b.block.type : 'part' }
      }),
    })),
  )
}

/** Opt-in content attributes for a chat span: system, input messages, tool definitions. */
export function requestContentAttrs(req: ChatRequest): Attrs {
  const a: Attrs = { 'gen_ai.input.messages': messagesJson(req.messages) }
  if (req.system) a['gen_ai.system_instructions'] = JSON.stringify([{ type: 'text', content: req.system }])
  if (req.tools.length) a['gen_ai.tool.definitions'] = JSON.stringify(req.tools.map((t) => ({ type: 'function', name: t.name, description: t.description, parameters: t.schema })))
  return a
}

export function outputContentAttrs(res: ChatResponse): Attrs {
  return { 'gen_ai.output.messages': messagesJson([{ role: 'assistant', content: res.content }]).replace(/^\[\{/, '[{"finish_reason":' + JSON.stringify(FINISH[res.stop] ?? res.stop) + ',') }
}

// ── metrics from finished spans ────────────────────────────────────────

const secs = (s: Span) => Number((s.end ?? s.start) - s.start) / 1e9
const pick = (s: Span, keys: string[]): Attrs => {
  const a: Attrs = {}
  for (const k of keys) if (s.attrs[k] !== undefined) a[k] = s.attrs[k]
  return a
}
const BASE = ['gen_ai.operation.name', 'gen_ai.provider.name', 'gen_ai.request.model', 'error.type']

/** A finished chat span → operation duration, token usage (old + new instruments). */
export function chatMetrics(m: Meter, s: Span, res: ChatResponse | undefined): void {
  const a = pick(s, [...BASE, 'gen_ai.response.model'])
  m.record('gen_ai.client.operation.duration', secs(s), a)
  if (!res) return
  m.record('gen_ai.client.token.usage', res.inputTokens, { ...a, 'gen_ai.token.type': 'input' })
  m.record('gen_ai.client.token.usage', res.outputTokens, { ...a, 'gen_ai.token.type': 'output' })
  m.record('gen_ai.client.inference.usage.input_tokens', res.inputTokens, a)
  m.record('gen_ai.client.inference.usage.output_tokens', res.outputTokens, a)
  if (res.cacheReadTokens) m.record('gen_ai.client.inference.usage.cache_read.input_tokens', res.cacheReadTokens, a)
  if (res.cacheWriteTokens) m.record('gen_ai.client.inference.usage.cache_write.input_tokens', res.cacheWriteTokens, a)
  if (res.reasoningTokens) m.record('gen_ai.client.inference.usage.reasoning.output_tokens', res.reasoningTokens, a)
}

/** A finished invoke_agent span → agent duration and how many model/tool calls it made. */
export function agentMetrics(m: Meter, s: Span, u: Usage): void {
  const a = pick(s, [...BASE, 'gen_ai.agent.name'])
  m.record('gen_ai.invoke_agent.duration', secs(s), a)
  m.record('gen_ai.invoke_agent.inference_calls', u.calls, a)
  m.record('gen_ai.invoke_agent.tool_calls', u.tools, a)
}

/** A finished execute_tool span → tool duration. */
export function toolMetrics(m: Meter, s: Span): void {
  m.record('gen_ai.execute_tool.duration', secs(s), pick(s, ['gen_ai.operation.name', 'gen_ai.tool.name', 'gen_ai.tool.type', 'gen_ai.agent.name', 'error.type']))
}

/** A finished robot.run span (src/robot-prelude.ts __rt_end) → tick and policy-time histograms and the run's counters. */
export function robotMetrics(m: Meter, s: Span): void {
  const a = pick(s, ['tin.robot.model', 'tin.robot.world', 'tin.robot.policy', 'error.type'])
  const n = (k: string) => Number(s.attrs[k] ?? 0)
  const hist = (k: string) => String(s.attrs[k] ?? '').split(',').map(Number)
  const ticks = n('tin.robot.ticks')
  for (const [name, key] of [['tin.robot.tick.duration', 'tick'], ['tin.robot.policy.duration', 'policy']] as const) {
    m.merge(name, a, hist(`tin.robot.${key}.hist`), (n(`tin.robot.${key}.avg_ms`) * ticks) / 1000, n(`tin.robot.${key}.min_ms`) / 1000, n(`tin.robot.${key}.max_ms`) / 1000)
  }
  m.record('tin.robot.ticks', ticks, a)
  m.record('tin.robot.misses', n('tin.robot.misses'), a)
  m.record('tin.robot.clips', n('tin.robot.clips'), a)
  if (s.attrs['error.type'] !== undefined) m.record('tin.robot.faults', 1, a)
  m.record('tin.robot.runs', 1, { ...a, 'tin.robot.stopped_by': String(s.attrs['tin.robot.stopped_by'] ?? '').replace(/:.*/, '') })
}
