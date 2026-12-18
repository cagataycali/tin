// Ollama's native chat API (/api/chat), streamed as one JSON object per line.
// Local by default (OLLAMA_HOST, else http://localhost:11434); no key.
// No SDK and no Node built-ins, so it runs in a browser, a worker or Node.

import { errorText, type Block, type Chat, type ChatContext, type ChatRequest, type ChatResponse, type Message } from './models.ts'
import { tinChat } from './tin-models.ts'

export const OLLAMA_HOST = 'http://localhost:11434'

export interface OllamaOptions {
  /** `http://host:port`, or Ollama's own `host:port` form (OLLAMA_HOST). */
  host?: string
  /** For a hosted or proxied Ollama that wants one. Sent as a bearer token. */
  apiKey?: string
  headers?: Record<string, string>
  fetch?: typeof fetch
  retries?: number
  retryDelay?: number
  /** Merged into `options` (temperature, num_ctx, ...). */
  options?: Record<string, unknown>
  /** Ollama's `think` flag for reasoning models. Thinking is never part of the reply. */
  think?: boolean | 'low' | 'medium' | 'high'
  /** How long the model stays loaded after the call (`keep_alive`, e.g. "5m"). */
  keepAlive?: string
}

/** OLLAMA_HOST as a URL: `0.0.0.0:11434` → `http://localhost:11434`, `myhost` → `http://myhost:11434`. */
export function ollamaUrl(host?: string): string {
  const h = (host || OLLAMA_HOST).trim().replace(/\/+$/, '')
  const schemed = /^https?:\/\//.test(h)
  const u = new URL(schemed ? h : 'http://' + h)
  if (u.hostname === '0.0.0.0') u.hostname = 'localhost'
  // Ollama's own form, `host` or `host:port`, means its default port when none is given
  if (!schemed && !u.port) u.port = '11434'
  return u.toString().replace(/\/+$/, '')
}

export function toOllamaMessages(system: string, messages: Message[]): any[] {
  const out: any[] = []
  const names = new Map<string, string>()
  if (system) out.push({ role: 'system', content: system })
  for (const m of messages) {
    if (m.role === 'assistant') {
      const calls = m.content.filter((b) => b.type === 'tool_use') as Extract<Block, { type: 'tool_use' }>[]
      for (const c of calls) names.set(c.id, c.name)
      const msg: any = { role: 'assistant', content: m.content.map((b) => (b.type === 'text' ? b.text : '')).join('') }
      if (calls.length) msg.tool_calls = calls.map((c) => ({ function: { name: c.name, arguments: c.input ?? {} } }))
      out.push(msg)
      continue
    }
    const texts: string[] = []
    for (const b of m.content) {
      if (b.type === 'tool_result') out.push({ role: 'tool', tool_name: names.get(b.id) ?? '', content: b.isError ? errorText(b.text) : b.text })
      else if (b.type === 'text') texts.push(b.text)
    }
    if (texts.length) out.push({ role: 'user', content: texts.join('\n') })
  }
  return out
}

let calls = 0

/**
 * One streamed /api/chat call as a `Chat`. The provider itself is written in Tin
 * (std/models/ollama.tin); this resolves OLLAMA_HOST to a URL, passes the options and the host's
 * fetch to it, and numbers made-up tool-call ids (ollama_<n>) process-wide, as before.
 */
export function ollamaChat(o: OllamaOptions = {}): Chat {
  const { fetch, host, ...options } = o
  const tin = tinChat('ollama', { ...options, baseUrl: ollamaUrl(host) }, { fetch })
  return async (req: ChatRequest, ctx?: ChatContext): Promise<ChatResponse> => {
    const r = (await tin(req, ctx)) as ChatResponse & { generatedIds?: number[] }
    for (const i of r.generatedIds ?? []) {
      const b = r.content[i]
      if (b?.type === 'tool_use') b.id = `ollama_${++calls}`
    }
    delete r.generatedIds
    return r
  }
}
