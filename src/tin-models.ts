// Model providers written in Tin (std/models/*.tin), as a `Chat` for the TypeScript hosts.
//
// The providers are Tin code: on WASI and native they are compiled into the program and called
// directly. Here, `tin run` and the browser compile them once into a small module (std/models/
// bridge.tin) and call its `chat` tool per model call: request and answer cross as JSON, reply
// text streams back through the module's write(), and http() inside it uses this host's fetch.
// Routing, tapes and the agent loop see an ordinary `Chat`.
//
// A provider that uploads (the Responses API's videos) names its uploads in raw.uploads (content key → file id).
// This process remembers them per provider and options (so per key and base URL) and hands them to the next call as
// req.uploads, so a clip asked about in another conversation is not uploaded again. req.uploads is added here, after
// the agent loop made the request, so a tape's request keys do not change; a replay calls no provider at all.

import type { Chat, ChatContext, ChatRequest, ChatResponse } from './models.ts'
import { instantiate, type Instance } from './runtime.ts'
import { STD_SOURCES } from './std-sources.ts'
import { ModelError } from './model-error.ts'

/** Providers that have a Tin implementation. */
export const TIN_PROVIDERS = ['anthropic', 'openai', 'openai-responses', 'gemini', 'ollama', 'llamaapi', 'bedrock'] as const
export type TinProvider = (typeof TIN_PROVIDERS)[number]

/** std/models/*.tin joined into one program; bridge.tin last (it holds main). */
export function modelsSource(): string {
  const files = Object.keys(STD_SOURCES).filter((f) => f.startsWith('std/models/')).sort((a, b) => Number(a.endsWith('bridge.tin')) - Number(b.endsWith('bridge.tin')) || a.localeCompare(b))
  return files.map((f) => STD_SOURCES[f]).join('\n')
}

let compiled: Promise<WebAssembly.Module> | undefined

/** Uploads providers made in this process, by provider and options: content key → file id. */
const uploads = new Map<string, Record<string, string>>()

/** The bridge module's bytes (std/models/*.tin compiled), for hosts that must ship it precompiled. */
let bytes: Uint8Array | undefined
export function modelsWasm(compile: (src: string, file: string) => { wasm: Uint8Array }): Uint8Array {
  const make = () => compile(modelsSource(), 'std/models.tin').wasm
  return (bytes ??= cachedWasm(make) ?? make())
}

/**
 * Hosts that may not compile wasm from bytes at run time (Cloudflare Workers, tin.ad) import the bridge as
 * a compiled module next to app.wasm and hand it in here before the first model call.
 */
export function useModelsModule(module: WebAssembly.Module): void {
  compiled = Promise.resolve(module)
}

function bridgeModule(): Promise<WebAssembly.Module> {
  compiled ??= (async () => {
    // the compiler is loaded only when the cached bridge is missing or stale: a program with no model call, or one
    // whose bridge is cached, does not pay for loading it (STARTUP-REGRESSION: providers pulled in the whole compiler)
    let wasm = cachedWasm()
    if (!wasm) {
      const { compile } = await import('./compiler.ts')
      const make = () => compile(modelsSource(), 'std/models.tin').wasm
      wasm = cachedWasm(make) ?? make()
    }
    return WebAssembly.compile(wasm as BufferSource)
  })()
  return compiled
}

/**
 * Node only: the compiled bridge is kept in dist/ (next to bin/load.mjs's stripped sources), keyed by
 * the std sources and every compiler source's size and mtime, so `tin run` does not pay the ~0.3-1 s
 * compile on each start. Browsers compile it once per page, on the first model call.
 */
function cachedWasm(make?: () => Uint8Array): Uint8Array | undefined {
  const g = globalThis as any
  const get = g.process?.getBuiltinModule
  if (typeof get !== 'function') return undefined
  try {
    const fs = get('node:fs')
    const path = get('node:path')
    const url = get('node:url')
    const { createHash } = get('node:crypto')
    const here = path.dirname(url.fileURLToPath(import.meta.url))
    // src/ itself, or dist/js/ when bin/load.mjs runs the stripped copies
    const src = fs.existsSync(path.join(here, 'compiler.ts')) ? here : path.join(here, '..', '..', 'src')
    const h = createHash('sha256').update(modelsSource()).update(g.process.version)
    for (const f of fs.readdirSync(src).filter((f: string) => f.endsWith('.ts')).sort()) {
      const st = fs.statSync(path.join(src, f))
      h.update(`${f}:${st.size}:${st.mtimeMs}`)
    }
    const dir = path.join(src, '..', 'dist')
    const file = path.join(dir, `std-models-${h.digest('hex').slice(0, 16)}.wasm`)
    if (fs.existsSync(file)) return new Uint8Array(fs.readFileSync(file))
    if (!make) return undefined
    const wasm = make()
    fs.mkdirSync(dir, { recursive: true })
    for (const old of fs.readdirSync(dir).filter((f: string) => f.startsWith('std-models-'))) fs.rmSync(path.join(dir, old), { force: true })
    const tmp = `${file}.${g.process.pid}.tmp`
    fs.writeFileSync(tmp, wasm)
    fs.renameSync(tmp, file)
    return wasm
  } catch {
    return undefined
  }
}

/**
 * A `Chat` that calls the named Tin provider with these options (key, base URL, retries...).
 * options may be a function, called per model call (fresh credentials, the time for SigV4).
 */
export function tinChat(provider: TinProvider, options: Record<string, unknown> | ((req: ChatRequest) => Promise<Record<string, unknown>> | Record<string, unknown>), opts: { fetch?: typeof fetch } = {}): Chat {
  const fixed = typeof options === 'function' ? undefined : JSON.stringify(options)
  // idle instances, reused: one call at a time each, so write() knows whose reply text it is
  type Sink = { onText?: (t: string) => void; ctx?: ChatContext }
  const idle: { instance: Instance; sink: Sink }[] = []
  return async (req, ctx) => {
    const signal = ctx?.signal
    const givenUp = () => new ModelError('model call failed: the request was given up')
    const optionText = fixed ?? JSON.stringify(await (options as (req: ChatRequest) => Record<string, unknown>)(req))
    const slot = idle.pop() ?? (await (async () => {
      const sink: Sink = {}
      // the provider's http() calls carry the chat span's trace context (RuntimeOptions.traceContext)
      return { sink, instance: await instantiate(await bridgeModule(), { write: (t) => sink.onText?.(t), fetch: opts.fetch, traceContext: () => sink.ctx, approve: async () => true }) }
    })())
    if (signal?.aborted) throw givenUp()
    slot.sink.onText = req.onText
    slot.sink.ctx = ctx
    const { onText: _, ...plain } = req
    const mine = provider + '\n' + optionText
    const known = uploads.get(mine)
    let r: Awaited<ReturnType<Instance['callTool']>>
    // giving the request up stops the instance running it: its http() connection closes, and it is not used again
    const stop = () => slot.instance.stop()
    signal?.addEventListener('abort', stop, { once: true })
    try {
      r = await slot.instance.callTool('chat', { provider, options: optionText, request: JSON.stringify(known ? { ...plain, uploads: known } : plain) })
    } catch (e) {
      if (signal?.aborted) throw givenUp()
      throw e
    } finally {
      signal?.removeEventListener('abort', stop)
      slot.sink.onText = undefined
      slot.sink.ctx = undefined
    }
    if (signal?.aborted) throw givenUp()
    if (idle.length < 4) idle.push(slot)
    if (r.isError) throw new ModelError(`model call failed: ${r.text}`)
    const env = JSON.parse(String(r.value ?? r.text))
    if (env.error !== undefined) {
      const browser = typeof (globalThis as any).document !== 'undefined' || typeof (globalThis as any).WorkerGlobalScope !== 'undefined'
      const cors = browser && String(env.error).startsWith('model call failed: could not reach the API') ? ". In a browser this is usually CORS: the server must allow this page's origin" : ''
      throw new ModelError(env.error + cors, env.status || undefined)
    }
    const made = env.ok?.raw?.uploads
    if (made && typeof made === 'object') uploads.set(mine, { ...uploads.get(mine), ...made })
    // every provider written in Tin streams its reply (SSE, or Bedrock's event stream)
    return { ...env.ok, streamed: true } as ChatResponse
  }
}
