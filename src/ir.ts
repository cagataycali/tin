// Typed intermediate representation. The checker lowers the AST into this
// (monomorphised, closures converted, pattern matches compiled to branches),
// and the code generator turns it into WebAssembly almost one-to-one.

import type { TypeDecl } from './ast.ts'
import type { Span } from './errors.ts'

export interface Field {
  name: string
  type: Type
  off: number
  doc?: string
}
export interface StructType {
  k: 'struct'
  name: string
  decl: TypeDecl
  args: Type[]
  fields: Field[]
  size: number
  /** A bounded generic's type parameter while its body is checked against its bounds. */
  opaque?: { fn: string; bounds: string[] }
}
export interface Variant {
  name: string
  tag: number
  positional: boolean
  fields: Field[]
  size: number
}
export interface EnumType {
  k: 'enum'
  name: string
  decl: TypeDecl
  args: Type[]
  variants: Variant[]
}
export type Type =
  | { k: 'int' }
  /** A 64-bit integer, for counters and timestamps that outgrow int. Checked like int. */
  | { k: 'i64' }
  | { k: 'float' }
  | { k: 'bool' }
  /** One Unicode scalar value (a code point that is not a surrogate), held as an i32. */
  | { k: 'char' }
  | { k: 'string' }
  | { k: 'void' }
  | { k: 'never' }
  | { k: 'agent' }
  | { k: 'duration' }
  | { k: 'frequency' }
  | { k: 'angle' }
  | { k: 'array'; elem: Type }
  | { k: 'fn'; params: Type[]; ret: Type }
  | { k: 'task'; inner: Type }
  | StructType
  | EnumType

export const INT: Type = { k: 'int' }
export const I64: Type = { k: 'i64' }
export const FLOAT: Type = { k: 'float' }
export const BOOL: Type = { k: 'bool' }
export const CHAR: Type = { k: 'char' }
export const STR: Type = { k: 'string' }
export const VOID: Type = { k: 'void' }
export const NEVER: Type = { k: 'never' }
export const AGENT: Type = { k: 'agent' }
/** A length of time, held as f64 milliseconds. Not interchangeable with numbers. */
export const DURATION: Type = { k: 'duration' }
/** A frequency, held as f64 hertz. `1 / 135Hz` is a Duration, `1 / 20ms` a Frequency. */
export const FREQUENCY: Type = { k: 'frequency' }
/** An angle, held as f64 radians. `30deg` is stored as π/6. */
export const ANGLE: Type = { k: 'angle' }

export function typeStr(t: Type): string {
  switch (t.k) {
    case 'int':
    case 'float':
    case 'bool':
    case 'char':
    case 'string':
    case 'void':
    case 'never':
    case 'i64':
      return t.k
    case 'agent':
      return 'Agent'
    case 'duration':
      return 'Duration'
    case 'frequency':
      return 'Frequency'
    case 'angle':
      return 'Angle'
    case 'array':
      return (t.elem.k === 'fn' ? `(${typeStr(t.elem)})` : typeStr(t.elem)) + '[]'
    case 'fn':
      return `(${t.params.map(typeStr).join(', ')}) => ${typeStr(t.ret)}`
    case 'task':
      return `Task<${typeStr(t.inner)}>`
    default:
      return t.name
  }
}
export const same = (a: Type, b: Type) => a === b || typeStr(a) === typeStr(b)

/** Bytes a value of this type occupies inside a struct, array, or closure. */
export const isF64 = (t: Type) => t.k === 'float' || t.k === 'duration' || t.k === 'frequency' || t.k === 'angle'
export const sizeOf = (t: Type) => (isF64(t) || t.k === 'i64' ? 8 : 4)
export type Width = 'i32' | 'i64' | 'f64' | 'u8'
export const widthOf = (t: Type): Width => (isF64(t) ? 'f64' : t.k === 'i64' ? 'i64' : 'i32')

export interface IRFunc {
  name: string
  params: Type[]
  ret: Type
  /** All locals, parameters first. */
  locals: Type[]
  body: IR | null
  exportName?: string
  /** Source-level facts, for diagnostics and capability analysis. */
  label?: string
  span?: Span
  tool?: boolean
  guarded?: boolean
  /** A server route handler: its parameter is the request, untrusted input (src/taint.ts). */
  route?: boolean
  /** a ws handler (open / message / close of `ws "/p" { ... }`): a route whose every parameter came from the client */
  wsHandler?: string
  /** Declared in the user's program (not the standard library or compiler-generated). */
  user?: boolean
  /** The agent runtime compiled in for hosts without JS (src/wasi-agents.ts): its env reads and fetches are the model call. */
  runtime?: boolean
  /** Filled in by the code generator. */
  index: number
  slot: number
}

export interface DataBlob {
  bytes: number[]
  /** Table-slot relocations: write the table index of `fn` at `off`. */
  relocs: { off: number; fn: IRFunc }[]
}

export type IR =
  | { k: 'int'; v: number; t: Type; big?: bigint }
  | { k: 'float'; v: number; t: Type }
  | { k: 'local'; id: number; t: Type }
  | { k: 'set'; id: number; v: IR; t: Type }
  | { k: 'bin'; op: string; l: IR; r: IR; t: Type }
  | { k: 'un'; op: string; e: IR; t: Type }
  | { k: 'call'; fn: IRFunc; args: IR[]; t: Type; /** inside `approve`: a person said yes first */ approved?: boolean }
  | { k: 'calli'; callee: IR; args: IR[]; params: Type[]; t: Type }
  | { k: 'host'; name: string; args: IR[]; t: Type }
  | { k: 'if'; c: IR; a: IR; b?: IR; t: Type }
  | { k: 'seq'; items: IR[]; t: Type }
  | { k: 'loop'; cond?: IR; body: IR; step?: IR; t: Type }
  | { k: 'break'; t: Type }
  /** the resumable lowering's frame exit (src/resumable.ts): `exit` anywhere in `body` leaves the block at once */
  | { k: 'exitblock'; body: IR; t: Type }
  | { k: 'exit'; t: Type }
  | { k: 'continue'; t: Type }
  | { k: 'return'; v?: IR; t: Type }
  | { k: 'load'; p: IR; off: number; w: Width; t: Type }
  | { k: 'store'; p: IR; off: number; v: IR; w: Width; t: Type }
  | { k: 'data'; id: number; t: Type }
  | { k: 'fnref'; fn: IRFunc; t: Type }
  | { k: 'drop'; e: IR; t: Type }
  | { k: 'alloc'; size: IR; t: Type }
  | { k: 'copy'; d: IR; s: IR; n: IR; t: Type }
  /**
   * Run \`call\`; a Tin panic inside it (a \`throw\`) stops it and gives its message instead: 0 when it returned, else
   * the message (a string pointer). \`cell\` counts the catches running on this stack (the panic helper throws only when
   * one is), \`save\` is a local for the backtrace depth. Only for hosts without JS (the agent loop's tool calls).
   */
  | { k: 'catch'; call: IR; cell: IR; save: number; t: Type }
  /** Raise a Tin panic with this message as a wasm exception (tag 0), to the innermost \`catch\`. */
  | { k: 'throw'; v: IR; t: Type }
  /** Return a block from `alloc` to the allocator. */
  | { k: 'free'; p: IR; t: Type }
  | { k: 'unreachable'; t: Type }
  /** The address of the first heap block: everything below it is static data (string literals), never freed. */
  | { k: 'heapbase'; t: Type }

// ── metadata the runtime needs to move values across the agent boundary ──

export type TypeDesc =
  | { k: 'int' | 'i64' | 'float' | 'bool' | 'char' | 'string' | 'void' | 'duration' | 'frequency' | 'angle' }
  | { k: 'array'; elem: number }
  /** \`std\`: the standard library's Map or Set, which cross the agent and JS boundary as JSON objects / arrays. */
  | { k: 'struct'; name: string; size: number; doc?: string; fields: FieldDesc[]; std?: 'map' | 'set' }
  | { k: 'enum'; name: string; base: string; doc?: string; variants: { name: string; tag: number; size: number; positional: boolean; fields: FieldDesc[] }[] }
export interface FieldDesc {
  name: string
  off: number
  type: number
  doc?: string
}
export interface ToolMeta {
  name: string
  description: string
  params: { name: string; type: number; doc?: string }[]
  ret: number
  guarded: boolean
  export: string
  /** Nothing it can reach pauses or starts a task: the runtime calls it directly, on the caller's stack. */
  sync?: boolean
}
export interface AgentMeta {
  id: number
  name: string
  description: string
  /** The model may also answer by writing Tin code that calls the agent's tools. */
  code?: boolean
  /** A `voice agent`: opened as a live speech-to-speech session. */
  voice?: boolean
  tools: ({ tool: number } | { agent: string })[]
  /** What the model can do through the API's own tools (serverTools, mcpServers): net.fetch, code. */
  serverCaps?: string[]
  /** The bit of its `grants [...]` (src/grants.ts): a tool it calls runs with this bit set too. */
  grants?: number
}
export interface Meta {
  /** a build (CompileOptions.deployed) of a program with a main and no server: whoever hosts the module gives no
   *  agent an endpoint (src/server-check.ts listedOnly, src/serve.ts createHandler) */
  deployed?: boolean
  types: TypeDesc[]
  tools: ToolMeta[]
  agents: AgentMeta[]
  /** main's `grants [...]` (src/grants.ts): [kind, ...args] each; a native build asks the OS to hold it to them too */
  ceiling?: string[][]
  /** `extern fn`s: the host is called with the arguments packed as the struct `args`. */
  externs?: { name: string; args: number; ret: number; module?: string }[]
  /** `robot Name = <registry id>` declarations: the registry robot and its joints (tin caps lists them). */
  robots?: { name: string; id: string; joints: string[] }[]
  /** `import js "spec"`: modules whose exports provide the program's externs. */
  imports?: string[]
  /** `test "name" { ... }` blocks, each compiled to an exported function. */
  /** skip: test.skip (checked, never run); only: test.only (when a file has one, only those run) */
  tests?: { name: string; export: string; skip?: boolean; only?: boolean }[]
  /** type ids of the replies agents are asked for (A<T>(...)) */
  askTypes?: number[]
  /** the types fromJson reads (hosts without JS compile a decoder for each) */
  decodeTypes?: number[]
  /** embed()/embedBytes() files, for tin caps: the path as written in the source, bytes, SHA-256 (hex) */
  embeds?: { path: string; size: number; sha256: string }[]
  /** type ids T of A.try(...) replies (Result<T, AgentError>) */
  tryTypes?: number[]
  /** `server Name { ... }` (src/server-check.ts); absent = no server declared. */
  server?: ServerMeta
}

export interface ServerMeta {
  name: string
  /** `grants [...]`, as written: "net.listen", "model", ... */
  grants: string[]
  /** the port in `net.listen(8080)`; PORT in the environment wins */
  port?: number
  /** agents that get endpoints: `agents: [...]`; without the list, every agent (and those a ws route names) under tin
   *  serve, none in a build (CompileOptions.deployed) */
  agents: string[]
  /** added by a build to a file served without a `server`: it lists nothing, so nothing has an endpoint */
  implicit?: boolean
  /** tool fns also served over /mcp (`tools: [...]`) */
  tools: string[]
  routes: { method: string; path: string; params: string[]; export: string; ret: number; req?: number }[]
  ws: { path: string; agent: string }[]
  /** `ws "/p" { open/message/close }`: each connection runs `export` (__ws<i>) as a task; limits as resolved defaults */
  wsh?: { path: string; params: string[]; export: string; maxMessage: number; maxBuffered: number; onSlow: 'drop' | 'close'; idleMs: number }[]
  /** \`telemetry:\` — attributes on every request span, and the share of new traces kept */
  telemetry?: { attributes?: Record<string, string>; sample?: number; content?: boolean }
}

export interface Program {
  /** Tool functions, indexed like meta.tools. */
  toolFns: IRFunc[]
  /** The getter function of each top-level agent, by name. */
  agentFns: Map<string, IRFunc>
  /** Functions that give an agent's next question tools the API runs (`A.with { ... }`): what those reach. */
  fnCaps?: Map<IRFunc, string[]>
  /** Where each direct use of a guarded tool happens: `${caller.name}>${guarded.name}` -> span. */
  guardedSites?: Map<string, import('./errors.ts').Span>
  /** Every place a function asks a top-level agent by its name (A(q), A.ask, A.try, A.with {..}.ask), for the check that
   *  no agent's question can come back to itself: \`at\` the name in the source (written \`as\`). */
  asks?: { fn: IRFunc; agent: string; as: string; at: import('./errors.ts').Span }[]
  /** Every \`grants [...]\` on a fn or an agent, as written (src/grants.ts), for \`tin caps\`. */
  grants?: { owner: string; text: string }[]
  /** The agents each top-level agent has in \`tools:\`, with the entry's place. */
  agentRefs?: { from: string; to: string; at: import('./errors.ts').Span }[]
  funcs: IRFunc[]
  data: DataBlob[]
  hosts: Set<string>
  meta: Meta
}
