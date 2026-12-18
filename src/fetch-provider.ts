// A model provider built on `fetch` alone: the Anthropic Messages API, streamed.
//
// No SDK and no Node built-ins, so the same code runs in a browser, a worker,
// Deno or Node. In a browser the user's own key goes straight to the provider
// (with the `anthropic-dangerous-direct-browser-access` header); it is never
// sent anywhere else. See docs/HOST-API.md.

import type { Chat, Message, ModelResolver } from './models.ts'
import { tinChat } from './tin-models.ts'

/** The model of an agent with no `model:` and no $TIN_MODEL: the Tin model on this machine (src/local-model.ts). */
export const DEFAULT_MODEL = 'tin'
/** The Claude model a Claude-only resolver uses when it is asked for no model in particular. */
export const DEFAULT_CLAUDE = 'claude-opus-5-5'

/** What a model call says when there is no key to call with. */
export const NO_KEY = 'no model key: set ANTHROPIC_API_KEY, or run offline with `model: "mock"` or `--replay <tape.json>`'

import { ModelError } from './model-error.ts'
export { ModelError }

/** The conversation in the Messages API's shape. Shared with the SDK providers. */
export function toParams(messages: Message[]): any[] {
  return messages.map((m) => {
    // assistant turns go back exactly as the API produced them (thinking blocks included)
    if (m.role === 'assistant' && Array.isArray(m.raw)) return { role: 'assistant', content: m.raw }
    return {
      role: m.role,
      content: m.content.map((b) => {
        if (b.type === 'text') return { type: 'text', text: b.text }
        if (b.type === 'part') return b.block
        if (b.type === 'tool_use') return { type: 'tool_use', id: b.id, name: b.name, input: b.input }
        return { type: 'tool_result', tool_use_id: b.id, content: b.text, is_error: b.isError }
      }),
    }
  })
}

/** Extended thinking: 'adaptive' (the model decides), a token budget, or off (the default). */
export type Thinking = 'adaptive' | number | undefined

export interface AnthropicExtras {
  /** Prompt caching: cache points on the system prompt, the tools and the latest user turn. Default true. */
  cache?: boolean
  thinking?: Thinking
}

/** TIN_THINKING ("adaptive", a budget like "8000", or "off") as a Thinking value. */
export function parseThinking(text: string | undefined): Thinking {
  const t = (text ?? '').trim().toLowerCase()
  if (!t || t === 'off' || t === 'none' || t === '0') return undefined
  if (t === 'adaptive' || t === 'on' || t === 'auto') return 'adaptive'
  const n = Number(t)
  if (Number.isInteger(n) && n >= 1024) return n
  throw new ModelError(`TIN_THINKING must be "adaptive", "off" or a token budget of at least 1024, not '${text}'`)
}

const CACHE = { type: 'ephemeral' } as const
/** Block types the API accepts cache_control on. */
const CACHEABLE = new Set(['text', 'tool_use', 'tool_result', 'image', 'document'])

/**
 * Prompt caching and thinking for a Messages request, shared by the fetch and SDK providers.
 * Cache points: the system prompt, the last tool (which caches every tool) and the last block
 * of the latest user turn, so each turn reads the conversation so far from the cache.
 */
export function applyAnthropicExtras(params: Record<string, any>, o: AnthropicExtras): void {
  if (o.cache !== false) {
    if (typeof params.system === 'string' && params.system) params.system = [{ type: 'text', text: params.system, cache_control: CACHE }]
    if (params.tools?.length) params.tools = params.tools.map((t: any, i: number, all: any[]) => (i === all.length - 1 ? { ...t, cache_control: CACHE } : t))
    const msgs: any[] = params.messages ?? []
    for (let i = msgs.length - 1; i >= 0; i--) {
      if (msgs[i].role !== 'user' || !Array.isArray(msgs[i].content)) continue
      const content = [...msgs[i].content]
      for (let j = content.length - 1; j >= 0; j--) {
        if (CACHEABLE.has(content[j].type)) {
          content[j] = { ...content[j], cache_control: CACHE }
          msgs[i] = { ...msgs[i], content }
          break
        }
      }
      break
    }
  }
  if (o.thinking === 'adaptive') params.thinking = { type: 'adaptive' }
  else if (typeof o.thinking === 'number') {
    params.thinking = { type: 'enabled', budget_tokens: o.thinking }
    // the budget is part of max_tokens, so leave room for the answer
    if (params.max_tokens <= o.thinking) params.max_tokens = o.thinking + Math.max(1024, params.max_tokens)
  }
}

export interface FetchModelOptions extends AnthropicExtras {
  /** The user's API key. In a browser, keep it in memory or localStorage; never ship it. */
  apiKey: string
  /** An OAuth / auth token, sent as `authorization: Bearer` when there is no apiKey (ANTHROPIC_AUTH_TOKEN). */
  authToken?: string
  /** Defaults to globalThis.fetch. Tests pass a scripted one. */
  fetch?: typeof fetch
  /** Defaults to https://api.anthropic.com. */
  baseUrl?: string
  /** Used for agents without `model:`. Defaults to claude-opus-5-5. */
  defaultModel?: string
  /** Retries on 429, 5xx and network errors. Default 2. */
  retries?: number
  /** First retry delay in ms (doubles each time). Default 500. */
  retryDelay?: number
  /** Send the header that lets a browser page call the API directly. Default true. */
  browser?: boolean
}

/** Parse a server-sent-events body into `{event, data}` records. */
export async function* sse(body: ReadableStream<Uint8Array>): AsyncGenerator<{ event: string; data: string }> {
  const reader = body.getReader()
  const dec = new TextDecoder()
  let buf = ''
  for (;;) {
    let r: ReadableStreamReadResult<Uint8Array>
    try {
      r = await reader.read()
    } catch (e: any) {
      // found live: a dropped connection surfaced as just "terminated"
      throw new ModelError(`model call failed: the connection closed mid-reply (${e?.cause?.code ?? e?.message ?? e})`)
    }
    const { value, done } = r
    if (value) buf += dec.decode(value, { stream: true })
    if (done) buf += dec.decode()
    let cut: number
    while ((cut = buf.search(/\r?\n\r?\n/)) >= 0) {
      const chunk = buf.slice(0, cut)
      buf = buf.slice(cut).replace(/^\r?\n\r?\n/, '')
      let event = 'message'
      const data: string[] = []
      for (const line of chunk.split(/\r?\n/)) {
        if (line.startsWith('event:')) event = line.slice(6).trim()
        else if (line.startsWith('data:')) data.push(line.slice(5).replace(/^ /, ''))
      }
      if (data.length) yield { event, data: data.join('\n') }
    }
    if (done) return
  }
}

/**
 * One streamed Messages call as a `Chat`. The provider itself is written in Tin
 * (std/models/anthropic.tin); this passes the options and the host's fetch to it.
 */
export function fetchChat(o: FetchModelOptions): Chat {
  /** Output maxima the API's model list gave (models the table does not have), so it is asked once. */
  const limits = new Map<string, number>()
  const tin = tinChat('anthropic', (req) => ({
    apiKey: o.apiKey, authToken: o.authToken ?? '', baseUrl: o.baseUrl ?? 'https://api.anthropic.com', browser: o.browser !== false, cache: o.cache !== false,
    thinking: o.thinking === undefined ? '' : String(o.thinking), retries: o.retries ?? 2, retryDelay: o.retryDelay ?? 500,
    maxTokensLimit: limits.get(req.model) ?? 0,
  }), { fetch: o.fetch })
  return async (req, ctx) => {
    const r = (await tin(req, ctx)) as Awaited<ReturnType<Chat>> & { maxTokensLimit?: number }
    if (r.maxTokensLimit) {
      limits.set(req.model, r.maxTokensLimit)
      delete r.maxTokensLimit
    }
    return r
  }
}

/**
 * A resolver for `RuntimeOptions.models` that sends every Claude model name to the
 * Messages API over fetch. Provider-prefixed names (`x.anthropic.claude-…`) are mapped to
 * their plain names. `anthropic:<id>` sends any id: the API says whether it exists.
 */
export function fetchModels(o: FetchModelOptions): ModelResolver {
  const chat = fetchChat(o)
  return (wanted) => {
    const asked = wanted || o.defaultModel || DEFAULT_CLAUDE
    const named = /^anthropic:/i.test(asked)
    const model = (named ? asked.slice('anthropic:'.length) : asked).replace(/^.*anthropic\./, '') || DEFAULT_CLAUDE
    if (!named && !model.startsWith('claude-')) return undefined
    return { chat, model }
  }
}
