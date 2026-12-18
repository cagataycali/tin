// Model names: `provider:model`, e.g. `openai:gpt-5.1`, `anthropic:claude-opus-5-5`.
// The provider is the text before the first colon, when that text is a provider Tin knows.
// Everything after it is the provider's own model id, colons included (`ollama:llama3:8b`).
// `tin` alone is the local Tin model (`tin:2b`). A name with no known prefix is a Claude name (`claude-…`) or `mock`, as before.

import { ModelError } from './model-error.ts'

/** Providers that can be named as a prefix. */
export const PROVIDERS = ['anthropic', 'openai', 'openai-responses', 'gemini', 'mistral', 'ollama', 'llamacpp', 'llamaapi', 'litellm', 'writer', 'vercel', 'bedrock', 'bedrock-anthropic', 'tin', 'vertex', 'cosmos'] as const
export type ProviderName = (typeof PROVIDERS)[number]

export function splitModel(name: string): { provider?: ProviderName; model: string } {
  // the Tin model on this machine: `tin` is `tin:2b` (src/local-model.ts)
  if (name.toLowerCase() === 'tin') return { provider: 'tin', model: '' }
  const i = name.indexOf(':')
  if (i > 0) {
    const p = name.slice(0, i).toLowerCase()
    if ((PROVIDERS as readonly string[]).includes(p)) return { provider: p as ProviderName, model: name.slice(i + 1) }
  }
  return { model: name }
}

/** Headers from an environment variable holding a JSON object, e.g. OPENAI_HEADERS='{"api-key":"…"}'. */
export function envHeaders(text: string | undefined, variable: string): Record<string, string> | undefined {
  if (!text) return undefined
  let j: unknown
  try {
    j = JSON.parse(text)
  } catch {
    throw new ModelError(`${variable} must be a JSON object of header names to values, e.g. {"api-key": "…"}`)
  }
  if (!j || typeof j !== 'object' || Array.isArray(j)) throw new ModelError(`${variable} must be a JSON object of header names to values`)
  return Object.fromEntries(Object.entries(j as Record<string, unknown>).map(([k, v]) => [k, String(v)]))
}
