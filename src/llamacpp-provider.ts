// llama.cpp's `llama-server`. It speaks the OpenAI chat API, so this is the OpenAI provider
// pointed at a local server (LLAMACPP_BASE_URL, else http://localhost:8080), with hints for
// the ways a local server fails. llama-server serves one model; the name after `llamacpp:`
// is passed along and may be anything (`llamacpp:` alone works).

import type { Chat } from './models.ts'
import { ModelError } from './model-error.ts'
import { openaiChat, type OpenAIOptions } from './openai-provider.ts'

export const LLAMACPP_BASE_URL = 'http://localhost:8080'

export type LlamaCppOptions = Omit<OpenAIOptions, 'dialect' | 'label' | 'needsKey' | 'noKey' | 'maxTokensField'>

/** `http://host:8080` or `http://host:8080/v1` → the /v1 base. */
export function llamacppBase(url?: string): string {
  const u = (url || LLAMACPP_BASE_URL).replace(/\/+$/, '')
  return /\/v\d+$/.test(u) || u.endsWith('/chat/completions') ? u : u + '/v1'
}

export function llamacppChat(o: LlamaCppOptions = {}): Chat {
  const chat = openaiChat({ ...o, baseUrl: llamacppBase(o.baseUrl), label: 'llama.cpp', needsKey: false, maxTokensField: 'max_tokens' })
  return async (req, ctx) => {
    try {
      return await chat({ ...req, model: req.model || 'default' }, ctx)
    } catch (e) {
      if (!(e instanceof ModelError)) throw e
      const m = e.message
      if (/could not reach/.test(m)) throw new ModelError(`${m} — is llama-server running? Start it with \`llama-server -m model.gguf --jinja\`, or set LLAMACPP_BASE_URL`)
      if (/jinja/i.test(m) || (req.tools.length && /tools? (param|are not supported)/i.test(m))) throw new ModelError(`${m} — tool calls need llama-server started with --jinja`, e.status)
      if (/context|kv cache|n_ctx/i.test(m) && /exceed|too (long|large)|larger than|full/i.test(m)) throw new ModelError(`${m} — the conversation is longer than the server's context; start llama-server with a larger -c`, e.status)
      throw e
    }
  }
}
