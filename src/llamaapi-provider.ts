// Meta's Llama API (api.llama.com) in its native streamed form: each SSE event is
// `{event: {event_type, delta, stop_reason, metrics}}`. Messages and tools are OpenAI-shaped.
// No SDK and no Node built-ins, so it runs in a browser, a worker or Node.

import type { Chat } from './models.ts'
import { tinChat } from './tin-models.ts'

export const LLAMA_API_BASE_URL = 'https://api.llama.com/v1'

export interface LlamaApiOptions {
  apiKey?: string
  baseUrl?: string
  headers?: Record<string, string>
  fetch?: typeof fetch
  retries?: number
  retryDelay?: number
  /** Extra body fields (temperature, top_p, repetition_penalty, ...). */
  params?: Record<string, unknown>
}

/**
 * One streamed Llama API call as a `Chat`. The provider itself is written in Tin
 * (std/models/llamaapi.tin); this passes the options and the host's fetch to it.
 */
export function llamaApiChat(o: LlamaApiOptions = {}): Chat {
  const { fetch, ...options } = o
  return tinChat('llamaapi', { ...options, baseUrl: o.baseUrl || LLAMA_API_BASE_URL }, { fetch })
}
