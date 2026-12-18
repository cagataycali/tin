// Vercel: two ways in.
//  1. `vercel:<creator>/<model>` in the CLI: the Vercel AI Gateway's OpenAI-compatible endpoint
//     (https://ai-gateway.vercel.sh/v1) with AI_GATEWAY_API_KEY (or VERCEL_OIDC_TOKEN on Vercel).
//  2. `languageModelChat(model)` for a JS host: wraps any AI SDK provider's language model
//     (an object with `doStream`, specification v2 or v3) as a Tin `Chat`, so every provider
//     the AI SDK has works without Tin depending on it.

import type { Block, Chat, ChatContext, ChatRequest, ChatResponse, Message, ModelResolver } from './models.ts'
import { ModelError } from './model-error.ts'
import { openaiChat, type OpenAIOptions } from './openai-provider.ts'

export const AI_GATEWAY_BASE_URL = 'https://ai-gateway.vercel.sh/v1'

export type GatewayOptions = Omit<OpenAIOptions, 'dialect' | 'label' | 'needsKey' | 'noKey' | 'maxTokensField'>

export function gatewayChat(o: GatewayOptions = {}): Chat {
  return openaiChat({
    ...o,
    baseUrl: o.baseUrl || AI_GATEWAY_BASE_URL,
    label: 'vercel ai gateway',
    needsKey: true,
    noKey: 'no model key: set AI_GATEWAY_API_KEY, or run offline with `model: "mock"`',
    maxTokensField: 'max_tokens',
  })
}

/** The structural slice of an AI SDK language model that Tin uses. */
export interface LanguageModelLike {
  specificationVersion?: string
  modelId?: string
  doStream(options: any): PromiseLike<{ stream: ReadableStream<any> }>
}

/** The conversation as an AI SDK prompt. */
export function toAiSdkPrompt(system: string, messages: Message[]): any[] {
  const prompt: any[] = []
  const names = new Map<string, string>()
  if (system) prompt.push({ role: 'system', content: system })
  for (const m of messages) {
    if (m.role === 'assistant') {
      const content: any[] = []
      for (const b of m.content) {
        if (b.type === 'text' && b.text) content.push({ type: 'text', text: b.text })
        else if (b.type === 'tool_use') {
          names.set(b.id, b.name)
          content.push({ type: 'tool-call', toolCallId: b.id, toolName: b.name, input: b.input ?? {} })
        }
      }
      if (content.length) prompt.push({ role: 'assistant', content })
      continue
    }
    const content: any[] = []
    for (const b of m.content) {
      if (b.type === 'tool_result') {
        const output = b.isError ? { type: 'error-text', value: b.text } : { type: 'text', value: b.text }
        prompt.push({ role: 'tool', content: [{ type: 'tool-result', toolCallId: b.id, toolName: names.get(b.id) ?? '', output }] })
      } else if (b.type === 'text') content.push({ type: 'text', text: b.text })
    }
    if (content.length) prompt.push({ role: 'user', content })
  }
  return prompt
}

const tokens = (u: any): number => (typeof u === 'number' ? u : (u?.total ?? 0))

/** Any AI SDK language model as a `Chat`. `settings` are merged into every call (temperature, providerOptions, ...). */
export function languageModelChat(model: LanguageModelLike, settings: Record<string, unknown> = {}): Chat {
  return async (req: ChatRequest, ctx?: ChatContext): Promise<ChatResponse> => {
    const options: Record<string, unknown> = { prompt: toAiSdkPrompt(req.system, req.messages), ...(req.maxTokens ? { maxOutputTokens: req.maxTokens } : {}), ...settings }
    if (req.tools.length) options.tools = req.tools.map((t) => ({ type: 'function', name: t.name, description: t.description, inputSchema: t.schema }))
    let stream: ReadableStream<any>
    try {
      ;({ stream } = await model.doStream(ctx?.signal ? { ...options, abortSignal: ctx.signal } : options))
    } catch (e: any) {
      const status = e?.statusCode ?? e?.status
      throw new ModelError(`model call failed: ${model.modelId ?? 'the model'}${status ? ` (${status})` : ''}: ${e?.message ?? e}`, status)
    }
    const content: Block[] = []
    let text = ''
    let finish = ''
    let inputTokens = 0
    let outputTokens = 0
    const reader = stream.getReader()
    for (;;) {
      const { value: part, done } = await reader.read()
      if (done) break
      switch (part?.type) {
        case 'text-delta': {
          const d: string = part.delta ?? part.textDelta ?? ''
          if (d) {
            text += d
            req.onText?.(d)
          }
          break
        }
        case 'tool-call': {
          let input: any = part.input ?? part.args ?? {}
          let invalid = false
          if (typeof input === 'string') {
            try {
              input = input.trim() ? JSON.parse(input) : {}
            } catch {
              // the model's mistake: the agent loop answers the call with an error
              ;(input = {}), (invalid = true)
            }
          }
          content.push({ type: 'tool_use', id: part.toolCallId, name: part.toolName, input, ...(invalid ? { invalid } : {}) })
          break
        }
        case 'finish':
          finish = typeof part.finishReason === 'string' ? part.finishReason : (part.finishReason?.unified ?? '')
          inputTokens = tokens(part.usage?.inputTokens)
          outputTokens = tokens(part.usage?.outputTokens)
          break
        case 'error':
          throw new ModelError(`model call failed: ${(part.error as any)?.message ?? String(part.error)}`)
      }
    }
    if (finish === 'error') throw new ModelError('model call failed: the model finished with an error')
    // a stream that ends without saying why never finished: none of its calls count
    if (!finish) throw new ModelError('model call failed: the stream ended before the reply finished (no finish reason)')
    if (text) content.unshift({ type: 'text', text })
    // cut at the output limit wins over "has tool calls": the calls may be half written, so none runs
    const stop: ChatResponse['stop'] = finish === 'length' ? 'max_tokens' : content.some((b) => b.type === 'tool_use') ? 'tool_use' : finish === 'content-filter' ? 'refusal' : 'end'
    return { content, stop, detail: stop === 'refusal' ? 'content filter' : undefined, inputTokens, outputTokens }
  }
}

/** A resolver from a table of names to AI SDK models: `{ "fast": openai("gpt-x"), ... }`. */
export function languageModels(table: Record<string, LanguageModelLike>): ModelResolver {
  const chats = new Map<string, Chat>()
  return (wanted) => {
    const m = table[wanted]
    if (!m) return undefined
    let chat = chats.get(wanted)
    if (!chat) chats.set(wanted, (chat = languageModelChat(m)))
    return { chat, model: m.modelId ?? wanted }
  }
}
