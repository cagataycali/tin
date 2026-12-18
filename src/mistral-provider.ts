// Mistral's chat completions API. It is OpenAI-shaped, so this is the OpenAI provider with
// Mistral's endpoint and its few differences (src/openai-provider.ts, dialect 'mistral').

import type { Chat } from './models.ts'
import { openaiChat, type OpenAIOptions } from './openai-provider.ts'

export const MISTRAL_BASE_URL = 'https://api.mistral.ai/v1'

export type MistralOptions = Omit<OpenAIOptions, 'dialect' | 'label' | 'maxTokensField' | 'streamUsage' | 'needsKey' | 'noKey'>

export function mistralChat(o: MistralOptions = {}): Chat {
  return openaiChat({
    ...o,
    baseUrl: o.baseUrl || MISTRAL_BASE_URL,
    label: 'mistral',
    dialect: 'mistral',
    maxTokensField: 'max_tokens',
    // Mistral sends usage in the last chunk without being asked
    streamUsage: false,
    needsKey: true,
    noKey: 'no model key: set MISTRAL_API_KEY, or run offline with `model: "mock"`',
  })
}
