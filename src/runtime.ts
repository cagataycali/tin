// The Tin runtime: everything a compiled module imports from its host.
//
// It provides two loops:
//   - the event loop — the host's own (Node or the browser). Tasks suspend
//     with WebAssembly JSPI, so Tin code is written in direct style.
//   - the agent loop — model -> tools -> model, until the model answers.
//
// The same file runs under Node and in the browser.
//
// An agent answers one question at a time; later ones wait their turn, first come, first served (ask). A question
// works for a chain of frames (the questions it is part of, TaskRecord.frame, inherited by tool calls, handlers and
// spawned tasks): a call that would wait for itself is refused, agents nest at most MAX_AGENT_DEPTH deep, and while a
// question runs the conversation belongs to it: save() answers with what came before it, reset() waits for its end,
// restore() is refused. A question that ends without an answer, however it ends (a failure, a panic, its task
// stopped), keeps what its tools did (settleHistory): every history is one a provider accepts, with one result for every
// tool call. When the model could not take the conversation, what unanswered questions left in it is cut short
// (shortenEnded). A.with {...} gives a value of its own for the same agent, which holds the options of the first
// question asked through it. While tools run, their results stand in the history as "interrupted" until they come in. A stopped
// task's question ends at once: what it was waiting for is no longer waited for. The loop written in Tin for WASI and native (src/wasi-agents.ts, wasi-shim/src/agents.rs)
// keeps the same rules in the same words.
//
// Telemetry (RuntimeOptions.telemetry, src/otel.ts): when set, every agent question is an invoke_agent
// span with a chat span per model turn and an execute_tool span per tool call (OpenTelemetry GenAI
// conventions). The parent travels on TaskRecord.span, so tasks and tools started under a span inherit
// it; without telemetry askNow is askLoop and nothing else changes.

import { fetchErrorText, socketErrorText } from './net-errors.ts'
import { badPath, EXEC_UNAVAILABLE, FS_UNAVAILABLE } from './fs-host.ts'

/** assertSnapshot outside tin test (the same words as wasi-shim tin_snapshot) */
export const SNAPSHOT_UNAVAILABLE = 'assertSnapshot works under tin test on the JS host, not in a --target wasi or --native build (its snapshots are files next to the test file)'
import type { ExecOptions, FsHost, ProcHandle } from './fs-host.ts'
import type { AgentMeta, Meta, TypeDesc } from './ir.ts'
import { mockChat, unreadable } from './models.ts'
import { OOM_FLAG, OOM_MAGIC } from './host.ts'
import type { Block, ChatContext, ChatRequest, ChatResponse, Message, ModelResolver, ToolSpec } from './models.ts'
import { Player, RecordedFailure, requestKey, TapeMismatch } from './tape.ts'
import { SQLITE_UNAVAILABLE, sqliteAnswer } from './sqlite-host.ts'
import { actionDeclarations, actionGuide, actionViolation, callable, CODE_FUEL, externViolation, RUN_CODE } from './action.ts'
import { inTurn } from './approve-policy.ts'
import type { Capabilities } from './caps.ts'
import type { Tape } from './tape.ts'
import { HOST } from './host.ts'
import { VoicePanic, voiceImports } from './voice-host.ts'
import type { VoiceHost } from './voice-host.ts'
import { SpanKind, SECRET_NAME } from './otel.ts'
import type { Span, Telemetry } from './otel.ts'
import { RobotTable, type RobotHost } from './robot-host.ts'
import { MESH_ID, checkPublishKey, checkSubscribeKey, type MeshHost } from './mesh-host.ts'
import { PolicyTable } from './robot-policy.ts'
import { openLeases } from './robot-agidiy.ts'
import type { WsHost } from './ws-hub.ts'
import { ROBOTS } from './robots.ts'
import { providerOf, responseAttrs, Usage, messagesJson, requestContentAttrs, outputContentAttrs, chatMetrics, agentMetrics, toolMetrics, robotMetrics } from './otel-genai.ts'

/** std spanAttr and the robot run loop's batches (src/robot-prelude.ts), with the same rules as the WASI/native tracer
 * (src/wasi-otel.ts): "#key" an integer, "!key" a boolean, error.type marks the span failed; "@event" one event
 * "name\tk=v…[\t@t=<unix ms>]", "@events" several (one per line), "@attrs" several "key\tvalue" lines. */
function userAttr(span: Span, key: string, val: string): void {
  if (key === '@attrs') { for (const l of val.split('\n')) { const i = l.indexOf('\t'); if (i > 0) userAttr(span, l.slice(0, i), l.slice(i + 1)) } return }
  if (key === '@events') { for (const l of val.split('\n')) if (l) userAttr(span, '@event', l); return }
  if (key === '@event') {
    const [name, ...kv] = val.split('\t')
    const attrs: Record<string, string> = {}
    let at: bigint | undefined
    for (const x of kv) { const i = x.indexOf('='); if (x.startsWith('@t=')) at = BigInt(Math.round(Number(x.slice(3)) * 1000)) * 1000n; else if (i > 0) attrs[x.slice(0, i)] = x.slice(i + 1) }
    span.event(name, attrs)
    if (at !== undefined && span.events.length) span.events[span.events.length - 1].time = at
    return
  }
  if (key.startsWith('#') && /^-?\d+$/.test(val.trim())) span.set(key.slice(1), Number(val))
  else if (key.startsWith('!') && (val === 'true' || val === 'false')) span.set(key.slice(1), val === 'true')
  else span.set(key, val)
  if (key === 'error.type') span.status = { code: 2 }
}

export class TinPanic extends Error {
  constructor(message: string) {
    // keep enough frames for tinBacktrace to reach main through a few dozen calls
    const limit = (Error as any).stackTraceLimit
    ;(Error as any).stackTraceLimit = 64
    super(message)
    ;(Error as any).stackTraceLimit = limit
  }
}

/**
 * Code that may have to wait, written once for both cases: a generator that yields what it waits
 * for. \`drive\` runs it synchronously while every yielded value is ready (not a Promise), and
 * switches to awaiting at the first Promise. So the agent loop with the mock model and sync tools
 * never suspends the calling task, and with a real model it is the async loop it always was.
 */
type Steps<T> = Generator<unknown, T, any>
const isPromise = (x: unknown): x is Promise<any> => typeof (x as any)?.then === 'function'
function drive<T>(gen: Steps<T>): T | Promise<T> {
  let r = gen.next()
  while (!r.done) {
    if (isPromise(r.value)) return finish(gen, r.value)
    r = gen.next(r.value)
  }
  return r.value
}
async function finish<T>(gen: Steps<T>, first: Promise<unknown>): Promise<T> {
  let pending: unknown = first
  for (;;) {
    let value: unknown
    let failed = false
    try {
      value = await pending
    } catch (e) {
      failed = true
      value = e
    }
    // a failure is thrown into the generator at its yield, where it may be caught
    const r = failed ? gen.throw(value) : gen.next(value)
    if (r.done) return r.value
    pending = r.value
  }
}

/** \`exit(code)\`: the program stops with this status. Passes through tools and tasks like a panic. */
export class TinExit extends Error {
  code: number
  constructor(code: number) {
    super(`exit(${code})`)
    this.code = code
  }
}

/** Thrown into a task to unwind it after `stop()`. Never reaches the program. */
class Stopped extends Error {}

/** A failed agent loop. A plain call panics with it; `A.try(...)` turns it into `Err(AgentError)`. */
class AgentFailure extends TinPanic {
  variant: string
  detail?: string | number
  /** the model could not take the conversation: settleHistory cuts short what unanswered questions left in it */
  shrink?: boolean
  constructor(message: string, variant: string, detail?: string | number) {
    super(message)
    this.variant = variant
    this.detail = detail
  }
}

/** A turn the person running the program stopped (Ctrl-C, RuntimeOptions.interrupt). A plain call answers ""
 * (the conversation keeps only what the turn's tools did); `A.try(...)` gives Err(Failed). */
class TurnStopped extends AgentFailure {
  constructor(label: string) {
    super(`${label}: stopped`, 'Failed', 'stopped')
  }
}

/** What running a tool produced: text for the model, and the typed value for code that called it. */
interface ToolOutcome {
  text: string
  isError: boolean
  value?: any
  /** The tool returns a Result, so an Err is a value, not a failure of the call. */
  typed?: boolean
}

/** What the runtime knows about one task. */
interface TaskRecord {
  /** The task's record in wasm memory; 0 for the main task; negative for tool calls and handlers. */
  id: number
  parent?: TaskRecord
  children: Set<TaskRecord>
  state: 'running' | 'done' | 'stopped'
  finished: boolean
  whenFinished: Promise<void>
  finish: () => void
  /** Wakes the task's pending suspension with an error. */
  cancel?: (e: Error) => void
  /** Called at once when the task is stopped (agent questions running on it end there). */
  stops: Set<() => void>
  /** Telemetry: the span work done by this task is a child of (inherited from the parent task). */
  span?: Span
  /** The budget of the question whose agent-written code is behind this task (inherited, as span is). */
  code?: CodeBudget
  /** The agent question this work is part of (inherited from the parent task). */
  frame?: Frame
  /** Aborted when the task is stopped, made when something first asks for it (signalOf): model requests give up on it. */
  abort?: AbortController
  /** A call from outside (Instance.callTool / askAgent): who asked, handed to `approve` as context.via (inherited). */
  via?: unknown
  /** A call from outside: where its agents' steps go, as tin run --trace prints them (inherited). */
  progress?: (line: string) => void
  /**
   * The bits of the grants its code is inside (src/grants.ts): what the module's __grants held when the task last
   * paused, and what a tool or task the host starts for it begins with (inherited; an agent adds its own bit).
   */
  grants?: number
}

/** `code: true`: what one question's programs share, with the questions their tool calls ask. Their tokens count in the
 *  question's frame (Frame.used), as any helper's do, and no model call starts under a frame that is used up. */
interface CodeBudget {
  /** loop passes and calls left */
  fuel: { left: number }
  /** the tokenBudget that is used up, here or in a question above, when other questions had a part in using it up: the
   *  program's next tool call is refused. undefined while there is room, and when this question's own replies did it
   *  alone (their calls run, as any tool call does) */
  overspent(): number | undefined
}

/** One question being answered, as the work done for it sees it. */
interface Frame {
  agent: AgentInstance
  parent?: Frame
  /** how many questions deep, this one included */
  depth: number
  /** this question's token budget (0 = none), and what it and the questions under it have used */
  max: number
  used: number
}

/** What A.with gave one question. */
type CallOptions = Record<string, unknown> | undefined

/** The question being answered, as the conversation sees it. */
interface Txn {
  /** where it began: this many messages, and this many blocks in the last of them (its text may join it) */
  n0: number
  lastLen: number
  structured: boolean
  /** it has ended: nothing it still waits for may change the conversation */
  done: boolean
}

/** A question waiting for its agent. */
interface Waiter {
  /** the questions the call is part of */
  frame?: Frame
  start(): void
}

export interface RuntimeOptions {
  /** The connections of a server's \`ws "/p" { ... }\` routes (src/ws-hub.ts); absent = wsp_* panic */
  ws?: WsHost
  /** The memory a module that imports one gets (src/serve-pool.ts: a server's pooled memories). */
  memory?: WebAssembly.Memory
  /** The fetch behind std http() (and the providers written in Tin). Default: globalThis.fetch. */
  fetch?: typeof fetch
  /** Receives program output (no newline is added). */
  write?: (text: string) => void
  /** Reads a line from the user. */
  /** The next line the person types; null once input has ended (input() then gives "", readLine() None). */
  input?: (prompt: string) => Promise<string | null>
  /** Environment variable lookup. */
  env?: (name: string) => string | undefined
  /** Where eprint() goes (stderr); without it, to `write`. */
  writeErr?: (s: string) => void
  /** Called once, when the offline mock first stands in for a model that cannot run here (live, or from a tape). */
  onStandIn?: (who: string) => void
  /** Files (readFile, writeFile, listDir...). Without it every file call is an Err (a browser). */
  fs?: FsHost
  /** A clock of the caller's own behind now() and sleep() (milliseconds): tests pace robot runs on it exactly, with no real waiting. */
  clock?: { now(): number; sleep(ms: number): void }
  /** Robot worlds other than the built-in kinematic one (MuJoCo …): src/robot-host.ts. Without it robot_open answers 0 with the reason. */
  robots?: RobotHost
  /** The mesh behind std/mesh (src/mesh-host.ts). Without it every mesh call is an Err naming how to get one. */
  mesh?: MeshHost
  /** What \`args()\` returns: the program's command-line arguments (none in a browser). */
  args?: string[]
  /**
   * Decides whether a `guarded tool fn` may run. Without it, guarded tools are denied. Asked one question at a time:
   * the next call waits until this one's promise settles, or until its asker is stopped. `context.signal` is then
   * aborted: nobody waits for the answer, so the host closes its dialog or prompt. `input` is the decoded arguments
   * the tool will run with (`{ call: "f(1)" }` for `approve f(1)` in code). Only `true` (or `{ ok: true }`) approves;
   * `{ ok: false, why }` denies and tells the model why (src/serve-approve.ts: what would ask instead).
   */
  approve?: (tool: string, input: unknown, context?: { signal: AbortSignal; via?: unknown }) => Promise<Approval>
  /** assertEq failed (just before its panic): the call as written, and both values as text (tin test --json) */
  onAssert?: (call: string, expected: string, actual: string) => void
  /** assertSnapshot: '' when the text matches (or was saved), else why (tin test sets it) */
  snapshot?: (text: string) => string
  /** Resolves when the person running the program stops the agent turn in progress (tin run: Ctrl-C). The model call
   * waiting on it is dropped: a plain agent call answers "", `A.try(...)` gives Err(Failed("stopped")). */
  interrupt?: () => { stopped: Promise<void>; done: () => void }
  /** Model providers. Without it only `model: "mock"` is available. */
  models?: ModelResolver
  /** How long one model request may take, in ms (0 = no limit). Default: TIN_MODEL_TIMEOUT seconds, else 10 minutes. */
  modelTimeoutMs?: number
  /** Write every model response, fetch, input and random number to this tape. */
  record?: Tape
  /** Take those from this tape instead of the outside world. */
  replay?: Tape
  /**
   * With \`replay\`: when the tape has no answer left, go to the outside world (and \`record\` what
   * comes back) instead of stopping. The REPL uses it so earlier entries don't call a model again.
   */
  resume?: boolean
  /** The compiler, so an agent with `code: true` can run the code its model writes. */
  compile?: (src: string, file: string, options: { action: boolean }) => { wasm: Uint8Array; capabilities: Capabilities }
  /** Answers `extern fn` calls (import js / mcp / py; in agent-written code, the agent's tools). `signal` is aborted when
   *  the calling task is stopped. */
  externs?: (name: string, args: Record<string, any>, context?: { signal: AbortSignal }) => Promise<any>
  /** How many loop passes and calls a module compiled with fuel may make; an object is a tank several modules share. */
  fuel?: number | { left: number }
  /** Receives one line per agent-loop step. */
  trace?: (line: string) => void
  /** Talking agents: speech-to-speech providers and the microphone/speaker. Without it only "mock" works, with no devices. */
  voice?: VoiceHost
  /** Every agent's progress as it happens: text as it streams, tool calls and results (server endpoints stream these). */
  events?: (e: AgentEvent) => void
  /** OpenTelemetry (src/otel.ts telemetryFromEnv). Without it no span is made: zero cost. */
  telemetry?: Telemetry
  /** Telemetry: the span the main task runs under (a server request's span), so agent spans are its children. */
  span?: Span
  /**
   * W3C trace context for http() calls made by this module when its own task has no span (the model
   * bridge of tin-models.ts: the chat span lives in the calling runtime). Sent as traceparent/tracestate.
   */
  traceContext?: () => { traceparent?: string; tracestate?: string } | undefined
}

/**
 * A host's answer to an approval question: true approves, false denies. As an object: `why` (a denial's reason) goes
 * into the tool result the model and the client see, and `via` names who decided, for the tin.approve span event
 * (src/serve-approve.ts: env, socket, mcp, none).
 */
export type Approval = boolean | { ok: boolean; why?: string; via?: string }
/** An approval question's outcome inside the runtime. */
type Verdict = { ok: boolean; why?: string; via?: string }
/** The tool result of a guarded call that was not approved, with the reason when the host gave one. */
export const notApproved = (why?: string) => `Tool call not approved${why ? `: ${why}` : ''}. Do not retry it; continue without it.`

/** What \`RuntimeOptions.events\` receives. */
export type AgentEvent =
  | { type: 'text'; agent: string; text: string }
  | { type: 'tool'; agent: string; name: string; input: unknown }
  | { type: 'tool_result'; agent: string; name: string; output: string; ok: boolean }

const WA = WebAssembly as any
const hasHeader = (h: Record<string, string>, name: string) => Object.keys(h).some((k) => k.toLowerCase() === name)
export const hasJSPI = typeof WA.Suspending === 'function' && typeof WA.promising === 'function'
/** Under JSPI a Tin program runs on V8's secondary stacks, 984 KiB by default: about 15,000 nested calls, where a native
 *  build takes millions (512 MiB, src/native/abi.c). V8's growable stacks start small and add segments as calls nest, up
 *  to --stack-size: so every stack, the program's and each task's, may grow to 512 MiB, and a short task costs what it
 *  did. (Fixed 512 MiB stacks would not do: 400,000 short tasks reserve them faster than the GC frees them, and the
 *  address space runs out.) Set once, just before the first stack is made: a flag changed while modules still load
 *  makes V8 turn down Node's compile cache, ~7 ms on every start. The main thread's own JavaScript limit, and a worker's,
 *  do not move. Only on V8 14, where the flags are known (an unknown one is reported on stderr); TIN_STACK=0 leaves
 *  them as they are. */
let stacksRaised = false
function raiseStacks(): void {
  if (stacksRaised) return
  stacksRaised = true
  const proc = (globalThis as { process?: { versions?: { v8?: string }; env?: Record<string, string | undefined>; getBuiltinModule?: (m: string) => unknown } }).process
  if (!proc?.getBuiltinModule || proc.versions?.v8?.split('.')[0] !== '14' || proc.env?.TIN_STACK === '0') return
  const v8 = proc.getBuiltinModule('node:v8') as { setFlagsFromString(f: string): void }
  v8.setFlagsFromString('--experimental-wasm-growable-stacks')
  v8.setFlagsFromString('--stack-size=524288')
}
const DEFAULT_MAX_TURNS = 20
const MODEL_TIMEOUT_MS = 600_000
/** How deep agents may ask agents (wasi-shim/src/agents.rs MAX_DEPTH). */
const MAX_AGENT_DEPTH = 16
/** Ends the history of a question that ran tools and gave no answer (wasi-agents.ts __tin_settle). */
const ENDED_NOTE = '(That question ended without an answer. The tool calls above did run, except where a result says it may not have.)'
/** In place of a long result the model could not take. */
const REMOVED_RESULT = '(result removed: the model could not take the conversation with it)'
/** The result of a call whose question ended before the call did (wasi-agents.ts __tin_interrupted). */
const INTERRUPTED = 'interrupted: the question ended before this call finished; it may or may not have taken effect'
const LONG_RESULT = 1000
/** An unanswered question that is still longer than this (JSON text) after that is cut to a short record. */
const LONG_RECORD = 2000
/** The characters of its question a short record keeps. */
const RECORD_PROMPT = 500
/** What the loop itself puts in a user message: not where a question begins (wasi-agents.ts __tin_asked). */
const NUDGES = ['Your last reply was empty. Reply with your final answer.', 'Reply by calling the `answer` tool with your final answer.', 'That was not a valid answer (']
const enc = new TextEncoder()
const dec = new TextDecoder()

/** The digest import (src/host.ts digest) by node:crypto: the algorithm of each kind (src/prelude.ts hashing), an HMAC
 *  for kinds 4 and 5. Where there is no node:crypto (a browser: no synchronous hash there) the import answers 0 and the
 *  module's own Tin code does the work, with the same bytes. So it does for fewer than DIGEST_SHORT bytes: a call into
 *  node:crypto costs about what the module's code takes for two blocks (measured on Node 26: at 128 bytes the two are
 *  even, at 12 bytes an HMAC-SHA256 is a quarter faster in the module than through createHmac, at 64 KiB 9 times slower). */
const DIGEST_ALGS = ['', 'sha1', 'sha256', 'sha512', 'sha256', 'sha512', 'keccak-256']
const DIGEST_SHORT = 128
interface NodeHashes {
  hash?: (alg: string, data: Uint8Array, enc: 'buffer') => Uint8Array
  createHash(alg: string): { update(d: Uint8Array): { digest(): Uint8Array } }
  createHmac(alg: string, key: Uint8Array): { update(d: Uint8Array): { digest(): Uint8Array } }
  getHashes(): string[]
}
/** node:crypto and the algorithms it has, looked up at the first digest; null without one */
let nodeHashes: { c: NodeHashes; has: Set<string> } | null | undefined
function digestHashes(): typeof nodeHashes {
  if (nodeHashes !== undefined) return nodeHashes
  const proc = (globalThis as { process?: { getBuiltinModule?: (m: string) => unknown } }).process
  const c = proc?.getBuiltinModule?.('node:crypto') as NodeHashes | undefined
  return (nodeHashes = c ? { c, has: new Set(c.getHashes()) } : null)
}

/**
 * The bytes_encode / bytes_decode imports (src/host.ts): a leading part of a base64 (kind 0) or hex (kind 1) encoding by
 * the engine's own Uint8Array methods (toBase64, setFromBase64, setFromHex: V8 14, Firefox 133, Safari 18.2), which are
 * several times faster than the prelude's loops in wasm. The answer is how much of the input was done; 0 leaves it all
 * to the prelude, which also reports every error. So a part is taken only when it is exactly what the prelude makes: a
 * decode the engine read differently (whitespace it skipped, padding inside, a character of neither alphabet, the two
 * alphabets mixed) is 0. Not for short input, where the call costs more than it saves, nor hex encoding (V8's toHex is
 * slower than the prelude's).
 */
const CODEC_MIN = 512
const U8 = Uint8Array.prototype as unknown as Record<string, ((...a: any[]) => any) | undefined>
export function bytesEncode(memory: ArrayBuffer, kind: number, src: number, n: number, dst: number): number {
  if (kind !== 0 || n < CODEC_MIN || !U8.toBase64) return 0
  const k = n - (n % 3)
  const text: string = U8.toBase64.call(new Uint8Array(memory, src, k))
  return enc.encodeInto(text, new Uint8Array(memory, dst, (k / 3) * 4)).written === (k / 3) * 4 ? k : 0
}
export function bytesDecode(memory: ArrayBuffer, kind: number, src: number, n: number, dst: number): number {
  const set = kind === 0 ? U8.setFromBase64 : kind === 1 ? U8.setFromHex : undefined
  if (n < CODEC_MIN || !set) return 0
  const k = kind === 0 ? n - (n % 4) : n - (n % 2)
  const text = dec.decode(new Uint8Array(memory, src, k))
  const out = new Uint8Array(memory, dst, kind === 0 ? (k / 4) * 3 : k / 2)
  for (const alphabet of kind === 0 ? ['base64', 'base64url'] : ['hex']) {
    try {
      const r = kind === 0 ? set.call(out, text, { alphabet }) : set.call(out, text)
      if (r.read === k && r.written === out.length) return k
    } catch {
      // a character the engine does not take: the next alphabet, else the prelude's own loops, which name it
    }
  }
  return 0
}

interface AgentInstance {
  meta: AgentMeta
  /** tools lent for the question being asked (Robot.ask: a robot's verbs), by index into meta.tools */
  lent?: number[]
  model: string
  system: string
  /** \`system:\` as a Tin closure, run before every model call (0 = it is the string \`system\`) */
  systemFn?: number
  maxTurns: number
  /** Tokens (input + output) one question may use; 0 = no limit. */
  maxTokens: number
  on: { text: number; toolCall: number; toolResult: number }
  messages: Message[]
  turns: number
  tokens: number
  /** questions waiting for this one to be answered, oldest first */
  queue: Waiter[]
  /** the question being answered: where it began in the conversation (the blocks its first text may have joined) */
  txn?: Txn
  /** reset() was called while a question ran: it takes effect when that question ends */
  resetPending?: boolean
  /** what the last model call reported (A.lastReply(): replyInfo) */
  lastReply?: Record<string, unknown>
  /** request options from the declaration (src/agent-opts.ts) */
  options?: Record<string, unknown>
  /** \`telemetry:\` from the declaration: span attributes, sampling of new traces, content capture */
  telemetry?: { attributes?: Record<string, string>; sample?: number; content?: boolean }
  /** A question is being answered (later ones wait in \`queue\`). */
  busy?: boolean
}

const PARTS = '\u0000tin-parts\u0000'
/** A question as content blocks: plain text, or the parts of A.ask([text(...), image(...)]) (prelude __parts_prompt). */
export function promptBlocks(prompt: string): Block[] {
  if (!prompt.startsWith(PARTS)) return [{ type: 'text', text: prompt }]
  return (JSON.parse(prompt.slice(PARTS.length)) as Record<string, unknown>[]).map((b) => (b.type === 'text' && Object.keys(b).length === 2 ? { type: 'text', text: String(b.text) } : { type: 'part', block: b }))
}

/** Whether each tool call is answered by the message after it, and each result answers one (wasi-agents.ts __tin_paired). */
function paired(messages: Message[]): boolean {
  let open: string[] = []
  for (const m of messages) {
    const calls = m.content.flatMap((b) => (b.type === 'tool_use' ? [b.id] : []))
    const results = m.content.flatMap((b) => (b.type === 'tool_result' ? [b.id] : []))
    if ((m.role === 'user' && calls.length) || (m.role === 'assistant' && results.length)) return false
    if (results.length !== open.length || !open.every((id) => results.includes(id))) return false
    if (new Set(calls).size !== calls.length) return false
    open = calls
  }
  return !open.length
}

/**
 * The model could not take the conversation: what every unanswered question left in it (ENDED_NOTE ends one) is cut
 * short, in place. Its long results are removed; one that is still long becomes a record: the start of the question and
 * the names of the tools it called. So a question that filled the context does not keep the agent from the next one.
 * wasi-agents.ts __tin_shorten is the same rule.
 */
function shortenEnded(messages: Message[]): void {
  const said = (text: string): Block => ({ type: 'text', text })
  const asked = (b: Block) => b.type !== 'tool_result' && !(b.type === 'text' && NUDGES.some((n) => b.text.startsWith(n)))
  for (let end = messages.length - 1; end >= 0; end--) {
    const note = messages[end]
    if (note.role !== 'assistant' || note.content.length !== 1 || note.content[0].type !== 'text' || note.content[0].text !== ENDED_NOTE) continue
    let start = end - 1
    while (start >= 0 && !(messages[start].role === 'user' && messages[start].content.some(asked))) start--
    if (start < 0) continue
    // (results in the message the question begins in answer the question before it)
    let span = messages.slice(start, end + 1).map((m, i) => (i === 0 ? m : { ...m, content: m.content.map((b) => (b.type === 'tool_result' && b.text.length > LONG_RESULT ? { ...b, text: REMOVED_RESULT } : b)) }))
    if (JSON.stringify(span).length > LONG_RECORD) {
      const calls = new Map<string, number>()
      for (const m of span) for (const b of m.content) if (b.type === 'tool_use' && b.name !== 'answer') calls.set(b.name, (calls.get(b.name) ?? 0) + 1)
      const short = (b: Block): Block => {
        if (b.type !== 'text') return said('(an image or a document, removed)')
        const chars = Array.from(b.text)
        return chars.length > RECORD_PROMPT ? said(`${chars.slice(0, RECORD_PROMPT).join('')}…`) : b
      }
      const first = span[0].content
      span = [
        { role: 'user', content: [...first.filter((b) => b.type === 'tool_result'), ...first.filter((b) => b.type !== 'tool_result').map(short)] },
        { role: 'assistant', content: [said(`(That question ended without an answer: the model could not take the conversation with it, so its tool calls and results are gone. It called: ${[...calls].map(([name, n]) => (n > 1 ? `${name} (${n} times)` : name)).join(', ')}.)`)] },
      ]
    }
    messages.splice(start, end - start + 1, ...span)
    end = start
  }
}

/** Every call of a reply has an id of its own: some servers repeat one, and then refuse the history they caused. The
 *  provider's own blocks (raw) still hold the repeated ids, so they are not sent back. (wasi-agents.ts __tin_distinct) */
function distinctCalls(res: ChatResponse): void {
  const ids = res.content.flatMap((b) => (b.type === 'tool_use' ? [b.id] : []))
  if (new Set(ids).size === ids.length) return
  const taken = new Set(ids)
  const seen = new Set<string>()
  res.content = res.content.map((b) => {
    if (b.type !== 'tool_use') return b
    if (!seen.has(b.id)) return seen.add(b.id), b
    let n = 2
    while (taken.has(`${b.id}_${n}`)) n++
    const id = `${b.id}_${n}`
    taken.add(id)
    return { ...b, id }
  })
  res.raw = undefined
}

/**
 * The reply came without the provider's token counts. A real call always reads some input, and a reply that says or
 * calls something has written some output, so a zero on either side means that side was not reported.
 */
function unreported(res: ChatResponse): boolean {
  return res.inputTokens <= 0 || (res.outputTokens <= 0 && res.content.some((b) => b.type === 'tool_use' || (b.type === 'text' && b.text !== '')))
}

/** What A.lastReply() reads (prelude ModelReply): the reply's ids, stop reason and usage, as one JSON object. */
export function replyInfo(res: ChatResponse): Record<string, unknown> {
  const out: Record<string, unknown> = { stop: res.stop, input: res.inputTokens, output: res.outputTokens }
  for (const k of ['responseId', 'responseModel', 'stopReason', 'stopSequence', 'cacheReadTokens', 'cacheWriteTokens', 'reasoningTokens', 'usage', 'citations', 'extra'] as const) if (res[k] !== undefined) out[k] = res[k]
  return out
}

/** Whether a reply's raw blocks carry anything its content doesn't (see the tape writer in askLoop). */
export function rawNeeded(raw: unknown): boolean {
  // Bedrock Converse keeps its blocks as { converse: [...] }
  if (raw && typeof raw === 'object' && !Array.isArray(raw) && Array.isArray((raw as { converse?: unknown }).converse)) raw = (raw as { converse: unknown[] }).converse
  // Gemini keeps its parts as { gemini: [...] }: needed when a part holds more than text or a call
  // (a thoughtSignature Gemini 3 wants back, thoughts, executableCode, codeExecutionResult)
  if (raw && typeof raw === 'object' && !Array.isArray(raw) && Array.isArray((raw as { gemini?: unknown }).gemini))
    return (raw as { gemini: unknown[] }).gemini.some((p) => !!p && typeof p === 'object' && Object.keys(p).some((k) => k !== 'text' && k !== 'functionCall'))
  if (!Array.isArray(raw)) return false
  return raw.some((b) => {
    if (!b || typeof b !== 'object') return false
    const t = (b as { type?: unknown }).type
    if (t === undefined) return Object.keys(b).some((k) => k !== 'text' && k !== 'toolUse')
    return t !== 'text' && t !== 'tool_use'
  })
}

// A server reads its module's metadata on every request (one fresh instance each): parse it once per Module.
// It is frozen, so the one copy every instance shares can never carry state from one request to the next
// (in strict mode a write throws instead).
const metaCache = new WeakMap<WebAssembly.Module, Meta>()
const deepFreeze = <T>(v: T): T => {
  if (v && typeof v === 'object' && !Object.isFrozen(v)) {
    Object.freeze(v)
    for (const x of Object.values(v)) deepFreeze(x)
  }
  return v
}
/** An async host import, wrapped in WebAssembly.Suspending only if the module imports it (instantiate). */
class LazySuspending {
  what: string
  f: (...args: number[]) => unknown
  constructor(what: string, f: (...args: number[]) => unknown) {
    this.what = what
    this.f = f
  }
}
/**
 * The instance at once, where the host allows it (Node, a worker): the promise of WebAssembly.instantiate costs a turn
 * of the event loop and more work than the instance itself, once per server request. A browser's main thread refuses a
 * module of more than a few KiB this way (RangeError): there it is the promise.
 */
function instanceOf(module: WebAssembly.Module, imports: WebAssembly.Imports): WebAssembly.Instance | undefined {
  try {
    return new WebAssembly.Instance(module, imports)
  } catch (e) {
    if (e instanceof RangeError) return undefined
    throw e
  }
}
const importCache = new WeakMap<WebAssembly.Module, { names: string[]; voice: boolean }>()
/** The host functions a module imports (module `tin`), and whether any is a voice agent's or audio's. */
function importsOf(module: WebAssembly.Module): { names: string[]; voice: boolean } {
  let hit = importCache.get(module)
  if (!hit) {
    const names = WebAssembly.Module.imports(module).filter((i) => i.module === 'tin' && i.name !== '__memory').map((i) => i.name)
    hit = { names, voice: names.some((n) => n.startsWith('voice_') || n.startsWith('audio_')) }
    importCache.set(module, hit)
  }
  return hit
}

export function readMeta(module: WebAssembly.Module): Meta {
  const hit = metaCache.get(module)
  if (hit) return hit
  const sections = WebAssembly.Module.customSections(module, 'tin.meta')
  if (!sections.length) throw new Error('not a Tin module: no tin.meta section')
  const meta = deepFreeze(JSON.parse(dec.decode(sections[0])) as Meta)
  metaCache.set(module, meta)
  return meta
}

/** How Tin prints a float: so that it reads back as a float. A whole number below 1e16 keeps its `.0` (3.0,
 *  1000000000000000.0); from 1e16, where a double no longer holds every whole number, the shortest digits go in
 *  exponent form (1e+16, 1.2345678901234568e+20), as JavaScript does from 1e21; anything else as JavaScript prints it. */
export function formatFloat(v: number): string {
  if (Number.isNaN(v)) return 'NaN'
  if (!Number.isFinite(v)) return v > 0 ? 'inf' : '-inf'
  if (Math.abs(v) >= 1e16) {
    const s = String(v)
    if (s.includes('e')) return s
    // below 1e21 JavaScript lays the digits out in full, and every such double is whole: 123456789012345680000
    const neg = s.startsWith('-')
    const d = neg ? s.slice(1) : s
    const sig = d.replace(/0+$/, '')
    return `${neg ? '-' : ''}${sig[0]}${sig.length > 1 ? '.' + sig.slice(1) : ''}e+${d.length - 1}`
  }
  if (Number.isInteger(v)) return v.toFixed(1)
  return String(v)
}

export function formatDuration(ms: number): string {
  const trim = (n: number) => String(Number(n.toFixed(3)))
  const abs = Math.abs(ms)
  if (abs === 0) return '0ms'
  // the largest unit that shows the value exactly with at most 3 decimals: 90s is 1.5min, but
  // 61s stays 61s (not 1.017min) and 1h + 1ms is 3600.001s, so what prints is what the value is
  for (const [u, name] of DURATION_UNITS) {
    if (abs < u) continue
    if (abs < 1) break
    const shown = Number((ms / u).toFixed(3)) * u
    if (Math.abs(shown - ms) <= 1e-9 * abs) return trim(ms / u) + name
  }
  // no unit shows it exactly (1s / 3): the largest unit, rounded
  if (abs < 1) return trim(ms * 1000) + 'us'
  // NaN compares false with every unit: it stays in hours, as before
  const [u, name] = DURATION_UNITS.find(([u]) => abs >= u) ?? DURATION_UNITS[0]
  return trim(ms / u) + name
}

/**
 * The text a tool input may give for a number (a model writes "5" for 5): a decimal integer, or a JSON number, with
 * only space, tab, CR or LF around it. Not Number()'s grammar (hex, "Infinity", Unicode spaces), so the hosts without
 * JS, which read numbers in Tin (src/wasi-agents.ts NUMTEXT_HELPER), accept exactly the same strings.
 */
const DECIMAL = /^[ \t\n\r]*-?[0-9]+[ \t\n\r]*$/
const JSON_NUMBER = /^[ \t\n\r]*-?(?:0|[1-9][0-9]*)(?:\.[0-9]+)?(?:[eE][+-]?[0-9]+)?[ \t\n\r]*$/

const DURATION_UNITS: [number, string][] = [[3600000, 'h'], [60000, 'min'], [1000, 's'], [1, 'ms']]

/** JSON Schema for a Tin type, derived from the compiler's type descriptors. */
export function schemaOf(types: TypeDesc[], id: number, active: Set<number> = new Set()): any {
  const t = types[id]
  if (active.has(id)) return {} // recursive type: stop expanding
  const props = (fields: { name: string; type: number; doc?: string }[]) => {
    const properties: Record<string, any> = {}
    const required: string[] = []
    for (const f of fields) {
      if (f.name.startsWith('__')) continue // the standard library's own fields (Map's index)
      const ft = types[f.type]
      const optional = ft.k === 'enum' && ft.base === 'Option'
      const schema = schemaOf(types, f.type, next)
      properties[f.name] = f.doc ? { ...schema, description: f.doc } : schema
      if (!optional) required.push(f.name)
    }
    return { properties, required }
  }
  const next = new Set(active).add(id)
  switch (t.k) {
    case 'int':
      return { type: 'integer' }
    case 'i64':
      return { type: 'string', pattern: '^-?[0-9]+$', description: 'A 64-bit integer, written as a decimal string' }
    case 'float':
      return { type: 'number' }
    case 'duration':
      return { type: 'number', description: 'A duration in milliseconds' }
    case 'frequency':
      return { type: 'number', description: 'A frequency in hertz' }
    case 'angle':
      return { type: 'number', description: 'An angle in radians' }
    case 'bool':
      return { type: 'boolean' }
    case 'char':
      return { type: 'string', minLength: 1, maxLength: 2, description: 'One character' }
    case 'string':
      return { type: 'string' }
    case 'void':
      return { type: 'null' }
    case 'array':
      return { type: 'array', items: schemaOf(types, t.elem, next) }
    case 'struct': {
      if (t.std === 'map') {
        // a Map is a JSON object when its keys are strings, else a list of [key, value] pairs
        const kf = t.fields.find((f) => f.name === '__keys')!
        const vf = t.fields.find((f) => f.name === '__vals')!
        const kt = (types[kf.type] as { elem: number }).elem
        const vt = (types[vf.type] as { elem: number }).elem
        if (types[kt].k === 'string') return { type: 'object', additionalProperties: schemaOf(types, vt, next) }
        return { type: 'array', items: { type: 'array', prefixItems: [schemaOf(types, kt, next), schemaOf(types, vt, next)], minItems: 2, maxItems: 2 } }
      }
      if (t.std === 'set') {
        const inner = types[t.fields[0].type] as Extract<TypeDesc, { k: 'struct' }>
        const kt = (types[inner.fields.find((f) => f.name === '__keys')!.type] as { elem: number }).elem
        return { type: 'array', items: schemaOf(types, kt, next), uniqueItems: true }
      }
      const { properties, required } = props(t.fields)
      return { type: 'object', ...(t.doc ? { description: t.doc } : {}), properties, required, additionalProperties: false }
    }
    case 'enum': {
      // a Json value is any JSON, as it is: no shape asked for
      if (t.base === 'Json') return { description: 'Any JSON value' }
      if (t.base === 'Option') return schemaOf(types, t.variants[0].fields[0].type, next)
      if (t.variants.every((v) => !v.fields.length)) return { type: 'string', enum: t.variants.map((v) => v.name), ...(t.doc ? { description: t.doc } : {}) }
      return {
        ...(t.doc ? { description: t.doc } : {}),
        anyOf: t.variants.map((v) => {
          const { properties, required } = props(v.fields)
          return { type: 'object', properties: { type: { type: 'string', enum: [v.name] }, ...properties }, required: ['type', ...required], additionalProperties: false }
        }),
      }
    }
  }
}

/**
 * A call into an instance from outside (an MCP client, a server endpoint). It runs as a task of its own, so several run
 * at once and each can be stopped alone.
 */
export interface OutsideCall {
  /** Aborted: the call's task is stopped (and everything it started); the call rejects. */
  signal?: AbortSignal
  /** Who asked, handed to `approve` as `context.via` for every approval this call needs (src/mcp-server.ts McpCall). */
  via?: unknown
  /** Each step of the call's agents (turns, tool calls, results): the lines tin run --trace prints. */
  progress?: (line: string) => void
}

export interface Instance {
  meta: Meta
  /** Runs `main` (or another export, such as a test) and resolves when every task has finished. */
  run(entry?: string): Promise<void>
  /** The JSON Schema of each tool, as sent to the model. */
  toolSpecs(): ToolSpec[]
  /** Call one `tool fn` from outside (tin mcp): input checked against its types, guarded tools ask `approve`. */
  callTool(name: string, input: unknown, call?: OutsideCall): Promise<{ text: string; isError: boolean; value?: unknown }>
  /** Ask a top-level agent from outside (a server endpoint): its reply, with what the question cost. */
  askAgent(name: string, prompt: string, call?: OutsideCall): Promise<{ text: string; turns: number; tokens: number }>
  /** Run voice agent \`name\` like \`Name.talk(mic(), speaker())\` on this instance's voice host: the transcript. */
  talkAgent(name: string): Promise<string>
  /** Run server route \`index\` with a request (JS data shaped like \`Request\`): its result as JS data. */
  callRoute(index: number, req: unknown): Promise<unknown>
  /** Run one ws handler connection (__ws<i> with its hub handle) as its own task, to its end (close handled). */
  runWs(name: string, h: number): Promise<void>
  /** Bytes of wasm memory now (it never shrinks). */
  memoryBytes(): number
  /**
   * Give the instance up (a server request nobody waits for): every task is stopped, so no further model call or tool
   * runs, model requests in flight are aborted, connections and processes it opened are closed, and calls in progress
   * reject. The instance is not used again.
   */
  stop(): void
  /**
   * Make the instance what a fresh one of the same module would be, for the next call (a server reuses it for its next
   * request, src/serve.ts). Only a module that exports its heap pointer as `__heap` (src/serve-pool.ts gives it one
   * when every host import it has finishes inside the call): its memory below the first heap address is put back as
   * instantiation left it, the rest up to the heap's top is zeroed, and its globals start over. false (and the instance
   * must not be used again) when that cannot be told apart from a fresh one for sure: the memory grew, something it
   * started is still running, it was stopped, or a call failed.
   */
  recycle(): boolean
}

export async function instantiate(wasm: Uint8Array | WebAssembly.Module, opts: RuntimeOptions = {}): Promise<Instance> {
  const module = wasm instanceof WebAssembly.Module ? wasm : await WebAssembly.compile(wasm as BufferSource)
  const meta = readMeta(module)
  const types = meta.types
  // with a declared server, Response is the serve prelude's: its body goes out as bytes (toJS). The server a build adds
  // to a file without one (ServerMeta.implicit) has no routes, so a type named Response there is the program's own
  const rawResponse = !!meta.server && !meta.server.implicit
  const write = opts.write ?? (() => {})
  let ex: any
  const started = performance.now()

  // ── memory access ──────────────────────────────────────────────────────
  // one DataView/byte view per memory buffer: memory.grow detaches the old buffer, so check it
  let dv: DataView | undefined
  let u8: Uint8Array | undefined
  const view = () => (dv && dv.buffer === ex.memory.buffer ? dv : (dv = new DataView(ex.memory.buffer)))
  const bytesView = () => (u8 && u8.buffer === ex.memory.buffer ? u8 : (u8 = new Uint8Array(ex.memory.buffer)))
  // pointers are unsigned: past 2 GB a wasm i32 arrives in JS as a negative number (>>> 0 makes it the address)
  const getI32 = (p: number) => view().getInt32(p >>> 0, true)
  const setI32 = (p: number, v: number) => view().setInt32(p >>> 0, v, true)
  const readStr = (p: number): string => {
    p >>>= 0
    const n = getI32(p)
    if (n <= 64) {
      // short ASCII strings (prompts, names, numbers): built directly, no TextDecoder call
      const m = bytesView()
      let ascii = true
      for (let i = p + 4; i < p + 4 + n; i++) if (m[i] > 0x7f) { ascii = false; break }
      if (ascii) return String.fromCharCode.apply(null, m.subarray(p + 4, p + 4 + n) as unknown as number[])
    }
    return dec.decode(new Uint8Array(ex.memory.buffer, p + 4, n))
  }
  const newStr = (s: string): number => {
    // short ASCII strings (names, numbers, JSON from tools) are copied byte by byte: no encoder call
    const n = s.length
    if (n <= 256) {
      let ascii = true
      for (let i = 0; i < n; i++) if (s.charCodeAt(i) > 0x7f) { ascii = false; break }
      if (ascii) {
        const p = ex.__alloc(4 + n) >>> 0
        setI32(p, n)
        const m = bytesView()
        for (let i = 0; i < n; i++) m[p + 4 + i] = s.charCodeAt(i)
        return p
      }
    }
    const bytes = enc.encode(s)
    const p = ex.__alloc(4 + bytes.length) >>> 0
    setI32(p, bytes.length)
    bytesView().set(bytes, p + 4)
    return p
  }
  // raw bytes in and out (Bytes on the Tin side: not necessarily UTF-8)
  let sqliteLast = ''
  const readRaw = (p: number): Uint8Array => new Uint8Array(ex.memory.buffer, (p >>> 0) + 4, getI32(p)).slice()
  const newRaw = (b: Uint8Array): number => {
    const p = ex.__alloc(4 + b.length) >>> 0
    setI32(p, b.length)
    bytesView().set(b, p + 4)
    return p
  }
  const wide = (t: TypeDesc) => t.k === 'float' || t.k === 'duration' || t.k === 'frequency' || t.k === 'angle'
  const slotSize = (t: TypeDesc) => (wide(t) || t.k === 'i64' ? 8 : 4)
  // array elements: a bool takes one byte there (4 in a struct field or a variable)
  const elemSize = (t: TypeDesc) => (t.k === 'bool' ? 1 : slotSize(t))
  const readEl = (p: number, t: TypeDesc): any => (t.k === 'bool' ? bytesView()[p] : readSlot(p, t))
  const writeEl = (p: number, t: TypeDesc, v: any) => (t.k === 'bool' ? (bytesView()[p] = v ? 1 : 0) : writeSlot(p, t, v))
  const readSlot = (p: number, t: TypeDesc): any => (t.k === 'i64' ? view().getBigInt64(p >>> 0, true) : wide(t) ? view().getFloat64(p >>> 0, true) : getI32(p))
  const writeSlot = (p: number, t: TypeDesc, v: any) => (t.k === 'i64' ? view().setBigInt64(p >>> 0, BigInt(v), true) : wide(t) ? view().setFloat64(p >>> 0, v, true) : setI32(p, v))

  // ── Tin value <-> JSON ─────────────────────────────────────────────────
  // An i64 crosses as a decimal string (JSON numbers are exact only to 2^53), or as a BigInt
  // when \`big\` is set: the \`import js\` boundary, where JavaScript has BigInt.
  const toJS = (v: any, id: number, big = false): any => {
    const t = types[id]
    switch (t.k) {
      case 'i64':
        return big ? BigInt(v) : String(v)
      case 'int':
      case 'float':
      case 'duration':
      case 'frequency':
      case 'angle':
        return v
      case 'bool':
        return v !== 0
      case 'char':
        return String.fromCodePoint(v)
      case 'string':
        return readStr(v)
      case 'void':
        return null
      case 'array': {
        const len = getI32(v)
        const data = getI32(v + 8)
        const et = types[t.elem]
        const out = []
        for (let i = 0; i < len; i++) out.push(toJS(readEl(data + i * elemSize(et), et), t.elem, big))
        return out
      }
      case 'struct': {
        if (t.std) {
          const m = t.std === 'set' ? readSlot(v + t.fields[0].off, types[t.fields[0].type]) : v
          const mt = (t.std === 'set' ? types[t.fields[0].type] : t) as Extract<TypeDesc, { k: 'struct' }>
          const kf = mt.fields.find((f) => f.name === '__keys')!
          const vf = mt.fields.find((f) => f.name === '__vals')!
          const keys: any[] = toJS(readSlot(m + kf.off, types[kf.type]), kf.type, big)
          if (t.std === 'set') return keys
          const vals: any[] = toJS(readSlot(m + vf.off, types[vf.type]), vf.type, big)
          const kt = (types[kf.type] as { elem: number }).elem
          if (types[kt].k === 'string') return Object.fromEntries(keys.map((k, i) => [k, vals[i]]))
          return keys.map((k, i) => [k, vals[i]])
        }
        const out: Record<string, any> = {}
        // a server's Response.body is sent as its bytes (respondBytes): read it raw, not as UTF-8
        const raw = rawResponse && t.name === 'Response'
        for (const f of t.fields) if (!f.name.startsWith('__')) out[f.name] = raw && f.name === 'body' ? readRaw(readSlot(v + f.off, types[f.type])) : toJS(readSlot(v + f.off, types[f.type]), f.type, big)
        return out
      }
      case 'enum': {
        const variant = t.variants[getI32(v)]
        // a Json value is written as the JSON it holds (an Obj's pairs as an object: a key given twice keeps its last value)
        if (t.base === 'Json') {
          const f = variant.fields[0]
          if (!f) return null
          const inner = toJS(readSlot(v + f.off, types[f.type]), f.type, big)
          return variant.name === 'Obj' ? Object.fromEntries((inner as any[]).map((kv) => [kv[0], kv[1]])) : inner
        }
        if (t.base === 'Option') return variant.fields.length ? toJS(readSlot(v + 4, types[variant.fields[0].type]), variant.fields[0].type, big) : null
        if (t.variants.every((x) => !x.fields.length)) return variant.name
        const out: Record<string, any> = { type: variant.name }
        for (const f of variant.fields) out[f.name] = toJS(readSlot(v + f.off, types[f.type]), f.type, big)
        return out
      }
    }
  }

  // strict: a value an `extern fn` returns (import js / mcp / py) must already have the declared type.
  // Not strict: tool inputs from a model or an MCP client, where "5" for an int and 5 for a string
  // are common slips worth accepting (the coercions are listed in the language ref).
  let strict = false
  const fromJS = (val: any, id: number, path: string): any => {
    const t = types[id]
    function bad(want: string): never {
      throw new Error(val === undefined ? `${path} is missing (expected ${want})` : `${path}: expected ${want}, got ${JSON.stringify(val)}`)
    }
    const writeFields = (p: number, fields: { name: string; off: number; type: number }[], obj: any) => {
      // a required field is missing and there are keys we don't know (seen live: {"width": 2} for `w`):
      // name both, so the model fixes it in one try
      const known = new Set(fields.map((f) => f.name).concat('type'))
      const unknown = Object.keys(obj ?? {}).filter((k) => !known.has(k))
      const missing = fields.filter((f) => !f.name.startsWith('__') && obj?.[f.name] === undefined && !((types[f.type] as any).base === 'Option'))
      if (missing.length && unknown.length) {
        const list = (xs: string[]) => xs.map((x) => `"${x}"`).join(', ')
        throw new Error(`${path}: missing field${missing.length > 1 ? 's' : ''} ${list(missing.map((f) => f.name))}; got unknown field${unknown.length > 1 ? 's' : ''} ${list(unknown)} instead (the fields are ${list(fields.filter((f) => !f.name.startsWith('__')).map((f) => f.name))})`)
      }
      // a hidden standard-library field (Map's index) starts empty; Map rebuilds it when needed
      // Bytes from a Uint8Array: its one hidden field is the bytes
      for (const f of fields) writeSlot(p + f.off, types[f.type], fromJS(f.name === '__s' && obj instanceof Uint8Array ? obj : f.name.startsWith('__') ? [] : obj[f.name], f.type, `${path}.${f.name}`))
    }
    switch (t.k) {
      case 'i64': {
        // a BigInt, a decimal string (what the schema asks for), or an exactly representable number
        let n: bigint | undefined
        if (typeof val === 'bigint') n = val
        else if (typeof val === 'string' && DECIMAL.test(val)) n = BigInt(val.trim())
        else if (typeof val === 'number' && Number.isSafeInteger(val)) n = BigInt(val)
        if (n === undefined) bad('a 64-bit integer as a decimal string')
        if (n! > 9223372036854775807n || n! < -9223372036854775808n) bad('a 64-bit integer')
        return n
      }
      case 'int': {
        const n = !strict && typeof val === 'string' && DECIMAL.test(val) ? Number(val) : val
        if (typeof n !== 'number' || !Number.isInteger(n)) bad('an integer')
        if (n > 2147483647 || n < -2147483648) bad('a 32-bit integer')
        return n
      }
      case 'float':
      case 'duration':
      case 'frequency':
      case 'angle': {
        const n = !strict && typeof val === 'string' && JSON_NUMBER.test(val) ? Number(val) : val
        if (typeof n !== 'number' || Number.isNaN(n)) bad('a number')
        return n
      }
      case 'bool':
        if (!strict && (val === 'true' || val === 'false')) return val === 'true' ? 1 : 0
        if (typeof val !== 'boolean') bad('true or false')
        return val ? 1 : 0
      case 'char': {
        if (typeof val !== 'string' || [...val].length !== 1) bad('one character')
        return val.codePointAt(0)!
      }
      case 'string':
        if (!strict && (typeof val === 'number' || typeof val === 'boolean')) return newStr(String(val))
        // raw bytes (a server request's bodyBytes): copied as they are, not encoded
        if (val instanceof Uint8Array) return newRaw(val)
        if (typeof val !== 'string') bad('a string')
        return newStr(val)
      case 'void':
        return 0
      case 'array': {
        if (!Array.isArray(val)) bad('an array')
        const et = types[t.elem]
        const es = elemSize(et)
        const cap = Math.max(val.length, 4)
        const items = val.map((x: any, i: number) => fromJS(x, t.elem, `${path}[${i}]`))
        const header = ex.__alloc(12)
        const data = ex.__alloc(cap * es)
        setI32(header, val.length)
        setI32(header + 4, cap)
        setI32(header + 8, data)
        items.forEach((x: number, i: number) => writeEl(data + i * es, et, x))
        return header
      }
      case 'struct': {
        if (t.std) {
          const mt = (t.std === 'set' ? types[t.fields[0].type] : t) as Extract<TypeDesc, { k: 'struct' }>
          const kf = mt.fields.find((f) => f.name === '__keys')!
          const kt = (types[kf.type] as { elem: number }).elem
          let pairs: [any, any][]
          if (t.std === 'set') {
            if (!Array.isArray(val)) bad(`an array (${t.name})`)
            pairs = val.map((x: any) => [x, true])
          } else if (types[kt].k === 'string') {
            if (typeof val !== 'object' || val === null || Array.isArray(val)) bad(`an object (${t.name})`)
            pairs = Object.entries(val)
          } else {
            if (!Array.isArray(val) || val.some((e: any) => !Array.isArray(e) || e.length !== 2)) bad(`a list of [key, value] pairs (${t.name})`)
            pairs = val
          }
          // one entry per key, the last value winning, the way Map.set works
          const seen = new Map<string, number>()
          const keys: any[] = []
          const vals: any[] = []
          for (const [k, x] of pairs) {
            const id = JSON.stringify(k)
            if (seen.has(id)) vals[seen.get(id)!] = x
            else {
              seen.set(id, keys.length)
              keys.push(k)
              vals.push(x)
            }
          }
          const obj: Record<string, any> = { __keys: keys, __vals: vals }
          const mp = ex.__alloc(mt.size)
          for (const f of mt.fields) writeSlot(mp + f.off, types[f.type], fromJS(f.name === '__index' ? [] : obj[f.name], f.type, path))
          if (t.std === 'map') return mp
          const p = ex.__alloc(t.size)
          writeSlot(p + t.fields[0].off, types[t.fields[0].type], mp)
          return p
        }
        if (typeof val !== 'object' || val === null || Array.isArray(val)) bad(`an object (${t.name})`)
        const p = ex.__alloc(t.size)
        writeFields(p, t.fields, val)
        return p
      }
      case 'enum': {
        // a Json value holds any JSON as it is: one level read here (what an array or object holds is read the same way)
        if (t.base === 'Json') {
          if (val === undefined || typeof val === 'function' || typeof val === 'symbol' || typeof val === 'bigint') bad('any JSON value')
          val = val === null ? { type: 'Null' } : typeof val === 'boolean' ? { type: 'Bool', value: val } : typeof val === 'number' ? { type: 'Num', value: val } : typeof val === 'string' ? { type: 'Str', value: val } : Array.isArray(val) ? { type: 'Arr', value: val } : { type: 'Obj', value: Object.entries(val).map(([k, x]) => ({ 0: k, 1: x })) }
        }
        if (t.base === 'Option') {
          const p = ex.__alloc(8 + 4)
          if (val === null || val === undefined) setI32(p, 1)
          else {
            const f = t.variants[0].fields[0]
            const inner = fromJS(val, f.type, path)
            setI32(p, 0)
            writeSlot(p + 4, types[f.type], inner)
          }
          return p
        }
        const names = t.variants.map((v) => v.name)
        const unitOnly = t.variants.every((v) => !v.fields.length)
        // a variant without fields may also be its name alone ("Small"), as serde and TypeScript unions write it
        const units = t.variants.filter((v) => !v.fields.length).map((v) => v.name)
        const tagName = unitOnly || (typeof val === 'string' && units.includes(val)) ? val : val?.type
        const variant = t.variants.find((v) => v.name === tagName)
        if (!variant) bad(unitOnly ? `one of ${names.join(', ')}` : `an object whose "type" is one of ${names.join(', ')}${units.length ? ` (or the name alone for ${units.join(', ')})` : ''}`)
        const p = ex.__alloc(variant.size)
        setI32(p, variant.tag)
        writeFields(p, variant.fields, val)
        return p
      }
    }
  }

  // ── tasks ──────────────────────────────────────────────────────────────
  const pending = new Set<Promise<unknown>>()
  let failure: unknown
  let onFailure: (e: unknown) => void = () => {}
  const track = (p: Promise<unknown>) => {
    pending.add(p)
    p.then(
      () => pending.delete(p),
      (e) => {
        pending.delete(p)
        failure ??= e
        onFailure(e)
      },
    )
  }
  const waiters = new Map<number, (() => void)[]>()
  // std http(): open requests by handle
  const strictDec = new TextDecoder('utf-8', { fatal: true })
  interface HttpConn { error: string; url?: string; ctl: AbortController; res?: Promise<Response>; head?: Response; reader?: ReadableStreamDefaultReader<Uint8Array>; taped?: { headers: string; body: Uint8Array; sent: boolean } }
  const https = new Map<number, HttpConn>()
  /** std fetch() calls in flight (stop() aborts them) */
  const fetching = new Set<AbortController>()
  /** model requests in flight while recording: the tape keeps every reply, also of a question that ended without it
   *  (its task stopped), so run() waits for them */
  const recording = new Set<Promise<unknown>>()
  // WebSocket clients (std wsConnect): messages queue up until recv takes them
  // TCP (std tcpConnect / tcpListen): node:net, loaded when a program first uses it (the runtime also runs in browsers)
  interface TcpH {
    sock?: any
    server?: any
    error: string
    buf: Buffer
    ended: boolean
    wake?: () => void
    pending: any[]
    data: string | Uint8Array
    timeoutMs: number
    remote: string
    port: number
    /** how far readLine has looked for a newline (so a long line is not scanned again per arrival) */
    scan: number
  }
  const tcps = new Map<number, TcpH>()
  // a browser (the playground) has no sockets: say so instead of failing inside node:net
  const hasSockets = () => typeof (globalThis as any).process?.versions?.node === 'string'
  const NO_SOCKETS = 'sockets (TCP, UDP, DNS) are not in the browser: run it with tin run or a native build'
  let nextTcp = 1
  const tcpNew = (): [number, TcpH] => {
    const id = nextTcp++
    // (a browser has no Buffer either: the handle only carries the "needs tin run" error there)
    const t: TcpH = { error: '', buf: hasSockets() ? Buffer.alloc(0) : (undefined as unknown as Buffer), ended: false, pending: [], data: '', timeoutMs: 0, remote: '', port: 0, scan: 0 }
    tcps.set(id, t)
    return [id, t]
  }
  const tcpAttach = (t: TcpH, sock: any) => {
    t.sock = sock
    t.remote = `${sock.remoteAddress ?? ''}:${sock.remotePort ?? ''}`.replace(/^::ffff:/, '')
    sock.on('data', (d: Buffer) => {
      t.buf = t.buf.length ? Buffer.concat([t.buf, d], t.buf.length + d.length) : d
      // at most 1 MiB waits for the program: past it, reading stops until it takes some (TCP pushes back on the sender)
      if (t.buf.length > 1 << 20) sock.pause()
      t.wake?.()
    })
    sock.on('end', () => ((t.ended = true), t.wake?.()))
    sock.on('error', (e: any) => ((t.error ||= socketErrorText(sock.remoteAddress ?? '', sock.remotePort ?? 0, e)), (t.ended = true), t.wake?.()))
    sock.on('close', () => ((t.ended = true), t.wake?.()))
  }
  /** Wait until ready() or the connection's timeout: false = timed out. */
  const tcpWait = async (t: TcpH, ready: () => boolean): Promise<boolean> => {
    const until = t.timeoutMs > 0 ? Date.now() + t.timeoutMs : Infinity
    while (!ready()) {
      const left = until - Date.now()
      if (left <= 0) return false
      await new Promise<void>((r) => {
        t.wake = r
        if (left !== Infinity) setTimeout(r, left).unref?.()
      })
      t.wake = undefined
    }
    return true
  }
  // UDP (std udpBind): node:dgram, loaded on first use; datagrams that arrive wait in a bounded queue (1,024, then the
  // oldest goes: UDP may drop, and a program that reads slowly must not grow without bound)
  interface UdpH { sock?: any; error: string; queue: { data: Uint8Array; from: string; port: number }[]; wake?: () => void; cur?: { data: Uint8Array; from: string; port: number }; timeoutMs: number; port: number; closed: boolean }
  const udps = new Map<number, UdpH>()
  let nextUdp = 1
  interface WsConn { ws?: WebSocket; error: string; queue: (string | Uint8Array)[]; closed: boolean; wake?: () => void; data?: string | Uint8Array }
  /** One message a WebSocket client takes, at most (src/native/wsc.c WSC_MAX) */
  const WS_MAX_MESSAGE = 16 << 20
  const wss = new Map<number, WsConn>()
  /** ids close() has ended (ids are never reused), so error() can say "" for them. */
  const wssClosed = new Set<number>()
  let nextWs = 1
  let nextHttp = 2
  const promising = new Map<string, (...args: number[]) => Promise<number>>()

  // Structured concurrency. Every task has a record and a parent: the task
  // that spawned it. A task is finished only when its own tasks are, and
  // stopping a task stops everything beneath it.
  const tasks = new Map<number, TaskRecord>()
  let syntheticIds = 0
  const newTask = (id: number, parent?: TaskRecord): TaskRecord => {
    let finish!: () => void
    const whenFinished = new Promise<void>((resolve) => (finish = resolve))
    const task: TaskRecord = { id, parent, children: new Set(), stops: new Set(), state: 'running', finished: false, whenFinished, finish, span: parent?.span, code: parent?.code, frame: parent?.frame, via: parent?.via, progress: parent?.progress, grants: parent?.grants }
    parent?.children.add(task)
    tasks.set(id, task)
    return task
  }
  const root = newTask(0)
  root.span = opts.span
  /** The task the code now on the wasm stack belongs to. */
  const current = (): TaskRecord => tasks.get(ex.__task?.value ?? 0) ?? root
  /** Call an export on its own stack, so it may suspend, as part of `task`. */
  const callAsync = (name: string, ...args: number[]): Promise<number> => callIn(current(), name, ...args)
  const callIn = (task: TaskRecord, name: string, ...args: number[]): Promise<number> => {
    const run = (f: (...args: number[]) => any) => {
      // the export starts running at once, up to its first suspension; it must see itself as `task`, inside its grants
      const before = ex.__task.value
      const bits = ex.__grants?.value
      ex.__task.value = task.id
      if (ex.__grants) ex.__grants.value = task.grants ?? 0
      try {
        return f(...args)
      } finally {
        ex.__task.value = before
        if (ex.__grants) ex.__grants.value = bits
      }
    }
    if (!hasJSPI) return Promise.resolve().then(() => run(ex[name]))
    let f = promising.get(name)
    if (!f) {
      raiseStacks()
      promising.set(name, (f = WA.promising(ex[name])))
    }
    return run(f!)
  }
  const joinChildren = async (task: TaskRecord) => {
    while (task.children.size) await Promise.all([...task.children].map((c) => c.whenFinished))
  }
  const settle = (task: TaskRecord, state: 'done' | 'stopped') => {
    task.state = state
    task.finished = true
    if (task.id > 0) {
      setI32(task.id, state === 'done' ? 1 : 2)
      const list = waiters.get(task.id)
      waiters.delete(task.id)
      list?.forEach((wake) => wake())
    }
    task.parent?.children.delete(task)
    tasks.delete(task.id)
    task.finish()
  }
  /** Run an export as `task` to the end: its result, after everything it spawned has finished. */
  const runTask = async (task: TaskRecord, name: string, ...args: number[]): Promise<number> => {
    let result = 0
    try {
      result = await callIn(task, name, ...args)
      // task_done may already have released this record. Its address may even have been reused.
      if (task.finished) return result
    } catch (e) {
      if (!(e instanceof Stopped) && task.state !== 'stopped') {
        // a tool or handler run as its own task (callScoped) that panicked after it waited: it is over, so its parent's
        // joinChildren does not wait for it forever (the panic goes on to runTool, which makes it the tool's error)
        if (task.id < 0) settle(task, 'done')
        throw e
      }
      stopTree(task)
    }
    await joinChildren(task)
    const stopped = task.state === 'stopped'
    settle(task, stopped ? 'stopped' : 'done')
    if (stopped && task.id < 0) throw new Stopped()
    return result
  }
  const stopTree = (task: TaskRecord) => {
    if (task.finished) return
    task.state = 'stopped'
    // visible to the program at once: t.stopped() is true as soon as stop() returns
    if (task.id > 0) setI32(task.id, 2)
    for (const child of [...task.children]) stopTree(child)
    for (const stop of [...task.stops]) stop()
    const cancel = task.cancel
    task.cancel = undefined
    cancel?.(new Stopped())
    task.abort?.abort()
  }
  /** A signal that is aborted when \`task\` is stopped (its record's, whatever scope of it was handed in). */
  const signalOf = (task: TaskRecord): AbortSignal => {
    const real = tasks.get(task.id) ?? task
    if (!real.abort) {
      real.abort = new AbortController()
      if (real.state === 'stopped') real.abort.abort()
    }
    return real.abort.signal
  }
  /** Run a tool or handler export as a child of `parent`, so stopping the parent stops it. */
  const callScoped = (parent: TaskRecord, name: string, ...args: number[]): Promise<number> => {
    if (parent.state === 'stopped') return Promise.reject(new Stopped())
    return runTask(newTask(--syntheticIds, parent), name, ...args)
  }

  /** Run an export that cannot suspend (a sync tool) to the end, as part of `task`. */
  const callSync = (task: TaskRecord, name: string, ...args: number[]): number => {
    if (task.state === 'stopped') throw new Stopped()
    const before = ex.__task.value
    const bits = ex.__grants?.value
    ex.__task.value = task.id
    if (ex.__grants) ex.__grants.value = task.grants ?? 0
    // a span scope (spanScope) over the real record: while this sync call runs, the record's span is the scope's
    const real = task.span ? tasks.get(task.id) : undefined
    const saved = real?.span
    if (real) real.span = task.span
    try {
      return ex[name](...args)
    } finally {
      ex.__task.value = before
      if (ex.__grants) ex.__grants.value = bits
      if (real) real.span = saved
    }
  }

  /** An `extern fn` of import js / mcp / py: its answer, checked against the declared type, in a box. */
  const jsCall = async (x: NonNullable<Meta['externs']>[number], args: Record<string, any>, signal: AbortSignal): Promise<number> => {
    let result = await opts.externs!(x.name, args, { signal })
    if (x.ret < 0 || signal.aborted) return 0
    // Node APIs often hand back a Buffer where Tin asked for a string (execSync, readFileSync): decode it as UTF-8
    if (result instanceof Uint8Array && types[x.ret].k === 'string') result = new TextDecoder().decode(result)
    // what JavaScript, an MCP server or Python returns must already have the declared type
    strict = true
    let value
    try {
      value = fromJS(result, x.ret, x.name)
    } finally {
      strict = false
    }
    const box = ex.__alloc(8)
    writeSlot(box, types[x.ret], value)
    return box
  }
  const needsJSPI = (what: string) => () => {
    throw new TinPanic(`${what} needs WebAssembly JSPI, which this runtime does not have (use Node 24+ or a current Chrome/Firefox)`)
  }
  type Wait = unknown | { promise: Promise<unknown>; cancel: () => void }
  /**
   * An import that may pause the calling task. If the task is stopped while it
   * waits, the wait is abandoned and the task's stack unwinds.
   */
  const robotTable = new RobotTable(opts.robots)
  // robot_lend: the closures over one robot that robot_observe, robot_reach, … (slot 0) and robot_run (slot 1) act on
  const lentVerbs = [0, 0]
  // mesh_mount handle → the world of the robot it serves (0: the built-in kinematic one, which the program latches)
  const mountedWorld = new Map<number, number>()
  const policyTable = new PolicyTable(opts.robots?.policies, (h) => robotTable.world(h), ROBOTS)
  if (opts.telemetry) { const tracer = opts.telemetry.tracer; policyTable.tel = () => { const parent = current().span; return parent ? { tracer, parent } : undefined } }
  const wsHost = (): WsHost => {
    if (!opts.ws) throw new TinPanic('a ws handler route runs only in a server (tin serve)')
    return opts.ws
  }
  // (made only for the imports the module has: see `wanted` at the end)
  const suspending = (what: string, f: (...args: number[]) => Wait): LazySuspending => new LazySuspending(what, f)
  const suspendingNow = (what: string, f: (...args: number[]) => Wait) => {
    if (!hasJSPI) return needsJSPI(what)
    return new WA.Suspending((...args: number[]) => {
      const task = current()
      if (task.state === 'stopped') throw new Stopped()
      // what the host starts for this task while it waits (a tool its agent calls) begins inside its grants
      if (ex.__grants) task.grants = ex.__grants.value
      const started = f(...args)
      const cancellable = typeof started === 'object' && started !== null && 'cancel' in (started as object)
      // already done (an agent question answered without waiting): no suspension at all
      if (!cancellable && !isPromise(started)) return started
      const promise = cancellable ? (started as any).promise : started
      return new Promise((resolve, reject) => {
        task.cancel = (e) => {
          if (cancellable) (started as any).cancel()
          reject(e)
        }
        Promise.resolve(promise).then(
          (v) => {
            task.cancel = undefined
            resolve(v)
          },
          (e) => {
            task.cancel = undefined
            reject(e)
          },
        )
      })
    })
  }

  // ── the offline mock standing in for a model (src/providers.ts) ──
  // from the first answer it gives, nothing guarded runs again in this instance: --yes, TIN_APPROVE and a person's y
  // are answers to a model's request, and this is not one
  let stoodIn: string | undefined
  const standIn = (who: string) => {
    if (stoodIn !== undefined) return
    stoodIn = who
    opts.onStandIn?.(who)
  }
  const deniedForStandIn = (tool: string): Verdict => {
    ;(opts.writeErr ?? write)(`\ndenied ${tool}: the offline mock is standing in for ${stoodIn}, so no guarded call is approved (--yes and TIN_APPROVE do not apply to it)\n`)
    return { ok: false, via: 'stand-in' }
  }
  /** A host's answer, read: only true (or { ok: true }) approves; a denial's reason is kept only as text. */
  const verdictOf = (a: unknown): Verdict => {
    const o = typeof a === 'object' && a !== null ? (a as { ok?: unknown; why?: unknown; via?: unknown }) : undefined
    const via = typeof o?.via === 'string' ? o.via : 'host'
    if (a === true || o?.ok === true) return { ok: true, via }
    return typeof o?.why === 'string' && o.why ? { ok: false, why: o.why, via } : { ok: false, via }
  }
  /**
   * May this guarded call run? Every approval goes through here, so no host is asked two questions at once (one per
   * \`approve\` function, whatever asks: parallel tool calls, tasks, other instances). A question whose asker was
   * stopped while it waited its turn is never asked. One already asked is given up when its asker is stopped: the
   * host's signal is aborted (to close its dialog), its answer is not looked at, and the next question may be asked.
   */
  const askApproval = (tool: string, input: unknown, asker: TaskRecord): Verdict | Promise<Verdict> => {
    if (stoodIn !== undefined) return deniedForStandIn(tool)
    const approve = opts.approve
    if (!approve) return { ok: false, via: 'none' }
    return inTurn(approve, () => {
      if (asker.state === 'stopped') throw new Stopped()
      if (stoodIn !== undefined) return deniedForStandIn(tool)
      const signal = signalOf(asker)
      const answer: unknown = approve(tool, input, asker.via === undefined ? { signal } : { signal, via: asker.via })
      if (!isPromise(answer)) return verdictOf(answer)
      return new Promise<Verdict>((resolve, reject) => {
        const gone = () => reject(new Stopped())
        // (added after the host's own listener, so the host has withdrawn its question before the next one is asked)
        if (signal.aborted) gone()
        signal.addEventListener('abort', gone, { once: true })
        answer.then((a) => resolve(verdictOf(a)), reject).finally(() => signal.removeEventListener('abort', gone))
      })
    })
  }

  // ── record / replay ────────────────────────────────────────────────────
  const player = opts.replay ? new Player(opts.replay) : undefined
  // the last input() found the end of input (readLine() then gives None)
  let inputEnded = false
  // why the last mesh_sub failed (its handle is 0; mesh_next(0) answers this)
  let meshErr = ''
  // this program serves unsigned asks (std/mesh serveOpen): it may no longer ask or publish itself
  let servingOpen = false
  const taped = <K extends 'fetch' | 'input' | 'random' | 'bytes' | 'wall' | 'mesh'>(kind: K, live: () => NonNullable<Tape[K]>[number] | Promise<NonNullable<Tape[K]>[number]>): any => {
    if (player && (!opts.resume || player.has(kind))) return player.next(kind)
    const keep = (v: NonNullable<Tape[K]>[number]) => {
      // bytes is optional on a tape: made on the first randomBytes, so tapes without one stay as they were
      if ((kind === 'bytes' || kind === 'wall' || kind === 'mesh') && opts.record && !opts.record[kind]) opts.record[kind] = []
      const values: NonNullable<Tape[K]>[number][] | undefined = opts.record?.[kind]
      values?.push(v)
      return v
    }
    const v = live()
    return v instanceof Promise ? v.then(keep) : keep(v)
  }

  // ── agents ─────────────────────────────────────────────────────────────
  const agents: AgentInstance[] = []
  const singletons = new Map<number, number>()
  // agents are shared values the program counts (agent_retain / agent_drop, as closures): refs[h - 1] is how many
  // hold handle h, -1 = a declaration's own agent (never freed); a freed handle is reused (TIN_POISON=1: never, and a
  // dead handle is an error)
  const refs: number[] = []
  // a value A.with made is another handle on the same agent: viewOf[h - 1] is the agent's own handle (0 = it is one), and
  // held[h - 1] the options that value gives the first question asked through it
  const viewOf: number[] = []
  const held: CallOptions[] = []
  const freeHandles: number[] = []
  const poisonAgents = (globalThis as any).process?.env?.TIN_POISON === '1'
  const addAgentInstance = (a: AgentInstance, pinned: boolean): number => {
    const h = (!poisonAgents && freeHandles.pop()) || agents.length + 1
    agents[h - 1] = a
    refs[h - 1] = pinned ? -1 : 1
    viewOf[h - 1] = 0
    held[h - 1] = undefined
    return h
  }
  const dropAgent = (h: number) => {
    if (refs[h - 1] === 0) throw new Error(`internal: agent ${h} freed twice`)
    if (refs[h - 1] > 0 && --refs[h - 1] === 0) {
      const of = viewOf[h - 1]
      const fn = agents[h - 1].systemFn
      if (fn && !of) ex.__raw_sys_drop(fn)
      ;(agents as (AgentInstance | undefined)[])[h - 1] = undefined
      held[h - 1] = undefined
      if (!poisonAgents) freeHandles.push(h)
      if (of) dropAgent(of)
    }
  }
  const trace = opts.trace
  const env = (name: string) => opts.env?.(name) ?? ''
  const fsCheck = (path: string): string | undefined => (opts.fs ? badPath(path) : FS_UNAVAILABLE)
  /**
   * fakeClock(start): now(), unixMillis(), sleep and within on a clock that moves only when it is told to (advanceClock)
   * or when nothing else can run: then it jumps to the earliest sleep's end and wakes it, as wasi-shim's scheduler does
   * (lib.rs clock_mono_ns), so tasks wake in the order their deadlines come, with no real waiting.
   */
  let fake: { base: number; elapsed: number; wall: number } | undefined
  const fakeTimers: { until: number; seq: number; fire: () => void; dead: boolean }[] = []
  let fakeSeq = 0
  let pumping = false
  const later = (f: () => void) => ((globalThis as any).setImmediate ? (globalThis as any).setImmediate(f) : setTimeout(f, 0))
  const pumpSoon = () => {
    if (pumping) return
    pumping = true
    later(pump)
  }
  // runs once every task that can run has run (setImmediate comes after the microtasks that resume tasks)
  const pump = () => {
    pumping = false
    for (let i = fakeTimers.length - 1; i >= 0; i--) if (fakeTimers[i].dead) fakeTimers.splice(i, 1)
    if (!fakeTimers.length || !fake) return
    let best = 0
    for (let i = 1; i < fakeTimers.length; i++) {
      const a = fakeTimers[i], b = fakeTimers[best]
      if (a.until < b.until || (a.until === b.until && a.seq < b.seq)) best = i
    }
    const t = fakeTimers.splice(best, 1)[0]
    fake.elapsed = Math.max(fake.elapsed, t.until)
    t.fire()
    pumpSoon()
  }
  /** The clock tasks and within are measured on (what now() reads). */
  const taskClock = (): number => (fake ? fake.base + fake.elapsed : opts.clock ? opts.clock.now() : performance.now())
  /**
   * By task record: how long a task ran before spawn returned, when that was 5 ms or more (a loaded machine can take a
   * millisecond or two to reach a task's first pause, and \`done.within(0ms)\` must stay Some).
   */
  const firstRuns = new Map<number, number>()
  const fakeTimer = (ms: number, fire: () => void): (() => void) => {
    const t = { until: fake!.elapsed + Math.max(0, ms), seq: fakeSeq++, fire, dead: false }
    fakeTimers.push(t)
    pumpSoon()
    return () => (t.dead = true)
  }
  /** running programs (std ExecCommand.start), by handle */
  const procs = new Map<number, ProcHandle>()
  let nextProc = 1
  let procError = ''
  /** proc_run / proc_run2: "+status\nN\n" + N bytes of stdout + stderr, or "-" + why */
  const procReply = (run: () => { status: number; stdout: Uint8Array; stderr: Uint8Array }): number => {
    try {
      const r = run()
      const head = new TextEncoder().encode(`+${r.status}\n${r.stdout.length}\n`)
      const out = new Uint8Array(head.length + r.stdout.length + r.stderr.length)
      out.set(head, 0)
      out.set(r.stdout, head.length)
      out.set(r.stderr, head.length + r.stdout.length)
      return newRaw(out)
    } catch (e: any) {
      return newStr('-' + (e?.message ?? String(e)))
    }
  }
  /** fs_mkdir / fs_remove / fs_rename / fs_append: "" or why (the same words as wasi-shim tin_fs_* and tinhost.c th_fs_change) */
  const fsChange = (op: number, a: string, b: string | Uint8Array): number => {
    const bad = fsCheck(a) ?? (op === 3 ? fsCheck(b as string) : undefined)
    if (bad) return newStr(bad)
    try {
      opts.fs!.change!(op, a, b)
      return newStr('')
    } catch (e: any) {
      return newStr(e?.message ?? String(e))
    }
  }

  /** An \`on\` handler, when the agent has one (its arguments are only made then); else nothing to wait for. */
  const emit = (a: AgentInstance, caller: TaskRecord, event: 'text' | 'toolCall' | 'toolResult', args: () => number[]): Promise<number> | undefined =>
    a.on[event] ? callScoped(caller, '__invoke3', a.on[event], ...args()) : undefined

  // an agent's tool list is fixed at compile time: build it once (callers copy before adding to it)
  const specCache = new Map<AgentMeta, ToolSpec[]>()
  const specsFor = (a: AgentMeta): ToolSpec[] => {
    let specs = specCache.get(a)
    if (!specs) specCache.set(a, (specs = buildSpecs(a)))
    return specs
  }
  const buildSpecs = (a: AgentMeta): ToolSpec[] => [
    ...a.tools.map((t): ToolSpec => {
      if ('agent' in t) {
        const sub = meta.agents.find((m) => m.name === t.agent)!
        return {
          name: t.agent.replace(/\./g, '_'),
          description: sub.description || `Ask the ${t.agent} agent. It answers in text.`,
          schema: { type: 'object', properties: { input: { type: 'string', description: 'What to ask.' } }, required: ['input'], additionalProperties: false },
        }
      }
      return toolSpec(t.tool)
    }),
    ...(a.code
      ? [{
          name: RUN_CODE,
          description: actionGuide(meta, a),
          schema: { type: 'object', properties: { code: { type: 'string', description: 'The complete Tin program.' } }, required: ['code'], additionalProperties: false },
        }]
      : []),
  ]

  const toolSpec = (index: number): ToolSpec => {
    const tm = meta.tools[index]
    const properties: Record<string, any> = {}
    const required: string[] = []
    for (const p of tm.params) {
      const pt = types[p.type]
      const schema = schemaOf(types, p.type)
      properties[p.name] = p.doc ? { ...schema, description: p.doc } : schema
      if (!(pt.k === 'enum' && pt.base === 'Option')) required.push(p.name)
    }
    return { name: tm.name, description: tm.description || tm.name, schema: { type: 'object', properties, required, additionalProperties: false } }
  }

  /** Run one tool call. Never throws: failures become error results the model can read. */
  /**
   * Code as action: compile a program the model wrote, check it can do nothing
   * but call this agent's tools, and run it in a WebAssembly instance of its own.
   */
  const runCode = async (a: AgentInstance, caller: TaskRecord, input: any): Promise<ToolOutcome> => {
    const label = a.meta.name || 'agent'
    if (!opts.compile) return { text: 'Error: this host cannot run code', isError: true }
    const code = typeof input?.code === 'string' ? input.code : ''
    if (!code.trim()) return { text: 'Error: pass the whole program as the "code" argument', isError: true }
    // the tool declarations go after the model's code, so its line numbers stay true
    const src = code.replace(/\s+$/, '') + '\n\n' + actionDeclarations(meta, a.meta) + '\n'
    let compiled: { wasm: Uint8Array; capabilities: Capabilities }
    try {
      compiled = opts.compile(src, 'program.tin', { action: true })
    } catch (e: any) {
      if (!e?.diagnostic) throw e
      return { text: `The program does not compile.\n${e.message}`, isError: true }
    }
    const module = await WebAssembly.compile(compiled.wasm as BufferSource)
    const violation = actionViolation(compiled.capabilities) ?? externViolation(meta, a.meta, readMeta(module).externs)
    if (violation) return { text: `Refused before running: ${violation}`, isError: true }
    // the question's own budget (askLoop); a talking agent's call has one to itself
    const budget: CodeBudget = caller.code ?? { fuel: { left: CODE_FUEL }, overspent: () => undefined }
    const listed = new Set(callable(meta, a.meta).map((t) => t.name))
    let out = ''
    // the program runs in an instance of its own: giving up the task that asked stops it too (a loop that only sleeps
    // would otherwise run on after a server answered 504, or after \`within\` gave up)
    const asked = signalOf(caller)
    try {
      if (asked.aborted) throw new Stopped()
      const sandbox = await instantiate(module, {
        write: (text) => (out += text),
        fuel: budget.fuel,
        externs: async (name, args) => {
          if (!listed.has(name)) throw new TinPanic(`${name} is not one of the functions this program may call`)
          const full = budget.overspent()
          if (full !== undefined) throw new TinPanic(`the question's token budget (${full}) is used up`)
          const inputText = JSON.stringify(args)
          trace?.(`[${label}]     code calls ${name}(${inputText})`)
          await emit(a, caller, 'toolCall', () => [newStr(name), newStr(inputText)])
          const r = await drive(runTool(a, caller, name, args))
          await emit(a, caller, 'toolResult', () => [newStr(name), newStr(r.text), r.isError ? 0 : 1])
          // a tool that returns a Result hands its Err to the program; any other failure ends the program
          if (r.isError && !r.typed) throw new TinPanic(`${name} failed: ${r.text}`)
          return r.value
        },
      })
      const stop = () => sandbox.stop()
      asked.addEventListener('abort', stop, { once: true })
      try {
        if (asked.aborted) throw new Stopped()
        await sandbox.run()
      } finally {
        asked.removeEventListener('abort', stop)
      }
      return { text: out.trimEnd() || '(the program printed nothing)', isError: false }
    } catch (e) {
      if (e instanceof Stopped || e instanceof TinExit) throw e
      return { text: `The program failed: ${describeError(e)}${out ? '\nIt had printed:\n' + out.trimEnd() : ''}`, isError: true }
    }
  }

  const runTool = function* (a: AgentInstance, asked: TaskRecord, name: string, input: any): Steps<ToolOutcome> {
    // a granted agent's tools (and the agents among them) run inside its grants too (src/grants.ts)
    const caller: TaskRecord = a.meta.grants ? Object.assign(Object.create(asked), { grants: (asked.grants ?? 0) | a.meta.grants }) : asked
    try {
      if (name === RUN_CODE && a.meta.code) return yield runCode(a, caller, input)
      const entry = a.meta.tools.find((t) => ('agent' in t ? t.agent.replace(/\./g, '_') === name : meta.tools[t.tool].name === name)) ?? a.lent?.filter((i) => meta.tools[i].name === name).map((i) => ({ tool: i }))[0]
      if (!entry) {
        const known = a.meta.tools.map((t) => ('agent' in t ? t.agent.replace(/\./g, '_') : meta.tools[t.tool].name)).join(', ')
        return { text: `Unknown tool: ${name}. Available tools: ${known || 'none'}`, isError: true }
      }
      if (typeof input !== 'object' || input === null) input = {}
      if ('agent' in entry) {
        const sub = agents[ex['agent:' + entry.agent]() - 1]
        const reply = yield ask(sub, String(input.input ?? ''), -1, caller)
        return { text: reply.text!, isError: false }
      }
      return yield* callToolSteps(meta.tools[entry.tool], input, caller)
    } catch (e: any) {
      if (e instanceof Stopped) throw e
      return { text: `Error: ${unplaced(describeError(e))}`, isError: true }
    }
  }

  /** One call of a `tool fn` with JSON input: checked, approved if guarded, run, result as JSON. */
  const callToolFn = (tm: Meta['tools'][number], input: any, caller: TaskRecord): ToolOutcome | Promise<ToolOutcome> => drive(callToolSteps(tm, input, caller))
  const callToolSteps = function* (tm: Meta['tools'][number], input: any, caller: TaskRecord): Steps<ToolOutcome> {
    try {
      if (typeof input !== 'object' || input === null) input = {}
      const args = tm.params.map((p) => fromJS(input[p.name], p.type, p.name))
      if (tm.guarded) {
        // the person sees what will run: the decoded arguments, not the model's input (extra fields, "5" for 5)
        const shown = Object.fromEntries(tm.params.map((p, i) => [p.name, toJS(args[i], p.type)]))
        const v: Verdict = yield askApproval(tm.name, shown, caller)
        caller.span?.event('tin.approve', { 'tin.approve.tool': tm.name, 'tin.approve.decision': v.ok ? 'allowed' : 'denied', 'tin.approve.via': v.via ?? 'host', ...(v.why ? { 'tin.approve.reason': v.why } : {}) })
        if (!v.ok) return { text: notApproved(v.why), isError: true }
      }
      // the tool runs as a child of the task that asked the agent: stopping that task stops the tool
      // a tool that can never pause (meta: sync) runs right here, on the asking task's stack
      const raw: number = tm.sync ? callSync(caller, tm.export, ...args) : (yield callScoped(caller, tm.export, ...args))
      return toolOutcome(tm, raw)
    } catch (e: any) {
      if (e instanceof Stopped || e instanceof TinExit) throw e
      return { text: `Error: ${unplaced(describeError(e))}`, isError: true }
    }
  }
  /** A tool's result as the model sees it. */
  const toolOutcome = (tm: Meta['tools'][number], raw: number): ToolOutcome => {
    const rt = types[tm.ret]
    if (rt.k === 'enum' && rt.base === 'Result') {
      const failed = getI32(raw) === 1
      const f = rt.variants[failed ? 1 : 0].fields[0]
      const val = toJS(readSlot(raw + 4, types[f.type]), f.type)
      return { text: typeof val === 'string' ? val : JSON.stringify(val), isError: failed, value: toJS(raw, tm.ret), typed: true }
    }
    if (rt.k === 'void') return { text: 'ok', isError: false, value: null }
    const val = toJS(raw, tm.ret)
    return { text: typeof val === 'string' ? val : Number.isInteger(val) ? String(val) : JSON.stringify(val), isError: false, value: val }
  }
  /**
   * The common case without generators: a sync, unguarded \`tool fn\` of this agent, with no
   * handlers or trace to run around it. Same outcome as useTool/runTool; undefined = take that path.
   */
  const quickToolSpecs = new Map<AgentMeta, Map<string, Meta['tools'][number] | null>>()
  const quickTool = (a: AgentInstance, caller: TaskRecord, name: string, input: any): ToolOutcome | undefined => {
    let byName = quickToolSpecs.get(a.meta)
    if (!byName) {
      byName = new Map()
      for (const t of a.meta.tools) if (!('agent' in t)) byName.set(meta.tools[t.tool].name, meta.tools[t.tool].sync && !meta.tools[t.tool].guarded ? meta.tools[t.tool] : null)
      quickToolSpecs.set(a.meta, byName)
    }
    const tm = byName.get(name)
    if (!tm || (name === RUN_CODE && a.meta.code)) return undefined
    try {
      if (typeof input !== 'object' || input === null) input = {}
      const args = tm.params.map((p) => fromJS(input[p.name], p.type, p.name))
      // inside the agent's grants too, as runTool runs it (src/grants.ts)
      const scope: TaskRecord = a.meta.grants ? Object.assign(Object.create(caller), { grants: (caller.grants ?? 0) | a.meta.grants }) : caller
      return toolOutcome(tm, callSync(scope, tm.export, ...args))
    } catch (e: any) {
      if (e instanceof Stopped || e instanceof TinExit) throw e
      return { text: `Error: ${unplaced(describeError(e))}`, isError: true }
    }
  }

  /**
   * A model request being waited for. It ends with the reply, or earlier when nobody wants it any more: the asking task
   * is stopped (Stopped), Ctrl-C (TurnStopped), or no reply within the model timeout (the model's failure). Giving up
   * aborts the provider's signal and goes on at once, whether or not the provider listens.
   */
  const awaited = (reply: Promise<ChatResponse>, request: AbortController, asked: AbortSignal | undefined, keep: (r: ChatResponse) => ChatResponse, failed: (e: unknown) => never, label: string): Promise<ChatResponse> =>
    new Promise((resolve, reject) => {
      let over = false
      const interrupt = opts.interrupt?.()
      const limit = modelTimeout()
      const timer = limit > 0 ? setTimeout(() => giveUp(() => failed(new Error(`model call failed: no reply within ${limit / 1000} s (set TIN_MODEL_TIMEOUT to wait longer)`))), limit) : undefined
      const stopped = () => giveUp(() => { throw new Stopped() })
      const end = (outcome: () => ChatResponse) => {
        if (over) return
        over = true
        clearTimeout(timer)
        interrupt?.done()
        asked?.removeEventListener('abort', stopped)
        try {
          resolve(outcome())
        } catch (e) {
          reject(e)
        }
      }
      const giveUp = (outcome: () => never) => {
        if (over) return
        // the outcome first: the provider's own rejection, which the abort brings, is then not looked at
        end(outcome)
        request.abort()
      }
      asked?.addEventListener('abort', stopped, { once: true })
      interrupt?.stopped.then(() => giveUp(() => { throw new TurnStopped(label) }))
      reply.then((r) => end(() => keep(r)), (e) => end(() => failed(e)))
    })
  /** How long one model request may take, in ms (0 = no limit): RuntimeOptions.modelTimeoutMs, else TIN_MODEL_TIMEOUT (seconds). */
  const modelTimeout = (): number => {
    if (opts.modelTimeoutMs !== undefined) return opts.modelTimeoutMs
    const s = env('TIN_MODEL_TIMEOUT').trim()
    const n = s ? Number(s) : NaN
    return Number.isFinite(n) && n >= 0 ? Math.min(n * 1000, 2_147_000_000) : MODEL_TIMEOUT_MS
  }

  /** The agent loop. */
  type Reply = { text?: string; value?: number }
  /** The agents that have questions waiting (so who waits for whom can be followed). */
  const contended = new Set<AgentInstance>()
  const inChain = (frame: Frame | undefined, a: AgentInstance): boolean => {
    for (; frame; frame = frame.parent) if (frame.agent === a) return true
    return false
  }
  /** Would waiting for \`a\` from \`frame\` never end? A question of agent x waits for agent y when work done for x is
   *  queued on y (wasi-shim/src/agents.rs deadlocks). */
  const deadlocks = (a: AgentInstance, frame: Frame): boolean => {
    const seen = new Set<AgentInstance>([a])
    for (const x of seen) {
      for (const y of contended) {
        if (seen.has(y) || !y.queue.some((w) => inChain(w.frame, x))) continue
        if (inChain(frame, y)) return true
        seen.add(y)
      }
    }
    return false
  }
  const refused = (a: AgentInstance, why: string): never => {
    throw new AgentFailure(`${a.meta.name || 'agent'}: ${why}`, 'Failed', why)
  }
  /**
   * One question, start to finish. Runs right away when the agent is idle, and stays synchronous
   * as long as nothing it does has to wait (the mock model, sync tools, no \`on\` handlers): then
   * the calling task never suspends. Otherwise a Promise; questions to a busy agent wait their turn.
   */
  const ask = (a: AgentInstance, prompt: string, typeId: number, caller: TaskRecord, options?: CallOptions): Reply | Promise<Reply> => {
    if (caller.state === 'stopped') throw new Stopped()
    const outer = caller.frame
    if (inChain(outer, a)) refused(a, `asked again while it is answering a question this call is part of, so the answer would never come; ask ${a.meta.name || 'agent'}.fresh() for a separate conversation`)
    if (outer && outer.depth >= MAX_AGENT_DEPTH) refused(a, `agents nested more than ${MAX_AGENT_DEPTH} deep (a recursion that does not end?)`)
    if (!a.busy) return answer(a, prompt, typeId, caller, options)
    if (outer && deadlocks(a, outer)) refused(a, 'waiting for it would never end: the question it is answering waits for an agent that this call is part of')
    return new Promise<Reply>((resolve, reject) => {
      const waiter: Waiter = {
        frame: outer,
        start: () => {
          caller.stops.delete(leave)
          try {
            // stopped between its turn coming and now: never sent
            if (caller.state === 'stopped') {
              release(a)
              throw new Stopped()
            }
            Promise.resolve(answer(a, prompt, typeId, caller, options)).then(resolve, reject)
          } catch (e) {
            reject(e)
          }
        },
      }
      // a task stopped while its question waits leaves the line: the question is never sent
      const leave = () => {
        const i = a.queue.indexOf(waiter)
        if (i < 0) return
        a.queue.splice(i, 1)
        if (!a.queue.length) contended.delete(a)
        reject(new Stopped())
      }
      caller.stops.add(leave)
      a.queue.push(waiter)
      contended.add(a)
    })
  }
  /** What agent_ctl 21 hands over: the text each run of a \`system:\` closure made, by its slot. */
  const systemTexts = new Map<number, string>()
  let systemSlots = 0
  /** Run an agent's \`system:\` closure, as work for the question that asks. */
  const systemOf = async (fn: number, caller: TaskRecord): Promise<string> => {
    const slot = ++systemSlots
    try {
      await callScoped(caller, '__sys_call', fn, slot)
      return systemTexts.get(slot) ?? ''
    } finally {
      systemTexts.delete(slot)
    }
  }
  /** The options the value `h` holds (agent_with), for the question being asked through it now: the first one only. */
  const takeOptions = (h: number): CallOptions => {
    const options = held[h - 1]
    held[h - 1] = undefined
    return options
  }
  /** The question is over: apply a reset that waited for it, and let the next one in. */
  const release = (a: AgentInstance) => {
    a.txn = undefined
    if (a.resetPending) {
      a.resetPending = false
      a.messages = []
    }
    const next = a.queue.shift()
    if (!a.queue.length) contended.delete(a)
    // the agent stays busy for the one that waited longest, so a later call cannot slip in between
    if (next) queueMicrotask(next.start)
    else a.busy = false
  }
  /** The conversation as it was before the question being answered. */
  const settled = (a: AgentInstance): Message[] => {
    if (!a.txn) return a.messages
    const { n0, lastLen } = a.txn
    return a.messages.slice(0, n0).map((m, i) => (i === n0 - 1 && m.content.length > lastLen ? { ...m, content: m.content.slice(0, lastLen) } : m))
  }
  /**
   * A question that ends without an answer. When it ran no tool, the conversation is as it was before it. Else what its
   * tools did stays, up to the last results, and a note says that it ended, so the next question does not do it again.
   * `shrink`: the model could not take the conversation, so what unanswered questions left in it is cut short
   * (shortenEnded). wasi-agents.ts __tin_settle is the same rule.
   */
  const settleHistory = (a: AgentInstance, shrink?: boolean) => {
    const { n0, lastLen, structured } = a.txn!
    const messages = a.messages
    if (messages.length < n0) return
    const ran = messages.slice(n0).some((m) => m.role === 'assistant' && m.content.some((b) => b.type === 'tool_use' && !(structured && b.name === 'answer')))
    if (!ran) {
      messages.length = n0
      const last = messages[n0 - 1]
      if (last && last.content.length > lastLen) last.content.length = lastLen
    } else {
      let end = messages.length
      while (end > n0 && !messages[end - 1].content.some((b) => b.type === 'tool_result')) end--
      messages.length = end
      messages.push({ role: 'assistant', content: [{ type: 'text', text: ENDED_NOTE }] })
    }
    if (shrink) shortenEnded(messages)
  }
  /** Answer a question now: the agent is this one's until it ends. */
  const answer = (a: AgentInstance, prompt: string, typeId: number, caller: TaskRecord, options: CallOptions): Reply | Promise<Reply> => {
    a.busy = true
    const count = a.messages.length
    const txn: Txn = (a.txn = { n0: count, lastLen: a.messages[count - 1]?.content.length ?? 0, structured: typeId >= 0 && types[typeId].k !== 'string', done: false })
    // however it ends, once: a question that gives no answer leaves a conversation the agent can be asked again with
    const end = (answered: boolean, e?: unknown) => {
      if (txn.done) return
      txn.done = true
      caller.stops.delete(stopped)
      if (!answered) settleHistory(a, (e as AgentFailure | undefined)?.shrink)
      release(a)
    }
    // the task that asked is stopped: the question ends now, whatever it is waiting for
    const stopped = () => end(false)
    caller.stops.add(stopped)
    const frame: Frame = { agent: a, parent: caller.frame, depth: (caller.frame?.depth ?? 0) + 1, max: a.maxTokens, used: 0 }
    let r: Reply | Promise<Reply>
    try {
      r = drive(askNow(a, prompt, typeId, frameScope(caller, frame), options))
    } catch (e) {
      end(false, e)
      throw e
    }
    if (!isPromise(r)) {
      end(true)
      return r
    }
    return r.then((reply) => (end(true), reply), (e) => {
      end(false, e)
      throw e
    })
  }
  /** What a question waits for, unless its task is stopped first. */
  const stoppable = <T>(task: TaskRecord, x: T | Promise<T>): T | Promise<T> => {
    if (!isPromise(x)) return x
    return new Promise<T>((resolve, reject) => {
      const stop = () => reject(new Stopped())
      task.stops.add(stop)
      x.then(
        (v) => (task.stops.delete(stop), resolve(v)),
        (e) => (task.stops.delete(stop), reject(e)),
      )
      if (task.state === 'stopped') stop()
    })
  }
  const answerSpecs = new Map<number, ToolSpec>()
  // with providers (tin run, tin serve) the name is not one of theirs; without any (a bare host) only the mock answers
  const noProviderFor = (label: string, wanted: string) =>
    new AgentFailure(opts.models ? `${label}: no model provider for '${wanted}': name one as provider:model (anthropic:, openai:, bedrock:, gemini:, mistral:, ollama:, … see tin.ad/docs/ref/providers/), or run offline with model: "mock"` : `${label}: no model provider for '${wanted}' here (only "mock" is built in)`, 'Failed', `no model provider for '${wanted}'`)
  const MOCK_MODEL = { chat: mockChat, model: 'mock' }
  const pushMessage = (a: AgentInstance, role: 'user' | 'assistant', content: Block[], raw?: unknown, container?: string) => {
    const last = a.messages[a.messages.length - 1]
    if (last && last.role === role && raw === undefined && last.raw === undefined && !container) last.content.push(...content)
    else a.messages.push({ role, content, ...(raw === undefined ? {} : { raw }), ...(container ? { container } : {}) })
  }
  const tel = opts.telemetry
  // open std span() handles; ones still open when the program panics are ended as errors (endUserSpans)
  let userSpanIds = 0
  const userSpans = new Map<number, { span: Span; task: TaskRecord; saved?: Span }>()
  const endUserSpans = (e: unknown) => {
    for (const [id, o] of [...userSpans].reverse()) {
      userSpans.delete(id)
      o.task.span = o.saved
      if (!(e instanceof TinExit)) o.span.fail(e, e instanceof TinPanic ? 'panic' : undefined)
      o.span.finish()
    }
  }
  /** \`task\` as seen by work under \`span\`: same record (state, children, id), its own span. */
  const spanScope = (task: TaskRecord, span: Span): TaskRecord => Object.assign(Object.create(task), { span })
  /** The same, for work done for a question. */
  const frameScope = (task: TaskRecord, frame: Frame): TaskRecord => Object.assign(Object.create(task), { frame })
  let conversations = 0
  /** Tool description, and the convention's "agent as a tool" transfer attributes for sub-agents. */
  const toolAttrs = (a: AgentMeta, name: string): Record<string, string> => {
    const entry = a.tools.find((t) => ('agent' in t ? t.agent.replace(/\./g, '_') === name : meta.tools[t.tool].name === name))
    if (!entry) return name === RUN_CODE ? { 'gen_ai.tool.description': 'Run a Tin program (code: true)' } : {}
    if ('agent' in entry) {
      const sub = meta.agents.find((m) => m.name === entry.agent)
      return { 'gen_ai.transfer.mode': 'return_to_caller', 'gen_ai.transfer.target.name': entry.agent, ...(sub?.description ? { 'gen_ai.tool.description': sub.description } : {}) }
    }
    const tm = meta.tools[entry.tool]
    return { ...(tm.description ? { 'gen_ai.tool.description': tm.description } : {}), ...(tm.guarded ? { 'tin.tool.guarded': 'true' } : {}) }
  }
  // without telemetry askNow IS askLoop: not even an extra generator frame
  const askNow = (a: AgentInstance, prompt: string, typeId: number, caller: TaskRecord, options: CallOptions): Steps<Reply> => (tel ? tracedAsk(a, prompt, typeId, caller, options) : askLoop(a, prompt, typeId, caller, options))
  const tracedAsk = function* (a: AgentInstance, prompt: string, typeId: number, caller: TaskRecord, options: CallOptions): Steps<Reply> {
    const t = tel!
    const label = a.meta.name || 'agent'
    const wanted = a.model || env('TIN_MODEL')
    // a stand-in is the mock in the spans too, never the model it stands in for
    let stand: string | undefined
    try {
      if (wanted !== 'mock' && !player) stand = opts.models?.(wanted)?.standIn
    } catch {}
    const { provider, model } = providerOf(stand === undefined ? wanted : 'mock')
    const structured = typeId >= 0 && types[typeId].k !== 'string'
    const conv = ((a as any).conversationId ??= `${label}-${++conversations}`)
    const at = a.telemetry
    const content = at?.content ?? t.captureContent
    const blocks = content ? promptBlocks(prompt) : undefined
    const span = t.tracer.start(`invoke_agent ${label}`, {
      parent: caller.span,
      // telemetry.sample: the share of this agent's NEW traces kept (a parent's decision always wins)
      sampled: !caller.span && at?.sample !== undefined ? Math.random() < at.sample : undefined,
      attrs: {
        ...at?.attributes,
        'gen_ai.operation.name': 'invoke_agent',
        'gen_ai.provider.name': provider,
        'gen_ai.agent.name': label,
        'gen_ai.request.model': model,
        ...(stand === undefined ? {} : { 'tin.stand_in': stand }),
        'gen_ai.conversation.id': conv,
        'gen_ai.output.type': structured ? 'json' : 'text',
        ...(a.meta.description ? { 'gen_ai.agent.description': a.meta.description } : {}),
        ...(a.maxTokens > 0 ? { 'tin.agent.max_tokens': a.maxTokens } : {}),
        ...(blocks ? { 'gen_ai.input.messages': messagesJson([{ role: 'user', content: blocks }]) } : {}),
      },
    })
    const usage = new Usage()
    try {
      const r: Reply = yield* askLoop(a, blocks ?? prompt, typeId, spanScope(caller, span), options, usage)
      if (content && r.text !== undefined) span.set('gen_ai.output.messages', JSON.stringify([{ role: 'assistant', parts: [{ type: 'text', content: r.text }], finish_reason: 'stop' }])).set('tin.tainted', ['gen_ai.output.messages:model'])
      return r
    } catch (e) {
      if (e instanceof Stopped) span.set('tin.task.state', 'stopped')
      else span.fail(e)
      throw e
    } finally {
      span.setAll(usage.attrs())
      span.finish()
      if (t.meter) agentMetrics(t.meter, span, usage)
    }
  }
  const askLoop = function* (a: AgentInstance, prompt: string | Block[], typeId: number, caller: TaskRecord, options: CallOptions, usage?: Usage): Steps<Reply> {
    const label = a.meta.name || 'agent'
    const txn = a.txn!
    // before the conversation is touched: not once the question has ended (a task that stopped itself runs on until it waits)
    const alive = () => {
      if (txn.done || caller.state === 'stopped') throw new Stopped()
    }
    const structured = typeId >= 0 && types[typeId].k !== 'string'
    const wrapped = structured && types[typeId].k !== 'struct'
    let tools = specsFor(a.meta)
    // tools lent for this question only (Robot.ask lends a robot's verbs): named, added to the agent's own
    if (options && Array.isArray((options as any).lend)) {
      const own = new Set(tools.map((t) => t.name))
      a.lent = ((options as any).lend as string[]).map((n) => meta.tools.findIndex((t) => t.name === n)).filter((i) => i >= 0 && !own.has(meta.tools[i].name))
      tools = [...tools, ...a.lent.map((i) => toolSpec(i))]
      options = { ...options }
      delete (options as any).lend
    }
    // this question's options: the declaration's, with A.with { ... } over them (once)
    const callOptions = options ? { ...(a.options ?? {}), ...options } : a.options
    // output: json — a typed reply through the API's structured outputs (the reply text is the JSON), no answer tool
    const native = structured && callOptions?.output === 'json'
    let outputSchema: unknown
    if (native) {
      const schema = schemaOf(types, typeId)
      outputSchema = wrapped ? { type: 'object', properties: { value: schema }, required: ['value'], additionalProperties: false } : schema
    }
    if (structured && !native) {
      let spec = answerSpecs.get(typeId)
      if (!spec) {
        const schema = schemaOf(types, typeId)
        spec = {
          name: 'answer',
          description: 'Give your final answer in the required shape. Call this exactly once, when you are done.',
          schema: wrapped ? { type: 'object', properties: { value: schema }, required: ['value'], additionalProperties: false } : schema,
        }
        answerSpecs.set(typeId, spec)
      }
      tools = [...tools, spec]
    }
    const wanted = a.model || env('TIN_MODEL')
    const mock = wanted === 'mock'
    const noProvider = () => noProviderFor(label, wanted)
    // a model name the resolver refuses (a bad tin: build, thinking level or header) is the agent's failure, so A.try returns it
    const resolve = (): ReturnType<NonNullable<typeof opts.models>> => {
      try {
        return opts.models?.(wanted)
      } catch (e) {
        if (e instanceof AgentFailure) throw e
        const why = e instanceof Error ? e.message : String(e)
        throw new AgentFailure(`${label}: ${why}`, 'Failed', why)
      }
    }
    const live = mock ? MOCK_MODEL : player && !opts.resume ? undefined : resolve()
    if (!live && !player) throw noProvider()
    if (live && 'standIn' in live && live.standIn !== undefined) standIn(live.standIn)
    const resolved = live ?? { chat: mockChat, model: 'replay' }
    const model = live?.model ?? 'replay'
    // a provider that answers synchronously (a scripted one, as in bench/agent-parts.mjs) keeps the
    // loop synchronous like the mock; a real one returns a Promise
    const chatLive = mock ? undefined : (req: ChatRequest, ctx?: ChatContext): ChatResponse | Promise<ChatResponse> => {
      if (player) {
        return (async () => {
          try {
            const hit = player.tryModel(req)
            const reply = hit ?? (opts.resume ? undefined : player.model(req, label))
            if (reply) {
              const who = player.standIn
              if (who !== undefined) {
                if (stoodIn === undefined) (opts.writeErr ?? write)(`note: this tape was recorded with the offline mock standing in for ${who}: its answers are not a model's, and no guarded call is approved.\n`)
                standIn(who)
              }
              return reply
            }
          } catch (e) {
            if (e instanceof RecordedFailure) throw new AgentFailure(`${label}: ${e.message}`, 'Failed', e.message)
            throw e
          }
          if (!live) throw noProvider()
          return await provider(req, ctx)
        })()
      }
      return provider(req, ctx)
    }
    const provider = (req: ChatRequest, ctx?: ChatContext): ChatResponse | Promise<ChatResponse> => {
      // recording: the streamed pieces as they came, so a replay calls `on text` the same number of times
      const pieces: string[] = []
      if (opts.record && req.onText) {
        const onText = req.onText
        req = { ...req, onText: (t: string) => (pieces.push(t), onText(t)) }
      }
      // given up when the asking task is stopped (not while recording: a tape keeps every reply, as it always has),
      // on Ctrl-C, or after the model timeout. \`request\` is what the provider sees, to end its own fetch
      const asked = opts.record ? undefined : signalOf(caller)
      if (asked?.aborted) throw new Stopped()
      const request = new AbortController()
      const failed = (e: unknown): never => {
        // a provider failure (auth, network, rate limit) is a panic that names the agent
        if (e instanceof TinPanic || e instanceof Stopped || e instanceof TinExit || !(e instanceof Error)) throw e
        opts.record?.model.push({ key: requestKey(req), agent: label, error: e.message })
        const status = (e as { status?: number }).status ?? 0
        a.lastReply = { error: e.message, status }
        const failure = new AgentFailure(`${label}: ${e.message}`, 'Failed', e.message)
        // the API refused the request itself: what the question added may be what it cannot take
        failure.shrink = status === 400 || status === 413
        throw failure
      }
      const keep = (res: ChatResponse) => {
        if (opts.record) {
          // raw (the provider's own blocks) only when it holds more than content: thinking + signatures,
          // redacted thinking, server tool blocks — so a replayed conversation sends them back as the API needs
          const { raw, ...rest } = res
          const who = 'standIn' in resolved ? resolved.standIn : undefined
          opts.record.model.push({ key: requestKey(req), agent: label, response: rawNeeded(raw) ? { ...rest, raw } : rest, ...(pieces.length > 1 ? { pieces } : {}), ...(who === undefined ? {} : { standIn: who }) })
        }
        return res
      }
      let r: ChatResponse | Promise<ChatResponse>
      try {
        r = resolved.chat(req, { ...ctx, signal: request.signal })
      } catch (e) {
        return failed(e)
      }
      if (!isPromise(r)) return keep(r)
      const reply = awaited(r, request, asked, keep, failed, label)
      if (opts.record) {
        recording.add(reply)
        const had = () => recording.delete(reply)
        reply.then(had, had)
      }
      return reply
    }
    const withAnswer = (system: string) => (structured && !native ? `${system}\n\nWhen you have your final answer, give it by calling the \`answer\` tool. Do not answer in plain text.`.trim() : system)
    alive()
    pushMessage(a, 'user', typeof prompt === 'string' ? promptBlocks(prompt) : prompt)
    const limit = a.maxTurns > 0 ? a.maxTurns : DEFAULT_MAX_TURNS
    let nudges = 0
    // text of earlier requests of this turn that the API paused (stop_reason pause_turn)
    let paused = ''
    // this question's frame: its own tokens and its helpers' count in it, and in every question above
    const frame = caller.frame!
    /** The budget that leaves the least room, this question's or one above it. */
    const tightest = (): Frame | undefined => {
      let best: Frame | undefined
      for (let f: Frame | undefined = frame; f; f = f.parent) if (f.max > 0 && (!best || f.max - f.used < best.max - best.used)) best = f
      return best
    }
    const spent = (f: Frame) => `${f === frame ? `${label}` : `${label}: ${f.agent.meta.name || 'agent'}`} used ${f.used} tokens, its budget is ${f.max}`
    // code: true: its programs, and the questions their tool calls ask, share one step budget (TaskRecord.code). `own`
    // is what this question's replies used: the rest of frame.used is its helpers'
    let own = 0
    const outer = caller.code
    const codeBudget: CodeBudget | undefined = a.meta.code
      ? {
          fuel: outer?.fuel ?? { left: CODE_FUEL },
          overspent: () => {
            for (let f: Frame | undefined = frame; f; f = f.parent) if (f.max > 0 && f.used >= f.max && (f !== frame || f.used > own)) return f.max
            return undefined
          },
        }
      : undefined
    for (let turn = 1; ; turn++) {
      if (turn > limit) throw new AgentFailure(`${label} did not finish within ${limit} turns (set maxTurns to allow more)`, 'TurnLimit', limit)
      // a token budget: no new model call once this question, or one it is part of, has used it up
      for (let f: Frame | undefined = frame; f; f = f.parent) if (f.max > 0 && f.used >= f.max) throw new AgentFailure(`${spent(f)} (set tokenBudget to allow more)`, 'OverBudget', f.max)
      a.turns++
      trace?.(`[${label}] turn ${turn} → ${model}`)
      caller.progress?.(`[${label}] turn ${turn} → ${model}`)
      // `on text` handlers run in order, on their own stack, while the reply streams in
      let handlers: Promise<unknown> | undefined
      const events = opts.events
      // (marked as handled at once: one that fails while the reply still streams would else end the process; the
      // question takes its failure below)
      const onTextHandler = a.on.text ? (chunk: string) => ((handlers = (handlers ?? Promise.resolve()).then(() => emit(a, caller, 'text', () => [newStr(chunk)]))).catch(() => {}), handlers) : undefined
      const onAny = events ? (chunk: string) => (events({ type: 'text', agent: label, text: chunk }), onTextHandler?.(chunk)) : onTextHandler
      // (a reply that streams on after its question ended is nobody's)
      const onText = onAny ? (chunk: string) => (txn.done ? undefined : onAny(chunk)) : undefined
      if (caller.state === 'stopped') throw new Stopped()
      const binds = tightest()
      // what is left of the tokenBudget; 0: nothing set a limit, so none of Tin's is sent and the model's own applies
      const outLimit = binds ? Math.max(1, binds.max - binds.used) : 0
      // system: is read now, before this call
      let said = a.system
      if (a.systemFn) {
        said = yield stoppable(caller, systemOf(a.systemFn, caller))
        alive()
      }
      const req: ChatRequest = { model, system: withAnswer(said), messages: a.messages, tools, maxTokens: outLimit, onText }
      if (outputSchema) req.outputSchema = outputSchema
      if (callOptions) req.options = callOptions
      // The model call. A stopped task does not wait for it. The handlers of what did stream belong to the question: when
      // the call fails they end first, and a panic of one is the failure (as natively, where they run inside the stream)
      const modelReply = function* (call: () => ChatResponse | Promise<ChatResponse>): Steps<ChatResponse> {
        try {
          return yield stoppable(caller, call())
        } catch (e) {
          if (handlers && !(e instanceof Stopped || e instanceof TurnStopped)) yield handlers
          throw e
        }
      }
      let res: ChatResponse
      if (!tel) res = yield* modelReply(() => (chatLive ? chatLive(req) : mockChat(req)))
      else {
        const p = providerOf(resolved && 'standIn' in resolved && resolved.standIn !== undefined ? 'mock' : wanted)
        const chatSpan = tel.tracer.start(`chat ${p.model}`, {
          kind: SpanKind.CLIENT,
          parent: caller.span,
          attrs: {
            'gen_ai.operation.name': 'chat',
            'gen_ai.provider.name': p.provider,
            'gen_ai.request.model': p.model,
            ...(outLimit ? { 'gen_ai.request.max_tokens': outLimit } : {}),
            'gen_ai.request.stream': !!onText,
            'gen_ai.agent.name': label,
            'gen_ai.conversation.id': (a as any).conversationId,
            'tin.agent.turn': turn,
            ...(player ? { 'tin.replay': true } : {}),
            ...a.telemetry?.attributes,
            ...((a.telemetry?.content ?? tel.captureContent) ? requestContentAttrs(req) : {}),
          },
        })
        let got: ChatResponse | undefined
        try {
          res = got = yield* modelReply(() => (chatLive ? chatLive(req, { traceparent: chatSpan.traceparent(), tracestate: chatSpan.ctx.traceState }) : mockChat(req)))
          chatSpan.setAll(responseAttrs(res))
          if (a.telemetry?.content ?? tel.captureContent) chatSpan.setAll(outputContentAttrs(res)).set('tin.tainted', ['gen_ai.output.messages:model'])
          if (res.stop === 'refusal' || res.stop === 'max_tokens') chatSpan.set('error.type', res.stop)
          usage?.add(res)
        } catch (e) {
          chatSpan.fail(e, (e as any)?.variant === 'Failed' ? 'provider_error' : undefined)
          throw e
        } finally {
          chatSpan.finish()
          if (tel.meter) chatMetrics(tel.meter, chatSpan, got)
        }
      }
      // the task that asked was stopped while the model was thinking: drop the reply, run no tools
      alive()
      if (handlers) yield handlers
      alive()
      a.tokens += res.inputTokens + res.outputTokens
      for (let f: Frame | undefined = frame; f; f = f.parent) f.used += res.inputTokens + res.outputTokens
      own += res.inputTokens + res.outputTokens
      a.lastReply = replyInfo(res)
      // A budget counts what the provider reports, and Tin counts nothing itself: a reply without usage cannot be
      // counted, so under a budget it fails the question (it would run for ever for nothing). Without one it counts 0.
      if (binds && unreported(res)) {
        const why = `the model reported no token usage, so the tokenBudget of ${binds.max} cannot be kept`
        throw new AgentFailure(`${label}: ${why}: use a model server that reports usage, or remove tokenBudget`, 'Failed', why)
      }
      if (res.stop === 'refusal') throw new AgentFailure(`${label}: the model declined this request${res.detail ? ` (${res.detail})` : ''}`, 'Refused', res.detail ?? '')
      if (res.stop === 'max_tokens') {
        // the reply was cut because the agent's own budget capped it: say so (seen live), it is not the model's limit
        if (binds && res.outputTokens >= outLimit) throw new AgentFailure(`${spent(binds)}: the last reply was cut off at the ${outLimit} output tokens left (set tokenBudget to allow more)`, 'OverBudget', binds.max)
        throw new AgentFailure(`${label}: the model ran out of output tokens mid-reply`, 'Cut')
      }
      if (res.stop === 'context') {
        const full = new AgentFailure(`${label}: the conversation filled the model's context window (reset() it, or start fresh())`, 'Cut')
        full.shrink = true
        throw full
      }
      if (!res.content.length) res.content.push({ type: 'text', text: '' })
      distinctCalls(res)
      // calls whose arguments were not JSON: answered with an error below, never run; the mark stays out of the
      // conversation (and a tape's reply is left as it was recorded)
      let unread: Set<Block> | undefined
      let content = res.content
      if (content.some((b) => b.type === 'tool_use' && b.invalid)) {
        unread = new Set()
        content = content.map((b) => {
          if (b.type !== 'tool_use' || !b.invalid) return b
          const call: Block = { type: 'tool_use', id: b.id, name: b.name, input: {} }
          unread!.add(call)
          return call
        })
      }
      pushMessage(a, 'assistant', content, res.raw, res.container)
      let text = content.map((b) => (b.type === 'text' ? b.text : '')).join('')
      const uses = content.filter((b) => b.type === 'tool_use') as Extract<Block, { type: 'tool_use' }>[]
      // pause_turn: a server tool loop hit its limit; sending the paused reply back unchanged continues it
      if (res.stop === 'pause' && !uses.length) {
        paused += text
        continue
      }
      text = paused + text
      if (!uses.length) {
        // a reply with no text and no tool call is not an answer (seen live: a reasoning model that
        // ends its turn after thinking only); ask twice, then fail with NoAnswer
        if (!structured && !text.trim() && res.stop === 'end') {
          if (++nudges > 2) throw new AgentFailure(`${label}: the model ended its turn ${nudges} times without an answer`, 'NoAnswer')
          pushMessage(a, 'user', [{ type: 'text', text: 'Your last reply was empty. Reply with your final answer.' }])
          continue
        }
        if (!structured) return { text }
        if (native) {
          try {
            const v = JSON.parse(text)
            return { value: fromJS(wrapped ? v?.value : v, typeId, 'answer') }
          } catch (e: any) {
            if (++nudges > 3) throw new AgentFailure(`${label} never produced a typed answer`, 'NoAnswer')
            pushMessage(a, 'user', [{ type: 'text', text: `That was not a valid answer (${e.message}). Reply with the JSON only.` }])
            continue
          }
        }
        if (++nudges > 3) throw new AgentFailure(`${label} never produced a typed answer`, 'NoAnswer')
        pushMessage(a, 'user', [{ type: 'text', text: 'Reply by calling the `answer` tool with your final answer.' }])
        continue
      }
      let final: { value: number } | undefined
      // tool calls from one model turn run concurrently, each on its own stack
      // each call has its result in the history from the start: "interrupted" until it comes in
      pushMessage(a, 'user', uses.map((u): Block => ({ type: 'tool_result', id: u.id, text: INTERRUPTED, isError: true })))
      const results = a.messages[a.messages.length - 1].content
      const came = (u: Block, b: Block) => {
        if (!txn.done) results[uses.indexOf(u as (typeof uses)[number])] = b
        return b
      }
      const useTool = function* (u: Extract<Block, { type: 'tool_use' }>): Steps<Block> {
          if (structured && u.name === 'answer') {
            if (unread?.has(u)) return came(u, { type: 'tool_result', id: u.id, text: unreadable(u.name), isError: true })
            try {
              final = { value: fromJS(wrapped ? u.input?.value : u.input, typeId, 'answer') }
              return came(u, { type: 'tool_result', id: u.id, text: 'Answer accepted.', isError: false })
            } catch (e: any) {
              return came(u, { type: 'tool_result', id: u.id, text: `Error: ${e.message}. Call \`answer\` again with a corrected value.`, isError: true })
            }
          }
          if (tel) return yield* tracedTool(u)
          return yield* toolCall(u, caller)
      }
      const tracedTool = function* (u: Extract<Block, { type: 'tool_use' }>): Steps<Block> {
          const t = tel!
          if (usage) usage.tools++
          const span = t.tracer.start(`execute_tool ${u.name}`, {
            parent: caller.span,
            attrs: {
              'gen_ai.operation.name': 'execute_tool',
              'gen_ai.tool.name': u.name,
              'gen_ai.tool.call.id': u.id,
              'gen_ai.tool.type': 'function',
              'gen_ai.agent.name': label,
              'gen_ai.conversation.id': (a as any).conversationId,
              ...toolAttrs(a.meta, u.name),
              // the model chose these arguments: model-tainted, as in taint.ts
              ...((a.telemetry?.content ?? t.captureContent) ? { 'gen_ai.tool.call.arguments': JSON.stringify(u.input ?? {}), 'tin.tainted': ['gen_ai.tool.call.arguments:model'] } : {}),
            },
          })
          try {
            const b: Block = yield* toolCall(u, spanScope(caller, span))
            if (b.type === 'tool_result') {
              if (a.telemetry?.content ?? t.captureContent) span.set('gen_ai.tool.call.result', b.text)
              if (b.isError) span.set('error.type', 'tool_error').set('tin.tool.error', b.text.slice(0, 500))
            }
            return b
          } catch (e) {
            if (!(e instanceof Stopped)) span.fail(e)
            throw e
          } finally {
            span.finish()
            if (t.meter) toolMetrics(t.meter, span)
          }
      }
      const toolCall = function* (u: Extract<Block, { type: 'tool_use' }>, caller: TaskRecord): Steps<Block> {
          const inputText = trace || caller.progress || a.on.toolCall ? JSON.stringify(u.input ?? {}) : ''
          trace?.(`[${label}]   call ${u.name}(${inputText})`)
          caller.progress?.(`[${label}]   call ${u.name}(${inputText})`)
          opts.events?.({ type: 'tool', agent: label, name: u.name, input: u.input ?? {} })
          const before = a.on.toolCall ? emit(a, caller, 'toolCall', () => [newStr(u.name), newStr(inputText)]) : undefined
          if (before) yield before
          // a program the model wrote runs under this question's budget
          const asker: TaskRecord = codeBudget && u.name === RUN_CODE ? Object.assign(Object.create(caller), { code: codeBudget }) : caller
          const r: ToolOutcome = unread?.has(u) ? { text: unreadable(u.name), isError: true } : yield* runTool(a, asker, u.name, u.input)
          trace?.(`[${label}]   ${r.isError ? 'error' : 'result'} ${u.name}: ${r.text.length > 200 ? r.text.slice(0, 200) + '…' : r.text}`)
          caller.progress?.(`[${label}]   ${r.isError ? 'error' : 'result'} ${u.name}: ${r.text.length > 200 ? r.text.slice(0, 200) + '…' : r.text}`)
          const done = came(u, { type: 'tool_result', id: u.id, text: r.text, isError: r.isError })
          opts.events?.({ type: 'tool_result', agent: label, name: u.name, output: r.text, ok: !r.isError })
          const after = a.on.toolResult ? emit(a, caller, 'toolResult', () => [newStr(u.name), newStr(r.text), r.isError ? 0 : 1]) : undefined
          if (after) yield after
          return done
      }
      // tool calls from one model turn run concurrently: each runs until it has to wait
      const plain = !trace && !caller.progress && !tel && !opts.events && !a.on.toolCall && !a.on.toolResult
      const started = uses.map((u): Block | Promise<Block> => {
        if (plain && !(structured && u.name === 'answer') && !unread?.has(u)) {
          const r = quickTool(a, caller, u.name, u.input)
          if (r) return came(u, { type: 'tool_result', id: u.id, text: r.text, isError: r.isError })
        }
        return drive(useTool(u))
      })
      if (started.some(isPromise)) {
        // every call is waited for (a handler's panic must not lose the results still coming), then the first failure;
        // exit() waits for nobody
        const exits = new Promise<never>((_, reject) => started.forEach((p) => isPromise(p) && p.catch((e) => e instanceof TinExit && reject(e))))
        const all: PromiseSettledResult<Block>[] = yield stoppable(caller, Promise.race([Promise.allSettled(started), exits]))
        for (const s of all) if (s.status === 'rejected') throw s.reason
      }
      alive()
      if (final) return final
    }
  }

  /** \`A.try(...)\`: Ok(answer), or Err(AgentError) for a failed loop; anything else still panics. */
  const settleTry = (resultId: number, reply?: Reply, e?: unknown): number => {
    const rt = types[resultId] as Extract<TypeDesc, { k: 'enum' }>
    const [okV, errV] = [rt.variants.find((v) => v.name === 'Ok')!, rt.variants.find((v) => v.name === 'Err')!]
    let tag: typeof okV
    let slot: number
    if (reply) {
      tag = okV
      slot = reply.value ?? newStr(reply.text ?? '')
    } else {
      if (!(e instanceof AgentFailure)) throw e
      tag = errV
      const et = types[errV.fields[0].type] as Extract<TypeDesc, { k: 'enum' }>
      const variant = et.variants.find((v) => v.name === e.variant)!
      const val: Record<string, unknown> = { type: e.variant }
      if (variant.fields.length) val[variant.fields[0].name] = e.detail ?? ''
      slot = fromJS(val, errV.fields[0].type, 'AgentError')
    }
    const p = ex.__alloc(tag.size)
    setI32(p, tag.tag)
    const f = tag.fields[0]
    writeSlot(p + f.off, types[f.type], slot)
    return p
  }

  // ── imports ────────────────────────────────────────────────────────────
  const tank = typeof opts.fuel === 'object' ? opts.fuel : { left: opts.fuel ?? Infinity }
  let parseOk = false
  const imports: Record<string, WebAssembly.ImportValue | LazySuspending> = {
    print: (p: number) => write(readStr(p) + '\n'),
    write: (p: number) => write(readStr(p)),
    eprint: (p: number) => (opts.writeErr ?? write)(readStr(p) + '\n'),
    panic: (p: number) => {
      throw new TinPanic(readStr(p))
    },
    float_to_str: (v: number) => newStr(formatFloat(v)),
    duration_to_str: (ms: number) => newStr(formatDuration(ms)),
    float_fixed: (v: number, digits: number) => newStr(v.toFixed(Math.min(Math.max(digits, 0), 20))),
    parse_float: (p: number) => {
      const s = readStr(p).trim()
      const v = s === '' ? NaN : Number(s)
      parseOk = !Number.isNaN(v)
      return parseOk ? v : 0
    },
    parse_ok: () => (parseOk ? 1 : 0),
    bytes_encode: (kind: number, src: number, n: number, dst: number) => bytesEncode(ex.memory.buffer, kind, src >>> 0, n, dst >>> 0),
    bytes_decode: (kind: number, src: number, n: number, dst: number) => bytesDecode(ex.memory.buffer, kind, src >>> 0, n, dst >>> 0),
    sin: Math.sin,
    cos: Math.cos,
    tan: Math.tan,
    exp: Math.exp,
    ln: Math.log,
    pow: Math.pow,
    random: () => taped('random', Math.random),
    // crypto-strength bytes (Web Crypto: Node, browsers, workers); taped as hex so a replay hands back the same bytes
    random_bytes: (n: number) => {
      const hex: string = taped('bytes', () => {
        const b = new Uint8Array(n)
        globalThis.crypto.getRandomValues(b)
        return Array.from(b, (x) => x.toString(16).padStart(2, '0')).join('')
      })
      if (hex.length !== 2 * n) throw new TapeMismatch(`replay: randomBytes(${n}) got ${hex.length / 2} bytes from the tape — record it again with --record.`)
      const b = new Uint8Array(n)
      for (let i = 0; i < n; i++) b[i] = parseInt(hex.slice(2 * i, 2 * i + 2), 16)
      return newRaw(b)
    },
    // a digest of the bytes at data (an HMAC under key for kinds 4 and 5) written at out → 1; 0 leaves it to the module
    digest: (kind: number, key: number, data: number, out: number) => {
      const h = digestHashes()
      const alg = DIGEST_ALGS[kind]
      if (!h || !alg || !h.has.has(alg) || (kind !== 6 && getI32(data) < DIGEST_SHORT)) return 0
      const at = (p: number) => new Uint8Array(ex.memory.buffer, (p >>> 0) + 4, getI32(p))
      const d = kind === 4 || kind === 5 ? h.c.createHmac(alg, at(key)).update(at(data)).digest() : h.c.hash ? h.c.hash(alg, at(data), 'buffer') : h.c.createHash(alg).update(at(data)).digest()
      bytesView().set(d, out >>> 0)
      return 1
    },
    now: () => (fake ? fake.base + fake.elapsed : opts.clock ? opts.clock.now() : performance.now() - started),
    // taped (uuidV7 is built on it); a tape from before the clock was taped has no wall list and reads the live clock
    wall_ms: () => (fake ? fake.wall + fake.elapsed : player && !player.tape.wall ? Date.now() : taped('wall', Date.now)),
    clock_fake: (start: number) => {
      // now() goes on from a whole millisecond and moves by exact sums of sleeps, so differences stay exact
      const t = fake ? fake.base + fake.elapsed : Math.ceil(opts.clock ? opts.clock.now() : performance.now() - started)
      fake = { base: t, elapsed: 0, wall: start }
    },
    clock_advance: (ms: number) => {
      if (!fake) throw new TinPanic('advanceClock: call fakeClock(start) first: the real clock cannot be moved')
      fake.elapsed += Math.max(0, ms)
      pumpSoon()
    },
    sleep: suspending('sleep', (ms: number) => {
      if (fake) {
        let cancel = () => {}
        const promise = new Promise((r) => (cancel = fakeTimer(ms, () => r(undefined))))
        return { promise, cancel }
      }
      if (opts.clock) return { promise: Promise.resolve(opts.clock.sleep(Math.max(0, ms))), cancel: () => {} }
      // sleep(d) waits at least d: timers may fire a little early against performance.now(), so re-arm
      let timer: ReturnType<typeof setTimeout>
      const until = performance.now() + Math.max(0, ms)
      const promise = new Promise((r) => {
        const arm = () => {
          const left = until - performance.now()
          if (left > 0) timer = setTimeout(arm, Math.ceil(left))
          else r(undefined)
        }
        arm()
      })
      return { promise, cancel: () => clearTimeout(timer) }
    }),
    spawn: (_fn: number, envPtr: number) => {
      // the environment record is [table index][task record][arguments...]
      const task = newTask(getI32(envPtr + 4), current())
      const from = taskClock()
      track(runTask(task, '__invoke0', envPtr))
      // what it ran before it first paused (all of it, for a task that never does): within counts it against its limit
      const ran = taskClock() - from
      if (ran >= 5) firstRuns.set(task.id, ran)
      else firstRuns.delete(task.id)
    },
    task_stop: (taskPtr: number) => {
      const task = tasks.get(taskPtr)
      if (task) stopTree(task)
    },
    task_in_time: (ptr: number, ms: number) => {
      const ran = firstRuns.get(ptr)
      return ran === undefined || !(ran > ms) ? 1 : 0
    },
    task_wait: suspending('within', (taskPtr: number, ms: number) => {
      const left = ms - (firstRuns.get(taskPtr) ?? 0)
      if (left < 0 && firstRuns.has(taskPtr)) return 0
      if (getI32(taskPtr) !== 0) return 1
      // in time means finished by then: a task that computes past the limit and then ends is late
      const until = taskClock() + Math.max(0, left)
      let timer: ReturnType<typeof setTimeout> | undefined
      let cancelFake = () => {}
      const stop = () => (timer !== undefined ? clearTimeout(timer) : cancelFake())
      const promise = new Promise<number>((resolve) => {
        if (fake) cancelFake = fakeTimer(left, () => resolve(0))
        else timer = setTimeout(() => resolve(0), Math.max(0, left))
        const list = waiters.get(taskPtr) ?? []
        list.push(() => {
          stop()
          resolve(taskClock() <= until ? 1 : 0)
        })
        waiters.set(taskPtr, list)
      })
      return { promise, cancel: stop }
    }),
    await_task: suspending('await', (task: number) => new Promise<void>((resolve) => {
      const list = waiters.get(task) ?? []
      list.push(resolve)
      waiters.set(task, list)
    })),
    // An export wrapped in WebAssembly.promising always resolves on a later microtask, even
    // when spawn ran it to completion. Publish its result before the spawning code continues.
    // Leave stopped tasks and parents with live children to runTask's normal cleanup.
    task_done: (ptr: number) => {
      const task = current()
      if (ptr === task.id && ptr > 0 && task.state === 'running' && !task.children.size) settle(task, 'done')
    },
    fetch: suspending('fetch', async (p: number) => {
      const url = readStr(p)
      const task = current()
      const ctl = new AbortController()
      const reply = await taped('fetch', async () => {
        try {
          // the calling task's span goes out as the W3C traceparent (telemetry only)
          const span = task.span
          const init: RequestInit = { signal: ctl.signal }
          if (span) {
            const headers: Record<string, string> = { traceparent: span.traceparent() }
            if (span.ctx.traceState) headers.tracestate = span.ctx.traceState
            init.headers = headers
          }
          fetching.add(ctl)
          const res = await (opts.fetch ?? globalThis.fetch)(url, init)
          const body = await res.text()
          // no reason phrase: HTTP/2 has none, so it would differ between hosts
          return res.ok ? '+' + body : `-HTTP ${res.status}`
        } catch (e: any) {
          return '-' + fetchErrorText(url, e)
        } finally {
          fetching.delete(ctl)
        }
      })
      return newStr(reply)
    }),
    fetch_ok: () => 1,
    // std/mesh: '+' + the answer (JSON for peers and samples, '' for a sample that did not come in time) or '-' + the reason; every reply goes on the tape, so a replay needs no network
    ...(() => {
      const NO_MESH = 'mesh: this host has no mesh (tin run joins one; RuntimeOptions.mesh in an embedding)'
      // an agent answering unsigned asks may not carry them on into the mesh
      const NO_RELAY = 'mesh: this program answers unsigned asks (serveOpen), so it may not ask or publish on the mesh itself'
      const call = (live: (m: MeshHost) => Promise<string>) =>
        taped('mesh', async () => {
          if (!opts.mesh) return '-' + NO_MESH
          try { return '+' + (await live(opts.mesh)) } catch (e: any) { return '-' + (e?.message ?? String(e)) }
        })
      const bluetooth = (m: MeshHost, peer?: string) => {
        if (!m.bluetooth) throw new Error('mesh: Bluetooth Messaging needs a native Bluetooth build or RuntimeOptions.mesh.bluetooth')
        if (peer !== undefined && !/^btm:[a-f0-9]{32}$/.test(peer)) throw new Error('mesh: expected btm: and 32 lowercase hex digits')
        return m.bluetooth
      }
      const topicError = (key: string, publish: boolean) => {
        const bad = publish ? checkPublishKey(key) : checkSubscribeKey(key)
        if (bad) return bad
        if (key.split('/')[0] === 'agents') return 'mesh: agents/… belongs to Bluetooth Messaging'
        if (key.length > 63) return 'mesh: Bluetooth topics take at most 63 bytes'
      }
      return {
        mesh_bt_open: suspending('mesh_bt_open', async (p: number) => {
          const name = readStr(p)
          return newStr(await call((m) => {
            if (!name || enc.encode(name).length > 32 || name.includes('\0')) throw new Error('mesh: Bluetooth names take 1 to 32 UTF-8 bytes without NUL')
            return bluetooth(m).open(name)
          }))
        }),
        mesh_bt_peers: suspending('mesh_bt_peers', async () => newStr(await call(async (m) => JSON.stringify(await bluetooth(m).peers())))),
        mesh_bt_send: suspending('mesh_bt_send', async (p: number, t: number, ms: number) => {
          const peer = readStr(p), text = readStr(t)
          return newStr(await call(async (m) => {
            if (servingOpen) throw new Error(NO_RELAY)
            if (enc.encode(text).length > 16384) throw new Error('mesh: Bluetooth messages take at most 16384 bytes including the agent envelope')
            await bluetooth(m, peer).send(peer, text, ms)
            return 'null'
          }))
        }),
        mesh_bt_receive: suspending('mesh_bt_receive', async (ms: number) => newStr(await call(async (m) => {
          const msg = await bluetooth(m).receive(ms)
          return msg ? JSON.stringify(msg) : ''
        }))),
        mesh_bt_serve: suspending('mesh_bt_serve', async () => newStr(await call(async (m) => String(await bluetooth(m).serve())))),
        mesh_peers: suspending('mesh_peers', async () => newStr(await call(async (m) => JSON.stringify(await m.peers())))),
        mesh_ask: suspending('mesh_ask', async (p: number, t: number, ms: number) => {
          const peer = readStr(p), text = readStr(t)
          return newStr(await call((m) => {
            if (servingOpen) throw new Error(NO_RELAY)
            return (peer.startsWith('btm:') ? bluetooth(m, peer) : m).ask(peer, text, ms)
          }))
        }),
        mesh_put: suspending('mesh_put', async (k: number, j: number) => {
          const key = readStr(k), json = readStr(j)
          // checked here, not in each host: no backend may let publish() write a fabric's own keys
          if (key.startsWith('btm://')) return newStr(await call(async (m) => {
            const topic = key.slice(6), bad = topicError(topic, true)
            if (bad) throw new Error(bad)
            if (servingOpen) throw new Error(NO_RELAY)
            if (enc.encode(json).length > 320) throw new Error('mesh: Bluetooth publications take at most 320 bytes')
            await bluetooth(m).put(topic, json)
            return 'null'
          }))
          const bad = checkPublishKey(key)
          return newStr(await call(async (m) => { if (bad) throw new Error(bad); if (servingOpen) throw new Error(NO_RELAY); await m.put(key, json); return 'null' }))
        }),
        mesh_sub: suspending('mesh_sub', async (k: number) => {
          const key = readStr(k)
          const bt = key.startsWith('btm://'), topic = bt ? key.slice(6) : key
          const bad = bt ? topicError(topic, false) : checkSubscribeKey(key)
          const r = await call(async (m) => { if (bad) throw new Error(bad); return String(await (bt ? bluetooth(m) : m).subscribe(topic)) })
          return r[0] === '+' ? Number(r.slice(1)) : (meshErr = r.slice(1), 0)
        }),
        mesh_events: suspending('mesh_events', async (t: number, d: number) => {
          const tenant = readStr(t), device = readStr(d)
          const r = await call(async (m) => {
            for (const [what, v] of [['tenant', tenant], ['device', device]]) if (!MESH_ID.test(v)) throw new Error(`mesh: ${what} ${JSON.stringify(v)} must be letters, digits or _ . : -`)
            if (!m.events) throw new Error('mesh: this mesh has no devices')
            return String(await m.events(tenant, device))
          })
          return r[0] === '+' ? Number(r.slice(1)) : (meshErr = r.slice(1), 0)
        }),
        mesh_next: suspending('mesh_next', async (h: number, ms: number) =>
          newStr(h === 0 ? '-' + meshErr : await call(async (m) => { const v = await m.next(h, ms); return v ?? '' }))),
        // serving: the host's gate (src/mesh-host.ts ServeGate) drops repeats and refuses hops and floods first
        mesh_serve: suspending('mesh_serve', async (n: number, open: number) => {
          const name = readStr(n)
          return newStr(await call(async (m) => {
            if (!m.serve) throw new Error('mesh: this mesh cannot serve agents')
            // design §4: unsigned asks only on a network the person running the program vouches for
            if (open && env('TIN_MESH_TRUSTED') !== '1') throw new Error('mesh: serveOpen answers unsigned asks from anyone on the network; run with TIN_MESH_TRUSTED=1 only on a network you trust (signed serving comes with mesh identities)')
            const h = await m.serve(name, !!open)
            if (open) servingOpen = true
            // what tin caps cannot show yet (the name is a run-time value): who this program now answers as, and how
            const who = (m as any).id ?? name
            opts.writeErr?.(`mesh: serving ${name} as ${who} (${open ? 'open: unsigned asks' : 'signed asks only'}; the tiny fabric is cleartext)\n`)
            return String(h)
          }))
        }),
        mesh_take: suspending('mesh_take', async (h: number, ms: number) => newStr(await call(async (m) => (await m.take!(h, ms)) ?? ''))),
        mesh_answer: suspending('mesh_answer', async (h: number, t: number, x: number, ok: number) => {
          const turn = readStr(t), text = readStr(x)
          if (ok === 2) return newStr(await call(async (m) => String(await m.replyPart?.(h, turn, text) ?? false)))
          return newStr(await call(async (m) => (await m.answer!(h, turn, text, !!ok), 'null')))
        }),
        // a robot served as a device: an e-stop latches its world here before the program hears of it; a resume the
        // program publishes (its estop event, engaged false) releases it
        mesh_mount: suspending('mesh_mount', async (t: number, d: number, rec: number, w: number, real: number) => {
          const tenant = readStr(t), device = readStr(d), record = readStr(rec)
          return newStr(await call(async (m) => {
            for (const [what, v] of [['tenant', tenant], ['device', device]]) if (!MESH_ID.test(v)) throw new Error(`mesh: ${what} ${JSON.stringify(v)} must be letters, digits or _ . : -`)
            if (!m.mount) throw new Error('mesh: this mesh cannot serve devices')
            const h = await m.mount(tenant, device, record, { real: !!real, onEstop: () => { if (w > 0) robotTable.latch(w) } })
            mountedWorld.set(h, w)
            opts.writeErr?.(`mesh: serving ${device} in tenant ${tenant} as a strands-robots device\n`)
            return String(h)
          }))
        }),
        mesh_emit: suspending('mesh_emit', async (h: number, n: number, j: number) => {
          const name = readStr(n), json = readStr(j)
          return newStr(await call(async (m) => {
            if (!m.emit) throw new Error('mesh: this mesh cannot serve devices')
            if (name === 'estop' && JSON.parse(json)?.engaged === false) robotTable.unlatch(mountedWorld.get(h) ?? 0)
            await m.emit(h, name, json)
            return 'null'
          }))
        }),
        mesh_devices: suspending('mesh_devices', async (t: number, ms: number) => {
          const tenant = readStr(t)
          return newStr(await call(async (m) => {
            if (!MESH_ID.test(tenant)) throw new Error(`mesh: tenant ${JSON.stringify(tenant)} must be letters, digits or _ . : -`)
            if (!m.devices) throw new Error('mesh: this mesh has no devices')
            return m.devices(tenant, ms)
          }))
        }),
        ...Object.fromEntries((['mesh_rpc', 'mesh_act'] as const).map((h) => [h, suspending(h, async (...a: number[]) => {
          const tenant = readStr(a[0]), device = readStr(a[1])
          const [name, args, ms] = h === 'mesh_act' ? ['act', readStr(a[2]), a[3]] : [readStr(a[2]), readStr(a[3]), a[4]]
          return newStr(await call(async (m) => {
            for (const [what, v] of [['tenant', tenant], ['device', device], ['rpc', name]]) if (!MESH_ID.test(v)) throw new Error(`mesh: ${what} ${JSON.stringify(v)} must be letters, digits or _ . : -`)
            // a move goes only through mesh_act (capability robot.move, a taint sink): observe/describe may not be a move.
            // A stop (estop, stop, hold) never moves, and resume is the prelude's, after a person's yes (Robot.resume)
            if (h === 'mesh_rpc' && !['observe', 'describe', 'estop', 'stop', 'hold', 'resume'].includes(name)) throw new Error(`mesh: ${name} is not a read; moves go through mesh.act`)
            if (!m.rpc) throw new Error('mesh: this mesh has no devices')
            return m.rpc(tenant, device, name, args, ms)
          }))
        })])),
        mesh_estop: suspending('mesh_estop', async (t: number, s: number) => {
          const tenant = readStr(t), sel = readStr(s)
          return newStr(await call(async (m) => (await m.estop(tenant, sel), 'null')))
        }),
      }
    })(),
    // std span(): the new span becomes the calling task's current one until span_end puts the old one back
    span_start: (p: number) => {
      const t = opts.telemetry
      if (!t) return 0
      const task = current()
      const span = t.tracer.start(readStr(p), { parent: task.span, attrs: { 'tin.span.kind': 'user' } })
      const id = ++userSpanIds
      userSpans.set(id, { span, task, saved: task.span })
      task.span = span
      return id
    },
    span_end: (id: number) => {
      const open = userSpans.get(id)
      if (!open) return
      userSpans.delete(id)
      open.task.span = open.saved
      open.span.finish()
      if (opts.telemetry?.meter && open.span.name.startsWith('robot.run ')) robotMetrics(opts.telemetry.meter, open.span)
    },
    span_attr: (k: number, v: number) => {
      const span = opts.telemetry ? current().span : undefined
      if (span) userAttr(span, readStr(k), readStr(v))
    },
    robot_open: suspending('robot', async (k: number, w: number) => robotTable.openWorld(readStr(k), readStr(w))),
    robot_error: () => newStr(robotTable.error),
    robot_set: (h: number, i: number, x: number) => robotTable.set(h, i, x),
    robot_step: suspending('robot', (h: number, s: number) => robotTable.step(h, s) as any),
    robot_q: (h: number, i: number) => robotTable.q(h, i),
    robot_qd: (h: number, i: number) => robotTable.qd(h, i),
    robot_time: (h: number) => robotTable.time(h),
    robot_base: (h: number, i: number) => robotTable.base(h, i),
    robot_camera: suspending('robot', async (h: number, n: number, w: number, hh: number) => newRaw(await robotTable.camera(h, readStr(n), w, hh))),
    robot_body: (h: number, n: number) => newStr(robotTable.body(h, readStr(n))),
    robot_close: (h: number) => robotTable.close(h),
    robot_cmd: suspending('robot', async (h: number, c: number) => newStr(await robotTable.cmd(h, readStr(c)))),
    // the robot verbs an agent's tools act on: -1 reads the value kept, anything else replaces it (the old one back)
    robot_lend: (slot: number, p: number) => { if (p === -1) return lentVerbs[slot & 1]; const old = lentVerbs[slot & 1]; lentVerbs[slot & 1] = p; return old },
    policy_open: suspending('policy', async (k: number, m: number, w: number) => policyTable.openPolicy(readStr(k), readStr(m), w)),
    policy_error: () => newStr(policyTable.error),
    policy_set: (h: number, i: number, x: number) => policyTable.set(h, i, x),
    policy_act: suspending('policy', (h: number, w: number, period: number, t: number) => policyTable.act(h, w, period, t) as any),
    policy_out: (h: number, i: number) => policyTable.out(h, i),
    policy_name: (h: number) => newStr(policyTable.name(h)),
    policy_close: (h: number) => policyTable.close(h),
    // SQLite (std/sqlite): the host's engine behind the contract in src/sqlite-host.ts
    sqlite_open: (p: number) => {
      const host = opts.fs?.sqlite
      if (!host) return (sqliteLast = '-' + SQLITE_UNAVAILABLE), 0
      const r = host.open(readStr(p))
      if (typeof r === 'string') return (sqliteLast = '-' + r), 0
      return r
    },
    sqlite_answer: () => newStr(sqliteLast),
    sqlite_run: (h: number, sql: number, values: number, mode: number) => newStr(sqliteAnswer(opts.fs?.sqlite, h, readStr(sql), readRaw(values), mode)),
    sqlite_close: (h: number) => opts.fs?.sqlite?.close(h),
    fs_read: (p: number) => {
      const path = readStr(p)
      const bad = fsCheck(path)
      if (bad) return newStr('-' + bad)
      try {
        const data = opts.fs!.read(path)
        const out = new Uint8Array(data.length + 1)
        out[0] = 43
        out.set(data, 1)
        return newRaw(out)
      } catch (e: any) {
        return newStr('-' + (e?.message ?? String(e)))
      }
    },
    proc_run: (c: number, a: number, inherit: number) => {
      const cmd = readStr(c)
      const joined = readStr(a)
      // each argument ends in a NUL (so [] and [""] differ)
      const args = joined.length ? joined.slice(0, -1).split('\0') : []
      if (!opts.fs?.exec) return newStr('-' + EXEC_UNAVAILABLE)
      return procReply(() => opts.fs!.exec!(cmd, args, !!inherit, undefined, meta.ceiling))
    },
    proc_run2: (c: number, a: number, o: number, i: number, inherit: number) => {
      const cmd = readStr(c)
      const joined = readStr(a)
      const args = joined.length ? joined.slice(0, -1).split('\0') : []
      const parts = readStr(o).split('\0')
      const stdin = readRaw(i)
      const xo: ExecOptions = { cwd: parts[0], timeoutMs: Number(parts[1]) || 0, clear: parts[2] === '1', stdin: stdin.length || !inherit ? stdin : undefined, env: parts.slice(3, -1).map((kv) => [kv.slice(0, kv.indexOf('=')), kv.slice(kv.indexOf('=') + 1)]) }
      if (!opts.fs?.exec) return newStr('-' + EXEC_UNAVAILABLE)
      return procReply(() => opts.fs!.exec!(cmd, args, !!inherit, xo, meta.ceiling))
    },
    proc_spawn: suspending('spawn', async (c: number, a: number, o: number) => {
      const cmd = readStr(c)
      const joined = readStr(a)
      const parts = readStr(o).split('\0')
      const xo: ExecOptions = { cwd: parts[0], timeoutMs: 0, clear: parts[2] === '1', env: parts.slice(3, -1).map((kv) => [kv.slice(0, kv.indexOf('=')), kv.slice(kv.indexOf('=') + 1)]) }
      if (!opts.fs?.spawn) {
        procError = EXEC_UNAVAILABLE
        return 0
      }
      try {
        const h = await opts.fs.spawn(cmd, joined.length ? joined.slice(0, -1).split('\0') : [], xo, meta.ceiling)
        procs.set(nextProc, h)
        return nextProc++
      } catch (e: any) {
        procError = e?.message ?? String(e)
        return 0
      }
    }),
    proc_error: () => newStr(procError),
    test_fail: (c: number, e: number, a: number) => opts.onAssert?.(readStr(c), readStr(e), readStr(a)),
    snapshot: (t: number) => newStr(opts.snapshot ? opts.snapshot(readStr(t)) : SNAPSHOT_UNAVAILABLE),
    proc_read: suspending('spawn', async (h: number, what: number) => {
      const p = procs.get(h)
      if (!p) return newStr('-this program has already been waited for')
      const b = await p.read(what === 2 ? 2 : what === 3 ? 3 : 1)
      if (!b) return newStr('.')
      const out = new Uint8Array(b.length + 1)
      out[0] = 43
      out.set(b, 1)
      return newRaw(out)
    }),
    proc_write: suspending('spawn', async (h: number, d: number) => {
      const p = procs.get(h)
      if (!p) return newStr('this program has already been waited for')
      return newStr((await p.write(readRaw(d))) ?? '')
    }),
    proc_close: (h: number) => procs.get(h)?.closeStdin(),
    proc_wait: suspending('spawn', async (h: number) => {
      const p = procs.get(h)
      if (!p) return -1
      p.closeStdin()
      const s = await p.wait()
      procs.delete(h)
      return s
    }),
    proc_kill: (h: number) => procs.get(h)?.kill(),
    fs_write: (p: number, d: number) => {
      const path = readStr(p)
      const bad = fsCheck(path)
      if (bad) return newStr(bad)
      try {
        opts.fs!.write(path, readRaw(d))
        return newStr('')
      } catch (e: any) {
        return newStr(e?.message ?? String(e))
      }
    },
    fs_list: (p: number) => {
      const path = readStr(p)
      const bad = fsCheck(path)
      if (bad) return newStr('-' + bad)
      try {
        return newStr('+' + opts.fs!.list(path).join('\n'))
      } catch (e: any) {
        return newStr('-' + (e?.message ?? String(e)))
      }
    },
    fs_real: (p: number) => {
      const path = readStr(p)
      try {
        return newStr(opts.fs?.real && !badPath(path) ? opts.fs.real(path) : '')
      } catch {
        return newStr('')
      }
    },
    fs_info: (p: number) => {
      const path = readStr(p)
      const bad = fsCheck(path)
      if (bad) return newStr('-' + bad)
      try {
        const i = opts.fs!.info!(path)
        const out = new Uint8Array(19)
        const v = new DataView(out.buffer)
        out[0] = 43
        out[1] = i.kind.charCodeAt(0)
        v.setBigUint64(2, BigInt(i.size), true)
        v.setBigUint64(10, BigInt(i.mtimeMs), true)
        out[18] = i.link ? 1 : 0
        return newRaw(out)
      } catch (e: any) {
        return newStr('-' + (e?.message ?? String(e)))
      }
    },
    fs_mkdir: (p: number) => fsChange(1, readStr(p), ''),
    fs_remove: (p: number) => fsChange(2, readStr(p), ''),
    fs_rename: (a: number, b: number) => fsChange(3, readStr(a), readStr(b)),
    fs_append: (p: number, d: number) => fsChange(4, readStr(p), readRaw(d)),
    // a WAV file's sizes from its length: only the voice runtime of native builds uses it (src/wasi-voice.ts)
    fs_wav_sizes: () => newStr(''),
    fs_stat: (p: number) => {
      const path = readStr(p)
      return fsCheck(path) ? 0 : opts.fs!.stat(path)
    },
    http_start: (m: number, u: number, h: number, b: number) => {
      const id = nextHttp++
      const conn: HttpConn = { error: '', ctl: new AbortController() }
      https.set(id, conn)
      // a plain object (in order) and a string body when it is UTF-8: what fetch callers, and the
      // scripted fetches in tests, expect from the TypeScript providers this replaces
      const headers: Record<string, string> = {}
      try {
        for (const line of readStr(h).split('\n')) {
          if (!line) continue
          const at = line.indexOf(':')
          if (at <= 0) throw new Error(`bad header line '${line}': write it as 'name: value'`)
          const k = line.slice(0, at).trim()
          const v = line.slice(at + 1).trim()
          headers[k] = k in headers ? `${headers[k]}, ${v}` : v
        }
        const method = readStr(m).toUpperCase()
        const raw = readRaw(b)
        let body: string | Uint8Array = raw
        try {
          body = strictDec.decode(raw)
        } catch {}
        const doFetch = opts.fetch ?? globalThis.fetch
        // W3C trace context out: the calling task's span, or the host's (a model call's chat span)
        if (!hasHeader(headers, 'traceparent')) {
          const span = current().span
          const tc = span ? { traceparent: span.traceparent(), tracestate: span.ctx.traceState } : opts.traceContext?.()
          if (tc?.traceparent) {
            headers.traceparent = tc.traceparent
            if (tc.tracestate && !hasHeader(headers, 'tracestate')) headers.tracestate = tc.tracestate
          }
        }
        conn.url = readStr(u)
        // replaying: the answer is on the tape (http_head), nothing goes out
        if (player && (!opts.resume || player.has('fetch'))) return id
        conn.res = doFetch(conn.url, { method, headers, body: method === 'GET' || method === 'HEAD' ? undefined : (body as BodyInit), signal: conn.ctl.signal })
        conn.res.catch(() => {}) // seen by http_head
      } catch (e: any) {
        conn.error = e?.message ?? String(e)
        return -8
      }
      return id
    },
    http_head: suspending('http', async (id: number) => {
      const conn = https.get(id)
      if (!conn) return -8
      if (player || opts.record) {
        // recording or replaying: the whole answer (status, headers, body) is one tape entry, in call
        // order with fetch(). Model calls are taped as model calls: their http() runs in the
        // providers' own instance (tin-models.ts), not here. The request (and its key) is never kept.
        const entry = await taped('fetch', async () => {
          if (!conn.res) return JSON.stringify({ http: 1, error: conn.error || 'no request' })
          try {
            const res = await conn.res
            const body = new Uint8Array(await res.arrayBuffer())
            let headers = ''
            // account identifiers and cookies stay off the tape
            res.headers.forEach((v, k) => { if (!/^(set-cookie|.*organization-id|.*workspace-id|.*-account-id|openai-organization|openai-project)$/i.test(k)) headers += `${k.toLowerCase()}: ${v}\n` })
            let bin = ''
            for (let i = 0; i < body.length; i += 0x8000) bin += String.fromCharCode(...body.subarray(i, i + 0x8000))
            return JSON.stringify({ http: 1, status: res.status, headers, body: btoa(bin) })
          } catch (e: any) {
            return JSON.stringify({ http: 1, error: fetchErrorText(conn.url ?? '', e) })
          }
        })
        let t: { http?: number; status?: number; headers?: string; body?: string; error?: string }
        try {
          t = JSON.parse(entry)
        } catch {
          t = {}
        }
        if (t.http !== 1) throw new TinPanic(`replay: the tape has a fetch() answer where this program made an http() call to ${conn.url}`)
        if (t.error !== undefined) {
          conn.error = t.error
          return -2
        }
        const bin = atob(t.body ?? '')
        const body = new Uint8Array(bin.length)
        for (let i = 0; i < bin.length; i++) body[i] = bin.charCodeAt(i)
        conn.taped = { headers: t.headers ?? '', body, sent: false }
        return t.status ?? 0
      }
      if (!conn.res) return -8
      try {
        const res = await conn.res
        conn.head = res
        conn.reader = res.body?.getReader()
        return res.status
      } catch (e: any) {
        // the same words as fetch() and the no-JS hosts (src/net-errors.ts)
        conn.error = fetchErrorText(conn.url ?? '', e)
        return -2
      }
    }),
    http_headers: (id: number) => {
      const tp = https.get(id)?.taped
      if (tp) return newStr(tp.headers)
      const res = https.get(id)?.head
      let out = ''
      if (res) res.headers.forEach((v, k) => { out += `${k.toLowerCase()}: ${v}\n` })
      return newStr(out)
    },
    http_read: suspending('http', async (id: number) => {
      const conn = https.get(id)
      if (conn?.taped) {
        if (conn.taped.sent || !conn.taped.body.length) return newStr('')
        conn.taped.sent = true
        return newRaw(conn.taped.body)
      }
      if (!conn?.reader) return newStr('')
      try {
        for (;;) {
          const { done, value } = await conn.reader.read()
          if (done) return newStr('')
          if (value && value.length) return newRaw(value)
        }
      } catch (e: any) {
        conn.error = e?.cause?.message ?? e?.message ?? String(e)
        return newStr('')
      }
    }),
    http_error: (id: number) => newStr(https.get(id)?.error ?? 'no such http handle'),
    // ws "/p" { ... } handler routes: the server's hub (src/ws-hub.ts) owns sockets, queues and topics
    wsp_head: (h: number) => newStr(wsHost().head(h)),
    wsp_next: suspending('ws handler', (h: number) => wsHost().next(h)),
    wsp_data: (h: number) => {
      const d = wsHost().data(h)
      return typeof d === 'string' ? newStr(d) : newRaw(d)
    },
    wsp_code: (h: number) => wsHost().code(h),
    wsp_reason: (h: number) => newStr(wsHost().reason(h)),
    wsp_send: (h: number, op: number, d: number) => newStr(wsHost().send(h, op, op === 1 ? readStr(d) : readRaw(d))),
    wsp_close: (h: number, code: number, r: number) => wsHost().close(h, code, readStr(r)),
    wsp_sub: (h: number, t: number, on: number) => wsHost().sub(h, readStr(t), on !== 0),
    wsp_pub: (t: number, op: number, d: number, except: number) => wsHost().pub(readStr(t), op, op === 1 ? readStr(d) : readRaw(d), except),
    wsp_buffered: (h: number) => wsHost().buffered(h),
    wsp_done: (h: number) => wsHost().done(h),
    wsp_panic: () => {},
    tcp_connect: suspending('tcp', async (hp: number, port: number, ms: number) => {
      const [id, t] = tcpNew()
      if (!hasSockets()) return (t.error = NO_SOCKETS), -id
      const host = readStr(hp)
      const net = await import('node:net')
      return await new Promise<number>((resolve) => {
        const sock = net.connect({ host, port })
        const timer = setTimeout(() => ((t.error = `connecting to ${host}:${port} timed out`), sock.destroy(), resolve(-id)), ms)
        sock.once('connect', () => (clearTimeout(timer), tcpAttach(t, sock), resolve(id)))
        sock.once('error', (e: any) => (clearTimeout(timer), (t.error = socketErrorText(host, port, e)), resolve(-id)))
      })
    }),
    tcp_listen: suspending('tcp', async (ap: number, port: number) => {
      const [id, t] = tcpNew()
      if (!hasSockets()) return (t.error = NO_SOCKETS), -id
      const addr = readStr(ap)
      const net = await import('node:net')
      return await new Promise<number>((resolve) => {
        // a connection is not read until accept() hands it out, and at most 128 wait (a listen backlog): past that a
        // newcomer is closed, so a program that does not accept cannot be made to buffer without bound
        const server = net.createServer({ pauseOnConnect: true }, (sock: any) => {
          if (t.pending.length >= 128) return void sock.destroy()
          sock.on('error', () => {})
          t.pending.push(sock)
          t.wake?.()
        })
        server.once('error', (e: any) => ((t.error = socketErrorText(addr, port, e)), resolve(-id)))
        server.listen(port, addr, () => {
          t.server = server
          t.port = (server.address() as any)?.port ?? port
          resolve(id)
        })
      })
    }),
    tcp_accept: suspending('tcp', async (h: number) => {
      const t = tcps.get(h)
      if (!t?.server) return t ? ((t.error ||= 'the listener is closed'), -h) : -h
      while (!t.pending.length) {
        if (!t.server) return (t.error = 'the listener is closed'), -h
        await new Promise<void>((r) => (t.wake = r))
      }
      const sock = t.pending.shift()
      const [cid, ct] = tcpNew()
      tcpAttach(ct, sock)
      sock.resume()
      return cid
    }),
    tcp_port: (h: number) => tcps.get(h)?.port ?? 0,
    tcp_remote: (h: number) => newStr(tcps.get(h)?.remote ?? ''),
    tcp_write: suspending('tcp', async (h: number, d: number) => {
      const t = tcps.get(h)
      if (!t?.sock || t.sock.destroyed || t.ended) return newStr(t?.error || 'the connection is closed')
      // the other side is not reading what we sent: refuse more than 1 MiB waiting (a retry loop must not grow us)
      if (t.sock.writableLength > 1 << 20) return newStr(`the other side is not reading (${t.sock.writableLength} bytes waiting)`)
      const bytes = readRaw(d)
      const ok = await new Promise<string>((resolve) => {
        const timer = t.timeoutMs > 0 ? setTimeout(() => resolve('timed out'), t.timeoutMs) : undefined
        t.sock.write(bytes, (e: any) => (clearTimeout(timer), resolve(e ? socketErrorText('', 0, e) : '')))
      })
      if (ok === 'timed out') t.error = 'timed out'
      return newStr(ok)
    }),
    tcp_read: suspending('tcp', async (h: number, max: number) => {
      const t = tcps.get(h)
      if (!t?.sock) return -1
      if (!(await tcpWait(t, () => t.buf.length > 0 || t.ended))) return (t.error = 'timed out'), -1
      if (!t.buf.length) return t.error ? -1 : 0
      const n = Math.max(1, Math.min(max, t.buf.length))
      t.data = new Uint8Array(t.buf.subarray(0, n))
      t.buf = t.buf.subarray(n)
      t.scan = 0
      if (t.buf.length <= 1 << 19) t.sock.resume()
      return 1
    }),
    tcp_line: suspending('tcp', async (h: number) => {
      const t = tcps.get(h)
      if (!t?.sock) return -1
      const nl = () => {
        const at = t.buf.indexOf(10, t.scan)
        t.scan = at < 0 ? t.buf.length : at
        return at
      }
      if (!(await tcpWait(t, () => nl() >= 0 || t.ended || t.buf.length > 1 << 20))) return (t.error = 'timed out'), -1
      let at = nl()
      if (at < 0 && t.buf.length > 1 << 20) return (t.error = 'a line over 1 MiB'), -1
      if (at < 0 && !t.buf.length) return t.error ? -1 : 0
      // the last line may end without a newline
      const end = at < 0 ? t.buf.length : at
      const line = t.buf.subarray(0, end > 0 && t.buf[end - 1] === 13 ? end - 1 : end)
      t.buf = t.buf.subarray(at < 0 ? t.buf.length : at + 1)
      t.scan = 0
      if (t.buf.length <= 1 << 19) t.sock.resume()
      try {
        t.data = strictDec.decode(line)
      } catch {
        return (t.error = 'a line that is not UTF-8 (read bytes with read())'), -1
      }
      return 1
    }),
    tcp_data: (h: number) => {
      const d = tcps.get(h)?.data ?? ''
      return typeof d === 'string' ? newStr(d) : newRaw(d)
    },
    tcp_error: (h: number) => newStr(tcps.get(h)?.error || 'the connection failed'),
    tcp_timeout: (h: number, ms: number) => void ((tcps.get(h) ?? ({} as TcpH)).timeoutMs = ms),
    tcp_close: (h: number) => {
      const t = tcps.get(h)
      if (!t) return
      tcps.delete(h)
      t.sock?.end()
      if (t.server) {
        t.server.close()
        t.server = undefined
        for (const p of t.pending) p.destroy()
        t.pending = []
        t.wake?.()
      }
    },
    udp_bind: suspending('udp', async (ap: number, port: number) => {
      const id = nextUdp++
      const u: UdpH = { error: '', queue: [], timeoutMs: 0, port: 0, closed: false }
      udps.set(id, u)
      if (!hasSockets()) return (u.error = NO_SOCKETS), -id
      const addr = readStr(ap)
      const dgram = await import('node:dgram')
      return await new Promise<number>((resolve) => {
        const sock = dgram.createSocket(addr.includes(':') ? 'udp6' : 'udp4')
        sock.on('message', (msg: Buffer, rinfo: any) => {
          u.queue.push({ data: new Uint8Array(msg), from: String(rinfo.address).replace(/^::ffff:/, ''), port: rinfo.port })
          if (u.queue.length > 1024) u.queue.shift()
          u.wake?.()
        })
        sock.once('error', (e: any) => ((u.error = socketErrorText(addr, port, e)), resolve(-id)))
        sock.bind(port, addr, () => {
          u.sock = sock
          u.port = sock.address().port
          sock.removeAllListeners('error')
          sock.on('error', (e: any) => ((u.error = socketErrorText(addr, port, e)), u.wake?.()))
          resolve(id)
        })
      })
    }),
    udp_port: (h: number) => udps.get(h)?.port ?? 0,
    udp_send: suspending('udp', async (h: number, hp: number, port: number, d: number) => {
      const u = udps.get(h)
      if (!u?.sock || u.closed) return newStr('the socket is closed')
      const host = readStr(hp)
      const data = readRaw(d)
      return newStr(await new Promise<string>((resolve) => u.sock.send(data, port, host, (e: any) => resolve(e ? socketErrorText(host, port, e) : ''))))
    }),
    udp_recv: suspending('udp', async (h: number) => {
      const u = udps.get(h)
      if (!u?.sock) return -1
      const until = u.timeoutMs > 0 ? Date.now() + u.timeoutMs : Infinity
      while (!u.queue.length) {
        if (u.closed) return (u.error = 'the socket is closed'), -1
        const left = until - Date.now()
        if (left <= 0) return (u.error = 'timed out'), -1
        await new Promise<void>((r) => {
          u.wake = r
          if (left !== Infinity) setTimeout(r, left).unref?.()
        })
        u.wake = undefined
      }
      u.cur = u.queue.shift()
      return 1
    }),
    udp_data: (h: number) => newRaw(udps.get(h)?.cur?.data ?? new Uint8Array()),
    udp_from: (h: number) => newStr(udps.get(h)?.cur?.from ?? ''),
    udp_from_port: (h: number) => udps.get(h)?.cur?.port ?? 0,
    udp_error: (h: number) => newStr(udps.get(h)?.error || 'the socket failed'),
    udp_timeout: (h: number, ms: number) => void ((udps.get(h) ?? ({} as UdpH)).timeoutMs = ms),
    udp_close: (h: number) => {
      const u = udps.get(h)
      if (!u) return
      u.closed = true
      udps.delete(h)
      try { u.sock?.close() } catch {}
      u.wake?.()
    },
    dns_resolve: suspending('dns', async (hp: number) => {
      const host = readStr(hp)
      if (!hasSockets()) return newStr('-' + NO_SOCKETS)
      const dns = await import('node:dns')
      try {
        const all = await dns.promises.lookup(host, { all: true, verbatim: true })
        return newStr('+' + all.map((a: any) => a.address).join('\n'))
      } catch (e) {
        return newStr('-' + socketErrorText(host, 0, e))
      }
    }),
    wsc_open: suspending('ws', async (u: number, h: number, ms: number) => {
      const id = nextWs++
      const conn: WsConn = { error: '', queue: [], closed: false }
      wss.set(id, conn)
      const url = readStr(u)
      if (player || opts.record) {
        conn.error = `${url}: a WebSocket cannot be recorded or replayed yet (run it without --record / --replay)`
        return -id
      }
      const headers: Record<string, string> = {}
      for (const line of readStr(h).split('\n')) {
        const at = line.indexOf(':')
        if (at > 0) headers[line.slice(0, at).trim()] = line.slice(at + 1).trim()
      }
      const Ws = (opts as { WebSocket?: typeof WebSocket }).WebSocket ?? globalThis.WebSocket
      if (!Ws) {
        conn.error = 'there is no WebSocket in this host'
        return -id
      }
      let timer: ReturnType<typeof setTimeout> | undefined
      try {
        let ws: WebSocket
        try {
          ws = new (Ws as any)(url, Object.keys(headers).length ? { headers } : undefined) as WebSocket
        } catch (e: any) {
          // the prelude refused other schemes and a #fragment; what is left is a URL that does not parse (src/native/wsc.c says the same)
          throw new Error(/Invalid URL/.test(String(e?.message)) ? 'not a valid URL' : String(e?.message ?? e))
        }
        ws.binaryType = 'arraybuffer'
        conn.ws = ws
        const wake = () => {
          const w = conn.wake
          conn.wake = undefined
          w?.()
        }
        // one message at most WS_MAX_MESSAGE, as natively: past it the connection has failed
        ws.onmessage = (e) => {
          if (conn.error) return
          const data = typeof e.data === 'string' ? e.data : new Uint8Array(e.data as ArrayBuffer)
          if ((typeof data === 'string' ? (data.length * 3 > WS_MAX_MESSAGE ? new TextEncoder().encode(data).length : data.length) : data.length) > WS_MAX_MESSAGE) {
            conn.error ||= `${url}: closed with 1009 (a message over 16 MiB)`
            try { ws.close(1000) } catch {}
            return
          }
          conn.queue.push(data)
          wake()
        }
        ws.onclose = (e) => ((conn.closed = true), e.code !== 1000 && e.code !== 1005 && !conn.error && (conn.error = `${url}: closed with ${e.code}${e.reason ? ` (${e.reason})` : ''}`), wake())
        await new Promise<void>((resolve, reject) => {
          ws.onopen = () => resolve()
          ws.onerror = (e: any) => reject(new Error(`the handshake failed (${e?.message || e?.error?.message || 'the server did not accept the WebSocket'})`))
          // no answer in time: given up, with the words a native build uses
          timer = setTimeout(() => {
            reject(new Error(`the handshake failed (no answer within ${Math.round(ms / 100) / 10} s)`))
            try { ws.close() } catch {}
          }, ms)
        })
        // a failure after the handshake says nothing more (its event has no message): the close that follows names it
        ws.onerror = (e: any) => {
          const why = e?.message || e?.error?.message
          if (why) conn.error ||= `${url}: ${why}`
          wake()
        }
        return id
      } catch (e: any) {
        conn.error = `${url}: ${e?.message ?? String(e)}`
        if (conn.ws) conn.ws.onclose = conn.ws.onmessage = conn.ws.onerror = null
        conn.ws = undefined
        return -id
      } finally {
        clearTimeout(timer)
      }
    }),
    wsc_send: suspending('ws', async (id: number, kind: number, d: number) => {
      const conn = wss.get(id)
      if (!conn?.ws || conn.closed || conn.ws.readyState !== 1) return newStr(conn?.error || 'the WebSocket is closed')
      conn.ws.send(kind === 1 ? readStr(d) : readRaw(d))
      return newStr('')
    }),
    wsc_recv: suspending('ws', async (id: number) => {
      const conn = wss.get(id)
      if (!conn) return -1
      for (;;) {
        if (conn.queue.length) {
          conn.data = conn.queue.shift()!
          return typeof conn.data === 'string' ? 1 : 2
        }
        if (conn.closed || !conn.ws) return conn.error ? -1 : 0
        await new Promise<void>((r) => (conn.wake = r))
      }
    }),
    // wsc_recv without waiting: -3 while no message has come (the voice runtime of native builds reads this way)
    wsc_poll: (id: number) => {
      const conn = wss.get(id)
      if (!conn) return -1
      if (conn.queue.length) {
        conn.data = conn.queue.shift()!
        return typeof conn.data === 'string' ? 1 : 2
      }
      if (conn.closed || !conn.ws) return conn.error ? -1 : 0
      return -3
    },
    wsc_data: (id: number) => {
      const d = wss.get(id)?.data ?? ''
      return typeof d === 'string' ? newStr(d) : newRaw(d)
    },
    wsc_error: (id: number) => {
      const conn = wss.get(Math.abs(id))
      // after close(): "" (a normal close); recv/send say "the WebSocket is closed" themselves
      return newStr(conn ? conn.error ?? '' : wssClosed.has(id) ? '' : 'no such WebSocket')
    },
    wsc_close: (id: number) => {
      const conn = wss.get(id)
      if (!conn) return
      wss.delete(id)
      wssClosed.add(id)
      try {
        conn.ws?.close(1000)
      } catch {}
    },
    http_close: (id: number) => {
      const conn = https.get(id)
      if (!conn) return
      https.delete(id)
      conn.reader?.cancel().catch(() => {})
      conn.ctl.abort()
    },
    js_call: suspending('calling JavaScript', (id: number, argsPtr: number) => {
      const x = meta.externs![id]
      if (!opts.externs) throw new TinPanic(`nothing provides the extern fn ${x.name} here`)
      // the calling task stopped: the signal tells the extern (an MCP server is sent notifications/cancelled)
      const ctl = new AbortController()
      const promise = jsCall(x, toJS(argsPtr, x.args, true), ctl.signal)
      return { promise, cancel: () => ctl.abort() }
    }),
    extern_call: suspending('calling a host function', async (id: number, argsPtr: number) => {
      const x = meta.externs![id]
      if (!opts.externs) throw new TinPanic(`nothing provides the extern fn ${x.name} here`)
      let result = await opts.externs(x.name, toJS(argsPtr, x.args))
      if (x.ret < 0) return 0
      // Node APIs often hand back a Buffer where Tin asked for a string (execSync, readFileSync): decode it as UTF-8
      if (result instanceof Uint8Array && types[x.ret].k === 'string') result = new TextDecoder().decode(result)
      const value = fromJS(result, x.ret, x.name)
      const box = ex.__alloc(8)
      writeSlot(box, types[x.ret], value)
      return box
    }),
    fuel: () => {
      if (--tank.left < 0) throw new TinPanic('the program ran for too long and was stopped')
    },
    // `approve tool(args)` in Tin code: the same approver the agent loop uses; no approver means no
    approve_call: suspending('approve_call', async (tool: number, call: number) => {
      const v = await askApproval(readStr(tool), { call: readStr(call) }, current())
      return v.ok ? 1 : 0
    }),
    input: suspending('input', async (p: number) => {
      const prompt = readStr(p)
      const replayed = !!player && (!opts.resume || player.has('input'))
      if (replayed) write(prompt)
      else if (!opts.input) throw new TinPanic('input() is not available here')
      const got = await taped('input', async () => (await opts.input!(prompt)) ?? null)
      inputEnded = got === null
      const line = got ?? ''
      if (replayed && !inputEnded) write(line + '\n')
      return newStr(line)
    }),
    input_ended: () => (inputEnded ? 1 : 0),
    env: (p: number) => {
      const name = readStr(p)
      const v = env(name)
      // a secret the program reads can end up in a prompt or a tool result: never export it
      if (opts.telemetry && SECRET_NAME.test(name)) opts.telemetry.tracer.redactor.add(v)
      return newStr(v)
    },
    args: () => newStr((opts.args ?? []).join('\0')),
    exit: (code: number) => {
      throw new TinExit(code)
    },
    agent_new: (site: number, model: number, system: number, maxTurns: number, maxTokens: number, onText: number, onToolCall: number, onToolResult: number, singleton: number) => {
      if (singleton && singletons.has(site)) return singletons.get(site)!
      const h = addAgentInstance({
        meta: meta.agents[site], model: readStr(model), system: readStr(system), maxTurns, maxTokens,
        on: { text: onText, toolCall: onToolCall, toolResult: onToolResult },
        messages: [], turns: 0, tokens: 0, queue: [],
      }, !!singleton)
      if (singleton) singletons.set(site, h)
      return h
    },
    agent_retain: (h: number) => {
      if (refs[h - 1] > 0) refs[h - 1]++
      else if (refs[h - 1] === 0) throw new Error(`internal: agent ${h} used after it was freed`)
      return h
    },
    agent_drop: dropAgent,
    // a question answered without waiting (see ask) returns at once: the task does not suspend
    agent_ask: suspending('calling an agent', (handle: number, prompt: number, typeId: number) => {
      const done = (reply: Reply) => reply.value ?? newStr(reply.text ?? '')
      // a stopped turn of an agent that answers text answers ""; a typed answer has no empty value, so it panics
      const stopped = (e: unknown) => {
        if (e instanceof TurnStopped && !(typeId >= 0 && types[typeId].k !== 'string')) return newStr('')
        throw e
      }
      const r = ask(agents[handle - 1], readStr(prompt), typeId, current(), takeOptions(handle))
      return isPromise(r) ? r.then(done, stopped) : done(r)
    }),
    agent_try: suspending('calling an agent', (handle: number, prompt: number, typeId: number, resultId: number) => {
      let r: Reply | Promise<Reply>
      try {
        r = ask(agents[handle - 1], readStr(prompt), typeId, current(), takeOptions(handle))
      } catch (e) {
        return settleTry(resultId, undefined, e)
      }
      return isPromise(r) ? r.then((reply) => settleTry(resultId, reply), (e) => settleTry(resultId, undefined, e)) : settleTry(resultId, r)
    }),
    json_decode: (text: number, typeId: number, resultId: number) => {
      const rt = types[resultId] as Extract<TypeDesc, { k: 'enum' }>
      const [okV, errV] = [rt.variants.find((v) => v.name === 'Ok')!, rt.variants.find((v) => v.name === 'Err')!]
      let tag = okV
      let slot: number
      try {
        // the text already parsed as JSON in Tin (prelude __from_json), which says what is wrong with text that does not
        const val: unknown = JSON.parse(readStr(text))
        // data, not a model's answer: "5" is not an int, 5 is not a string (as for what an extern fn returns)
        strict = true
        try {
          slot = fromJS(val, typeId, '$')
        } finally {
          strict = false
        }
      } catch (e) {
        tag = errV
        slot = newStr((e as Error).message)
      }
      const p = ex.__alloc(tag.size)
      setI32(p, tag.tag)
      writeSlot(p + tag.fields[0].off, types[tag.fields[0].type], slot)
      return p
    },
    agent_reset: (handle: number) => {
      const a = agents[handle - 1]
      // while a question is being answered the loop holds the conversation: the reset waits for it to end
      if (a.busy) a.resetPending = true
      else a.messages = []
    },
    // A.with {...} is a value of its own for the same agent (the program drops it once used): the options go with it,
    // so no other question takes them, whatever waits between this and the question
    agent_with: (handle: number, json: number) => {
      const of = viewOf[handle - 1] || handle
      const options = JSON.parse(readStr(json))
      const h = addAgentInstance(agents[of - 1], false)
      viewOf[h - 1] = of
      held[h - 1] = options
      if (refs[of - 1] > 0) refs[of - 1]++
      return h
    },
    agent_reply: (handle: number) => newStr(JSON.stringify(agents[handle - 1].lastReply ?? {})),
    agent_opts: (handle: number, json: number) => {
      const o = JSON.parse(readStr(json))
      // telemetry: is for this runtime, not the model: providers (and tapes) never see it
      if (o && typeof o === 'object' && 'telemetry' in o) {
        agents[handle - 1].telemetry = o.telemetry
        delete o.telemetry
      }
      agents[handle - 1].options = Object.keys(o ?? {}).length ? o : undefined
      return handle
    },
    agent_fresh: (handle: number) => {
      const a = agents[handle - 1]
      const h = addAgentInstance({ ...a, systemFn: a.systemFn ? ex.__raw_sys_copy(a.systemFn) : undefined, on: { ...a.on }, messages: [], turns: 0, tokens: 0, queue: [], txn: undefined, resetPending: false, busy: false }, false)
      // A.with {...}.fresh(): the options stay with the value
      held[h - 1] = held[handle - 1]
      return h
    },
    // only the agent runtime compiled into WASI/native modules calls this (src/wasi-agents.ts)
    agent_event: () => 0,
    agent_begin: () => 0,
    // the loop is here on a JS host; of agent_ctl only the system: closure's two ops are used
    agent_ctl: (op: number, h: number, x: number) => {
      if (op === 19) {
        const a = agents[h - 1]
        // (a declaration reached again keeps the closure it has)
        if (!a.systemFn) a.systemFn = x
        else if (a.systemFn !== x) ex.__raw_sys_drop(x)
        return h
      }
      if (op === 21) systemTexts.set(h, readStr(x))
      return 0
    },
    agent_state: () => newStr(''),
    agent_set_state: () => {},
    agent_conv: () => 0,
    serve_arg: () => newStr(''),
    serve_done: () => {},
    ws_recv: () => newStr(''),
    ws_send: () => {},
    ws_recv_within: () => newStr(''),
    ws_send_bin: () => {},
    ws_max: () => {},
    ws_close: () => {},
    sse_start: () => {},
    sse_send: () => {},
    agent_set_conv: () => {},
    agent_turns: (handle: number) => agents[handle - 1].turns,
    agent_tokens: (handle: number) => agents[handle - 1].tokens,
    // an agent's state is plain data: its conversation (provider blocks included) and its counters
    agent_save: (handle: number) => {
      const a = agents[handle - 1]
      // while a question is being answered: the conversation as it was before it
      return newStr(JSON.stringify({ tin: 'agent', version: 1, agent: a.meta.name, messages: settled(a), turns: a.turns, tokens: a.tokens }))
    },
    agent_restore: (handle: number, state: number, resultId: number) => {
      const a = agents[handle - 1]
      const reply = (val: { type: 'Ok' | 'Err'; v: number | string }) => {
        const rt = types[resultId] as Extract<TypeDesc, { k: 'enum' }>
        const variant = rt.variants.find((v) => v.name === val.type)!
        return fromJS({ type: val.type, [variant.fields[0].name]: val.v }, resultId, 'restore')
      }
      if (a.busy) return reply({ type: 'Err', v: `${a.meta.name || 'agent'} is answering a question: restore it when that question is done` })
      let s: any
      try {
        s = JSON.parse(readStr(state))
      } catch {
        return reply({ type: 'Err', v: 'not a saved agent: the text is not JSON' })
      }
      const okBlock = (b: any) =>
        b && ((b.type === 'text' && typeof b.text === 'string') || (b.type === 'part' && typeof b.block === 'object' && b.block !== null && !Array.isArray(b.block)) || (b.type === 'tool_use' && typeof b.id === 'string' && typeof b.name === 'string') || (b.type === 'tool_result' && typeof b.id === 'string' && typeof b.text === 'string'))
      const valid = s?.tin === 'agent' && s.version === 1 && Array.isArray(s.messages) &&
        s.messages.every((m: any) => (m?.role === 'user' || m?.role === 'assistant') && Array.isArray(m.content) && m.content.every(okBlock))
      if (!valid) return reply({ type: 'Err', v: 'not a saved agent: expected the text A.save() returns' })
      // an agent's tools must still be there for the model's earlier tool calls to make sense
      const tools = new Set(specsFor(a.meta).map((t) => t.name))
      const unknown = s.messages.flatMap((m: any) => m.content).find((b: any) => b.type === 'tool_use' && !tools.has(b.name) && b.name !== 'answer')
      if (unknown) return reply({ type: 'Err', v: `the saved conversation calls '${unknown.name}', which this agent does not have` })
      // every call has its result in the next message, and every result its call: else a provider refuses it for good
      if (!paired(s.messages)) return reply({ type: 'Err', v: 'not a saved agent: a tool call in it has no result, or a result answers no call' })
      // (a voice session's conversation may go on in a text agent: DESIGN.md)
      if (typeof s.agent === 'string' && s.agent !== a.meta.name && !meta.agents.some((m) => m.voice && m.name === s.agent)) return reply({ type: 'Err', v: `this is a saved conversation of ${s.agent ? `agent ${s.agent}` : 'an agent without a name'}, and this is ${a.meta.name ? `agent ${a.meta.name}` : 'an agent without a name'}` })
      a.messages = s.messages
      a.turns = Number.isInteger(s.turns) ? s.turns : 0
      a.tokens = Number.isInteger(s.tokens) ? s.tokens : 0
      return reply({ type: 'Ok', v: s.messages.length })
    },
  }

  // only what the module imports goes to WebAssembly.instantiate (a hello server imports a few of the hundreds here):
  // an async host's Suspending wrapper is made for those alone, and the voice runtime only for a module that talks
  const wanted = importsOf(module)
  const voice = !wanted.voice ? {} : voiceImports<TaskRecord>(opts.voice, {
    readStr, newStr,
    fromJS: (v, id, path) => fromJS(v, id, path),
    current,
    handler: (caller, fn, a, b, c) => callScoped(caller, '__invoke3', fn, a, b, c),
    tool: async (m, caller, name, input) => {
      const r = await drive(runTool({ meta: m } as AgentInstance, caller, name, input))
      return { text: r.text, isError: r.isError }
    },
    specs: (m) => specsFor(m),
    addAgent: (v, pinned) => addAgentInstance(v as AgentInstance, pinned),
    agent: (h) => agents[h - 1],
    meta,
  })
  const asPanic = (e: unknown) => (e instanceof VoicePanic ? new TinPanic(e.message) : e)
  for (const [name, f] of Object.entries(voice)) {
    if (!HOST[name]) continue
    const g = (...args: number[]) => {
      try {
        const r = (f as (...a: number[]) => any)(...args)
        return isPromise(r) ? r.then(undefined, (e: unknown) => Promise.reject(asPanic(e))) : r
      } catch (e) {
        throw asPanic(e)
      }
    }
    imports[name] = HOST[name].suspends ? suspending(name.startsWith('audio') ? 'audio' : 'a voice agent', g) : g
  }

  const given: WebAssembly.ModuleImports = {}
  for (const name of wanted.names) {
    const v = imports[name]
    given[name] = v instanceof LazySuspending ? suspendingNow(v.what, v.f) : v
  }
  if (opts.memory) given.__memory = opts.memory
  const instance = instanceOf(module, { tin: given }) ?? (await WebAssembly.instantiate(module, { tin: given }))
  ex = instance.exports
  // what a fresh instance starts with, for recycle(): the memory below the first heap address (the data segments and the
  // free lists' heads), its size, and the globals
  const fresh0 = ex.__heap
    ? { heap: ex.__heap.value >>> 0, bytes: new Uint8Array(ex.memory.buffer, 0, ex.__heap.value >>> 0).slice(), size: ex.memory.buffer.byteLength, task: ex.__task.value, grants: ex.__grants?.value }
    : undefined

  // stop(): rejects every call in progress (a model that ignores its signal would otherwise keep it waiting)
  let halt!: (e: Error) => void
  const halted = new Promise<never>((_, reject) => (halt = reject))
  halted.catch(() => {})
  /** TCP and UDP sockets the program left open (they would keep Node running). */
  const closeSockets = () => {
    for (const t of tcps.values()) (t.sock?.destroy(), t.server?.close(), t.pending.forEach((p: any) => p.destroy?.()))
    tcps.clear()
    for (const u of udps.values()) try { u.sock?.close() } catch {}
    udps.clear()
  }
  const closeWebSockets = () => {
    for (const c of wss.values()) {
      try {
        c.ws?.close(1000)
      } catch {}
    }
    wss.clear()
  }
  let abandoned = false
  /**
   * A call from outside as a task of its own under the root (so it can be stopped alone, and its approvals and steps
   * know who asked): \`work\` gets the task and a promise that rejects when the call's signal stops it.
   */
  const outside = async <T>(call: OutsideCall | undefined, work: (task: TaskRecord, stopped: Promise<never>) => Promise<T>): Promise<T> => {
    if (!call?.signal && call?.via === undefined && !call?.progress) return work(root, new Promise<never>(() => {}))
    const task = newTask(--syntheticIds, root)
    task.via = call.via
    task.progress = call.progress
    let stop!: (e: Error) => void
    const stopped = new Promise<never>((_, reject) => (stop = reject))
    stopped.catch(() => {})
    const onAbort = () => (stopTree(task), stop(new Stopped()))
    if (call.signal?.aborted) onAbort()
    else call.signal?.addEventListener('abort', onAbort, { once: true })
    try {
      return await work(task, stopped)
    } finally {
      call.signal?.removeEventListener('abort', onAbort)
      // what the call started and left running is stopped with it: nobody waits for it any more
      if (task.children.size) stopTree(task)
      if (!task.finished) settle(task, task.state === 'stopped' ? 'stopped' : 'done')
    }
  }

  return {
    meta,
    toolSpecs: () => meta.tools.map((_, i) => toolSpec(i)),
    async callTool(name, input, call) {
      const tm = meta.tools.find((t) => t.name === name)
      if (!tm) return { text: `Unknown tool: ${name}. Available tools: ${meta.tools.map((t) => t.name).join(', ') || 'none'}`, isError: true }
      // the schema says additionalProperties: false, so an argument it does not list is an error
      const extra = input && typeof input === 'object' ? Object.keys(input).filter((k) => !tm.params.some((p) => p.name === k)) : []
      if (extra.length) return { text: `Error: unknown argument${extra.length > 1 ? 's' : ''} ${extra.map((k) => `'${k}'`).join(', ')} (${name} takes: ${tm.params.map((p) => p.name).join(', ') || 'nothing'})`, isError: true }
      const failed = new Promise<never>((_, reject) => (onFailure = reject))
      return outside(call, async (task, stopped) => {
        const r = await Promise.race([callToolFn(tm, input, task), failed, halted, stopped])
        if (failure) throw failure
        return r
      })
    },
    async askAgent(name, prompt, call) {
      const getter = ex['agent:' + name]
      if (typeof getter !== 'function') throw new TinPanic(`no agent named ${name}`)
      const failed = new Promise<never>((_, reject) => (onFailure = reject))
      const a = agents[getter() - 1]
      const [turns, tokens] = [a.turns, a.tokens]
      return outside(call, async (task, stopped) => {
        const reply = await Promise.race([Promise.resolve(ask(a, prompt, -1, task)), failed, halted, stopped])
        if (failure) throw failure
        return { text: reply.text ?? '', turns: a.turns - turns, tokens: a.tokens - tokens }
      })
    },
    async talkAgent(name) {
      const getter = ex['agent:' + name]
      if (typeof getter !== 'function') throw new TinPanic(`no agent named ${name}`)
      const failed = new Promise<never>((_, reject) => (onFailure = reject))
      const run = async () => {
        const v = voice as unknown as Record<string, (...a: number[]) => any>
        try {
          return readStr(await v.voice_talk(getter(), v.audio_mic(), v.audio_speaker()))
        } catch (e) {
          throw asPanic(e)
        }
      }
      const text = await Promise.race([run(), failed, halted])
      if (failure) throw failure
      return text
    },
    memoryBytes: () => ex.memory.buffer.byteLength,
    stop() {
      if (abandoned) return
      abandoned = true
      // every task: pending waits end, model requests are aborted (signalOf), nothing new starts
      stopTree(root)
      for (const c of fetching) c.abort()
      for (const c of https.values()) c.ctl.abort()
      closeWebSockets()
      closeSockets()
      for (const p of procs.values()) try { p.kill() } catch {}
      policyTable.closeAll()
      void (voice as { close?: () => Promise<void> }).close?.().catch(() => {})
      halt(new Stopped())
    },
    async runWs(name, h) {
      if (typeof ex[name] !== 'function') throw new TinPanic(`no ws handler ${name}`)
      // many connections run at once on one instance: no onFailure slot of their own (a task they spawned that
      // panicked is in failure, checked after)
      if (failure) throw failure
      await callScoped(root, name, h)
      if (failure) throw failure
    },
    recycle() {
      if (!fresh0 || abandoned || failure !== undefined || ex.memory.buffer.byteLength !== fresh0.size) return false
      // nothing of the last call may still run or wait: its tasks are all settled and gone
      if (pending.size || root.children.size || tasks.size > 1 || waiters.size || userSpans.size) return false
      const m = new Uint8Array(ex.memory.buffer)
      const top = Math.min(ex.__heap.value >>> 0, m.length)
      m.set(fresh0.bytes, 0)
      if (top > fresh0.heap) m.fill(0, fresh0.heap, top)
      ex.__heap.value = fresh0.heap
      ex.__task.value = fresh0.task
      if (ex.__grants) ex.__grants.value = fresh0.grants
      onFailure = () => {}
      return true
    },
    async callRoute(index, req) {
      const route = meta.server?.routes[index]
      if (!route) throw new TinPanic(`no route ${index}`)
      const failed = new Promise<never>((_, reject) => (onFailure = reject))
      const args = route.req !== undefined ? [fromJS(req, route.req, 'request')] : []
      const raw = await Promise.race([callScoped(root, route.export, ...args), failed, halted])
      if (failure) throw failure
      return types[route.ret].k === 'void' ? null : toJS(raw, route.ret)
    },
    async run(entry = 'main') {
      if (typeof ex[entry] !== 'function') throw new TinPanic(entry === 'main' ? 'this module has no main (a file of tests is run with `tin test`)' : `this module has no export named ${entry}`)
      const failed = new Promise<never>((_, reject) => (onFailure = reject))
      track(callIn(root, entry))
      const drained = (async () => {
        while (pending.size) await Promise.allSettled([...pending])
      })()
      const oom = () => new DataView(ex.memory.buffer).getInt32(OOM_FLAG, true) === OOM_MAGIC
      try {
        await Promise.race([drained, failed, halted])
        if (recording.size) await Promise.race([Promise.allSettled([...recording]), halted])
      } catch (e) {
        if (userSpans.size) endUserSpans(e)
        if (oom()) throw new TinPanic('out of memory: the program needs more memory than this wasm module can get')
        throw e
      } finally {
        // a policy a panic left open (an agi.diy lease bills until it is ended): close it, and give its goodbye 3 s
        policyTable.closeAll()
        closeSockets()
        if (openLeases.size) await Promise.race([Promise.allSettled([...openLeases]), new Promise((r) => setTimeout(r, 3000).unref?.())])
      }
      if (userSpans.size) endUserSpans(failure)
      // a WebSocket left open would keep the process alive after main: the program is over, so are they
      closeWebSockets()
      if (failure && oom()) throw new TinPanic('out of memory: the program needs more memory than this wasm module can get')
      if (failure) throw failure
    },
  }
}

/** A panic as a model sees it in a tool result: without the program's line (" at line 4:9"), which means nothing
 *  to the model and would make every recorded tape stale. */
export const unplaced = (msg: string): string => msg.replace(/ at line \d+:\d+$/, '')

/** Turn a trap or exception into a one-line message. */
export function describeError(e: any): string {
  if (e instanceof TinPanic || e instanceof TinExit) return e.message
  const msg = String(e?.message ?? e)
  if (/memory|allocation failed/i.test(msg) && !/out of bounds/.test(msg)) return 'out of memory'
  if (e instanceof RangeError || /call stack/i.test(msg)) return 'stack overflow (infinite recursion?)'
  if (/divide by zero|remainder by zero/.test(msg)) return 'division by zero'
  if (/integer overflow|unrepresentable/.test(msg)) return 'integer overflow in division'
  if (/out of bounds/.test(msg)) return 'memory access out of bounds'
  if (/unreachable/.test(msg)) return 'reached unreachable code'
  return msg
}

/**
 * Where a panic happened, as Tin function names, innermost first: ["in P.bump", "in a lambda in deep",
 * "in deep (4 calls)", "in main"]. Read from the engine's stack, which names wasm functions from the
 * module's name section; standard-library internals (\`__oob\`, \`__overflow\`) are left out.
 */
export function tinBacktrace(e: unknown): string[] {
  const stack = String((e as any)?.stack ?? '')
  // a loop body can be its own wasm function (main:loop0): it is part of the same call
  const frames: { name: string; loop: boolean }[] = []
  for (const m of stack.matchAll(/at (.+?) \(wasm:\/\/[^)]*wasm-function\[\d+\]/g)) {
    const loop = /:loop\d+$/.test(m[1])
    let n = m[1].replace(/:loop\d+$/, '').replace(/\$ref$/, '')
    // the runtime's own trampolines (invoke0) are not the program's
    if (n.startsWith('__') || n.startsWith('$') || /^invoke\d+$/.test(n)) continue
    const lam = /^(.*)\$fn\d+$/.exec(n)
    if (lam) n = `a lambda in ${lam[1]}`
    const task = /^(.*)\$task\d+$/.exec(n)
    if (task) n = `a task spawned in ${task[1]}`
    frames.push({ name: n, loop })
  }
  const out: string[] = []
  for (let i = 0; i < frames.length; ) {
    let j = i
    let calls = 0
    while (j < frames.length && frames[j].name === frames[i].name) calls += frames[j++].loop ? 0 : 1
    out.push(`in ${frames[i].name}${calls > 1 ? ` (${calls} calls)` : ''}`)
    i = j
  }
  const bottom = frames[frames.length - 1]?.name ?? ''
  if (frames.length && bottom !== 'main' && !bottom.startsWith('a task spawned in ') && !/at (run|callIn) /.test(stack)) {
    // the engine kept only the innermost frames: the last count is a lower bound
    out[out.length - 1] = out[out.length - 1].replace(/ \((\d+) calls\)$/, ' ($1+ calls)')
    out.push('...')
  }
  return out
}

export async function run(wasm: Uint8Array | WebAssembly.Module, opts: RuntimeOptions = {}): Promise<void> {
  const instance = await instantiate(wasm, opts)
  await instance.run()
}
