// A LiteLLM proxy. It speaks the OpenAI chat API and routes to whatever its config names,
// so this is the OpenAI provider pointed at the proxy (LITELLM_BASE_URL, else
// http://localhost:4000) with its key (LITELLM_API_KEY, the proxy's master or virtual key).
// Model names are the proxy's own: `litellm:gpt-4o`, `litellm:anthropic/claude-opus-5-5`.

import type { Chat } from './models.ts'
import { ModelError } from './model-error.ts'
import { openaiChat, type OpenAIOptions } from './openai-provider.ts'

export const LITELLM_BASE_URL = 'http://localhost:4000'

export type LiteLLMOptions = Omit<OpenAIOptions, 'dialect' | 'label' | 'needsKey' | 'noKey' | 'maxTokensField'>

export function litellmChat(o: LiteLLMOptions = {}): Chat {
  const chat = openaiChat({ ...o, baseUrl: o.baseUrl || LITELLM_BASE_URL, label: 'litellm', needsKey: false, maxTokensField: 'max_tokens' })
  return async (req, ctx) => {
    try {
      return await chat(req, ctx)
    } catch (e) {
      if (e instanceof ModelError && /could not reach/.test(e.message)) throw new ModelError(`${e.message} — is the LiteLLM proxy running? Start it with \`litellm --config config.yaml\`, or set LITELLM_BASE_URL`)
      throw e
    }
  }
}
