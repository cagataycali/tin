// Abstract syntax tree. Produced by the parser, consumed by the checker.

import type { Span } from './errors.ts'

export type TypeExpr =
  | { k: 'name'; name: string; args: TypeExpr[]; span: Span }
  | { k: 'array'; elem: TypeExpr; span: Span }
  | { k: 'fn'; params: TypeExpr[]; ret: TypeExpr; span: Span }

export type Pattern =
  | { k: 'wild'; span: Span }
  | { k: 'bind'; name: string; span: Span }
  /** text: the value in exact decimal (an i64 pattern may be beyond a double's integers) */
  | { k: 'int'; v: number; text: string; span: Span }
  | { k: 'str'; v: string; span: Span }
  | { k: 'bool'; v: boolean; span: Span }
  /** 'a': a char, held as its code point */
  | { k: 'char'; v: number; span: Span }
  /** `Circle { r }`, `Err(Low)`, `Rect { w: 0.0, h }`: each field or value is matched by its own pattern. */
  | { k: 'variant'; name: string; positional: boolean; args: { field: string; pat: Pattern; span: Span }[]; span: Span }
  /** `(a, Go(t))`: a tuple, matched item by item. */
  | { k: 'tuple'; items: Pattern[]; span: Span }

export interface LambdaParam {
  name: string
  type?: TypeExpr
  span: Span
}

export interface AgentHandler {
  event: string
  params: { name: string; span: Span }[]
  body: Expr
  span: Span
}

export interface AgentBody {
  model?: Expr
  system?: Expr
  maxTurns?: Expr
  /** Input plus output tokens one question may use, and where its name is written (`maxTokens` is the old one). */
  tokenBudget?: Expr
  budgetKey?: Span
  /** `code: true` — the model may answer by writing Tin that calls the agent's tools. */
  code?: Expr
  /** voice agents: the provider's voice name, and when to restart the connection proactively */
  voice?: Expr
  restartAfter?: Expr
  tools: { name: string; span: Span }[]
  handlers: AgentHandler[]
  /** request options (`thinking: adaptive`, `headers: { ... }`, ...), in source order; absent when there are none */
  opts?: AgentOpt[]
  span: Span
}

/** One agent option: `key: value`, where value is an expression or a `{ key: value }` object. */
export interface AgentOpt {
  key: string
  span: Span
  value: OptValue
}

export type OptValue = { k: 'expr'; e: Expr } | { k: 'obj'; entries: AgentOpt[]; span: Span }

/** The agent fields that are request options (checked and lowered by src/agent-opts.ts). */
export const AGENT_OPTS = ['thinking', 'thinkingDisplay', 'interleaved', 'effort', 'temperature', 'topP', 'topK', 'stop', 'toolChoice', 'parallelTools', 'cache', 'headers', 'betas', 'body', 'metadata', 'serviceTier', 'speed', 'verbosity', 'reasoningSummary', 'inferenceGeo', 'serverTools', 'mcpServers', 'container', 'clientTools', 'telemetry', 'output', 'strictTools', 'toolFields', 'compaction', 'contextManagement', 'fallbacks', 'fallbackCreditToken', 'thread', 'diagnostics', 'taskBudget']

export type Expr =
  | { k: 'int'; v: number; span: Span; text?: string }
  | { k: 'float'; v: number; span: Span }
  | { k: 'duration'; ms: number; span: Span }
  | { k: 'frequency'; hz: number; span: Span }
  | { k: 'angle'; rad: number; span: Span }
  | { k: 'bool'; v: boolean; span: Span }
  /** 'a': a char, held as its code point */
  | { k: 'char'; v: number; span: Span }
  /** specs[i]: how parts[i] is formatted, from `{x:spec}` */
  | { k: 'str'; parts: (string | Expr)[]; specs?: (FormatSpec | undefined)[]; span: Span }
  | { k: 'ident'; name: string; span: Span }
  | { k: 'unary'; op: string; e: Expr; span: Span }
  /** `&x` at a call site: this argument is passed `inout` and may be changed. */
  | { k: 'ref'; e: Expr; span: Span }
  /** \`f(a, size: 3)\`: an argument that names the parameter it fills (only in a call's arguments). */
  | { k: 'labeled'; name: string; value: Expr; span: Span }
  | { k: 'binary'; op: string; l: Expr; r: Expr; span: Span }
  | { k: 'call'; callee: Expr; args: Expr[]; span: Span }
  | { k: 'field'; obj: Expr; name: string; span: Span }
  | { k: 'index'; obj: Expr; idx: Expr; span: Span }
  | { k: 'structLit'; name: string; fields: { name: string; value: Expr; span: Span }[]; span: Span }
  | { k: 'array'; items: Expr[]; span: Span }
  /** `(a, b)`: a tuple, a struct whose fields are named 0, 1, ... */
  | { k: 'tuple'; items: Expr[]; span: Span }
  | { k: 'if'; cond: Expr; then: Expr; else?: Expr; span: Span }
  | { k: 'match'; subject: Expr; arms: { pat: Pattern; guard?: Expr; body: Expr }[]; span: Span }
  | { k: 'block'; stmts: Stmt[]; span: Span }
  | { k: 'lambda'; params: LambdaParam[]; body: Expr; span: Span }
  | { k: 'return'; value?: Expr; span: Span }
  | { k: 'break'; span: Span }
  | { k: 'continue'; span: Span }
  | { k: 'spawn'; call: Expr; span: Span }
  | { k: 'await'; e: Expr; span: Span }
  | { k: 'try'; e: Expr; span: Span }
  /** `approve tool(args)`: ask a person, then call a guarded tool directly. */
  | { k: 'approve'; call: Expr; span: Span }
  | { k: 'assign'; target: Expr; value: Expr; span: Span }
  | { k: 'while'; cond: Expr; body: Expr; span: Span }
  | { k: 'for'; name: string; index?: string; iter: Expr; end?: Expr; body: Expr; span: Span }
  | { k: 'agent'; body: AgentBody; span: Span }

/**
 * A format spec, as in `"{x:>8.2}"`: [[fill]align][0][width][.precision][type].
 * align < (left) > (right) ^ (centre); 0 pads a number with zeros after its sign; type is
 * ? (the debug form: strings quoted), x (hex), b (binary) or e (exponent).
 */
export interface FormatSpec {
  fill: string
  align?: '<' | '>' | '^'
  zero: boolean
  width?: number
  precision?: number
  type?: '?' | 'x' | 'X' | 'b' | 'e'
  span: Span
}

export type Stmt =
  | { k: 'let'; name: string; mutable: boolean; type?: TypeExpr; value: Expr; span: Span; /** `let (a, b) = pair` */ names?: string[] }
  | { k: 'expr'; e: Expr; span: Span }

export interface Param {
  name: string
  type: TypeExpr
  /** `inout`: the callee changes the caller's `var` in place. */
  inout?: boolean
  /** \`size: int = 3\`: what a call that leaves the parameter out passes (a constant; checked where it is declared). */
  default?: Expr
  doc?: string
  span: Span
}

export interface FnDecl {
  /** Set for a declaration in a file imported with `as ns`: its name is then `ns.name`. */
  ns?: string
  k: 'fn'
  name: string
  typeParams: string[]
  /** `fn f<T: Show + Ord>`: the traits each type parameter must satisfy. */
  bounds?: Record<string, Bound[]>
  params: Param[]
  ret?: TypeExpr
  body: Expr
  arrow: boolean
  doc?: string
  tool: boolean
  guarded: boolean
  /** `extern fn`: no body; the host supplies it. Only in code written by an agent. */
  extern?: boolean
  /** For an extern in an `import js "m" { ... }` block: the module that answers it. */
  module?: string
  /** `fn f() grants [fs.read("notes/")] => ...`: all it may reach (src/grants.ts) */
  grants?: GrantsClause
  prelude: boolean
  span: Span
}

export interface FieldDecl {
  name: string
  type: TypeExpr
  doc?: string
  span: Span
}

export interface VariantDecl {
  name: string
  positional: boolean
  fields: FieldDecl[]
  span: Span
}

export interface TypeDecl {
  /** Set for a declaration in a file imported with `as ns`: its name is then `ns.name`. */
  ns?: string
  k: 'type'
  name: string
  typeParams: string[]
  def: { k: 'struct'; fields: FieldDecl[] } | { k: 'enum'; variants: VariantDecl[] }
  doc?: string
  prelude: boolean
  span: Span
  /** \`resource type X = { ... }\`: a value with identity. A copy shares it (one more holder); the last holder frees it. */
  resource?: boolean
}

export interface ConstDecl {
  /** Set for a declaration in a file imported with `as ns`: its name is then `ns.name`. */
  ns?: string
  k: 'const'
  name: string
  /** `let LIMIT: i64 = 5_000_000_000`: the type the value is checked as, wherever it is used */
  type?: TypeExpr
  value: Expr
  prelude: boolean
  span: Span
}

export interface AgentDecl {
  /** Set for a declaration in a file imported with `as ns`: its name is then `ns.name`. */
  ns?: string
  k: 'agent'
  name: string
  body: AgentBody
  /** `voice agent`: a live speech-to-speech session instead of a question/answer loop */
  voice?: boolean
  /** `agent A grants [net.fetch("api.example.com")] { ... }`: all its tools may reach when it calls them (src/grants.ts) */
  grants?: GrantsClause
  doc?: string
  prelude: boolean
  span: Span
}

/** `test "name" { ... }` — run by `tin test`. */
export interface TestDecl {
  /** Set for a declaration in a file imported with `as ns`: its name is then `ns.name`. */
  ns?: string
  k: 'test'
  name: string
  /** `test.skip "x" {}` (checked, not run) or `test.only "x" {}` (in a file with one, only those run) */
  mode?: 'skip' | 'only'
  body: Expr
  prelude: boolean
  span: Span
}

/** `import js "spec"`: a JavaScript module whose exports provide this program's `extern fn`s. */
export interface ImportDecl {
  k: 'import'
  name: string
  lang: 'js'
  spec: string
  prelude: boolean
  span: Span
}

/** A trait named in a bound: `T: Show`. */
export interface Bound {
  name: string
  span: Span
}

/** One method a trait asks for. `Self` in its types means the type that satisfies the trait. */
export interface TraitMethod {
  name: string
  params: Param[]
  ret?: TypeExpr
  doc?: string
  span: Span
}

/**
 * `trait Show { fn show(x: Self): string }`. A type satisfies a trait when it has every method
 * the trait lists (`fn Point.show(p: Point): string`), with the same types: no `impl` block.
 */
export interface TraitDecl {
  /** Set for a declaration in a file imported with `as ns`: its name is then `ns.name`. */
  ns?: string
  k: 'trait'
  name: string
  methods: TraitMethod[]
  doc?: string
  prelude: boolean
  span: Span
}

/**
 * One item of `grants [...]`: `net.listen(8080)`, `model`, `net.fetch`, `fs.read("notes/")`, `proc("git", "rg")`.
 * On a server, `arg` is a port; on a fn or an agent, `args` are the paths, hosts, commands or names it may reach.
 */
export interface Grant {
  name: string
  arg?: number
  args?: { v: string; span: Span }[]
  span: Span
}

/** `grants [...]` on a fn or an agent: what it (and all it calls) may reach. */
export interface GrantsClause {
  items: Grant[]
  span: Span
}

/** `get "/hello/:name" (req) => ...` inside a server; the handler is an ordinary function `fn`. */
export interface RouteDecl {
  method: 'GET' | 'POST' | 'PUT' | 'PATCH' | 'DELETE'
  path: string
  /** `:name` segments of the path, in order */
  params: string[]
  fn: FnDecl
  span: Span
}

/** `ws "/voice" = Concierge`: a WebSocket path answered by an agent. */
export interface WsRouteDecl {
  path: string
  agent: { name: string; span: Span }
  span: Span
}

/**
 * `ws "/room/:id" { open(c): Session => ...  message(c, m, s: inout Session) {...}  close(c, code, reason, s: Session) {...} }`:
 * a WebSocket path the program answers itself. Each connection is one task running __ws<i>
 * (src/ws-handlers.ts): open once, message per message in order, close exactly once. `data` is open's declared return
 * type, the connection's own value that message may change (inout) and close sees last.
 */
export interface WsHandlerDecl {
  path: string
  params: string[]
  /** constants: bytes, bytes, drop | close, milliseconds */
  maxMessage?: number
  maxBuffered?: number
  onSlow?: 'drop' | 'close'
  idleMs?: number
  open?: FnDecl
  message: FnDecl
  close?: FnDecl
  data?: TypeExpr
  span: Span
}

/**
 * `server Api grants [net.listen(8080), model] { get "/" (req) => "hi" ... }`: the one thing in Tin
 * that listens. Compiled to a fetch(Request) → Response handler (src/serve.ts).
 */
export interface ServerDecl {
  ns?: string
  k: 'server'
  name: string
  grants: Grant[]
  grantsSpan: Span
  /** `agents: [A, B]`: the agents that get endpoints; absent = every top-level agent */
  agents?: { name: string; span: Span }[]
  /** `tools: [f]`: tool fns also served over /mcp */
  tools?: { name: string; span: Span }[]
  routes: RouteDecl[]
  ws: WsRouteDecl[]
  /** `ws "/p" { open/message/close }` routes */
  wsHandlers: WsHandlerDecl[]
  /** \`telemetry: { attributes, sample }\` (constants: the server's meta is read before any code runs) */
  telemetry?: AgentOpt
  doc?: string
  prelude: boolean
  span: Span
}

/**
 * `robot Arm = so101 { hz: 50Hz }`: a robot kind from the registry (src/robots.ts). `Arm()` opens one
 * (a value of type `Robot<Arm>`); joint names in `Pose { ... }` are checked against its description.
 */
export interface RobotDecl {
  ns?: string
  k: 'robot'
  name: string
  /** the registry id or alias as written */
  of: string
  ofSpan: Span
  fields: { name: string; value: Expr; span: Span }[]
  doc?: string
  prelude: boolean
  span: Span
}

export type Decl = FnDecl | TypeDecl | ConstDecl | AgentDecl | TestDecl | ImportDecl | TraitDecl | ServerDecl | RobotDecl
