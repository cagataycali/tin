// Amazon Bedrock as a model provider. The provider itself is written in Tin (std/models/bedrock.tin: the
// ConverseStream API, its binary event stream and SigV4); this file resolves credentials per call and hands them to
// it, and keeps the Converse request body the tests compare the Tin provider with. No SDK and no Node built-ins, so it
// runs in a browser, a worker or Node. Auth, in order: a Bedrock API key (Bearer), then SigV4 with access keys.
// API: https://docs.aws.amazon.com/bedrock/latest/APIReference/API_runtime_ConverseStream.html

import type { Chat, ChatContext, ChatRequest, ChatResponse, Message } from './models.ts'
import { ModelError, type Thinking } from './fetch-provider.ts'
import { type Credentials } from './aws-sign.ts'
import { tinChat } from './tin-models.ts'

export const BEDROCK_DEFAULT_REGION = 'us-west-2'

export interface BedrockOptions {
  /** A Bedrock API key (AWS_BEARER_TOKEN_BEDROCK), sent as `Authorization: Bearer`. Wins over credentials. */
  apiKey?: string
  /** Access keys for SigV4, or a function that returns them (called per request, so they can refresh). */
  credentials?: Credentials | (() => Credentials | Promise<Credentials>)
  /** Defaults to the region in an ARN model id, then us-west-2. */
  region?: string
  /** 'messages': Claude through the Anthropic Messages API on Bedrock (InvokeModelWithResponseStream), `bedrock-anthropic:`. Default: Converse. */
  api?: 'messages' | ''
  /** Replaces `https://bedrock-runtime.<region>.amazonaws.com` (a VPC endpoint, a proxy, a test server). */
  baseUrl?: string
  headers?: Record<string, string>
  fetch?: typeof fetch
  retries?: number
  retryDelay?: number
  /** Cache points on the system prompt, the tools and the latest user turn, for models that take them. Default true. */
  cache?: boolean
  /** Extended thinking for Claude models: 'adaptive' or a token budget. */
  thinking?: Thinking
  /** Merged into `additionalModelRequestFields`. */
  additionalFields?: Record<string, unknown>
}

export const NO_BEDROCK_KEY =
  'no Bedrock credentials: set AWS_BEARER_TOKEN_BEDROCK (a Bedrock API key), or AWS_ACCESS_KEY_ID and AWS_SECRET_ACCESS_KEY (plus AWS_SESSION_TOKEN for temporary keys), or run offline with `model: "mock"`'

const lower = (id: string) => id.toLowerCase()
const isClaude = (id: string) => /anthropic|claude/.test(lower(id))
/** Nova models that take cache points, and only directly after text (not after tools or a toolResult). */
const NOVA_CACHE = ['amazon.nova-pro-v1', 'amazon.nova-lite-v1', 'amazon.nova-micro-v1', 'amazon.nova-2-lite-v1']
const isNovaCache = (id: string) => NOVA_CACHE.some((n) => lower(id).includes(n))
/** Models documented to accept `status` on a toolResult; others may reject it. */
const takesStatus = (id: string) => /amazon\.nova|anthropic\.claude/.test(lower(id))

/** What `raw` holds for an assistant turn: its Converse content blocks, reasoning signatures included. */
interface Raw {
  converse: any[]
}
const isRaw = (r: unknown): r is Raw => !!r && typeof r === 'object' && Array.isArray((r as Raw).converse)

/** The region named in an ARN model id (`arn:aws:bedrock:eu-west-1:…`), if any. */
export const arnRegion = (model: string): string | undefined => /^arn:aws[\w-]*:bedrock:([a-z0-9-]+):/.exec(model)?.[1]

/** The conversation as Converse messages. */
export function toConverseMessages(messages: Message[], model: string): any[] {
  const status = takesStatus(model)
  const keepReasoning = isClaude(model)
  const out: any[] = []
  for (const m of messages) {
    let content: any[] = []
    if (m.role === 'assistant' && isRaw(m.raw)) {
      content = m.raw.converse.filter((b) => (b.reasoningContent ? keepReasoning : true)).filter((b) => !(typeof b.text === 'string' && !b.text))
    } else {
      for (const b of m.content) {
        if (b.type === 'part') {
          // Same refusal as textOnly in std/models/common.tin, called by the Converse provider.
          const kind = typeof b.block.type === 'string' ? b.block.type.replaceAll('_', ' ') : 'part'
          throw new ModelError('bedrock (Converse) takes text questions here: a ' + kind + ' part needs an anthropic: or bedrock-anthropic: model')
        }
        if (b.type === 'text') {
          if (b.text) content.push({ text: b.text })
        } else if (b.type === 'tool_use') content.push({ toolUse: { toolUseId: b.id, name: b.name, input: b.input ?? {} } })
        else content.push({ toolResult: { toolUseId: b.id, content: [{ text: b.text || '(empty)' }], ...(status ? { status: b.isError ? 'error' : 'success' } : {}) } })
      }
    }
    if (!content.length) content.push({ text: m.role === 'assistant' ? '(no reply)' : '(empty)' })
    // Converse wants turns to alternate; join two in a row from the same side
    const last = out[out.length - 1]
    if (last && last.role === m.role) last.content.push(...content)
    else out.push({ role: m.role, content })
  }
  return out
}

/** The ConverseStream request body for `req`. */
export function converseBody(req: ChatRequest, o: Pick<BedrockOptions, 'cache' | 'thinking' | 'additionalFields'> = {}): Record<string, unknown> {
  const model = req.model
  const messages = toConverseMessages(req.messages, model)
  // 0: none is sent, and Converse takes the model's own maximum
  const maxTokens = req.maxTokens
  const body: Record<string, unknown> = { messages, ...(maxTokens ? { inferenceConfig: { maxTokens } } : {}) }
  const claude = isClaude(model)
  const nova = isNovaCache(model)
  const cache = o.cache !== false && (claude || nova)
  if (req.system) body.system = cache ? [{ text: req.system }, { cachePoint: { type: 'default' } }] : [{ text: req.system }]
  // Converse rejects a conversation with tool blocks unless the tools are declared. A tool used
  // earlier but not offered now (found live: a typed reply's `answer` tool, then a plain call on the
  // same agent) is declared with a stub, so the history stays valid.
  const offered = new Set(req.tools.map((t) => t.name))
  const past = [...new Set(messages.flatMap((m) => m.content.map((b: any) => b.toolUse?.name).filter((n: any) => n && !offered.has(n))))] as string[]
  const hasToolBlocks = messages.some((m) => m.content.some((b: any) => b.toolUse || b.toolResult))
  if (req.tools.length || hasToolBlocks) {
    const tools: any[] = req.tools.map((t) => ({ toolSpec: { name: t.name, description: t.description || t.name, inputSchema: { json: t.schema } } }))
    for (const name of past) tools.push({ toolSpec: { name, description: 'No longer available. Do not call it.', inputSchema: { json: { type: 'object', properties: {} } } } })
    if (!tools.length) tools.push({ toolSpec: { name: 'none', description: 'No tools are available. Do not call it.', inputSchema: { json: { type: 'object', properties: {} } } } })
    if (cache && claude) tools.push({ cachePoint: { type: 'default' } })
    body.toolConfig = { tools }
  }
  if (cache) {
    const lastUser = [...messages].reverse().find((m) => m.role === 'user')
    const tail = lastUser?.content[lastUser.content.length - 1]
    if (lastUser && (claude || typeof tail?.text === 'string')) lastUser.content.push({ cachePoint: { type: 'default' } })
  }
  const extra: Record<string, unknown> = { ...o.additionalFields }
  if (claude && o.thinking) {
    if (o.thinking === 'adaptive') extra.thinking = { type: 'adaptive' }
    else {
      extra.thinking = { type: 'enabled', budget_tokens: o.thinking }
      if (maxTokens && maxTokens <= o.thinking) (body.inferenceConfig as any).maxTokens = o.thinking + Math.max(1024, maxTokens)
    }
  }
  if (Object.keys(extra).length) body.additionalModelRequestFields = extra
  return body
}

/**
 * One streamed Converse call as a `Chat`. The provider itself is written in Tin
 * (std/models/bedrock.tin: ConverseStream, the event stream with its CRCs, and SigV4); this
 * resolves credentials per call and passes them, with the host's fetch, to it.
 */
export function bedrockChat(o: BedrockOptions = {}): Chat {
  /** Output limits a model reported ("exceeds the model limit of 10000"), so later calls fit at once. */
  const limits = new Map<string, number>()
  const tin = tinChat('bedrock', async (req) => {
    let creds: Credentials | undefined
    if (!o.apiKey) {
      creds = typeof o.credentials === 'function' ? await o.credentials() : o.credentials
      if (!creds?.accessKeyId || !creds?.secretAccessKey) throw new ModelError(NO_BEDROCK_KEY)
    }
    return {
      apiKey: o.apiKey ?? '', accessKeyId: creds?.accessKeyId ?? '', secretAccessKey: creds?.secretAccessKey ?? '', sessionToken: creds?.sessionToken ?? '',
      region: o.region ?? '', baseUrl: o.baseUrl ?? '', headers: o.headers ?? {}, retries: o.retries ?? 3, retryDelay: o.retryDelay ?? 500,
      cache: o.cache !== false, thinking: o.thinking === undefined ? '' : String(o.thinking), additionalFields: o.additionalFields ?? null,
      maxTokensLimit: limits.get(req.model) ?? 0,
      api: o.api ?? '',
    }
  }, { fetch: o.fetch })
  return async (req: ChatRequest, ctx?: ChatContext): Promise<ChatResponse> => {
    if (!o.apiKey && !o.credentials) throw new ModelError(NO_BEDROCK_KEY)
    const r = (await tin(req, ctx)) as ChatResponse & { maxTokensLimit?: number }
    if (r.maxTokensLimit) {
      limits.set(req.model, r.maxTokensLimit)
      delete r.maxTokensLimit
    }
    return r
  }
}
