// MCP (Model Context Protocol) both ways. Node only; the protocol itself is src/mcp-server.ts (browser-safe).
//
//   tin mcp file.tin            serve the program's `tool fn`s over stdio (serveMcp): modern (2026-07-28) and legacy
//                               (initialize) clients, newline-delimited JSON-RPC
//   import mcp "cmd args" {     call an MCP server's tools as typed `extern fn`s (McpClient over stdio, HttpMcpClient
//     extern fn name(...): T    over Streamable HTTP; used by src/interop.ts)
//   }
//
// Tool schemas come from the same place agents get them: the compiler's types and /// docs; tool annotations from the
// capability analysis (src/mcp-server.ts toolAnnotations).
//
// Client decisions:
// - The era is found by asking: server/discover first (modern, stateless, every request carries _meta); a server that
//   answers anything but a discover result or a modern error (-32022) is legacy, and gets initialize.
// - What a server returns is outside data: it goes back through the extern fn's declared type (strict, runtime.ts) and
//   stays tainted as every extern result is (src/taint.ts).
// - The client offers elicitation only when a person can answer (a terminal: `ask`). A server's form is asked at the
//   terminal one field at a time, in turn with Tin's own approval questions. --yes approves Tin's own guarded tools; it
//   never answers a server's form. With nobody to ask, elicitation is not offered, so a server must not ask (and an
//   input_required that asks anyway is declined).
// - Sampling (deprecated in 2026-07-28) is not offered: a server that asks gets an error. roots/list answers no roots.
// - Progress and log notifications are trace lines (tin run --trace); log messages of level warning and above also go
//   to stderr without --trace.
// - A stopped Tin task cancels its call: notifications/cancelled on stdio and legacy HTTP, the stream closed on modern
//   HTTP.

import { spawn } from 'node:child_process'
import type { ChildProcess } from 'node:child_process'
import { createInterface } from 'node:readline'
import type { Readable, Writable } from 'node:stream'
import type { Instance } from './runtime.ts'
import { schemaOf } from './runtime.ts'
import { shownText } from './approve-policy.ts'
import { McpServer, META, MODERN_VERSIONS, LEGACY_VERSIONS, PROTOCOL_VERSIONS, toolAnnotations, toolTitle, CODE, shapeError } from './mcp-server.ts'
import type { ElicitResult, McpOut, McpToolDef, Rpc } from './mcp-server.ts'

export { PROTOCOL_VERSIONS, MODERN_VERSIONS, LEGACY_VERSIONS }

const CLIENT_INFO = { name: 'tin', version: '0.1.0' }

/** What a tool can do once called, and whether it is or reaches a guarded tool (src/caps.ts toolCapabilities). */
export type ToolReach = { capabilities: string[]; approves: boolean }

// ── server ───────────────────────────────────────────────────────────────

export interface ServeOptions {
  instance: Instance
  name: string
  version: string
  input: Readable
  output: Writable
  /** What each tool can do, by meta.tools index (src/caps.ts toolCapabilities): its annotations. */
  capabilities?: ToolReach[]
  /** How long a client has to answer an approval question (legacy) or to retry a paused call (modern); default 5 min. */
  askTimeoutMs?: number
  pageSize?: number
}

/**
 * int is 32-bit: an MCP client learns the range from the schema before an error tells it.
 * (Agents' schemas stay as they are: recorded tapes match the exact tool list a model was sent.)
 */
function withIntRange(schema: any): any {
  if (Array.isArray(schema)) return schema.map(withIntRange)
  if (!schema || typeof schema !== 'object') return schema
  const out: any = Object.fromEntries(Object.entries(schema).map(([k, v]) => [k, withIntRange(v)]))
  if (out.type === 'integer' && out.minimum === undefined && out.maximum === undefined) Object.assign(out, { minimum: -2147483648, maximum: 2147483647 })
  return out
}

/**
 * The MCP tool list for a compiled program: input schemas as agents see them, output schemas from return types, a
 * title from the doc's first sentence, annotations from what each tool can reach (`capabilities`; without them only a
 * guarded tool's destructiveHint).
 */
export function mcpTools(instance: Instance, capabilities?: ToolReach[]) {
  const types = instance.meta.types
  return instance.toolSpecs().map((spec, i) => {
    const tm = instance.meta.tools[i]
    const ret: any = tm.ret >= 0 ? types[tm.ret] : undefined
    const result = ret?.k === 'enum' && ret.base === 'Result'
    const retId = result ? ret.variants[0].fields[0]?.type ?? -1 : tm.ret
    const out = retId >= 0 ? schemaOf(types, retId) : undefined
    const title = toolTitle(spec.description)
    const caps = capabilities?.[i]
    return {
      name: spec.name,
      ...(title ? { title } : {}),
      description: spec.description,
      inputSchema: withIntRange(spec.schema),
      // MCP output schemas must describe an object; other results go back as text (JSON)
      ...(out?.type === 'object' ? { outputSchema: withIntRange(out) } : {}),
      ...(caps ? { annotations: toolAnnotations(caps.capabilities, !!tm.guarded || caps.approves) } : tm.guarded ? { annotations: { destructiveHint: true } } : {}),
      /** not sent: a Result's Ok value is the structured content */
      result,
    }
  })
}

/**
 * Serve until the input ends. Requests are answered in order, one at a time; responses to the server's own questions
 * and notifications (cancelled) are taken as they arrive, so a call waiting for its person can hear the answer.
 */
export async function serveMcp(opts: ServeOptions): Promise<void> {
  const tools = mcpTools(opts.instance, opts.capabilities)
  const listed: McpToolDef[] = tools.map(({ result: _, ...t }) => t)
  const server = new McpServer(
    {
      info: { name: opts.name, version: opts.version },
      tools: () => listed,
      callTool: async (name, args, call) => {
        const tool = tools.find((t) => t.name === name)!
        try {
          const r = await opts.instance.callTool(name, args, { signal: call.signal, via: call, progress: (line) => call.progress(line) })
          const value: any = tool.result ? (r.value as any)?.value : r.value
          const structured = !r.isError && tool.outputSchema && value && typeof value === 'object'
          return { content: [{ type: 'text', text: r.text }], isError: r.isError, ...(structured ? { structuredContent: value } : {}) }
        } catch (e) {
          if (call.signal.aborted) throw e
          return { content: [{ type: 'text', text: `Error: ${(e as Error).message}` }], isError: true }
        }
      },
    },
    { askTimeoutMs: opts.askTimeoutMs, pausedTtlMs: opts.askTimeoutMs, pageSize: opts.pageSize },
  )
  const send = (msg: Rpc) => { opts.output.write(JSON.stringify(msg) + '\n') }
  const session = server.session()
  const out: McpOut = { send, signal: new AbortController().signal, canAsk: true }
  let queue: Promise<void> = Promise.resolve()
  const aside = new Set<Promise<void>>()
  for await (const line of createInterface({ input: opts.input })) {
    if (!line.trim()) continue
    let msg: Rpc
    try {
      msg = JSON.parse(line)
    } catch {
      // (in its place among the answers)
      queue = queue.then(() => send({ jsonrpc: '2.0', id: null, error: { code: CODE.parse, message: 'parse error: each line must be one JSON-RPC message' } }))
      continue
    }
    // a message of the wrong shape: what is wrong with it, in its place among the answers
    const shape = shapeError(msg)
    if (shape) {
      queue = queue.then(() => send(shape))
      continue
    }
    const request = !!msg && typeof msg === 'object' && typeof msg.method === 'string' && msg.id !== undefined && msg.id !== null
    if (!request) {
      void server.handle(msg, out, session)
      continue
    }
    queue = queue
      .then(() => {
        const p = server.handle(msg, out, session)
        // a listen stays open until it is cancelled: it does not hold up the requests after it
        if (msg.method !== 'subscriptions/listen') return p
        aside.add(p)
        p.finally(() => aside.delete(p))
      })
      .catch((e) => void process.stderr.write(`tin mcp: ${(e as Error).message}\n`))
  }
  // no more input: nobody will answer a question now, retry a paused call or read the end of a listen
  server.endQuestions()
  await queue
  server.close(false)
  await Promise.allSettled([...aside])
}

// ── client ───────────────────────────────────────────────────────────────

export interface McpTool {
  name: string
  description?: string
  inputSchema?: { properties?: Record<string, unknown>; required?: string[] }
  outputSchema?: unknown
}

export interface ClientOptions {
  /** A person can be asked (a terminal): the typed line, or null when there is no answer (end of input, withdrawn). */
  ask?: (question: string, signal?: AbortSignal) => Promise<string | null>
  /** Progress and log notifications (tin run --trace). */
  trace?: (line: string) => void
  /** A server's log messages of level warning and above (stderr). */
  warn?: (line: string) => void
  /** How long the first request (server/discover) may take before the server is taken for a legacy one. */
  probeMs?: number
}

/** Split a command line into words: spaces separate, "double" or 'single' quotes group. No shell. */
export function splitCommand(cmd: string): string[] {
  const words: string[] = []
  let cur = ''
  let quote = ''
  let any = false
  for (const c of cmd) {
    if (quote) {
      if (c === quote) quote = ''
      else cur += c
    } else if (c === '"' || c === "'") {
      quote = c
      any = true
    } else if (/\s/.test(c)) {
      if (cur || any) words.push(cur)
      cur = ''
      any = false
    } else cur += c
  }
  if (quote) throw new Error(`unclosed ${quote} in the command: ${cmd}`)
  if (cur || any) words.push(cur)
  return words
}

const LEVELS = ['debug', 'info', 'notice', 'warning', 'error', 'critical', 'alert', 'emergency']

/** A JSON-RPC error from a server, with its code and data. */
export class McpError extends Error {
  code?: number
  data?: any
  constructor(message: string, code?: number, data?: any) {
    super(message)
    this.code = code
    this.data = data
  }
}

/**
 * Fill a server's elicitation form at the terminal, one question per field. Booleans take y/n, enums one of their
 * values, numbers a number. An empty answer to a required field declines; no answer at all (end of input) cancels;
 * a URL form is declined (tin offers form mode only).
 */
export async function askForm(server: string, params: any, ask: NonNullable<ClientOptions['ask']>, signal?: AbortSignal): Promise<ElicitResult> {
  if (params?.mode === 'url') return { action: 'decline' }
  const schema = params?.requestedSchema ?? {}
  const props = Object.entries((schema.properties ?? {}) as Record<string, any>)
  const required = new Set<string>(Array.isArray(schema.required) ? schema.required : [])
  let head = `\n${shownText(server)} asks: ${shownText(String(params?.message ?? ''))}\n`
  const content: Record<string, unknown> = {}
  for (const [name, s] of props) {
    const choices: unknown[] | undefined = Array.isArray(s?.enum) ? s.enum : Array.isArray(s?.oneOf) ? s.oneOf.map((o: any) => o?.const) : undefined
    const kind = s?.type
    const hint = kind === 'boolean' ? '[y/n]' : choices ? `(${choices.map(String).join(' | ')})` : kind === 'number' || kind === 'integer' ? '(a number)' : ''
    const label = shownText(String(s?.title ?? name)) + (s?.description ? ` (${shownText(String(s.description))})` : '')
    let note = ''
    for (let tries = 0; ; tries++) {
      const line = await ask(`${head}${note}  ${[label, hint, required.has(name) ? '' : '[optional]'].filter(Boolean).join(' ')}: `, signal)
      head = ''
      if (line === null) return { action: 'cancel' }
      const t = line.trim()
      if (!t) {
        if (required.has(name)) return { action: 'decline' }
        break
      }
      const v = kind === 'boolean' ? (/^y(es)?$/i.test(t) ? true : /^no?$/i.test(t) ? false : undefined) : kind === 'number' || kind === 'integer' ? (Number.isFinite(Number(t)) && (kind === 'number' || Number.isInteger(Number(t))) ? Number(t) : undefined) : t
      if (v !== undefined && (!choices || choices.includes(v))) {
        content[name] = v
        break
      }
      if (tries >= 2) return { action: 'decline' }
      note = `  (${kind === 'boolean' ? 'y or n' : choices ? 'one of the choices' : kind === 'number' || kind === 'integer' ? `${kind === 'integer' ? 'a whole' : 'a'} number` : 'text'}, please)\n`
    }
  }
  return { action: 'accept', content }
}

/** The fields of a JSON-RPC exchange both transports share: era, requests, the server's questions, notifications. */
export class McpClient {
  tools: McpTool[] = []
  /** 'modern' (2026-07-28: _meta on every request) or 'legacy' (initialize). */
  era: 'modern' | 'legacy' = 'legacy'
  /** The protocol version spoken. */
  version = LEGACY_VERSIONS[0]
  /** What server/discover or initialize said the server offers. */
  serverCapabilities: Record<string, any> = {}
  readonly command: string
  protected readonly opts: ClientOptions
  private child!: ChildProcess
  private nextId = 1
  private waiting = new Map<number, { resolve: (v: any) => void; reject: (e: Error) => void }>()
  private progress = new Map<string, string>()
  private asked = new Map<string, AbortController>()
  private stderr = ''
  private exited?: string

  protected constructor(child: ChildProcess | null, command: string, opts: ClientOptions = {}) {
    this.command = command
    this.opts = opts
    if (!child) return
    this.child = child
    createInterface({ input: child.stdout! }).on('line', (line) => {
      let msg: Rpc
      try {
        msg = JSON.parse(line)
      } catch {
        return // servers sometimes log to stdout; skip what is not JSON-RPC
      }
      if (msg && typeof msg === 'object') this.received(msg, (reply) => this.write(reply))
    })
    child.stderr!.on('data', (d) => (this.stderr = (this.stderr + d).slice(-2000)))
    const gone = (why: string) => {
      this.exited = why
      for (const w of this.waiting.values()) w.reject(new Error(`the MCP server "${command}" ${why}${this.stderr ? ':\n' + this.stderr.trimEnd() : ''}`))
      this.waiting.clear()
    }
    child.on('exit', (code, signal) => gone(signal ? `was stopped by ${signal}` : `exited with code ${code}`))
    child.on('error', (e) => gone(`could not start (${e.message})`))
  }

  /** Start the server, find its era (discover, else initialize) and fetch its tool list. */
  static async start(command: string, cwd: string, opts: ClientOptions = {}): Promise<McpClient> {
    if (/^https?:\/\//.test(command)) return HttpMcpClient.open(command, opts)
    const [cmd, ...args] = splitCommand(command)
    if (!cmd) throw new Error('import mcp needs a command, e.g.  import mcp "npx -y @modelcontextprotocol/server-everything"')
    const child = spawn(cmd, args, { cwd, stdio: ['pipe', 'pipe', 'pipe'] })
    const c = new McpClient(child, command, opts)
    // the server lives as long as the program: stop it when the program ends
    process.once('exit', () => child.kill())
    await c.handshake()
    return c
  }

  /** How this server is named in a question to the person. */
  protected get label(): string {
    return `the MCP server "${this.command.replace(/#.*$/, '')}"`
  }

  /** What tin offers a server: a form, when a person can answer one. */
  protected get capabilities(): Record<string, unknown> {
    return this.opts.ask ? { elicitation: { form: {} } } : {}
  }

  /** The _meta of a modern request. */
  protected meta(extra: Record<string, unknown> = {}): Record<string, unknown> {
    const log = this.serverCapabilities.logging ? { [META.logLevel]: this.opts.trace ? 'info' : 'warning' } : {}
    return { [META.version]: this.version, [META.capabilities]: this.capabilities, [META.client]: CLIENT_INFO, ...log, ...extra }
  }

  /** server/discover, else initialize; then every page of tools/list. */
  protected async handshake() {
    this.era = 'modern'
    this.version = MODERN_VERSIONS[0]
    let modern = false
    try {
      const r = await this.exchange('server/discover', { _meta: this.meta() }, this.opts.probeMs ?? 10000)
      const common = Array.isArray(r?.supportedVersions) ? MODERN_VERSIONS.find((v) => r.supportedVersions.includes(v)) : undefined
      if (common) {
        modern = true
        this.version = common
        this.serverCapabilities = r.capabilities ?? {}
      }
    } catch (e) {
      // a modern server that wants another modern version says so; anything else is a legacy server
      const supported = e instanceof McpError && e.code === CODE.version && Array.isArray(e.data?.supported) ? MODERN_VERSIONS.find((v) => e.data.supported.includes(v)) : undefined
      if (supported) {
        modern = true
        this.version = supported
      } else if (this.exited) throw e
    }
    if (!modern) {
      this.era = 'legacy'
      const r = await this.exchange('initialize', { protocolVersion: LEGACY_VERSIONS[0], capabilities: this.capabilities, clientInfo: CLIENT_INFO }, 30000)
      this.version = LEGACY_VERSIONS.includes(r?.protocolVersion) ? r.protocolVersion : LEGACY_VERSIONS[0]
      this.serverCapabilities = r?.capabilities ?? {}
      await this.notify('notifications/initialized')
    }
    const tools: McpTool[] = []
    let cursor: string | undefined
    do {
      const page = await this.request('tools/list', cursor ? { cursor } : {})
      tools.push(...(page?.tools ?? []))
      cursor = page?.nextCursor
    } while (cursor)
    this.tools = tools
  }

  /** A request in the client's era (modern: with _meta). */
  request(method: string, params: Record<string, unknown> = {}, timeoutMs = 30000, signal?: AbortSignal): Promise<any> {
    const p = this.era === 'modern' ? { ...params, _meta: this.meta((params._meta as Record<string, unknown>) ?? {}) } : params
    return this.exchange(method, p, timeoutMs, signal)
  }

  /** One JSON-RPC request as given, and its result. */
  protected exchange(method: string, params: unknown, timeoutMs: number, signal?: AbortSignal): Promise<any> {
    if (this.exited) return Promise.reject(new Error(`the MCP server "${this.command}" ${this.exited}`))
    const id = this.nextId++
    return new Promise((resolve, reject) => {
      const timer = timeoutMs > 0 ? setTimeout(() => {
        this.waiting.delete(id)
        reject(new Error(`the MCP server "${this.command}" did not answer ${method} within ${timeoutMs / 1000} s`))
      }, timeoutMs) : undefined
      timer?.unref?.()
      this.hold(true)
      const cancel = () => {
        void this.notify('notifications/cancelled', { requestId: id, reason: 'the calling Tin task was stopped' }).catch(() => {})
        this.waiting.get(id)?.reject(new Error('cancelled'))
      }
      const done = () => (clearTimeout(timer), this.waiting.delete(id), signal?.removeEventListener('abort', cancel), this.hold(this.waiting.size > 0))
      this.waiting.set(id, { resolve: (v) => (done(), resolve(v)), reject: (e) => (done(), reject(e)) })
      signal?.addEventListener('abort', cancel, { once: true })
      this.write({ jsonrpc: '2.0', id, method, params })
    })
  }

  /** A message from the server: an answer, a notification, or (legacy) a question of its own. */
  protected received(msg: Rpc, reply: (m: Rpc) => void) {
    if (typeof msg.method === 'string') {
      if (msg.id !== undefined && msg.id !== null) {
        const id = msg.id
        void this.serverRequest(msg).then(
          (result) => reply({ jsonrpc: '2.0', id, result }),
          (e) => reply({ jsonrpc: '2.0', id, error: { code: e instanceof McpError && e.code ? e.code : CODE.internal, message: (e as Error).message } }),
        )
      } else this.notification(msg)
      return
    }
    if (typeof msg.id !== 'number') return
    const w = this.waiting.get(msg.id)
    if (!w) return
    if (msg.error) w.reject(new McpError(msg.error.message, msg.error.code, msg.error.data))
    else w.resolve(msg.result)
  }

  /** A legacy server's request to the client. */
  protected async serverRequest(msg: Rpc): Promise<unknown> {
    switch (msg.method) {
      case 'elicitation/create': {
        const ctl = new AbortController()
        const key = JSON.stringify(msg.id)
        this.asked.set(key, ctl)
        try {
          return await this.elicit(msg.params, ctl.signal)
        } finally {
          this.asked.delete(key)
        }
      }
      case 'roots/list':
        return { roots: [] }
      case 'ping':
        return {}
      case 'sampling/createMessage':
        throw new McpError('tin does not offer sampling (it was not declared): the server must not ask for it', CODE.method)
      default:
        throw new McpError(`method not found: ${msg.method}`, CODE.method)
    }
  }

  /** The person's answer to a form, or a decline when nobody can answer. */
  protected async elicit(params: any, signal?: AbortSignal): Promise<ElicitResult> {
    if (!this.opts.ask) return { action: 'decline' }
    return askForm(this.label, params, this.opts.ask, signal)
  }

  protected notification(msg: Rpc) {
    const p = msg.params ?? {}
    const who = `[mcp ${this.command.replace(/#.*$/, '').slice(0, 60)}]`
    if (msg.method === 'notifications/progress') {
      const what = this.progress.get(JSON.stringify(p.progressToken)) ?? 'progress'
      this.opts.trace?.(`${who} ${what} ${p.progress}${p.total !== undefined ? `/${p.total}` : ''}${p.message ? `: ${p.message}` : ''}`)
    } else if (msg.method === 'notifications/message') {
      const text = typeof p.data === 'string' ? p.data : JSON.stringify(p.data)
      const line = `${who} ${p.level ?? 'info'}${p.logger ? ` ${p.logger}` : ''}: ${text}`
      if (this.opts.trace) this.opts.trace(line)
      else if (LEVELS.indexOf(p.level) >= LEVELS.indexOf('warning')) this.opts.warn?.(line)
    } else if (msg.method === 'notifications/cancelled') {
      this.asked.get(JSON.stringify(p.requestId))?.abort()
    }
  }

  protected write(msg: Rpc) {
    this.child.stdin!.write(JSON.stringify(msg) + '\n')
  }

  /** An idle server must not keep a finished program alive: hold the event loop only while a call is out. */
  private hold(on: boolean) {
    for (const h of [this.child, this.child?.stdin, this.child?.stdout, this.child?.stderr] as any[]) h?.[on ? 'ref' : 'unref']?.()
  }

  async notify(method: string, params?: unknown): Promise<void> {
    this.write({ jsonrpc: '2.0', method, ...(params ? { params } : {}) })
  }

  /**
   * Call a tool. A tool error (isError) throws with the server's text. The value is structuredContent if the server
   * sent it, else the text, parsed as JSON when `json`. A server that answers input_required gets its questions asked
   * (elicitation at the terminal) and the call is sent again with the answers, until it completes.
   */
  async call(name: string, args: Record<string, unknown>, json: boolean, signal?: AbortSignal): Promise<unknown> {
    // progress is asked for only when someone reads it (--trace)
    const token = this.opts.trace ? `tin-${name}-${this.nextId}` : undefined
    const progress = token ? { _meta: { progressToken: token } } : {}
    if (token) this.progress.set(JSON.stringify(token), name)
    let params: Record<string, unknown> = { name, arguments: args, ...progress }
    let r: any
    try {
      for (let round = 0; ; round++) {
        r = await this.request('tools/call', params, 0, signal)
        if (r?.resultType !== 'input_required') break
        if (round >= 20) throw new Error(`the MCP server "${this.command}" kept asking for input (${name}): gave up after 20 rounds`)
        const responses: Record<string, unknown> = {}
        for (const [key, q] of Object.entries((r.inputRequests ?? {}) as Record<string, any>)) {
          if (q?.method === 'elicitation/create') responses[key] = this.opts.ask ? await this.elicit(q.params, signal) : { action: 'decline' }
          else if (q?.method === 'roots/list') responses[key] = { roots: [] }
          else throw new Error(`the MCP server "${this.command}" asked for ${q?.method} during ${name}, which tin does not offer`)
        }
        params = { name, arguments: args, ...progress, inputResponses: responses, ...(r.requestState !== undefined ? { requestState: r.requestState } : {}) }
      }
    } finally {
      if (token) this.progress.delete(JSON.stringify(token))
    }
    const text = (r?.content ?? []).filter((c: any) => c.type === 'text').map((c: any) => c.text).join('\n')
    if (r?.isError) throw new Error(text || `${name} failed`)
    if (r?.structuredContent !== undefined) return r.structuredContent
    if (!json) return text
    try {
      return JSON.parse(text)
    } catch {
      return text // the type check that follows says what was expected
    }
  }

  close() {
    this.child.stdin?.end()
    this.child.kill()
  }
}

/** A header value as the modern era sends one: base64-wrapped when it is not plain printable ASCII. */
const headerSafe = (v: string) => (/^[\x20-\x7e]*$/.test(v) && v === v.trim() ? v : `=?base64?${Buffer.from(v, 'utf8').toString('base64')}?=`)

/**
 * `import mcp "https://host/mcp"`: the Streamable HTTP transport. Each JSON-RPC message is a POST; the answer is JSON or
 * an event stream carrying it (with the request's notifications, and on a legacy server its questions, which are
 * answered with a POST each). Modern: MCP-Protocol-Version, Mcp-Method and Mcp-Name headers, no session. Legacy: the
 * server's Mcp-Session-Id goes back on every later request.
 * A `#bearer=NAME` fragment (never sent: fragments stay on the client) sends `Authorization: Bearer $NAME`, so
 * a key lives in the environment, not in the program: import mcp "https://api.agi.diy/mcp#bearer=AGI_API_KEY".
 * There is no OAuth flow: a server that needs one answers 401, and the error says to pass a key.
 */
export class HttpMcpClient extends McpClient {
  private session?: string
  private nextHttpId = 1
  private readonly url: string
  private readonly auth?: string

  private constructor(command: string, opts: ClientOptions) {
    super(null, command, opts)
    const u = new URL(command)
    const m = /^bearer=([A-Za-z_][A-Za-z0-9_]*)$/.exec(u.hash.slice(1))
    if (u.hash && !m) throw new Error(`the only fragment import mcp reads is #bearer=ENV_NAME (a key from the environment); got ${u.hash}`)
    if (m) {
      const key = process.env[m[1]]
      if (!key) throw new Error(`#bearer=${m[1]}: ${m[1]} is not set (export ${m[1]}=… or tin secrets set ${m[1]})`)
      this.auth = 'Bearer ' + key
    }
    u.hash = ''
    this.url = u.href
  }

  static async open(command: string, opts: ClientOptions = {}): Promise<HttpMcpClient> {
    const c = new HttpMcpClient(command, opts)
    await c.handshake()
    return c
  }

  protected override get label(): string {
    return `the MCP server ${this.url}`
  }

  private async post(body: Rpc, timeoutMs: number, signal?: AbortSignal): Promise<Response> {
    const headers: Record<string, string> = { 'content-type': 'application/json', accept: 'application/json, text/event-stream' }
    if (this.auth) headers.authorization = this.auth
    if (this.era === 'legacy' && this.session) headers['mcp-session-id'] = this.session
    const modern = this.era === 'modern'
    if (modern || body.method !== 'initialize') headers['mcp-protocol-version'] = this.version
    if (modern && body.method && body.id !== undefined) {
      headers['mcp-method'] = headerSafe(body.method)
      const named = body.method === 'resources/read' ? body.params?.uri : ['tools/call', 'prompts/get'].includes(body.method) ? body.params?.name : undefined
      if (typeof named === 'string') headers['mcp-name'] = headerSafe(named)
    }
    const signals = [...(timeoutMs > 0 ? [AbortSignal.timeout(timeoutMs)] : []), ...(signal ? [signal] : [])]
    let r: Response
    try {
      r = await fetch(this.url, { method: 'POST', headers, body: JSON.stringify(body), signal: signals.length ? AbortSignal.any(signals) : undefined })
    } catch (e) {
      if (signal?.aborted) throw new Error('cancelled')
      const why = (e as Error).name === 'TimeoutError' ? `did not answer within ${timeoutMs / 1000} s` : `could not be reached (${(e as any).cause?.code ?? (e as Error).message})`
      throw new Error(`the MCP server ${this.url} ${why}`)
    }
    const sid = r.headers.get('mcp-session-id')
    if (sid && this.era === 'legacy') this.session = sid
    return r
  }

  private async failed(r: Response): Promise<never> {
    const text = (await r.text()).slice(0, 300)
    let rpc: any
    try {
      rpc = JSON.parse(text)
    } catch {}
    if (rpc?.error?.code !== undefined) throw new McpError(rpc.error.message, rpc.error.code, rpc.error.data)
    throw new Error(`the MCP server ${this.url} answered HTTP ${r.status}${r.status === 401 ? ' (this tool needs a key: add #bearer=ENV_NAME to the URL; tin has no OAuth sign-in)' : ''}${text ? ': ' + text : ''}`)
  }

  protected override async exchange(method: string, params: unknown, timeoutMs: number, signal?: AbortSignal): Promise<any> {
    const id = this.nextHttpId++
    const body: Rpc = { jsonrpc: '2.0', id, method, params: params as any }
    const r = await this.post(body, timeoutMs, signal)
    if (!r.ok) {
      // the discover probe: a modern error says the server is modern; anything else (an old server's 400, 404, 405) is legacy
      if (method === 'server/discover') {
        const text = await r.text().catch(() => '')
        let rpc: any
        try {
          rpc = JSON.parse(text)
        } catch {}
        if (rpc?.error?.code !== undefined) throw new McpError(rpc.error.message, rpc.error.code, rpc.error.data)
        throw new Error(`HTTP ${r.status}`)
      }
      if (r.status === 202) return undefined
      await this.failed(r)
    }
    const type = r.headers.get('content-type') ?? ''
    let msg: Rpc | undefined
    if (type.includes('text/event-stream') && r.body) {
      // the request's messages as they come: notifications, a legacy server's questions, then the answer
      const reader = r.body.pipeThrough(new TextDecoderStream()).getReader()
      let buf = ''
      const cancel = () => {
        reader.cancel().catch(() => {})
        if (this.era === 'legacy') void this.notify('notifications/cancelled', { requestId: id, reason: 'the calling Tin task was stopped' }).catch(() => {})
      }
      signal?.addEventListener('abort', cancel, { once: true })
      try {
        while (!msg) {
          let chunk
          try {
            chunk = await reader.read()
          } catch {
            if (signal?.aborted) throw new Error('cancelled')
            break
          }
          if (chunk.done) break
          buf += chunk.value
          let at: number
          while (!msg && (at = buf.search(/\r?\n\r?\n/)) >= 0) {
            const block = buf.slice(0, at)
            buf = buf.slice(at).replace(/^\r?\n\r?\n/, '')
            const data = block.split(/\r?\n/).filter((l) => l.startsWith('data:')).map((l) => l.slice(5).trimStart()).join('\n')
            if (!data) continue
            let m: Rpc
            try {
              m = JSON.parse(data)
            } catch {
              continue
            }
            if (m.id === id && !m.method) msg = m
            else this.received(m, (reply) => void this.post(reply, 30000).catch(() => {}))
          }
        }
      } finally {
        signal?.removeEventListener('abort', cancel)
        if (msg) reader.cancel().catch(() => {})
      }
      if (signal?.aborted) throw new Error('cancelled')
    } else msg = await r.json().catch(() => undefined)
    if (!msg) throw new Error(`the MCP server ${this.url} sent no answer to ${method}`)
    if (msg.error) throw new McpError(msg.error.message, msg.error.code, msg.error.data)
    return msg.result
  }

  protected override received(msg: Rpc, reply: (m: Rpc) => void) {
    if (typeof msg.method === 'string') super.received(msg, reply)
  }

  protected override write(msg: Rpc) {
    void this.post(msg, 30000).catch(() => {})
  }

  override async notify(method: string, params?: unknown): Promise<void> {
    const r = await this.post({ jsonrpc: '2.0', method, ...(params ? { params: params as any } : {}) }, 30000)
    await r.body?.cancel().catch(() => {})
  }

  override close() {
    // end a legacy session; a server that keeps none answers 405, which is fine
    if (this.session) fetch(this.url, { method: 'DELETE', headers: { 'mcp-session-id': this.session, 'mcp-protocol-version': this.version } }).catch(() => {})
  }
}
