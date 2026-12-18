// Every fetch-based provider, configured from environment-style variables. The CLI passes
// process.env; the playground passes the provider, key and base URL the visitor typed in, under
// the same names. No SDK and no Node built-ins, so this runs in a browser too.

import type { Chat, ModelResolver } from './models.ts'
import { DEFAULT_MODEL, fetchModels, ModelError, parseThinking } from './fetch-provider.ts'
import { envHeaders, splitModel, type ProviderName } from './model-names.ts'
import { openaiChat } from './openai-provider.ts'
import { responsesChat } from './openai-responses.ts'
import { geminiChat, VERTEX_EXPRESS_URL, type GeminiOptions } from './gemini-provider.ts'
import { mistralChat } from './mistral-provider.ts'
import { ollamaChat } from './ollama-provider.ts'
import { llamacppChat } from './llamacpp-provider.ts'
import { cosmosChat } from './cosmos-provider.ts'
import { llamaApiChat } from './llamaapi-provider.ts'
import { litellmChat } from './litellm-provider.ts'
import { writerChat } from './writer-provider.ts'
import { gatewayChat } from './vercel-provider.ts'
import { bedrockChat } from './bedrock-provider.ts'
import { routing } from './routing.ts'
import { tinBuild, tinLocalChat } from './local-model.ts'

type Env = (name: string) => string | undefined

/**
 * Which API `openai:` speaks: the Responses API on api.openai.com (reasoning items, built-in tools,
 * verbosity), Chat Completions on any other OPENAI_BASE_URL (the API OpenAI-compatible servers have).
 * OPENAI_API=chat or OPENAI_API=responses says it outright. std/models/route.tin decides the same way.
 */
export function openaiApi(env: Env): 'responses' | 'chat' {
  const said = (env('OPENAI_API') ?? '').trim().toLowerCase()
  if (said === 'chat' || said === 'responses') return said
  if (said) throw new Error(`OPENAI_API must be chat or responses, not '${said}'`)
  const base = (env('OPENAI_BASE_URL') ?? '').trim()
  return !base || /^https:\/\/api\.openai\.com(\/|$)/.test(base) ? 'responses' : 'chat'
}

/**
 * Gemini on Vertex AI (vertex:<model>, or gemini:<model> with GOOGLE_GENAI_USE_VERTEXAI=true, as the
 * google-genai SDKs read it). An API key (VERTEX_API_KEY, else GOOGLE_API_KEY, else GEMINI_API_KEY) is Vertex AI express mode on
 * the global endpoint; without one, GOOGLE_CLOUD_PROJECT + GOOGLE_CLOUD_LOCATION (default us-central1) with an
 * OAuth access token in GOOGLE_OAUTH_ACCESS_TOKEN. VERTEX_BASE_URL overrides the URL. Same as vertexModel in std/models/route.tin.
 */
export function vertexOptions(e: Env): GeminiOptions {
  const key = e('VERTEX_API_KEY') || e('GOOGLE_API_KEY') || e('GEMINI_API_KEY') || ''
  const project = e('GOOGLE_CLOUD_PROJECT')
  if (!key && project) {
    const token = e('GOOGLE_OAUTH_ACCESS_TOKEN')
    if (!token) throw new ModelError('vertex with GOOGLE_CLOUD_PROJECT needs an OAuth access token: set GOOGLE_OAUTH_ACCESS_TOKEN (e.g. from `gcloud auth print-access-token`), or set VERTEX_API_KEY to a Vertex AI express key')
    const loc = e('GOOGLE_CLOUD_LOCATION') || 'us-central1'
    const host = loc === 'global' ? 'aiplatform.googleapis.com' : `${loc}-aiplatform.googleapis.com`
    return { apiKey: '', baseUrl: e('VERTEX_BASE_URL') || `https://${host}/v1/projects/${project}/locations/${loc}/publishers/google`, headers: { authorization: `Bearer ${token}` } }
  }
  return { apiKey: key, baseUrl: e('VERTEX_BASE_URL') || VERTEX_EXPRESS_URL }
}

/** Each provider: the variables it reads, and how to build it from them. */
export const PROVIDER_ENV: Record<Exclude<ProviderName, 'anthropic'>, { key?: string; base?: string; make: (env: Env, f?: typeof fetch) => Chat }> = {
  openai: { key: 'OPENAI_API_KEY', base: 'OPENAI_BASE_URL', make: (e, f) => openaiApi(e) === 'responses' ? responsesChat({ apiKey: e('OPENAI_API_KEY') ?? '', baseUrl: e('OPENAI_BASE_URL') || undefined, headers: envHeaders(e('OPENAI_HEADERS'), 'OPENAI_HEADERS'), fetch: f }) : openaiChat({ apiKey: e('OPENAI_API_KEY') ?? '', baseUrl: e('OPENAI_BASE_URL') || undefined, headers: envHeaders(e('OPENAI_HEADERS'), 'OPENAI_HEADERS'), fetch: f }) },
  'openai-responses': { key: 'OPENAI_API_KEY', base: 'OPENAI_BASE_URL', make: (e, f) => responsesChat({ apiKey: e('OPENAI_API_KEY') ?? '', baseUrl: e('OPENAI_BASE_URL') || undefined, headers: envHeaders(e('OPENAI_HEADERS'), 'OPENAI_HEADERS'), fetch: f }) },
  gemini: { key: 'GEMINI_API_KEY', base: 'GEMINI_BASE_URL', make: (e, f) => (/^(true|1|yes|on)$/i.test(e('GOOGLE_GENAI_USE_VERTEXAI')?.trim() ?? '') ? geminiChat({ ...vertexOptions(e), fetch: f }) : geminiChat({ apiKey: e('GEMINI_API_KEY') || e('GOOGLE_API_KEY') || '', baseUrl: e('GEMINI_BASE_URL') || undefined, fetch: f })) },
  vertex: { key: 'VERTEX_API_KEY', base: 'VERTEX_BASE_URL', make: (e, f) => geminiChat({ ...vertexOptions(e), fetch: f }) },
  mistral: { key: 'MISTRAL_API_KEY', base: 'MISTRAL_BASE_URL', make: (e, f) => mistralChat({ apiKey: e('MISTRAL_API_KEY') ?? '', baseUrl: e('MISTRAL_BASE_URL') || undefined, fetch: f }) },
  ollama: { key: 'OLLAMA_API_KEY', base: 'OLLAMA_HOST', make: (e, f) => ollamaChat({ host: e('OLLAMA_HOST') || undefined, apiKey: e('OLLAMA_API_KEY') || undefined, fetch: f }) },
  llamacpp: { key: 'LLAMACPP_API_KEY', base: 'LLAMACPP_BASE_URL', make: (e, f) => llamacppChat({ baseUrl: e('LLAMACPP_BASE_URL') || undefined, apiKey: e('LLAMACPP_API_KEY') || undefined, fetch: f }) },
  llamaapi: { key: 'LLAMA_API_KEY', base: 'LLAMA_API_BASE_URL', make: (e, f) => llamaApiChat({ apiKey: e('LLAMA_API_KEY') ?? '', baseUrl: e('LLAMA_API_BASE_URL') || undefined, fetch: f }) },
  litellm: { key: 'LITELLM_API_KEY', base: 'LITELLM_BASE_URL', make: (e, f) => litellmChat({ apiKey: e('LITELLM_API_KEY') || undefined, baseUrl: e('LITELLM_BASE_URL') || undefined, fetch: f }) },
  writer: { key: 'WRITER_API_KEY', base: 'WRITER_BASE_URL', make: (e, f) => writerChat({ apiKey: e('WRITER_API_KEY') ?? '', baseUrl: e('WRITER_BASE_URL') || undefined, fetch: f }) },
  vercel: { key: 'AI_GATEWAY_API_KEY', base: 'AI_GATEWAY_BASE_URL', make: (e, f) => gatewayChat({ apiKey: e('AI_GATEWAY_API_KEY') || e('VERCEL_OIDC_TOKEN') || '', baseUrl: e('AI_GATEWAY_BASE_URL') || undefined, fetch: f }) },
  cosmos: { key: 'COSMOS_API_KEY', base: 'COSMOS_BASE_URL', make: (e, f) => cosmosChat({ baseUrl: e('COSMOS_BASE_URL') || undefined, apiKey: e('COSMOS_API_KEY') || undefined, thinking: parseThinking(e('TIN_THINKING')) !== undefined, fetch: f }) },
  tin: { base: 'TIN_LOCAL_URL', make: (e, f) => tinLocalChat(e, f) },
  bedrock: {
    key: 'AWS_BEARER_TOKEN_BEDROCK',
    base: 'BEDROCK_BASE_URL',
    make: (e, f) => {
      const accessKeyId = e('AWS_ACCESS_KEY_ID')
      const secretAccessKey = e('AWS_SECRET_ACCESS_KEY')
      return bedrockChat({
        apiKey: e('AWS_BEARER_TOKEN_BEDROCK') || undefined,
        credentials: accessKeyId && secretAccessKey ? { accessKeyId, secretAccessKey, sessionToken: e('AWS_SESSION_TOKEN') || undefined } : undefined,
        region: e('AWS_REGION') || e('AWS_DEFAULT_REGION') || undefined,
        baseUrl: e('BEDROCK_BASE_URL') || undefined,
        cache: !/^(off|0|false|no)$/i.test(e('TIN_PROMPT_CACHE') ?? ''),
        thinking: parseThinking(e('TIN_THINKING')),
        fetch: f,
      })
    },
  },  'bedrock-anthropic': {
    key: 'AWS_BEARER_TOKEN_BEDROCK',
    base: 'BEDROCK_BASE_URL',
    make: (e, f) => {
      const accessKeyId = e('AWS_ACCESS_KEY_ID')
      const secretAccessKey = e('AWS_SECRET_ACCESS_KEY')
      return bedrockChat({
        apiKey: e('AWS_BEARER_TOKEN_BEDROCK') || undefined,
        credentials: accessKeyId && secretAccessKey ? { accessKeyId, secretAccessKey, sessionToken: e('AWS_SESSION_TOKEN') || undefined } : undefined,
        region: e('AWS_REGION') || e('AWS_DEFAULT_REGION') || undefined,
        baseUrl: e('BEDROCK_BASE_URL') || undefined,
        cache: !/^(off|0|false|no)$/i.test(e('TIN_PROMPT_CACHE') ?? ''),
        thinking: parseThinking(e('TIN_THINKING')),
        api: 'messages',
        fetch: f,
      })
    },
  },
}

/**
 * A resolver for every `provider:model` name, Claude names included (over fetch), configured
 * from `env`. Not routed; `envModels` adds routing.
 */
export function envProviders(env: Env, o: { fetch?: typeof fetch; browser?: boolean } = {}): ModelResolver {
  const chats = new Map<string, Chat>()
  let claude: ModelResolver | undefined
  return (wanted) => {
    const full = wanted || env('TIN_MODEL') || DEFAULT_MODEL
    const name = splitModel(full)
    if (!name.provider || name.provider === 'anthropic') {
      claude ??= fetchModels({ apiKey: env('ANTHROPIC_API_KEY') ?? '', authToken: env('ANTHROPIC_AUTH_TOKEN') || undefined, baseUrl: env('ANTHROPIC_BASE_URL') || undefined, defaultModel: env('TIN_MODEL'), browser: o.browser ?? true, fetch: o.fetch, cache: !/^(off|0|false|no)$/i.test(env('TIN_PROMPT_CACHE') ?? ''), thinking: parseThinking(env('TIN_THINKING')) })
      return claude(name.provider ? `anthropic:${name.model}` : name.model)
    }
    let chat = chats.get(name.provider)
    if (!chat) chats.set(name.provider, (chat = PROVIDER_ENV[name.provider].make(env, o.fetch)))
    return { chat, model: name.provider === 'tin' ? tinBuild(name.model, env) : name.model }
  }
}

/** `envProviders` with fallback chains and classifier routes: what a browser host passes as `models`. */
export const envModels = (env: Env, o: { fetch?: typeof fetch; browser?: boolean } = {}): ModelResolver => routing(envProviders(env, o))
