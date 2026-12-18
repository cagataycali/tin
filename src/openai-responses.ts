// The OpenAI Responses API over fetch, streamed. Stateless: every call sends the whole
// conversation with `store: false`, like the other providers, so `A.save()`/`A.restore()`
// and tapes keep working. Reasoning items come back encrypted and are sent back unchanged.
//
// No SDK and no Node built-ins, so it runs in a browser, a worker or Node.

import { errorText, type Chat, type Message } from './models.ts'
import { ModelError } from './fetch-provider.ts'
import { inBrowser, type OpenAIOptions } from './openai-provider.ts'
import { tinChat } from './tin-models.ts'

export type ResponsesOptions = Omit<OpenAIOptions, 'maxTokensField' | 'streamUsage'>

/** What `raw` holds for an assistant turn from this provider: the output items, as sent. */
interface Raw {
  responses: any[]
}
const isRaw = (r: unknown): r is Raw => !!r && typeof r === 'object' && Array.isArray((r as Raw).responses)

/** The conversation as Responses input items. */
export function toResponsesInput(messages: Message[]): any[] {
  const out: any[] = []
  for (const m of messages) {
    if (m.role === 'assistant') {
      // a turn this provider produced goes back exactly as it came (reasoning items included)
      if (isRaw(m.raw)) {
        out.push(...m.raw.responses)
        continue
      }
      const text = m.content.map((b) => (b.type === 'text' ? b.text : '')).join('')
      if (text) out.push({ role: 'assistant', content: text })
      for (const b of m.content) if (b.type === 'tool_use') out.push({ type: 'function_call', call_id: b.id, name: b.name, arguments: JSON.stringify(b.input ?? {}) })
      continue
    }
    const texts: string[] = []
    for (const b of m.content) {
      if (b.type === 'tool_result') out.push({ type: 'function_call_output', call_id: b.id, output: b.isError ? errorText(b.text) : b.text })
      else if (b.type === 'text') texts.push(b.text)
    }
    if (texts.length) out.push({ role: 'user', content: [{ type: 'input_text', text: texts.join('\n') }] })
  }
  return out
}

/**
 * One streamed Responses call as a `Chat`. The provider itself is written in Tin
 * (std/models/responses.tin); this passes the options and the host's fetch to it.
 */
export function responsesChat(o: ResponsesOptions = {}): Chat {
  const { fetch, ...options } = o
  const tin = tinChat('openai-responses', options as Record<string, unknown>, { fetch })
  return async (req, ctx) => {
    try {
      return await tin(req, ctx)
    } catch (e) {
      if (e instanceof ModelError && inBrowser() && /^model call failed: could not reach .* at /.test(e.message) && !e.message.includes('CORS')) {
        throw new ModelError(e.message + ". In a browser this is usually CORS: the server must allow this page's origin", e.status)
      }
      throw e
    }
  }
}
