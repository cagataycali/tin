// Google Gemini (the Gemini API's generateContent) over fetch, streamed as SSE.
// No SDK and no Node built-ins, so it runs in a browser, a worker or Node.

import type { Chat, ChatContext, ChatRequest, ChatResponse, Message } from './models.ts'
import { ModelError } from './fetch-provider.ts'
import { tinChat } from './tin-models.ts'

export const GEMINI_BASE_URL = 'https://generativelanguage.googleapis.com/v1beta'
/** Vertex AI express mode (an API key, no project): the same generateContent API under publishers/google. */
export const VERTEX_EXPRESS_URL = 'https://aiplatform.googleapis.com/v1/publishers/google'

export interface GeminiOptions {
  /** Sent as `x-goog-api-key`. */
  apiKey?: string
  /** Up to and including the version segment. Defaults to the public Gemini API (v1beta). */
  baseUrl?: string
  headers?: Record<string, string>
  fetch?: typeof fetch
  retries?: number
  retryDelay?: number
  /** Merged into `generationConfig` (temperature, thinkingConfig, ...). */
  generationConfig?: Record<string, unknown>
}

/** What `raw` holds for an assistant turn from Gemini: its parts, thought signatures included. */
interface Raw {
  gemini: any[]
}
const isRaw = (r: unknown): r is Raw => !!r && typeof r === 'object' && Array.isArray((r as Raw).gemini)

/** The conversation as Gemini `contents`. A tool result needs its call's name, found from the earlier call. */
export function toGeminiContents(messages: Message[]): any[] {
  const names = new Map<string, string>()
  const out: any[] = []
  for (const m of messages) {
    if (m.role === 'assistant') {
      for (const b of m.content) if (b.type === 'tool_use') names.set(b.id, b.name)
      if (isRaw(m.raw)) {
        out.push({ role: 'model', parts: m.raw.gemini })
        continue
      }
      const parts: any[] = []
      for (const b of m.content) {
        if (b.type === 'text' && b.text) parts.push({ text: b.text })
        else if (b.type === 'tool_use') parts.push({ functionCall: { name: b.name, args: b.input ?? {} } })
      }
      out.push({ role: 'model', parts: parts.length ? parts : [{ text: '' }] })
      continue
    }
    const parts: any[] = []
    for (const b of m.content) {
      if (b.type === 'tool_result') {
        const response = b.isError ? { error: b.text } : { result: b.text }
        parts.push({ functionResponse: { name: names.get(b.id) ?? b.id, response } })
      } else if (b.type === 'text') parts.push({ text: b.text })
    }
    if (parts.length) out.push({ role: 'user', parts })
  }
  return out
}

let calls = 0

/**
 * One streamed Gemini call as a `Chat`. The provider itself is written in Tin
 * (std/models/gemini.tin); this passes the options and the host's fetch to it, and numbers
 * made-up tool-call ids (gemini_<n>) process-wide, as before.
 */
export function geminiChat(o: GeminiOptions = {}): Chat {
  const { fetch, ...options } = o
  const tin = tinChat('gemini', options as Record<string, unknown>, { fetch })
  return async (req: ChatRequest, ctx?: ChatContext): Promise<ChatResponse> => {
    // the Tin provider says which key is missing (Gemini API or Vertex AI); a bearer header counts as a key
    if (!o.apiKey && !Object.keys(o.headers ?? {}).some((h) => h.toLowerCase() === 'authorization')) throw new ModelError(o.baseUrl?.includes('aiplatform.googleapis.com') ? 'no model key: set VERTEX_API_KEY (a Vertex AI express key), or GOOGLE_CLOUD_PROJECT with GOOGLE_OAUTH_ACCESS_TOKEN, or run offline with `model: "mock"`' : 'no model key: set GEMINI_API_KEY (or GOOGLE_API_KEY), or run offline with `model: "mock"`')
    const r = (await tin(req, ctx)) as ChatResponse & { generatedIds?: number[] }
    // numbered here, after the call, so concurrent calls never share an id
    for (const i of r.generatedIds ?? []) {
      const b = r.content[i]
      if (b?.type === 'tool_use') b.id = `gemini_${++calls}`
    }
    delete r.generatedIds
    return r
  }
}
