// OpenAI Chat Completions over fetch, streamed. Also the provider for every
// OpenAI-compatible endpoint: set `baseUrl` (vLLM, LM Studio, llama.cpp's server,
// Together, Groq, OpenRouter, DeepSeek, a LiteLLM proxy, ...).
//
// No SDK and no Node built-ins, so it runs in a browser, a worker or Node.

import { errorText, type Block, type Chat, type Message } from './models.ts'
import { ModelError } from './fetch-provider.ts'
import { tinChat } from './tin-models.ts'

export const OPENAI_BASE_URL = 'https://api.openai.com/v1'

export interface OpenAIOptions {
  /** Sent as `Authorization: Bearer <key>`. Local servers often need none: pass ''. */
  apiKey?: string
  /** Up to and including the version segment, e.g. http://localhost:8000/v1. Defaults to OpenAI's. */
  baseUrl?: string
  /** Extra request headers (an `api-key` header for Azure-style endpoints, OpenRouter's `HTTP-Referer`, ...). */
  headers?: Record<string, string>
  /** Defaults to globalThis.fetch. Tests pass a scripted one. */
  fetch?: typeof fetch
  /** Retries on 429, 5xx and network errors. Default 2. */
  retries?: number
  /** First retry delay in ms (doubles each time). Default 500. */
  retryDelay?: number
  /**
   * Which field carries the output limit. OpenAI's own API wants `max_completion_tokens`;
   * many compatible servers only read `max_tokens`. Default: the first for api.openai.com,
   * the second anywhere else.
   */
  maxTokensField?: 'max_tokens' | 'max_completion_tokens'
  /** Ask for token usage in the stream (`stream_options.include_usage`). Default true. */
  streamUsage?: boolean
  /** Extra body fields merged into every request (temperature, reasoning_effort, ...). */
  params?: Record<string, unknown>
  /** The name used in error messages. Default 'openai'. */
  label?: string
  /** True if a request without a key should fail before sending. Default: true for api.openai.com only. */
  needsKey?: boolean
  /** The message used when a key is needed and missing. */
  noKey?: string
  /**
   * Small differences between OpenAI-shaped APIs. `mistral`: tool-call ids must be 9 letters or
   * digits (ids from another provider are mapped, the same id always to the same one), and tool
   * results carry the tool's name.
   */
  dialect?: 'openai' | 'mistral'
  /** Send "" instead of null as the content of an assistant turn that only calls tools. */
  noNullContent?: boolean
}

/** A 9-character id of letters and digits for `id`, the same every time (Mistral's id shape). */
export function shortId(id: string): string {
  if (/^[a-zA-Z0-9]{9}$/.test(id)) return id
  let h1 = 0x811c9dc5
  let h2 = 0x9e3779b9
  for (let i = 0; i < id.length; i++) {
    h1 = Math.imul(h1 ^ id.charCodeAt(i), 16777619)
    h2 = Math.imul(h2 ^ id.charCodeAt(i), 2246822519)
  }
  const a = (h1 >>> 0).toString(36).padStart(7, '0')
  const b = (h2 >>> 0).toString(36).padStart(7, '0')
  return (a + b).slice(-9)
}

/** The conversation in Chat Completions' shape. A user turn holding tool results becomes `tool` messages. */
export function toOpenAIMessages(system: string, messages: Message[], dialect: OpenAIOptions['dialect'] = 'openai'): any[] {
  const mistral = dialect === 'mistral'
  const idOf = mistral ? shortId : (id: string) => id
  const names = new Map<string, string>()
  const out: any[] = []
  if (system) out.push({ role: 'system', content: system })
  for (const m of messages) {
    if (m.role === 'assistant') {
      const text = m.content.map((b) => (b.type === 'text' ? b.text : '')).join('')
      const calls = m.content.filter((b) => b.type === 'tool_use') as Extract<Block, { type: 'tool_use' }>[]
      const msg: any = { role: 'assistant', content: text || (calls.length ? null : '') }
      for (const c of calls) names.set(c.id, c.name)
      if (calls.length) msg.tool_calls = calls.map((c) => ({ id: idOf(c.id), type: 'function', function: { name: c.name, arguments: JSON.stringify(c.input ?? {}) } }))
      out.push(msg)
      continue
    }
    const texts: string[] = []
    for (const b of m.content) {
      if (b.type === 'tool_result') {
        const msg: any = { role: 'tool', tool_call_id: idOf(b.id), content: b.isError ? errorText(b.text) : b.text }
        if (mistral && names.has(b.id)) msg.name = names.get(b.id)
        out.push(msg)
      }
      else if (b.type === 'text') texts.push(b.text)
    }
    if (texts.length) out.push({ role: 'user', content: texts.join('\n') })
  }
  return out
}

/**
 * One streamed Chat Completions call as a `Chat`. The provider itself is written in Tin
 * (std/models/openai.tin); this passes the options and the host's fetch to it.
 */
export function openaiChat(o: OpenAIOptions = {}): Chat {
  const { fetch, ...options } = o
  const tin = tinChat('openai', options as Record<string, unknown>, { fetch })
  return async (req, ctx) => {
    try {
      return await tin(req, ctx)
    } catch (e) {
      // in a browser, a request blocked by CORS looks like a network failure: say so
      if (e instanceof ModelError && inBrowser() && /^model call failed: could not reach .* at /.test(e.message) && !e.message.includes('CORS')) {
        throw new ModelError(e.message + ". In a browser this is usually CORS: the server must allow this page's origin", e.status)
      }
      throw e
    }
  }
}

/**
 * gpt-oss sometimes leaks its chat-format tokens into a tool name ("stock<|channel|>commentary"),
 * seen live on OpenAI-compatible servers. A tool name never contains "<|", so cut there.
 */
export const toolName = (name: string): string => {
  const i = name.indexOf('<|')
  return i > 0 ? name.slice(0, i) : name
}

/** Running in a web page or a web worker (where a blocked cross-origin request looks like a network failure). */
export const inBrowser = (): boolean => typeof (globalThis as any).document !== 'undefined' || typeof (globalThis as any).WorkerGlobalScope !== 'undefined'
