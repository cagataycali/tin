// The CLI's model provider, built on the official Anthropic SDK.
// Node only: the CLI passes `nodeModels()` to the runtime. The SDK is loaded
// on first use, so programs that never call a model never pay for them.

import type { Block, Chat, ChatRequest, ChatResponse, ModelResolver } from './models.ts'
import { mockChat } from './models.ts'
import { TIN_BUILDS, TIN_DEFAULT_SIZE, TIN_LOCAL_URL } from './local-model.ts'
import { applyAnthropicExtras, DEFAULT_CLAUDE, DEFAULT_MODEL, fetchChat, fetchModels, ModelError, NO_KEY, parseThinking, toParams, type AnthropicExtras } from './fetch-provider.ts'
import { routing } from './routing.ts'
import { modelLimits } from './agent-opts.ts'
import { envProviders } from './env-models.ts'
import { splitModel } from './model-names.ts'

export { DEFAULT_MODEL }

/** Models that can decline a request on policy grounds and support a fallback model. */
const HAS_FALLBACK = /claude-(fable-5-[12]|mythos-5-[12]|opus-5(-5)?|sonnet-5-5)\b/

const FALLBACK_BETA = 'server-side-fallback-2026-07-01'

/**
 * The request with the server-side fallback such a model gets (if it declines on policy grounds, the API re-runs the
 * request on a fallback model), as the options the provider written in Tin reads. An agent that said anything about
 * fallbacks itself (fallbacks:, body: { fallbacks }, a server-side-fallback beta in betas: or headers:) is left as written.
 */
function withFallback(req: ChatRequest): ChatRequest {
  if (!HAS_FALLBACK.test(req.model)) return req
  const o = (req.options ?? {}) as { fallbacks?: unknown; body?: object; betas?: string[]; headers?: Record<string, string> }
  const headers = Object.entries(o.headers ?? {}).filter(([k]) => k.toLowerCase() === 'anthropic-beta').map(([, v]) => v)
  const own = o.fallbacks !== undefined || (o.body && 'fallbacks' in o.body) || [...(o.betas ?? []), ...headers].some((b) => String(b).includes('server-side-fallback-'))
  return own ? req : { ...req, options: { ...o, fallbacks: 'default', betas: [...(o.betas ?? []), FALLBACK_BETA] } }
}

/** The fetch provider (no SDK), with the same fallback the SDK path asks for. */
const withFallbacks = (chat: Chat): Chat => (req, ctx) => chat(withFallback(req), ctx)

/** What the SDK threw, said for the person running the program. toolName: the tool whose input was arriving. */
function sdkError(Anthropic: any, e: any, model: string, toolName: string): unknown {
  if (toolName && Anthropic.AnthropicError && e instanceof Anthropic.AnthropicError && !(e instanceof Anthropic.APIError) && /JSON/.test(String(e.message))) {
    return new ModelError(`model call failed: the arguments for ${toolName} were not valid JSON (${e.message})`)
  }
  if (e instanceof Anthropic.AuthenticationError || e instanceof Anthropic.PermissionDeniedError) {
    return new ModelError(`model call failed: not authorised for ${model} (${e.status}) — check your credentials`)
  }
  if (e instanceof Anthropic.NotFoundError) return new ModelError(`model call failed: model '${model}' was not found for this account`)
  if (e instanceof Anthropic.RateLimitError) return new ModelError('model call failed: rate limited, even after retries')
  if (e instanceof Anthropic.APIConnectionError) return new ModelError(`model call failed: could not reach the API (${e.message})`)
  if (e instanceof Anthropic.APIError) return new ModelError(`model call failed: ${e.status ?? ''} ${e.message}`)
  if (/authentication method|api ?key/i.test(String(e?.message))) return new ModelError(NO_KEY)
  // the stream ended before message_stop (the SDK's own words say which part is missing)
  if (Anthropic.AnthropicError && e instanceof Anthropic.AnthropicError) return new ModelError(`model call failed: the stream ended before the reply finished (${e.message})`)
  return e
}

/** Output maxima the Models API gave, for models the table does not have (0: it has none to give). */
const askedMaxima = new Map<string, number>()

/**
 * The `max_tokens` of a request (the API requires one; an agent's `body:` goes through the Tin provider): a
 * tokenBudget's limit, never more than the model writes, else the model's own maximum, from the model table or the
 * API's model list. Tin picks no number of its own: when nobody can tell it is 0 and the request goes without one
 * (std/models/anthropic.tin __anthropic_limit is the same rule).
 */
async function outputLimit(client: any, req: ChatRequest): Promise<number> {
  // the Claude id inside any name for the model (Bedrock's "us.anthropic.…-v1:0", Vertex's "…@20250929")
  const id = req.model.slice(Math.max(0, req.model.indexOf('claude-'))).replace(/(-v\d.*|@.*)$/, '')
  let most = modelLimits(id)?.maxTokens || askedMaxima.get(req.model) || 0
  if (!most && !askedMaxima.has(req.model)) {
    try {
      most = (await client.models.retrieve(req.model))?.max_tokens || 0
      askedMaxima.set(req.model, most)
    } catch (e: any) {
      // not found is an answer; anything else is asked again next time
      if (e?.status === 404) askedMaxima.set(req.model, 0)
    }
  }
  if (req.maxTokens) return most ? Math.min(req.maxTokens, most) : req.maxTokens
  return most
}

/**
 * Wrap the Anthropic SDK client as a `Chat`.
 */
function claudeChat(Anthropic: any, client: any, extra: Record<string, unknown>, beta: boolean, extras: AnthropicExtras = {}, withOptions?: Chat): Chat {
  return async (req, ctx) => {
    // the chat span's trace context goes out as the W3C headers (telemetry only), as the Tin provider sends it
    const trace = ctx?.traceparent ? { headers: { traceparent: ctx.traceparent, ...(ctx.tracestate ? { tracestate: ctx.tracestate } : {}) } } : undefined
    // an agent with request options (thinking:, headers:, serverTools:, …) goes through the provider written in
    // Tin, which maps every option onto the Messages API; this SDK wrapper only knows the plain request
    if (withOptions && req.options && Object.keys(req.options).length) return withOptions(req, ctx)
    // so does a question with parts (images, documents, Files API files, container uploads): toParams knows
    // only text and tool blocks (found live: a documentFile question went out as a broken tool_result)
    if (withOptions && req.messages.some((m) => m.content.some((b) => b.type === 'part'))) return withOptions(req, ctx)
    const limit = await outputLimit(client, req)
    const params: Record<string, unknown> = {
      model: req.model,
      // the Messages API needs a limit: the tokenBudget's, never more than the model writes, else the model's own
      ...(limit ? { max_tokens: limit } : {}),
      messages: toParams(req.messages),
      ...extra,
    }
    if (req.system) params.system = req.system
    // Tool inputs here are small, so they are left to arrive whole
    // (no eager_input_streaming) and are validated by the runtime before use.
    if (req.tools.length) params.tools = req.tools.map((t) => ({ name: t.name, description: t.description, input_schema: t.schema }))
    applyAnthropicExtras(params, extras)
    // the code execution container the latest assistant turn ran in: keep using it
    const container = [...req.messages].reverse().find((m) => m.container)?.container
    if (container) params.container = container
    let message: any
    // the tool whose streamed input is arriving: SDK 1.9.0+ rejects tool input that is not JSON (a comment, `12 3`)
    // mid-stream with a plain AnthropicError. The rest of the reply (its stop reason, its usage, later calls) is then
    // unknown, so the request fails: nothing is guessed, and no call of that reply runs. (The provider written in Tin
    // reads the whole stream, so there the one call is marked invalid instead.)
    let toolName = ''
    let stream: any
    try {
      stream = (beta ? client.beta.messages : client.messages).stream(params, ctx?.signal ? { ...trace, signal: ctx.signal } : trace)
      if (req.onText) stream.on('text', (delta: string) => req.onText!(delta))
      stream.on('streamEvent', (ev: any) => {
        if (ev?.type === 'content_block_start' && ev.content_block?.name) toolName = ev.content_block.name
        // a server or proxy that reports no usage: the SDK adds message_delta's counts to this object, so it must be there
        else if (ev?.type === 'message_start' && ev.message) ev.message.usage ??= { input_tokens: 0, output_tokens: 0 }
      })
      message = await stream.finalMessage()
    } catch (e: any) {
      // a message_delta with no usage: the SDK reads usage.output_tokens right after it has taken the stop reason, and
      // throws. Every block has arrived by then, so the reply stands, with the counts the API did report
      const unreported = Anthropic.AnthropicError && e instanceof Anthropic.AnthropicError && /reading 'output_tokens'/.test(String(e.message))
      if (unreported && stream?.currentMessage?.stop_reason) message = stream.currentMessage
      else {
        const said = sdkError(Anthropic, e, req.model, toolName)
        // a request that went without a limit and was refused for it: what to write
        if (!limit && e?.status === 400 && said instanceof ModelError && said.message.includes('max_tokens')) {
          throw new ModelError(`${said.message} — tin does not know how many output tokens '${req.model}' can write, and its provider did not say: set it on the agent with body: { max_tokens: N }`)
        }
        throw said
      }
    }
    // a stream that ends with no stop reason never finished: none of its calls count
    if (!message.stop_reason) throw new ModelError('model call failed: the stream ended before the reply finished (no stop reason)')
    const content: Block[] = []
    for (const b of message.content) {
      if (b.type === 'text') content.push({ type: 'text', text: b.text })
      else if (b.type === 'tool_use') content.push({ type: 'tool_use', id: b.id, name: b.name, input: b.input })
    }
    const stop: ChatResponse['stop'] =
      message.stop_reason === 'tool_use' ? 'tool_use' : message.stop_reason === 'max_tokens' ? 'max_tokens' : message.stop_reason === 'refusal' ? 'refusal' : message.stop_reason === 'pause_turn' ? 'pause'
      // with the model's own maximum asked for, a long conversation fills the window before max_tokens is reached
      : message.stop_reason === 'model_context_window_exceeded' ? 'context' : 'end'
    const usage = message.usage ?? {}
    return {
      content,
      raw: message.content,
      stop,
      detail: stop === 'refusal' ? (message.stop_details?.explanation ?? message.stop_details?.category ?? undefined) : stop === 'context' ? "the conversation filled the model's context window" : undefined,
      inputTokens: (usage.input_tokens ?? 0) + (usage.cache_read_input_tokens ?? 0) + (usage.cache_creation_input_tokens ?? 0),
      outputTokens: usage.output_tokens ?? 0,
      // for telemetry (gen_ai.usage.cache_*, gen_ai.response.*): the call above always streams
      cacheReadTokens: usage.cache_read_input_tokens || undefined,
      cacheWriteTokens: usage.cache_creation_input_tokens || undefined,
      responseId: message.id,
      responseModel: message.model,
      stopReason: message.stop_reason ?? undefined,
      streamed: true,
      ...(message.container?.id ? { container: message.container.id } : {}),
    }
  }
}

/** Load the SDK only when a program actually calls a model. */
function lazy(make: () => Promise<Chat>): Chat {
  let ready: Promise<Chat> | undefined
  return async (req, ctx) => {
    ready ??= make().catch((e) => {
      if (e?.code === 'ERR_MODULE_NOT_FOUND') throw new ModelError('calling Claude needs the Anthropic SDK: run `npm install` in the Tin directory')
      throw e
    })
    return (await ready)(req, ctx)
  }
}

/**
 * Model names understood by `tin run`. Every `provider:model` name is resolved by
 * `envProviders` (src/env-models.ts, the same code a browser runs) from the environment; Claude
 * names (`claude-opus-5-5`, `anthropic:claude-…`) go to the official Anthropic SDK with
 * ANTHROPIC_API_KEY (or ANTHROPIC_AUTH_TOKEN), or with TIN_PROVIDER=fetch to the fetch provider.
 * A provider-prefixed name (`x.anthropic.claude-…`) is mapped to its plain name. A bare name must start with
 * `claude-`; after `anthropic:` any id goes to the API, which says whether it exists. An agent with
 * no `model:` uses $TIN_MODEL, then `tin` (the Tin model on this machine, src/local-model.ts). Fallback chains (`a | b`) and classifier
 * routes (`route(by: …; label: model; …)`) work over all of them (src/routing.ts).
 */
/** What an agent with no model: says where the Tin model can't run (the same words as the WASI/native runtime, src/wasi-agents.ts). */
export const NO_LOCAL_MODEL_NOTE = 'note: no Tin model answers on this machine (it runs on Apple-silicon Macs: tin model serve), so agents without model: answer with the offline mock. ' +
  'For a real model, set model: "claude-opus-5-5" (with ANTHROPIC_API_KEY), TIN_MODEL, or TIN_LOCAL_URL.'

const USE_INSTEAD = 'set model: "claude-opus-5-5" (with ANTHROPIC_API_KEY) or TIN_LOCAL_URL.'

/** `tin` / `tin:2b` and nothing more: the size, when the name is a Tin build that exists (a chain, a route or a typo is not one). */
export function plainTinSize(name: string): string | undefined {
  const m = /^tin(?::([\w.]+))?$/i.exec(name.trim())
  const size = m && (m[1] ?? TIN_DEFAULT_SIZE).toLowerCase()
  return size && Object.hasOwn(TIN_BUILDS, size) ? size : undefined
}

/**
 * Why `model: "tin:…"` cannot answer on this machine, as the note tin run and tin test print before they answer with
 * the offline mock (the native tin says the same); undefined when it can: the build is here and there is
 * something to start it with. `who` is how the note names the model: `model: "tin:2b"` (also when TIN_MODEL set it).
 */
export function namedTinGap(env: (name: string) => string | undefined, size: string, who: string, o: { platform?: string; arch?: string; hubDir?: string; home?: string; hasCommand?: (cmd: string) => boolean } = {}): string | undefined {
  const then = `so ${who} answers with the offline mock.`
  if ((o.platform ?? process.platform) !== 'darwin' || (o.arch ?? process.arch) !== 'arm64') return `note: no Tin model answers on this machine (it runs on Apple-silicon Macs: tin model serve), ${then} For a real model, ${USE_INSTEAD}`
  const gap = localModelGap(env, { ...o, size })
  if (!gap) return undefined
  const why = gap.includes('needs uv') ? 'the Tin model needs uv to start (curl -LsSf https://astral.sh/uv/install.sh | sh)' : `the Tin model tin:${size} isn't downloaded yet (tin model pull tin:${size}${size === TIN_DEFAULT_SIZE ? ': about 1.75 GB' : ''})`
  return `note: ${why}, ${then} For a real model now, ${USE_INSTEAD}`
}

/** Whether a model server answers at the default local address: a named Tin model then uses it. Never under node --test. */
export async function tinServerAnswers(env: (name: string) => string | undefined, f?: typeof fetch): Promise<boolean> {
  if (process.env.NODE_TEST_CONTEXT && env('TIN_LIVE_LOCAL') !== '1') return false
  return (await import('./local-model-node.ts')).serverUp(TIN_LOCAL_URL, f)
}

/** Host calls of a program that listens or holds a connection open: it may be answering other people, so the mock never stands in for the model it names. */
export const HELD_OPEN = ['wsc_open', 'wsp_accept', 'wsp_next', 'tcp_connect', 'tcp_listen', 'udp_bind', 'mesh_sub', 'mesh_serve']

/** On an Apple-silicon Mac: why the Tin model can't answer the first agent without a long wait or an error, or undefined (BEST F18). */
export function localModelGap(env: (name: string) => string | undefined, o: { hubDir?: string; home?: string; hasCommand?: (cmd: string) => boolean; size?: string } = {}): string | undefined {
  if (env('TIN_LOCAL_MODEL')) return undefined // the user named their own build
  const fs = process.getBuiltinModule('node:fs')
  const { join } = process.getBuiltinModule('node:path')
  const { homedir } = process.getBuiltinModule('node:os')
  const hub = o.hubDir ?? (env('HF_HUB_CACHE') || join(env('HF_HOME') || join(homedir(), '.cache', 'huggingface'), 'hub'))
  const snaps = join(hub, `models--${TIN_BUILDS[o.size ?? TIN_DEFAULT_SIZE].replace('/', '--')}`, 'snapshots')
  let cached = false
  try {
    cached = fs.readdirSync(snaps).some((d: string) => fs.existsSync(join(snaps, d, 'config.json')))
  } catch {}
  if (!cached) return `note: the Tin model isn't downloaded yet (tin model pull: about 1.75 GB), so agents without model: answer with the offline mock. For a real model now, set model: "claude-opus-5-5" (with ANTHROPIC_API_KEY), TIN_MODEL, or TIN_LOCAL_URL.`
  const has = o.hasCommand ?? ((cmd: string) => process.getBuiltinModule('node:child_process').spawnSync('/bin/sh', ['-c', `command -v ${cmd}`], { stdio: 'ignore' }).status === 0)
  const uv = has('mlx_lm.server') || has('uv') || [join(o.home ?? homedir(), '.local', 'bin', 'uv'), join(o.home ?? homedir(), '.cargo', 'bin', 'uv')].some((f) => fs.existsSync(f))
  if (!uv) return `note: the Tin model needs uv to start (curl -LsSf https://astral.sh/uv/install.sh | sh), so agents without model: answer with the offline mock. For a real model now, set model: "claude-opus-5-5" (with ANTHROPIC_API_KEY), TIN_MODEL, or TIN_LOCAL_URL.`
  return undefined
}

export function nodeModels(env: (name: string) => string | undefined, opts: { fetch?: typeof fetch; platform?: string; arch?: string; note?: (s: string) => void; localGap?: () => string | undefined; mockForTin?: boolean; hubDir?: string; home?: string; hasCommand?: (cmd: string) => boolean; serverUp?: boolean } = {}): ModelResolver {
  const chats = new Map<string, Chat>()
  let viaFetch: ModelResolver | undefined
  const others = envProviders(env, { fetch: opts.fetch, browser: false })
  // the Tin model on this machine: the server starts on the first call (src/local-model-node.ts)
  let localChat: Chat | undefined
  const local = (r: ReturnType<ModelResolver>): ReturnType<ModelResolver> => {
    if (!r) return r
    const inner = r.chat
    localChat ??= async (req, ctx) => {
      const { ensureServer } = await import('./local-model-node.ts')
      await ensureServer(env, req.model, { fetch: opts.fetch })
      return inner(req, ctx)
    }
    return { ...r, chat: localChat }
  }
  // one key or one token, the key when both are set; an empty variable is an unset one
  const claudeAuth = () => {
    const apiKey = env('ANTHROPIC_API_KEY') || ''
    return { apiKey, authToken: apiKey ? undefined : env('ANTHROPIC_AUTH_TOKEN') || undefined, baseUrl: env('ANTHROPIC_BASE_URL') || undefined }
  }
  // TIN_PROMPT_CACHE=off turns prompt caching off; TIN_THINKING=adaptive|<budget> turns thinking on
  const claudeExtras = (): AnthropicExtras => ({ cache: !/^(off|0|false|no)$/i.test(env('TIN_PROMPT_CACHE') ?? ''), thinking: parseThinking(env('TIN_THINKING')) })
  // no model: and no TIN_MODEL means tin, which only an Apple-silicon Mac (or a server at TIN_LOCAL_URL) runs; elsewhere the
  // first agent of a fresh install answers with the offline mock instead of failing (BEST F1), said once on stderr
  const platform = opts.platform ?? process.platform
  const arch = opts.arch ?? process.arch
  let noted = false
  let gap: string | undefined
  const resolve = routing((wanted) => {
    if (!wanted && !env('TIN_MODEL') && !env('TIN_LOCAL_URL')) {
      const mac = platform === 'darwin' && arch === 'arm64'
      // on a Mac: no 1.75 GB download behind the first agent's back, and no uv error; the mock and one note instead (F18)
      gap ??= mac ? (opts.localGap ?? (() => localModelGap(env)))() ?? '' : NO_LOCAL_MODEL_NOTE
      if (gap) {
        if (!noted) (noted = true), (opts.note ?? ((t: string) => process.stderr.write(t + '\n')))(gap)
        return { chat: mockChat, model: 'mock', standIn: 'agents with no model line' }
      }
    }
    const name = splitModel(wanted || env('TIN_MODEL') || DEFAULT_MODEL)
    if (name.provider === 'tin') return local(others(wanted || env('TIN_MODEL') || DEFAULT_MODEL))
    if (name.provider && name.provider !== 'anthropic') return others(wanted || env('TIN_MODEL') || DEFAULT_MODEL)
    wanted = name.model // also when wanted was empty and TIN_MODEL named a bare claude-…
    // TIN_PROVIDER=fetch: no SDK, the same fetch-based provider a browser uses
    if (env('TIN_PROVIDER') === 'fetch') {
      viaFetch ??= fetchModels({ ...claudeAuth(), defaultModel: env('TIN_MODEL'), browser: false, fetch: opts.fetch, ...claudeExtras() })
      const r = viaFetch(name.provider ? `anthropic:${wanted}` : wanted)
      return r && { ...r, chat: withFallbacks(r.chat) }
    }
    const model = (wanted || DEFAULT_CLAUDE).replace(/^.*anthropic\./, '')
    if (!name.provider && !model.startsWith('claude-')) return undefined
    const fallback = HAS_FALLBACK.test(model)
    const key = String(fallback)
    let chat = chats.get(key)
    if (!chat) {
      chat = lazy(async () => {
        // a fresh install (curl … install.sh) has no node_modules: the fetch provider (TIN_PROVIDER=fetch, the one a
        // browser and WASI/native use) speaks the same Messages API with no SDK (this used to panic)
        const sdk: any = await import('@anthropic-ai/sdk').catch((e) => {
          if (e?.code === 'ERR_MODULE_NOT_FOUND') return undefined
          throw e
        })
        if (!sdk) return withFallbacks(fetchChat({ ...claudeAuth(), browser: false, fetch: opts.fetch, ...claudeExtras() }))
        const Anthropic = sdk.default
        // If the model declines on policy grounds, the API re-runs the request on a fallback model.
        const extra = fallback ? { betas: [FALLBACK_BETA], fallbacks: 'default' } : {}
        // a host's fetch (tests, the live harness, tin.ad) reaches the SDK and the Tin provider too
        const withOptions = withFallbacks(fetchChat({ ...claudeAuth(), browser: false, fetch: opts.fetch, ...claudeExtras() }))
        // the credentials come from THIS runtime's environment, not process.env: an embedder (tin.ad, a test,
        // the live harness) that passes its own env must be obeyed, or a wrong key silently answers from the
        // ambient one (found live: ANTHROPIC_BASE_URL and a bad key never reached the SDK path)
        const { apiKey, authToken, baseUrl } = claudeAuth()
        if (!apiKey && !authToken) return () => { throw new ModelError(NO_KEY) }
        // every credential is given (null: none), so the SDK reads nothing of its own from process.env
        const client = new Anthropic({ apiKey: apiKey || null, authToken: authToken ?? null, baseURL: baseUrl || 'https://api.anthropic.com', ...(opts.fetch ? { fetch: opts.fetch } : {}) })
        return claudeChat(Anthropic, client, extra, fallback, claudeExtras(), withOptions)
      })
      chats.set(key, chat)
    }
    return { chat, model }
  })
  // tin run and tin test only (mockForTin): a program that names the Tin model also runs where that model cannot, with
  // the offline mock standing in (standIn: the runtime approves nothing after it) and one note. serverUp: a server
  // answers at the default address (the caller asked: tinServerAnswers), so it is used. TIN_LOCAL_URL or
  // TIN_LOCAL_MODEL means the user set a server or build up, and its failure is theirs to see.
  if (!opts.mockForTin) return resolve
  const said = new Set<string>()
  return (wanted) => {
    const name = wanted || env('TIN_MODEL') || ''
    const size = plainTinSize(name)
    if (size && !opts.serverUp && !env('TIN_LOCAL_URL') && !env('TIN_LOCAL_MODEL')) {
      const who = `model: "${name}"`
      const why = namedTinGap(env, size, who, opts)
      if (why) {
        if (!said.has(why)) (said.add(why), (opts.note ?? ((t: string) => process.stderr.write(t + '\n')))(why))
        return { chat: mockChat, model: 'mock', standIn: who }
      }
    }
    return resolve(wanted)
  }
}
