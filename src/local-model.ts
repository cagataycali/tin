// The Tin model on your own machine: `model: "tin"` (= `tin:2b`), `tin:0.8b`, `tin:4b`.
//
// Each size is a 4-bit MLX build of the Tin model on the Hugging Face Hub. It is served by an
// OpenAI-compatible server on this machine (mlx_lm.server on Apple silicon; any server that speaks
// Chat Completions works, see TIN_LOCAL_URL), and Tin talks to it with its own openai provider.
// The model was trained on Qwen3.5's own tool-call template with thinking off; the server renders
// that template and turns its <tool_call> blocks into OpenAI tool_calls, so nothing here parses them.
//
// No Node built-ins: a browser page can use this too (mlx_lm.server allows any origin). Starting the
// server on demand is Node-only and lives in local-model-node.ts.

import type { Chat } from './models.ts'
import { ModelError } from './model-error.ts'
import { openaiChat } from './openai-provider.ts'

/** The best current build of each size. The model lane moves a line here when a better one passes its evals. */
export const TIN_BUILDS: Record<string, string> = {
  '2b': 'cagataydev/tin-2b-v3-4bit',
  '0.8b': 'cagataydev/tin-0.8b-4bit',
  '4b': 'cagataydev/tin-4b-4bit',
}
export const TIN_DEFAULT_SIZE = '2b'
export const TIN_LOCAL_PORT = 8431
export const TIN_LOCAL_URL = `http://127.0.0.1:${TIN_LOCAL_PORT}/v1`

type Env = (name: string) => string | undefined

/** `tin` / `tin:2b` → the model id sent to the server (TIN_LOCAL_MODEL overrides it with any repo or path). */
export function tinBuild(size: string, env: Env): string {
  const s = (size || TIN_DEFAULT_SIZE).toLowerCase()
  const build = TIN_BUILDS[s]
  if (!build) throw new ModelError(`unknown Tin model size '${size}': use ${Object.keys(TIN_BUILDS).map((k) => `tin:${k}`).join(', ')}, or "tin" for tin:${TIN_DEFAULT_SIZE}`)
  return env('TIN_LOCAL_MODEL') || build
}

/** The server's base URL, up to and including /v1. */
export const tinLocalUrl = (env: Env): string => (env('TIN_LOCAL_URL') || TIN_LOCAL_URL).replace(/\/+$/, '')

/** A Chat for the local server. Thinking stays off, as the model was trained. */
export function tinLocalChat(env: Env, fetch?: typeof globalThis.fetch): Chat {
  // no output limit is sent: the server tin starts is given the model's own (src/local-model-node.ts --max-tokens)
  return openaiChat({
    apiKey: '',
    baseUrl: tinLocalUrl(env),
    label: 'tin',
    maxTokensField: 'max_tokens',
    params: { chat_template_kwargs: { enable_thinking: false } },
    fetch,
  })
}
