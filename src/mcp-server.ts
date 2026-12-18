// The MCP (Model Context Protocol) server side, both eras of the protocol, for every transport: `tin mcp` (stdio,
// src/mcp.ts serveMcp) and POST /mcp of `tin serve` (src/serve.ts, through mcpHttp below). Browser-safe: no Node
// built-ins (serve.ts also runs on Workers).
//
// Eras (https://modelcontextprotocol.io/specification/2026-07-28):
// - modern (2026-07-28): stateless. Every request names its version and the client's capabilities in params._meta;
//   server/discover says what the server offers; a call that needs the person answers `input_required` with
//   inputRequests and an opaque requestState, and the client retries with a new id, inputResponses and that state (MRTR).
// - legacy (2025-11-25 and earlier): initialize first; its version and capabilities hold for the connection (stdio) or
//   the Mcp-Session-Id (HTTP); the server asks the client with JSON-RPC requests of its own (elicitation/create).
// A request is modern when its _meta carries io.modelcontextprotocol/protocolVersion; anything else is legacy (a legacy
// request before initialize is answered too, with no client capabilities, as tin always did).
//
// Decisions:
// - Approval of a guarded tool is asked by elicitation (askByElicitation): a form with one boolean, `allow`, whose message
//   names the tool and its decoded input. Only accept with allow = true approves. Decline, cancel, a timeout, a client
//   that did not declare elicitation: not approved (the caller then says what it always said).
// - A paused modern call (input_required) stays here, keyed by a random requestState, for pausedTtlMs: the running call
//   itself (its instance, its task), so the retry resumes exactly where it waited. An unknown or expired requestState is
//   an error (-32602): the call is never run a second time behind the client's back. When the time is up the call is
//   stopped.
// - Cancellation (notifications/cancelled; on HTTP the client closing the stream) stops the call (McpCall.signal), and
//   the cancelled request gets no answer.
// - Progress: a request with _meta.progressToken gets notifications/progress for each step the call reports
//   (McpCall.progress: an agent's turns and tool calls, the lines of tin run --trace).
// - Lists are paged (pageSize, default 100) with an opaque cursor. Modern lists and discover carry ttlMs and cacheScope:
//   ttlMs 0 when the lists can change while serving (tin serve reloads), an hour when they cannot (tin mcp).
// - subscriptions/listen (modern): toolsListChanged (and the prompt and resource kinds, when there are any) is honoured
//   when the lists can change; the server's first message is notifications/subscriptions/acknowledged.
// - Tool annotations come from the capability analysis (toolAnnotations): the rule is written there.
// - Resources, prompts and completion are answered through the provider's optional interfaces; no Tin syntax declares
//   them yet, so the servers tin runs offer none.

import { shownText } from './approve-policy.ts'

/** The versions answered: modern first, then the legacy (initialize) era, newest first. */
export const MODERN_VERSIONS = ['2026-07-28']
export const LEGACY_VERSIONS = ['2025-11-25', '2025-06-18', '2025-03-26', '2024-11-05']
export const PROTOCOL_VERSIONS = [...MODERN_VERSIONS, ...LEGACY_VERSIONS]

/** The _meta keys of the modern era. */
export const META = {
  version: 'io.modelcontextprotocol/protocolVersion',
  capabilities: 'io.modelcontextprotocol/clientCapabilities',
  client: 'io.modelcontextprotocol/clientInfo',
  logLevel: 'io.modelcontextprotocol/logLevel',
  server: 'io.modelcontextprotocol/serverInfo',
  subscription: 'io.modelcontextprotocol/subscriptionId',
} as const

export const CODE = { parse: -32700, invalid: -32600, method: -32601, params: -32602, internal: -32603, header: -32020, capability: -32021, version: -32022 } as const

export interface Rpc {
  jsonrpc: '2.0'
  id?: number | string | null
  method?: string
  params?: any
  result?: any
  error?: { code: number; message: string; data?: unknown }
}

export interface ToolAnnotations {
  title?: string
  readOnlyHint?: boolean
  destructiveHint?: boolean
  idempotentHint?: boolean
  openWorldHint?: boolean
}

export interface McpToolDef {
  name: string
  title?: string
  description?: string
  inputSchema: Record<string, unknown>
  outputSchema?: Record<string, unknown>
  annotations?: ToolAnnotations
}

export type ContentBlock =
  | { type: 'text'; text: string }
  | { type: 'image' | 'audio'; data: string; mimeType: string }
  | { type: 'resource_link'; uri: string; name: string; title?: string; description?: string; mimeType?: string }
  | { type: 'resource'; resource: McpResourceContents }

export interface McpCallResult {
  content: ContentBlock[]
  isError?: boolean
  structuredContent?: unknown
}

export interface ElicitForm {
  mode?: 'form'
  message: string
  requestedSchema: { type: 'object'; properties: Record<string, unknown>; required?: string[] }
}
export interface ElicitResult {
  action: 'accept' | 'decline' | 'cancel'
  content?: Record<string, unknown>
}

/** What a running call knows about the request it serves, and how it reaches the client. */
export interface McpCall {
  era: 'modern' | 'legacy'
  version: string
  /** What the client declared it can do (modern: this request's _meta; legacy: initialize). */
  capabilities: Record<string, any>
  /** Aborted when the client cancels the call (or its paused state expires): stop the work. */
  signal: AbortSignal
  /** One step of progress, sent when the request asked for it (_meta.progressToken). */
  progress(message: string): void
  /** Ask the person behind the client (elicitation/create, form mode); absent when the client cannot. `signal`: the
   *  question is withdrawn (a cancel). */
  elicit?: (form: ElicitForm, signal?: AbortSignal) => Promise<ElicitResult>
  /** What the transport attached to the request that started the call (src/serve.ts: the request's environment). */
  context?: unknown
}

export interface McpResource {
  uri: string
  name: string
  title?: string
  description?: string
  mimeType?: string
  size?: number
  annotations?: Record<string, unknown>
}
export interface McpResourceTemplate {
  uriTemplate: string
  name: string
  title?: string
  description?: string
  mimeType?: string
}
export interface McpResourceContents {
  uri: string
  mimeType?: string
  text?: string
  blob?: string
}
export interface McpPrompt {
  name: string
  title?: string
  description?: string
  arguments?: { name: string; title?: string; description?: string; required?: boolean }[]
}
export interface McpPromptResult {
  description?: string
  messages: { role: 'user' | 'assistant'; content: ContentBlock }[]
}

/** What a server offers. Tools always; resources, prompts and completion when a later language surface declares them. */
export interface McpProvider {
  info: { name: string; version: string }
  instructions?: string
  /** The lists may change while serving (tin serve reloads the program): listChanged, listen. */
  changes?: boolean
  tools(): McpToolDef[]
  callTool(name: string, args: unknown, call: McpCall): Promise<McpCallResult>
  resources?: {
    list(): McpResource[]
    templates?(): McpResourceTemplate[]
    /** The contents, or undefined when there is no such resource. */
    read(uri: string, call: McpCall): Promise<McpResourceContents[] | undefined>
    subscribe?: boolean
  }
  prompts?: {
    list(): McpPrompt[]
    /** The prompt's messages, or undefined when there is no such prompt. */
    get(name: string, args: Record<string, string>, call: McpCall): Promise<McpPromptResult | undefined>
  }
  complete?(ref: { type: string; name?: string; uri?: string }, argument: { name: string; value: string }, context: Record<string, string>): Promise<{ values: string[]; total?: number; hasMore?: boolean }>
}

/** Where one request's messages go: its notifications, then its answer. */
export interface McpOut {
  send(msg: Rpc): void
  /** Aborted when the request's stream is gone (an HTTP client that closed it): the request is cancelled. */
  signal: AbortSignal
  /** The channel can carry a request to the client (legacy: stdio, or this POST's event stream). */
  canAsk?: boolean
  /** Handed to the call as McpCall.context. */
  context?: unknown
}

/** A legacy client's state (one per stdio connection, or per Mcp-Session-Id); modern requests carry their own. */
export interface McpSession {
  version?: string
  capabilities: Record<string, any>
  clientInfo?: unknown
  /** Requests being answered, by id (for notifications/cancelled). */
  inflight: Map<string, { cancel(): void }>
}

export interface McpServerOptions {
  /** Entries per page of a list (default 100). */
  pageSize?: number
  /** How long a legacy client has to answer the server's question (default 5 minutes). */
  askTimeoutMs?: number
  /** How long a paused modern call waits for its retry (default 5 minutes). */
  pausedTtlMs?: number
}

// ── tool annotations from capabilities ───────────────────────────────────

/** Capabilities that read or compute and change nothing outside the program (asking a model included: what its tools
 *  can do is in the tool's reach, so it is in the list too). */
const READS = new Set(['output', 'input', 'env', 'clock', 'random', 'fs.read', 'spawn', 'model', 'mic'])
/** Capabilities that change the machine or the world: a tool that reaches one may be destructive. */
const WRITES = new Set(['fs.write', 'db', 'proc', 'js', 'tools', 'robot.move', 'mesh', 'mesh.serve', 'net.connect', 'net.listen', 'speaker', 'exit'])
/** Capabilities that reach things outside this machine: other servers, a model, outside code, other devices. */
const OPEN = new Set(['net.fetch', 'net.connect', 'model', 'js', 'tools', 'mesh', 'code'])
/** What a provably pure tool may still reach (printing changes nothing it is called on; spawn is only concurrency). */
const PURE = new Set(['output', 'spawn'])

/**
 * The hints of a tool from what it can reach (src/caps.ts toolCapabilities: every capability of everything the tool can
 * run, guarded tools it can reach through an agent included, since a person may approve them). `guarded`: the tool is a
 * guarded tool fn or can reach one (a guarded tool is one whose author wants a person to say yes: taken as destructive).
 * - readOnlyHint: not guarded, and every capability only reads (output, input, env, clock, random, fs.read, spawn,
 *   model, mic);
 * - destructiveHint (said only when readOnlyHint is false): guarded, or it reaches a capability that writes (fs.write,
 *   db, proc, js, tools, robot.move, mesh, mesh.serve, net.connect, net.listen, speaker, exit). net.fetch alone is
 *   neither read-only nor destructive;
 * - idempotentHint: only when provably pure (nothing but output and spawn, not guarded);
 * - openWorldHint: it reaches net.fetch, net.connect, a model, an extern fn (js, tools), the mesh, or code run by the
 *   model's API; else false.
 */
export function toolAnnotations(caps: string[], guarded: boolean): ToolAnnotations {
  const readOnly = !guarded && caps.every((c) => READS.has(c))
  const out: ToolAnnotations = { readOnlyHint: readOnly }
  if (!readOnly) out.destructiveHint = guarded || caps.some((c) => WRITES.has(c))
  if (!guarded && caps.every((c) => PURE.has(c))) out.idempotentHint = true
  out.openWorldHint = caps.some((c) => OPEN.has(c))
  return out
}

/** A display title from a tool's doc: its first sentence, when that is short enough to read as one (at most 60
 *  characters); else none, and clients show the name. compiler/mcp.tin mcpTitle says the same. */
export function toolTitle(description: string | undefined): string | undefined {
  if (!description) return undefined
  let s = description.split('\n')[0]
  const stop = s.indexOf('. ')
  if (stop >= 0) s = s.slice(0, stop)
  s = s.trim().replace(/\.$/, '').trim()
  return s && [...s].length <= 60 ? s : undefined
}

// ── asking the person ─────────────────────────────────────────────────────

/** The client said it can show a form (elicitation: {} is form). */
export function canElicit(capabilities: Record<string, any> | undefined): boolean {
  const e = capabilities?.elicitation
  return !!e && typeof e === 'object' && (Object.keys(e).length === 0 || (!!e.form && typeof e.form === 'object'))
}

/** The yes/no form that asks whether a guarded tool may run. */
export function approvalForm(tool: string, input: unknown): ElicitForm {
  return {
    message: `allow ${tool}(${shownText(JSON.stringify(input) ?? '')})?`,
    requestedSchema: { type: 'object', properties: { allow: { type: 'boolean', title: `Allow ${tool}`, description: `Run ${tool} with this input` } }, required: ['allow'] },
  }
}

/**
 * Ask the person behind an MCP client whether guarded `tool` may run with `input`: true only when they accept and say
 * yes. False, without asking, when there is no call or its client cannot show a form; false when `signal` aborts (the
 * question is withdrawn). The approval paths call it with the McpCall they were handed (RuntimeOptions.approve's
 * context.via): tin mcp's (src/cli.ts) and a server's mcp channel (src/serve.ts, src/serve-approve.ts).
 */
export async function askByElicitation(call: McpCall | undefined, tool: string, input: unknown, signal?: AbortSignal): Promise<boolean> {
  if (!call?.elicit || !canElicit(call.capabilities) || signal?.aborted) return false
  try {
    const r = await call.elicit(approvalForm(tool, input), signal)
    return r?.action === 'accept' && r.content?.allow === true
  } catch {
    return false
  }
}

// ── RFC 6570 templates (level 1 and reserved expansion) for resources ──────

/** The values that make `template` expand to `uri` ({name} matches no '/', {+name} anything), or undefined. */
export function matchUriTemplate(template: string, uri: string): Record<string, string> | undefined {
  const names: string[] = []
  const pattern = template.replace(/[.*+?^${}()|[\]\\]/g, (c) => '\\' + c).replace(/\\\{(\\\+)?([A-Za-z0-9_]+)\\\}/g, (_, plus, name) => {
    names.push(name)
    return plus ? '(.+?)' : '([^/?#]+)'
  })
  const m = new RegExp(`^${pattern}$`).exec(uri)
  if (!m) return undefined
  const out: Record<string, string> = {}
  names.forEach((n, i) => {
    try {
      out[n] = decodeURIComponent(m[i + 1])
    } catch {
      out[n] = m[i + 1]
    }
  })
  return out
}

/** `template` with its variables filled ({name} percent-encoded, {+name} with reserved characters kept). */
export function expandUriTemplate(template: string, values: Record<string, string>): string {
  return template.replace(/\{(\+)?([A-Za-z0-9_]+)\}/g, (_, plus, name) => {
    const v = values[name] ?? ''
    return plus ? encodeURI(v) : encodeURIComponent(v)
  })
}

// ── the server ────────────────────────────────────────────────────────────

const ok = (id: Rpc['id'], result: unknown): Rpc => ({ jsonrpc: '2.0', id, result })
const err = (id: Rpc['id'], code: number, message: string, data?: unknown): Rpc => ({ jsonrpc: '2.0', id: id ?? null, error: { code, message, ...(data !== undefined ? { data } : {}) } })
const idKey = (id: unknown) => JSON.stringify(id)
const randomToken = () => {
  const b = new Uint8Array(16)
  globalThis.crypto.getRandomValues(b)
  return [...b].map((x) => x.toString(16).padStart(2, '0')).join('')
}
const isObject = (v: unknown): v is Record<string, any> => !!v && typeof v === 'object' && !Array.isArray(v)

/**
 * What is wrong with a message's JSON-RPC shape, as the error to answer it with; undefined when nothing is. JSON-RPC 2.0
 * and MCP: one object, jsonrpc "2.0"; a request's method a string and its id a string or an integer (never null); a
 * message without a method is a response, with result or error. The error carries the id when it is one, else null.
 * (compiler/mcp.tin and src/wasi-endpoints.ts __tin_mcp_shape say the same.)
 */
export function shapeError(msg: unknown): Rpc | undefined {
  if (!isObject(msg)) return err(null, CODE.invalid, 'not a JSON-RPC message: send one JSON object per message (batches are not supported)')
  const good = typeof msg.id === 'string' || (typeof msg.id === 'number' && Number.isInteger(msg.id))
  const id = good ? msg.id : null
  if (msg.jsonrpc !== '2.0') return err(id, CODE.invalid, 'jsonrpc must be "2.0"')
  if ('method' in msg) {
    if (typeof msg.method !== 'string') return err(id, CODE.invalid, 'method must be a string')
    if ('id' in msg && !good) return err(null, CODE.invalid, 'id must be a string or an integer')
    return undefined
  }
  if ('result' in msg || 'error' in msg) return undefined
  return err(id, CODE.invalid, 'a request needs a method; a response needs result or error')
}

/** One request being served: a tool call, a resource read or a prompt; a modern one may pause for the person. */
class Run {
  readonly ctl = new AbortController()
  readonly questions = new Map<string, { method: string; params: unknown; answer: (r: unknown) => void }>()
  promise!: Promise<any>
  out?: McpOut
  token?: string | number
  count = 0
  state?: string
  timer?: ReturnType<typeof setTimeout>
  private asked = 0
  private woke?: () => void
  readonly method: string
  readonly target: string
  constructor(method: string, target: string) {
    this.method = method
    this.target = target
  }
  /** A question for the client (modern: answered by the retry's inputResponses). Withdrawn (a cancel) when `signal`
   *  aborts: a retry no longer carries it. */
  ask(method: string, params: unknown, signal?: AbortSignal): Promise<any> {
    const key = `ask-${++this.asked}`
    return new Promise((resolve) => {
      const answer = (r: unknown) => (this.questions.delete(key), signal?.removeEventListener('abort', gone), resolve(r))
      const gone = () => answer({ action: 'cancel' })
      if (signal?.aborted) return gone()
      signal?.addEventListener('abort', gone, { once: true })
      this.questions.set(key, { method, params, answer })
      this.woke?.()
    })
  }
  /** Resolves when a question is waiting for its answer. */
  waiting(): Promise<void> {
    if (this.questions.size) return Promise.resolve()
    return new Promise((resolve) => (this.woke = () => ((this.woke = undefined), resolve())))
  }
  progress(message: string) {
    if (!this.out || this.token === undefined || this.out.signal.aborted) return
    this.out.send({ jsonrpc: '2.0', method: 'notifications/progress', params: { progressToken: this.token, progress: ++this.count, message } })
  }
}

interface Listen {
  id: Rpc['id']
  out: McpOut
  honored: { toolsListChanged?: boolean; promptsListChanged?: boolean; resourcesListChanged?: boolean; resourceSubscriptions?: string[] }
  end(closing: boolean): void
}

interface RequestCtx {
  id: Rpc['id']
  era: 'modern' | 'legacy'
  version: string
  caps: Record<string, any>
  token?: string | number
  out: McpOut
  s: McpSession
}

export class McpServer {
  provider: McpProvider
  private readonly pageSize: number
  private readonly askTimeoutMs: number
  private readonly pausedTtlMs: number
  private readonly paused = new Map<string, Run>()
  private readonly listens = new Set<Listen>()
  private readonly asking = new Map<string, { resolve: (v: any) => void; reject: (e: Error) => void }>()
  private ended = false

  constructor(provider: McpProvider, opts: McpServerOptions = {}) {
    this.provider = provider
    this.pageSize = opts.pageSize ?? 100
    this.askTimeoutMs = opts.askTimeoutMs ?? 300_000
    this.pausedTtlMs = opts.pausedTtlMs ?? 300_000
  }

  /** Serve another provider from now on (tin serve reloaded the program); listens hear what changed. Calls already
   *  running, or paused, finish on the provider they started on. */
  replace(provider: McpProvider): this {
    const before = JSON.stringify(this.provider.tools())
    this.provider = provider
    if (JSON.stringify(provider.tools()) !== before) this.changed('tools')
    if (provider.prompts) this.changed('prompts')
    if (provider.resources) this.changed('resources')
    return this
  }

  session(): McpSession {
    return { capabilities: {}, inflight: new Map() }
  }

  private get serverInfo() {
    return { [META.server]: { name: this.provider.info.name, version: this.provider.info.version } }
  }

  private get ttl() {
    return { ttlMs: this.provider.changes ? 0 : 3_600_000, cacheScope: 'public' as const }
  }

  capabilities(era: 'modern' | 'legacy'): Record<string, unknown> {
    const p = this.provider
    const changes = era === 'modern' && !!p.changes
    return {
      tools: { listChanged: changes },
      ...(p.resources ? { resources: { listChanged: changes, subscribe: era === 'modern' && !!p.resources.subscribe } } : {}),
      ...(p.prompts ? { prompts: { listChanged: changes } } : {}),
      ...(p.complete ? { completions: {} } : {}),
    }
  }

  /** The error a request gets before it is served (wrong version, no capabilities), or undefined. */
  invalid(msg: Rpc): Rpc | undefined {
    const meta = msg.params?._meta
    if (!isObject(meta) || meta[META.version] === undefined) return undefined
    const v = meta[META.version]
    if (!MODERN_VERSIONS.includes(v)) return err(msg.id, CODE.version, 'Unsupported protocol version', { supported: PROTOCOL_VERSIONS, requested: v })
    if (!isObject(meta[META.capabilities])) return err(msg.id, CODE.params, `params._meta needs ${META.capabilities} (an object; {} when the client offers nothing)`)
    return undefined
  }

  /** A response from the client to a question of ours (legacy). True when it was one. */
  answer(msg: Rpc): boolean {
    const w = typeof msg?.id === 'string' ? this.asking.get(msg.id) : undefined
    if (!w) return false
    if (msg.error) w.reject(new Error(msg.error.message))
    else w.resolve(msg.result)
    return true
  }

  /** Something listed changed (tin serve reloaded the program): every listen that asked for it hears it. */
  changed(what: 'tools' | 'prompts' | 'resources', uri?: string) {
    for (const l of this.listens) {
      const note = (method: string, extra: Record<string, unknown> = {}) => l.out.send({ jsonrpc: '2.0', method, params: { ...extra, _meta: { [META.subscription]: l.id } } })
      if (uri !== undefined) {
        if (l.honored.resourceSubscriptions?.some((u) => uri === u || uri.startsWith(u.endsWith('/') ? u : u + '/'))) note('notifications/resources/updated', { uri })
      } else if (l.honored[`${what}ListChanged` as 'toolsListChanged']) note(`notifications/${what}/list_changed`)
    }
  }

  /** The client can answer nothing more (its input ended): questions waiting are given up, new ones are not asked. */
  endQuestions() {
    this.ended = true
    for (const w of [...this.asking.values()]) w.reject(new Error('the client is gone'))
  }

  /** Stop everything: open listens end (with their answer, when `answer`: the client is still there), paused calls are
   *  stopped. */
  close(answer = true) {
    for (const l of [...this.listens]) l.end(answer)
    for (const [state, run] of this.paused) this.expire(state, run)
  }

  private expire(state: string, run: Run) {
    if (this.paused.get(state) !== run) return
    this.paused.delete(state)
    clearTimeout(run.timer)
    run.ctl.abort()
  }

  /** One message from the client. Resolves when its answer has gone out (a listen: when it ends). */
  async handle(msg: Rpc, out: McpOut, s: McpSession): Promise<void> {
    // a message of the wrong shape is answered with what is wrong (mcpHttp answers it with a 400 before it gets here)
    const shape = shapeError(msg)
    if (shape) return out.send(shape)
    if (typeof msg.method !== 'string') {
      this.answer(msg)
      return
    }
    if (msg.id === undefined || msg.id === null) {
      if (msg.method === 'notifications/cancelled') s.inflight.get(idKey(msg.params?.requestId))?.cancel()
      return // initialized, progress, roots changes: nothing to answer
    }
    const id = msg.id
    const bad = this.invalid(msg)
    if (bad) return out.send(bad)
    const meta = msg.params?._meta
    const modern = isObject(meta) && meta[META.version] !== undefined
    const p = isObject(msg.params) ? msg.params : {}
    const reply = (result: Record<string, unknown>) => out.send(ok(id, modern ? { resultType: 'complete', ...result, _meta: this.serverInfo } : result))
    const fail = (code: number, message: string, data?: unknown) => out.send(err(id, code, message, data))
    if (msg.method === 'initialize') {
      const asked = p.protocolVersion
      s.version = LEGACY_VERSIONS.includes(asked) ? asked : LEGACY_VERSIONS[0]
      s.capabilities = isObject(p.capabilities) ? p.capabilities : {}
      s.clientInfo = p.clientInfo
      return out.send(ok(id, { protocolVersion: s.version, capabilities: this.capabilities('legacy'), serverInfo: { name: this.provider.info.name, version: this.provider.info.version }, ...(this.provider.instructions ? { instructions: this.provider.instructions } : {}) }))
    }
    const ctx: RequestCtx = modern
      ? { id, era: 'modern', version: meta[META.version], caps: meta[META.capabilities], token: meta.progressToken, out, s }
      : { id, era: 'legacy', version: s.version ?? LEGACY_VERSIONS[0], caps: s.capabilities, token: isObject(meta) ? meta.progressToken : undefined, out, s }
    const pr = this.provider
    switch (msg.method) {
      case 'server/discover':
        return out.send(ok(id, { resultType: 'complete', supportedVersions: PROTOCOL_VERSIONS, capabilities: this.capabilities('modern'), ...(pr.instructions ? { instructions: pr.instructions } : {}), ...this.ttl, _meta: this.serverInfo }))
      case 'ping':
        return out.send(ok(id, {}))
      case 'tools/list':
        return this.page(p, pr.tools(), 'tools', modern, reply, fail)
      case 'tools/call': {
        const name = p.name
        const tools = pr.tools()
        // the same words as the native server (src/wasi-endpoints.ts) and tin mcp built natively (compiler/mcp.tin)
        if (typeof name !== 'string') return fail(CODE.params, `tools/call needs params.name, the name of a tool (tools: ${tools.map((t) => t.name).join(', ') || 'none'})`)
        if (!tools.some((t) => t.name === name)) return fail(CODE.params, `unknown tool: ${name} (tools: ${tools.map((t) => t.name).join(', ') || 'none'})`)
        return this.serve(ctx, p, 'tools/call', String(name), (call) => pr.callTool(name, p.arguments ?? {}, call))
      }
      case 'resources/list':
        if (!pr.resources) return fail(CODE.method, `method not found: ${msg.method} (this server has no resources)`)
        return this.page(p, pr.resources.list(), 'resources', modern, reply, fail)
      case 'resources/templates/list':
        if (!pr.resources) return fail(CODE.method, `method not found: ${msg.method} (this server has no resources)`)
        return this.page(p, pr.resources.templates?.() ?? [], 'resourceTemplates', modern, reply, fail)
      case 'resources/read': {
        const res = pr.resources
        if (!res) return fail(CODE.method, `method not found: ${msg.method} (this server has no resources)`)
        if (typeof p.uri !== 'string') return fail(CODE.params, 'resources/read needs a uri')
        return this.serve(ctx, p, 'resources/read', p.uri, async (call) => {
          const contents = await res.read(p.uri, call)
          if (contents === undefined) throw new NotFound(`no resource ${p.uri}`, { uri: p.uri })
          return modern ? { contents, ttlMs: 0, cacheScope: 'private' } : { contents }
        })
      }
      case 'prompts/list':
        if (!pr.prompts) return fail(CODE.method, `method not found: ${msg.method} (this server has no prompts)`)
        return this.page(p, pr.prompts.list(), 'prompts', modern, reply, fail)
      case 'prompts/get': {
        const prompts = pr.prompts
        if (!prompts) return fail(CODE.method, `method not found: ${msg.method} (this server has no prompts)`)
        const args = isObject(p.arguments) ? Object.fromEntries(Object.entries(p.arguments).map(([k, v]) => [k, String(v)])) : {}
        return this.serve(ctx, p, 'prompts/get', String(p.name), async (call) => {
          const r = await prompts.get(String(p.name), args, call)
          if (r === undefined) throw new NotFound(`unknown prompt: ${p.name} (prompts: ${prompts.list().map((x) => x.name).join(', ') || 'none'})`)
          return r
        })
      }
      case 'completion/complete': {
        if (!pr.complete) return fail(CODE.method, `method not found: ${msg.method} (this server offers no completion)`)
        if (!isObject(p.ref) || !isObject(p.argument)) return fail(CODE.params, 'completion/complete needs ref and argument')
        const context = isObject(p.context?.arguments) ? p.context.arguments : {}
        try {
          const c = await pr.complete(p.ref as any, { name: String(p.argument.name), value: String(p.argument.value ?? '') }, context)
          return reply({ completion: { values: c.values.slice(0, 100), ...(c.total !== undefined ? { total: c.total } : {}), hasMore: c.hasMore ?? c.values.length > 100 } })
        } catch (e) {
          return fail(CODE.params, (e as Error).message)
        }
      }
      case 'subscriptions/listen':
        if (!modern) return fail(CODE.method, 'method not found: subscriptions/listen (a modern request: _meta with the protocol version)')
        return this.listen(ctx, p)
      default:
        return fail(CODE.method, `method not found: ${msg.method}`)
    }
  }

  private page(p: Record<string, any>, items: unknown[], key: string, modern: boolean, reply: (r: Record<string, unknown>) => void, fail: (code: number, message: string) => void) {
    let at = 0
    if (p.cursor !== undefined) {
      const m = typeof p.cursor === 'string' ? /^c(\d+)$/.exec(p.cursor) : null
      if (!m || Number(m[1]) > items.length) return fail(CODE.params, `invalid cursor: ${JSON.stringify(p.cursor)} (use the nextCursor of the page before)`)
      at = Number(m[1])
    }
    const next = at + this.pageSize < items.length ? `c${at + this.pageSize}` : undefined
    reply({ [key]: items.slice(at, at + this.pageSize), ...(next ? { nextCursor: next } : {}), ...(modern ? this.ttl : {}) })
  }

  /** A call, read or prompt: started, or a paused modern one resumed with the answers in this retry. */
  private async serve(ctx: RequestCtx, p: Record<string, any>, method: string, target: string, work: (call: McpCall) => Promise<any>) {
    let run: Run
    if (ctx.era === 'modern' && p.requestState !== undefined) {
      const paused = typeof p.requestState === 'string' ? this.paused.get(p.requestState) : undefined
      if (!paused || paused.method !== method || paused.target !== target) return ctx.out.send(err(ctx.id, CODE.params, `requestState is unknown or has expired; send the ${method} again without it`))
      this.paused.delete(p.requestState)
      clearTimeout(paused.timer)
      run = paused
      if (isObject(p.inputResponses)) for (const [k, v] of Object.entries(p.inputResponses)) run.questions.get(k)?.answer(v)
    } else {
      run = new Run(method, target)
      const call: McpCall = {
        era: ctx.era,
        version: ctx.version,
        capabilities: ctx.caps,
        signal: run.ctl.signal,
        progress: (m) => run.progress(m),
        ...(ctx.out.context !== undefined ? { context: ctx.out.context } : {}),
      }
      if (canElicit(ctx.caps)) {
        if (ctx.era === 'modern') call.elicit = (form, signal) => run.ask('elicitation/create', { mode: 'form', ...form }, signal)
        else if (ctx.out.canAsk && ctx.version >= '2025-06-18') {
          const out = ctx.out
          const withMode = ctx.version >= '2025-11-25'
          call.elicit = (form, signal) => this.ask(out, 'elicitation/create', withMode ? { mode: 'form', ...form } : form, signal).catch(() => ({ action: 'cancel' as const }))
        }
      }
      // (what the call reports while it starts goes to this request)
      run.out = ctx.out
      run.token = ctx.token
      run.promise = work(call)
      run.promise.catch(() => {})
    }
    await this.drive(run, ctx)
  }

  private async drive(run: Run, ctx: RequestCtx) {
    const { out, id } = ctx
    run.out = out
    run.token = ctx.token
    const key = idKey(id)
    let stop!: () => void
    const stopped = new Promise<'stopped'>((resolve) => (stop = () => resolve('stopped')))
    const cancel = () => (run.ctl.abort(), stop())
    ctx.s.inflight.set(key, { cancel })
    if (out.signal.aborted) cancel()
    else out.signal.addEventListener('abort', cancel, { once: true })
    run.ctl.signal.addEventListener('abort', stop, { once: true })
    try {
      const r = await Promise.race([run.promise.then((v) => ({ v }), (e) => ({ e })), run.waiting().then(() => 'asked' as const), stopped])
      if (r === 'stopped' || run.ctl.signal.aborted || out.signal.aborted) return // cancelled: no answer
      const meta = ctx.era === 'modern' ? { _meta: this.serverInfo } : {}
      if (r === 'asked') {
        const state = randomToken()
        run.state = state
        this.paused.set(state, run)
        run.timer = setTimeout(() => this.expire(state, run), this.pausedTtlMs)
        ;(run.timer as { unref?: () => void }).unref?.()
        const inputRequests = Object.fromEntries([...run.questions].map(([k, q]) => [k, { method: q.method, params: q.params }]))
        return out.send(ok(id, { resultType: 'input_required', inputRequests, requestState: state, ...meta }))
      }
      if ('e' in r) {
        const e = r.e as Error
        if (e instanceof NotFound) return out.send(err(id, CODE.params, e.message, e.data))
        return out.send(err(id, CODE.internal, e?.message ?? String(e)))
      }
      out.send(ok(id, ctx.era === 'modern' ? { resultType: 'complete', ...r.v, ...meta } : r.v))
    } finally {
      run.out = undefined
      out.signal.removeEventListener('abort', cancel)
      run.ctl.signal.removeEventListener('abort', stop)
      if (ctx.s.inflight.get(key)?.cancel === cancel) ctx.s.inflight.delete(key)
    }
  }

  /** A question to a legacy client, on the channel of the request that asks; given up when `signal` aborts (the client
   *  is told: notifications/cancelled). */
  private ask(out: McpOut, method: string, params: unknown, signal?: AbortSignal): Promise<any> {
    const id = `tin-${randomToken().slice(0, 12)}`
    if (this.ended) return Promise.reject(new Error('the client is gone'))
    if (signal?.aborted) return Promise.reject(new Error('withdrawn'))
    return new Promise((resolve, reject) => {
      const done = () => {
        clearTimeout(timer)
        this.asking.delete(id)
        out.signal.removeEventListener('abort', gone)
        signal?.removeEventListener('abort', withdrawn)
      }
      const withdrawn = () => {
        done()
        out.send({ jsonrpc: '2.0', method: 'notifications/cancelled', params: { requestId: id, reason: 'the question was withdrawn' } })
        reject(new Error('withdrawn'))
      }
      signal?.addEventListener('abort', withdrawn, { once: true })
      const timer = setTimeout(() => {
        done()
        out.send({ jsonrpc: '2.0', method: 'notifications/cancelled', params: { requestId: id, reason: `no answer within ${Math.round(this.askTimeoutMs / 1000)} s` } })
        reject(new Error('timed out'))
      }, this.askTimeoutMs)
      ;(timer as { unref?: () => void }).unref?.()
      const gone = () => (done(), reject(new Error('cancelled')))
      out.signal.addEventListener('abort', gone, { once: true })
      this.asking.set(id, { resolve: (v) => (done(), resolve(v)), reject: (e) => (done(), reject(e)) })
      out.send({ jsonrpc: '2.0', id, method, params })
    })
  }

  private listen(ctx: RequestCtx, p: Record<string, any>): Promise<void> {
    const want = isObject(p.notifications) ? p.notifications : {}
    const pr = this.provider
    const honored: Listen['honored'] = {}
    if (pr.changes) {
      if (want.toolsListChanged === true) honored.toolsListChanged = true
      if (want.promptsListChanged === true && pr.prompts) honored.promptsListChanged = true
      if (want.resourcesListChanged === true && pr.resources) honored.resourcesListChanged = true
    }
    if (Array.isArray(want.resourceSubscriptions) && pr.resources?.subscribe) honored.resourceSubscriptions = want.resourceSubscriptions.filter((u: unknown): u is string => typeof u === 'string')
    const { out, id } = ctx
    out.send({ jsonrpc: '2.0', method: 'notifications/subscriptions/acknowledged', params: { _meta: { [META.subscription]: id }, notifications: honored } })
    return new Promise<void>((resolve) => {
      const key = idKey(id)
      const l: Listen = {
        id,
        out,
        honored,
        end: (closing) => {
          if (!this.listens.delete(l)) return
          out.signal.removeEventListener('abort', quit)
          if (ctx.s.inflight.get(key)?.cancel === quit) ctx.s.inflight.delete(key)
          if (closing && !out.signal.aborted) out.send(ok(id, { resultType: 'complete', _meta: { [META.subscription]: id, ...this.serverInfo } }))
          resolve()
        },
      }
      const quit = () => l.end(false)
      this.listens.add(l)
      ctx.s.inflight.set(key, { cancel: quit })
      if (out.signal.aborted) quit()
      else out.signal.addEventListener('abort', quit, { once: true })
    })
  }
}

/** A read or prompt that is not there: -32602 with data (the spec's not-found). */
class NotFound extends Error {
  data?: unknown
  constructor(message: string, data?: unknown) {
    super(message)
    this.data = data
  }
}

// ── Streamable HTTP (src/serve.ts POST /mcp) ──────────────────────────────

/** What one HTTP endpoint keeps between requests: legacy sessions (Mcp-Session-Id). */
export interface McpHttpState {
  sessions: Map<string, McpSession & { seen: number }>
}
export const newHttpState = (): McpHttpState => ({ sessions: new Map() })

const MAX_SESSIONS = 1000
const SESSION_IDLE_MS = 3_600_000

/** Header values the spec lets a client send base64-encoded: =?base64?...?= */
function headerValue(v: string | null): string | null {
  const m = v && /^=\?base64\?([A-Za-z0-9+/=]*)\?=$/.exec(v)
  if (!m) return v
  try {
    return new TextDecoder().decode(Uint8Array.from(atob(m[1]), (c) => c.charCodeAt(0)))
  } catch {
    return v
  }
}

/**
 * May a page from `origin` talk to this endpoint? The endpoint's own origin, a page on this machine (localhost,
 * 127.0.0.1, [::1]), or one listed (TIN_MCP_ORIGINS): never another site, so a page the person happens to have open
 * cannot reach a local server's tools (DNS rebinding).
 */
export function originAllowed(origin: string, url: string, allowed: string[] = []): boolean {
  if (allowed.includes('*') || allowed.includes(origin)) return true
  let o: URL
  try {
    o = new URL(origin)
  } catch {
    return false
  }
  if (o.origin === new URL(url).origin) return true
  return ['localhost', '127.0.0.1', '[::1]'].includes(o.hostname)
}

const jsonResponse = (status: number, body: unknown, headers: Record<string, string> = {}) => new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json', ...headers } })

/**
 * One HTTP request to the MCP endpoint. `body` is the request's text (read and size-checked by the caller).
 * Modern requests: POST only, the MCP-Protocol-Version, Mcp-Method and Mcp-Name headers must match the body (400,
 * -32020); errors before serving are 400, an unknown method 404. Legacy requests: initialize starts an Mcp-Session-Id;
 * DELETE ends one. A request gets an event stream when the client accepts one and it may need it (progress, a legacy
 * question, a listen); else one JSON answer. A notification or a response from the client: 202.
 */
export async function mcpHttp(req: Request, body: string, server: McpServer, state: McpHttpState, opts: { origins?: string[]; context?: unknown } = {}): Promise<Response> {
  const origin = req.headers.get('origin')
  if (origin && !originAllowed(origin, req.url, opts.origins)) return jsonResponse(403, err(null, CODE.invalid, `forbidden: requests from ${origin} may not use this MCP endpoint (set TIN_MCP_ORIGINS to allow it)`))
  const now = Date.now()
  for (const [k, s] of state.sessions) if (now - s.seen > SESSION_IDLE_MS) state.sessions.delete(k)
  const sid = req.headers.get('mcp-session-id')
  if (req.method === 'DELETE') {
    if (sid && state.sessions.delete(sid)) return new Response(null, { status: 204 })
    return jsonResponse(405, err(null, CODE.invalid, 'nothing to end: this endpoint keeps no session by that id; POST JSON-RPC to it'), { allow: 'POST' })
  }
  if (req.method !== 'POST') return jsonResponse(405, err(null, CODE.invalid, 'this MCP endpoint answers POST only (no server-to-client stream); POST one JSON-RPC message to it'), { allow: 'POST' })
  let msg: Rpc
  try {
    msg = JSON.parse(body)
  } catch {
    return jsonResponse(400, err(null, CODE.parse, 'parse error: the body must be one JSON-RPC message'))
  }
  if (!isObject(msg)) return jsonResponse(400, err(null, CODE.invalid, 'one JSON-RPC message per POST (batches are not supported)'))
  const shape = shapeError(msg)
  if (shape) return jsonResponse(400, shape)
  const meta = msg.params?._meta
  const modern = isObject(meta) && meta[META.version] !== undefined
  const headerVersion = req.headers.get('mcp-protocol-version')
  if (modern) {
    // the headers say what the body says, so a gateway can route on them without reading it
    const mismatch = (name: string, want: string) => jsonResponse(400, err(msg.id, CODE.header, `Header mismatch: ${name} header value '${req.headers.get(name) ?? ''}' does not match body value '${want}'`))
    if (headerVersion !== meta[META.version]) return mismatch('MCP-Protocol-Version', String(meta[META.version]))
    if (typeof msg.method === 'string' && msg.id !== undefined && msg.id !== null) {
      if (headerValue(req.headers.get('mcp-method')) !== msg.method) return mismatch('Mcp-Method', msg.method)
      const named = msg.method === 'resources/read' ? msg.params?.uri : ['tools/call', 'prompts/get'].includes(msg.method) ? msg.params?.name : undefined
      if (named !== undefined && headerValue(req.headers.get('mcp-name')) !== String(named)) return mismatch('Mcp-Name', String(named))
    }
    const bad = server.invalid(msg)
    if (bad) return jsonResponse(400, bad)
  } else if (headerVersion && !PROTOCOL_VERSIONS.includes(headerVersion)) {
    return jsonResponse(400, err(msg.id, CODE.version, `Unsupported protocol version: ${headerVersion}`, { supported: PROTOCOL_VERSIONS, requested: headerVersion }))
  }
  // a legacy session: initialize makes one; a request naming one this endpoint does not know gets 404 (start again)
  let session: (McpSession & { seen: number }) | undefined
  let newSid: string | undefined
  if (!modern) {
    if (msg.method === 'initialize') {
      if (state.sessions.size >= MAX_SESSIONS) state.sessions.delete(state.sessions.keys().next().value!)
      newSid = randomToken()
      session = { ...server.session(), seen: now }
      state.sessions.set(newSid, session)
    } else if (sid) {
      session = state.sessions.get(sid)
      if (!session) return jsonResponse(404, err(msg.id, CODE.invalid, 'no such session (it ended, or the server restarted): initialize again'))
      session.seen = now
    }
  }
  const s = session ?? server.session()
  const isRequest = typeof msg.method === 'string' && msg.id !== undefined && msg.id !== null
  if (!isRequest) {
    await server.handle(msg, { send: () => {}, signal: req.signal, context: opts.context }, s)
    return new Response(null, { status: 202 })
  }
  const accepts = (req.headers.get('accept') ?? '').includes('text/event-stream')
  if (msg.method === 'subscriptions/listen' && !accepts) return jsonResponse(400, err(msg.id, CODE.invalid, 'subscriptions/listen answers on an event stream: send Accept: application/json, text/event-stream'))
  const streams = msg.method === 'subscriptions/listen' || (['tools/call', 'resources/read', 'prompts/get'].includes(msg.method!) && (meta?.progressToken !== undefined || (!modern && canElicit(s.capabilities))))
  const extra: Record<string, string> = newSid ? { 'mcp-session-id': newSid } : {}
  if (!(accepts && streams)) {
    let answer: Rpc | undefined
    await server.handle(msg, { send: (m) => void (m.id === msg.id && !m.method && (answer = m)), signal: req.signal, context: opts.context }, s)
    if (!answer) return new Response(null, { status: 202, headers: extra })
    const status = modern && answer.error ? (answer.error.code === CODE.method ? 404 : [CODE.header, CODE.capability, CODE.version].includes(answer.error.code as any) ? 400 : 200) : 200
    return jsonResponse(status, answer, extra)
  }
  // an event stream: this request's notifications (and, legacy, questions to the client), then its answer
  const ctl = new AbortController()
  req.signal.addEventListener('abort', () => ctl.abort(), { once: true })
  const enc = new TextEncoder()
  let push!: (m: Rpc) => void
  let finish!: () => void
  let open = true
  const stream = new ReadableStream<Uint8Array>({
    start(c) {
      push = (m) => {
        if (open) c.enqueue(enc.encode(`event: message\ndata: ${JSON.stringify(m)}\n\n`))
      }
      finish = () => {
        if (open) (open = false), c.close()
      }
    },
    // the client closed the stream: the request is cancelled, and nothing more is sent
    cancel() {
      open = false
      ctl.abort()
    },
  })
  const out: McpOut = { send: (m) => push(m), signal: ctl.signal, canAsk: !modern, context: opts.context }
  server.handle(msg, out, s).finally(() => finish())
  return new Response(stream, { status: 200, headers: { 'content-type': 'text/event-stream', 'cache-control': 'no-cache', 'x-accel-buffering': 'no', ...extra } })
}
