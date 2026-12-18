// Speech-to-speech providers by model name, configured from the environment (CLI) or from
// options a host passes (the browser playground). "mock" needs nothing and is built in.

import type { BidiModel } from './bidi.ts'
import { OpenAIRealtimeModel } from './openai-realtime.ts'
import type { WsConnect } from './openai-realtime.ts'
import { GeminiLiveModel, vertexLiveUrl } from './gemini-live.ts'
import { NovaSonicModel, SONIC_DEFAULT_REGION } from './nova-sonic.ts'

export const VOICE_PROVIDER_PREFIXES = ['openai-realtime', 'gemini-live', 'bedrock-sonic'] as const

export function splitVoiceModel(name: string): { provider?: (typeof VOICE_PROVIDER_PREFIXES)[number]; model: string } {
  const i = name.indexOf(':')
  const p = i > 0 ? name.slice(0, i) : ''
  return (VOICE_PROVIDER_PREFIXES as readonly string[]).includes(p) ? { provider: p as any, model: name.slice(i + 1) } : { model: name }
}

/** Providers whose keys and endpoints come from `env` (OPENAI_API_KEY, ...). */
export function voiceModels(env: (name: string) => string | undefined, o: { openaiConnect?: (apiKey: string, model: string) => WsConnect } = {}): (name: string) => BidiModel | undefined {
  return (name) => {
    const { provider, model } = splitVoiceModel(name)
    if (provider === 'openai-realtime') {
      const apiKey = env('OPENAI_API_KEY')
      if (!apiKey) throw new Error('openai-realtime needs OPENAI_API_KEY')
      const transcribe = env('OPENAI_REALTIME_TRANSCRIBE')
      return new OpenAIRealtimeModel({
        model, apiKey,
        connect: o.openaiConnect?.(apiKey, model),
        url: env('OPENAI_REALTIME_URL') || undefined,
        organization: env('OPENAI_ORG_ID') || undefined,
        project: env('OPENAI_PROJECT_ID') || undefined,
        transcribe: transcribe === undefined ? undefined : transcribe,
      })
    }
    if (provider === 'gemini-live' && /^(true|1|yes|on)$/i.test(env('GOOGLE_GENAI_USE_VERTEXAI')?.trim() ?? '')) {
      // Vertex AI: an express key (VERTEX_API_KEY) on the regional endpoint, with the project in the model's resource name
      const apiKey = env('VERTEX_API_KEY') || env('GOOGLE_API_KEY') || env('GEMINI_API_KEY')
      const project = env('GOOGLE_CLOUD_PROJECT')
      if (!apiKey || !project) throw new Error('gemini-live on Vertex AI needs VERTEX_API_KEY and GOOGLE_CLOUD_PROJECT (GOOGLE_CLOUD_LOCATION defaults to us-central1)')
      const loc = env('GOOGLE_CLOUD_LOCATION') || 'us-central1'
      return new GeminiLiveModel({ model, apiKey, url: env('GEMINI_LIVE_URL') || vertexLiveUrl(loc), modelPath: `projects/${project}/locations/${loc}/publishers/google/models/${model}` })
    }
    if (provider === 'gemini-live') {
      const apiKey = env('GEMINI_API_KEY') || env('GOOGLE_API_KEY')
      if (!apiKey) throw new Error('gemini-live needs GEMINI_API_KEY (or GOOGLE_API_KEY)')
      return new GeminiLiveModel({ model, apiKey, url: env('GEMINI_LIVE_URL') || undefined })
    }
    if (provider === 'bedrock-sonic') {
      const accessKeyId = env('AWS_ACCESS_KEY_ID')
      const secretAccessKey = env('AWS_SECRET_ACCESS_KEY')
      return new NovaSonicModel({
        model,
        region: env('AWS_REGION') || env('AWS_DEFAULT_REGION') || SONIC_DEFAULT_REGION,
        credentials: accessKeyId && secretAccessKey ? { accessKeyId, secretAccessKey, sessionToken: env('AWS_SESSION_TOKEN') || undefined } : undefined,
        apiKey: env('AWS_BEARER_TOKEN_BEDROCK') || undefined,
        baseUrl: env('BEDROCK_SONIC_URL') || undefined,
      })
    }
    return undefined
  }
}
