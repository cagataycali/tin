// Writer (api.writer.com, Palmyra models). Its chat API is OpenAI-shaped, so this is the
// OpenAI provider with Writer's endpoint and key (WRITER_API_KEY).

import type { Chat } from './models.ts'
import { openaiChat, type OpenAIOptions } from './openai-provider.ts'

export const WRITER_BASE_URL = 'https://api.writer.com/v1'

export type WriterOptions = Omit<OpenAIOptions, 'dialect' | 'label' | 'needsKey' | 'noKey' | 'maxTokensField' | 'noNullContent'>

export function writerChat(o: WriterOptions = {}): Chat {
  const chat = openaiChat({
    ...o,
    baseUrl: o.baseUrl || WRITER_BASE_URL,
    label: 'writer',
    needsKey: true,
    noKey: 'no model key: set WRITER_API_KEY, or run offline with `model: "mock"`',
    maxTokensField: 'max_tokens',
    // Writer wants a string for an assistant turn that only calls tools
    noNullContent: true,
  })
  return chat
}
