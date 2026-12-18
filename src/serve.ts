// A compiled Tin program as a web-standard fetch handler: `createHandler(...).fetch(Request) → Response`.
//
// This is what `tin serve` runs under Node and what `tin build --target server` bundles for
// Workers-shaped hosts. Browser/worker-safe: no Node built-ins (src/serve-node.ts adapts node:http).
// The contract (files, manifest, endpoints) is in docs/src/pages/ref/server.astro.
//
// Decisions:
// - PHP model: one compiled WebAssembly.Module, a fresh Instance per request. Nothing in Tin memory
//   survives a request, so requests cannot see each other's state, and a panic or out-of-memory
//   ends only the request that caused it (500). Requests run concurrently on one event loop; each
//   pauses only where Tin pauses (a model call, fetch, sleep).
// - The mesh (std/mesh) is the server's, not a request's: one MeshHost (\`mesh\`; tin serve: one Zenoh session) for every
//   instance, so the server is one peer with one id and one served name. A native server does the same with one mesh
//   process its requests reach (src/native/mesh_ipc.c).
// - Over `maxConcurrent` requests in flight: 503 with Retry-After. A body over `maxBodyBytes`: 413.
//   Past `requestTimeoutMs`: 504. That, or a client that goes away (the request's signal, a cancelled
//   stream, a closed socket), stops the instance: no further model call or tool, model requests and
//   connections aborted; the instance is dropped and its memory goes with it.
// - Every agent the server exposes has endpoints: POST /agents/<Name> (JSON, or SSE when the client
//   accepts text/event-stream), GET /agents/<Name> (a description), and a tool on POST /mcp. Under
//   tin serve that is every agent unless `agents: [...]` says; a built or deployed module exposes only
//   what the program listed (src/server-check.ts listedOnly).
//   Agent endpoints are stateless: each request is a new conversation.
// - A voice agent's socket is one call: binary PCM16 in, and as JSON text a picture ({"type":"image"}), typed words
//   ({"type":"text"}) and {"type":"end"}, all into the one session in the order they came (src/voice-host.ts SideInput).
//   A picture is checked here (PNG, JPEG or WebP by its first bytes, at most maxImageBytes, base64 or a data: URL, never
//   a URL to fetch) and acknowledged with {"type":"seen"} once the session has it. A message that is wrong, or that the
//   model refuses (bedrock-sonic sees nothing), gets an error event of its own and the call goes on.
// - Telemetry: each request is a SERVER span (HTTP semconv: \`{method} {route}\`) that continues the
//   caller's W3C traceparent; the request's instance runs under it, so agent/tool/chat spans and outgoing
//   http()/model calls are its children. On Workers the export is handed to ctx.waitUntil.
// - Guarded tools (src/serve-approve.ts): TIN_APPROVE in the server's own environment says yes in advance; otherwise an
//   agent's WebSocket asks its client ({"type":"approve"}, answered on the same socket), and a request with no way to
//   ask (a POST, a route, a ws handler route) is denied with the reason in the tool result and the log. A host that
//   passes its own `approve` decides instead. Secrets and TIN_APPROVE come from the platform's environment (`env`
//   argument of fetch, which wins over `opts.env`), never from the module.

import { WsHub } from './ws-hub.ts'
import type { WsRoute } from './ws-hub.ts'
import { instantiate, readMeta, describeError, TinPanic, schemaOf } from './runtime.ts'
import type { TypeDesc } from './ir.ts'
import type { AgentEvent, Instance, RuntimeOptions } from './runtime.ts'
import type { Meta, ServerMeta } from './ir.ts'
import { envModels } from './env-models.ts'
import type { ModelResolver } from './models.ts'
import { voiceModels } from './voice-models.ts'
import { telemetryFromEnv, parseTraceparent, SpanKind } from './otel.ts'
import type { Span, Telemetry } from './otel.ts'
import type { BidiModel, Pcm } from './bidi.ts'
import type { SideInput } from './voice-host.ts'
import { poolable } from './serve-pool.ts'
import { approvalNote, orList, serverApprove, socketQuestions } from './serve-approve.ts'
import type { Asks } from './serve-approve.ts'
import { askByElicitation, McpServer, mcpHttp, newHttpState, toolAnnotations, toolTitle } from './mcp-server.ts'
import type { McpCallResult, McpHttpState, McpProvider, McpToolDef } from './mcp-server.ts'

export interface ServeLimits {
  maxBodyBytes: number
  /** What a client may send on one voice socket in all: audio (PCM16; 64 MB ≈ 35 min at 16 kHz), pictures and typed words. */
  maxVoiceBytes: number
  /** One picture on a voice socket, its bytes decoded (the socket reads a message of twice that as base64, so one a little too big gets an error, not a closed socket). */
  maxImageBytes: number
  requestTimeoutMs: number
  maxConcurrent: number
  /** Open connections of ws handler routes at once; one more is closed with 1013. */
  maxSockets: number
  /** How long an approval question on a socket waits for the client's answer; then it is a no (and the request's own clock stands still meanwhile). */
  approveTimeoutMs: number
}
export const DEFAULT_LIMITS: ServeLimits = { maxBodyBytes: 1 << 20, requestTimeoutMs: 120_000, maxConcurrent: 64, maxVoiceBytes: 64 << 20, maxImageBytes: 4 << 20, maxSockets: 10_000, approveTimeoutMs: 60_000 }

export type EnvSource = Record<string, string | undefined> | ((name: string) => string | undefined)

/** What each tool fn (by meta.tools index) and each agent can reach: the annotations of POST /mcp's tools. */
export interface McpCapabilities {
  tools: { capabilities: string[]; approves: boolean }[]
  agents: Record<string, { capabilities: string[]; approves: boolean }>
}
/** McpCapabilities from a compile's capability analysis (src/caps.ts). */
export function mcpCapabilities(c: import('./caps.ts').Capabilities): McpCapabilities {
  return { tools: c.toolCapabilities(), agents: Object.fromEntries(c.report().agents.map((a) => [a.name, { capabilities: a.capabilities, approves: a.needsApproval.length > 0 }])) }
}

/** What tin serve keeps across reloads for POST /mcp. */
export interface McpShared {
  server?: McpServer
  http: McpHttpState
}
export const mcpShared = (): McpShared => ({ http: newHttpState() })

export interface HandlerOptions {
  wasm: WebAssembly.Module
  /** The bytes of \`wasm\`, when the caller has them: lets plain routes reuse wasm memories (src/serve-pool.ts). */
  wasmBytes?: Uint8Array
  env?: EnvSource
  limits?: Partial<ServeLimits>
  /** Program output (print) and the server's own log lines. Default: console.log. */
  log?: (line: string) => void
  /** Speech-to-speech providers for voice agents over WebSocket; default: voiceModels over the environment. */
  voiceModels?: (env: (name: string) => string | undefined) => (name: string) => BidiModel | undefined
  /** Model providers; default: envModels over the environment (fetch only, so it runs anywhere). */
  models?: (env: (name: string) => string | undefined) => ModelResolver
  /**
   * Decide every guarded tool call (a host with a dialog of its own; tests). Default: the server's rules
   * (src/serve-approve.ts): TIN_APPROVE, then the request's socket or MCP client, else no.
   */
  approve?: RuntimeOptions['approve']
  /** The address the server listens on (tin serve --host): a TIN_APPROVE that says yes is warned about when it is not this machine alone. */
  host?: string
  /** POST /mcp: what each tool and agent can reach (its annotations), the origins allowed besides this machine's, and,
   *  under tin serve, what lives across reloads (one MCP server, legacy sessions). */
  mcp?: {
    capabilities?: McpCapabilities
    origins?: string[]
    shared?: McpShared
  }
  /** Extra runtime options for each instance (tests use replay/fetch stand-ins). */
  runtime?: Partial<RuntimeOptions>
  /** Files (tin serve: the disk, so staticFile and readFile work under fs.read); none in a browser or a Worker. */
  fs?: RuntimeOptions['fs']
  /** Robots (tin serve: this machine's MuJoCo / serial hosts). */
  robots?: RuntimeOptions['robots']
  /** The mesh (tin serve: one Zenoh host for the whole server, so every request is the same peer with one id). */
  mesh?: RuntimeOptions['mesh']
  /**
   * OpenTelemetry. Default: built once from the OTEL_* variables of the first request's environment
   * (on tin.ad and Workers these are the deployment's secrets); none set = no telemetry, zero cost.
   * \`null\` turns it off whatever the environment says.
   */
  telemetry?: Telemetry | null
}

/** A platform's WebSocket, as the handler sees it (Workers WebSocketPair, a Node upgrade, …). Binary messages are PCM audio. */
export interface TinSocket {
  send(data: string | ArrayBuffer | Uint8Array): void
  close(code?: number, reason?: string): void
  onmessage?: (data: string | ArrayBuffer | Uint8Array) => void
  /** the code and reason the connection ended with (the client's close frame, the server's, or 1006: it just went away) */
  onclose?: (code?: number, reason?: string) => void
  /** bytes written and not yet sent (ws handler routes bound it: maxBuffered) */
  buffered?(): number
  /** stop / start reading (the handler has maxBuffered bytes of messages waiting) */
  pause?(): void
  resume?(): void
}

export interface Handler {
  meta: Meta
  server: ServerMeta
  fetch(req: Request, env?: Record<string, unknown>, ctx?: { waitUntil?(p: Promise<unknown>): void }): Promise<Response>
  /** Requests in flight right now. */
  inFlight(): number
  /**
   * A WebSocket the platform accepted for \`req\` (call \`wants(req)\` first to know whether to upgrade).
   * \`/agents/<Name>/ws\` and a server's \`ws "/path" = Agent\` hold one conversation per socket: each
   * message is a prompt (text, or JSON \`{"prompt": "..."}\`), answered by JSON events, then \`{"type":"done"}\`.
   */
  socket(conn: TinSocket, req: Request, env?: Record<string, unknown>): void
  /** Whether this request is a WebSocket upgrade the handler serves (so the platform should accept it). */
  wants(req: Request): boolean
  /** The ws handler route of this upgrade, if it is one (its maxMessage / idle shape the socket). */
  wsRoute(req: Request): WsRoute | undefined
  /** The largest message this upgrade should read (a voice agent's socket takes pictures); undefined: the platform's own. */
  messageLimit?(req: Request): number | undefined
  /** The server's ws connections and topics (tests). */
  wsHub(): WsHub
  /** maxSockets handler connections are open: refuse the next upgrade (503) before switching protocols. */
  wsFull(): boolean
}


/** The server a program gets when it declares none: every agent has endpoints, no routes. */
export function implicitServer(meta: Meta): ServerMeta {
  return { name: 'App', grants: ['net.listen'], agents: meta.agents.map((a) => a.name), tools: [], routes: [], ws: [] }
}

/**
 * The whole body of a response made here from a string or bytes, for an adapter that can write it at once with its
 * length (src/serve-node.ts) instead of reading it back from the Response's stream. Read only, never required.
 */
export const wholeBody = new WeakMap<Response, string | Uint8Array>()
const whole = (body: string | Uint8Array, init: ResponseInit): Response => {
  const r = new Response(body as BodyInit, init)
  wholeBody.set(r, body)
  return r
}
const json = (status: number, body: unknown, headers: Record<string, string> = {}) =>
  whole(JSON.stringify(body, null, 2) + '\n', { status, headers: { 'content-type': 'application/json; charset=utf-8', ...headers } })
const problem = (status: number, message: string, headers: Record<string, string> = {}) => json(status, { error: message }, headers)

/** Match "/hello/:name" against a path; static segments beat parameters (checked in that order). */
export function matchPath(pattern: string, path: string): Record<string, string> | undefined {
  const ps = pattern.split('/').slice(1)
  const xs = path.split('/').slice(1)
  // *name (last): one or more segments, each decoded, joined by /
  const rest = ps.length > 0 && ps[ps.length - 1].startsWith('*')
  if (rest ? xs.length < ps.length : ps.length !== xs.length) return undefined
  const out: Record<string, string> = {}
  for (let i = 0; i < ps.length; i++) {
    if (rest && i === ps.length - 1) {
      const tail = xs.slice(i)
      if (tail.every((x) => !x)) return undefined
      try {
        out[ps[i].slice(1)] = tail.map((x) => decodeURIComponent(x)).join('/')
      } catch {
        return undefined
      }
    } else if (ps[i].startsWith(':')) {
      if (!xs[i]) return undefined
      try {
        out[ps[i].slice(1)] = decodeURIComponent(xs[i])
      } catch {
        return undefined
      }
    } else if (ps[i] !== xs[i]) return undefined
  }
  return out
}

/** Routes in matching order: more static segments first, then declaration order. */
function ordered(routes: ServerMeta['routes']) {
  // more fixed segments first; with as many, a route without a *rest before one with it
  const statics = (p: string) => 2 * p.split('/').filter((s) => s && !s.startsWith(':') && !s.startsWith('*')).length + (p.includes('/*') ? 0 : 1)
  return routes.map((r, i) => ({ r, i })).sort((a, b) => statics(b.r.path) - statics(a.r.path) || a.i - b.i)
}

/** One instance running a server's ws connections: panics in it so far, and its memory when the first connection ran. */
type WsInstanceSlot = { gen: number; instance: Promise<Instance>; panics: number; base: number }
/** Panics, or bytes of memory grown since the first connection, after which an instance is retired (src/ws-hub.ts). */
export const WS_PANIC_BUDGET = 64
export const WS_MEMORY_BUDGET = 64 << 20
/** Retired instances that may still run old connections. */
const WS_DRAINING = 4

export function createHandler(opts: HandlerOptions): Handler {
  const meta = readMeta(opts.wasm)
  // a built module with a main and no server lists no agent (Meta.deployed)
  const server = meta.server ?? { ...implicitServer(meta), ...(meta.deployed ? { agents: [] } : {}) }
  const limits = { ...DEFAULT_LIMITS, ...opts.limits }
  const log = opts.log ?? ((line: string) => console.log(line))
  const routes = ordered(server.routes)
  const exposed = meta.agents.filter((a) => server.agents.includes(a.name))
  let inFlight = 0
  // ws "/p" { ... }: one hub for the server, and one instance shared by its connections (each one a task in it;
  // a panic throws the instance away and ends its connections with 1011, as a crash would)
  const wsRoutes = server.wsh ?? []
  const hub = new WsHub(log)
  let wsInstance: WsInstanceSlot | undefined
  let wsGen = 0

  const envOf = (platform?: Record<string, unknown>) => (name: string): string | undefined => {
    const v = platform?.[name]
    if (typeof v === 'string') return v
    return typeof opts.env === 'function' ? opts.env(name) : opts.env?.[name]
  }

  // telemetry: built from the first request's environment unless the host passed one (or null)
  let tel: Telemetry | undefined | null = opts.telemetry
  const telemetryFor = (env: (n: string) => string | undefined) => {
    if (tel === undefined) tel = telemetryFromEnv(env, { service: env('OTEL_SERVICE_NAME') ? undefined : 'tin-server', writeErr: (s) => log(s.trimEnd()) }) ?? null
    return tel ?? undefined
  }
  /** Secret values a request's platform env (tin.ad secrets, Workers bindings) and opts.env hold: redacted from spans. */
  const seenEnvs = new WeakSet<object>()
  const addSecrets = (platform?: Record<string, unknown>) => {
    if (!tel) return
    // an env function can't be listed: on Node it reads process.env, so scan that (no-op in Workers/browsers)
    const own = typeof opts.env === 'object' && opts.env ? opts.env : (globalThis as any).process?.env
    if (own && !seenEnvs.has(own)) (seenEnvs.add(own), tel.tracer.redactor.addFromEnv(Object.entries(own) as [string, string][]))
    if (platform && !seenEnvs.has(platform)) {
      seenEnvs.add(platform)
      tel.tracer.redactor.addFromEnv(Object.entries(platform).filter((e): e is [string, string] => typeof e[1] === 'string'))
    }
  }
  /** A request's span, found by its env function (each request gets its own closure from envOf). */
  const requestSpans = new WeakMap<(n: string) => string | undefined, Span>()

  // guarded tools (src/serve-approve.ts). The TIN_APPROVE a server is given is said once, when the handler is made
  // (opts.env: tin serve, a container) or at the first request that brings it (a platform's env: Workers, tin.ad)
  const guarded = meta.tools.filter((t) => t.guarded).map((t) => t.name)
  const noted = new Set<string>()
  const noteApprovals = (env: (n: string) => string | undefined) => {
    const policy = opts.approve ? undefined : env('TIN_APPROVE')
    if (policy === undefined || noted.has(policy)) return
    noted.add(policy)
    for (const line of approvalNote(guarded, policy, opts.host)) log(line)
  }
  noteApprovals(envOf())
  // /mcp asks by elicitation (ApprovalChannel 'mcp'): a denial elsewhere names it as a way to ask
  const mcpAsks = true
  /** What would ask about `name`'s guarded calls: its sockets, and MCP. */
  const waysToAsk = (name: string) => {
    const paths = [...server.ws.filter((w) => w.agent === name).map((w) => w.path), ...(server.agents.includes(name) ? [`/agents/${name}/ws`] : [])]
    return [...(paths.length ? [`ask over ${orList(paths)}`] : []), ...(mcpAsks && askable.some((a) => a.name === name) ? ['through MCP'] : [])]
  }

  // plain routes of a module with only call-local hosts reuse wasm memories (zeroed; src/serve-pool.ts), and whole
  // instances: after a request its instance is made what a fresh one would be (runtime.ts recycle) and kept for the next
  const pool = opts.wasmBytes ? poolable(opts.wasmBytes) : undefined
  /** What differs per request for a kept instance, read at each call: the env it reads, where its output lines go. */
  type Bound = { env: (n: string) => string | undefined; write: (text: string) => void }
  const idle: { instance: Instance; bound: Bound }[] = []
  const MAX_IDLE = 64
  /** Output written in pieces, logged a line at a time. */
  const lines = () => {
    let out = ''
    return (text: string) => {
      out += text
      let nl: number
      while ((nl = out.indexOf('\n')) >= 0) {
        log(out.slice(0, nl))
        out = out.slice(nl + 1)
      }
    }
  }
  /**
   * One fresh instance for one request (with \`memory\`: on that pooled memory, of the pool's module). \`asks\`: where its
   * guarded calls are asked about (default: nowhere, so no unless TIN_APPROVE says yes).
   */
  const fresh = (env: (n: string) => string | undefined, events?: (e: AgentEvent) => void, voice?: RuntimeOptions['voice'], memory?: WebAssembly.Memory, asks: Asks = { channel: { kind: 'none', where: 'this request' } }, bound?: Bound) => {
    const span = requestSpans.get(env)
    const write = bound ? (text: string) => bound.write(text) : lines()
    return instantiate(memory && pool ? pool.module : opts.wasm, {
      ...(memory ? { memory } : {}),
      ...(span ? { telemetry: tel ?? undefined, span } : {}),
      write,
      // what the host says about the program goes to the log too (eprint already did): "mesh: serving <name> as <id>"
      writeErr: write,
      env: bound ? (name) => bound.env(name) : env,
      models: (opts.models ?? ((e) => envModels(e)))(env),
      // a function of this instance's own, so its questions queue per request: one nobody answers holds up no other
      approve: opts.approve ? (tool, input, context) => opts.approve!(tool, input, context) : serverApprove(env, asks, log, limits.approveTimeoutMs),
      events,
      ...(opts.fs ? { fs: opts.fs } : {}),
      ...(opts.robots ? { robots: opts.robots } : {}),
      ...(opts.mesh ? { mesh: opts.mesh } : {}),
      ...(wsRoutes.length ? { ws: hub } : {}),
      ...opts.runtime,
      ...(voice ? { voice } : {}),
    })
  }

  /**
   * `work` on `instance` while somebody waits for it: past requestTimeoutMs (on `clock`, which stands still while a
   * question waits for a person), or once `gone` aborts (the client left), the instance is stopped, so the run ends
   * there instead of going on unheard.
   */
  const bounded = <T>(instance: Instance, work: () => Promise<T>, gone?: AbortSignal, clock = new RunClock(limits.requestTimeoutMs)): Promise<T> =>
    new Promise<T>((resolve, reject) => {
      const done = () => (clock.stop(), gone?.removeEventListener('abort', left))
      const give = (why: Abandoned) => {
        done()
        reject(why)
        instance.stop()
      }
      const left = () => give(new Gone('the client closed the request'))
      if (gone?.aborted) return left()
      clock.start(() => give(new Timeout(`the request took longer than ${limits.requestTimeoutMs} ms`)))
      gone?.addEventListener('abort', left, { once: true })
      work().then((v) => (done(), resolve(v)), (e) => (done(), reject(e)))
    })

  const readBody = async (req: Request): Promise<string | Response> => {
    const raw = await readBodyBytes(req)
    return raw instanceof Response ? raw : new TextDecoder().decode(raw)
  }
  const readBodyBytes = async (req: Request): Promise<Uint8Array | Response> => {
    const declared = Number(req.headers.get('content-length') ?? '0')
    if (declared > limits.maxBodyBytes) return problem(413, `request body over ${limits.maxBodyBytes} bytes`)
    if (!req.body) return new Uint8Array(0)
    const reader = req.body.getReader()
    const chunks: Uint8Array[] = []
    let size = 0
    for (;;) {
      const { done, value } = await reader.read()
      if (done) break
      size += value.byteLength
      if (size > limits.maxBodyBytes) {
        reader.cancel().catch(() => {})
        return problem(413, `request body over ${limits.maxBodyBytes} bytes`)
      }
      chunks.push(value)
    }
    const all = new Uint8Array(size)
    let off = 0
    for (const c of chunks) all.set(c, (off += c.byteLength) - c.byteLength)
    return all
  }

  /** A handler's result as an HTTP response, by its Tin type. */
  const toResponse = (value: unknown, retType: number): Response => {
    const t = meta.types[retType]
    if (t.k === 'void') return new Response(null, { status: 204 })
    if (t.k === 'string') return whole(String(value), { headers: { 'content-type': 'text/plain; charset=utf-8' } })
    if (t.k === 'struct' && t.name === 'Response') {
      // the body as its bytes (runtime.ts toJS reads a server's Response.body raw: respondBytes may put any bytes there)
      const r = value as { status: number; headers: Record<string, string>; body: Uint8Array | string }
      if (r.status < 200 || r.status > 599) throw new TinPanic(`a Response status must be 200 to 599, not ${r.status}`)
      const headers = new Headers()
      // set-cookie holds one cookie per line (Response.setCookie): one Set-Cookie header each
      for (const [k, v] of Object.entries(r.headers)) {
        if (k.toLowerCase() === 'set-cookie') for (const line of v.split('\n')) headers.append('set-cookie', line)
        else headers.set(k, v)
      }
      if (!headers.has('content-type')) headers.set('content-type', 'text/plain; charset=utf-8')
      if (r.status === 204 || r.status === 304) return new Response(null, { status: r.status, headers })
      return whole(r.body, { status: r.status, headers })
    }
    if (t.k === 'enum' && t.base === 'Result') {
      // toJS gives a Result as { type: "Ok" | "Err", <its field>: v } (the contract: Err → 400 {error}, Ok → 200 v)
      const r = value as Record<string, unknown>
      const field = (name: string) => t.variants.find((v) => v.name === name)?.fields[0]?.name ?? 'value'
      if (r.type === 'Err') return json(400, { error: r[field('Err')] })
      if (r.type === 'Ok') return json(200, r[field('Ok')])
    }
    return json(200, value)
  }

  const routeRequest = async (req: Request, url: URL, env: (n: string) => string | undefined): Promise<Response | undefined> => {
    let methodMismatch = false
    for (const { r, i } of routes) {
      const params = matchPath(r.path, url.pathname)
      if (!params) continue
      if (r.method !== req.method && !(r.method === 'GET' && req.method === 'HEAD')) {
        methodMismatch = true
        continue
      }
      const span = requestSpans.get(env)
      if (span) span.set('http.route', r.path).name = `${req.method} ${r.path}`
      const bodyBytes = await readBodyBytes(req)
      if (bodyBytes instanceof Response) return bodyBytes
      const body = new TextDecoder().decode(bodyBytes)
      const query: Record<string, string> = {}
      for (const [k, v] of url.searchParams) query[k] = v
      const headers: Record<string, string> = {}
      req.headers.forEach((v, k) => (headers[k.toLowerCase()] = v))
      // a route that reaches only call-local hosts (src/serve-pool.ts localExports) runs on a kept instance, unless this
      // request has a span of its own (telemetry): then a fresh one on a pooled memory. Any other route: a fresh one
      const local = !!pool && pool.local.has(r.export)
      const keep = local && !requestSpans.get(env)
      let kept = keep ? idle.pop() : undefined
      if (kept) kept.bound.env = env, kept.bound.write = lines()
      const memory = kept || !local ? undefined : pool?.take()
      if (keep && !kept) {
        const bound: Bound = { env, write: lines() }
        kept = { instance: await fresh(env, undefined, undefined, memory, { channel: { kind: 'none', where: 'a request' } }, bound), bound }
      }
      const instance = kept?.instance ?? (await fresh(env, undefined, undefined, memory, { channel: { kind: 'none', where: `a ${req.method} to ${r.path}` } }))
      let value: unknown
      try {
        value = await bounded(instance, () => instance.callRoute(i, { method: req.method, path: url.pathname, params, query, headers, body, bodyBytes }), req.signal)
      } catch (e) {
        // a panic returned too (nothing runs after it); an abandoned run may still be unwinding: its memory is not reused
        if (memory && !kept && !(e instanceof Abandoned)) pool!.give(memory)
        throw e
      }
      const res = toResponse(value, r.ret)
      if (kept) {
        if (idle.length < MAX_IDLE && kept.instance.recycle()) idle.push(kept)
      } else if (memory) pool!.give(memory)
      return res
    }
    if (methodMismatch) return problem(405, `${req.method} is not allowed on ${url.pathname}`, { allow: [...new Set(server.routes.filter((r) => matchPath(r.path, url.pathname)).map((r) => r.method))].join(', ') })
    return undefined
  }

  const agentInfo = (name: string) => {
    const a = exposed.find((x) => x.name === name)!
    return {
      name: a.name,
      description: a.description,
      voice: !!a.voice,
      tools: a.tools.map((t) => ('agent' in t ? t.agent : meta.tools[t.tool].name)),
      endpoints: a.voice ? { ws: `/agents/${a.name}/ws` } : { http: `/agents/${a.name}`, ws: `/agents/${a.name}/ws`, mcp: '/mcp' },
    }
  }

  const promptOf = async (req: Request): Promise<string | Response> => {
    const body = await readBody(req)
    if (body instanceof Response) return body
    if ((req.headers.get('content-type') ?? '').includes('application/json')) {
      let parsed: any
      try {
        parsed = JSON.parse(body)
      } catch {
        return problem(400, 'the body is not valid JSON: send {"prompt": "..."}')
      }
      if (typeof parsed?.prompt !== 'string') return problem(400, 'send {"prompt": "..."}: a JSON object with a string prompt')
      return parsed.prompt
    }
    // `curl -d '{"prompt":"hi"}'` sends no JSON content-type (curl says form-urlencoded): a body that is exactly
    // {"prompt": "<string>"} is still read as JSON. An explicit text/plain body is always the prompt as written.
    const ct = (req.headers.get('content-type') ?? '').toLowerCase()
    if (!ct.startsWith('text/') && body.trimStart().startsWith('{')) {
      try {
        const parsed = JSON.parse(body)
        if (parsed && typeof parsed === 'object' && !Array.isArray(parsed) && typeof parsed.prompt === 'string' && Object.keys(parsed).length === 1) return parsed.prompt
      } catch { /* not JSON: the body is the prompt */ }
    }
    return body
  }

  const askEndpoint = async (req: Request, name: string, env: (n: string) => string | undefined): Promise<Response> => {
    const prompt = await promptOf(req)
    if (prompt instanceof Response) return prompt
    if (!prompt.trim()) return problem(400, 'the prompt is empty')
    // a POST cannot ask a person: a guarded call is denied, and the reply lists each one with the reason
    const denied: { tool: string; why: string }[] = []
    const asks: Asks = { channel: { kind: 'none', where: `a POST to /agents/${name}`, ways: waysToAsk(name) }, denied: (tool, why) => void denied.push({ tool, why }) }
    const reply = <T extends object>(r: T) => (denied.length ? { ...r, denied } : r)
    if (!(req.headers.get('accept') ?? '').includes('text/event-stream')) {
      const instance = await fresh(env, undefined, undefined, undefined, asks)
      const r = await bounded(instance, () => instance.askAgent(name, prompt), req.signal)
      return json(200, reply(r))
    }
    // SSE: events as the agent loop produces them, then done (or error)
    const enc = new TextEncoder()
    let send!: (event: string, data: unknown) => void
    let finish!: () => void
    // the client left: the request's signal, or the host cancelling the stream (nothing may be written to it then)
    const left = new AbortController()
    let open = true
    req.signal?.addEventListener('abort', () => left.abort(), { once: true })
    if (req.signal?.aborted) left.abort()
    const stream = new ReadableStream<Uint8Array>({
      start(c) {
        send = (event, data) => void (open && c.enqueue(enc.encode(`event: ${event}\ndata: ${JSON.stringify(data)}\n\n`)))
        finish = () => {
          if (open) (open = false), c.close()
        }
      },
      cancel() {
        open = false
        left.abort()
      },
    })
    const run = async () => {
      try {
        const instance = await fresh(env, (e) => {
          const { type, agent: _agent, ...data } = e
          send(type, data)
        }, undefined, undefined, asks)
        const r = await bounded(instance, () => instance.askAgent(name, prompt), left.signal)
        send('done', reply(r))
      } catch (e) {
        send('error', { message: errorText(e) })
      } finally {
        finish()
        inFlight--
      }
    }
    inFlight++ // held until the stream ends (the caller's decrement is balanced by this one)
    run()
    return new Response(stream, { headers: { 'content-type': 'text/event-stream; charset=utf-8', 'cache-control': 'no-cache', 'x-accel-buffering': 'no' } })
  }

  /**
   * MCP over Streamable HTTP (src/mcp-server.ts mcpHttp: modern and legacy clients, progress and a legacy question on an
   * event stream, subscriptions/listen). Its tools: every askable agent (a prompt in, its reply out) and each tool fn
   * of `server { tools: [...] }`. A guarded call goes through the server's approver (src/serve-approve.ts): TIN_APPROVE,
   * then the client's person by elicitation (the `mcp` channel, askByElicitation) when the client can show a form,
   * else no with the reason. The time per request stands still while a question waits.
   */
  const askable = exposed.filter((a) => !a.voice)
  // server { tools: [f] }: each listed tool fn, with the same schema an agent's model sees (runtime.ts toolSpec)
  const servedTools = (server.tools ?? []).map((n) => meta.tools.find((t) => t.name === n)).filter((t): t is Meta['tools'][number] => !!t && !askable.some((a) => a.name === t.name))
  const toolSchema = (tm: Meta['tools'][number]) => {
    const types = meta.types as TypeDesc[]
    const properties: Record<string, any> = {}
    const required: string[] = []
    for (const p of tm.params) {
      const pt = types[p.type] as any
      const schema = schemaOf(types, p.type)
      properties[p.name] = p.doc ? { ...schema, description: p.doc } : schema
      if (!(pt.k === 'enum' && pt.base === 'Option')) required.push(p.name)
    }
    return { type: 'object', properties, required, additionalProperties: false }
  }
  const caps = opts.mcp?.capabilities
  const hints = (c: string[] | undefined, guarded: boolean) => (c ? { annotations: toolAnnotations(c, guarded) } : guarded ? { annotations: { destructiveHint: true } } : {})
  const titled = (d: string) => {
    const t = toolTitle(d)
    return t ? { title: t } : {}
  }
  const mcpList: McpToolDef[] = [
    ...askable.map((a) => {
      const description = a.description || `Ask the ${a.name} agent.`
      const c = caps?.agents[a.name]
      return { name: a.name, ...titled(description), description, inputSchema: { type: 'object', properties: { prompt: { type: 'string', description: 'What to ask' } }, required: ['prompt'], additionalProperties: false }, ...hints(c?.capabilities, !!c?.approves) }
    }),
    ...servedTools.map((tm) => {
      const c = caps?.tools[meta.tools.indexOf(tm)]
      return { name: tm.name, ...titled(tm.description || tm.name), description: tm.description || tm.name, inputSchema: toolSchema(tm), ...hints(c?.capabilities, !!tm.guarded || !!c?.approves) }
    }),
  ]
  const mcpTools = () => mcpList
  const textResult = (text: string, isError = false): McpCallResult => ({ content: [{ type: 'text', text }], isError })
  const mcpProvider: McpProvider = {
    info: { name: server.name, version: '0.1.0' },
    changes: !!opts.mcp?.shared,
    tools: mcpTools,
    callTool: async (name, args, call) => {
      const env = call.context as (n: string) => string | undefined
      const outside = { signal: call.signal, via: call, progress: (line: string) => call.progress(line) }
      const clock = new RunClock(limits.requestTimeoutMs)
      const asks: Asks = call.elicit
        ? { channel: { kind: 'mcp', where: '/mcp', ask: (tool, input, signal) => askByElicitation(call, tool, input, signal) }, waiting: (on) => (on ? clock.hold() : clock.release()) }
        : { channel: { kind: 'none', where: `a call through /mcp whose client cannot show a form (it did not declare elicitation)` } }
      if (servedTools.some((t) => t.name === name)) {
        if (typeof args !== 'object' || args === null || Array.isArray(args)) return textResult('Error: arguments must be an object', true)
        try {
          const instance = await fresh(env, undefined, undefined, undefined, asks)
          const r = await bounded(instance, () => instance.callTool(name, args, outside), call.signal, clock)
          return textResult(r.text, r.isError)
        } catch (e) {
          if (call.signal.aborted) throw e
          return textResult(`Error: ${errorText(e)}`, true)
        }
      }
      const prompt = (args as { prompt?: unknown } | null)?.prompt
      if (typeof prompt !== 'string') return textResult('Error: prompt must be a string', true)
      try {
        const instance = await fresh(env, undefined, undefined, undefined, asks)
        const r = await bounded(instance, () => instance.askAgent(name, prompt, outside), call.signal, clock)
        return textResult(r.text)
      } catch (e) {
        if (call.signal.aborted) throw e
        return textResult(`Error: ${errorText(e)}`, true)
      }
    },
  }
  // tin serve keeps one MCP server across reloads (its listens hear toolsListChanged); a build makes its own
  const shared = opts.mcp?.shared
  const mcpServer = shared?.server ? shared.server.replace(mcpProvider) : new McpServer(mcpProvider)
  if (shared) shared.server = mcpServer
  const mcpState = shared?.http ?? newHttpState()
  const mcpOrigins = opts.mcp?.origins
  const mcp = async (req: Request, env: (n: string) => string | undefined): Promise<Response> => {
    const body = req.method === 'POST' ? await readBody(req) : ''
    if (body instanceof Response) return body
    // the origins a page may come from besides this machine's: tin serve's, else the server's own TIN_MCP_ORIGINS
    const origins = mcpOrigins ?? (env('TIN_MCP_ORIGINS') ?? '').split(',').map((o) => o.trim()).filter(Boolean)
    return mcpHttp(req, body, mcpServer, mcpState, { origins, context: env })
  }

  const index = () => ({
    server: server.name,
    routes: server.routes.map((r) => `${r.method} ${r.path}`),
    ws: server.ws.map((w) => w.path),
    agents: exposed.map((a) => agentInfo(a.name)),
    mcp: mcpTools().length ? '/mcp' : undefined,
  })

  const dispatch = async (req: Request, env: (n: string) => string | undefined): Promise<Response> => {
    const url = new URL(req.url)
    const own = await routeRequest(req, url, env)
    if (own) return own
    const path = url.pathname
    if (path === '/healthz') return json(200, { ok: true })
    if (path === '/' && req.method === 'GET') return json(200, index())
    // with no tool to offer there is no /mcp, as in WASI and native builds (src/wasi-endpoints.ts)
    if (path === '/mcp' && mcpTools().length) return mcp(req, env)
    const m = /^\/agents\/([A-Za-z_][A-Za-z0-9_.]*)$/.exec(path)
    if (m) {
      if (!exposed.some((a) => a.name === m[1])) return problem(404, `no agent named ${m[1]}${exposed.length ? ` (agents: ${exposed.map((a) => a.name).join(', ')})` : ''}`)
      if (req.method === 'GET') return json(200, agentInfo(m[1]))
      if (req.method !== 'POST') return problem(405, `POST a prompt to ${path}`, { allow: 'GET, POST' })
      if (exposed.find((a) => a.name === m[1])!.voice) return problem(400, `${m[1]} is a voice agent: open a WebSocket to /agents/${m[1]}/ws and send PCM16 audio`)
      return askEndpoint(req, m[1], env)
    }
    return problem(404, `nothing at ${req.method} ${path}`)
  }

  /** The agent a WebSocket path talks to: /agents/<Name>/ws, or a ws route. */
  const socketAgent = (path: string) => {
    const route = server.ws.find((w) => w.path === path)
    const name = route?.agent ?? /^\/agents\/([A-Za-z_][A-Za-z0-9_.]*)\/ws$/.exec(path)?.[1]
    return name ? meta.agents.find((a) => a.name === name && (route || server.agents.includes(a.name))) : undefined
  }

  /**
   * A voice agent over a WebSocket: the client's binary messages are PCM16 mono little-endian audio
   * (rate from ?rate=, default 16000); its text messages are JSON: \`{"type":"image","mediaType","data"}\` (or a data: \`url\`)
   * shows a picture, \`{"type":"text","text"}\` says typed words, \`{"type":"end"}\` ends the input. The server sends
   * \`{"type":"hello","agent","inputRate"}\` first, \`{"type":"seen","mediaType","bytes"}\` once the session has a picture,
   * \`{"type":"format","rate":N}\` before the first audio, the agent's speech as binary PCM16,
   * \`{"type":"clear"}\` on barge-in (drop what is queued), live \`partial\` / \`transcript\` text (role user or assistant) and
   * \`tool\` / \`tool_result\` events as the text agents' sockets send them, then \`{"type":"done","transcript"}\`.
   * A guarded call is asked about with \`{"type":"approve","id","tool","input"}\`; the client answers
   * \`{"type":"approve","id","ok":true|false}\`, also after \`{"type":"end"}\` (src/serve-approve.ts). The session keeps
   * running while it waits: the model gets the tool's result when there is one.
   * A message it cannot use gets \`{"type":"error","message"}\` (with the message's \`id\`, if it had one) and the call goes on.
   */
  const voiceSocket = (conn: TinSocket, req: Request, name: string, env: (n: string) => string | undefined, send: (d: unknown) => void) => {
    const rate = Number(new URL(req.url).searchParams.get('rate') ?? '16000')
    if (!Number.isInteger(rate) || rate < 8000 || rate > 48000) return send({ type: 'error', message: 'rate must be a whole number of Hz from 8000 to 48000' }), conn.close(1008, 'bad rate')
    // sound, pictures and typed words in one queue: the session gets them in the order the client sent them
    const queue: (Pcm | SideInput | undefined)[] = []
    let wake: (() => void) | undefined
    let ended = false
    /** why the input ended, for a message that comes after */
    let endedBy = '{"type":"end"} came before this'
    const push = (p: Pcm | SideInput | undefined) => {
      if (ended) return
      if (!p) ended = true
      queue.push(p)
      wake?.()
    }
    let outRate = 0
    let bytes = 0
    /** What came in counts against the socket's budget; past it the input ends (once, with one error). */
    const spend = (n: number) => {
      bytes += n
      if (bytes <= limits.maxVoiceBytes) return true
      send({ type: 'error', message: `over ${limits.maxVoiceBytes} bytes sent on one voice socket (audio, pictures and typed words): the input has ended` })
      if (!ended) endedBy = `the socket's ${limits.maxVoiceBytes} bytes were spent`
      push(undefined)
      return false
    }
    send({ type: 'hello', agent: name, inputRate: rate })
    const questions = socketQuestions(send, new URL(req.url).pathname)
    // a client that leaves ends the input and the conversation (no more tools run for it)
    let running: Instance | undefined
    let closed = false
    conn.onclose = () => {
      closed = true
      push(undefined)
      running?.stop()
    }
    /** A text message: a picture, typed words or the end; anything else is an error about that message alone. */
    const text = (raw: string) => {
      let m: any
      try {
        m = JSON.parse(raw)
      } catch {
        return send({ type: 'error', message: 'that message is not JSON: send audio as binary PCM16 messages, and as text {"type":"text","text":"…"}, {"type":"image","mediaType":"image/png","data":"<base64>"} or {"type":"end"}' })
      }
      if (!m || typeof m !== 'object' || Array.isArray(m) || typeof m.type !== 'string') return send({ type: 'error', message: 'send a JSON object with a "type": "image", "text" or "end" (audio goes as binary PCM16 messages)' })
      // an answer to an approval question: taken whenever it comes, also after the input has ended
      if (m.type === 'approve') return answerOn(questions, m, send)
      const id = m.id
      if (id !== undefined && typeof id !== 'string' && typeof id !== 'number') return send({ type: 'error', message: '"id" must be a string or a number (it comes back on the seen or error of that message)' })
      const tag = id === undefined ? {} : { id }
      const fail = (message: string) => send({ type: 'error', message, ...tag })
      if (m.type === 'end') return push(undefined)
      if (m.type !== 'image' && m.type !== 'text') return fail(`unknown message type "${m.type.slice(0, 40)}": send "image", "text" or "end" (audio goes as binary PCM16 messages)`)
      if (ended) return fail(`the input has ended (${endedBy}): open a new socket for another call`)
      if (m.type === 'text') {
        if (typeof m.text !== 'string') return fail('a text message needs "text": the words, as a string')
        if (!m.text.trim()) return fail('the text is empty')
        const n = new TextEncoder().encode(m.text).length
        if (n > limits.maxBodyBytes) return fail(`the text is over ${limits.maxBodyBytes} bytes`)
        if (!spend(n)) return
        return push({ type: 'text', text: m.text, done: (error) => void (error && fail(error)) })
      }
      const pic = readPicture(m, limits.maxImageBytes)
      if (typeof pic === 'string') return fail(pic)
      if (!spend(pic.bytes)) return
      push({ type: 'image', mediaType: pic.mediaType, data: pic.data, done: (error) => (error ? fail(error) : send({ type: 'seen', mediaType: pic.mediaType, bytes: pic.bytes, ...tag })) })
    }
    conn.onmessage = (raw) => {
      if (typeof raw === 'string') return text(raw)
      if (ended) return
      const u8 = raw instanceof Uint8Array ? raw : new Uint8Array(raw)
      if (!spend(u8.length)) return
      const even = u8.length & ~1
      push({ samples: new Int16Array(u8.buffer.slice(u8.byteOffset, u8.byteOffset + even)), rate })
    }
    const voice: RuntimeOptions['voice'] = {
      ...opts.runtime?.voice,
      models: opts.runtime?.voice?.models ?? (opts.voiceModels ?? voiceModels)(env),
      mic: () => ({
        read: async () => {
          while (!queue.length) await new Promise<void>((r) => (wake = r))
          return queue.shift()
        },
      }),
      speaker: () => ({
        play: (p: Pcm) => {
          if (p.rate !== outRate) send({ type: 'format', rate: (outRate = p.rate) })
          try {
            conn.send(new Uint8Array(p.samples.buffer, p.samples.byteOffset, p.samples.byteLength))
          } catch {}
        },
        clear: () => send({ type: 'clear' }),
      }),
      // live captions and tool calls, as the text agents' sockets send them, so a client can show the conversation
      events: (e, agent) => {
        opts.runtime?.voice?.events?.(e, agent)
        if (e.type === 'partial') send({ type: 'partial', role: e.role, text: e.text })
        else if (e.type === 'transcript') send({ type: 'transcript', role: e.role, text: e.text })
        else if (e.type === 'toolUse') {
          let input: unknown = e.input
          try { input = JSON.parse(e.input) } catch {}
          send({ type: 'tool', name: e.name, input })
        } else if (e.type === 'toolResult') send({ type: 'tool_result', name: e.name, output: e.output, ok: e.ok })
      },
    }
    inFlight++
    ;(async () => {
      try {
        const instance = await fresh(env, undefined, voice, undefined, { channel: questions.channel })
        if (closed) return
        running = instance
        const transcript = await instance.talkAgent(name)
        send({ type: 'done', transcript })
      } catch (e) {
        send({ type: 'error', message: errorText(e) })
      } finally {
        inFlight--
        conn.close(1000)
      }
    })()
  }

  const wsRouteOf = (path: string): { route: WsRoute; params: Record<string, string> } | undefined => {
    for (const route of wsRoutes) {
      const params = matchPath(route.path, path)
      if (params) return { route, params }
    }
    return undefined
  }
  const handlerSocket = (conn: TinSocket, req: Request, found: { route: WsRoute; params: Record<string, string> }, platformEnv?: Record<string, unknown>) => {
    if (hub.size() >= limits.maxSockets) return conn.close(1013, 'too many connections')
    const url = new URL(req.url)
    const headers: Record<string, string> = {}
    req.headers.forEach((v, k) => (headers[k] = v))
    const query: Record<string, string> = {}
    url.searchParams.forEach((v, k) => (query[k] = v))
    // its messages are the program's own protocol, so nobody is asked there
    if (!wsInstance) wsInstance = { gen: ++wsGen, instance: fresh(envOf(platformEnv), undefined, undefined, undefined, { channel: { kind: 'none', where: 'a ws handler route' } }), panics: 0, base: 0 }
    const mine = wsInstance
    const h = hub.attach(conn, found.route, { path: url.pathname, params: found.params, query, headers }, mine.gen)
    ;(async () => {
      try {
        const inst = await mine.instance
        mine.base ||= inst.memoryBytes()
        await inst.runWs(found.route.export, h)
      } catch (e) {
        log(`ws ${found.route.path}: ${errorText(e)}`)
        // a panic in a handler ends that connection only (1011, its close handler does not run); the others go on. What
        // the panicking task had allocated stays in the instance (wasm memory never shrinks), so past a budget the
        // instance is retired: new connections get a fresh one, the old one goes when its last connection ends
        if (e instanceof TinPanic && !/out of memory/.test(e.message)) {
          hub.fail(h, 'server error')
          mine.panics++
          const inst = await mine.instance.catch(() => undefined)
          if (mine.panics >= WS_PANIC_BUDGET) retire(mine, found.route.path, `${mine.panics} handler panics`)
          else if (inst && inst.memoryBytes() - mine.base > WS_MEMORY_BUDGET) retire(mine, found.route.path, `growing ${((inst.memoryBytes() - mine.base) / 1048576).toFixed(0)} MiB`)
          return
        }
        // out of memory or a broken instance: every connection on it ends
        if (wsInstance === mine) wsInstance = undefined
        hub.failAll('server error', mine.gen)
      } finally {
        // a retired instance whose last connection ended is let go (its memory with it). V8 counts wasm memory as
        // little GC pressure, so retired memories pile up between collections: ask for one (Node, src/serve-node.ts)
        let freed = false
        for (let i = draining.length - 1; i >= 0; i--) if (!hub.countGen(draining[i].gen)) (draining.splice(i, 1), (freed = true))
        if (freed || (wsInstance !== mine && !hub.countGen(mine.gen))) collectSoon()
      }
    })()
  }
  let collectAt = 0
  const collectSoon = () => {
    const gc = (globalThis as { __tinGc?: () => void }).__tinGc
    if (!gc || collectAt) return
    collectAt = 1
    setTimeout(() => ((collectAt = 0), gc()), 200)
  }
  /** Stop giving new connections to an instance; at most WS_DRAINING old ones live on (the oldest is closed: 1012). */
  const draining: WsInstanceSlot[] = []
  const retire = (slot: WsInstanceSlot, path: string, why: string) => {
    if (wsInstance === slot) wsInstance = undefined
    if (draining.includes(slot)) return
    log(`ws ${path}: instance retired after ${why}; new connections get a fresh one`)
    for (let i = draining.length - 1; i >= 0; i--) if (!hub.countGen(draining[i].gen)) draining.splice(i, 1)
    if (!hub.countGen(slot.gen)) return
    draining.push(slot)
    while (draining.length > WS_DRAINING) {
      // the one that panicked most goes first (it is the likeliest to hold whoever makes the handlers panic)
      const worst = draining.reduce((a, b) => (b.panics > a.panics ? b : a))
      draining.splice(draining.indexOf(worst), 1)
      log(`ws: closing ${hub.countGen(worst.gen)} connection(s) of a retired instance with ${worst.panics} panics (1012 service restart)`)
      hub.failAll('service restart', worst.gen, 1012)
    }
  }


  const socket = (conn: TinSocket, req: Request, platformEnv?: Record<string, unknown>) => {
    const found = wsRouteOf(new URL(req.url).pathname)
    if (found) return handlerSocket(conn, req, found, platformEnv)
    const agent = socketAgent(new URL(req.url).pathname)
    const send = (data: unknown) => {
      try {
        conn.send(JSON.stringify(data))
      } catch {}
    }
    if (!agent) return send({ type: 'error', message: 'no agent at this path' }), conn.close(1008, 'no agent at this path')
    const env = envOf(platformEnv)
    noteApprovals(env)
    if (agent.voice) return voiceSocket(conn, req, agent.name, env, send)
    const left = new AbortController()
    let closed = false
    let busy: Promise<unknown> = Promise.resolve()
    // one instance per socket: the agent remembers the conversation until the socket closes
    let instance: Promise<Instance> | undefined
    // guarded calls are asked about on this socket; the prompt's clock stands still while a question waits
    const questions = socketQuestions(send, new URL(req.url).pathname)
    let clock: RunClock | undefined
    let held: RunClock | undefined
    const asks: Asks = { channel: questions.channel, waiting: (on) => (on ? (held = clock)?.hold() : (held?.release(), (held = undefined))) }
    conn.onclose = () => {
      closed = true
      left.abort()
      instance?.then((i) => i.stop(), () => {})
    }
    conn.onmessage = (raw) => {
      // an answer to a question is taken at once: the prompt that asked it is still running
      if (typeof raw === 'string' && raw.trimStart().startsWith('{')) {
        let m: any
        try {
          m = JSON.parse(raw)
        } catch {}
        if (m && typeof m === 'object' && !Array.isArray(m) && m.type === 'approve') return answerOn(questions, m, send)
      }
      busy = busy.then(async () => {
        if (closed) return
        if (typeof raw !== 'string') return send({ type: 'error', message: `${agent.name} is a text agent: send text messages` })
        const data = raw
        let prompt = data
        if (data.trimStart().startsWith('{')) {
          try {
            const m = JSON.parse(data)
            // {"prompt": "..."} or {"type": "prompt", "text": "..."}
            const p = typeof m?.prompt === 'string' ? m.prompt : m?.type === 'prompt' && typeof m?.text === 'string' ? m.text : undefined
            if (p === undefined) return send({ type: 'error', message: 'send {"prompt": "..."} or plain text' })
            prompt = p
          } catch {
            return send({ type: 'error', message: 'that message is not valid JSON: send {"prompt": "..."} or plain text' })
          }
        }
        if (!prompt.trim()) return send({ type: 'error', message: 'the prompt is empty' })
        if (prompt.length > limits.maxBodyBytes) return send({ type: 'error', message: `the prompt is over ${limits.maxBodyBytes} bytes` })
        inFlight++
        try {
          instance ??= fresh(env, (e) => {
            const { agent: _agent, ...data } = e
            if (!closed) send(data)
          }, undefined, undefined, asks)
          const mine = await instance
          clock = new RunClock(limits.requestTimeoutMs)
          const r = await bounded(mine, () => mine.askAgent(agent.name, prompt), left.signal, clock)
          send({ type: 'done', ...r })
        } catch (e) {
          send({ type: 'error', message: errorText(e) })
          instance = undefined // a panic or timeout throws the instance away, as for a request
        } finally {
          inFlight--
        }
      })
    }
  }

  return {
    meta,
    server,
    socket,
    wants: (req) => (req.headers.get('upgrade') ?? '').toLowerCase() === 'websocket' && (!!wsRouteOf(new URL(req.url).pathname) || !!socketAgent(new URL(req.url).pathname)),
    wsRoute: (req) => wsRouteOf(new URL(req.url).pathname)?.route,
    // a voice socket reads a picture of up to twice maxImageBytes as base64 JSON, so one a little too big is refused
    // with an error and the call goes on; past that the platform closes the socket (1009)
    messageLimit: (req) => {
      const path = new URL(req.url).pathname
      const found = wsRouteOf(path)
      if (found) return found.route.maxMessage
      return socketAgent(path)?.voice ? Math.ceil((limits.maxImageBytes * 8) / 3) + 65536 : undefined
    },
    wsHub: () => hub,
    wsFull: () => hub.size() >= limits.maxSockets,
    inFlight: () => inFlight,
    async fetch(req, platformEnv, ctx) {
      if (inFlight >= limits.maxConcurrent) return problem(503, `busy: ${inFlight} requests in flight`, { 'retry-after': '1' })
      inFlight++
      const started = Date.now()
      const env = envOf(platformEnv)
      noteApprovals(env)
      const t = telemetryFor(env)
      addSecrets(platformEnv)
      const url = new URL(req.url)
      let span: Span | undefined
      if (t) {
        const agentPath = /^\/agents\/[A-Za-z_][A-Za-z0-9_.]*$|^\/mcp$|^\/healthz$/.test(url.pathname) ? url.pathname : undefined
        const parent = parseTraceparent(req.headers.get('traceparent'), req.headers.get('tracestate'))
        const st = server.telemetry
        span = t.tracer.start(agentPath ? `${req.method} ${agentPath}` : req.method, {
          kind: SpanKind.SERVER,
          parent,
          // telemetry.sample keeps that share of new traces; a caller's sampled flag always wins
          sampled: !parent && st?.sample !== undefined ? Math.random() < st.sample : undefined,
          attrs: {
            ...st?.attributes,
            'http.request.method': req.method,
            'url.path': url.pathname,
            'url.scheme': url.protocol.replace(':', ''),
            'server.address': url.hostname,
            ...(agentPath ? { 'http.route': agentPath } : {}),
            ...(req.headers.get('user-agent') ? { 'user_agent.original': req.headers.get('user-agent')! } : {}),
          },
        })
        requestSpans.set(env, span)
      }
      let res: Response
      try {
        res = await dispatch(req, env)
      } catch (e) {
        // 499: nobody reads it; the log and the span say the client left
        res = problem(e instanceof Timeout ? 504 : e instanceof Gone ? 499 : 500, errorText(e))
        log(`${req.method} ${url.pathname} failed: ${errorText(e)}`)
        span?.event('exception', { 'exception.type': e instanceof Abandoned ? e.constructor.name : (e as any)?.name ?? 'Error', 'exception.message': errorText(e) })
      } finally {
        inFlight--
      }
      if (req.method === 'HEAD') res = new Response(null, { status: res.status, headers: res.headers })
      log(`${req.method} ${url.pathname} ${res.status} ${Date.now() - started}ms`)
      if (span) {
        span.set('http.response.status_code', res.status)
        // HTTP semconv: a server span is an error for 5xx only
        if (res.status >= 500) {
          span.set('error.type', String(res.status))
          span.status = { code: 2 }
        }
        // an SSE body is still streaming: end the span when it is done, not when headers go out
        const isStream = (res.headers.get('content-type') ?? '').startsWith('text/event-stream') && res.body
        if (isStream) {
          let end!: () => void
          const done = new Promise<void>((r) => (end = r)).then(() => (span!.finish(), t!.flush()))
          ctx?.waitUntil?.(done)
          const body = res.body!.pipeThrough(new TransformStream({ flush: () => end(), cancel: () => (span!.set('tin.stream.cancelled', true), end()) } as Transformer))
          res = new Response(body, { status: res.status, headers: res.headers })
        } else {
          span.finish()
          ctx?.waitUntil?.(t!.flush())
        }
      }
      return res
    },
  }
}

/** A client's {"type":"approve"} answer on a socket: it settles its question, or gets an error event (with its id). */
function answerOn(questions: ReturnType<typeof socketQuestions>, m: Record<string, unknown>, send: (d: unknown) => void) {
  const wrong = questions.answer(m)
  if (wrong) send({ type: 'error', message: wrong, ...(typeof m.id === 'string' || typeof m.id === 'number' ? { id: m.id } : {}) })
}

/**
 * A run's time limit, which can stand still: while a question waits for a person (bounded by approveTimeoutMs instead).
 * `hold` and `release` pair up; the time left is kept across a hold.
 */
class RunClock {
  private left: number
  private since = 0
  private timer: ReturnType<typeof setTimeout> | undefined
  private fire: (() => void) | undefined
  private held = 0
  constructor(ms: number) {
    this.left = ms
  }
  start(fire: () => void) {
    this.fire = fire
    if (!this.held) this.run()
  }
  private run() {
    this.since = Date.now()
    this.timer = setTimeout(() => this.fire?.(), Math.max(0, this.left))
  }
  hold() {
    if (this.held++ || !this.timer) return
    clearTimeout(this.timer)
    this.timer = undefined
    this.left -= Date.now() - this.since
  }
  release() {
    if (this.held === 0 || --this.held || !this.fire) return
    this.run()
  }
  stop() {
    clearTimeout(this.timer)
    this.timer = undefined
    this.fire = undefined
  }
}

/** A run nobody waits for any more: its instance was stopped. */
class Abandoned extends Error {}
class Timeout extends Abandoned {}
class Gone extends Abandoned {}

function errorText(e: unknown): string {
  return e instanceof TinPanic ? `panic: ${e.message}` : describeError(e)
}

/**
 * Pictures a voice socket takes: what the models that see take (openai-realtime: PNG, JPEG, WebP, probed live; gemini-live:
 * the Gemini API's PNG, JPEG, WebP). Not GIF: OpenAI's realtime API refuses it with an error that ends the call.
 */
export const PICTURE_TYPES = ['image/png', 'image/jpeg', 'image/webp']
const KIND_NAMES: Record<string, string> = { 'image/png': 'PNG', 'image/jpeg': 'JPEG', 'image/webp': 'WebP', 'image/gif': 'GIF' }

/** What a picture's first bytes say it is. */
function sniffPicture(b: Uint8Array): string | undefined {
  const at = (i: number, s: string) => [...s].every((c, k) => b[i + k] === c.charCodeAt(0))
  if (b[0] === 0x89 && at(1, 'PNG')) return 'image/png'
  if (b[0] === 0xff && b[1] === 0xd8 && b[2] === 0xff) return 'image/jpeg'
  if (at(0, 'RIFF') && at(8, 'WEBP')) return 'image/webp'
  if (at(0, 'GIF8')) return 'image/gif'
  return undefined
}

/** A size as a person reads it: 4 MiB, 146.5 KiB, 69 bytes. */
const size = (n: number) => (n >= 1 << 20 ? `${+(n / 1048576).toFixed(1)} MiB` : n >= 1024 ? `${+(n / 1024).toFixed(1)} KiB` : `${n} bytes`)

/**
 * A voice socket's picture message ({"type":"image"}) checked: its type, its bytes as standard base64 and how many there
 * are; or, as a string, the error the client gets. `data` + `mediaType`, or a data: `url` (what canvas.toDataURL
 * gives); a URL of any other scheme is refused, never fetched. The first bytes must be the type it claims: a model that
 * is sent something else fails the whole call, or answers about nothing.
 */
export function readPicture(m: Record<string, unknown>, maxBytes: number): { mediaType: string; data: string; bytes: number } | string {
  const takes = 'image/png, image/jpeg or image/webp'
  let mediaType = m.mediaType
  let data = m.data
  if (m.url !== undefined) {
    if (data !== undefined) return 'send the picture as "data" (with "mediaType") or as a data: "url", not both'
    if (typeof m.url !== 'string') return '"url" must be a string: a data: URL such as data:image/png;base64,…'
    const u = /^data:([^,;]*)((?:;[^,;]*)*),/i.exec(m.url)
    if (!u) {
      const scheme = /^([a-z][a-z0-9+.-]*):/i.exec(m.url)?.[1]
      return `"url" must be a data: URL (data:image/png;base64,…), not ${scheme ? `a ${scheme}: address` : 'an address'}: the server never fetches a picture; fetch it in the client and send its bytes`
    }
    if (!/;base64$/i.test(u[2])) return 'the data: URL must hold base64 (data:image/png;base64,…)'
    if (mediaType !== undefined && (typeof mediaType !== 'string' || mediaType.trim().toLowerCase() !== u[1].toLowerCase())) return `"mediaType" says ${String(mediaType)} and the data: URL says ${u[1] || 'nothing'}: send one of them`
    mediaType = u[1] || undefined
    data = m.url.slice(u[0].length)
  }
  if (typeof data !== 'string') return data === undefined ? 'an image needs "data": the picture\'s bytes in base64 (or a data: "url")' : '"data" must be a string: the picture\'s bytes in base64'
  // line breaks and the URL-safe alphabet are taken; the model gets standard base64 with padding
  const bare = data.replace(/\s+/g, '').replace(/-/g, '+').replace(/_/g, '/').replace(/={1,2}$/, '')
  if (!/^[A-Za-z0-9+/]*$/.test(bare) || bare.length % 4 === 1) return '"data" is not base64 (A–Z, a–z, 0–9, + and /, = padding)'
  const bytes = Math.floor((bare.length * 3) / 4)
  if (!bytes) return 'the picture is empty'
  if (bytes > maxBytes) return `the picture is ${size(bytes)}; a voice socket takes pictures up to ${size(maxBytes)}: send a smaller one (scale it down, or as a JPEG)`
  const head = Uint8Array.from(atob(bare.slice(0, 16)), (c) => c.charCodeAt(0))
  const kind = sniffPicture(head)
  if (mediaType === undefined) return `an image needs "mediaType" (${takes})${kind && PICTURE_TYPES.includes(kind) ? `: these bytes are a ${KIND_NAMES[kind]}, so "mediaType":"${kind}"` : ''}`
  if (typeof mediaType !== 'string') return '"mediaType" must be a string such as "image/png"'
  const mt = mediaType.trim().toLowerCase()
  if (!PICTURE_TYPES.includes(mt)) return `a voice socket takes ${takes} pictures, not ${mediaType}${mt === 'image/jpg' ? ' (the type is image/jpeg)' : mt === 'image/gif' ? ' (send a frame of it as a PNG)' : ''}`
  if (kind !== mt) {
    if (!kind) return `these bytes are not a ${KIND_NAMES[mt]} picture (they start ${[...head.slice(0, 4)].map((x) => x.toString(16).padStart(2, '0')).join(' ')}): send the picture file's bytes`
    return `these bytes are a ${KIND_NAMES[kind]} picture, not ${mt}: ${PICTURE_TYPES.includes(kind) ? `send "mediaType":"${kind}"` : `a voice socket takes ${takes}`}`
  }
  return { mediaType: mt, data: bare + '='.repeat((4 - (bare.length % 4)) % 4), bytes }
}
