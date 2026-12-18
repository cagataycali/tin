// The model interface: the one thing the agent loop needs from the outside.
// A provider is a single function, chat(request) -> response.
//
// This file has no dependencies, so it runs in the browser. Real providers
// live in providers.ts (the SDK, for the CLI) and fetch-provider.ts (any host).

/** What the model reads when a call's arguments were not JSON (the same words in src/wasi-agents.ts). */
export const unreadable = (tool: string) => `Error: the arguments for ${tool} were not valid JSON, so the call did not run. Call it again with the arguments as one JSON object.`

export type Block =
  | { type: 'text'; text: string }
  /** invalid: the arguments the model sent were not JSON (input is {}): the agent loop answers with an error and drops the mark */
  | { type: 'tool_use'; id: string; name: string; input: any; invalid?: boolean }
  | { type: 'tool_result'; id: string; text: string; isError: boolean }
  /** An image, document or search result in a question (prelude Part): the Messages API block as is. */
  | { type: 'part'; block: Record<string, unknown> }

export interface Message {
  role: 'user' | 'assistant'
  content: Block[]
  /**
   * The provider's own form of an assistant turn. It is sent back unchanged,
   * because it can hold blocks (such as thinking) that must not be edited.
   */
  raw?: unknown
  /** Anthropic: the code execution container this turn ran in; the next request goes back to it. */
  container?: string
}

export interface ToolSpec {
  name: string
  description: string
  schema: any
}

export interface ChatRequest {
  model: string
  system: string
  messages: Message[]
  tools: ToolSpec[]
  maxTokens: number
  /** the agent's request options (thinking, headers, ...: see src/agent-opts.ts), when it has any */
  options?: Record<string, unknown>
  /** A typed reply through structured outputs (agent option output: json): the JSON Schema of the answer. */
  outputSchema?: unknown
  onText?: (chunk: string) => void
}

export interface ChatResponse {
  /** Anthropic: the code execution container the reply ran in (kept on the assistant message) */
  container?: string
  content: Block[]
  raw?: unknown
  /** pause: the API paused a long server-tool turn (Anthropic pause_turn); the agent loop sends the reply back to continue */
  stop: 'end' | 'tool_use' | 'max_tokens' | 'refusal' | 'pause' | 'context'
  /** Why the model stopped, when it is worth telling the user. */
  detail?: string
  inputTokens: number
  outputTokens: number
  /** Of inputTokens: read from / written to the prompt cache (telemetry: gen_ai.usage.cache_*). */
  cacheReadTokens?: number
  cacheWriteTokens?: number
  /** Of outputTokens: spent thinking (gen_ai.usage.reasoning.output_tokens). */
  reasoningTokens?: number
  /** The provider's own response id, model and stop reason, as sent (gen_ai.response.*). */
  responseId?: string
  responseModel?: string
  stopReason?: string
  /** The stop sequence that ended the reply (Anthropic stop_reason stop_sequence). */
  stopSequence?: string
  /** The provider's usage object as sent (Anthropic: cache_creation by TTL, server_tool_use, service_tier, ...). */
  usage?: Record<string, unknown>
  /** Citations in the reply's text (Anthropic citations_delta), as sent. */
  citations?: unknown[]
  /** Message fields beyond content and usage (Anthropic context_management, diagnostics, input_transformations). */
  extra?: Record<string, unknown>
  /** The provider streamed this reply (gen_ai.request.stream), whether or not anyone listened to the text. */
  streamed?: boolean
}

/** Per-call context a provider may use but that is not part of the request (tapes never see it). */
export interface ChatContext {
  /** W3C trace context of the chat span: providers send it as the traceparent (and tracestate) header. */
  traceparent?: string
  tracestate?: string
  /**
   * Aborted when nobody waits for the reply any more (the asking task was stopped, a server request was abandoned,
   * Ctrl-C, the model timeout): a provider passes it to its fetch so the request ends there too.
   */
  signal?: AbortSignal
}

export type Chat = (req: ChatRequest, ctx?: ChatContext) => ChatResponse | Promise<ChatResponse>

/** Maps a model name to a provider. Returns undefined for names it does not know. */
/**
 * standIn: the offline mock answering for a model that cannot run here (src/providers.ts), as who it stands in for
 * (`model: "tin:2b"`, or agents with no model line). Its answers are nobody's: the runtime approves no guarded call after
 * one, marks it in traces, telemetry, tapes and test results.
 */
export type ModelResolver = (model: string) => { chat: Chat; model: string; standIn?: string } | undefined

// ── mock: a deterministic stand-in, so the agent loop runs offline ───────
//
// `model: "mock"` never calls a network. It behaves like a very literal model:
//   - on a new prompt it calls every tool the prompt mentions by name (or the
//     first tool if none is mentioned), filling arguments from the numbers and
//     quoted strings in the prompt;
//   - after tool results it answers with those results;
//   - when a typed answer is required it fills the shape the same way: text
//     and choices from the prompt; numbers from the prompt for a record, or
//     from the tool results for a bare number.

interface Pool {
  nums: number[]
  strs: string[]
  prompt: string
}

function sample(schema: any, pool: Pool): any {
  if (!schema) return null
  if (schema.enum) {
    const lower = pool.prompt.toLowerCase()
    return schema.enum.find((v: unknown) => lower.includes(String(v).toLowerCase())) ?? schema.enum[0]
  }
  if (schema.anyOf) return sample(schema.anyOf[0], pool)
  switch (schema.type) {
    case 'integer':
      return Math.round(pool.nums.shift() ?? 0)
    case 'number':
      return pool.nums.shift() ?? 0
    case 'boolean':
      return /\b(yes|true)\b/i.test(pool.prompt)
    case 'string':
      return pool.strs.shift() ?? pool.prompt
    case 'array':
      return [sample(schema.items, pool)]
    case 'object': {
      // optional fields are left out
      const required: string[] = schema.required ?? Object.keys(schema.properties ?? {})
      const out: Record<string, unknown> = {}
      for (const k of required) out[k] = sample(schema.properties[k], pool)
      return out
    }
    default:
      return null
  }
}

// the numbers and quoted strings of a text, found the first time a schema asks for them
class LazyPool implements Pool {
  prompt: string
  #nums?: number[]
  #strs?: string[]
  constructor(text: string) {
    this.prompt = text
  }
  get nums(): number[] {
    return (this.#nums ??= (this.prompt.match(/-?\d+(\.\d+)?/g) ?? []).map(Number))
  }
  set nums(v: number[]) {
    this.#nums = v
  }
  get strs(): string[] {
    return (this.#strs ??= [...this.prompt.matchAll(/"([^"]+)"|'([^']+)'/g)].map((m) => m[1] ?? m[2]))
  }
}
const poolFrom = (text: string): Pool => new LazyPool(text)

let mockCalls = 0

// JSON.stringify(x).length without re-serialising what was measured before. Blocks and tool
// specs are not changed once made, so their length is cached; arrays are summed from their items.
const lens = new WeakMap<object, number>()
const strLens = new Map<string, number>()
const jsonLen = (x: unknown): number => {
  if (x === undefined || typeof x === 'function' || x === null) return 4
  if (typeof x === 'number') return Number.isFinite(x) ? String(x).length : 4 // what JSON.stringify writes
  if (typeof x === 'boolean') return x ? 4 : 5
  if (typeof x !== 'string') return JSON.stringify(x).length
  let n = strLens.get(x)
  if (n === undefined) {
    n = JSON.stringify(x).length
    if (strLens.size < 1024) strLens.set(x, n) // system prompts repeat; don't keep every string
  }
  return n
}
const partLen = (x: unknown): number => {
  if (typeof x !== 'object' || x === null) return jsonLen(x)
  let n = lens.get(x)
  if (n === undefined) lens.set(x, (n = JSON.stringify(x).length))
  return n
}
/** JSON.stringify(s).length for a string, without building it. */
const strJsonLen = (s: string): number => {
  let n = 2
  for (let i = 0; i < s.length; i++) {
    const c = s.charCodeAt(i)
    if (c >= 0x20 && c !== 0x22 && c !== 0x5c && (c < 0xd800 || c > 0xdfff)) n += 1
    else if (c === 0x22 || c === 0x5c || c === 8 || c === 9 || c === 10 || c === 12 || c === 13) n += 2
    else if (c < 0x20) n += 6
    else if (c <= 0xdbff && i + 1 < s.length && (s.charCodeAt(i + 1) & 0xfc00) === 0xdc00) (n += 2), i++ // a surrogate pair
    else n += 6 // a lone surrogate is written as \uXXXX
  }
  return n
}
/** JSON.stringify(x).length for a message block (plain objects, arrays, strings, numbers), without building it. */
// object keys repeat (type, text, id, name, input, ...): measure each once
const keyLens = new Map<string, number>()
const keyLen = (k: string): number => {
  let n = keyLens.get(k)
  if (n === undefined) {
    n = strJsonLen(k)
    if (keyLens.size < 4096) keyLens.set(k, n)
  }
  return n
}
export const blockLen = (x: unknown): number => {
  if (typeof x === 'string') return strJsonLen(x)
  if (typeof x !== 'object' || x === null) return jsonLen(x)
  if (Array.isArray(x)) {
    let n = 2 + Math.max(0, x.length - 1)
    for (const v of x) n += v === undefined || typeof v === 'function' || typeof v === 'symbol' ? 4 : blockLen(v)
    return n
  }
  if (Object.getPrototypeOf(x) !== Object.prototype) return JSON.stringify(x).length
  let n = 2
  let first = true
  for (const k in x) {
    const v = (x as any)[k]
    if (v === undefined || typeof v === 'function' || typeof v === 'symbol') continue
    n += (first ? 0 : 1) + keyLen(k) + 1 + blockLen(v)
    first = false
  }
  return n
}
const arrLen = <T>(xs: T[], len: (x: T) => number): number => {
  let n = 2 + Math.max(0, xs.length - 1)
  for (const x of xs) n += len(x)
  return n
}

const NUDGE = 'Reply by calling the `answer` tool'

/** The offline model. It answers synchronously (the runtime then needs no suspension); \`await\` works on it too. */
const textOf = (m: Message): string => {
  let out: string | undefined
  for (const b of m.content) if (b.type === 'text' && !b.text.startsWith(NUDGE)) out = out === undefined ? b.text : out + '\n' + b.text
  return out ?? ''
}
// the question being answered: the most recent thing the user actually said
const questionOf = (req: ChatRequest): string => {
  for (let i = req.messages.length - 1; i >= 0; i--) {
    const t = req.messages[i].role === 'user' ? textOf(req.messages[i]) : ''
    if (t) return t
  }
  return ''
}
const mockUse = (tool: ToolSpec, pool: Pool): Block => ({ type: 'tool_use', id: `mock_${++mockCalls}`, name: tool.name, input: sample(tool.schema, pool) })
const mockReply = (req: ChatRequest, content: Block[], stop: ChatResponse['stop']): ChatResponse => {
  if (req.onText) for (const b of content) if (b.type === 'text') req.onText(b.text)
  // a rough, deterministic token count (4 characters a token), so budgets can be tried offline
  // (the length of JSON.stringify([system, contents, tools]), summed from cached parts)
  const input = 1 + jsonLen(req.system) + 1 + arrLen(req.messages, msgLen) + 1 + arrLen(req.tools, partLen) + 1
  return { content, stop, inputTokens: Math.ceil(input / 4), outputTokens: Math.ceil(arrLen(content, blockLen) / 4) }
}
const msgLen = (m: Message): number => arrLen(m.content, blockLen)
const answerWith = (req: ChatRequest, answer: ToolSpec, summary: string): ChatResponse => {
  const pool = poolFrom(questionOf(req))
  const scalar = Object.keys(answer.schema.properties ?? {}).join() === 'value'
  const fromResults = poolFrom(summary).nums
  pool.nums = scalar ? [...fromResults, ...pool.nums] : [...pool.nums, ...fromResults]
  return mockReply(req, [mockUse(answer, pool)], 'tool_use')
}

/** The offline model. It answers synchronously (the runtime then needs no suspension); \`await\` works on it too. */
export const mockChat = (req: ChatRequest): ChatResponse => {
  const last = req.messages[req.messages.length - 1]
  let answer: ToolSpec | undefined
  for (const t of req.tools) if (t.name === 'answer') answer = t
  let summary: string | undefined
  for (const b of last.content) {
    if (b.type !== 'tool_result') continue
    // a refusal is not a failure: say what happened instead of showing the text the model is told (runtime.ts)
    // (a host's reason comes along: runtime.ts notApproved)
    const denied = /^Tool call not approved(?:: ([^]*))?\. Do not retry it; continue without it\.$/.exec(b.text)
    const piece = !b.isError ? b.text : denied ? `not approved, nothing was done${denied[1] ? ` (${denied[1]})` : ''}` : `error: ${b.text}`
    summary = summary === undefined ? piece : summary + '; ' + piece
  }
  const prompt = textOf(last)
  if (summary !== undefined && !prompt) {
    if (answer) return answerWith(req, answer, summary)
    return mockReply(req, [{ type: 'text', text: `mock: ${summary}` }], 'end')
  }
  const others = answer ? req.tools.filter((t) => t.name !== 'answer') : req.tools
  const lower = prompt.toLowerCase()
  const named = others.filter((t) => lower.includes(t.name.toLowerCase()))
  const calls = named.length ? named : prompt ? others.slice(0, 1) : []
  if (calls.length) {
    const pool = poolFrom(prompt)
    return mockReply(req, calls.map((t) => mockUse(t, pool)), 'tool_use')
  }
  if (answer) return answerWith(req, answer, '')
  return mockReply(req, [{ type: 'text', text: `mock: ${prompt}` }], 'end')
}

/** A failed tool result as text for providers with no error flag: one `Error: ` prefix, never two. */
export const errorText = (text: string): string => (/^Error:/.test(text) ? text : `Error: ${text}`)
