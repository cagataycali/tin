// NVIDIA Cosmos 3 world models. `cosmos:<model>` is the Reasoner (text, images and video in → text out, tools),
// served by vLLM's OpenAI-compatible API (COSMOS_BASE_URL, else http://localhost:8461/v1; tools/cosmos/serve-reason.sh).
// The name after `cosmos:` is the served model name (`cosmos:edge-reasoner` → cosmos3-edge-reasoner); `cosmos:` alone
// asks the server for the one it serves. Sampling follows NVIDIA's reasoner defaults (docs/reference/models.md in
// github.com/nvidia/cosmos); thinking stays off unless TIN_THINKING turns it on. The Generator (video out) is std/world.

import type { Chat } from './models.ts'
import { ModelError } from './fetch-provider.ts'
import { openaiChat, type OpenAIOptions } from './openai-provider.ts'
import { llamacppBase } from './llamacpp-provider.ts'

export const COSMOS_BASE_URL = 'http://localhost:8461'

/** NVIDIA's reasoner sampling: without reasoning / with reasoning. */
export const COSMOS_SAMPLING = {
  plain: { temperature: 0.7, top_p: 0.8, top_k: 20, presence_penalty: 1.5, repetition_penalty: 1.0 },
  thinking: { temperature: 0.6, top_p: 0.95, top_k: 20, presence_penalty: 0.0, repetition_penalty: 1.0 },
}

/** `edge-reasoner` → `cosmos3-edge-reasoner`; a name that already starts with cosmos (any case) is kept. */
export function cosmosModelId(name: string): string {
  const n = name.trim()
  if (!n) return ''
  return /^cosmos/i.test(n) ? n : `cosmos3-${n}`
}

export type CosmosOptions = Omit<OpenAIOptions, 'dialect' | 'label' | 'needsKey' | 'noKey' | 'maxTokensField'> & { thinking?: boolean }

export function cosmosChat(o: CosmosOptions = {}): Chat {
  const thinking = !!o.thinking
  const params = { ...(thinking ? COSMOS_SAMPLING.thinking : COSMOS_SAMPLING.plain), chat_template_kwargs: { enable_thinking: thinking }, ...(o.params ?? {}) }
  const chat = openaiChat({ ...o, params, baseUrl: llamacppBase(o.baseUrl || COSMOS_BASE_URL), label: 'cosmos', needsKey: false, maxTokensField: 'max_tokens' })
  const doFetch = o.fetch ?? globalThis.fetch
  let served: string | undefined
  return async (req, ctx) => {
    let model = cosmosModelId(req.model)
    if (!model) {
      if (!served) {
        try {
          const r = await doFetch(llamacppBase(o.baseUrl || COSMOS_BASE_URL) + '/models', { headers: o.apiKey ? { authorization: `Bearer ${o.apiKey}` } : {}, signal: ctx?.signal })
          served = ((await r.json()) as any)?.data?.[0]?.id
        } catch { /* the chat call below says it could not reach the server */ }
      }
      model = served ?? 'cosmos3-edge-reasoner'
    }
    try {
      return await chat({ ...req, model }, ctx)
    } catch (e) {
      if (!(e instanceof ModelError)) throw e
      if (/could not reach/.test(e.message)) throw new ModelError(`${e.message} — is the Cosmos reasoner running? Start it with tools/cosmos/serve-reason.sh (vLLM, Jetson Thor / RTX), or set COSMOS_BASE_URL`)
      throw e
    }
  }
}
