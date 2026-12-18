// Type checker + lowering: AST -> typed IR.
//
// Generics are monomorphised: every `fn f<T>` is checked once per distinct set
// of type arguments (like C++ templates or Zig comptime), so generic code
// compiles to the same machine code you would have written by hand.
//
// Only code reachable from user functions is instantiated, which is also how
// the standard library gets tree-shaken.

import { SCENES, sceneNamed } from './robot-scenes.ts'
import { parseSpec, PRESETS, presetFits } from './robot-policy.ts'
import { lowerAgentOpts, type OptContext } from './agent-opts.ts'
import { TinError } from './errors.ts'
import type { Fix, Span } from './errors.ts'
import type { AgentBody, AgentDecl, ConstDecl, Decl, RobotDecl, ServerDecl, Expr, FieldDecl, FnDecl, FormatSpec, Param, Pattern, Stmt, TestDecl, TraitDecl, TypeDecl, TypeExpr } from './ast.ts'
import { AGENT, ANGLE, BOOL, CHAR, DURATION, FLOAT, FREQUENCY, I64, INT, NEVER, STR, VOID, isF64, same, sizeOf, typeStr, widthOf } from './ir.ts'
import type { AgentMeta, DataBlob, EnumType, IR, IRFunc, Meta, Program, StructType, Type, Variant } from './ir.ts'
import { HOST } from './host.ts'
import { regexError } from './regex-check.ts'

/** embed()/embedBytes() hold up to 8 MiB (a program keeps the file in memory; Go has no cap, Bun none either) */
const EMBED_MAX = 8 * 1024 * 1024
import { ROBOTS, ROBOT_NAMES, robotDesc } from './robots.ts'
const ROBOT_WORLDS = ['kin', 'mujoco', 'py', 'feetech', 'mesh']
/** a device on the mesh: "tenant/device", each one key segment (strands-robots' ids) */
const MESH_DEVICE = /^[A-Za-z0-9_.:-]+\/[A-Za-z0-9_.:-]+$/
/** A robot's verbs as an agent's tools (src/robot-prelude.ts): `tools: [Arm.verbs]`, arm.ask(Pilot, goal). */
const ROBOT_VERBS = ['robot_observe', 'robot_reach', 'robot_hold', 'robot_run', 'robot_estop']
/** where an empty array's items "are": any address below the heap */
const NO_ITEMS = 8
/** the readers of one value, and the function that reads a field's value in place (see "Json reads") */
const JSON_FIELD_READS = new Map([['asBool', '__json_field_bool'], ['asInt', '__json_field_int'], ['asNum', '__json_field_num'], ['asStr', '__json_field_str']])
import type { RobotDesc } from './robots.ts'
import { lower, missingCases, useful } from './patterns.ts'
import type { Pat } from './patterns.ts'
import { Capabilities } from './caps.ts'
import { checkTaint } from './taint.ts'
import { checkServer, serverRoutes, listedOnly } from './server-check.ts'
import { validateClause, assignBits, grantsTable, checkGrants, grantedBody, followBits, clauseText, grantArgs, RUNTIME_BIT } from './grants.ts'
import type { Granted } from './grants.ts'
import type { HostType } from './host.ts'

type Arg = Expr | IR
const isIR = (a: Arg): a is IR => 't' in a
type FnType = Extract<Type, { k: 'fn' }>

interface Var {
  name: string
  type: Type
  local: number
  mutable: boolean
  /** May be changed in place (a `var`, or an `inout` parameter). Values read out of it are copied. */
  inplace?: boolean
  /** An `inout` parameter. */
  inout?: boolean
  /**
   * Holds the only reference to its array or struct (a `var`, or a `let` bound to a new
   * value or a copy), so it is freed when its block ends. Params, aliases (`let b = a`),
   * loop and match bindings and captures are borrowed and never freed.
   */
  owned?: boolean
  /** Where a `let` declared it, so an error can offer to make it a `var`. */
  letAt?: number
  /** The item of \`for x in xs\`: the source text of xs and the index name, for errors. */
  loopOf?: { iter: string; index?: string; map?: boolean }
  /** Bound by a match arm. */
  matched?: boolean
}
interface Ctx {
  fn: IRFunc
  /** Checking a declaration from a file imported \`as ns\`: its own names resolve first. */
  ns?: string
  scopes: Map<string, Var>[]
  parent?: Ctx
  captures: { outer: Var; local: number }[]
  ret?: Type
  tenv: Map<string, Type>
  prelude: boolean
  /** Checking a declaration of a \`std/...\` module (or generated code that calls the library by name). */
  lib?: boolean
  loops: number
  note?: string
  /** Compiler-support code (`__copy*`, `__drop*`): no copies are inserted. */
  raw?: boolean
  /** A closure that may capture a var, by value (an agent's system:). */
  copiesVars?: boolean
  /** Checking the call under a `spawn`. */
  inSpawn?: boolean
  /** The owned locals of each open block, innermost last: what an early exit must free. */
  frames?: Var[][]
  /** frames.length at the start of each open loop body. */
  loopFrames?: number[]
  /** Inside an agent's `on` handler: the tools that agent was given. */
  handlerTools?: { agent: string; tools: Set<string> }
  /** Arrays whose length and data pointer a loop read once (see hoistArrays): path -> locals. */
  hoisted?: Map<string, { len: IR; data: IR }>
}

/** Written with integer literals only (and arithmetic, blocks and ifs of them): its type follows what it is used with. */
function literalOnly(e: Expr): boolean {
  switch (e.k) {
    case 'int': return true
    case 'unary': return e.op === '-' && literalOnly(e.e)
    case 'binary': return ['+', '-', '*', '/', '%', '<<', '>>', '&', '|', '^'].includes(e.op) && literalOnly(e.l) && literalOnly(e.r)
    case 'block': return e.stmts.length === 1 && e.stmts[0].k === 'expr' && literalOnly(e.stmts[0].e)
    case 'if': return !!e.else && literalOnly(e.then) && literalOnly(e.else)
    default: return false
  }
}

/** A tool of an agent: the declaration's name, the name as the list writes it, and where. */
interface ListedTool {
  name: string
  written: string
  span: Span
}

// ── IR constructors ──────────────────────────────────────────────────────
const int = (v: number): IR => ({ k: 'int', v, t: INT })
const local = (id: number, t: Type): IR => ({ k: 'local', id, t })
const set = (id: number, v: IR): IR => ({ k: 'set', id, v, t: VOID })
const seq = (items: IR[], t: Type = VOID): IR => ({ k: 'seq', items, t })
const load = (p: IR, off: number, t: Type): IR => ({ k: 'load', p, off, w: widthOf(t), t })
const store = (p: IR, off: number, v: IR): IR => ({ k: 'store', p, off, v, w: widthOf(v.t), t: VOID })
/** Bytes per array element: a bool takes one byte in an array (4 everywhere else). */
const elemSize = (t: Type): number => (t.k === 'bool' ? 1 : sizeOf(t))
const loadEl = (p: IR, off: number, t: Type): IR => ({ k: 'load', p, off, w: t.k === 'bool' ? 'u8' : widthOf(t), t })
const storeEl = (p: IR, off: number, v: IR, t: Type): IR => ({ k: 'store', p, off, v, w: t.k === 'bool' ? 'u8' : widthOf(t), t: VOID })
const bin = (op: string, l: IR, r: IR, t: Type = INT): IR => ({ k: 'bin', op, l, r, t })
const un = (op: string, e: IR, t: Type): IR => ({ k: 'un', op, e, t })
const call = (fn: IRFunc, args: IR[]): IR => ({ k: 'call', fn, args, t: fn.ret })
const iff = (c: IR, a: IR, b: IR | undefined, t: Type = VOID): IR => ({ k: 'if', c, a, b, t })
const as = (ir: IR, t: Type): IR => ({ ...ir, t })
const discard = (ir: IR): IR => (ir.t.k === 'void' || ir.t.k === 'never' ? ir : { k: 'drop', e: ir, t: VOID })
const i32le = (n: number) => [n & 255, (n >> 8) & 255, (n >> 16) & 255, (n >> 24) & 255]

/** Generic instantiations nest types at most this deep (stops polymorphic recursion). */
const MAX_TYPE_DEPTH = 32
function typeDepth(t: Type): number {
  switch (t.k) {
    case 'array':
      return 1 + typeDepth(t.elem)
    case 'task':
      return 1 + typeDepth(t.inner)
    case 'fn':
      return 1 + Math.max(typeDepth(t.ret), ...t.params.map(typeDepth))
    case 'struct':
    case 'enum':
      return 1 + Math.max(0, ...t.args.map(typeDepth))
    default:
      return 0
  }
}

/** Does `e` contain a `break` for the loop it is the body of (not one of an inner loop or lambda)? */
function breaks(e: unknown): boolean {
  if (!e || typeof e !== 'object') return false
  if (Array.isArray(e)) return e.some(breaks)
  const n = e as { k?: string }
  if (n.k === 'break') return true
  if (n.k === 'while' || n.k === 'for' || n.k === 'lambda') return false
  for (const key in n) if (key !== 'span' && breaks((n as any)[key])) return true
  return false
}

const isUnit = (t: Type) => t.k === 'duration' || t.k === 'frequency' || t.k === 'angle'
/** The unit a unit type's literals are written in, its plural, and a 1-unit literal for converting. */
const UNIT_NAMES: Record<string, { u: string, alt: string, many: string }> = { duration: { u: 'ms', alt: 's', many: 'Durations' }, frequency: { u: 'Hz', alt: 'kHz', many: 'Frequencies' }, angle: { u: 'rad', alt: 'deg', many: 'Angles' } }
const isAggregate = (t: Type) => t.k === 'array' || t.k === 'struct'
/**
 * Values with storage of their own, copied and freed by the compiler: arrays, structs, and
 * strings. Strings are immutable, so a copy is never observable; owning them like arrays is
 * what lets the compiler free them.
 */
/** What an agent value answers to itself (see Checker.agentMethod); any other \`a.f()\` is a fn called as a method. */
const AGENT_METHODS = new Set(['open', 'talk', 'reset', 'fresh', 'turns', 'tokens', 'with', 'ask', 'try', 'save', 'restore'])
/**
 * Sharing (with src/codegen.ts): strings and enum values never change in place, so a copy is one more holder of the same
 * block instead of a deep copy. The count of extra holders is the second word of the block's header; __free takes one
 * away and frees at none. Same programs, same output. TIN_SHARE=0 compiles with deep copies (to compare the two).
 */
const SHARE = (globalThis as any).process?.env?.TIN_SHARE !== '0'
/**
 * For tests only (TIN_SHARE_START=n): the count a block gets with its second holder, so a test reaches the top of the
 * count in a few copies. Any value but 0 only over-counts, which keeps blocks longer and never frees one early.
 */
const SHARE_START = Number((globalThis as any).process?.env?.TIN_SHARE_START) | 0 || 1
const isOwnedT = (t: Type) => isAggregate(t) || t.k === 'string' || t.k === 'enum' || t.k === 'fn' || t.k === 'agent' || t.k === 'task'
/** \`resource type X\`: copies share one block (a holder count at offset 0); the last holder frees it. */
const isResource = (t: Type | undefined): t is StructType & { decl: { resource: true } } => !!t && t.k === 'struct' && !!t.decl.resource

const INT_OPS: Record<string, string> = {
  '+': 'i32.add', '-': 'i32.sub', '*': 'i32.mul', '/': 'i32.div_s', '%': 'i32.rem_s',
  '<': 'i32.lt_s', '>': 'i32.gt_s', '<=': 'i32.le_s', '>=': 'i32.ge_s', '==': 'i32.eq', '!=': 'i32.ne',
  '&': 'i32.and', '|': 'i32.or', '^': 'i32.xor',
}
const FLOAT_OPS: Record<string, string> = {
  '+': 'f64.add', '-': 'f64.sub', '*': 'f64.mul', '/': 'f64.div',
  '<': 'f64.lt', '>': 'f64.gt', '<=': 'f64.le', '>=': 'f64.ge', '==': 'f64.eq', '!=': 'f64.ne',
}
const I64_OPS: Record<string, string> = {
  '/': 'i64.div_s', '%': 'i64.rem_s', '&': 'i64.and', '|': 'i64.or', '^': 'i64.xor',
  '<': 'i64.lt_s', '>': 'i64.gt_s', '<=': 'i64.le_s', '>=': 'i64.ge_s', '==': 'i64.eq', '!=': 'i64.ne',
}
/** The methods of a type the language itself calls, and what for. */
const TYPE_METHODS: Record<string, string> = { show: 'printing', equals: 'comparing', hash: 'looking up', compare: 'ordering', next: 'looping over', iter: 'looping over' }
/** The compiler's own functions a program may declare over (in the file that calls them), and the arguments each takes. */
/** Types the compiler itself knows (not declared in the standard library's source): a program's type may not take their
 * names. compiler/check.tin builtinTypeNote is the same table. */
const BUILTIN_TYPE_NAMES: Record<string, string> = {
  Task: 'spawn gives a Task<T> (Job or Todo would do)',
  Agent: 'the type of an agent value',
  Duration: 'the type of 250ms and 2s',
  Frequency: 'the type of 50Hz',
  Angle: 'the type of 30deg',
}
/** A name that reads as a type argument in f<T>(x): a type's name (capitalised) or a built-in one. compiler/check.tin typeArgName. */
const typeArgName = (n: string) => /^[A-Z]/.test(n) || ['int', 'float', 'string', 'bool', 'char', 'i64'].includes(n)
const BUILTIN_ARITY: Record<string, number> = { embed: 1, embedBytes: 1, fromJson: 1, toJson: 1, fromToml: 1, fromJsonl: 1, fromCsv: 1, exit: 1, hub: 1, onnx: 1, remote: 1, agidiy: 1, lerobot: 1, cosmos: 1 }

/** Library functions that only answer a question about their arguments. */
const QUESTIONS = new Set(['contains', 'startsWith', 'endsWith', 'has', 'isEmpty', 'indexOf', 'split', 'join', 'str', 'isSome', 'isNone', 'isOk', 'isErr'])
const TO_JSON = 'toJson(value) writes any data value as JSON text; a Json value has .stringify()'
const TO_JSON_METHOD = 'toJson(x): its JSON text (a Json value: .stringify())'
const READ_JSON = 'read JSON with fromJson(text) into a type, or parseJson(text); write it with a Json value\'s .stringify()'
const WRAP_BUILTIN = 'built-ins are calls, not values: wrap it, `x => print(x)`'
/** Could evaluating e do something: call, ask, assign or leave? */
const mayAct = (e: Expr): boolean =>
  ['call', 'approve', 'try', 'spawn', 'await', 'assign', 'return', 'break', 'continue', 'block', 'if', 'match'].includes(e.k) ||
  (e.k === 'binary' && (mayAct(e.l) || mayAct(e.r))) || (e.k === 'unary' && mayAct(e.e))

/** A number literal that is zero: 0, 0.0, 0_000 */
const isZeroText = (t: string) => /^[0._]+$/.test(t)

/** Standard-library methods that return a new value and change nothing (see unusedPure). */
const PURE_METHODS = new Set(['sort', 'sortBy', 'reverse', 'map', 'filter', 'concat', 'slice', 'trim', 'upper', 'lower', 'replace'])
const I64_MIN = -9223372036854775808n
const I64_MAX = 9223372036854775807n
const COMPARES = new Set(['<', '>', '<=', '>=', '==', '!='])
const F64_UNARY: Record<string, string> = {
  __f64_sqrt: 'f64.sqrt', __f64_floor: 'f64.floor', __f64_ceil: 'f64.ceil',
  __f64_abs: 'f64.abs', __f64_trunc: 'f64.trunc', __f64_round: 'f64.nearest',
}
/** The model-name prefixes of speech-to-speech providers (a `voice agent` must use one). */
export const VOICE_PROVIDERS = ['openai-realtime', 'gemini-live', 'bedrock-sonic']
const isVoiceModel = (m: string) => m === 'mock' || VOICE_PROVIDERS.some((p) => m.startsWith(p + ':'))
const VOICE_EVENTS: Record<string, Type[]> = {
  heard: [STR],
  said: [STR],
  text: [STR],
  toolCall: [STR, STR],
  toolResult: [STR, STR, BOOL],
  bargeIn: [],
}
const AGENT_EVENTS: Record<string, Type[]> = {
  text: [STR],
  toolCall: [STR, STR],
  toolResult: [STR, STR, BOOL],
}

/** The program's functions that generated code calls by name (src/ws-handlers.ts, src/wasi-serve.ts, tin test builds). */
const GENERATED_CALLS = /^__(ws\d+_(open|message|close)|route\d+|user_main)$/

export class Checker {
  fns = new Map<string, FnDecl>()
  types = new Map<string, TypeDecl>()
  consts = new Map<string, ConstDecl>()
  agents = new Map<string, AgentDecl>()
  /** Every `grants [...]` on a fn or an agent (src/grants.ts), by declaration */
  granted: Granted[] = []
  grantedFns = new Map<FnDecl, Granted>()
  grantedAgents = new Map<string, Granted>()
  /** some clause names paths, hosts, commands or variables: the bits follow the code at run time */
  grantsRuntime = false
  /** granted fns whose body runs with their bit set, wrapped once every check has run */
  grantedBodies: { fn: IRFunc; bit: number }[] = []
  /** the IR functions each granted fn became (one per instance) */
  grantedRoots = new Map<Granted, IRFunc[]>()
  /** `robot Arm = so101`: the declaration and its description; `Arm` is also a (field-less) marker type */
  robots = new Map<string, { decl: RobotDecl; desc: RobotDesc }>()
  traits = new Map<string, TraitDecl>()
  /** Read parts of a Json where they are (see "Json reads"). The editor turns it off: it wants every method checked. */
  readsInPlace = true
  /** Errors found so far, when checking goes on past the first (`run` sets collecting). */
  errors: TinError[] = []
  collecting = false
  /** Above 0 inside a test block or the arguments of an assertion: no fix there converts a value, which could turn a
   *  failing test into a passing one. */
  asserting = 0
  /** Where the blocks that are a branch of an if or a match start: their last line may be a value no one takes. */
  branches = new Set<number>()
  /** `typeStr(t) + ':' + trait` pairs already proven, so each is checked once. */
  satisfied = new Set<string>()
  variants = new Map<string, { decl: TypeDecl; index: number }>()
  /** Standard-library variants a program's own type took the name of: the library still sees these. */
  preludeVariants = new Map<string, { decl: TypeDecl; index: number }>()
  /** Aliases of files imported with \`as\`. */
  modules = new Set<string>()

  funcs: IRFunc[] = []
  fnCache = new Map<string, IRFunc>()
  /** Expressions already lowered by the caller (the element read of \`xs[i] += v\`), used once. */
  prechecked = new Map<Expr, IR>()
  typeCache = new Map<string, StructType | EnumType>()
  data: DataBlob[] = []
  dataCache = new Map<string, number>()
  hosts = new Set<string>()
  meta: Meta = { types: [], tools: [], agents: [] }
  typeIds = new Map<string, number>()
  toolIds = new Map<string, number>()
  toolFns: IRFunc[] = []
  agentFns = new Map<string, IRFunc>()
  guardedSites = new Map<string, Span>()
  /** see Program.asks and Program.agentRefs */
  asks: NonNullable<Program['asks']> = []
  /** the next lambda may capture a var, by value (an agent's system:) */
  copyingVars = false
  agentRefs: NonNullable<Program['agentRefs']> = []
  /** What the server tools of an `A.with { ... }` reach, by the function that says it. */
  fnCaps = new Map<IRFunc, string[]>()
  queue: (() => void)[] = []
  ctx!: Ctx
  lambdaCount = 0
  entryCount = 0
  tupleDecls = new Map<string, TypeDecl>()
  /** For receivers already lowered to IR: the expression they came from. */
  origin = new WeakMap<IR, Expr>()
  /** IR built by concat() that yields a new string. */
  freshIR = new WeakSet<IR>()
  /**
   * What is noted about an expression is noted for the function being checked: a generic function's body is checked
   * once for each instance (the same nodes, other types), and an arrow function without a return type is checked in the
   * middle of the one that calls it, so a note kept by node alone would answer for another instance.
   */
  /** matches whose every arm is a place but which give a new value (see checkMatch); placeLike asks */
  newMatches = new WeakMap<IRFunc, WeakSet<Expr>>()
  /** Results of calls and closure calls that the caller owns: one that a statement discards is freed there. */
  results = new WeakSet<IR>()
  /** The \`m[k]\` that read a Map: each is a call of Map.at, so a new value, not a part of the map (see placeLike). */
  mapReads = new WeakMap<IRFunc, WeakSet<Expr>>()
  /** How many early exits (\`return\`, \`break\`, \`continue\`, \`?\`) have been checked: an expression that raised it may leave. */
  exits = 0
  /** SHARE: the enum droppers that ask whether the box is held, and the body each has when nothing shares its type */
  sharedDrops: { fn: IRFunc; type: string; plain: IR }[] = []
  /**
   * While checking \`x = x + a + b\` on a string var, field or item: concat appends to x's own buffer in place. id is x's
   * local (-1 for a field or item, whose read is put in \`appended\`).
   */
  appendTo: { ctx: Ctx; id: number } | undefined
  /** Strings that are x's own buffer, appended to (see appendTo). */
  appended = new WeakSet<IR>()
  /** Operands that read storage another operand of the same expression changes (see guardOperands), by hazardKey. */
  hazards = new Set<string>()
  /** The hazard checkExpr is checking right now (its copy is made around it), in which function. */
  unguarded: { key: string; fn: IRFunc } | undefined
  /** The call under the innermost \`spawn\`: the one print that hands its text to the task (see checkSpawn). */
  spawnedCall: Expr | undefined
  /** Copies made for hazards: already the consumer's own, and freed like any temporary. */
  guards = new WeakSet<IR>()
  /** The types of the hidden locals a rewrite adds (\`hold$1\`): their values are checked against them. */
  holdTypes = new Map<string, Type>()
  /** hasChange, per node. */
  withChange = new WeakMap<object, boolean>()
  /** The names of methods that change their receiver. */
  changers?: Set<string>
  /** Some function other than the array's is a \`push\` that changes its receiver. */
  ownPush?: boolean

  src: string

  tests: TestDecl[] = []
  /** `server Name { ... }`: at most one per program */
  server?: ServerDecl
  /** Compiling for \`tin serve\`: agents alone are a program (each one is an endpoint). */
  serveMode = false
  /** CompileOptions.deployed: agent endpoints are only the ones a server lists (src/server-check.ts listedOnly) */
  deployed = false
  /** CompileOptions.testDispatch: main runs one test (so it may reach fakeClock) */
  testDispatch = false
  /** a server without JS: \`approve f()\` asks this generated function, not the host (src/wasi-serve.ts APPROVE_VIA) */
  approveVia = ''
  /** the test functions, by index (__run_test) */
  testFns: IRFunc[] = []
  /** embed()/embedBytes(): the file a source offset is in (imports are joined), and how to read a file (src/compiler.ts) */
  embedFile: (offset: number) => string = () => ''
  /** the program's main file: tin caps and meta name an embedded file relative to its directory */
  mainFile = ''
  /** a path made absolute (src/compiler.ts, where there is a working directory): the main file may be named one way
   *  (absolute) and what it imports another (relative to that directory) */
  absPath: (path: string) => string = (path) => path
  readFile?: (dir: string, rel: string) => { bytes: Uint8Array; real: string; dirReal: string; sha256: string } | string
  /** Hosts without JS: typed agent replies and A.try call generated Tin code (src/wasi-agents.ts). */
  noJsAgents = false
  /** panics go through __panic_or_throw, so the agent loop can catch one inside a tool (src/wasi-agents.ts __catch) */
  catchPanics = false
  /** + and - check overflow through i64 (hosts without JS: the shortest code after wasm2c / Cranelift); tin run keeps
   *  the sign-bit test, which V8 runs faster */
  wideOverflow = false
  /** Library functions to export by name (src/wasi-serve.ts: \`__tin_serve\`). */
  exportFns: string[] = []
  /** a package's files (src/pkg-analyze.ts): no main needed, and every non-generic fn is checked as if it were called */
  libraryMode = false
  /** in library mode: which declarations are the package's own (by offset), not its dependencies' */
  libraryOwn: (offset: number) => boolean = () => true
  /** Compiling for `tin test`: a file of tests needs no `main`. */
  testMode: boolean

  /** Compiling code an agent wrote: externs allowed, loops and calls spend fuel. */
  action: boolean

  /** Where the \`std/...\` modules a program imports are in the joined source (CompileOptions.segments). */
  libRanges: { start: number; end: number }[] = []

  constructor(decls: Decl[], src = '', testMode = false, action = false) {
    this.src = src
    this.testMode = testMode
    this.action = action
    for (const d0 of decls) {
      let d = d0
      if (d.k === 'test') {
        this.tests.push(d)
        continue
      }
      if (d.k === 'robot') {
        if (this.action) throw new TinError('code an agent writes cannot declare a robot; it moves one only through the tools it was given', d.span)
        const desc = robotDesc(d.of)
        if (!desc) {
          const near = onlyAtOne(d.of, ROBOT_NAMES)
          throw new TinError(`unknown robot '${d.of}'`, d.ofSpan, [`the registry has ${ROBOTS.map((r) => r.id).join(', ')} (see /ref/robot)`], near ? { span: d.ofSpan, text: near, label: `use ${near}` } : undefined)
        }
        for (const f of d.fields) {
          // world: kin (the built-in kinematic world, the default) | mujoco (physics: src/robot-mujoco.ts, Node + browser) | py (strands_robots through Python: src/robot-py.ts, Node)
          if (f.name === 'world') {
            const near = f.value.k === 'ident' ? onlyAtOne(f.value.name, ROBOT_WORLDS) : undefined
            if (f.value.k !== 'ident' || !ROBOT_WORLDS.includes(f.value.name)) throw new TinError(`a robot's world is one of ${ROBOT_WORLDS.join(', ')}`, f.value.span, ['kin: the built-in kinematic world (every host, no physics); mujoco: MuJoCo physics (tin run and the playground); py: the Python strands_robots package (tin run, where it is installed); feetech: a real SO-101 on its servo bus (tin run); mesh: a strands-robots device on another machine, named by device: "tenant/id" (tin run)'], near ? { span: f.value.span, text: near, label: `use ${near}` } : undefined)
            continue
          }
          // port: "/dev/tty.usbmodem…" | "emulator", calibration: "<LeRobot calibration json>": a feetech robot's bus
          if (f.name === 'port' || f.name === 'calibration') {
            if (this.robotWorld(d) !== 'feetech') throw new TinError(`'${f.name}' is a field of a robot in world: feetech`, f.span, [`a real arm: \`robot ${d.name} = ${d.of} { world: feetech, port: "/dev/tty.usbmodem…" }\``])
            const v = f.value
            if (v.k !== 'str' || v.parts.length !== 1 || typeof v.parts[0] !== 'string' || !v.parts[0] || v.parts[0].includes('|')) throw new TinError(`a robot's ${f.name} is a plain string literal`, v.span, [f.name === 'port' ? 'the serial device, e.g. port: "/dev/tty.usbmodem5A7A0185861", or port: "emulator"' : 'the file lerobot-calibrate wrote, e.g. calibration: "~/.cache/huggingface/lerobot/calibration/robots/so_follower/my_arm.json"'])
            continue
          }
          // device: "lab-b/arm2": a strands-robots device on the mesh (tenant/device id), world: mesh only
          if (f.name === 'device') {
            if (this.robotWorld(d) !== 'mesh') throw new TinError(`'device' is a field of a robot in world: mesh`, f.span, [`a robot on another machine: \`robot ${d.name} = ${d.of} { world: mesh, device: "tenant/id" }\``])
            const v = f.value
            const lit = v.k === 'str' && v.parts.length === 1 && typeof v.parts[0] === 'string' ? v.parts[0] : undefined
            if (lit === undefined || !MESH_DEVICE.test(lit)) throw new TinError(`a robot's device is a plain string literal "tenant/id"`, v.span, ['the tenant and the device id as strands-robots names them, e.g. device: "lab-b/arm2" (letters, digits or _ . : -)'])
            continue
          }
          // mesh: "lab/arm1": this robot served on the mesh as a strands-robots device (tenant/device id)
          if (f.name === 'mesh') {
            if (this.robotWorld(d) === 'mesh') throw new TinError(`${d.name} is a device on another machine, which serves it; 'mesh' serves a robot of this program`, f.span, [`a robot here, served on the mesh: \`robot ${d.name} = ${d.of} { mesh: "tenant/id" }\``])
            const v = f.value
            const lit = v.k === 'str' && v.parts.length === 1 && typeof v.parts[0] === 'string' ? v.parts[0] : undefined
            if (lit === undefined || !MESH_DEVICE.test(lit)) throw new TinError(`a robot's mesh name is a plain string literal "tenant/id"`, v.span, ['the tenant and the device id peers will see it as, e.g. mesh: "lab/arm1" (letters, digits or _ . : -)'])
            continue
          }
          // skills: [wave, home]: policies the robot runs by name, each a \`fn wave(): Policy\` (for agents, and peers on the mesh)
          if (f.name === 'skills') {
            const v = f.value
            if (v.k !== 'array' || v.items.some((x) => x.k !== 'ident')) throw new TinError(`a robot's skills are a list of functions that make a policy`, v.span, [`skills: [wave, home], each one a \`fn wave(): Policy\``])
            const seen = new Set<string>()
            for (const x of v.items as Extract<Expr, { k: 'ident' }>[]) {
              if (seen.has(x.name)) throw new TinError(`the skill '${x.name}' is listed twice`, x.span)
              seen.add(x.name)
            }
            continue
          }
          // scene: "agi.diy/ttt-board": the robot in a scene's world (src/robot-scenes.ts), MuJoCo only
          if (f.name === 'scene') {
            const v = f.value
            const lit = v.k === 'str' && v.parts.length === 1 && typeof v.parts[0] === 'string' ? v.parts[0] : undefined
            const names = SCENES.map((x) => x.name)
            if (!lit) throw new TinError(`a robot's scene is a plain string literal`, v.span, [`one of ${names.join(', ')}`])
            if (this.robotWorld(d) !== 'mujoco') throw new TinError(`'scene' is a field of a robot in world: mujoco`, f.span, [`robot ${d.name} = ${d.of} { world: mujoco, scene: "${lit}" }`])
            const sc = sceneNamed(lit)
            if (!sc) {
              const near = onlyAtOne(lit, names)
              throw new TinError(`no scene '${lit}'`, v.span, [`the scenes are ${names.join(', ')}`], near ? { span: v.span, text: `"${near}"`, label: `use "${near}"` } : undefined)
            }
            if (sc.robot !== desc.id) throw new TinError(`the scene ${sc.name} is built for ${sc.robot}, not ${desc.id}`, v.span, [`robot ${d.name} = ${sc.robot} { world: mujoco, scene: "${sc.name}" }`])
            continue
          }
          throw new TinError(`'${f.name}' is not a robot field`, f.span, ['a robot declaration takes `world: kin | mujoco | py | feetech | mesh` (feetech also takes port and calibration, mujoco a scene, mesh a device), `skills: [f]` and `mesh: "tenant/id"` to serve it; rates and limits go on the robot and the run: `arm.safe(...)`, `arm.run(policy, 5s, 50Hz)`'])
        }
        if (this.robotWorld(d) === 'mesh' && !d.fields.some((f) => f.name === 'device')) throw new TinError(`${d.name} is in world: mesh, which needs the device it is`, d.span, [`robot ${d.name} = ${d.of} { world: mesh, device: "tenant/id" } (the tenant and device id strands-robots mounted it as)`])
        if (this.robotWorld(d) === 'feetech') {
          if (desc.id !== 'so101') throw new TinError(`the feetech world drives an SO-101; ${d.name} is ${desc.id}`, d.ofSpan, ['robot Arm = so101 { world: feetech, port: "/dev/tty.usbmodem…" }'])
          if (!d.fields.some((f) => f.name === 'port')) throw new TinError(`${d.name} is in world: feetech, which needs the arm's serial port`, d.span, [`robot ${d.name} = ${d.of} { world: feetech, port: "/dev/tty.usbmodem…" } (ls /dev/tty.usbmodem* finds it), or port: "emulator" to try it without an arm`])
        }
        const marker: TypeDecl = { k: 'type', name: d.name, typeParams: [], def: { k: 'struct', fields: [] }, doc: d.doc, prelude: d.prelude, span: d.span, ...(d.ns ? { ns: d.ns } : {}) }
        this.robots.set(d.ns ? `${d.ns}.${d.name}` : d.name, { decl: d, desc })
        if (!d.prelude) (this.meta.robots ??= []).push({ name: d.ns ? `${d.ns}.${d.name}` : d.name, id: desc.id, joints: desc.joints.map((j) => j.name) })
        d = marker
      }
      if (d.k === 'server') {
        if (this.action) throw new TinError('code an agent writes cannot declare a server', d.span)
        if (this.server) {
          const err = new TinError(`a program has one server; '${this.server.name}' is already declared`, d.span, ['put every route in one `server { ... }` block'])
          ;(err as TinError & { other?: Span }).other = this.server.span
          throw err
        }
        this.server = d
        continue
      }
      if (d.k === 'import' && this.action) throw new TinError('code an agent writes cannot import JavaScript; it can call only the tools it was given', d.span)
      if (d.k === 'import') {
        ;(this.meta.imports ??= []).includes(d.spec) || this.meta.imports!.push(d.spec)
        continue
      }
      if (d.ns && (d.k === 'fn' || d.k === 'type' || d.k === 'const' || d.k === 'agent' || d.k === 'trait') && !(d.k === 'fn' && d.extern)) this.qualify(d, decls)
      const taken = this.fns.get(d.name) ?? this.types.get(d.name) ?? this.consts.get(d.name) ?? this.agents.get(d.name) ?? this.traits.get(d.name)
      // a program's own function may reuse a standard-library function's name (sum, count, find):
      // the program's wins, and the standard library keeps calling its own under 'std:'
      if (taken && taken.k === 'fn' && taken.prelude && d.k === 'fn' && !d.prelude && !d.name.startsWith('__')) {
        this.fns.set('std:' + d.name, taken)
        this.fns.set(d.name, d)
        continue
      }
      // every file that uses a JS function declares it: identical extern declarations are one function
      if (taken && taken.k === 'fn' && taken.extern && d.k === 'fn' && d.extern) {
        const sig = (f: FnDecl) => JSON.stringify([f.params.map((p) => p.type), f.ret ?? null], (k, v) => (k === 'span' ? undefined : v))
        if (taken.module && d.module && taken.module !== d.module) {
          throw new TinError(`'${d.name}' is bound to "${taken.module}" and again to "${d.module}"`, d.span, [
            'one Tin name comes from one module: re-export one of them under another name from a small .mjs file',
          ])
        }
        if (sig(taken) === sig(d)) {
          // a bound declaration says which module answers; an unbound one agrees with it
          if (d.module && !taken.module) this.fns.set(d.name, d)
          continue
        }
        throw new TinError(`'${d.name}' is declared again as an extern fn with a different signature`, d.span, ['every declaration of the same extern fn must have the same parameter and return types'])
      }
      // a program's own name (type Num = {...}, fn Str()) hides a standard-library variant of that name
      const libVariant = this.variants.get(d.name)
      if (!taken && libVariant?.decl.prelude && !d.prelude && !this.preludeVariants.has(d.name)) {
        this.preludeVariants.set(d.name, libVariant)
        this.variants.delete(d.name)
      }
      // a built-in type's name: in a type (fn f(t: Task), Task[]) the built-in would win over the program's own
      if (d.k === 'type' && !d.prelude && BUILTIN_TYPE_NAMES[d.name]) {
        throw new TinError(`'${d.name}' is a built-in type`, d.span, [`${BUILTIN_TYPE_NAMES[d.name]}: give yours another name`])
      }
      if (taken || this.variants.has(d.name)) {
        const where = taken?.prelude ? ' by the standard library' : ''
        const err = new TinError(`'${d.name}' is already defined${where}`, d.span)
        // where the other one is: the compiler turns this into file:line (it may be in another file)
        if (taken && !taken.prelude) (err as TinError & { other?: Span }).other = taken.span
        throw err
      }
      if (d.k === 'fn') this.fns.set(d.name, d)
      else if (d.k === 'trait') this.traits.set(d.name, d)
      else if (d.k === 'const') {
        const v = d.value
        const literal = v.k === 'int' || v.k === 'float' || v.k === 'duration' || v.k === 'frequency' || v.k === 'angle' || v.k === 'bool' || (v.k === 'str' && v.parts.every((p) => typeof p === 'string')) || (v.k === 'unary' && v.op === '-' && (v.e.k === 'int' || v.e.k === 'float'))
        if (!literal) throw new TinError('top-level `let` must be a literal constant (number, duration, frequency, angle, string, or bool)', v.span)
        this.consts.set(d.name, d)
      } else if (d.k === 'agent') this.agents.set(d.name, d)
      else {
        this.types.set(d.name, d)
        if (d.def.k === 'enum') {
          d.def.variants.forEach((v, index) => {
            const had = this.variants.get(v.name)
            // a program may reuse a library variant's name (its own Num, Failed, Str): its code gets
            // its variant, the library keeps its own, and a match goes by the value's type anyway
            if (had && had.decl.prelude && !d.prelude && !this.preludeVariants.has(v.name)) this.preludeVariants.set(v.name, had)
            else if (had || this.types.has(v.name) && v.name !== d.name) throw new TinError(`variant '${v.name}' is already defined`, v.span)
            this.variants.set(v.name, { decl: d, index })
          })
        }
      }
    }
  }

  /** Throw the first error in the source, carrying the others (`more`) in source order. */
  throwAll(): never {
    const all = [...this.errors].sort((a, b) => a.span.s - b.span.s)
    const first = all[0]
    ;(first as TinError & { more?: TinError[] }).more = all.slice(1, 30)
    throw first
  }

  /** Keep one error per source position; the first one found there wins. */
  record(e: TinError): void {
    if (!this.errors.some((x) => x.span.s === e.span.s)) this.errors.push(e)
  }
  /** Run one independent unit of checking; when collecting, record its error and go on. */
  attempt(f: () => void): void {
    if (!this.collecting) return f()
    try {
      f()
    } catch (e) {
      if (!(e instanceof TinError)) throw e
      this.record(e)
    }
  }

  run(): Program {
    // every independent declaration is checked, so one run reports every error it can
    this.collecting = true
    const program = this.runAll()
    this.collecting = false
    return program
  }

  runAll(): Program {
    const main = this.fns.get('main')
    this.collectGrants()
    for (const tr of this.traits.values()) this.attempt(() => this.checkTrait(tr))
    for (const d of this.fns.values()) if (d.bounds) this.attempt(() => this.checkBoundNames(d))
    for (const d of this.fns.values()) this.attempt(() => this.checkMethodHome(d))
    if (this.errors.length) this.throwAll()
    for (const d of this.fns.values()) {
      if (!d.prelude && d.tool && d.typeParams.length) throw new TinError('a tool fn cannot be generic: the model needs one concrete schema', d.span)
      if (d.extern && !this.action && !this.meta.imports?.length) throw new TinError('an `extern fn` needs somewhere to come from: add `import js "./module.mjs"` (its exports provide it), `import mcp "command"` (its tools do) or `import py "module" { extern fn ... }`', d.span)
      if (d.extern && d.typeParams.length) throw new TinError('an extern fn cannot be generic', d.span)
      if (d.prelude || d.typeParams.length) continue
      this.attempt(() => {
        const fn = this.instFn(d, [], d.span)
        if (d.tool) this.toolId(d)
        if (d === main) {
          fn.exportName = 'main'
          if (d.params.length) throw new TinError('`main` takes no parameters', d.span)
          if (d.ret && !(d.ret.k === 'name' && d.ret.name === 'void')) throw new TinError('`main` does not return a value', d.ret.span)
        }
      })
    }
    for (const a of this.agents.values()) if (!a.prelude) this.attempt(() => void this.agentGetter(a))
    this.tests.forEach((t, i) => {
      if (this.tests.findIndex((o) => o.name === t.name) !== i) throw new TinError(`there is already a test named "${t.name}"`, t.span)
      const fn = this.newFunc(`test:${i}`, [], VOID)
      this.testFns.push(fn)
      Object.assign(fn, { exportName: `test:${i}`, label: `test "${t.name}"`, span: t.span, user: true })
      ;(this.meta.tests ??= []).push({ name: t.name, export: fn.exportName!, ...(t.mode ? { [t.mode]: true } : {}) })
      this.queue.push(() => {
        const saved = this.ctx
        this.ctx = { fn, ns: t.ns, scopes: [new Map()], captures: [], ret: VOID, tenv: new Map(), prelude: false, loops: 0 }
        this.asserting++
        try {
          fn.body = discard(this.checkExpr(t.body, VOID))
        } finally {
          this.asserting--
          this.ctx = saved
        }
      })
    })
    if (this.libraryMode) for (const [name, d] of this.fns) if (!d.prelude && !d.extern && !d.typeParams.length && this.libraryOwn(d.span.s) && !name.startsWith('std:') && !name.split('.').some((p) => p.startsWith('__'))) this.exportFns.push(name)
    for (const name of this.exportFns) {
      const d = this.fns.get(name)
      if (d) this.attempt(() => void (this.instFn(d, [], d.span).exportName = name))
    }
    const routes = this.server ? serverRoutes(this, this.server) : undefined
    while (this.queue.length) this.attempt(this.queue.shift()!)
    if (routes) this.attempt(() => routes.finish())
    // a native build answers import py / import js with Tin code the build added (src/wasi-interop.ts): it checks every
    // extern before main runs, as tin run does before it starts a program, so main calls it first
    const ready = main && !this.errors.length ? this.fns.get('__tin_extern_check') : undefined
    if (ready && (ready as { runtime?: boolean }).runtime) {
      this.attempt(() => {
        const g = this.instFn(ready, [], ready.span)
        while (this.queue.length) this.attempt(this.queue.shift()!)
        const m = this.fnCache.get('main')!
        m.body = seq([{ k: 'call', fn: g, args: [], t: VOID }, m.body!])
      })
    }
    for (const d of [...this.fns.values()]) if (!d.prelude && d.bounds && !d.extern) this.attempt(() => this.checkAgainstBounds(d))
    if (this.errors.length) this.throwAll()
    // a file of tests (tin test) or of tool fns (tin mcp serves them) needs no main
    if (!main && !this.libraryMode && !this.server && !(this.serveMode && [...this.agents.values()].some((a) => !a.prelude)) && !(this.testMode && (this.tests.length || [...this.fns.values()].some((d) => d.tool && !d.prelude)))) {
      const agent = [...this.agents.values()].find((a) => !a.prelude)
      const hint = this.tests.length ? ['this file only has tests: run it with `tin test`'] : agent ? [`this file only has agents: \`tin deploy\` or \`tin serve\` it as is, or add  fn main() { print(${agent.name}("hi")) }  to run it`] : ['add one; it runs first:  fn main() { print("hi") }']
      throw new TinError('no `fn main()` found — every Tin program starts there', { s: 0, e: 0 }, hint)
    }
    // SHARE: every copy has been made (shareFn is the one place a count goes up), so a type with no share function never
    // has a second holder and its dropper need not ask
    for (const d of this.sharedDrops) if (!this.fnCache.has('share:' + d.type)) d.fn.body = d.plain
    const program: Program = { funcs: this.funcs, data: this.data, hosts: this.hosts, meta: this.meta, toolFns: this.toolFns, agentFns: this.agentFns, guardedSites: this.guardedSites, fnCaps: this.fnCaps, asks: this.asks, agentRefs: this.agentRefs }
    if (this.granted.length) program.grants = this.granted.map((g) => ({ owner: g.owner, text: clauseText(g.clause).slice('grants '.length) }))
    const caps = new Capabilities(program)
    caps.check()
    if (!this.testDispatch) caps.checkTestOnly()
    if (this.server) checkServer(program, caps, this.server)
    if (this.granted.length) this.checkGranted(program, caps)
    // model output may not reach outside code unapproved, in trusted code either (src/taint.ts)
    checkTaint(program)
    if (this.grantsRuntime) {
      this.hosts.add('grants_get')
      this.hosts.add('grants_set')
      // after every check: a granted fn's body moves to a function of its own, run with the fn's bit set
      for (const { fn, bit } of this.grantedBodies) {
        const inner = this.newFunc(fn.name + '$granted', fn.params, fn.ret)
        Object.assign(inner, { label: fn.label, span: fn.span, user: fn.user, locals: fn.locals, body: fn.body })
        fn.locals = [...fn.params]
        fn.body = grantedBody(fn, inner, bit)
      }
      followBits(program)
    }
    // after the checks, which hold for every agent tin serve would expose
    if (this.deployed) listedOnly(this.meta, this.server, this.serveMode)
    return program
  }

  err(msg: string, span: Span, notes: string[] = [], fix?: Fix): never {
    const all = [...notes]
    if (this.ctx?.note) all.push(this.ctx.note.length > 100 ? this.ctx.note.slice(0, 97) + '...' : this.ctx.note)
    const inPrelude = !!this.ctx?.prelude
    const e = new TinError(msg, span, all, inPrelude ? undefined : fix)
    ;(e as any).inPrelude = inPrelude
    throw e
  }
  /** The source text of a span, for building fixes. */
  text(span: Span): string {
    return this.src.slice(span.s, span.e)
  }
  wrapFix(span: Span, fn: string): Fix {
    return { span, text: `${fn}(${this.text(span)})`, label: `wrap it in ${fn}(...)` }
  }

  // ── types ──────────────────────────────────────────────────────────────
  resolveType(te: TypeExpr, env: Map<string, Type>): Type {
    if (te.k === 'array') return { k: 'array', elem: this.resolveType(te.elem, env) }
    if (te.k === 'fn') return { k: 'fn', params: te.params.map((p) => this.resolveType(p, env)), ret: this.resolveType(te.ret, env) }
    const prim: Record<string, Type> = { int: INT, float: FLOAT, bool: BOOL, char: CHAR, string: STR, void: VOID, Agent: AGENT, Duration: DURATION, Frequency: FREQUENCY, Angle: ANGLE, i64: I64 }
    if (te.name in prim) {
      if (te.args.length) this.err(`${te.name} takes no type arguments`, te.span)
      return prim[te.name]
    }
    if (te.name === 'Task') {
      if (te.args.length !== 1) this.err('Task takes one type argument: Task<int>', te.span)
      return { k: 'task', inner: this.resolveType(te.args[0], env) }
    }
    if (te.name === '()') return this.instType(this.tupleDecl(te.args.length), te.args.map((a) => this.resolveType(a, env)))
    const bound = env.get(te.name)
    if (bound) return bound
    const decl = this.inNs(this.types, te.name)
    if (!decl && te.name === 'Self') this.err('`Self` only means something inside a trait', te.span, ['in a method, write the type itself: `fn Point.show(p: Point): string`'])
    if (!decl && this.inNs(this.traits, te.name)) {
      this.err(`'${te.name}' is a trait, not a type`, te.span, [
        `take any type that satisfies it with a type parameter: \`fn f<T: ${te.name}>(x: T)\``,
        'Tin has no trait objects: every generic call is compiled for its concrete type',
      ])
    }
    // Array<int>, List<int>, Vec<int> (TS, Swift, Rust, Java): Tin writes int[]
    if (!decl && ['Array', 'List', 'Vec', 'Vector', 'ArrayList', 'Seq'].includes(te.name) && te.args.length === 1) {
      const inner = this.text(te.args[0].span)
      const elem = te.args[0].k === 'fn' ? `(${inner})` : inner
      this.err(`unknown type '${te.name}'`, te.span, [`an array of ${inner} is written \`${elem}[]\``], { span: te.span, text: `${elem}[]`, label: `use ${elem}[]` })
    }
    if (!decl) {
      const hint: Record<string, string> = { number: 'int or float', i32: 'int', i64: 'int', f64: 'float', f32: 'float', boolean: 'bool', str: 'string', String: 'string', Int: 'int', Float: 'float', Bool: 'bool' }
      const to = hint[te.name]
      const fix = to && !to.includes(' ') ? { span: te.span, text: to, label: `use ${to}` } : undefined
      const inModules = [...this.modules].map((m) => `${m}.${te.name}`).filter((q) => this.types.has(q))
      if (inModules.length) this.err(`unknown type '${te.name}'`, te.span, [`it is in a module: ${inModules.join(' or ')}`], inModules.length === 1 ? { span: te.span, text: inModules[0], label: `use ${inModules[0]}` } : undefined)
      // a typo of a known type (Strin, Optoin, a declared type), ignoring case
      const pool = [...Object.keys(prim), ...[...this.types.keys()].filter((n) => !n.includes('__') && !n.includes('.'))]
      const near = to ? undefined : nearestFolded(te.name, pool)
      // a built-in type (a closed list, and the checker holds the program to it): one edit away is enough
      const builtIn = near && Object.keys(prim).includes(near) && onlyAtOne(te.name.toLowerCase(), pool.map((n) => n.toLowerCase())) === near.toLowerCase()
      if (near) this.err(`unknown type '${te.name}' (did you mean ${near}?)`, te.span, [], builtIn ? { span: te.span, text: near, label: `use ${near}` } : sureFix(te.name, near, pool, te.span))
      this.err(`unknown type '${te.name}'${to ? ` (did you mean ${to}?)` : ''}`, te.span, to ? [] : ['the types are int, i64, float, bool, char, string, T[], Option<T>, Result<T, E>, Map<K, V>, Set<T> and the ones the program declares with `type`'], fix)
    }
    if (decl.typeParams.length !== te.args.length) {
      this.err(`${decl.name} takes ${decl.typeParams.length} type argument(s), found ${te.args.length}`, te.span, [decl.typeParams.length ? `it is declared as ${decl.name}<${decl.typeParams.join(', ')}>` : `write it without type arguments: ${decl.name}`])
    }
    return this.instType(decl, te.args.map((a) => this.resolveType(a, env)))
  }

  /** The struct behind tuples of `n` items: fields named 0, 1, ... */
  tupleDecl(n: number): TypeDecl {
    const key = `()${n}`
    let d = this.tupleDecls.get(key)
    if (!d) {
      const span = { s: 0, e: 0 }
      const tps = Array.from({ length: n }, (_, i) => `T${i}`)
      d = { k: 'type', name: key, typeParams: tps, def: { k: 'struct', fields: tps.map((p, i) => ({ name: String(i), type: { k: 'name', name: p, args: [], span }, span })) }, prelude: true, span }
      this.tupleDecls.set(key, d)
    }
    return d
  }

  instType(decl: TypeDecl & { def: { k: 'struct' } }, args: Type[]): StructType
  instType(decl: TypeDecl, args: Type[]): StructType | EnumType
  instType(decl: TypeDecl, args: Type[]): StructType | EnumType {
    const tuple = decl.name.startsWith('()')
    const name = tuple ? `(${args.map(typeStr).join(', ')})` : decl.name + (args.length ? `<${args.map(typeStr).join(', ')}>` : '')
    const cached = this.typeCache.get(name)
    if (cached) return cached
    const env = new Map(decl.typeParams.map((p, i) => [p, args[i]] as [string, Type]))
    const layout = (fields: FieldDecl[], start: number) => {
      let off = start
      // a type's fields are named where it is declared: mesh.Entry's Peer is mesh.Peer, wherever Entry is used
      const saved = this.typeNs
      this.typeNs = decl.ns ?? ''
      try {
        const out = fields.map((f) => {
          const type = this.resolveType(f.type, env)
          if (type.k === 'void') this.err('a field cannot be void', f.span)
          const field = { name: f.name, type, off, doc: f.doc }
          off += sizeOf(type)
          return field
        })
        return { fields: out, size: Math.max(off, 4) }
      } finally {
        this.typeNs = saved
      }
    }
    if (decl.def.k === 'struct') {
      const t: StructType = { k: 'struct', name, decl, args, fields: [], size: 0 }
      this.typeCache.set(name, t)
      // a resource's block starts with the count of its holders
      Object.assign(t, layout(decl.def.fields, decl.resource ? 4 : 0))
      return t
    }
    const t: EnumType = { k: 'enum', name, decl, args, variants: [] }
    this.typeCache.set(name, t)
    decl.def.variants.forEach((v, tag) => {
      t.variants.push({ name: v.name, tag, positional: v.positional, ...layout(v.fields, 4) })
    })
    return t
  }

  /** Does `te` mention a type parameter that has no binding yet? */
  unbound(te: TypeExpr, tps: string[], b: Map<string, Type>): boolean {
    if (te.k === 'array') return this.unbound(te.elem, tps, b)
    if (te.k === 'fn') return te.params.some((p) => this.unbound(p, tps, b)) || this.unbound(te.ret, tps, b)
    return (tps.includes(te.name) && !b.has(te.name)) || te.args.some((a) => this.unbound(a, tps, b))
  }

  /** Infer type parameters by matching a declared type against an actual one. */
  matchTE(te: TypeExpr, t: Type, tps: string[], b: Map<string, Type>): void {
    if (t.k === 'never') return
    if (te.k === 'array') {
      if (t.k === 'array') this.matchTE(te.elem, t.elem, tps, b)
    } else if (te.k === 'fn') {
      if (t.k === 'fn') {
        te.params.forEach((p, i) => t.params[i] && this.matchTE(p, t.params[i], tps, b))
        this.matchTE(te.ret, t.ret, tps, b)
      }
    } else if (tps.includes(te.name) && te.args.length === 0) {
      if (!b.has(te.name) && t.k !== 'void') b.set(te.name, t)
    } else if (te.name === 'Task' && t.k === 'task') {
      this.matchTE(te.args[0], t.inner, tps, b)
    } else if ((t.k === 'struct' || t.k === 'enum') && (t.decl.name === te.name || (te.name === '()' && t.decl.name === `()${te.args.length}`))) {
      te.args.forEach((a, i) => this.matchTE(a, t.args[i], tps, b))
    }
  }

  /** Describe a type for the runtime so it can convert values to and from JSON. */
  typeId(t: Type, span: Span): number {
    const key = typeStr(t)
    const cached = this.typeIds.get(key)
    if (cached !== undefined) return cached
    const id = this.meta.types.length
    this.typeIds.set(key, id)
    const types = this.meta.types
    const fields = (fs: { name: string; off: number; type: Type; doc?: string }[]) =>
      fs.map((f) => ({ name: f.name, off: f.off, type: this.typeId(f.type, span), doc: f.doc }))
    switch (t.k) {
      case 'i64':
      case 'int':
      case 'float':
      case 'bool':
      case 'char':
      case 'string':
      case 'void':
      case 'duration':
      case 'frequency':
      case 'angle':
        types.push({ k: t.k })
        break
      case 'array':
        types.push({ k: 'void' })
        types[id] = { k: 'array', elem: this.typeId(t.elem, span) }
        break
      case 'struct': {
        // a resource has identity: a copy across the boundary would be another thing with the same fields
        if (isResource(t)) {
          if (t.decl.prelude && t.decl.name === 'Robot') this.err(`a robot (${typeStr(t)}) cannot cross the agent boundary: a model would get a copy`, span, [`lend it for one question: \`arm.ask(Agent, goal)\`, or list \`${typeStr(t.args[0])}.verbs\` in the agent's tools`])
          this.err(`a ${typeStr(t)} is a resource, which cannot cross the agent boundary — tool parameters, tool results and typed agent replies must be plain data`, span)
        }
        // a robot's model is no data: what a model would send for it is an empty object, and nothing it could mean
        const model = this.robotMarker(t)
        if (model) this.err(`${model.decl.name} names a robot model, not data a model can send`, span, [`lend the robot for one question: \`arm.ask(Agent, goal)\`, or list \`${model.decl.name}.verbs\` in the agent's tools`])
        types.push({ k: 'void' })
        types[id] = { k: 'struct', name: t.name, size: t.size, doc: t.decl.doc, fields: fields(t.fields), ...(isMap(t) ? { std: 'map' as const } : isSet(t) ? { std: 'set' as const } : {}) }
        break
      }
      case 'enum':
        types.push({ k: 'void' })
        types[id] = {
          k: 'enum', name: t.name, base: t.decl.name, doc: t.decl.doc,
          variants: t.variants.map((v) => ({ name: v.name, tag: v.tag, size: v.size, positional: v.positional, fields: fields(v.fields) })),
        }
        break
      default:
        this.err(`a ${typeStr(t)} cannot cross the agent boundary — tool parameters, tool results and typed agent replies must be plain data`, span)
    }
    return id
  }

  // ── static data ────────────────────────────────────────────────────────
  blob(key: string, make: () => DataBlob): number {
    let id = this.dataCache.get(key)
    if (id === undefined) {
      id = this.data.length
      this.data.push(make())
      this.dataCache.set(key, id)
    }
    return id
  }
  /** a path relative to the main file's directory (the same bytes in meta however tin was invoked) */
  fromMain(path: string): string {
    const main = this.absPath(this.mainFile)
    const m = main.includes('/') ? main.slice(0, main.lastIndexOf('/')) : '.'
    const p = this.absPath(path)
    return m !== '.' && p.startsWith(m + '/') ? p.slice(m.length + 1) : path
  }
  /** an embedded file, for tin caps: its path as written, size and SHA-256 */
  embedded(path: string, size: number, sha256: string): void {
    const list = (this.meta.embeds ??= [])
    if (sha256 && !list.some((x) => x.path === path)) list.push({ path, size, sha256 })
  }
  str(s: string): IR {
    const id = this.blob('s:' + s, () => {
      const utf8 = Array.from(new TextEncoder().encode(s))
      return { bytes: [...i32le(utf8.length), ...utf8], relocs: [] }
    })
    return { k: 'data', id, t: STR }
  }

  // ── functions ──────────────────────────────────────────────────────────
  newFunc(name: string, params: Type[], ret: Type): IRFunc {
    const fn: IRFunc = { name, params, ret, locals: [...params], body: null, index: -1, slot: -1 }
    this.funcs.push(fn)
    return fn
  }

  instFn(decl: FnDecl, targs: Type[], span: Span): IRFunc {
    const shadowed = decl.prelude && this.fns.get('std:' + decl.name) === decl
    const key = (shadowed ? 'std:' : '') + decl.name + (targs.length ? `<${targs.map(typeStr).join(', ')}>` : '')
    const cached = this.fnCache.get(key)
    if (cached) {
      if (cached.ret === undefined) this.err(`'${decl.name}' is recursive, so it needs an explicit return type`, span, [`its type is not known until its body is checked, and the body calls ${decl.name}: write the return type after the parameters, \`fn ${decl.name}(...): T\``])
      return cached
    }
    const deepest = Math.max(0, ...targs.map(typeDepth))
    if (deepest > MAX_TYPE_DEPTH) {
      this.err(`'${decl.name}' calls itself with an ever-growing type (${typeStr(targs[targs.findIndex((t) => typeDepth(t) === deepest)]).slice(0, 60)}...)`, span, [
        'generics are compiled once per type, so recursion that wraps its own type parameter never ends',
        'call it with the same type it received, or use an enum to hold the nesting',
      ])
    }
    if (decl.bounds) this.checkBounds(decl, targs, span)
    const env = new Map(decl.typeParams.map((p, i) => [p, targs[i]] as [string, Type]))
    const saved = this.ctx
    const checking = targs.some((t) => t.k === 'struct' && t.opaque)
    this.ctx = { fn: null as any, ns: decl.ns, scopes: [], captures: [], tenv: env, prelude: decl.prelude, lib: this.isLibraryDecl(decl), loops: 0, note: checking ? `while checking ${decl.name} against its bounds` : targs.length ? `while compiling ${key}` : undefined }
    let fn: IRFunc
    try {
      const params = decl.params.map((p) => this.resolveType(p.type, env))
      // main's value, when its body is an expression with one (fn main() => A.talk(...)), is dropped: a program's entry
      // returns nothing, here as in a WASI or native build
      const ret = decl.ret ? this.resolveType(decl.ret, env) : decl.arrow && !(key === 'main' && !decl.prelude) ? undefined : VOID
      fn = this.newFunc(key, params, ret as Type)
      Object.assign(fn, { label: decl.name, span: decl.span, tool: decl.tool, guarded: decl.guarded, user: !decl.prelude, ...((decl as { runtime?: boolean }).runtime ? { runtime: true } : {}) })
      const g = this.grantedFns.get(decl)
      if (g) (this.grantedRoots.get(g) ?? this.grantedRoots.set(g, []).get(g)!).push(fn)
      this.fnCache.set(key, fn)
    } finally {
      this.ctx = saved
    }
    const check = () => this.checkFnBody(fn, decl, env, key)
    if (fn.ret !== undefined) this.queue.push(check)
    else if (!this.collecting || decl.prelude) check()
    else {
      // its return type comes from its body: if the body fails, callers see \`never\` and say nothing more
      try {
        check()
      } catch (e) {
        if (!(e instanceof TinError)) throw e
        this.record(e)
        if (fn.ret === undefined) fn.ret = NEVER
      }
    }
    return fn
  }

  /** An `extern fn`: pack the arguments into a record and hand them to the host. */
  externBody(fn: IRFunc, decl: FnDecl): void {
    const saved = this.ctx
    this.ctx = { fn, scopes: [new Map()], captures: [], ret: fn.ret, tenv: new Map(), prelude: true, loops: 0 }
    try {
      let off = 0
      const fields = decl.params.map((p, i) => {
        const field = { name: p.name, off, type: this.typeId(fn.params[i], p.span), t: fn.params[i] }
        off += sizeOf(fn.params[i])
        return field
      })
      const size = Math.max(off, 4)
      const args = this.meta.types.length
      this.meta.types.push({ k: 'struct', name: `${decl.name}$args`, size, fields: fields.map(({ name, off, type }) => ({ name, off, type })) })
      const id = (this.meta.externs ??= []).length
      this.meta.externs.push({ name: decl.name, args, ret: fn.ret.k === 'void' ? -1 : this.typeId(fn.ret, decl.span), ...(decl.module ? { module: decl.module } : {}) })
      // answered by Tin code the build added (import mcp without JavaScript, src/wasi-mcp.ts): its body is that call
      const own = this.fns.get(`__tin_extern_${decl.name}`)
      if (own && (own as { runtime?: boolean }).runtime) {
        fn.body = { k: 'call', fn: this.instFn(own, [], decl.span), args: fn.params.map((t, i) => local(i, t)), t: fn.ret }
        return
      }
      const [setP, p] = this.temp({ k: 'alloc', size: int(size), t: INT })
      const stores = fields.map((f, i) => store(p, f.off, local(i, f.t)))
      // the host answers with a pointer to a box holding the result
      const reply = this.host(this.action ? 'extern_call' : 'js_call', [int(id), p])
      fn.body = fn.ret.k === 'void' ? seq([setP, ...stores, discard(reply)]) : seq([setP, ...stores, load(reply, 0, fn.ret)], fn.ret)
    } finally {
      this.ctx = saved
    }
  }

  /** In agent-written code every call and loop pass spends fuel, so it cannot run forever. */
  fuelled(body: IR): IR {
    return this.action ? seq([this.host('fuel', []), body], body.t) : body
  }

  checkFnBody(fn: IRFunc, decl: FnDecl, env: Map<string, Type>, key: string): void {
    if (decl.extern) return this.externBody(fn, decl)
    const saved = this.ctx
    this.ctx = {
      fn, ns: decl.ns, scopes: [new Map()], captures: [], ret: fn.ret, tenv: env, prelude: decl.prelude, lib: this.isLibraryDecl(decl), loops: 0, raw: decl.prelude && (decl.name.startsWith('__copy') || decl.name.startsWith('__drop') || decl.name.startsWith('__raw')),
      note: env.size && [...env.values()].some((t) => t.k === 'struct' && t.opaque) ? `while checking ${decl.name} against its bounds` : decl.typeParams.length ? `while compiling ${key}` : undefined,
    }
    try {
      decl.params.forEach((p, i) => {
        if (p.inout && !isAggregate(fn.params[i])) this.err(`only arrays and structs can be \`inout\`; return the new ${typeStr(fn.params[i])} instead`, p.span, [`the value is copied into the call: drop inout and return the new value, \`fn ${decl.name}(${p.name}: ${typeStr(fn.params[i])}): ${typeStr(fn.params[i])}\`, then assign at the call: \`${p.name} = ${decl.name}(${p.name})\``])
        if (p.inout && decl.tool) this.err('a tool fn cannot take `inout` parameters: the model passes plain data', p.span)
        if (p.default) this.checkDefault(decl, p, i, fn.params[i])
        this.ctx.scopes[0].set(p.name, { name: p.name, type: fn.params[i], local: i, mutable: false, inplace: !!p.inout, inout: !!p.inout })
      })
      let body = this.checkExpr(decl.body, fn.ret)
      if (decl.body.k !== 'block') body = this.ownResult(decl.body, body)
      if (fn.ret === undefined) fn.ret = body.t.k === 'never' ? VOID : body.t
      if (fn.ret.k === 'void') body = discard(body)
      else if (body.t.k === 'void') {
        // `return x` and then more statements: the value is the return's, and what follows never runs
        const dead = deadAfterReturn(decl.body)
        if (dead) this.err('the code after `return` never runs', dead.shown, [`'${decl.name}' returns at that \`return\`: remove what follows it, or move it before`], { span: dead.cut, text: '', label: 'remove the code after return' })
        else this.err(`'${decl.name}' must return ${typeStr(fn.ret)}, but its body ends without a value`, decl.span, ['the last expression of a block is its value; or use `return`'])
      } else body = this.coerceWhy(body, fn.ret, tailSpan(decl.body), decl.ret ? `${decl.name} is declared to return ${typeStr(fn.ret)}` : undefined)
      fn.body = this.fuelled(body)
      const g = this.grantedFns.get(decl)
      if (g?.bit !== undefined) this.grantedBodies.push({ fn, bit: g.bit })
    } finally {
      this.ctx = saved
    }
  }

  /** What each granted fn, and each granted agent's tools, can reach is within its grants (by category). */
  checkGranted(program: Program, caps: Capabilities): void {
    const entries: Parameters<typeof checkGrants>[2] = []
    for (const g of this.granted) {
      if (g.owner.startsWith('agent ')) {
        const name = g.owner.slice(6)
        const metas = this.meta.agents.filter((m) => m.name === name)
        // its tools, and the agents among them (with all their tools): everything it can hand its model
        const roots = metas.flatMap((m) => m.tools.flatMap((t) => ('tool' in t ? [program.toolFns[t.tool]] : [program.agentFns.get(t.agent)!]))).filter((f) => f)
        entries.push({ granted: g, roots, span: g.clause.span, subAgents: metas.some((m) => m.tools.some((t) => 'agent' in t)) })
      } else entries.push({ granted: g, roots: this.grantedRoots.get(g) ?? [], span: g.clause.span })
    }
    checkGrants(program, caps, entries)
  }

  /** Every `grants [...]` on a fn or an agent: checked for what it names, and given its bit (src/grants.ts). */
  collectGrants(): void {
    for (const d of this.fns.values()) {
      if (!d.grants || d.prelude) continue
      const owner = `${d.tool ? (d.guarded ? 'guarded tool' : 'tool') : 'fn'} ${d.name}`
      validateClause(d.grants, owner)
      if (d.typeParams.length && d.grants.items.some((i) => i.args || i.arg !== undefined)) throw new TinError(`generic fn ${d.name} cannot name paths, hosts or commands in its grants`, d.grants.span, ['put them on the fns that call it with a concrete type'])
      const g: Granted = { clause: d.grants, owner }
      this.granted.push(g)
      this.grantedFns.set(d, g)
    }
    for (const a of this.agents.values()) {
      if (!a.grants || a.prelude) continue
      validateClause(a.grants, `agent ${a.name}`)
      if (a.voice && a.grants.items.some((i) => i.args || i.arg !== undefined)) throw new TinError(`a voice agent's grants name whole capabilities: ${a.name}'s tools run in the voice session, where paths and hosts are not followed yet`, a.grants.span, ['put the paths and hosts on its tool fns: `tool fn look(...) grants [fs.read("notes/")] => ...`'])
      const g: Granted = { clause: a.grants, owner: `agent ${a.name}` }
      this.granted.push(g)
      this.grantedAgents.set(a.name, g)
    }
    // main's grants are the whole program's: a native build asks the OS to hold it to them as well (src/native/abi.c)
    const main = this.fns.get('main')
    if (main?.grants && !main.prelude) this.meta.ceiling = main.grants.items.map((g) => [g.name, ...(grantArgs(g) ?? [])])
    assignBits(this.granted)
    this.grantsRuntime = this.granted.some((g) => g.bit !== undefined)
  }

  /**
   * An argument borrowed alongside an inout one must not alias it: the callee would see it
   * change mid-call. Numbers, bools, strings and units are read before the call, so
   * `f(&xs, xs.len)` and `f(&xs, xs[0])` are fine; an array or struct is not.
   */
  checkOverlap(decl: FnDecl, args: Arg[], irs: IR[]): void {
    if (!decl.params.some((p) => p.inout)) return
    const exprOf = (a: Arg) => (isIR(a) ? this.origin.get(a) : a)
    const roots = args.map((a) => {
      const ex = exprOf(a)
      return ex ? this.rootVar(ex) : undefined
    })
    decl.params.forEach((p, i) => {
      if (!p.inout || !roots[i]) return
      roots.forEach((r, j) => {
        if (j === i || r !== roots[i] || decl.params[j]?.inout || !isAggregate(irs[j].t)) return
        const ex = exprOf(args[j])!
        const copy = `${r!.name}Before`
        this.err(`'${r!.name}' is passed \`inout\` and also as another argument; the function would see it change mid-call`, ex.span, [`copy it first: \`let ${copy} = ${this.text(ex.span)}\` and pass that`], this.hoistFix(ex.span, copy))
      })
    })
  }

  /** `let name = <the argument>` on a line of its own before the statement, and the argument replaced by name: only where
   *  the statement starts its line and the call is not in a loop header, a lambda or a block that the line opens, so the
   *  copy is made exactly when the argument was read */
  hoistFix(span: Span, name: string): Fix | undefined {
    const ls = this.src.lastIndexOf('\n', span.s - 1) + 1
    let cs = ls
    while (this.src[cs] === ' ' || this.src[cs] === '\t') cs++
    const before = this.src.slice(cs, span.s)
    const word = /^[A-Za-z_]\w*/.exec(before)?.[0]
    if (!word || word === 'while' || word === 'for' || !before.includes('(') || before.includes('=>') || before.includes('{')) return undefined
    return { span: { s: cs, e: span.e }, text: `let ${name} = ${this.text(span)}\n${this.src.slice(ls, cs)}${before}${name}`, label: `copy it into ${name} first` }
  }

  /** Whether the code being checked is the standard library's: the prelude, a generated runtime, or a \`std/...\` module. */
  libraryCode(): boolean {
    for (let c: Ctx | undefined = this.ctx; c; c = c.parent) if (c.prelude || c.lib) return true
    return false
  }

  /**
   * A function by name; standard-library code sees the standard library's own when a program shadows it, and never calls
   * a program's own function by its plain name: a program's \`fn __host_fs_remove\`, \`fn exit\` or \`fn http\` must not
   * silently answer the library's calls. The exceptions are the calls generated code is made of: a tool from
   * __tin_tc<i>, a route, a ws handler.
   */
  fnNamed(name: string): FnDecl | undefined {
    // the agent runtime for hosts without JS calls each tool from __tin_tc<i> (src/wasi-agents.ts): there the name is the
    // program's tool, even one that reuses a standard-library name (\`tool fn remove\`)
    if (this.ctx?.prelude && /^__tin_tc\d+$/.test(this.ctx.fn.name)) {
      const mine = this.inNs(this.fns, name)
      if (mine?.tool && !mine.prelude) return mine
    }
    const library = this.libraryCode()
    const std = library ? this.fns.get('std:' + name) : undefined
    if (std) return std
    const found = this.inNs(this.fns, name)
    if (library && found && !found.prelude && !name.includes('.') && !this.isLibrary(found.span.s) && !GENERATED_CALLS.test(name)) return undefined
    // (nor does it ask a program's \`fn A.turns\` where it means the agent's own: src/wasi-endpoints.ts)
    if (library && found && !found.prelude && !this.isLibrary(found.span.s) && name.includes('.') && this.agents.has(name.slice(0, name.lastIndexOf('.')))) return undefined
    return found
  }

  /** A std module's function, or the test dispatcher's generated main (it calls args() and parseInt()). */
  isLibraryDecl(d: FnDecl): boolean {
    return !d.prelude && (!!(d as { lib?: boolean }).lib || this.isLibrary(d.span.s))
  }

  /** Whether the declaration at this offset is from a \`std/...\` module. */
  isLibrary(at: number): boolean {
    return this.libRanges.some((r) => at >= r.start && at <= r.end)
  }

  /** The module whose code is being checked, if it was imported \`as\` one. */
  /** While a type's fields are laid out: the namespace it was declared in ('' = none), whatever code is being checked. */
  typeNs: string | undefined
  ns(): string | undefined {
    if (this.typeNs !== undefined) return this.typeNs || undefined
    for (let c: Ctx | undefined = this.ctx; c; c = c.parent) if (c.ns) return c.ns
    return undefined
  }

  /** Look a top-level name up: inside a module, its own \`ns.name\` first. */
  inNs<T>(map: Map<string, T>, name: string): T | undefined {
    const ns = this.ns()
    return (ns ? map.get(`${ns}.${name}`) : undefined) ?? map.get(name)
  }

  /** A declaration from a file imported \`as ns\` is named \`ns.name\` (a method on one of its types, \`ns.Type.m\`). */
  qualify(d: FnDecl | TypeDecl | ConstDecl | AgentDecl | TraitDecl, decls: Decl[]) {
    const ns = d.ns!
    this.modules.add(ns)
    const dot = d.name.indexOf('.')
    if (d.k === 'fn' && dot > 0) {
      const recv = d.name.slice(0, dot)
      const own = decls.some((o) => (o.k === 'type' || o.k === 'agent' || o.k === 'robot' || o.k === 'trait' || o.k === 'const') && o.ns === ns && (o.name === recv || o.name === `${ns}.${recv}`))
      if (own) d.name = `${ns}.${d.name}`
      return
    }
    d.name = `${ns}.${d.name}`
  }

  // ── traits ─────────────────────────────────────────────────────────────
  /** A trait's methods each take `Self` first, and mention no type it doesn't know. */
  checkTrait(tr: TraitDecl): void {
    const seen = new Set<string>()
    for (const m of tr.methods) {
      if (seen.has(m.name)) this.err(`trait ${tr.name} lists '${m.name}' twice`, m.span)
      seen.add(m.name)
      const first = m.params[0]
      if (!first || first.type.k !== 'name' || first.type.name !== 'Self') {
        this.err(`a trait method takes the value first, typed \`Self\`: \`fn ${m.name}(x: Self${m.params.length ? ', ...' : ''})\``, first?.span ?? m.span)
      }
    }
  }

  /**
   * Check a bounded generic once, where it is written: each type parameter becomes an opaque type
   * that has only its bounds' methods, so \`x.nope()\` is an error in the definition, not in a
   * caller's build. The check runs on a snapshot of the checker's state and leaves no code behind.
   */
  checkAgainstBounds(d: FnDecl): void {
    const saved = this.snapshot()
    try {
      const targs = d.typeParams.map((p) => this.opaque(p, d))
      this.instFn(d, targs, d.span)
      while (this.queue.length) this.queue.shift()!()
    } finally {
      this.restore(saved)
    }
  }

  /** A type standing for the parameter \`p\` of \`d\`: no fields, and the methods of its bounds. */
  opaque(p: string, d: FnDecl): StructType {
    const span = d.span
    const decl = { k: 'type', name: p, typeParams: [], def: { k: 'struct', fields: [] }, prelude: false, span } satisfies TypeDecl
    this.types.set(p, decl)
    this.typeCache.delete(p)
    const t = this.instType(decl, [])
    const bounds = d.bounds?.[p] ?? []
    t.opaque = { fn: d.name, bounds: bounds.map((b) => b.name) }
    const self = (te: TypeExpr): TypeExpr =>
      te.k === 'array' ? { ...te, elem: self(te.elem) } : te.k === 'fn' ? { ...te, params: te.params.map(self), ret: self(te.ret) } : { ...te, name: te.name === 'Self' ? p : te.name, args: te.args.map(self) }
    for (const b of bounds) {
      const tr = this.inNs(this.traits, b.name)
      for (const m of tr?.methods ?? []) {
        const ret = m.ret ? self(m.ret) : undefined
        // a body that type-checks for any return type: it is never run
        const body: Expr = { k: 'call', callee: { k: 'ident', name: 'lib::panic', span }, args: [{ k: 'str', parts: [''], span }], span }
        this.fns.set(`${p}.${m.name}`, { k: 'fn', name: `${p}.${m.name}`, typeParams: [], params: m.params.map((q) => ({ ...q, type: self(q.type) })), ret, body, arrow: true, tool: false, guarded: false, prelude: false, span })
      }
    }
    return t
  }

  snapshot(): Record<string, unknown> {
    const out: Record<string, unknown> = {}
    for (const [k, v] of Object.entries(this)) {
      if (k === 'ctx' || k === 'origin' || k === 'freshIR' || k === 'src' || k === 'errors' || k === 'collecting') continue
      if (v instanceof Map) out[k] = new Map(v)
      else if (v instanceof Set) out[k] = new Set(v)
      else if (Array.isArray(v)) out[k] = v.slice()
      else if (k === 'meta') out[k] = Object.fromEntries(Object.entries(v as object).map(([mk, mv]) => [mk, Array.isArray(mv) ? mv.slice() : mv]))
      else out[k] = v
    }
    return out
  }
  restore(s: Record<string, unknown>): void {
    Object.assign(this, s)
  }

  /** Every name after `T:` is a trait. */
  checkBoundNames(d: FnDecl): void {
    for (const [p, bs] of Object.entries(d.bounds!)) {
      if (!d.typeParams.includes(p)) this.err(`'${p}' is not a type parameter of ${d.name}`, bs[0].span)
      for (const b of bs) {
        if (this.inNs(this.traits, b.name)) continue
        if (this.inNs(this.types, b.name) || ['int', 'float', 'string', 'bool', 'char', 'i64'].includes(b.name)) {
          this.err(`'${b.name}' is a type, not a trait`, b.span, [`a bound names a trait: declare one with \`trait Name { fn m(x: Self): ... }\`, or take ${b.name} itself as the parameter type`])
        }
        const dist = (t: string) => editDistance(t.toLowerCase(), b.name.toLowerCase())
        const near = [...this.traits.keys()].filter((t) => dist(t) <= 2).sort((x, y) => dist(x) - dist(y))
        this.err(`unknown trait '${b.name}'`, b.span, near.length ? [`did you mean ${near[0]}?`] : ['declare it: `trait ' + b.name + ' { fn m(x: Self): ... }`'], near.length ? sureFix(b.name, near[0], [...this.traits.keys()], b.span) : undefined)
      }
    }
  }

  /** Each bounded type parameter of `decl`, given `targs`, satisfies its traits. */
  checkBounds(decl: FnDecl, targs: Type[], span: Span, only?: string): void {
    decl.typeParams.forEach((p, i) => {
      if (only && p !== only) return
      for (const b of decl.bounds?.[p] ?? []) {
        const tr = this.inNs(this.traits, b.name)
        if (!tr || !targs[i]) continue
        this.satisfy(targs[i], tr, span, `${decl.name}<${p}: ${b.name}>`)
      }
    })
  }

  /**
   * Does `t` satisfy `tr`? It must have each method, named \`${t}.${m}\`, taking and returning
   * the trait's types with `Self` = `t`. A missing method is an error whose fix writes a stub.
   */
  satisfy(t: Type, tr: TraitDecl, span: Span, why: string): void {
    const key = `${typeStr(t)}:${tr.name}`
    if (this.satisfied.has(key)) return
    if (t.k === 'struct' && t.opaque) {
      if (t.opaque.bounds.includes(tr.name)) return
      const fix = this.boundFix(t, tr.name)
      this.err(`${typeStr(t)} is not known to satisfy ${tr.name}`, span, [
        `${why} needs it, but ${t.opaque.fn} only says \`${typeStr(t)}${t.opaque.bounds.length ? ': ' + t.opaque.bounds.join(' + ') : ''}\``,
        `add the bound: \`${typeStr(t)}: ${[...t.opaque.bounds, tr.name].join(' + ')}\``,
      ], fix)
    }
    // every type has a derived show; every comparable type a derived equals (a method replaces it)
    const std = tr.prelude
    if (std && tr.name === 'Show' && t.k !== 'void') return void this.satisfied.add(key)
    if (std && tr.name === 'Eq' && !this.incomparable(t)) return void this.satisfied.add(key)
    const self = new Map<string, Type>([['Self', t]])
    const recv = receiverName(t)
    const missing: string[] = []
    const wrong: string[] = []
    for (const m of tr.methods) {
      const want = m.params.map((p) => this.resolveType(p.type, self))
      const wantRet = m.ret ? this.resolveType(m.ret, self) : VOID
      const sig = `fn ${recv}.${m.name}(${m.params.map((p, i) => `${p.name}: ${p.inout ? 'inout ' : ''}${typeStr(want[i])}`).join(', ')})${wantRet.k === 'void' ? '' : ': ' + typeStr(wantRet)}`
      const fd = this.fnNamed(`${recv}.${m.name}`)
      if (!fd) {
        missing.push(sig)
        continue
      }
      let ok = fd.params.length === m.params.length && fd.params.every((p, i) => !!p.inout === !!m.params[i].inout)
      if (ok) {
        const b = new Map<string, Type>()
        fd.params.forEach((p, i) => this.matchTE(p.type, want[i], fd.typeParams, b))
        ok = fd.typeParams.every((q) => b.has(q))
        if (ok) {
          const inst = this.instFn(fd, fd.typeParams.map((q) => b.get(q)!), fd.span)
          ok = inst.params.every((pt, i) => same(pt, want[i])) && inst.ret !== undefined && (same(inst.ret, wantRet) || (inst.ret.k === 'never'))
        }
      }
      if (!ok) wrong.push(`${fd.name} must be \`${sig}\``)
    }
    if (!missing.length && !wrong.length) {
      this.satisfied.add(key)
      return
    }
    const ts = typeStr(t)
    if (missing.length) {
      const names = tr.methods.filter((m) => missing.some((s) => s.includes(`.${m.name}(`))).map((m) => `'${m.name}'`).join(', ')
      const stubs = missing.map((sig) => `${sig} {\n  panic("${sig.slice(3, sig.indexOf('('))} is not written yet")\n}`).join('\n\n')
      const end = this.src.length
      this.err(`${ts} does not satisfy ${tr.name}: it has no method ${names}`, span, [
        `${why} needs it; a type satisfies a trait by having its methods:`,
        ...missing.map((s) => `  ${s}`),
      ], this.src ? { span: { s: end, e: end }, text: `${this.src.endsWith('\n') ? '' : '\n'}\n${stubs}\n`, label: `add ${missing.length === 1 ? 'the method' : 'the methods'}` } : undefined)
    }
    this.err(`${ts} does not satisfy ${tr.name}: a method has the wrong signature`, span, [`${why} needs it`, ...wrong])
  }

  /** The fix that adds \`trait\` to the bounds of the opaque type's parameter in its function. */
  boundFix(t: StructType, trait: string): Fix | undefined {
    const d = this.fns.get(t.opaque!.fn)
    if (!d || !this.src) return undefined
    const p = t.decl.name
    const bs = d.bounds?.[p]
    if (bs?.length) {
      const last = bs[bs.length - 1].span
      if (this.src.slice(last.s, last.e) !== bs[bs.length - 1].name) return undefined
      return { span: { s: last.e, e: last.e }, text: ` + ${trait}`, label: `add the bound ${p}: ${trait}` }
    }
    // \`fn g<A: X, T>\`: find T in the header's <...>
    const head = this.src.slice(d.span.s, d.span.e + 200)
    const lt = head.indexOf('<')
    if (lt < 0) return undefined
    const m = new RegExp(`[<,\\s]${p}(?=\\s*[,>])`).exec(head.slice(lt))
    if (!m) return undefined
    const at = d.span.s + lt + m.index + m[0].length
    return { span: { s: at, e: at }, text: `: ${trait}`, label: `add the bound ${p}: ${trait}` }
  }

  /** The serve prelude's Response type (not a program's own type of that name). */
  isResponse(t: Type): boolean {
    return t.k === 'struct' && t.decl.prelude && t.decl.name === 'Response' && !this.ctx?.prelude
  }

  prelude(name: string, targs: Type[] = []): IRFunc {
    const d = this.fns.get('std:' + name) ?? this.fns.get(name)
    if (!d) throw new Error(`internal: missing standard library function ${name}`)
    return this.instFn(d, targs, d.span)
  }

  host(name: string, args: IR[], t?: Type): IR {
    this.hosts.add(name)
    const toType: Record<HostType, Type> = { int: INT, float: FLOAT, bool: BOOL, string: STR, void: VOID, agent: AGENT, duration: DURATION }
    return { k: 'host', name, args, t: t ?? toType[HOST[name].ret] }
  }

  // ── scopes ─────────────────────────────────────────────────────────────
  newLocal(t: Type): number {
    this.ctx.fn.locals.push(t)
    return this.ctx.fn.locals.length - 1
  }
  /** Is \`e\` noted in \`notes\`, for the function being checked? */
  noted(notes: WeakMap<IRFunc, WeakSet<Expr>>, e: Expr): boolean {
    return !!notes.get(this.ctx.fn)?.has(e)
  }
  note(notes: WeakMap<IRFunc, WeakSet<Expr>>, e: Expr, yes: boolean): void {
    let here = notes.get(this.ctx.fn)
    if (!yes) here?.delete(e)
    else {
      if (!here) notes.set(this.ctx.fn, (here = new WeakSet()))
      here.add(e)
    }
  }
  /** Evaluate `ir` once into a fresh local; returns [the assignment, a read of the local]. */
  temp(ir: IR): [IR, IR] {
    const id = this.newLocal(ir.t)
    return [set(id, ir), local(id, ir.t)]
  }
  declare(name: string, type: Type, mutable: boolean): Var {
    const v: Var = { name, type, local: this.newLocal(type), mutable, inplace: mutable, owned: mutable }
    if (name !== '_') this.ctx.scopes[this.ctx.scopes.length - 1].set(name, v)
    return v
  }
  scoped<T>(f: () => T): T {
    this.ctx.scopes.push(new Map())
    try {
      return f()
    } finally {
      this.ctx.scopes.pop()
    }
  }
  lookup(name: string, span: Span, ctx: Ctx = this.ctx): Var | undefined {
    for (let i = ctx.scopes.length - 1; i >= 0; i--) {
      const v = ctx.scopes[i].get(name)
      if (v) return v
    }
    if (!ctx.parent) return undefined
    const outer = this.lookup(name, span, ctx.parent)
    if (!outer) return undefined
    if (outer.inout) this.err(`closures capture by value, and '${name}' is an \`inout\` parameter`, span, [`copy it first: \`let ${name}Now = ${name}\``])
    if (outer.mutable && !ctx.copiesVars) {
      this.err(`closures capture by value, and '${name}' is a \`var\``, span, [`to read it, copy it first: \`let ${name}Now = ${name}\`; to change it, give the closure a parameter and assign what it returns: \`let f = (v: ${typeStr(outer.type)}) => ...\` then \`${name} = f(${name})\``])
    }
    ctx.fn.locals.push(outer.type)
    const v: Var = { name, type: outer.type, local: ctx.fn.locals.length - 1, mutable: false }
    ctx.captures.push({ outer, local: v.local })
    ctx.scopes[0].set(name, v)
    return v
  }

  assertion(fd: FnDecl, name: string, e: Extract<Expr, { k: 'call' }>, hint?: Type): IR {
    // assert(cond) without a message: the message is the condition's own source text
    if (name === 'assert' && e.args.length === 1) {
      const msg: Expr = { k: 'str', parts: [this.text(e.args[0].span)], span: e.args[0].span }
      return this.callFn(fd, [e.args[0], msg], hint, e.span)
    }
    // assertEq(a, b): the failure names the call, so a test with several asserts says which one failed
    if (name === 'assertEq' && e.args.length === 2 && this.fns.has('__assertEqAt')) {
      const what = this.text(e.span).replace(/\s+/g, ' ')
      const msg: Expr = { k: 'str', parts: [what.length > 80 ? what.slice(0, 77) + '...' : what], span: e.span }
      return this.callFn(this.fns.get('__assertEqAt')!, [...e.args, msg], hint, e.span)
    }
    return this.callFn(fd, e.args, hint, e.span)
  }

  coerce(ir: IR, want: Type, span: Span): IR {
    if (ir.t.k === 'never' || same(ir.t, want)) return ir
    if (ir.t.k === 'string' && this.isSqlText(want)) {
      this.err('SQL text must be written in the program: a string computed while it runs could carry text from a request or a model (SQL injection)', span, [
        'write the statement as a literal (or a top-level `let` of one, or `+` of those), with ? where each value goes',
        'and pass the values in order: `db.query("SELECT name FROM users WHERE id = ?", [SqlInt(id)])`',
      ])
    }
    const notes: string[] = []
    let fix: Fix | undefined
    const has = span.e > span.s
    // a fix that changes the value is offered only where it cannot decide what a test says
    const may = has && this.asserting === 0
    // 0 is 0 in every unit; any other number could be meant in seconds, degrees or kilohertz
    const zero = has && (ir.k === 'int' || ir.k === 'float') && isZeroText(this.text(span))
    if ((ir.t.k === 'int' && want.k === 'i64') || (ir.t.k === 'i64' && want.k === 'int')) {
      notes.push(`convert with ${want.k === 'i64' ? 'i64' : 'int'}(x)${want.k === 'int' ? ', which panics if it does not fit' : ''}`)
      if (may) fix = this.wrapFix(span, want.k === 'i64' ? 'i64' : 'int')
    }
    if (ir.t.k === 'int' && want.k === 'float') {
      notes.push('convert with float(x)')
      // float(a / b) would still divide whole numbers
      if (may && !this.text(span).includes('/')) fix = this.wrapFix(span, 'float')
    }
    // int(x) cuts the fraction off: the writer decides that, not a fix
    if (ir.t.k === 'float' && want.k === 'int') notes.push('convert with int(x), which drops the fraction')
    if (want.k === 'string') {
      notes.push('convert with str(x) or interpolate: "{x}"')
      if (may && ['int', 'i64', 'float', 'bool', 'char'].includes(ir.t.k)) fix = this.wrapFix(span, 'str')
    }
    if (want.k === 'duration' && (ir.t.k === 'int' || ir.t.k === 'float')) {
      notes.push('a Duration needs a unit: write 100ms or 2s, or `n * 1ms` for a number in a variable')
      if (zero) fix = { span, text: this.text(span) + 'ms', label: 'add a unit: ms' }
    }
    if (want.k === 'frequency' && (ir.t.k === 'int' || ir.t.k === 'float')) {
      notes.push('a Frequency needs a unit: write 135Hz or 1kHz, or `n * 1Hz` for a number in a variable')
      if (zero) fix = { span, text: this.text(span) + 'Hz', label: 'add a unit: Hz' }
    }
    if (want.k === 'angle' && (ir.t.k === 'int' || ir.t.k === 'float')) {
      notes.push('an Angle needs a unit: write 0.5rad or 30deg, or `n * 1rad` for a number in a variable')
      if (zero) fix = { span, text: this.text(span) + 'rad', label: 'add a unit: rad' }
    }
    if (isUnit(want) && isUnit(ir.t) && want.k !== 'angle' && ir.t.k !== 'angle') notes.push(want.k === 'duration' ? 'the period of a frequency is `1 / f`' : 'the rate of a period is `1 / d`')
    notes.push(...this.wrappedNotes(ir.t, want))
    // "is there one" is what `if o` means only when the value inside could not itself be tested
    if (want.k === 'bool' && ir.t.k === 'enum' && ir.t.decl.name === 'Option' && may) {
      const inner = ir.t.args[0]
      if ((inner.k === 'struct' || inner.k === 'enum') && !inner.decl.prelude) fix = { span, text: `${this.text(span)}.isSome()`, label: 'use .isSome()' }
    }
    if (want.k === 'enum' && want.decl.name === 'Option' && same(want.args[0], ir.t) && has) {
      notes.push('an Option holds a value as Some(x)')
      if (may) fix = this.wrapFix(span, 'Some')
    }
    this.err(`expected ${typeStr(want)}, found ${typeStr(ir.t)}`, span, notes, fix)
  }
  /** An Option or Result where its inner type (or a bool) is wanted: how to get at the value. */
  wrappedNotes(have: Type, want: Type): string[] {
    if (have.k !== 'enum' || (have.decl.name !== 'Option' && have.decl.name !== 'Result')) return []
    const kind = have.decl.name
    if (want.k === 'bool' && kind === 'Option') return ['an Option is not a bool: test it with .isSome(), or take the value with `match o { Some(v) => ..., None => ... }`']
    if (!same(have.args[0], want)) return []
    return [`this ${typeStr(have)} may hold no ${typeStr(want)}: take the value out with \`.or(fallback)\`, a \`match\`, or \`?\` in a function that returns ${kind}`]
  }
  /** coerce, and when the types do not match, say where the wanted type comes from (a parameter, a return type) */
  coerceWhy(ir: IR, want: Type, span: Span, why: string | undefined): IR {
    try {
      return this.coerce(ir, want, span)
    } catch (e) {
      if (why && e instanceof TinError && e.message.startsWith('expected ')) e.notes.push(why)
      throw e
    }
  }
  /** The why of a call argument: parameter 'x' of f is int */
  paramWhy(decl: FnDecl, i: number, want: Type): string | undefined {
    const p = decl.params[i]
    return p && !decl.name.startsWith('__') ? `parameter '${p.name}' of ${decl.name} is ${typeStr(want)}` : undefined
  }
  arg(a: Arg, want: Type, why?: string): IR {
    if (why && !isIR(a)) return this.coerceWhy(this.checkExpr(a, want), want, a.span, why)
    if (!isIR(a)) return this.coerce(this.checkExpr(a, want), want, a.span)
    // a value already checked, such as the x of x.f(): a mismatch points at where it is written
    const at = this.origin.get(a)
    return at ? this.coerceWhy(a, want, at.span, why) : this.coerce(a, want, { s: 0, e: 0 })
  }
  join(a: Type, b: Type, span: Span): Type {
    if (a.k === 'never') return b
    if (b.k === 'never' || same(a, b)) return a
    this.err(`branches have different types: ${typeStr(a)} and ${typeStr(b)}`, span, ['a value-giving if or match needs every branch to give the same type: convert one side (str(x), float(x)), or use the if as a statement on its own line'])
  }

  // ── expressions ────────────────────────────────────────────────────────
  checkExpr(e: Expr, hint?: Type): IR {
    const pre = this.prechecked.get(e)
    if (pre) {
      this.prechecked.delete(e)
      return pre
    }
    if (this.hazards.size) {
      const key = this.hazardKey(e)
      if (this.hazards.has(key) && !(this.unguarded?.key === key && this.unguarded.fn === this.ctx.fn)) {
        this.unguarded = { key, fn: this.ctx.fn }
        const ir = this.checkExpr(e, hint)
        this.unguarded = undefined
        return this.guard(e, ir)
      }
    }
    if (!this.ctx?.raw) {
      if (e.k === 'call' || e.k === 'binary' || e.k === 'str') this.guardOperands(e)
      else if (e.k === 'approve' && e.call.k === 'call') this.guardOperands(e.call)
    }
    // SQL text (std/sqlite): a SqlText is made only from text the program writes itself, so text from a request or a
    // model's reply cannot become SQL (injection does not compile); values go through ? placeholders
    if (this.isSqlText(hint) && this.constSql(e)) return call(this.prelude('__sql_text'), [this.checkExpr(e, STR)])
    switch (e.k) {
      case 'int': {
        if (hint?.k === 'float') return { k: 'float', v: e.v, t: FLOAT }
        const big = e.text ? BigInt(e.text.replace(/_/g, '')) : BigInt(e.v)
        if (hint?.k === 'i64') {
          if (big > 9223372036854775807n) this.err('integer literal does not fit in i64', e.span)
          return { k: 'int', v: e.v, big, t: I64 }
        }
        if (e.v > 2147483647 || e.v < -2147483648) {
          const hex = !!e.text && /^0x/i.test(e.text)
          this.err(`${hex ? 'hex' : 'integer'} literal does not fit in int (32-bit)`, e.span, ['int is 32-bit: from -2147483648 to 2147483647', 'for a 64-bit integer, give it the type i64: `let n: i64 = ...`'])
        }
        return int(e.v)
      }
      case 'float':
        return { k: 'float', v: e.v, t: FLOAT }
      case 'duration':
        return { k: 'float', v: e.ms, t: DURATION }
      case 'frequency':
        return { k: 'float', v: e.hz, t: FREQUENCY }
      case 'angle':
        return { k: 'float', v: e.rad, t: ANGLE }
      case 'bool':
        return { k: 'int', v: e.v ? 1 : 0, t: BOOL }
      case 'char':
        return { k: 'int', v: e.v, t: CHAR }
      case 'str': {
        if (e.parts.length === 1 && typeof e.parts[0] === 'string') return this.str(e.parts[0])
        const parts = e.parts.map((p, i) => (typeof p === 'string' ? this.str(p) : this.shownPart(this.checkExpr(p), e.specs?.[i], p.span, p)))
        if (parts.length > 1 && !this.ctx?.raw && !this.startsAppend(parts[0])) return this.interpolate(parts)
        const joined = parts.reduce((a, b) => this.concat(a, b))
        // "{s}" alone is s itself: give it its own copy, since the result is a new value its owner frees
        return parts.length === 1 && !this.freshStr(joined) && !this.ctx?.raw ? this.copyVal(joined) : joined
      }
      case 'ident':
        return this.checkIdent(e, hint)
      case 'ref':
        this.err('`&` marks an argument that a function changes in place; it only goes in a call to an `inout` parameter', e.span)
      case 'labeled':
        this.err(`'${e.name}:' names a parameter of the function called, and this call takes its values in order`, { s: e.span.s, e: e.span.s + e.name.length + 1 }, ['a function value, an agent, a variant and a type take their values without names'], { span: { s: e.span.s, e: e.value.span.s }, text: '', label: `drop '${e.name}:'` })
      case 'unary': {
        if (e.op === '!') return un('i32.eqz', this.coerce(this.checkExpr(e.e, BOOL), BOOL, e.e.span), BOOL)
        const v = this.checkExpr(e.e, hint)
        if (v.k === 'int' && v.t.k === 'int') {
          if (v.v === -2147483648) this.err('integer overflow: -(-2147483648) does not fit in int (32-bit)', e.span, ['int is 32-bit, from -2147483648 to 2147483647: for bigger numbers compute in i64 (i64(x))'])
          return int(-v.v | 0)
        }
        if (v.k === 'int' && v.t.k === 'i64') {
          const big = -(v.big ?? BigInt(v.v))
          if (big > I64_MAX) this.err('integer overflow: -(-9223372036854775808) does not fit in i64', e.span, ['i64 goes up to 9223372036854775807 and there is no bigger integer type; a float holds bigger values approximately'])
          return { k: 'int', v: Number(big), big, t: I64 }
        }
        if (v.t.k === 'i64') return this.arith64('-', { k: 'int', v: 0, big: 0n, t: I64 }, v, e.span)
        if (v.k === 'float') return { k: 'float', v: -v.v, t: v.t }
        if (v.t.k === 'int') return this.arith('-', int(0), v, e.span)
        if (v.t.k === 'float' || v.t.k === 'duration' || v.t.k === 'frequency' || v.t.k === 'angle') return un('f64.neg', v, v.t)
        if (v.t.k === 'bool') this.err('cannot negate a bool', e.span, ['`-` is for numbers; a bool is flipped with !'], { span: e.span, text: '!' + this.text(e.e.span), label: 'use !' })
        this.err(`cannot negate a ${typeStr(v.t)}`, e.span, ['`-` negates int, i64, float, Duration, Frequency and Angle'])
      }
      case 'binary':
        return this.checkBinary(e, hint)
      case 'call':
        return this.checkCall(e, hint)
      case 'field': {
        // kin.LIMIT, kin.helper: a name from a module imported \`as kin\`
        if (e.obj.k === 'ident' && this.modules.has(e.obj.name) && !this.lookup(e.obj.name, e.obj.span)) {
          return this.checkIdent({ k: 'ident', name: `${e.obj.name}.${e.name}`, span: { s: e.obj.span.s, e: e.span.e } }, hint)
        }
        // j.items().len, j.field("k").items().len: counted where they are (see Json reads below)
        const counted = e.name === 'len' ? this.jsonCount(e.obj) : undefined
        if (counted) return this.callFn(this.fnNamed(counted.fn)!, counted.args, hint, e.span)
        const obj = this.checkExpr(e.obj)
        const t = obj.t
        if (t.k === 'struct') {
          // fields named __x are the standard library's own (Map's hash index): hidden from programs
          const f = t.fields.find((f) => f.name === e.name && (this.ctx?.prelude || !f.name.startsWith('__')))
          if (!f && e.name === 'len' && t.decl.prelude && t.decl.name === 'Bytes') {
            // b.len: the byte count, read from the string-shaped storage like s.len
            const inner = t.fields.find((f) => f.name === '__s')!
            return this.freeingTemps([obj], (o) => load(load(o[0], inner.off, inner.type), 0, INT))
          }
          const keyed = isMap(t) ? '__map_len' : isSet(t) ? '__set_len' : undefined
          if (!f && keyed) {
            // m.len, s.len: the number of entries
            if (e.name === 'len') {
              this.origin.set(obj, e.obj)
              return this.callFn(this.fnNamed(keyed)!, [obj], hint, e.span)
            }
            if (['length', 'size', 'count'].includes(e.name)) this.err(`${t.name} has no field '${e.name}'`, e.span, ['the number of entries is `.len`'], { span: { s: e.span.e - e.name.length, e: e.span.e }, text: 'len', label: 'use len' })
          }
          if (!f) {
            const names = t.fields.filter((f) => !f.name.startsWith('__')).map((f) => f.name)
            const near = nearest(e.name, names)
            const at = { s: e.span.e - e.name.length, e: e.span.e }
            // m.keys: a method, not a field
            if (this.fnNamed(`${receiverName(t)}.${e.name}`)) {
              this.err(`${t.name} has no field '${e.name}'`, e.span, [`'${e.name}' is a method: call it, \`${this.text(e.span)}()\``], { span: { s: e.span.e, e: e.span.e }, text: '()', label: `call ${e.name}()` })
            }
            if (['len', 'length', 'size', 'count'].includes(e.name) && this.fnNamed(`${receiverName(t)}.size`)) {
              this.err(`${t.name} has no field '${e.name}'`, e.span, [`the number of entries is a method: \`${this.text(e.obj.span)}.size()\``], { span: at, text: 'size()', label: 'use size()' })
            }
            const fix = near ? sureFix(e.name, near, names, at) : undefined
            this.err(`${t.name} has no field '${e.name}'`, e.span, [...(near ? [`did you mean '${near}'?`] : []), names.length ? `fields: ${names.join(', ')}` : `${t.name} has no fields you can read`], fix)
          }
          return load(obj, f.off, f.type)
        }
        if ((t.k === 'array' || t.k === 'string') && e.name === 'len') {
          // \`f().len\`, \`up.or([]).len\`: a new array read only for its length is dropped after (DF-C2-3)
          const owned = t.k === 'array' && !this.ctx?.raw && !this.ctx?.inSpawn && !this.placeLike(e.obj)
          return this.freeingTemps([obj], (o) => load(o[0], 0, INT), true, [owned])
        }
        if (t.k === 'enum') this.err(`cannot read '.${e.name}' from ${t.name} directly — use \`match\` to look inside`, e.span)
        if (this.fns.has(e.name)) this.err(`'${e.name}' is a function: call it with ${e.name}(...)`, e.span)
        if ((t.k === 'array' || t.k === 'string') && nearest(e.name, ['len', 'length', 'size', 'count'])) {
          const sure = ['length', 'size', 'count'].includes(e.name) || sureTypo(e.name, 'length')
          this.err(`${typeStr(t)} has no field '${e.name}'`, e.span, ['the length is `.len`'], sure ? { span: { s: e.span.e - e.name.length, e: e.span.e }, text: 'len', label: 'use len' } : undefined)
        }
        this.err(`${typeStr(t)} has no field '${e.name}'`, e.span)
      }
      case 'index': {
        const obj = this.checkExpr(e.obj)
        // m[k]: the value for k, panicking when there is none (m.get(k) gives an Option)
        this.note(this.mapReads, e, isMap(obj.t))
        if (isMap(obj.t)) {
          // \`p.m[p.reset()]\`: a key that changes the map's variable reads a copy of the map as it was
          const map = this.changesPlace(e.obj, e.idx) ? this.guard(e.obj, obj) : obj
          this.origin.set(map, e.obj)
          return this.callFn(this.syntaxMethod('Map.at', map.t, 1, e.span)!, [map, e.idx], hint, e.span)
        }
        const { pre, addr, elem } = this.element(e, obj)
        return seq([...pre, loadEl(addr, 0, elem)], elem)
      }
      case 'structLit':
        if (e.name === 'Pose' && this.types.get('Pose')?.prelude && !this.ctx?.prelude) return this.checkPose(e, hint)
        if (e.name === 'SqlText' && this.types.get('SqlText')?.prelude && !this.ctx?.prelude) this.err('a SqlText is made from SQL written in the program: pass the text itself where a query takes it', e.span, ['`db.query("SELECT name FROM users WHERE id = ?", [SqlInt(id)])`'])
        return this.checkStructLit(e, hint)
      case 'tuple': {
        const hints = hint?.k === 'struct' && hint.decl.name === `()${e.items.length}` ? hint.args : []
        const before = this.exits
        const values = e.items.map((item, i) => this.own(item, this.checkExpr(item, hints[i]), true))
        values.forEach((v, i) => {
          if (v.t.k === 'void') this.err('a tuple item cannot be void', e.items[i].span)
        })
        const t = this.instType(this.tupleDecl(e.items.length), values.map((v) => v.t)) as StructType
        return this.build(t, t.size, undefined, t.fields, values.map((v, i) => (hints[i] ? this.coerce(v, hints[i], e.items[i].span) : v)), e.items.map((x) => x.span), this.exits !== before)
      }
      case 'array': {
        let elem: Type | undefined = hint?.k === 'array' ? hint.elem : undefined
        let items: IR[] = []
        const before = this.exits
        for (const item of e.items) {
          const ir = this.checkExpr(item, elem)
          if (!elem && ir.t.k !== 'never') elem = ir.t
          items.push(this.own(item, elem ? this.coerce(ir, elem, item.span) : ir, true))
        }
        if (!elem) this.err('cannot tell the element type of `[]` here; add an annotation like `let xs: int[] = []`', e.span)
        if (elem.k === 'void') this.err('array elements cannot be void', e.span)
        const t: Type = { k: 'array', elem }
        const es = elemSize(elem)
        if (!items.length) {
          // an empty literal owns no item block until the first push (capacity 0; the address is below the heap, so
          // freeing it does nothing, and nothing is ever read or written through it)
          const [setH, h] = this.temp({ k: 'alloc', size: int(12), t })
          return seq([setH, store(h, 0, int(0)), store(h, 4, int(0)), store(h, 8, int(NO_ITEMS)), h], t)
        }
        const cap = Math.max(items.length, 4)
        // an item that may leave (\`[a, f()?]\`) runs before the array is allocated, so leaving it leaves no block behind
        let first: IR[] = []
        if (this.exits !== before) ({ sets: first, vals: items } = this.inOrder(items, items.map(() => true)))
        const [setH, h] = this.temp({ k: 'alloc', size: int(12), t })
        const [setD, d] = this.temp({ k: 'alloc', size: int(cap * es), t: INT })
        return seq([
          ...first, setH, setD,
          store(h, 0, int(items.length)), store(h, 4, int(cap)), store(h, 8, d),
          ...items.map((v, i) => storeEl(d, i * es, v, elem)),
          h,
        ], t)
      }
      case 'if': {
        for (const b of [e.then, e.else]) if (b?.k === 'block') this.branches.add(b.span.s)
        const c = this.coerce(this.checkExpr(e.cond, BOOL), BOOL, e.cond.span)
        if (!e.else || hint?.k === 'void') {
          const a = this.unused(this.checkExpr(e.then, VOID))
          const b = e.else ? this.unused(this.checkExpr(e.else, VOID)) : undefined
          return iff(c, a, b, b && a.t.k === 'never' && b.t.k === 'never' ? NEVER : VOID)
        }
        const numeric = hint?.k === 'float' || hint?.k === 'i64'
        let a = this.checkExpr(e.then, hint)
        const b = this.checkExpr(e.else, numeric && a.t.k === 'int' && literalOnly(e.else) ? INT : hint ?? (a.t.k === 'never' ? undefined : a.t))
        // a literal branch follows the other one (\`float(if c { 1 } else { v })\` with v: int)
        if (numeric && b.t.k === 'int' && same(a.t, hint!) && literalOnly(e.then)) a = this.checkExpr(e.then, INT)
        const t = this.join(a.t, b.t, e.span)
        const out = iff(c, t.k === 'void' ? discard(a) : a, t.k === 'void' ? discard(b) : b, t)
        if (t.k === 'string' && !this.ctx?.raw && this.newOrStatic(a) && this.newOrStatic(b)) this.freshIR.add(out)
        return out
      }
      case 'match':
        return this.checkMatch(e, hint)
      case 'block':
        return this.scoped(() => {
          const items: IR[] = []
          const owned: Var[] = []
          const frames = (this.ctx.frames ??= [])
          frames.push(owned)
          let t: Type = VOID
          // collecting errors: a statement that fails is recorded and skipped, and so are later
          // statements that use a name it should have declared (they would only repeat the error)
          const failed = new Set<string>()
          const names = (st: Stmt) => (st.k === 'let' ? st.names ?? [st.name] : [])
          try {
          e.stmts.forEach((s0, i) => {
            const last = i === e.stmts.length - 1
            // \`m[k].push(x)\`, \`m[k][j] = v\`: change a copy of the entry, then write it back
            const s: Stmt = s0.k === 'expr' && !this.ctx.raw ? (this.mapEntryWrite(s0.e) ?? s0) : s0
            if (failed.size && mentions(s, failed)) {
              for (const n of names(s)) failed.add(n)
              if (last) t = NEVER
              return
            }
            try {
            if (s.k === 'let' && s.names) {
              // let (a, b) = pair: the pair is held in a hidden local, the names borrow its fields
              const v = this.checkExpr(s.value)
              if (v.t.k !== 'struct' || !v.t.decl.name.startsWith('()')) this.err(`only a tuple can be destructured, found ${typeStr(v.t)}`, s.value.span)
              const st = v.t as StructType
              if (st.fields.length !== s.names.length) this.err(`this tuple has ${st.fields.length} items, but ${s.names.length} names are bound`, s.span)
              const hold = this.declare('_', st, false)
              hold.owned = !this.placeLike(s.value)
              if (hold.owned && !this.ctx.raw) owned.push(hold)
              items.push(set(hold.local, this.own(s.value, v, false)))
              st.fields.forEach((f, i) => {
                const d = this.declare(s.names![i], f.type, s.mutable)
                const fv = load(local(hold.local, st), f.off, f.type)
                items.push(set(d.local, s.mutable ? this.copyVal(fv) : fv))
                if (s.mutable && isOwnedT(f.type) && !this.ctx.raw) owned.push(d)
                if (!s.mutable) d.letAt = s.span.s
              })
              return
            }
            if (s.k === 'let') {
              const want = s.type ? this.resolveType(s.type, this.ctx.tenv) : this.holdTypes.get(s.name)
              let v = this.checkExpr(s.value, want)
              if (want) v = this.coerceWhy(v, want, s.value.span, `'${s.name}' is declared as ${typeStr(want)}`)
              if (v.t.k === 'void') this.err(`'${s.name}' would have no value: the right-hand side is void`, s.value.span, ['a call that gives nothing is a statement on its own line'], { span: { s: s.span.s, e: s.value.span.s }, text: '', label: `drop \`${this.text({ s: s.span.s, e: s.value.span.s }).trim()}\`` })
              // a var gets its own copy; a let copies only out of changeable storage, else it borrows
              let ownsIt = s.mutable || !this.placeLike(s.value)
              if (s.mutable) v = this.own(s.value, v, true)
              else if (isOwnedT(v.t) && !this.ctx.raw && this.shared(s.value)) {
                // (a new string, such as \`m.at(k)\` of a var, needs no copy)
                if (!this.freshStr(v)) v = this.copyVal(v)
                ownsIt = true
              }
              const decl = this.declare(s.name, want ?? v.t, s.mutable)
              decl.owned = ownsIt
              if (!s.mutable) decl.letAt = s.span.s
              if (ownsIt && isOwnedT(decl.type) && !this.ctx.raw) owned.push(decl)
              items.push(set(decl.local, v))
            } else if (last && hint?.k !== 'void') {
              const v = this.checkExpr(s.e, hint)
              items.push(v)
              t = v.t
            } else {
              const r = this.checkExpr(s.e, VOID)
              this.unusedPure(s.e, r)
              this.noEffect(s.e, last && this.branches.has(e.span.s))
              // \`m.remove(k)\`, \`make()\` as a statement: the call's result is a new array, struct or
              // enum the caller owns (calls copy what they return), so it is freed here, not leaked
              const dropIt = !this.ctx.raw && (r.k === 'call' || (r.k === 'host' && r.t.k === 'agent')) && s.e.k === 'call' && ['array', 'struct', 'enum', 'agent'].includes(r.t.k) && isOwnedT(r.t)
              let v: IR
              if (dropIt) {
                const [setR, tr] = this.temp(r)
                v = seq([setR, this.dropVal(tr)])
              } else v = this.unused(r)
              items.push(v)
              if (last && v.t.k === 'never') t = NEVER
            }
            } catch (err) {
              if (!this.collecting || !(err instanceof TinError)) throw err
              this.record(err)
              // \`let a: int = "x"\`: a's type is known, so later uses are still checked
              let known: Type | undefined
              if (s.k === 'let' && !s.names && s.type) {
                try {
                  known = this.resolveType(s.type, this.ctx.tenv)
                } catch {}
              }
              if (known && s.k === 'let') {
                const d = this.declare(s.name, known, s.mutable)
                if (!s.mutable) d.letAt = s.span.s
              } else for (const n of names(s)) failed.add(n)
              if (last) t = NEVER
            }
          })
          } finally {
            frames.pop()
          }
          return this.dropScope(items, t, owned, e)
        })
      case 'lambda':
        return this.checkLambda(e, hint?.k === 'fn' ? hint : undefined)
      case 'return': {
        const ret = this.ctx.ret
        if (ret === undefined) this.err('`return` needs a declared return type here; let the last expression be the value instead', e.span)
        if (!e.value) {
          if (ret.k !== 'void') this.err(`this function returns ${typeStr(ret)}; \`return\` needs a value`, e.span)
          return this.exit(0, { k: 'return', t: NEVER })
        }
        if (ret.k === 'void') this.err('this function does not return a value', e.value.span)
        let rv = this.coerceWhy(this.checkExpr(e.value, ret), ret, e.value.span, `this function is declared to return ${typeStr(ret)}`)
        rv = this.ownResult(e.value, rv)
        const moved = e.value.k === 'ident' ? this.lookup(e.value.name, e.value.span) : undefined
        return this.exit(0, { k: 'return', v: rv, t: NEVER }, moved)
      }
      case 'break':
      case 'continue':
        if (!this.ctx.loops) this.err(`\`${e.k}\` outside of a loop`, e.span)
        return this.exit(this.ctx.loopFrames?.[this.ctx.loopFrames.length - 1] ?? 0, { k: e.k, t: NEVER })
      case 'spawn':
        return this.checkSpawn(e)
      case 'await': {
        const task = this.checkExpr(e.e)
        if (task.t.k !== 'task') this.err(`\`await\` needs a Task (from \`spawn\`), found ${typeStr(task.t)}`, e.e.span, ['Tin functions are not coloured: call them directly, no await needed'])
        const inner = task.t.inner
        const [setT, t] = this.temp(task)
        // a task record is [state][result]; state is 0 running, 1 finished, 2 stopped (the runtime writes it)
        const wait = iff(un('i32.eqz', load(t, 0, INT), BOOL), this.host('await_task', [as(t, INT)]), undefined)
        const stopped = iff(bin('i32.eq', load(t, 0, INT), int(2), BOOL), this.panic('await on a task that was stopped'), undefined)
        if (inner.k === 'void') return seq([setT, wait, stopped])
        if (!isOwnedT(inner) || this.ctx.raw) return seq([setT, wait, stopped, load(t, 4, inner)], inner)
        // an owned result (a string, an array, ...) stays the record's, which frees it with the record (dropTask):
        // every await gets its own copy, so awaiting twice never sees a value the first awaiter freed
        const out = seq([setT, wait, stopped, this.copyVal(load(t, 4, inner))], inner)
        // the awaiter owns the copy: \`(await t).len\` frees it (DF-C2-2)
        if (inner.k === 'string') this.freshIR.add(out)
        return out
      }
      case 'try':
        return this.checkTry(e, hint)
      case 'approve':
        return this.checkApprove(e)
      case 'assign':
        return this.checkAssign(e)
      case 'while': {
        const { sets, done } = this.hoistArrays([e.cond, e.body])
        const cond = this.coerce(this.checkExpr(e.cond, BOOL), BOOL, e.cond.span)
        this.ctx.loops++
        ;(this.ctx.loopFrames ??= []).push(this.ctx.frames?.length ?? 0)
        const body = this.fuelled(discard(this.checkExpr(e.body, VOID)))
        this.ctx.loopFrames.pop()
        this.ctx.loops--
        done()
        // `loop { }` / `while true { }` with no break never finishes: its type is never,
        // so `fn f(): int { loop { ... return x ... } }` needs no value after it
        if (e.cond.k === 'bool' && e.cond.v && !breaks(e.body)) return seq([...sets, { k: 'loop', cond, body, t: VOID }, { k: 'unreachable', t: NEVER }], NEVER)
        return sets.length ? seq([...sets, { k: 'loop', cond, body, t: VOID }]) : { k: 'loop', cond, body, t: VOID }
      }
      case 'for':
        return this.checkFor(e)
      case 'agent':
        return this.agentNew(e.body, '', '', false, e.span)
    }
  }

  /** The standard library's SqlText (std/sqlite's query text). */
  isSqlText(t?: Type): boolean {
    return t?.k === 'struct' && t.name === 'SqlText' && !!t.decl.prelude
  }

  /** Text known when the program is compiled: a literal without {…}, a top-level `let` of one, or `+` of those. */
  constSql(e: Expr): boolean {
    if (e.k === 'str') return e.parts.every((p) => typeof p === 'string')
    if (e.k === 'binary' && e.op === '+') return this.constSql(e.l) && this.constSql(e.r)
    if (e.k === 'ident') {
      if (this.lookup(e.name, e.span)) return false
      const c = this.inNs(this.consts, e.name)
      return !!c && this.constSql(c.value)
    }
    return false
  }

  checkIdent(e: Extract<Expr, { k: 'ident' }>, hint?: Type): IR {
    const v = this.lookup(e.name, e.span)
    if (v) return local(v.local, v.type)
    const c = this.inNs(this.consts, e.name)
    if (c && c.type) {
      // a typed constant is its type wherever it is used: `let LIMIT: i64 = 5_000_000_000`
      const t = this.resolveType(c.type, new Map())
      return this.coerce(this.checkExpr(c.value, t), t, c.value.span)
    }
    if (c) return this.checkExpr(c.value, hint)
    if (e.name.startsWith('lib::')) return this.construct(this.libVariant(e.name.slice(5))!, [], hint, e.span, false)
    const variant = this.variantNamed(e.name, hint)
    if (variant) return this.construct(variant, [], hint, e.span, false)
    const fd = this.plainFn(e.name, e.span)
    if (fd) return this.fnValue(fd, hint, e.span)
    const ad = this.inNs(this.agents, e.name)
    if (ad) return call(this.agentGetter(ad), [])
    if (this.modules.has(e.name)) this.err(`'${e.name}' is a module; use one of its names: ${e.name}.name`, e.span)
    const def = this.inNs(this.types, e.name)?.def
    if (def && def.k !== 'struct') {
      const vs = def.variants
      const v0 = vs[0] ? (vs[0].fields.length ? `${vs[0].name}(...)` : vs[0].name) : ''
      this.err(`'${e.name}' is a sum type, not a value — use one of its variants: ${vs.map((v) => v.name).join(', ')}`, e.span, v0 ? [`a variant is a ${e.name} value on its own: \`let x = ${v0}\``] : [])
    }
    if (def) this.err(`'${e.name}' is a type, not a value — build one with ${e.name} { ... }`, e.span, def.fields.length ? [`a ${e.name} value lists every field: \`${e.name} { ${def.fields.map((f) => `${f.name}: ...`).join(', ')} }\``] : [])
    const known: Record<string, string> = { null: 'Tin has no null: use Option<T> (Some(x) / None); when nothing else says the type, write it: `let x: Option<int> = None`', undefined: 'Tin has no undefined: use Option<T>', console: 'use print(...)', nil: 'Tin has no nil: use Option<T>', print: WRAP_BUILTIN, eprint: WRAP_BUILTIN }
    const none = ['null', 'undefined', 'nil'].includes(e.name) ? { span: e.span, text: 'None', label: 'use None' } : undefined
    this.err(`unknown name '${e.name}'`, e.span, known[e.name] ? [known[e.name]] : this.suggest(e.name, true), none ?? (known[e.name] ? undefined : this.suggestFix(e.name, e.span, true)))
  }

  /** Why a lambda does not fit a parameter: its name, and for within the form it does take. */
  notFnNotes(fn: string, param: string): string[] {
    if (fn === 'within') return ['within times a task: `spawn work() |> within(1s)` gives Some(result), or None once the time is up']
    return [`its parameter '${param}' is not a function`]
  }
  /** within(1s, () => work(x)), from a language with timeouts on callbacks: `spawn work(x) |> within(1s)` instead, in
   *  parentheses unless the call stands alone (a let's value, an argument, a statement) */
  withinFix(fn: string, args: Arg[], lam: Extract<Expr, { k: 'lambda' }>, span: Span): Fix | undefined {
    if (fn !== 'within' || args.length !== 2 || lam.params.length || lam.body.k !== 'call') return undefined
    const other = args.find((x) => x !== lam) as Expr | undefined
    if (!other || !('span' in other)) return undefined
    const text = `spawn ${this.text(lam.body.span)} |> within(${this.text(other.span)})`
    return { span, text: this.bareAt(span) ? text : `(${text})`, label: 'spawn the call and time it' }
  }
  /** Whether an expression stands alone in the source: nothing binds tighter on either side of it. */
  bareAt(span: Span): boolean {
    let k = span.s - 1
    while (k >= 0 && (this.src[k] === ' ' || this.src[k] === '\t')) k--
    const before = k < 0 || '\n(,{['.includes(this.src[k]) || (this.src[k] === '=' && !'=!<>'.includes(this.src[k - 1] ?? '')) || (k >= 5 && this.src.slice(k - 5, k + 1) === 'return' && !/[A-Za-z0-9_]/.test(this.src[k - 6] ?? ''))
    let j = span.e
    while (j < this.src.length && (this.src[j] === ' ' || this.src[j] === '\t')) j++
    return before && (j >= this.src.length || '\n),}];'.includes(this.src[j]))
  }

  /** "Did you mean" for a misspelt name: the closest name in scope, if it is close. */
  suggest(name: string, asValue = false): string[] {
    // a name that lives in a module imported `as`: say so
    const inModule = [...this.modules].map((m) => `${m}.${name}`).filter((q) => this.fns.has(q) || this.consts.has(q) || this.agents.has(q) || this.types.has(q))
    if (inModule.length) return [`it is in a module: ${inModule.join(' or ')}`]
    // one- and two-letter names are too short for a guess to mean anything (`f` is not a typo of `x`)
    if (name.length < 3) return []
    const best = nearest(name, this.namesInScope(asValue))
    return best ? [`did you mean '${best}'?`] : []
  }
  /** Every name a misspelt one could have meant. */
  namesInScope(asValue: boolean): string[] {
    const names = new Set<string>()
    for (let c: Ctx | undefined = this.ctx; c; c = c.parent) for (const scope of c.scopes) for (const n of scope.keys()) names.add(n)
    for (const n of [...this.fns.keys(), ...this.consts.keys(), ...this.agents.keys(), ...this.variants.keys()]) if (!n.startsWith('__') && !n.includes('.') && !n.includes(':')) names.add(n)
    // built-ins are calls, not values: \`pirnt\` as a value is not a typo of print
    if (!asValue) for (const n of ['print', 'write', 'str', 'int', 'float', 'char', 'panic', 'exit']) names.add(n)
    return [...names]
  }
  /** The fix for a typo that suggest() found: replace the name. */
  suggestFix(name: string, span: Span, asValue = false): Fix | undefined {
    const note = this.suggest(name, asValue)[0] ?? ''
    // the name lives in one imported module: qualify it
    const mod = /^it is in a module: ([^ ]+)$/.exec(note)
    if (mod) return { span, text: mod[1], label: `use ${mod[1]}` }
    const m = /^did you mean '([^']+)'\?$/.exec(note)
    return m ? sureFix(name, m[1], this.namesInScope(asValue), span) : undefined
  }

  /** Whether concat(a, …) appends to the variable being assigned (see appendTo): a is that variable or its appends. */
  startsAppend(a: IR): boolean {
    const ap = this.appendTo
    return !!ap && ap.ctx === this.ctx && ((a.k === 'local' && a.id === ap.id) || this.appended.has(a))
  }

  /**
   * \`"item {i}: {n * 2}"\`: the pieces are run first, in order, then the string is made once (src/prelude.ts
   * __raw_str_room): the first piece copied into a block with room for the rest (text as it is, 11 bytes for an int, 16
   * for any other piece), then each appended in place; an int's digits are written there, with no string of them. New
   * strings among the pieces are freed after. (compiler/check.tin interpolate)
   */
  interpolate(parts: IR[]): IR {
    const items: IR[] = []
    const frees: IR[] = []
    const pieces: [IR, boolean][] = []
    let room = 0
    for (const p of parts) {
      if (p.k === 'data') {
        pieces.push([p, false])
        room += this.data[p.id].bytes.length - 4
        continue
      }
      const isInt = p.k === 'call' && p.fn.name === '__int_to_str'
      const [setX, x] = this.temp(isInt ? (p as Extract<IR, { k: 'call' }>).args[0] : p)
      items.push(setX)
      pieces.push([x, isInt])
      room += isInt ? 11 : 16
      if (!isInt && this.freshStr(p)) frees.push({ k: 'free', p: as(x, INT), t: VOID })
    }
    const [first, firstInt] = pieces[0]
    const start = firstInt ? this.str('') : first
    room -= firstInt ? 0 : first.k === 'data' ? this.data[first.id].bytes.length - 4 : 16
    let out: IR = call(this.prelude('__raw_str_room'), [start, int(room)])
    for (let i = firstInt ? 0 : 1; i < pieces.length; i++) out = call(this.prelude(pieces[i][1] ? '__raw_str_append_int' : '__raw_str_append'), [out, pieces[i][0]])
    const [setR, r] = this.temp(out)
    const joined = seq([...items, setR, ...frees, r], STR)
    this.freshIR.add(joined)
    return joined
  }

  concat(a: IR, b: IR): IR {
    // \`x = x + b\`: b goes onto x's own buffer (amortised O(len b), not a copy of x every time)
    const ap = this.appendTo
    const start = !!ap && a.k === 'local' && a.id === ap.id
    if (ap && ap.ctx === this.ctx && (start || this.appended.has(a))) {
      if (!this.freshStr(b)) {
        const out = call(this.prelude('__raw_str_append'), [a, b])
        this.appended.add(out)
        return out
      }
      // a is the appends before this one: they run before b does, as \`+\` reads left to right (reading the variable
      // itself can wait)
      const [setA, ta] = start ? [undefined, a] : this.temp(a)
      const [setB, tb] = this.temp(b)
      const [setR, r] = this.temp(call(this.prelude('__raw_str_append'), [ta, tb]))
      const out = seq([...(setA ? [setA] : []), setB, setR, { k: 'free', p: as(tb, INT), t: VOID }, r], STR)
      this.appended.add(out)
      return out
    }
    // the pieces of `"{x} and {y}"` are new strings that nothing else holds: free them once joined
    if (this.ctx?.raw || (!this.freshStr(a) && !this.freshStr(b))) return call(this.prelude('__str_concat'), [a, b])
    const [setA, ta] = this.temp(a)
    const [setB, tb] = this.temp(b)
    const [setR, r] = this.temp(call(this.prelude('__str_concat'), [ta, tb]))
    const frees = [a, b].map((x, i) => (this.freshStr(x) ? [{ k: 'free', p: as(i ? tb : ta, INT), t: VOID } as IR] : [])).flat()
    const out = seq([setA, setB, setR, ...frees, r], STR)
    this.freshIR.add(out)
    return out
  }

  /**
   * Run `use` on `args`; any of them that is a fresh string is freed afterwards, when the
   * result can't contain it (it is a number, a bool, a unit or nothing).
   */
  freeingTemps(args: IR[], use: (xs: IR[]) => IR, allowed = true, owned: boolean[] = [], copies = false, atUse: boolean[] = []): IR {
    const plain = (t: Type) => this.holdsNoString(t)
    const fresh = args.map((a) => allowed && !this.ctx?.raw && this.freshStr(a))
    if (!fresh.some(Boolean) && !owned.some(Boolean)) return use(args)
    // a Tin function copies whatever it keeps or returns (see returnsCopies), so its result never holds a fresh string
    // argument (DF-C2-1, DF-C2-4); not in a spawn, which takes its arguments with it and needs the call itself
    const copying = copies && !this.ctx?.inSpawn
    // otherwise a fresh string may end up inside a non-plain result (a host call); an owned temporary never does (see ownedTemps)
    if (!owned.some(Boolean) && !copying) {
      const probe = use(args)
      if (!plain(probe.t) || this.ctx.inSpawn) return probe
    }
    const { sets, vals } = this.inOrder(args, args.map((_, i) => fresh[i] || !!owned[i]), atUse)
    const result = use(vals)
    const strOk = copying || plain(result.t)
    const frees = vals.flatMap((t, i) => (owned[i] ? [this.dropVal(t)] : fresh[i] && strOk ? [{ k: 'free', p: as(t, INT), t: VOID } as IR] : []))
    if (result.t.k === 'void' || result.t.k === 'never') return seq([...sets, result, ...frees], result.t)
    const [setR, r] = this.temp(result)
    return seq([...sets, setR, ...frees, r], result.t)
  }

  /**
   * The arguments marked in \`need\`, each held in a local so it can be freed after the use. They are evaluated before
   * the use, so every argument written before the last of them is held too (a constant needs no local): arguments
   * still run, and are still read, left to right. Not an argument marked in \`atUse\` (see readAtUse), which is read
   * where it is used.
   */
  inOrder(args: IR[], need: boolean[], atUse: boolean[] = []): { sets: IR[]; vals: IR[] } {
    const last = need.lastIndexOf(true)
    const sets: IR[] = []
    const vals = args.map((a, i) => {
      // (an argument without a value, such as one that always leaves, cannot be held)
      if (a.t.k === 'void' || a.t.k === 'never') return a
      const constant = a.k === 'int' || a.k === 'float' || a.k === 'data'
      if (!need[i] && (i > last || constant || atUse[i])) return a
      const [setT, t] = this.temp(a)
      sets.push(setT)
      return t
    })
    return { sets, vals }
  }

  /**
   * A value nothing takes (a statement, an arm or a branch that gives nothing): one the caller owns, such as a call's
   * result or a new string, is freed here.
   */
  unused(ir: IR): IR {
    if (!this.ctx.raw && (this.results.has(ir) || (ir.t.k === 'string' && !this.appended.has(ir) && this.freshStr(ir)))) {
      const [setR, r] = this.temp(ir)
      return seq([setR, this.dropVal(r)])
    }
    return discard(ir)
  }

  /** A value of type t can't hold (point into) a string: numbers, bools, and enums/structs/arrays made only of them (Option<int>). */
  holdsNoString(t: Type, seen: Set<Type> = new Set()): boolean {
    if (['int', 'i64', 'char', 'bool', 'float', 'duration', 'frequency', 'angle', 'void', 'never'].includes(t.k)) return true
    if (seen.has(t)) return true
    seen.add(t)
    if (t.k === 'array') return this.holdsNoString(t.elem, seen)
    if (t.k === 'struct') return !t.opaque && t.fields.every((f) => this.holdsNoString(f.type, seen))
    if (t.k === 'enum') return t.variants.every((v) => v.fields.every((f) => this.holdsNoString(f.type, seen)))
    return false
  }

  /**
   * Which arguments of a call to \`decl\` are temporaries the caller owns and must free after
   * the call: a new array, struct, enum or closure value (a call result, a literal, a lambda, a
   * block) passed by borrow. The callee copies whatever it keeps or returns (value semantics; a
   * copy of a closure is one more reference), so nothing can still point into it. A closure only
   * for a callee written in Tin that does copy (see returnsCopies). Strings are left to the string
   * rules above; a spawned call takes its arguments with it.
   */
  ownedTemps(decl: FnDecl, args: Arg[], irs: IR[]): boolean[] {
    if (this.ctx?.raw || this.ctx?.inSpawn) return []
    return irs.map((ir, i) => !decl.params[i]?.inout && (ir.t.k !== 'fn' || this.returnsCopies(decl)) && this.isTemp(args[i], ir))
  }

  /** Is the argument \`a\`, checked as \`ir\`, a new array, struct, enum, agent or closure that only this use holds? */
  isTemp(a: Arg | undefined, ir: IR): boolean {
    if (!['array', 'struct', 'enum', 'agent', 'fn'].includes(ir.t.k)) return false
    if (this.guards.has(ir)) return true
    const e = a && (isIR(a) ? this.origin.get(a) : a)
    return !!e && !this.placeLike(e)
  }

  /**
   * Which \`inout\` arguments are read at the call, after every other argument, and never held in a local before it: a
   * variable (its value is the storage the callee changes, wherever an earlier argument moved it), or a part of one
   * that another argument changes (see inoutLast).
   */
  readAtUse(decl: FnDecl, args: Arg[]): boolean[] {
    const exprs = args.map((a) => (isIR(a) ? this.origin.get(a) : a))
    return exprs.map((x, i) => {
      if (this.ctx.raw || !decl.params[i]?.inout) return false
      if (!x || x.k === 'ident') return true
      const root = this.placePath(x)?.slice(0, 1)
      return !!root && exprs.some((o, j) => j !== i && !!o && this.overlaps([root], this.changedPaths(o)))
    })
  }

  /**
   * A function keeps none of its (borrowed) arguments: whatever it stores in a task, a closure, a value it returns or
   * the caller's storage behind an inout parameter, it copies (spawn copies its arguments), so a fresh string passed
   * to it is freed after the call. A function that does not copy (an extern, a raw helper: see returnsCopies) may
   * carry a string out through an inout parameter, so with one its strings are left alone.
   */
  keepsNothing(decl: FnDecl): boolean {
    return !decl.params.some((p) => p.inout) || this.returnsCopies(decl)
  }

  /**
   * What a call of \`decl\` returns is its own: a place it returns or stores in its result is copied (ownResult,
   * ownPart), so the result never points into an argument. Not for an extern (the host answers it) or the
   * standard library's raw helpers, which may hand back their argument (__raw_str_append grows it in place).
   */
  returnsCopies(decl: FnDecl): boolean {
    return !decl.extern && !(decl.prelude && /^__(copy|drop|raw)/.test(decl.name))
  }

  /** A string just built by the compiler's own helpers (concatenation, number formatting), held by nothing else. */
  /**
   * \`"{x:spec}"\`: the text of x, formatted. Precision and the radix types apply first, then zero
   * padding (numbers only), then width with fill and alignment (numbers right, the rest left).
   * Width and precision count characters, not bytes.
   */
  formatted(v: IR, spec: FormatSpec, span: Span): IR {
    const t = v.t
    const isNum = t.k === 'int' || t.k === 'i64' || t.k === 'float'
    const where = spec.span
    // call a __fmt helper that returns a new string; the text it was given is freed after
    const fmt = (name: string, text: IR, extra: IR[]): IR => {
      const [setT, x] = this.temp(text)
      const [setR, r] = this.temp(call(this.prelude(name), [x, ...extra]))
      const out = seq([setT, setR, ...(this.freshStr(text) ? [{ k: 'free', p: as(x, INT), t: VOID } as IR] : []), r], STR)
      this.freshIR.add(out)
      return out
    }
    let text: IR
    if (spec.type === 'x' || spec.type === 'X' || spec.type === 'b') {
      if (t.k !== 'int') this.err(`{...:${spec.type}} formats an int, found ${typeStr(t)}`, where, t.k === 'i64' ? ['convert it first: int(x), or print it in decimal'] : [])
      if (spec.precision !== undefined) this.err('precision does not apply to hex or binary', where)
      text = call(this.prelude('__fmt_radix'), [v, int(spec.type === 'b' ? 2 : 16)])
      this.freshIR.add(text)
      if (spec.type === 'X') text = fmt('__fmt_upper', text, [])
    } else if (spec.type === 'e') {
      this.err('{x:e} (exponent notation) is not supported yet', where, ['use {x:.3} for a fixed number of decimals'])
    } else if (spec.precision !== undefined) {
      if (t.k === 'float') {
        text = call(this.prelude('__float_fixed'), [v, int(spec.precision)])
      } else if (t.k === 'string' && spec.type !== '?') {
        // {s:.5}: at most 5 characters
        text = fmt('__fmt_trunc', this.copyVal(v), [int(spec.precision)])
      } else {
        this.err(`precision (.${spec.precision}) is for floats and strings, found ${typeStr(t)}`, where, t.k === 'int' ? ['an int has no decimals: {n} or {float(n):.2}'] : [])
      }
    } else {
      text = this.show(v, span, spec.type === '?')
    }
    if (spec.zero) {
      if (!isNum) this.err(`0-padding is for numbers, found ${typeStr(t)}`, where, ['pad other values with a fill character: {s:0>8}'])
      if (spec.width !== undefined) text = fmt('__fmt_zero', text!, [int(spec.width)])
    }
    if (spec.width !== undefined && !spec.zero) {
      const align = spec.align ?? (isNum ? '>' : '<')
      text = fmt('__fmt_pad', text!, [int(spec.width), int(align === '<' ? 0 : align === '>' ? 1 : 2), this.str(spec.fill)])
    }
    return text!
  }

  freshStr(ir: IR): boolean {
    if (ir.t.k !== 'string') return false
    if (ir.k === 'call' && (ir.fn.name === '__str_concat' || ir.fn.name === '__int_to_str' || ir.fn.name === '__float_to_str' || ir.fn.name === '__float_fixed' || ir.fn.name === '__copy_str' || ir.fn.name === '__share_str' || ir.fn.name === '__fmt_radix' || ir.fn.name === '__show_quoted')) return true
    if (ir.k === 'host') return ir.name === 'float_to_str' || ir.name === 'duration_to_str' || ir.name === 'float_fixed'
    return this.freshIR.has(ir)
  }

  /**
   * A string that whoever uses it may free: a new one, or text written in the program (static: freeing it does
   * nothing). An if, a match, a block or a \`?\` whose every outcome is one is itself a new string (see freshIR).
   */
  newOrStatic(ir: IR): boolean {
    return ir.t.k === 'never' || ir.k === 'data' || this.freshStr(ir)
  }

  checkBinary(e: Extract<Expr, { k: 'binary' }>, hint?: Type): IR {
    const op = e.op
    // f<T>(x), from TypeScript, Rust or Swift: it parses as (f < T) > (x); Tin infers type arguments
    if (op === '>' && e.l.k === 'binary' && e.l.op === '<' && e.l.l.k === 'ident' && e.l.r.k === 'ident' && typeArgName(e.l.r.name)) {
      const f = e.l.l.name, t = e.l.r.name
      if (this.text(e.span).replace(/\s+/g, '').startsWith(`${f}<${t}>(`)) {
        this.err(`Tin infers type arguments: ${f}<${t}>(...) is two comparisons`, e.span, [f === 'fromJson' ? `say the type where the value goes: let x: Result<${t}, string> = fromJson(...)` : `drop <${t}>: the type comes from what you pass to ${f} and from where its value goes (let x: ... = ${f}(...))`])
        return { k: 'int', v: 0, t: BOOL }
      }
    }
    if (op === '&&' || op === '||') {
      const l = this.coerce(this.checkExpr(e.l, BOOL), BOOL, e.l.span)
      const r = this.coerce(this.checkExpr(e.r, BOOL), BOOL, e.r.span)
      return op === '&&' ? iff(l, r, { k: 'int', v: 0, t: BOOL }, BOOL) : iff(l, { k: 'int', v: 1, t: BOOL }, r, BOOL)
    }
    const numHint = !COMPARES.has(op) && (hint?.k === 'float' || hint?.k === 'i64') ? hint : undefined
    let l = this.checkExpr(e.l, numHint)
    let r = this.checkExpr(e.r, l.t.k === 'never' ? numHint : l.t)
    // \`i64(32 - v)\` with v: int: the literal took the type the whole expression is wanted in, but it is v's partner
    if (numHint && r.t.k === 'int' && same(l.t, numHint) && literalOnly(e.l)) l = this.checkExpr(e.l, INT)
    // let integer literals adapt: `2 * x` where x is a float
    if (l.k === 'int' && l.t.k === 'int' && r.t.k === 'float' && e.l.k === 'int') l = { k: 'float', v: l.v, t: FLOAT }
    if (l.k === 'int' && l.t.k === 'int' && r.t.k === 'i64' && e.l.k === 'int') l = { k: 'int', v: l.v, big: BigInt(l.v), t: I64 }
    if (l.t.k === 'never' || r.t.k === 'never') return seq([discard(l), discard(r)], NEVER)
    if (isUnit(l.t) || isUnit(r.t)) return this.unitOp(op, l, r, e.span)
    if (!same(l.t, r.t)) {
      const mixed = (l.t.k === 'int' && r.t.k === 'float') || (l.t.k === 'float' && r.t.k === 'int')
      const charStr = (l.t.k === 'char' && r.t.k === 'string') || (l.t.k === 'string' && r.t.k === 'char')
      if (charStr && (op === '==' || op === '!=')) {
        // c == "a": compare with a char literal
        const strSide = l.t.k === 'string' ? e.l : e.r
        const lit = strSide.k === 'str' && strSide.parts.length === 1 && typeof strSide.parts[0] === 'string' && [...(strSide.parts[0] as string)].length === 1 ? (strSide.parts[0] as string) : undefined
        const fix = lit !== undefined ? { span: strSide.span, text: "'" + (lit === "'" ? "\\'" : lit === '\\' ? '\\\\' : lit === '\n' ? '\\n' : lit) + "'", label: `use the char '${lit}'` } : undefined
        this.err(`'${op}' compares a char with a string`, e.span, ['a char is written in single quotes: \'a\'; or turn the char into text with str(c)'], fix)
      }
      if (charStr && op === '+') this.err('a char cannot be added to a string', e.span, ['interpolate it: "{s}{c}"'])
      if ((l.t.k === 'string' || r.t.k === 'string') && op === '+' && !charStr) {
        // "total: " + n → "total: {n}"
        const piece = (x: Expr) => (x.k === 'str' && x.parts.every((p) => typeof p === 'string') ? this.text(x.span).slice(1, -1) : `{${this.text(x.span)}}`)
        this.err(`'+' joins two strings, found ${typeStr(l.t)} and ${typeStr(r.t)}`, e.span, ['put the value in the string instead: "total: {n}"'], { span: e.span, text: `"${piece(e.l)}${piece(e.r)}"`, label: 'interpolate it' })
      }
      const charInt = (l.t.k === 'char' && r.t.k === 'int') || (l.t.k === 'int' && r.t.k === 'char')
      if (charInt) this.err(`'${op}' needs both sides to have the same type, found ${typeStr(l.t)} and ${typeStr(r.t)}`, e.span, ['a char is a character, not a number: `int(c)` is its code point, and `char(n)` turns a code point back into a char'])
      const wrapped = [...this.wrappedNotes(l.t, r.t), ...this.wrappedNotes(r.t, l.t)]
      // [x] * n (Python): n copies of x
      if (l.t.k === 'array' && r.t.k === 'int' && op === '*') {
        const one = e.l.k === 'array' && e.l.items.length === 1 ? e.l.items[0] : undefined
        this.err(`'${op}' needs both sides to have the same type, found ${typeStr(l.t)} and ${typeStr(r.t)}`, e.span, ['n copies of one value: `filled(n, x)`'], one ? { span: e.span, text: `filled(${this.text(e.r.span)}, ${this.text(one.span)})`, label: 'use filled(n, x)' } : undefined)
      }
      const notes = mixed ? ['Tin never converts numbers silently: use float(x) or int(x)'] : l.t.k === 'string' && r.t.k === 'int' && op === '*' ? ['repeat a string with `s.repeat(n)`'] : l.t.k === 'string' && op === '+' ? ['interpolate instead: "{a}{b}"'] : wrapped
      const whole = l.t.k === 'int' ? e.l.span : e.r.span
      const fix = mixed && this.asserting === 0 && !this.text(whole).includes('/') ? this.wrapFix(whole, 'float') : undefined
      this.err(`'${op}' needs both sides to have the same type, found ${typeStr(l.t)} and ${typeStr(r.t)}`, e.span, notes, fix)
    }
    const t = l.t
    const rt = COMPARES.has(op) ? BOOL : t
    if (t.k === 'int' && (op === '+' || op === '-' || op === '*')) return this.arith(op, l, r, e.span)
    if (t.k === 'i64' && (op === '+' || op === '-' || op === '*')) return this.arith64(op, l, r, e.span)
    if (t.k === 'i64' && I64_OPS[op]) return this.divGuard(bin(I64_OPS[op], l, r, rt), e.span)
    if (t.k === 'int' && INT_OPS[op]) return this.divGuard(bin(INT_OPS[op], l, r, rt), e.span)
    if (t.k === 'float' && FLOAT_OPS[op]) return bin(FLOAT_OPS[op], l, r, rt)
    if (t.k === 'bool' && (op === '==' || op === '!=')) return bin(INT_OPS[op], l, r, BOOL)
    if (t.k === 'char' && COMPARES.has(op)) return bin(INT_OPS[op], l, r, BOOL)
    if (t.k === 'char') this.err(`'${op}' is not defined for char`, e.span, ['a char is a character, not a number: `int(c)` is its code point, `char(n)` turns one back'])
    if (t.k === 'bool' && (op === '&' || op === '|')) this.err(`use ${op}${op} for bools: \`${op}\` is bitwise and works on int and i64`, e.span, [], { span: e.span, text: `${this.text(e.l.span)} ${op}${op} ${this.text(e.r.span)}`, label: `use ${op}${op}` })
    if (t.k === 'string') {
      if (op === '+') return this.concat(l, r)
      // a fresh string on either side (a call, a concatenation) is freed once compared
      if (op === '==') return this.freeingTemps([l, r], ([a, b]) => call(this.prelude('__str_eq'), [a, b]))
      if (op === '!=') return this.freeingTemps([l, r], ([a, b]) => un('i32.eqz', call(this.prelude('__str_eq'), [a, b]), BOOL))
      if (COMPARES.has(op)) return this.freeingTemps([l, r], ([a, b]) => bin(INT_OPS[op], call(this.prelude('__str_cmp'), [a, b]), int(0), BOOL))
    }
    if (COMPARES.has(op) && op !== '==' && op !== '!=' && (t.k === 'enum' || t.k === 'struct')) {
      // an order comes from the type's own compare (the Ord trait)
      if (t.k === 'struct' && t.opaque && !t.opaque.bounds.includes('Ord')) {
        this.err(`'${op}' needs ${typeStr(t)}: Ord`, e.span, [`${t.opaque.fn} does not say that ${typeStr(t)} has an order`, `add the bound: \`${typeStr(t)}: ${[...t.opaque.bounds, 'Ord'].join(' + ')}\``], this.boundFix(t, 'Ord'))
      }
      const cmp = this.userMethod(t, 'compare')
      if (cmp) {
        if (cmp.params.length !== 2 || !same(cmp.params[1], t) || cmp.ret?.k !== 'int') {
          this.err(`${t.decl.name}.compare must be \`fn ${t.decl.name}.compare(a: ${typeStr(t)}, b: ${typeStr(t)}): int\` to give '${op}'`, e.span)
        }
        return bin(INT_OPS[op], call(cmp, [l, r]), int(0), BOOL)
      }
      const ts = typeStr(t)
      const name = t.decl.name
      const end = this.src.length
      const stub = `fn ${name}.compare(a: ${ts}, b: ${ts}): int {\n  panic("${name}.compare is not written yet")\n}`
      this.err(`'${op}' is not defined for ${ts}: it has no order`, e.span, [
        `give it one with a compare method (the Ord trait): negative if a comes first, 0 if equal, positive after`,
        `  fn ${name}.compare(a: ${ts}, b: ${ts}): int`,
        'or compare a field: `a.x < b.x`',
      ], this.ctx.prelude || !this.src || this.fns.has(`${name}.compare`) ? undefined : { span: { s: end, e: end }, text: `${this.src.endsWith('\n') ? '' : '\n'}\n${stub}\n`, label: `add ${name}.compare` })
    }
    if ((op === '==' || op === '!=') && t.k === 'struct' && t.opaque && !t.opaque.bounds.includes('Eq')) {
      this.err(`'${op}' needs ${typeStr(t)}: Eq`, e.span, [`${t.opaque.fn} does not say that ${typeStr(t)} can be compared`, `add the bound: \`${typeStr(t)}: ${[...t.opaque.bounds, 'Eq'].join(' + ')}\``], this.boundFix(t, 'Eq'))
    }
    if ((op === '==' || op === '!=') && (t.k === 'enum' || t.k === 'struct' || t.k === 'array')) {
      const bad = this.userMethod(t, 'equals') ? undefined : this.incomparable(t)
      if (bad) this.err(`'${op}' is not defined for ${typeStr(t)}: it contains ${bad}, which has no equality`, e.span, ['compare the parts you care about, or use `match`'])
      const eq = this.spent([l, r], (o) => this.eqVal(o[0], o[1]), [e.l, e.r])
      return op === '==' ? eq : un('i32.eqz', eq, BOOL)
    }
    const notes = t.k === 'enum' || t.k === 'struct' ? ['`<` and `>` are not defined for structs and enums; compare a field, or use `match`'] : []
    this.err(`'${op}' is not defined for ${typeStr(t)}`, e.span, notes)
  }

  /**
   * Integer + - * with overflow detection. Overflow is an error in Tin, never
   * a silent wrap: constants are checked at compile time, the rest at run time.
   */
  /** Where a run-time check is, for its panic: line * 4096 + column (1-based; the column counts characters and stops
   *  at 4095). 0 in the standard library, whose checks report the function instead (\`in sum<int>\`). */
  siteOf(span: Span): number {
    if (this.ctx?.prelude) return 0
    if (!this.lineStarts) {
      this.lineStarts = [0]
      for (let i = 0; i < this.src.length; i++) if (this.src.charCodeAt(i) === 10) this.lineStarts.push(i + 1)
    }
    const ls = this.lineStarts
    let lo = 0
    let hi = ls.length - 1
    while (lo < hi) {
      const mid = (lo + hi + 1) >> 1
      if (ls[mid] <= span.s) lo = mid
      else hi = mid - 1
    }
    const col = [...this.src.slice(ls[lo], span.s)].length + 1
    return (lo + 1) * 4096 + Math.min(col, 4095)
  }
  lineStarts?: number[]
  overflowCall(span: Span): IR {
    const site = this.siteOf(span)
    return site ? call(this.prelude('__overflow_at'), [int(site)]) : call(this.prelude('__overflow'), [])
  }
  oobCall(i: IR, len: IR, span: Span): IR {
    const site = this.siteOf(span)
    // a call that never returns (both helpers panic): `unreachable` after it tells the C compiler too
    return seq([site ? call(this.prelude('__oob_at'), [i, len, int(site)]) : call(this.prelude('__oob'), [i, len]), { k: 'unreachable', t: NEVER }], NEVER)
  }

  arith(op: string, l: IR, r: IR, span: Span): IR {
    if (l.k === 'int' && r.k === 'int') {
      const v = op === '+' ? l.v + r.v : op === '-' ? l.v - r.v : l.v * r.v
      if (v > 2147483647 || v < -2147483648) this.err(`integer overflow: ${l.v} ${op} ${r.v} does not fit in int (32-bit)`, span, ['int is 32-bit, from -2147483648 to 2147483647: for bigger numbers compute in i64 (i64(x))'])
      return int(v)
    }
    const pre: IR[] = []
    const pure = (x: IR): IR => {
      if (x.k === 'int' || x.k === 'local') return x
      const [setX, tmp] = this.temp(x)
      pre.push(setX)
      return tmp
    }
    const trap = seq([this.overflowCall(span), { k: 'unreachable', t: NEVER }], NEVER)
    // Performance (same semantics): with one constant operand, overflow is one or two
    // compares against a precomputed bound, done before the operation.
    const c = r.k === 'int' ? r.v : l.k === 'int' && op !== '-' ? l.v : undefined
    if (c !== undefined && (op !== '*' || c >= 1)) {
      const x = pure(r.k === 'int' ? l : r)
      if (op === '*' ? c === 1 : c === 0) return seq([...pre, x], INT)
      let bad: IR
      if (op === '+') bad = c > 0 ? bin('i32.gt_s', x, int(2147483647 - c), BOOL) : bin('i32.lt_s', x, int(-2147483648 - c), BOOL)
      else if (op === '-') bad = c > 0 ? bin('i32.lt_s', x, int(-2147483648 + c), BOOL) : bin('i32.gt_s', x, int(2147483647 + c), BOOL)
      else bad = iff(bin('i32.gt_s', x, int(Math.floor(2147483647 / c)), BOOL), { k: 'int', v: 1, t: BOOL }, bin('i32.lt_s', x, int(Math.ceil(-2147483648 / c)), BOOL), BOOL)
      const value = r.k === 'int' ? bin(INT_OPS[op], x, int(c)) : bin(INT_OPS[op], int(c), x)
      return seq([...pre, iff(bad, trap, undefined), value], INT)
    }
    const a = pure(l)
    const b = pure(r)
    if (op === '*' || this.wideOverflow) {
      // the exact result fits in i64; it overflowed int exactly when narrowing changes it (for + and - on hosts
      // without JS: after wasm2c the C compiler makes sxtw/add/cmp of it, shorter than the sign-bit test below;
      // bench/ native spectral −12%, sieve −5%; under V8 the sign-bit test is faster, so tin run keeps it)
      const wop = op === '+' ? 'i64.add' : op === '-' ? 'i64.sub' : 'i64.mul'
      const [setW, w] = this.temp(bin(wop, un('i64.extend_i32_s', a, I64), un('i64.extend_i32_s', b, I64), I64))
      const [setN, n] = this.temp(un('i32.wrap_i64', w, INT))
      return seq([...pre, setW, setN, iff(bin('i64.ne', w, un('i64.extend_i32_s', n, I64), BOOL), trap, undefined), n], INT)
    }
    const [setR, res] = this.temp(bin(INT_OPS[op], a, b))
    // signed overflow shows in the sign bit: (a^r)&(b^r) for +, (a^b)&(a^r) for -
    const x = op === '+' ? bin('i32.and', bin('i32.xor', a, res), bin('i32.xor', b, res)) : bin('i32.and', bin('i32.xor', a, b), bin('i32.xor', a, res))
    return seq([...pre, setR, iff(bin('i32.lt_s', x, int(0), BOOL), trap, undefined), res], INT)
  }

  /** i64 + - * with overflow detection, like `arith` for int. */
  arith64(op: string, l: IR, r: IR, span: Span): IR {
    const c = (x: IR) => (x.k === 'int' ? (x.big ?? BigInt(x.v)) : undefined)
    const lc = c(l)
    const rc = c(r)
    if (lc !== undefined && rc !== undefined) {
      const v = op === '+' ? lc + rc : op === '-' ? lc - rc : lc * rc
      if (v > I64_MAX || v < I64_MIN) this.err(`integer overflow: ${lc} ${op} ${rc} does not fit in i64`, span, ['i64 goes up to 9223372036854775807 and there is no bigger integer type; a float holds bigger values approximately'])
      return { k: 'int', v: Number(v), big: v, t: I64 }
    }
    const k = (n: bigint): IR => ({ k: 'int', v: Number(n), big: n, t: I64 })
    const [setA, a] = this.temp(l)
    const [setB, b] = this.temp(r)
    const [setR, res] = this.temp(bin(op === '+' ? 'i64.add' : op === '-' ? 'i64.sub' : 'i64.mul', a, b, I64))
    let overflowed: IR
    if (op === '*') {
      // a = -1, b = MIN overflows (and MIN / -1 would trap); otherwise check r / a == b
      const minCase = iff(bin('i64.eq', a, k(-1n), BOOL), bin('i64.eq', b, k(I64_MIN), BOOL), { k: 'int', v: 0, t: BOOL }, BOOL)
      const divCheck = iff(un('i64.eqz', a, BOOL), { k: 'int', v: 0, t: BOOL }, bin('i64.ne', bin('i64.div_s', res, a, I64), b, BOOL), BOOL)
      overflowed = iff(minCase, { k: 'int', v: 1, t: BOOL }, divCheck, BOOL)
      // compute the product only after ruling out MIN * -1 (i64.mul itself never traps)
    } else {
      const x = op === '+' ? bin('i64.and', bin('i64.xor', a, res, I64), bin('i64.xor', b, res, I64), I64) : bin('i64.and', bin('i64.xor', a, b, I64), bin('i64.xor', a, res, I64), I64)
      overflowed = bin('i64.lt_s', x, k(0n), BOOL)
    }
    const trap = seq([this.overflowCall(span), { k: 'unreachable', t: NEVER }], NEVER)
    return seq([setA, setB, setR, iff(overflowed, trap, undefined), res], I64)
  }

  /**
   * Units are types. Duration (ms) and Frequency (Hz) only combine in ways that
   * keep the unit meaningful:
   *   same + - same, same < same       -> same, bool
   *   same / same                      -> float (a ratio)
   *   unit * n, n * unit, unit / n     -> unit
   *   n / Duration                     -> Frequency   (1 / 20ms is 50Hz)
   *   n / Frequency                    -> Duration    (1 / 135Hz is a period)
   *   Duration * Frequency             -> float       (how many cycles fit)
   */
  unitOp(op: string, l: IR, r: IR, span: Span): IR {
    const num = (x: IR) => x.t.k === 'int' || x.t.k === 'float'
    const f = (x: IR): IR => (x.t.k === 'int' ? (x.k === 'int' ? { k: 'float', v: x.v, t: FLOAT } : un('f64.convert_i32_s', x, FLOAT)) : as(x, FLOAT))
    const name = (t: Type) => typeStr(t)
    if (isUnit(l.t) && isUnit(r.t)) {
      if (l.t.k === r.t.k) {
        if (op === '+' || op === '-') return bin(FLOAT_OPS[op], l, r, l.t)
        if (op === '/') return bin('f64.div', f(l), this.nonZero(f(r), `x / 0${UNIT_NAMES[l.t.k].u}`), FLOAT)
        if (COMPARES.has(op)) return bin(FLOAT_OPS[op], l, r, BOOL)
        this.err(`'${op}' is not defined for two ${UNIT_NAMES[l.t.k].many}`, span, op === '*' ? [`${name(l.t)} times ${name(l.t)} has no unit here; multiply by a number instead`] : [])
      }
      // Duration (ms) x Frequency (Hz): cycles = ms * hz / 1000
      if (op === '*' && l.t.k !== 'angle' && r.t.k !== 'angle') return bin('f64.div', bin('f64.mul', f(l), f(r), FLOAT), { k: 'float', v: 1000, t: FLOAT }, FLOAT)
      if (l.t.k === 'angle' || r.t.k === 'angle') this.err(`'${op}' cannot combine ${name(l.t)} and ${name(r.t)}`, span, op === '*' || op === '/' ? ['Tin has no angular-velocity unit; take the number out first: `a / 1rad` is plain radians'] : ['an Angle only adds to, subtracts from and compares with another Angle'])
      this.err(`'${op}' cannot combine ${name(l.t)} and ${name(r.t)}`, span, ['they are different units: `1 / x` turns one into the other, and Duration * Frequency is a plain number (cycles)'])
    }
    const unitFirst = isUnit(l.t)
    const [u, n] = unitFirst ? [l, r] : [r, l]
    if (!num(n)) this.err(`'${op}' cannot combine ${name(l.t)} and ${name(r.t)}`, span)
    if (op === '*') return bin('f64.mul', f(l), f(r), u.t)
    if (op === '/' && unitFirst) return bin('f64.div', u, this.nonZero(f(n), `${name(u.t)} / 0`), u.t)
    if (op === '/' && !unitFirst && u.t.k === 'angle') this.err(`'${op}' cannot combine ${name(l.t)} and ${name(r.t)}`, span, ['a number divided by an Angle has no unit in Tin; divide by `1rad` first for plain radians'])
    if (op === '/' && !unitFirst) {
      // n / 20ms = 1000n / 20 Hz ;  n / 135Hz = 1000n / 135 ms
      const k = { k: 'float', v: 1000, t: FLOAT } as IR
      return bin('f64.div', bin('f64.mul', f(n), k, FLOAT), this.nonZero(f(u), `1 / 0${u.t.k === 'duration' ? 'ms' : 'Hz'}`), u.t.k === 'duration' ? FREQUENCY : DURATION)
    }
    const literal = n.k === 'int' || n.k === 'float' ? String(n.v) : 'n'
    const units = [UNIT_NAMES[u.t.k].u, UNIT_NAMES[u.t.k].alt, '1' + UNIT_NAMES[u.t.k].u]
    const notes =
      op === '+' || op === '-' || COMPARES.has(op)
        ? [`a bare number has no unit: write ${literal}${units[0]} or ${literal}${units[1]}, or \`${literal} * ${units[2]}\` to convert a number`]
        : [`to get a plain number out of a ${name(u.t)}, divide by a unit: \`x / ${units[2]}\``]
    this.err(`'${op}' cannot combine ${name(l.t)} and ${name(r.t)}`, span, notes)
  }

  // ── structural equality ────────────────────────────────────────────────
  /** The first part of `t` that can't be compared (a function, an agent, a task), if any. */
  incomparable(t: Type, seen = new Set<string>()): string | undefined {
    switch (t.k) {
      case 'fn':
        return 'a function'
      case 'agent':
        return 'an Agent'
      case 'task':
        return 'a Task'
      case 'array':
        return this.incomparable(t.elem, seen)
      case 'struct':
      case 'enum': {
        if (isResource(t)) return `a resource (${t.decl.name})`
        const key = typeStr(t)
        if (seen.has(key)) return undefined
        seen.add(key)
        const fields = t.k === 'struct' ? t.fields : t.variants.flatMap((v) => v.fields)
        for (const f of fields) {
          const bad = this.incomparable(f.type, seen)
          if (bad) return bad
        }
        return undefined
      }
      default:
        return undefined
    }
  }

  /** `a == b` for any comparable type: values are equal when their parts are. */
  /**
   * The program's own \`fn T.name\` for a struct or enum type, instantiated for \`t\`, unless it is
   * the function being compiled right now (so \`fn P.show(p: P) => "{p}"\` uses the derived one).
   */
  userMethod(t: Type, name: string): IRFunc | undefined {
    if (t.k !== 'struct' && t.k !== 'enum') return undefined
    // (library code keeps the library's own where the program replaced it, as fnNamed does)
    let fd = (this.libraryCode() ? this.fns.get(`std:${t.decl.name}.${name}`) : undefined) ?? this.fns.get(`${t.decl.name}.${name}`)
    // used without being written (\`{x}\`, \`==\`, a map's hashing): on a library type a program's method replaces what the
    // library does or derives only in a program of that one file (the same function is generated once for every file
    // that prints or compares such a value), and then only when it is not generic and takes this type
    if (this.programFn(fd) && this.libType(t) && (this.libFn(`${t.decl.name}.${name}`) || name === 'show' || name === 'equals' || name === 'hash') && !(this.onlyFile(fd!.span) && !fd!.typeParams.length && this.fits(fd!, t, fd!.params.length - 1))) fd = this.libFn(`${t.decl.name}.${name}`)
    // the standard library's own show for Audio (a host handle), Bytes (hex, not the raw string), Json (its text), Pose (joint: angle), and a run's Observation / Policy / StoppedBy
    const hostShow = fd?.prelude && name === 'show' && t.decl.prelude && ['Audio', 'Bytes', 'Json', 'Pose', 'Observation', 'Image', 'Policy', 'StoppedBy'].includes(t.decl.name)
    // a Map or Set is equal to another with the same entries, in any order (and hashes to match)
    const unordered = fd?.prelude && (name === 'equals' || name === 'hash') && t.decl.prelude && (t.decl.name === 'Map' || t.decl.name === 'Set')
    if (!fd || (fd.prelude && !hostShow && !unordered) || fd.params.length < 1) return undefined
    const b = new Map<string, Type>()
    this.matchTE(fd.params[0].type, t, fd.typeParams, b)
    if (!fd.typeParams.every((q) => b.has(q))) return undefined
    const fn = this.instFn(fd, fd.typeParams.map((q) => b.get(q)!), fd.span)
    if (!same(fn.params[0], t)) return undefined
    for (let c: Ctx | undefined = this.ctx; c; c = c.parent) if (c.fn === fn) return undefined
    return fn
  }

  eqVal(a: IR, b: IR): IR {
    const t = a.t
    const custom = this.userMethod(t, 'equals')
    if (custom) {
      if (custom.params.length !== 2 || !same(custom.params[1], t) || custom.ret?.k !== 'bool') {
        this.err(`${typeStr(t)}.equals must be \`fn ${t.k === 'struct' || t.k === 'enum' ? t.decl.name : ''}.equals(a: ${typeStr(t)}, b: ${typeStr(t)}): bool\` to be used by ==`, custom.span ?? { s: 0, e: 0 })
      }
      return call(custom, [a, b])
    }
    switch (t.k) {
      case 'int':
      case 'bool':
      case 'char':
        return bin('i32.eq', a, b, BOOL)
      case 'i64':
        return bin('i64.eq', a, b, BOOL)
      case 'float':
      case 'duration':
      case 'frequency':
      case 'angle':
        return bin('f64.eq', a, b, BOOL)
      case 'string':
        return call(this.prelude('__str_eq'), [a, b])
      case 'void':
        return seq([discard(a), discard(b), { k: 'int', v: 1, t: BOOL }], BOOL)
      case 'array':
        return call(this.prelude('__arr_eq', [t.elem]), [a, b])
      case 'struct':
      case 'enum':
        return call(this.eqFn(t), [a, b])
      default:
        this.err(`internal: no equality for ${typeStr(t)}`, { s: 0, e: 0 })
    }
  }

  /**
   * A hash of a value that agrees with ==: equal values hash the same (Map's index). Mixed
   * further by the caller. A type with its own \`equals\` hashes to a constant unless it also
   * has its own \`hash\`, so == stays the only judge.
   */
  hashVal(v: IR): IR {
    const t = v.t
    const custom = this.userMethod(t, 'hash')
    if (custom && custom.params.length === 1 && custom.ret?.k === 'int') return call(custom, [v])
    switch (t.k) {
      case 'int':
      case 'bool':
      case 'char':
        return as(v, INT)
      case 'i64': {
        const [setX, x] = this.temp(v)
        return seq([setX, un('i32.wrap_i64', bin('i64.xor', x, bin('i64.shr_u', x, { k: 'int', v: 32, big: 32n, t: I64 }, I64), I64), INT)], INT)
      }
      case 'float':
      case 'duration':
      case 'frequency':
      case 'angle': {
        // x + 0.0 turns -0.0 into 0.0, which == treats as equal
        const [setB, b] = this.temp(un('i64.reinterpret_f64', bin('f64.add', as(v, FLOAT), { k: 'float', v: 0, t: FLOAT }, FLOAT), I64))
        return seq([setB, un('i32.wrap_i64', bin('i64.xor', b, bin('i64.shr_u', b, { k: 'int', v: 32, big: 32n, t: I64 }, I64), I64), INT)], INT)
      }
      case 'string':
        return call(this.prelude('__str_hash'), [v])
      case 'array':
        return call(this.prelude('__arr_hash', [t.elem]), [v])
      case 'struct':
      case 'enum':
        if (this.userMethod(t, 'equals')) return seq([discard(v), int(0)], INT)
        return call(this.hashFn(t), [v])
      default:
        return seq([discard(v), int(0)], INT)
    }
  }

  hashFn(t: StructType | EnumType): IRFunc {
    const key = 'hash:' + typeStr(t)
    const cached = this.fnCache.get(key)
    if (cached) return cached
    const fn = this.newFunc(key, [t], INT)
    this.fnCache.set(key, fn)
    const a = local(0, t)
    // h = (h ^ field) * FNV prime, wrapping
    const fold = (h: IR, fields: { off: number; type: Type }[]) =>
      fields.reduce<IR>((acc, f) => bin('i32.mul', bin('i32.xor', acc, this.hashVal(load(a, f.off, f.type)), INT), int(16777619), INT), h)
    if (t.k === 'struct') fn.body = fold(int(-2128831035), t.fields)
    else {
      const tag = load(a, 0, INT)
      fn.body = t.variants.filter((v) => v.fields.length).reduceRight<IR>((rest, v) => iff(bin('i32.eq', tag, int(v.tag), BOOL), fold(tag, v.fields), rest, INT), tag)
    }
    return fn
  }

  eqFn(t: StructType | EnumType): IRFunc {
    const key = 'eq:' + typeStr(t)
    const cached = this.fnCache.get(key)
    if (cached) return cached
    const fn = this.newFunc(key, [t, t], BOOL)
    this.fnCache.set(key, fn)
    const a = local(0, t)
    const b = local(1, t)
    const T = { k: 'int', v: 1, t: BOOL } as IR
    const F = { k: 'int', v: 0, t: BOOL } as IR
    const all = (conds: IR[]): IR => conds.reduceRight((rest, c) => iff(c, rest, F, BOOL), T)
    const fieldsEq = (fields: { off: number; type: Type }[]) => all(fields.map((f) => this.eqVal(load(a, f.off, f.type), load(b, f.off, f.type))))
    if (t.k === 'struct') fn.body = fieldsEq(t.fields)
    else {
      // same variant, then the same payload
      const tag = load(a, 0, INT)
      const byVariant = t.variants.filter((v) => v.fields.length).reduceRight<IR>((rest, v) => iff(bin('i32.eq', tag, int(v.tag), BOOL), fieldsEq(v.fields), rest, BOOL), T)
      fn.body = iff(bin('i32.eq', tag, load(b, 0, INT), BOOL), byVariant, F, BOOL)
    }
    return fn
  }

  /**
   * `approve tool(args)`: show a person the exact call, and run the guarded tool only if they
   * say yes. Gives Ok(result) or Err("denied: ..."); for a tool with no result, true or false.
   * The capability check treats the call like an agent offering the tool: approved first.
   */
  checkApprove(e: Extract<Expr, { k: 'approve' }>): IR {
    let c = e.call as Extract<Expr, { k: 'call' }>
    // approve x402.pay(offer): a guarded tool of a module imported with a name is called by its full name
    if (c.callee.k === 'field') {
      const f = c.callee
      if (f.obj.k !== 'ident' || !this.modules.has(f.obj.name) || this.lookup(f.obj.name, f.obj.span)) this.err('`approve` takes a call to a guarded tool by name: `approve deleteFile(path)`, or `approve m.deleteFile(path)` for one of module m', c.span)
      c = { ...c, callee: { k: 'ident', name: `${f.obj.name}.${f.name}`, span: { s: f.obj.span.s, e: f.span.e } } }
    }
    const decl = c.callee.k === 'ident' && !this.lookup(c.callee.name, c.callee.span) ? this.plainFn(c.callee.name, c.callee.span, c.args.length) : undefined
    if (!decl?.guarded) this.err('`approve` is for calling a `guarded tool fn` directly; other calls need no approval', c.span)
    this.useFn(decl, c.span)
    if (c.args.length !== decl.params.length) this.err(`${decl.name} takes ${decl.params.length} argument(s), found ${c.args.length}`, c.span)
    const fn = this.instFn(decl, [], c.span)
    const temps = c.args.map((a, i) => this.temp(this.arg(a, fn.params[i])))
    const shown = temps.map(([, t]) => this.show(t, e.span, true))
    let desc: IR = this.str(`${decl.name}(`)
    shown.forEach((sh, i) => {
      if (i) desc = this.concat(desc, this.str(', '))
      desc = this.concat(desc, sh)
    })
    desc = this.concat(desc, this.str(')'))
    const asked = this.approveVia ? call(this.prelude(this.approveVia), [this.str(decl.name), desc]) : this.host('approve_call', [this.str(decl.name), desc])
    const run: IR = { k: 'call', fn, args: temps.map(([, t]) => t), t: fn.ret, approved: true }
    const sets = temps.map(([set]) => set)
    if (fn.ret.k === 'void' || fn.ret.k === 'never') return seq([...sets, iff(asked, seq([run, { k: 'int', v: 1, t: BOOL }], BOOL), { k: 'int', v: 0, t: BOOL }, BOOL)], BOOL)
    const resultDecl = this.types.get('Result')!
    const rt = this.instType(resultDecl, [fn.ret, STR])
    const ok = this.construct(this.variantNamed('Ok', rt)!, [run], rt, e.span, true)
    const err = this.construct(this.variantNamed('Err', rt)!, [this.str(`denied: ${decl.name}`)], rt, e.span, true)
    return seq([...sets, iff(asked, ok, err, rt)], rt)
  }

  /** A unit divisor: zero would make an infinite Duration or Frequency (a busy loop), so it panics. */
  nonZero(d: IR, what: string): IR {
    if (d.k === 'float' && d.v !== 0) return d
    const [setD, v] = this.temp(d)
    return seq([setD, iff(bin('f64.eq', v, { k: 'float', v: 0, t: FLOAT }, BOOL), this.panic(`division by zero: ${what}`), undefined), v], FLOAT)
  }

  /** Array element access with a bounds check. Returns setup code and the element address. */
  element(e: Extract<Expr, { k: 'index' }>, checked?: IR): { pre: IR[]; addr: IR; elem: Type } {
    const path = this.ctx?.hoisted && this.fieldPath(e.obj)
    const h = path ? this.ctx.hoisted!.get(path) : undefined
    if (h) {
      // the loop around us read this array's length and data once; the bounds check stays
      const elem = (h.data.t as Extract<Type, { k: 'array' }>).elem
      const [setI, i] = this.temp(this.coerce(this.checkExpr(e.idx, INT), INT, e.idx.span))
      const len = as(h.len, INT)
      const check = iff(bin('i32.ge_u', i, len, BOOL), this.oobCall(i, len, e.span), undefined)
      return { pre: [setI, check], addr: bin('i32.add', as(h.data, INT), bin('i32.mul', i, int(elemSize(elem)))), elem }
    }
    const obj = checked ?? this.checkExpr(e.obj)
    if (obj.t.k !== 'array') {
      const notes = obj.t.k === 'string' ? ['positions count bytes: s.charAt(i) is the character that starts at byte i (a string), s.chars()[i] the i-th character (a char)'] : [`[...] reads an item of an array (xs[i]) or a Map (m[key]); a value of type ${typeStr(obj.t)} has no items`]
      // only s[0] means the same whether positions count bytes or characters
      const fix = obj.t.k === 'string' && this.text(e.idx.span) === '0' ? { span: e.span, text: `${this.text(e.obj.span)}.charAt(0)`, label: 'use charAt' } : undefined
      this.err(`cannot index into ${typeStr(obj.t)}`, e.span, notes, fix)
    }
    const elem = obj.t.elem
    const [setA, a] = this.temp(obj)
    const [setI, i] = this.temp(this.coerce(this.checkExpr(e.idx, INT), INT, e.idx.span))
    const len = load(a, 0, INT)
    const check = iff(bin('i32.ge_u', i, len, BOOL), this.oobCall(i, len, e.span), undefined)
    const addr = bin('i32.add', load(a, 8, INT), bin('i32.mul', i, int(elemSize(elem))))
    // \`p.xs[p.next()]\`: an index that changes the array's variable runs before the array is found
    return { pre: [...(this.changesPlace(e.obj, e.idx) ? [setI, setA] : [setA, setI]), check], addr, elem }
  }

  /**
   * \`T + a + b …\`, a new value of the place T (\`x\`, \`s.f\`, \`xs[i]\`, \`calls[i].args\`) that could be made by appending to
   * T's string in place: the T it starts with and the pieces after it. T's variable appears in no piece, so none reads
   * or changes it.
   */
  appendChain(value: Expr, target: Expr): { first: Expr; pieces: Expr[] } | undefined {
    if (this.ctx.raw || !this.fns.has('__raw_str_append') || value.k !== 'binary' || value.op !== '+') return undefined
    const root = this.rootName(target)
    if (root === undefined) return undefined
    const names = new Set([root])
    const pieces: Expr[] = []
    let l: Expr = value
    while (l.k === 'binary' && l.op === '+') {
      if (mentions(l.r, names)) return undefined
      pieces.unshift(l.r)
      l = l.l
    }
    return samePlace(l, target) ? { first: l, pieces } : undefined
  }

  /**
   * The T an in-place append starts from, or undefined to build a new string. A piece after the first runs once T's
   * buffer has been appended to, and maybe moved, so none of those may leave the statement (see piecesFirst). A panic
   * leaves it too, and where one is caught and the program goes on (catchPanics) a field or an item may be somebody
   * else's data, dropped by whoever caught it (a native ws hub drops the connection's): it would be left on the old
   * block and freed twice. A variable dies with the frame that panicked (no `inout` string exists, and a closure cannot
   * assign what it captured), so only fields and items build a new string there.
   */
  appendStart(value: Expr, target: Expr): Expr | undefined {
    if (this.catchPanics && target.k !== 'ident') return undefined
    const chain = this.appendChain(value, target)
    return chain && !chain.pieces.slice(1).some(leaves) ? chain.first : undefined
  }

  /**
   * \`out = out + line + read(f)?\`: a piece after the first may leave the statement (\`?\`, return, break, continue), so
   * every piece is run into a hidden local first, in order, and the appends follow once nothing can leave. Only for a
   * variable or a field of one: an item is found (and its bounds checked) before the pieces run, so it keeps that order
   * and builds a new string.
   */
  piecesFirst(e: Extract<Expr, { k: 'assign' }>): IR | undefined {
    const chain = this.appendChain(e.value, e.target)
    if (!chain || !chain.pieces.slice(1).some(leaves) || hasIndex(e.target) || this.placeType(e.target)?.k !== 'string') return undefined
    const lets: Stmt[] = []
    const held = chain.pieces.map((p): Expr => {
      const name = `piece$${++this.entryCount}`
      this.holdTypes.set(name, STR)
      lets.push({ k: 'let', name, mutable: false, value: p, span: p.span })
      return { k: 'ident', name, span: p.span }
    })
    const rebuild = (v: Expr, i: number): Expr => (v.k === 'binary' && i >= 0 ? { ...v, l: rebuild(v.l, i - 1), r: held[i] } : v)
    return this.checkExpr({ k: 'block', span: e.span, stmts: [...lets, { k: 'expr', e: { ...e, value: rebuild(e.value, held.length - 1) }, span: e.span }] }, VOID)
  }

  /** The value of \`T = T + a …\` for a field or item T, whose string is read by buffer: the pieces are appended to it. */
  appendedValue(value: Expr, first: Expr, buffer: IR): IR {
    const saved = this.appendTo
    this.appendTo = { ctx: this.ctx, id: -1 }
    this.appended.add(buffer)
    this.prechecked.set(first, buffer)
    try {
      return this.coerce(this.checkExpr(value, STR), STR, value.span)
    } finally {
      this.prechecked.delete(first)
      this.appendTo = saved
    }
  }

  /**
   * \`m[k] = { k = "…"; 1 }\`, \`m[s.name] += bump(&s)\`: the map takes the key after the value has run, so a value that
   * changes what the key is read from would free or rewrite it first. Then the keys and indexes are bound to hidden
   * locals before the value, as the source orders them. Undefined for every other assignment.
   */
  keyBeforeValue(e: Extract<Expr, { k: 'assign' }>): IR | undefined {
    const target = e.target
    if (this.ctx.raw || target.k !== 'index') return undefined
    const m = this.placeType(target.obj)
    if (!m || !isMap(m) || !this.overlaps(this.lentPaths(target.idx), this.changedPaths(e.value))) return undefined
    const lets: Stmt[] = []
    const bound = this.bindKeys(target, lets)
    if (!lets.length) return undefined
    // the left side of \`x += v\` is the target itself
    const value = e.value.k === 'binary' && e.value.l === target ? { ...e.value, l: bound } : e.value
    return this.checkExpr({ k: 'block', span: e.span, stmts: [...lets, { k: 'expr', e: { ...e, target: bound, value }, span: e.span }] }, VOID)
  }

  checkAssign(e: Extract<Expr, { k: 'assign' }>): IR {
    const target = e.target
    const keyed = this.keyBeforeValue(e)
    if (keyed) return keyed
    const bound = this.piecesFirst(e)
    if (bound) return bound
    if (target.k === 'ident') {
      const v = this.lookup(target.name, target.span)
      if (!v) this.err(`unknown variable '${target.name}'`, target.span)
      if (v.inout && isResource(v.type)) this.err(`'${target.name}' is a resource the caller holds too; it cannot be replaced here`, target.span, ['change its fields (every holder sees them), or return a new one'])
      if (v.inout) {
        // replacing an inout argument writes the new value into the caller's storage
        const nv = this.own(e.value, this.coerce(this.checkExpr(e.value, v.type), v.type, e.value.span), true)
        const [setN, n] = this.temp(nv)
        return seq([setN, this.replaceInPlace(local(v.local, v.type), n)])
      }
      if (!v.mutable) {
        // the item of a for loop or a match binding: say so, and how to change the real thing
        if (v.loopOf || v.matched) this.mutableRoot(target, 'change')
        const fix = v.letAt !== undefined && this.src.startsWith('let', v.letAt) ? { span: { s: v.letAt, e: v.letAt + 3 }, text: 'var', label: `declare ${target.name} with var` } : undefined
        this.err(`'${target.name}' is immutable`, target.span, [`declare it with \`var ${target.name} = ...\` to allow reassignment: only the keyword changes, \`let ${target.name}\` becomes \`var ${target.name}\``], fix)
      }
      const saved = this.appendTo
      if (v.type.k === 'string' && this.appendStart(e.value, target)) this.appendTo = { ctx: this.ctx, id: v.local }
      let nv: IR
      try {
        nv = this.own(e.value, this.coerce(this.checkExpr(e.value, v.type), v.type, e.value.span), true)
      } finally {
        this.appendTo = saved
      }
      if (!isOwnedT(v.type) || this.ctx.raw) return set(v.local, nv)
      // appended in place: the old value is the new one (or the append freed it)
      if (this.appended.has(nv)) return set(v.local, nv)
      // the old value was this var's alone: free it once the new one is ready
      const [setN, n] = this.temp(nv)
      return seq([setN, this.dropVal(local(v.local, v.type)), set(v.local, n)])
    }
    if (target.k === 'field' || target.k === 'index') this.mutableRoot(target.obj, 'change')
    // \`xs[i] = grow(&xs)\`: a value that changes the target's variable runs before the place it goes to is found
    const compound = e.value.k === 'binary' && e.value.l === target ? e.value : undefined
    let first = (target.k === 'field' || target.k === 'index') && this.changesPlace(target, e.value)
    const moved = e.value.k === 'binary' && e.value.l === target ? e.value.r : e.value
    // \`ps[pick()].name += s\`: the place is read and written, and its index must run once
    if ((first && this.changesPlace(target, moved)) || (compound && !this.ctx.raw && this.computedIndex(target) && !this.indexedOnce(target))) {
      // \`xs[at()].f = grow(&xs)\`: the indexes and keys are still computed before the value, left to right
      const lets: Stmt[] = []
      const bound = this.bindKeys(target, lets)
      if (lets.length) {
        const value = e.value.k === 'binary' && e.value.l === target ? { ...e.value, l: bound } : e.value
        return this.checkExpr({ k: 'block', span: e.span, stmts: [...lets, { k: 'expr', e: { ...e, target: bound, value }, span: e.span }] }, VOID)
      }
    }
    if (target.k === 'field') {
      const obj = this.checkExpr(target.obj)
      if (obj.t.k !== 'struct') this.err(`cannot assign to a field of ${typeStr(obj.t)}`, target.span)
      const f = obj.t.fields.find((f) => f.name === target.name && (this.ctx?.prelude || !f.name.startsWith('__')))
      if (!f) this.err(`${obj.t.name} has no field '${target.name}'`, target.span)
      const start = f.type.k === 'string' ? this.appendStart(e.value, target) : undefined
      if (start) {
        const [setO, o] = this.temp(obj)
        // the append took the field's old string (or freed it): the result takes its place
        return seq([setO, store(o, f.off, this.appendedValue(e.value, start, load(o, f.off, f.type)))])
      }
      let nv = this.own(e.value, this.coerce(this.checkExpr(e.value, f.type), f.type, e.value.span), true)
      // r.headers = … on a Response: a sink for request taint (B3)
      if (f.name === 'headers' && this.isResponse(obj.t) && this.fns.has('__responseHeaders')) nv = call(this.prelude('__responseHeaders'), [nv])
      if ((!isOwnedT(f.type) || this.ctx.raw) && !first) return store(obj, f.off, nv)
      const [setO, o] = this.temp(obj)
      const [setN, n] = this.temp(nv)
      const old = isOwnedT(f.type) && !this.ctx.raw ? [this.dropVal(load(o, f.off, f.type))] : []
      return seq([...(first ? [setN, setO] : [setO, setN]), ...old, store(o, f.off, n)])
    }
    if (target.k === 'index') {
      const obj = this.checkExpr(target.obj)
      // m[k] = v is m.set(k, v)
      if (isMap(obj.t)) {
        if (first) {
          const name = `hold$${++this.entryCount}`
          this.holdTypes.set(name, (obj.t as StructType).args![1])
          const held: Expr = { k: 'ident', name, span: e.value.span }
          return this.checkExpr({ k: 'block', span: e.span, stmts: [{ k: 'let', name, mutable: false, value: e.value, span: e.value.span }, { k: 'expr', e: { ...e, value: held }, span: e.span }] }, VOID)
        }
        this.origin.set(obj, target.obj)
        // r.headers[k] = v on a Response: a response header, a sink for request taint (B3)
        const hv = (a: Expr): Expr => (obj.k === 'load' && this.isResponse(obj.p.t) && target.obj.k === 'field' && target.obj.name === 'headers' && this.fns.has('__headerValue') ? { k: 'call', callee: { k: 'ident', name: 'lib::__headerValue', span: a.span }, args: [a], span: a.span } : a)
        return this.callFn(this.syntaxMethod('Map.set', obj.t, 2, e.span)!, [obj, hv(target.idx), hv(e.value)], VOID, e.span)
      }
      // the index is still read first; the array and the element after the value
      let early: IR[] = []
      if (first) {
        const [setK, k] = this.temp(this.coerce(this.checkExpr(target.idx, INT), INT, target.idx.span))
        this.prechecked.set(target.idx, k)
        early = [setK]
      }
      const { pre, addr, elem } = this.element(target, obj)
      this.prechecked.delete(target.idx)
      const start = elem.k === 'string' ? this.appendStart(e.value, target) : undefined
      if (start) {
        const [setP, p] = this.temp(addr)
        return seq([...pre, setP, store(p, 0, this.appendedValue(e.value, start, load(p, 0, elem)))])
      }
      // a number changed in place reads the target once, so only its right side can change the array first
      if (compound && !isOwnedT(elem)) first = this.changesPlace(target, compound.r)
      // xs[i] += v (the parser made it xs[i] = xs[i] + v, sharing the target node): index once
      if (!isOwnedT(elem) && compound) {
        // \`xs[i] += grow(&xs)\`: the right side runs before the element is found
        let right: IR[] = []
        if (first) {
          const [setR, r] = this.temp(this.checkExpr(compound.r, elem))
          this.prechecked.set(compound.r, r)
          right = [setR]
        }
        const [setP, p] = this.temp(addr)
        this.prechecked.set(target, loadEl(p, 0, elem))
        const nv = this.coerce(this.checkExpr(e.value, elem), elem, e.value.span)
        this.prechecked.delete(target)
        this.prechecked.delete(compound.r)
        return seq([...early, ...right, ...pre, setP, storeEl(p, 0, nv, elem)])
      }
      const nv = this.own(e.value, this.coerce(this.checkExpr(e.value, elem), elem, e.value.span), true)
      if ((!isOwnedT(elem) || this.ctx.raw) && !first) return seq([...pre, storeEl(addr, 0, nv, elem)])
      const [setA, at] = this.temp(addr)
      const [setN, n] = this.temp(nv)
      if (!first) return seq([...pre, setA, setN, this.dropVal(load(at, 0, elem)), store(at, 0, n)])
      const old = isOwnedT(elem) ? [this.dropVal(load(at, 0, elem))] : []
      return seq([...early, setN, ...pre, setA, ...old, storeEl(at, 0, n, elem)])
    }
    this.err('cannot assign to this expression', target.span)
  }

  checkFor(e: Extract<Expr, { k: 'for' }>): IR {
    return this.scoped(() => {
      const items: IR[] = []
      let cond: IR
      let step: IR
      let pre: IR[] = []
      let snapshotLocal: IR | undefined
      if (e.end) {
        const start = this.coerce(this.checkExpr(e.iter, INT), INT, e.iter.span)
        const [setEnd, end] = this.temp(this.coerce(this.checkExpr(e.end, INT), INT, e.end.span))
        const i = this.declare(e.name, INT, false)
        items.push(set(i.local, start), setEnd)
        cond = bin('i32.lt_s', local(i.local, INT), end, BOOL)
        step = set(i.local, bin('i32.add', local(i.local, INT), int(1)))
      } else {
        // The loop borrows the array. Only a var the body might change is snapshotted (and freed after).
        const lent = this.jsonLent(e)
        if (lent) items.push(...lent.sets)
        const raw = lent ? lent.arr : this.checkExpr(e.iter)
        const changed = !lent && this.changedUnder(e.iter, e.body)
        const user = this.userIteration(e, raw.t)
        if (user) return user
        if (isMap(raw.t) || isSet(raw.t)) {
          // for k in m, for k, v in m, for x in set: walk the entries in insertion order.
          // The loop borrows the map; a var the body might change is snapshotted (and freed after).
          const snap = !this.ctx.raw && changed
          const [setW, w] = this.temp(snap ? this.copyVal(raw) : raw)
          if (snap || this.ownedIter(e.iter, raw)) snapshotLocal = w
          const field = (o: IR, name: string) => {
            const f = (o.t as StructType).fields.find((f) => f.name === name)!
            return load(o, f.off, f.type)
          }
          const set_ = isSet(raw.t)
          const m = set_ ? field(w, '__map') : w
          const [setK, ks] = this.temp(field(m, '__keys'))
          const [setV, vs] = this.temp(field(m, '__vals'))
          const kt = (ks.t as Extract<Type, { k: 'array' }>).elem
          const vt = (vs.t as Extract<Type, { k: 'array' }>).elem
          const [setI, i] = this.temp(int(0))
          const at = (arr: IR, t: Type) => load(bin('i32.add', load(arr, 8, INT), bin('i32.mul', i, int(sizeOf(t)))), 0, t)
          items.push(setW, setK, setV, setI)
          if (e.index && set_) {
            const ix = this.declare(e.index, INT, false)
            pre.push(set(ix.local, i))
          } else if (e.index) {
            const k = this.declare(e.index, kt, false)
            pre.push(set(k.local, at(ks, kt)))
          }
          const x = e.index && !set_ ? this.declare(e.name, vt, false) : this.declare(e.name, kt, false)
          if (e.index && !set_) x.loopOf = { iter: this.text(e.iter.span), index: e.index, map: true }
          pre.push(set(x.local, e.index && !set_ ? at(vs, vt) : at(ks, kt)))
          cond = bin('i32.lt_s', i, load(ks, 0, INT), BOOL)
          step = set((i as any).id, bin('i32.add', i, int(1)))
        } else {
        const snapshot = !this.ctx.raw && raw.t.k === 'array' && changed
        const arr = snapshot ? this.copyVal(raw) : raw
        if (arr.t.k !== 'array') {
          const fix = arr.t.k === 'string' ? { span: { s: e.iter.span.e, e: e.iter.span.e }, text: '.chars()', label: 'iterate over its characters' } : undefined
          this.err(`cannot iterate over ${typeStr(arr.t)}`, e.iter.span, arr.t.k === 'string' ? ['walk a string by character with `for c in s.chars()`'] : ['`for` works on arrays and ranges: `for x in xs` or `for i in 0..n`'], fix)
        }
        const elem = arr.t.elem
        const [setA, a] = this.temp(arr)
        if (snapshot || (!lent && this.ownedIter(e.iter, raw))) snapshotLocal = a
        const [setI, i] = this.temp(int(0))
        if (e.index) {
          // the index is a fresh int each pass; the loop's own counter can't be changed through it
          const ix = this.declare(e.index, INT, false)
          pre.push(set(ix.local, i))
        }
        const x = this.declare(e.name, elem, false)
        x.loopOf = { iter: this.text(e.iter.span), index: e.index }
        items.push(setA, setI)
        cond = bin('i32.lt_s', i, lent ? lent.len : load(a, 0, INT), BOOL)
        pre = [...pre, set(x.local, loadEl(bin('i32.add', load(a, 8, INT), bin('i32.mul', i, int(elemSize(elem)))), 0, elem))]
        step = set((i as any).id, bin('i32.add', i, int(1)))
        }
      }
      const hoist = this.hoistArrays([e.body], [e.name, e.index])
      items.push(...hoist.sets)
      // \`return\` and \`?\` in the body free what the loop walks and owns (\`break\` and \`continue\` stay inside the loop,
      // which frees it below)
      if (snapshotLocal) (this.ctx.frames ??= []).push([{ name: '_', type: snapshotLocal.t, local: (snapshotLocal as Extract<IR, { k: 'local' }>).id, mutable: false, owned: true }])
      this.ctx.loops++
      ;(this.ctx.loopFrames ??= []).push(this.ctx.frames?.length ?? 0)
      const body = this.fuelled(discard(this.checkExpr(e.body, VOID)))
      this.ctx.loopFrames.pop()
      this.ctx.loops--
      if (snapshotLocal) this.ctx.frames!.pop()
      hoist.done()
      items.push({ k: 'loop', cond, body: seq([...pre, body]), step, t: VOID })
      if (snapshotLocal) items.push(this.dropVal(snapshotLocal))
      return seq(items)
    })
  }

  /** \`for x in f()\`, \`for x in [a, b]\`: a new array or map the loop walks belongs to the loop, freed after it. */
  ownedIter(iter: Expr, ir: IR): boolean {
    return !this.ctx.raw && !this.ctx.inSpawn && isOwnedT(ir.t) && !this.placeLike(iter)
  }

  /**
   * \`for x in v\` over a program's own type. A type with \`fn T.next(it: inout T): Option<E>\` is an
   * iterator: the loop works on a copy of v and calls next until None. A type with
   * \`fn T.iter(x: T): I\` is iterable: the loop walks v.iter() (an array, a Map, a Set or an iterator).
   * Rewritten to ordinary Tin, so ownership, break and continue work as they do anywhere.
   */
  userIteration(e: Extract<Expr, { k: 'for' }>, t: Type): IR | undefined {
    if ((t.k !== 'struct' && t.k !== 'enum') || isMap(t) || isSet(t) || t.decl.name.startsWith('()')) return undefined
    const sp = e.iter.span
    const id = (name: string): Expr => ({ k: 'ident', name, span: sp })
    const next = this.syntaxMethod(`${receiverName(t)}.next`, t, 0, sp)
    const iter = this.syntaxMethod(`${receiverName(t)}.iter`, t, 0, sp)
    if (!next && iter) {
      const call: Expr = { k: 'call', callee: { k: 'field', obj: e.iter, name: 'iter', span: sp }, args: [], span: sp }
      return this.checkFor({ ...e, iter: call })
    }
    if (!next) {
      this.err(`cannot iterate over ${typeStr(t)}`, sp, [
        `give it \`fn ${t.decl.name}.next(it: inout ${typeStr(t)}): Option<Item>\` (an iterator), or \`fn ${t.decl.name}.iter(x: ${typeStr(t)}): Item[]\` (a collection)`,
      ])
    }
    if (!next.params[0]?.inout || next.params.length !== 1) {
      this.err(`${t.decl.name}.next must take the iterator as \`inout\` and nothing else: \`fn ${t.decl.name}.next(it: inout ${typeStr(t)}): Option<Item>\``, sp)
    }
    const n = this.lambdaCount++
    const it = `it$${n}`
    const counter = `i$${n}`
    const stmts: Stmt[] = [{ k: 'let', name: it, mutable: true, value: e.iter, span: sp }]
    if (e.index) stmts.push({ k: 'let', name: counter, mutable: true, value: { k: 'int', v: 0, span: sp }, span: sp })
    const armBody: Stmt[] = []
    if (e.index) {
      armBody.push({ k: 'let', name: e.index, mutable: false, value: id(counter), span: sp })
      armBody.push({ k: 'expr', e: { k: 'assign', target: id(counter), value: { k: 'binary', op: '+', l: id(counter), r: { k: 'int', v: 1, span: sp }, span: sp }, span: sp }, span: sp })
    }
    armBody.push({ k: 'expr', e: e.body, span: e.body.span })
    const step: Expr = { k: 'call', callee: { k: 'field', obj: id(it), name: 'next', span: sp }, args: [], span: sp }
    const m: Expr = {
      k: 'match', subject: step, span: sp,
      arms: [
        { pat: { k: 'variant', name: 'Some', positional: true, args: [{ field: '0', pat: { k: 'bind', name: e.name, span: sp }, span: sp }], span: sp }, body: { k: 'block', stmts: armBody, span: e.body.span } },
        { pat: { k: 'variant', name: 'None', positional: false, args: [], span: sp }, body: { k: 'break', span: sp } },
      ],
    }
    stmts.push({ k: 'expr', e: { k: 'while', cond: { k: 'bool', v: true, span: sp }, body: { k: 'block', stmts: [{ k: 'expr', e: m, span: sp }], span: sp }, span: e.span }, span: e.span })
    // the standard library's own iterators (WsConn) are known to return an Option; userMethod skips prelude methods
    const nt = this.userMethod(t, 'next')?.ret
    if (!next?.prelude && (!nt || nt.k !== 'enum' || nt.decl.name !== 'Option')) this.err(`${t.decl.name}.next must return an Option: Some(item) for each item, then None`, sp, [`found ${nt ? typeStr(nt) : 'no return type'}`])
    return discard(this.checkExpr({ k: 'block', stmts, span: e.span }, VOID))
  }

  // ── construction ───────────────────────────────────────────────────────
  inferFields(decl: TypeDecl, fdecls: FieldDecl[], given: Arg[], hint: Type | undefined, span: Span): { type: StructType | EnumType; values: IR[] } {
    const tps = decl.typeParams
    const b = new Map<string, Type>()
    if (hint && (hint.k === 'struct' || hint.k === 'enum') && hint.decl === decl) tps.forEach((p, i) => b.set(p, hint.args[i]))
    const values = fdecls.map((f, i) => {
      const a = given[i]
      if (!this.unbound(f.type, tps, b)) return this.ownPart(a, this.arg(a, this.resolveType(f.type, b)))
      const ir = isIR(a) ? a : this.checkExpr(a)
      this.matchTE(f.type, ir.t, tps, b)
      return this.ownPart(a, ir)
    })
    for (const p of tps) {
      if (!b.has(p)) {
        const example = decl.name === 'Result' ? 'var r: Result<int, string> = Err("not yet")' : decl.name === 'Option' ? 'var o: Option<int> = None' : `let x: ${decl.name}<...> = ...`
        this.err(`cannot infer the type parameter ${p} of ${decl.name} here`, span, [`nothing here says what ${p} is; write the full type: \`${example}\``])
      }
    }
    return { type: this.instType(decl, tps.map((p) => b.get(p)!)), values }
  }

  build(type: Type, size: number, tag: number | undefined, fields: { off: number; type: Type }[], values: IR[], spans: Span[], leaving = false): IR {
    // a value that may leave (\`Ok(f()?)\`) runs before the block is allocated, so leaving it leaves no block behind
    let first: IR[] = []
    if (leaving) ({ sets: first, vals: values } = this.inOrder(values, values.map(() => true)))
    const [setP, p] = this.temp({ k: 'alloc', size: int(size), t: type })
    const items = [...first, setP]
    if (tag !== undefined) items.push(store(p, 0, int(tag)))
    fields.forEach((f, i) => items.push(store(p, f.off, this.coerce(values[i], f.type, spans[i]))))
    return seq([...items, p], type)
  }

  construct(v: { decl: TypeDecl; index: number }, args: Arg[], hint: Type | undefined, span: Span, positional: boolean, names?: string[]): IR {
    const vd = (v.decl.def as { k: 'enum'; variants: any[] }).variants[v.index] as { name: string; positional: boolean; fields: FieldDecl[] }
    const shape = vd.positional ? `${vd.name}(${vd.fields.map((f) => typeStr2(f.type)).join(', ')})` : `${vd.name} { ${vd.fields.map((f) => f.name + ': ...').join(', ')} }`
    let given: Arg[] = args
    if (names) {
      if (vd.positional && vd.fields.length) this.err(`${vd.name} takes positional values: ${shape}`, span)
      given = vd.fields.map((f) => {
        const i = names.indexOf(f.name)
        if (i < 0) this.err(`missing field '${f.name}' in ${vd.name}`, span)
        return args[i]
      })
      for (const n of names) if (!vd.fields.some((f) => f.name === n)) this.err(`${vd.name} has no field '${n}'`, span)
    } else if (vd.fields.length !== args.length || (vd.fields.length > 0 && positional !== vd.positional)) {
      this.err(vd.fields.length ? `${vd.name} is built like this: ${shape}` : `${vd.name} takes no values`, span)
    }
    const before = this.exits
    const { type, values } = this.inferFields(v.decl, vd.fields, given, hint, span)
    const variant = (type as EnumType).variants?.[v.index]
    // the enum itself failed to check (an unknown field type, reported already): nothing to build
    if (!variant) throw new TinError(`${vd.name} cannot be built: its type '${v.decl.name}' has an error`, span)
    if (!variant.fields.length) {
      return { k: 'data', id: this.blob('unit:' + variant.tag, () => ({ bytes: i32le(variant.tag), relocs: [] })), t: type }
    }
    return this.build(type, variant.size, variant.tag, variant.fields, values, given.map((a) => (isIR(a) ? span : a.span)), this.exits !== before)
  }

  checkStructLit(e: Extract<Expr, { k: 'structLit' }>, hint?: Type): IR {
    const names = e.fields.map((f) => f.name)
    const di = names.findIndex((n, i) => names.indexOf(n) !== i)
    if (di > 0) {
      const f = e.fields[di]
      // removed only when both say the same: otherwise the writer picks (in JavaScript the last one wins)
      const twin = e.fields.slice(0, di).some((g) => g.name === f.name && this.text(g.value.span) === this.text(f.value.span))
      this.err(`field '${f.name}' given twice`, f.span, [`a literal gives each field once: keep the value you mean`], twin ? { span: { s: e.fields[di - 1].value.span.e, e: f.value.span.e }, text: '', label: `remove the second ${f.name}` } : undefined)
    }
    const variant = this.variantNamed(e.name, hint)
    if (variant) return this.construct(variant, e.fields.map((f) => f.value), hint, e.span, false, names)
    const decl = this.inNs(this.types, e.name)
    if (decl?.prelude && e.name === 'Set' && !this.ctx.prelude) this.err('a Set is made with newSet() or setOf([...])', e.span, ['give the item type where it goes: `var s: Set<string> = newSet()`'], e.fields.length ? undefined : { span: e.span, text: 'newSet()', label: 'use newSet()' })
    if (decl?.prelude && e.name === 'Map' && !this.ctx.prelude) this.err('a Map is made with newMap()', e.span, ['give the key and value types where it goes: `var m: Map<string, int> = newMap()`'], e.fields.length ? undefined : { span: e.span, text: 'newMap()', label: 'use newMap()' })
    if (!decl) this.err(`unknown type '${e.name}'`, e.span)
    if (decl.def.k !== 'struct') this.err(`'${e.name}' is a sum type; build one of its variants: ${decl.def.variants.map((v) => v.name).join(', ')}`, e.span)
    const fdecls = decl.def.fields
    for (const f of e.fields) {
      if (fdecls.some((d) => d.name === f.name)) continue
      const unused = fdecls.filter((d) => !e.fields.some((g) => g.name === d.name)).map((d) => d.name)
      const near = nearest(f.name, unused)
      this.err(`${e.name} has no field '${f.name}'`, f.span, [...(near ? [`did you mean '${near}'?`] : []), `fields: ${fdecls.map((d) => d.name).join(', ')}`], near ? sureFix(f.name, near, unused, f.span) : undefined)
    }
    const given = fdecls.map((d) => {
      const f = e.fields.find((f) => f.name === d.name)
      if (!f) {
        // the fix adds the field as a panic, never a made-up value: it compiles, and nothing passes on it
        const value = `panic("todo: ${e.name}.${d.name}")`
        const close = e.span.e - 1
        const before = this.src.slice(0, close).trimEnd()
        const fix = this.src[close] === '}' ? { span: { s: before.length, e: close }, text: `${before.endsWith('{') ? ' ' : ', '}${d.name}: ${value} `, label: `add ${d.name}, to be written`, placeholder: `${e.name}.${d.name}: it panics until you give it a value` } : undefined
        this.err(`missing field '${d.name}' in ${e.name}`, e.span, [`every field needs a value: ${d.name}: ${typeStr2(d.type)}`], fix)
      }
      return f.value
    })
    const before = this.exits
    const { type, values } = this.inferFields(decl, fdecls, given, hint, e.span)
    const st = type as StructType
    // a Response's headers are a sink for request taint (B3: ?to=… into Location is an open redirect)
    if (decl.prelude && e.name === 'Response' && !this.ctx?.prelude && this.fns.has('__responseHeaders')) {
      const at = fdecls.findIndex((d) => d.name === 'headers')
      if (at >= 0) values[at] = call(this.instFn(this.fns.get('__responseHeaders')!, [], e.span), [values[at]])
    }
    return this.build(st, st.size, isResource(st) ? 1 : undefined, st.fields, values, given.map((g) => g.span), this.exits !== before)
  }

  // ── calls ──────────────────────────────────────────────────────────────
  /** The robot a Pose literal is checked against right now (an argument of arm.act/run), if any. */
  robotCtx: { decl: RobotDecl; desc: RobotDesc } | undefined

  /**
   * `Pose { shoulder_pan: 0.5rad }`: joint targets by name, lowered to __pose(names, angles). The names are
   * checked at compile time against the robot this pose is for when the checker knows it (robotCtx), else
   * against every robot the program declares; a program with no robot declaration is checked at run time.
   */
  checkPose(e: Extract<Expr, { k: 'structLit' }>, hint?: Type): IR {
    const seen = new Set<string>()
    for (const f of e.fields) {
      if (seen.has(f.name)) this.err(`joint '${f.name}' is set twice in this Pose`, f.span)
      seen.add(f.name)
      const pool = this.robotCtx ? [this.robotCtx] : [...this.robots.values()].filter((r) => !r.decl.prelude)
      if (!pool.length || pool.some((r) => r.desc.joints.some((j) => j.name === f.name))) continue
      const names = [...new Set(pool.flatMap((r) => r.desc.joints.map((j) => j.name)))]
      const near = onlyAtOne(f.name, names)
      const whose = pool.length === 1 ? `${pool[0].decl.name} (${pool[0].desc.id})` : `any of ${pool.map((r) => r.decl.name).join(', ')}`
      this.err(pool.length === 1 ? `${whose} has no joint '${f.name}'` : `no robot has a joint '${f.name}' (checked ${pool.map((r) => r.decl.name).join(', ')})`, f.span,
        pool.map((r) => `${r.decl.name} joints: ${r.desc.joints.map((j) => j.name).join(', ')}`),
        near ? { span: f.span, text: near, label: `use ${near}` } : undefined)
    }
    const sp = e.span
    const names: Expr = { k: 'array', items: e.fields.map((f) => ({ k: 'str', parts: [f.name], span: f.span }) as Expr), span: sp }
    const values: Expr = { k: 'array', items: e.fields.map((f) => f.value), span: sp }
    return this.callFn(this.fns.get('__pose')!, [names, values], hint, sp)
  }

  /**
   * `onnx("holosoma?vx=0.5")`, `hub("owner/repo")`, `remote("https://…")`: a learned policy (src/robot-policy.ts).
   * A string literal is the developer's choice: its form, preset, parameters and the robot it drives are checked
   * here; a spec built at run time is checked when it opens (a Hub repo then needs TIN_POLICY_REPOS).
   */
  learnedPolicy(kind: 'onnx' | 'hub' | 'remote' | 'agidiy' | 'cosmos' | 'lerobot', e: Extract<Expr, { k: 'call' }>, hint?: Type): IR {
    const sp = e.span
    const forms = 'onnx("<preset>[?k=v]" | "path.onnx"), hub("owner/repo[@commit][/file.onnx]"), remote("https://…" | "wss://…"), agidiy("agi-wfm/so101-ttt[?task=…]"), cosmos("edge-policy[?task=…]"), lerobot("zenoh://host:7447/<deployment>")'
    if (e.args.length !== 1) this.err(`${kind}(...) takes one spec string`, sp, [forms])
    const arg = e.args[0] ?? ({ k: 'str', parts: [''], span: sp } as Expr)
    const literal = arg.k === 'str' && arg.parts.every((x) => typeof x === 'string') ? (arg.parts as string[]).join('') : undefined
    if (literal !== undefined) {
      const form = parseSpec(kind, literal)
      if ('error' in form) this.err(form.error, arg.span, [forms, 'presets: ' + PRESETS.map((p) => `${p.name} (${p.robots.join(', ')}): ${p.summary}`).join('; ')])
      else if (form.k === 'cosmos') {
        const pool = this.robotCtx ? [this.robotCtx] : [...this.robots.values()].filter((r) => !r.decl.prelude)
        if (pool.length && !pool.some((r) => r.desc.id === 'panda')) this.err(`the Cosmos DROID policy acts for the Franka Panda; this program's robot is ${pool[0].desc.id}`, arg.span, ['robot Arm = panda { world: mujoco }'])
      } else if (form.k === 'lerobot') {
        // LeRobot remote inference over Zenoh, through strands_robots' own client (src/robot-py.ts policy_open)
        const pool = this.robotCtx ? [this.robotCtx] : [...this.robots.values()].filter((r) => !r.decl.prelude)
        if (pool.length && !pool.some((r) => this.robotWorld(r.decl) === 'py')) this.err(`lerobot("…") runs through strands_robots and LeRobot's own client; this program's robot is not in world: py`, arg.span, [`robot ${pool[0].decl.name} = ${pool[0].desc.id} { world: py } (pip install 'strands-robots[lerobot]')`])
      } else if (form.k === 'agidiy') {
        const pool = this.robotCtx ? [this.robotCtx] : [...this.robots.values()].filter((r) => !r.decl.prelude)
        if (pool.length && !pool.some((r) => r.desc.id === 'so101')) this.err(`agi.diy serves SO-101 policies; this program's robot is ${pool[0].desc.id}`, arg.span, ['robot Arm = so101 { world: mujoco }'])
      } else if (form.k === 'preset') {
        const p = form.preset
        const pool = this.robotCtx ? [this.robotCtx] : [...this.robots.values()].filter((r) => !r.decl.prelude)
        const fits = pool.filter((r) => p.robots.includes(r.desc.id))
        if (pool.length && !fits.length) {
          this.err(`${presetFits(p, pool[0].desc)}${pool.length > 1 ? ` (this program declares ${pool.map((r) => r.desc.id).join(', ')})` : ''}`, arg.span, [`declare the robot it was trained on: robot Body = ${p.robots[0]} { world: mujoco }`])
        } else if (p.requires.includes('base_twist') && fits.length && fits.every((r) => this.robotWorld(r.decl) === 'kin')) {
          this.err(`onnx("${literal}") needs the base twist (orientation + angular velocity) and its trained PD gains, which only a physics world has`, arg.span, [`declare the robot with a physics world: robot ${fits[0].decl.name} = ${fits[0].desc.id} { world: mujoco }`])
        }
      }
    }
    const k: Expr = { k: 'str', parts: [literal !== undefined ? kind : `${kind}?`], span: sp }
    return this.callFn(this.fns.get('__policy_ext')!, [k, arg], hint, sp)
  }

  /** Camera calls on a robot: the kinematic world draws nothing; in MuJoCo a literal name is one the model has, or "free". */
  checkCameras(rb: { decl: RobotDecl; desc: RobotDesc }, method: string, at: Span, arg: Expr) {
    const world = this.robotWorld(rb.decl)
    if (world === 'kin') {
      this.err(`${rb.decl.name} is in the built-in kinematic world, which has no geometry to draw, so it has no camera`, at, [`declare it in a world that renders: \`robot ${rb.decl.name} = ${rb.desc.id} { world: mujoco }\``])
      return
    }
    // world: py runs strands_robots' own model, whose cameras can differ from Menagerie's: checked when it opens
    if (world !== 'mujoco') return
    const items = method === 'look' && arg.k === 'array' ? arg.items : [arg]
    const sf = rb.decl.fields.find((f) => f.name === 'scene')
    const sc = sf && sf.value.k === 'str' && typeof sf.value.parts[0] === 'string' ? sceneNamed(sf.value.parts[0]) : undefined
    const have = [...rb.desc.cameras, ...(sc?.cameras ?? []), 'free']
    for (const it of items) {
      if (it.k !== 'str' || it.parts.length !== 1 || typeof it.parts[0] !== 'string') continue
      const name = it.parts[0]
      if (have.includes(name)) continue
      const near = onlyAtOne(name, have)
      this.err(`${rb.decl.name} (${rb.desc.id}) has no camera '${name}'`, it.span, [rb.desc.cameras.length ? `its model has ${rb.desc.cameras.join(', ')}; "free" frames the whole robot` : `its model names no camera; "free" frames the whole robot`], near ? { span: it.span, text: `"${near}"`, label: `use "${near}"` } : undefined)
    }
  }

  /** what the host opens: the world's name, for feetech "feetech|<port>|<calibration>", for mesh "mesh|<tenant>/<id>" */
  robotWorldSpec(d: RobotDecl): string {
    const w = this.robotWorld(d)
    const scene = d.fields.find((f) => f.name === 'scene')
    if (w === 'mujoco' && scene && scene.value.k === 'str' && typeof scene.value.parts[0] === 'string') return `mujoco|${scene.value.parts[0]}`
    const device = d.fields.find((f) => f.name === 'device')
    if (w === 'mesh') return `mesh|${device && device.value.k === 'str' && typeof device.value.parts[0] === 'string' ? device.value.parts[0] : ''}`
    if (w !== 'feetech') return w
    const lit = (n: string) => {
      const f = d.fields.find((f) => f.name === n)
      return f && f.value.k === 'str' && typeof f.value.parts[0] === 'string' ? f.value.parts[0] : ''
    }
    return `feetech|${lit('port')}|${lit('calibration')}`
  }

  /** The robot declaration whose model a type names: `Arm` for `robot Arm = so101` (the marker, not Robot<Arm>). */
  robotMarker(t: Type): { decl: RobotDecl; desc: RobotDesc } | undefined {
    if (t.k !== 'struct') return undefined
    for (const r of this.robots.values()) if (r.decl.span === t.decl.span && r.decl.name === t.decl.name) return r
    return undefined
  }

  robotWorld(d: RobotDecl): string {
    const f = d.fields.find((f) => f.name === 'world')
    return f && f.value.k === 'ident' ? f.value.name : 'kin'
  }

  /** `Arm()` for `robot Arm = so101`: a Robot<Arm> carrying the description, opened in the default world. */
  openRobot(robot: { decl: RobotDecl; desc: RobotDesc }, e: Extract<Expr, { k: 'call' }>, hint?: Type): IR {
    const sp = e.span
    const str = (s: string): Expr => ({ k: 'str', parts: [s], span: sp })
    // `Arm(world: mesh("lab-b/arm2"))`: the body chosen when the robot is made (the declaration's world otherwise)
    let world: Expr = str(this.robotWorldSpec(robot.decl))
    let hw = this.robotWorld(robot.decl) === 'feetech' || this.robotWorld(robot.decl) === 'mesh'
    if (e.args.length) {
      const a = e.args[0]
      if (e.args.length > 1 || a.k !== 'labeled' || a.name !== 'world') this.err(`${robot.decl.name}() takes one argument, its world, or none`, e.span, [`\`let arm = ${robot.decl.name}()\` opens it in its declared world; \`${robot.decl.name}(world: mesh("tenant/id"))\` is a device on the mesh`])
      const v = (a as Extract<Expr, { k: 'labeled' }>).value
      if (v.k === 'ident' && ['kin', 'mujoco', 'py'].includes(v.name)) {
        world = str(v.name)
        hw = false
      } else if (v.k === 'call' && v.callee.k === 'ident' && v.callee.name === 'mesh' && v.args.length === 1 && v.args[0].k !== 'labeled') {
        const d = v.args[0]
        const lit = d.k === 'str' && d.parts.length === 1 && typeof d.parts[0] === 'string' ? d.parts[0] : undefined
        if (lit !== undefined && !MESH_DEVICE.test(lit)) this.err(`a robot's device is a plain string literal "tenant/id"`, d.span, ['the tenant and the device id as strands-robots names them, e.g. mesh("lab-b/arm2") (letters, digits or _ . : -)'])
        world = { k: 'binary', op: '+', l: str('mesh|'), r: d, span: v.span }
        hw = true
      } else this.err(`a robot made here is in world kin, mujoco, py or mesh("tenant/id")`, v.span, [`a robot on a serial bus is declared with its port: \`robot ${robot.decl.name} = ${robot.desc.id} { world: feetech, port: "/dev/tty.usbmodem…" }\``])
    }
    const num = (v: number): Expr => ({ k: 'float', v, span: sp })
    const arr = (items: Expr[]): Expr => ({ k: 'array', items, span: sp })
    const j = robot.desc.joints
    const args: Expr[] = [
      { k: 'structLit', name: robot.decl.name, fields: [], span: sp },
      str(robot.decl.name), str(robot.desc.id), world,
      arr(j.map((x) => str(x.name))), arr(j.map((x) => num(x.lo))), arr(j.map((x) => num(x.hi))), arr(j.map((x) => num(x.vmax))),
    ]
    const serve = robot.decl.fields.find((f) => f.name === 'mesh')
    if (serve && hw && this.robotWorld(robot.decl) !== 'feetech') this.err(`${robot.decl.name} is served on the mesh from here; a device on another machine is served by that machine`, e.span, [`\`${robot.decl.name}()\` opens it here and serves it as ${(serve.value as any).parts?.[0] ?? 'its mesh name'}`])
    // real hardware and a device on the mesh open through __robot_new_hw, which asks the operator first; only a program
    // with one reaches it
    let made: IR = this.callFn(this.fns.get(hw ? '__robot_new_hw' : '__robot_new')!, args, hint, sp)
    // its skills by name, then (\`mesh: "lab/arm1"\`) served on the mesh as a strands-robots device
    const skills = robot.decl.fields.find((f) => f.name === 'skills')
    if (skills && skills.value.k === 'array' && skills.value.items.length) {
      const items = skills.value.items as Extract<Expr, { k: 'ident' }>[]
      made = this.callFn(this.fns.get('__robot_skilled')!, [made, arr(items.map((x) => ({ k: 'str', parts: [x.name], span: x.span }))), { k: 'array', items, span: skills.value.span }], hint, sp)
    }
    if (serve) made = this.callFn(this.fns.get('__robot_mounted')!, [made, serve.value], hint, sp)
    // an agent lists a robot's verbs (`tools: [Arm.verbs]`): they act on the robot opened last, unless one is lent
    if (/\.verbs\b/.test(this.src)) made = this.callFn(this.fns.get('__robot_opened')!, [made], hint, sp)
    return made
  }

  checkCall(e: Extract<Expr, { k: 'call' }>, hint?: Type): IR {
    // a Pose written in the arguments of arm.act/reach/... is checked against that arm's robot
    const outer = this.robotCtx
    try {
      return this.checkCallIn(e, hint)
    } finally {
      this.robotCtx = outer
    }
  }

  checkCallIn(e: Extract<Expr, { k: 'call' }>, hint?: Type): IR {
    const c = e.callee
    if (c.k === 'ident' && c.name.startsWith('lib::')) return this.libCall(c.name.slice(5), e, hint)
    if (c.k === 'ident' && !this.lookup(c.name, c.span) && (c.name === 'hub' || c.name === 'onnx' || c.name === 'remote' || c.name === 'agidiy' || c.name === 'cosmos' || c.name === 'lerobot') && this.robots.size && !this.programFn(this.plainFn(c.name, c.span, e.args.length))) {
      return this.learnedPolicy(c.name, e, hint)
    }
    if (c.k === 'ident' && !this.lookup(c.name, c.span)) {
      const built = this.builtin(c.name, e, hint)
      if (built) return built
      const variant = this.variantNamed(c.name, hint)
      if (variant) return this.construct(variant, e.args, hint, e.span, true)
      const fd = this.plainFn(c.name, c.span, e.args.length)
      if (fd && fd.prelude && ['assert', 'assertEq', 'assertSnapshot'].includes(c.name)) {
        this.asserting++
        try {
          return this.assertion(fd, c.name, e, hint)
        } finally {
          this.asserting--
        }
      }
      if (fd) return this.callFn(fd, e.args, hint, e.span)
      const ad = this.inNs(this.agents, c.name)
      if (ad?.voice) this.err(`${ad.name} is a voice agent: it holds a live conversation, not one question`, c.span, ['open a session: `let s = ' + ad.name + '.open()`, or run a whole call: `' + ad.name + '.talk(mic(), speaker())`'], e.args.length ? undefined : { span: e.span, text: `${ad.name}.open()`, label: 'open a session' })
      if (ad) {
        this.noteAsk(e.callee)
        return this.ask(call(this.agentGetter(ad), []), e.args, hint, e.span)
      }
      if (c.name === 'Map' && this.types.get('Map')?.prelude) this.err('a Map is made with newMap()', c.span, ['give the key and value types where it goes: `var m: Map<string, int> = newMap()`; from pairs: `mapOf([("a", 1)])`'], e.args.length ? undefined : { span: { s: c.span.s, e: e.span.e }, text: 'newMap()', label: 'use newMap()' })
      if (c.name === 'Set' && this.types.get('Set')?.prelude) this.err('a Set is made with newSet() or setOf([...])', c.span, ['give the item type where it goes: `var s: Set<string> = newSet()`'], e.args.length > 1 ? undefined : { span: { s: c.span.s, e: e.span.e }, text: e.args.length === 1 ? `setOf(${this.text(e.args[0].span)})` : 'newSet()', label: e.args.length === 1 ? 'use setOf(...)' : 'use newSet()' })
      const robot = this.robots.get(c.name)
      if (robot) return this.openRobot(robot, e, hint)
      if (this.types.has(c.name)) {
        // P(1, 2) for a struct: the arguments in field order make the literal
        const td = this.types.get(c.name)!
        const fs = td.def.k === 'struct' ? td.def.fields : []
        const lit = fs.length && fs.length === e.args.length ? `${c.name} { ${fs.map((f, i) => `${f.name}: ${this.text(e.args[i].span)}`).join(', ')} }` : undefined
        this.err(`'${c.name}' is a type — build one with ${c.name} { ... }`, c.span, lit ? [`its fields are ${fs.map((f) => f.name).join(', ')}: \`${lit}\``] : [], lit ? { span: e.span, text: lit, label: `use ${c.name} { ... }` } : undefined)
      }
      // `approve(nuke("x"))`: approve is a keyword, not a function
      if (c.name === 'approve' && e.args.length === 1 && e.args[0].k === 'call') {
        const inner = this.text(e.args[0].span)
        this.err("`approve` is a keyword, not a function", c.span, [`write it without parentheses: approve ${inner}`], { span: e.span, text: `approve ${inner}`, label: `use approve ${inner}` })
      }
      const known: Record<string, string> = {
        len: 'the length is a field: `xs.len` or `s.len`', length: 'the length is a field: `xs.len`', size: 'the length is a field: `xs.len` (also for a Map or Set)',
        append: 'add to an array with `xs.push(x)`', toString: 'convert with `str(x)`, or interpolate: "{x}"', typeof: 'Tin types are static; `match` on an enum to tell variants apart',
        toJson: TO_JSON, toJSON: TO_JSON, jsonStringify: TO_JSON, stringify: TO_JSON, jsonEncode: TO_JSON, JSON: READ_JSON, json: READ_JSON,
        println: 'use `print(...)`', printf: 'use `print("{x}")` with interpolation', console: 'use `print(...)`',
        fill: 'n copies of one value: `filled(n, x)`', repeat: 'n copies of one value: `filled(n, x)`', replicate: 'n copies of one value: `filled(n, x)`', zeros: 'n copies of one value: `filled(n, x)`',
        readAll: 'stdin comes a line at a time: `while true { match readLine() { Some(l) => ..., None => break } }`', readStdin: 'stdin comes a line at a time: `while true { match readLine() { Some(l) => ..., None => break } }`', readLines: 'stdin comes a line at a time: `while true { match readLine() { Some(l) => ..., None => break } }`', stdin: 'stdin comes a line at a time: `while true { match readLine() { Some(l) => ..., None => break } }`',
      }
      // len(xs), lenn(xs), length(s): the length is a field
      if (e.args.length === 1 && (c.name === 'len' || nearest(c.name, ['len', 'length', 'size']))) {
        const arg = this.text(e.args[0].span)
        const simple = /^[A-Za-z_][\w.]*$/.test(arg)
        const sure = ['len', 'length', 'size'].includes(c.name) || sureTypo(c.name, 'length') || sureTypo(c.name, 'len')
        this.err(`unknown function '${c.name}'`, c.span, ['the length is a field: `xs.len` or `s.len`, and `.len` of a Map or Set'], sure ? { span: e.span, text: simple ? `${arg}.len` : `(${arg}).len`, label: `use ${simple ? arg : `(${arg})`}.len` } : undefined)
      }
      this.err(`unknown function '${c.name}'`, c.span, known[c.name] ? [known[c.name]] : this.suggest(c.name), known[c.name] ? undefined : this.suggestFix(c.name, c.span))
    }
    // kin.reach(x), kin.Arm("q"): a name from a module imported \`as kin\`
    if (c.k === 'field' && c.obj.k === 'ident' && this.modules.has(c.obj.name) && !this.lookup(c.obj.name, c.obj.span)) {
      return this.checkCall({ ...e, callee: { k: 'ident', name: `${c.obj.name}.${c.name}`, span: { s: c.obj.span.s, e: c.span.e } } }, hint)
    }
    if (c.k === 'field') {
      // Type.method(x): call a method by its full name
      if (c.obj.k === 'ident' && !this.lookup(c.obj.name, c.obj.span)) {
        const qualified = this.fnNamed(`${c.obj.name}.${c.name}`)
        if (qualified) {
          this.internalName(qualified, `${c.obj.name}.${c.name}`, c.span)
          if (!this.libraryCode() && this.programFn(qualified)) this.ownQualified(qualified, c.obj.name, c.span)
          // Type.f(x) is the same call as x.f(): another file's declaration does not replace the library's
          const lib = this.libraryCode() || !this.programFn(qualified) ? undefined : this.libFn(`${c.obj.name}.${c.name}`)
          return this.callFn(lib && this.embedFile(qualified.span.s) !== this.embedFile(c.span.s) ? lib : qualified, e.args, hint, e.span)
        }
        // Map.size(m), Set.size(s): the length is the field .len
        if (c.name === 'size' && e.args.length === 1 && (c.obj.name === 'Map' || c.obj.name === 'Set') && this.types.get(c.obj.name)?.prelude) {
          const arg = this.text(e.args[0].span)
          const shown = /^[A-Za-z_][\w.]*$/.test(arg) ? arg : `(${arg})`
          this.err(`no function '${c.obj.name}.size'`, c.span, ['the number of entries is a field: `.len`'], { span: e.span, text: `${shown}.len`, label: `use ${shown}.len` })
        }
        // Bytes.find(b, byte, from) is Bytes.indexOf, as for strings and arrays
        if (c.name === 'find' && e.args.length === 3 && c.obj.name === 'Bytes' && this.types.get('Bytes')?.prelude) {
          this.err("no function 'Bytes.find'", c.span, ['it is `Bytes.indexOf(b, byte, from)`'], { span: { s: c.span.e - c.name.length, e: c.span.e }, text: 'indexOf', label: 'use indexOf' })
        }
        // Math.sqrt(x), math.floor(x): Tin's math functions are plain functions
        if (['Math', 'math'].includes(c.obj.name) && !this.types.has(c.obj.name) && !this.modules.has(c.obj.name) && !this.agents.has(c.obj.name) && !this.consts.has(c.obj.name)) {
          const name = ['sqrt', 'floor', 'ceil', 'round', 'pow', 'sin', 'cos', 'tan', 'exp', 'ln', 'abs', 'min', 'max'].includes(c.name) ? c.name : c.name === 'log' ? 'ln' : undefined
          this.err(`unknown name '${c.obj.name}'`, c.obj.span, [name ? `math functions need no prefix: ${name}(...)` : 'math functions need no prefix: sqrt, floor, ceil, round, pow, sin, cos, tan, exp, ln, abs, min, max'], name ? { span: { s: c.obj.span.s, e: c.span.e }, text: name, label: `use ${name}` } : undefined)
        }
      }
      // j.field("k").asInt().or(0) and the other readers with a literal default of their type: the field's value or the
      // default, with no Option made between them (see Json reads below)
      if (c.name === 'or' && e.args.length === 1 && c.obj.k === 'call' && !c.obj.args.length && c.obj.callee.k === 'field' && this.fnNamed('Option.or')?.prelude) {
        const m = c.obj.callee.name
        const d = e.args[0]
        const lit = m === 'asInt' ? d.k === 'int' : m === 'asNum' ? d.k === 'float' : m === 'asBool' ? d.k === 'bool' : m === 'asStr' ? d.k === 'str' && d.parts.every((p) => typeof p === 'string') : false
        const fieldRead = lit && this.fnNamed(`Json.${m}`)?.prelude ? this.jsonFieldCall(c.obj.callee.obj) : undefined
        if (fieldRead) return this.callFn(this.fnNamed(`${JSON_FIELD_READS.get(m)}_or`)!, [...fieldRead, d], hint, e.span)
      }
      // m.get(k).or(d), m a variable holding a Map, k a variable or a literal of its key type and d a literal of its value
      // type: m.getOr(k, d), the value or d with no Option made between them (compiler/check.tin mapGetOr the same)
      if (c.name === 'or' && e.args.length === 1 && this.fnNamed('Option.or')?.prelude) {
        const parts = this.mapGetOr(c.obj, e.args[0])
        if (parts) return this.callFn(this.fnNamed('Map.getOr')!, parts, hint, e.span)
      }
      // j.field("k").asInt() and the other readers: read in place (see Json reads below)
      const reader = e.args.length === 0 ? JSON_FIELD_READS.get(c.name) : undefined
      const read = reader && this.fnNamed(`Json.${c.name}`)?.prelude ? this.jsonFieldCall(c.obj) : undefined
      if (read) return this.callFn(this.fnNamed(reader!)!, read, hint, e.span)
      const obj = this.checkExpr(c.obj)
      const t = obj.t
      if (t.k === 'struct' && t.decl.name === 'Robot' && t.decl.prelude && t.args[0]?.k === 'struct') this.robotCtx = this.robots.get(t.args[0].decl.name) ?? this.robotCtx
      // arm.camera("wrist_cam", w, h), arm.look(["wrist_cam"], w, h): a world that draws, a camera the model has
      if (t.k === 'struct' && t.decl.name === 'Robot' && t.decl.prelude && t.args[0]?.k === 'struct' && (c.name === 'camera' || c.name === 'look') && e.args.length > 0) {
        const rb = this.robots.get(t.args[0].decl.name)
        if (rb) this.checkCameras(rb, c.name, c.span, e.args[0])
      }
      // arm.run(wave, 5s, 50Hz): a function (by name or a lambda) where a policy goes is policy(f)
      if (t.k === 'struct' && t.decl.name === 'Robot' && t.decl.prelude && (c.name === 'run' || c.name === 'runUntil') && e.args.length > 0) {
        const a0 = e.args[0]
        const fnName = a0.k === 'ident' && !this.lookup(a0.name, a0.span) && this.fnNamed(a0.name)
        if (a0.k === 'lambda' || fnName) // (the library's policy, whatever the program declares under that name)
          e = { ...e, args: [{ k: 'call', callee: { k: 'ident', name: 'lib::policy', span: a0.span }, args: [a0], span: a0.span } as Expr, ...e.args.slice(1)] }
      }
      // r.headers.set(k, v) on a Response: k and v reach a response header, a sink for request taint (B3)
      if (c.name === 'set' && obj.k === 'load' && this.isResponse(obj.p.t) && c.obj.k === 'field' && c.obj.name === 'headers' && this.fns.has('__headerValue')) {
        e = { ...e, args: e.args.map((a) => ({ k: 'call', callee: { k: 'ident', name: 'lib::__headerValue', span: a.span }, args: [a], span: a.span }) as Expr) }
      }
      if (t.k === 'struct') {
        const f = t.fields.find((f) => f.name === c.name)
        if (f && f.type.k === 'fn') return this.indirect(load(obj, f.off, f.type), e.args, e.span)
      }
      const shift = (t.k === 'int' || t.k === 'i64') && (c.name === 'shl' || c.name === 'shr' || c.name === 'ushr') ? this.fns.get(`int.${c.name}`) : null
      if (shift !== null && !(shift && !this.libraryCode() && this.mayReplace(shift, c.span, t, 1))) {
        // x.shl(n), x.shr(n), x.ushr(n): bit shifts (shr copies the sign bit, ushr fills zeros);
        // a count outside 0..bits-1 panics
        if (e.args.length !== 1) this.err(`${c.name} takes one argument: the number of bits`, e.span)
        const bits = t.k === 'int' ? 32 : 64
        const [setX, x] = this.temp(obj)
        const [setN, n] = this.temp(this.coerce(this.checkExpr(e.args[0], INT), INT, e.args[0].span))
        const bad = iff(bin('i32.lt_s', n, int(0), BOOL), { k: 'int', v: 1, t: BOOL }, bin('i32.ge_s', n, int(bits), BOOL), BOOL)
        const count = t.k === 'int' ? n : un('i64.extend_i32_s', n, I64)
        const op = `${t.k === 'int' ? 'i32' : 'i64'}.${c.name === 'shl' ? 'shl' : c.name === 'shr' ? 'shr_s' : 'shr_u'}`
        return seq([setX, setN, iff(bad, this.panic(`a shift must be 0 to ${bits - 1} bits`), undefined), bin(op, x, count, t)], t)
      }
      if (t.k === 'array' && (c.name === 'push' || c.name === 'pop')) {
        this.mutableRoot(c.obj, c.name === 'push' ? 'push onto' : 'pop from')
        return this.arrayMethod(obj, c.name, e)
      }
      if (t.k === 'task') {
        const noArgs = () => {
          if (e.args.length) this.err(`${c.name}() takes no arguments`, e.span)
        }
        if (c.name === 'stop') return noArgs(), this.host('task_stop', [as(obj, INT)])
        if (c.name === 'done') return noArgs(), bin('i32.ne', load(obj, 0, INT), int(0), BOOL)
        if (c.name === 'stopped') return noArgs(), bin('i32.eq', load(obj, 0, INT), int(2), BOOL)
      }
      if (t.k === 'agent' && AGENT_METHODS.has(c.name)) return this.agentTemp(c.obj, obj, (o) => this.agentMethod(c, e, o, hint))
      if (['within', 'stop', 'done', 'stopped'].includes(c.name) && t.k !== 'task' && !this.fns.has(`${receiverName(t)}.${c.name}`)) {
        this.err(`no method '${c.name}' for ${typeStr(t)}`, c.span, [
          '`spawn` takes everything after it, so this method is being called on the result of the call, not on the task',
          c.name === 'within' ? `write \`spawn f() |> within(...)\`, or \`(spawn f()).within(...)\`` : `keep the task first: \`let t = spawn f()\`, then \`t.${c.name}()\``,
        ])
      }
      const key = `${receiverName(t)}.${c.name}`
      const method = this.fnNamed(key)
      const free = this.fnNamed(c.name)
      // (in a std module its own function of that name stands before the prelude's method, as it always has)
      const own = this.libraryCode() && method?.prelude && free && !free.prelude && !free.typeParams.length && free.params.length > 0 && same(this.resolveType(free.params[0].type, new Map()), t)
      // (and the library's own calls are not taken by a program's method on a library type: \`fn Array.join\` anywhere in
      // the program would otherwise answer every \`parts.join("")\` inside the library)
      const inLibrary = this.libraryCode() && this.programFn(method) && this.libType(t) && free && !this.programFn(free) && free.params.length > 0 && this.unifies(free.params[0].type, t, free.typeParams) ? free : undefined
      const fd = this.libraryCode() ? (inLibrary ?? (own ? free : (method ?? free))) : this.programMethod(t, key, c.name, method, free, e.args.length, c.span)
      // "abc".find("b"): a standard function of arrays is no method of anything else
      if (fd && fd === free && fd.prelude && fd.params[0]?.type.k === 'array' && t.k !== 'array' && t.k !== 'never') this.arraysOnly(c, e, t)
      if (fd) {
        this.internalName(fd, c.name, c.span)
        this.origin.set(obj, c.obj)
        return this.callFn(fd, [obj, ...e.args], hint, e.span)
      }
      // the derived Show and Eq methods every (comparable) type has
      if (c.name === 'show' && e.args.length === 0 && t.k !== 'void') return this.newString(obj, e.span)
      if (c.name === 'equals' && e.args.length === 1 && t.k === 'struct' && t.opaque && !t.opaque.bounds.includes('Eq')) {
        this.err(`equals needs ${typeStr(t)}: Eq`, c.span, [`add the bound: \`${typeStr(t)}: ${[...t.opaque.bounds, 'Eq'].join(' + ')}\``], this.boundFix(t, 'Eq'))
      }
      if (c.name === 'equals' && e.args.length === 1 && !this.incomparable(t)) {
        const other = this.coerce(this.checkExpr(e.args[0], t), t, e.args[0].span)
        return this.eqVal(obj, other)
      }
      if (['toString', 'to_string', 'toStr', 'String'].includes(c.name) && e.args.length === 0) {
        this.err(`no method '${c.name}' for ${typeStr(t)}`, c.span, ['any value becomes text with str(x), or inside a string: "{x}"'], { span: e.span, text: `str(${this.text(c.obj.span)})`, label: 'use str(...)' })
      }
      // xs.pop().unwrap(): there is no Option to unwrap
      if (c.name === 'unwrap' && e.args.length === 0) {
        const popped = c.obj.k === 'call' && c.obj.callee.k === 'field' && c.obj.callee.name === 'pop'
        this.err(`no method 'unwrap' for ${typeStr(t)}`, c.span, [`this value has type ${typeStr(t)}, not Option: there is nothing to unwrap`, ...(popped ? ['pop() gives the last item itself, and panics on an empty array'] : [])], { span: { s: c.obj.span.e, e: e.span.e }, text: '', label: 'remove .unwrap()' })
      }
      // x.toFloat(), x.toInt(): Tin converts numbers with float(x), int(x), i64(x)
      const conv = ({ toFloat: 'float', toDouble: 'float', to_f: 'float', toInt: 'int', to_i: 'int', toI64: 'i64' } as Record<string, string>)[c.name]
      if (conv && e.args.length === 0 && ['int', 'float', 'i64'].includes(typeStr(t))) {
        this.err(`no method '${c.name}' for ${typeStr(t)}`, c.span, [`convert with ${conv}(x)`], { span: e.span, text: `${conv}(${this.text(c.obj.span)})`, label: `use ${conv}(...)` })
      }
      const taskMethod = ['within', 'stop', 'done', 'stopped'].includes(c.name) && t.k !== 'task'
      // the names other languages use for methods Tin has
      const recv = receiverName(t)
      const methods = [...this.fns.keys()].filter((k) => k.startsWith(recv + '.') && !k.includes('__')).map((k) => k.slice(recv.length + 1)).filter((k) => !k.includes('.'))
      const isOpt = recv === 'Option' || recv === 'Result'
      // a size() of the program's own type; a Map, a Set or such a type holds entries by key
      const sized = methods.includes('size')
      const keyed = sized || isMap(t) || isSet(t)
      const near: Record<string, string> = {
        append: 'push', add: keyed ? 'add' : 'push', len: sized ? 'size' : 'len (a field)', length: sized ? 'size' : 'len (a field)', size: 'len (a field)', count: sized ? 'size' : 'len (a field)', toUpperCase: 'upper', toLowerCase: 'lower', includes: 'contains', toString: 'str(x), or "{x}"', forEach: 'each, or a for loop', strip: 'trim', substring: 'slice', substr: 'slice(from, to); substr takes a length: s.slice(a, a + n)', toJson: TO_JSON_METHOD, toJSON: TO_JSON_METHOD, stringify: TO_JSON_METHOD, replaceAll: 'replace', trimLeft: 'trimStart', trimRight: 'trimEnd', fold: 'reduce', inject: 'reduce', aggregate: 'reduce', splitlines: 'lines', enumerate: 'a loop with the index: `for i, x in xs`', withIndex: 'a loop with the index: `for i, x in xs`',
        isAlpha: 'isLetter', isAlphabetic: 'isLetter', isNumeric: 'isDigit', isWhitespace: 'isSpace', isAlnum: 'c.isLetter() || c.isDigit()', isAlphanumeric: 'c.isLetter() || c.isDigit()', capitalize: 's.slice(0, 1).upper() + s.slice(1, s.len)',
        padEnd: 'a format spec: "{s:<10}" pads to 10 columns, "{s:>10}" pads on the left, "{s:^10}" centres', padStart: 'a format spec: "{s:<10}" pads to 10 columns, "{s:>10}" pads on the left, "{s:^10}" centres', ljust: 'a format spec: "{s:<10}" pads to 10 columns, "{s:>10}" pads on the left, "{s:^10}" centres', rjust: 'a format spec: "{s:<10}" pads to 10 columns, "{s:>10}" pads on the left, "{s:^10}" centres', center: 'a format spec: "{s:<10}" pads to 10 columns, "{s:>10}" pads on the left, "{s:^10}" centres', padLeft: 'a format spec: "{s:<10}" pads to 10 columns, "{s:>10}" pads on the left, "{s:^10}" centres', padRight: 'a format spec: "{s:<10}" pads to 10 columns, "{s:>10}" pads on the left, "{s:^10}" centres',
        ...(isOpt ? { unwrapOr: 'or', unwrap_or: 'or', getOr: 'or', getOrElse: 'or', orElse: 'or', getOrDefault: 'or', valueOr: 'or', unwrapOrDefault: 'or', ok_or: 'okOr', okOrElse: 'okOr(error), which takes the value, not a function', is_some: 'isSome', is_none: 'isNone', is_ok: 'isOk', is_err: 'isErr', expect: 'unwrap' } : {}),
        ...(keyed ? { contains: 'has', containsKey: 'has', includes: 'has', delete: 'remove', put: 'set' } : {}),
      }
      const habit = near[c.name] && (!/^[a-zA-Z]+$/.test(near[c.name]) || methods.includes(near[c.name]) || this.fns.has(near[c.name]) || ['push', 'pop'].includes(near[c.name])) ? near[c.name] : undefined
      // arrays and strings also take every free function whose first parameter fits (map, upper, ...)
      const plain = t.k === 'struct' || t.k === 'enum'
      const cands = plain ? methods : [...methods, ...[...this.fns.keys()].filter((k) => !k.includes('.') && !k.includes(':') && !k.startsWith('__'))]
      const typo = habit ? undefined : nearest(c.name, cands)
      const to = habit && /^[a-zA-Z]+$/.test(habit) ? habit : typo
      const nameAt = { s: c.span.e - c.name.length, e: c.span.e }
      // name.upper() on an Option<string>: the method is on what is inside
      const inner = recv === 'Option' || recv === 'Result' ? (t as any).args?.[0] as Type | undefined : undefined
      const innerHas = inner && (this.fnNamed(`${receiverName(inner)}.${c.name}`) || (inner.k !== 'struct' && inner.k !== 'enum' && this.fnNamed(c.name)))
      // o.size() on an Option<Map<..>>: the entries are counted by the .len of what is inside
      if (inner && (isMap(inner) || isSet(inner)) && c.name === 'size') {
        this.err(`no method '${c.name}' for ${typeStr(t)}`, c.span, [`this is ${recv === 'Option' ? 'an' : 'a'} ${typeStr(t)} that may not hold a ${(inner as StructType).decl.name}: take it out first, then read its .len`])
      }
      if (innerHas) {
        this.err(`no method '${c.name}' for ${typeStr(t)}`, c.span, [`'${c.name}' is a method of ${typeStr(inner!)}, and this is ${recv === 'Option' ? 'an' : 'a'} ${typeStr(t)} that may not hold one`, `take the value out first: \`match ${this.text(c.obj.span)} { ${recv === 'Option' ? 'Some(v) => v.' + c.name + '(), None => ...' : 'Ok(v) => v.' + c.name + '(), Err(e) => ...'} }\`, \`${this.text(c.obj.span)}.or(fallback).${c.name}()\`, or \`?\``])
      }
      // arm.act(...) on the robot's model (`Arm`) instead of a robot made from it
      const model = this.robotMarker(t)
      if (model) this.err(`no method '${c.name}' for ${typeStr(t)}`, c.span, [`${model.decl.name} names a robot model (${model.desc.id}); the robot itself is a Robot<${model.decl.name}>: \`var arm = ${model.decl.name}()\`, then \`arm.${c.name}(...)\``])
      const known = plain && methods.length && methods.length <= 16 ? [`${typeStr(t)} has: ${methods.join(', ')}`] : []
      this.err(`no method '${c.name}' for ${typeStr(t)}`, c.span, taskMethod
        ? ['`spawn` takes everything after it, so this method is being called on the result of the call, not on the task', c.name === 'within' ? `write \`spawn f() |> within(...)\`, or \`(spawn f()).within(...)\`` : `keep the task first: \`let t = spawn f()\`, then \`t.${c.name}()\``]
        : t.k === 'struct' && t.opaque ? [`${typeStr(t)} is a type parameter of ${t.opaque.fn}: it has only the methods of its bounds${t.opaque.bounds.length ? ` (${t.opaque.bounds.join(' + ')})` : ', and it has none'}`, 'add a trait with this method to its bounds, or take a concrete type']
        : habit ? [`in Tin it is ${habit}`, ...known] : typo ? [`did you mean '${typo}'?`, ...known] : ['x.f(y) is sugar for f(x, y): any function whose first parameter fits can be called as a method', ...known],
        // another language's name for it is replaced; a near name only when it is surely this one misspelt
        !taskMethod && to && this.text(nameAt) === c.name ? (habit ? { span: nameAt, text: to, label: `use ${to}` } : sureFix(c.name, to, cands, nameAt))
          // xs.size() / s.length(): the length is the field .len
          : !taskMethod && habit === 'len (a field)' && e.args.length === 0 ? { span: { s: nameAt.s, e: e.span.e }, text: 'len', label: 'use .len' } : undefined)
    }
    const callee = this.checkExpr(c)
    if (callee.t.k === 'agent') {
      this.noteAsk(c)
      return this.agentTemp(c, callee, (o) => this.ask(o, e.args, hint, e.span))
    }
    return this.indirect(callee, e.args, e.span, c)
  }

  isBytes(t: Type): boolean {
    return t.k === 'struct' && t.decl.prelude && t.decl.name === 'Bytes'
  }

  // ── the program's names beside the library's ──────────────────────────
  // Which function a method call means is decided here and nowhere else. The rule: what the library does for x.f() can
  // be replaced only from the same file, by a function that is not generic and takes x and those arguments. A file or a
  // package a program imports can therefore never change what another file's calls (guards among them) mean.

  /** Whether fd is the program's own: not the standard library's, nor a std module's. */
  programFn(fd: FnDecl | undefined): boolean {
    return !!fd && !fd.prelude && !this.isLibraryDecl(fd)
  }

  /** The standard library's function of that name, whatever the program declared. */
  libFn(key: string): FnDecl | undefined {
    const moved = this.fns.get('std:' + key)
    if (moved) return moved
    const d = this.fns.get(key)
    return d && !this.programFn(d) ? d : undefined
  }

  /** A type the standard library declares or builds in. */
  libType(t: Type): boolean {
    return t.k === 'struct' || t.k === 'enum' ? t.decl.prelude || this.isLibrary(t.decl.span.s) : true
  }

  /** Whether the program's fd may stand where the library has a method of that name, for x.f() written at \`at\`. */
  mayReplace(fd: FnDecl, at: Span, t: Type, nargs: number): boolean {
    return this.embedFile(fd.span.s) === this.embedFile(at.s) && !fd.typeParams.length && this.fits(fd, t, nargs)
  }

  /** Whether \`x.f(...)\` with x of type t and nargs arguments can call fd: it takes x first, and that many more. */
  fits(fd: FnDecl, t: Type, nargs: number): boolean {
    return fd.params.length === nargs + 1 && this.unifies(fd.params[0].type, t, fd.typeParams)
  }

  /** Whether a value of type t can be passed where \`te\` is written, some choice of the type parameters tps given. */
  unifies(te: TypeExpr, t: Type, tps: string[]): boolean {
    if (!this.unbound(te, tps, new Map())) return same(this.resolveType(te, new Map()), t)
    if (te.k === 'array') return t.k === 'array' && this.unifies(te.elem, t.elem, tps)
    if (te.k === 'fn') return t.k === 'fn' && t.params.length === te.params.length && te.params.every((p, i) => this.unifies(p, t.params[i], tps)) && this.unifies(te.ret, t.ret, tps)
    if (tps.includes(te.name) && !te.args.length) return true
    if (te.name === 'Task') return t.k === 'task' && te.args.length === 1 && this.unifies(te.args[0], t.inner, tps)
    if (t.k !== 'struct' && t.k !== 'enum') return false
    const named = te.name === '()' ? t.decl.name === `()${te.args.length}` : this.inNs(this.types, te.name) === t.decl
    return named && te.args.length === t.args.length && te.args.every((a, i) => this.unifies(a, t.args[i], tps))
  }

  /**
   * The function \`x.name(...)\` calls in the program's code: its method T.name, else its function \`name\`, else the
   * library's; where the library has one (its own method or function, or what it derives, such as show), the program's
   * only as mayReplace says. Nothing when the library's answer is derived.
   */
  programMethod(t: Type, key: string, name: string, method: FnDecl | undefined, free: FnDecl | undefined, nargs: number, at: Span): FnDecl | undefined {
    const libMethod = this.libFn(key)
    const std = this.libFn(name)
    const libFree = std && std.params.length > 0 && this.unifies(std.params[0].type, t, std.typeParams) ? std : undefined
    const derived = name === 'show' || name === 'equals' || name === 'hash'
    const offered = !!libMethod || !!libFree || (derived && this.libType(t))
    // a method of the program's own type is not the library's to offer, even where a generic function of the library
    // (max, str) would also take the value
    if (this.programFn(method) && (!(this.libType(t) ? offered : !!libMethod) || this.mayReplace(method!, at, t, nargs))) {
      this.oneMeaning(method!, free, t, name, at)
      return method
    }
    // a function (not a method of the type) never stands in for a derived show or equals either, unless mayReplace says
    if (this.programFn(free) && (!(offered || derived) || this.mayReplace(free!, at, t, nargs))) return free
    if (libMethod ?? libFree) return libMethod ?? libFree
    if (offered || (derived && this.programFn(free))) return undefined
    return method ?? free
  }

  /**
   * The function a plain name written at \`at\` means in the program's code: its own file's declaration; where the
   * library has the name, another file's never replaces it. Where the arguments' number could suit either, the call is
   * refused; a declaration of the main file never reaches into the files it imports (they get the library's). Undefined:
   * no function, or one of the compiler's own (embed, fromJson, ...).
   */
  plainFn(name: string, at: Span, nargs?: number): FnDecl | undefined {
    const fd = this.fnNamed(name)
    if (fd) this.internalName(fd, name, at)
    if (!fd || name.includes('.') || this.libraryCode() || !this.programFn(fd)) return fd
    const lib = this.libFn(name) // (also behind a module's own namespace)
    const builtin = Object.hasOwn(BUILTIN_ARITY, name)
    if (!lib && !builtin) return fd
    const file = this.embedFile(fd.span.s)
    if (file === this.embedFile(at.s)) return fd
    if (file === this.embedFile(0) && this.embedFile(at.s) !== this.embedFile(0)) return lib
    // (assert(cond) may leave the message out)
    const theirs = nargs === undefined || (lib ? lib.params.length : BUILTIN_ARITY[name]) === nargs || (name === 'assert' && nargs === 1)
    const mine = nargs === undefined || fd.params.length === nargs
    if (mine && !theirs) return fd
    if (theirs && !mine) return lib
    this.err(`'${name}' here could be the standard library's or the one in ${file}`, at, [
      `a function of another file never replaces the library's. To call that one, import its file with a name (\`import "..." as m\`, then \`m.${name}(...)\`); to call the library's, give that function another name`,
    ])
  }

  /**
   * A function the standard library declares with a name starting __ is its own: code it did not write may not name it,
   * called, passed on or as a method. Some read raw memory (__raw_str_append_bytes), and the taint rules know others by
   * who calls them (__url_from). The compiler writes its own calls of them as \`lib::__name\`.
   */
  internalName(fd: FnDecl, name: string, at: Span): void {
    if (!name.slice(name.lastIndexOf('.') + 1).startsWith('__') || this.libraryCode() || this.programFn(fd)) return
    this.err(`'${name}' is the standard library's own: a program cannot use it`, at, ['a name starting __ that the standard library declares is not part of the language: call the public function that does what you need (url.parse, csv.parse, ...), or give your own function another name'])
  }

  /** A call the compiler wrote (\`lib::Name\`): the library's variant, function or builtin, whatever the program declares. */
  libCall(name: string, e: Extract<Expr, { k: 'call' }>, hint?: Type): IR {
    const plain: Extract<Expr, { k: 'call' }> = { ...e, callee: { k: 'ident', name, span: e.callee.span } }
    if (name === 'float' || name === 'panic') return this.builtin(name, plain, hint)!
    const variant = this.libVariant(name)
    if (variant) return this.construct(variant, e.args, hint, e.span, true)
    return this.callFn(this.libFn(name)!, e.args, hint, e.span)
  }

  libVariant(name: string): { decl: TypeDecl; index: number } | undefined {
    const v = this.preludeVariants.get(name) ?? this.variants.get(name)
    return v?.decl.prelude ? v : undefined
  }

  /** The method \`T.name\` behind an operator or \`for\`: the library's, unless the program's may replace it here. */
  syntaxMethod(key: string, t: Type, nargs: number, at: Span): FnDecl | undefined {
    const fd = this.fnNamed(key)
    if (this.libraryCode() || !this.programFn(fd)) return fd
    const lib = this.libFn(key)
    return lib && !this.mayReplace(fd!, at, t, nargs) ? lib : fd
  }

  /** Whether every function, type and agent of the program is in the file of this one: no other file to change. */
  onlyFile(at: Span): boolean {
    const file = this.embedFile(at.s)
    const here = (s: number) => this.embedFile(s) === file
    return [...this.fns.values()].every((d) => !this.programFn(d) || here(d.span.s)) && [...this.types.values()].every((d) => d.prelude || this.isLibrary(d.span.s) || here(d.span.s)) && [...this.agents.values()].every((d) => d.prelude || this.isLibrary(d.span.s) || here(d.span.s))
  }

  /**
   * x.f() where a method written in another file and a function of the program that takes x, written in yet another,
   * could both be meant: an imported file's method never takes the call from a function silently. (A method and a
   * function of one file are that file's choice, and the calling file's own method is its own.)
   */
  oneMeaning(method: FnDecl, free: FnDecl | undefined, t: Type, name: string, at: Span): void {
    if (!this.programFn(free) || !free!.params.length || !this.unifies(free!.params[0].type, t, free!.typeParams)) return
    const m = this.embedFile(method.span.s)
    const f = this.embedFile(free!.span.s)
    if (m === this.embedFile(at.s) || m === f) return
    this.err(`'${name}' here could be the method '${method.name}' in ${m} or the function '${free!.name}' in ${f}`, at, [
      `call the one you mean by name, \`${free!.name}(x, ...)\` or \`${method.name}(x, ...)\`, or rename one of them`,
    ])
  }

  /**
   * The program's declaration called \`name\` that \`name.m\` is a method of: a type, an agent (voice or not), a robot,
   * a trait, a constant, a variant or the server. \`look\` reads a table as the caller sees it (inside a module, its own
   * first).
   */
  owner(name: string, look: <T>(m: Map<string, T>, k: string) => T | undefined = (m, k) => m.get(k)): { what: string; span: Span } | undefined {
    const mine = (d: { prelude?: boolean; span: Span } | undefined) => !!d && !d.prelude && !this.isLibrary(d.span.s)
    const type = look(this.types, name)
    if (type) return mine(type) ? { what: this.robots.has(name) ? 'robot' : 'type', span: type.span } : undefined
    const agent = look(this.agents, name)
    if (mine(agent)) return { what: agent!.voice ? 'voice agent' : 'agent', span: agent!.span }
    const trait = look(this.traits, name)
    if (mine(trait)) return { what: 'trait', span: trait!.span }
    const constant = look(this.consts, name)
    if (mine(constant)) return { what: 'constant', span: constant!.span }
    const variant = this.variants.get(name)?.decl
    if (mine(variant)) return { what: 'variant', span: variant!.span }
    if (this.server && this.server.name === name) return { what: 'server', span: this.server.span }
    return undefined
  }

  /**
   * A method is written in the file that declares what it is a method of (owner). A file or a package imported beside
   * it cannot change what \`x.f()\` means there, answer for its agent or move its robot, nor change what printing,
   * comparing, ordering and looping over its values do. Under a module's name only the module declares, and the standard
   * library's values (\`None\`, \`PI\`) take no methods of the program's.
   */
  checkMethodHome(d: FnDecl): void {
    const dot = d.name.lastIndexOf('.')
    if (dot < 0 || !this.programFn(d)) return
    const name = d.name.slice(0, dot)
    const m = d.name.slice(dot + 1)
    const owner = this.owner(name)
    if (!owner) {
      if (this.modules.has(name) && d.ns !== name) {
        this.err(`'${d.name}' is declared outside the module ${name}`, d.span, [`only the file imported \`as ${name}\` declares names under \`${name}.\`: move it into that file, or give it a name without \`${name}.\``])
      }
      if (!this.types.has(name) && (this.libVariant(name) || this.consts.get(name)?.prelude)) {
        this.err(`'${d.name}': ${name} is a value of the standard library, not a type`, d.span, [`a method is declared on a type: give the function a name without \`${name}.\``])
      }
      return
    }
    const home = this.embedFile(owner.span.s)
    if (home === this.embedFile(d.span.s)) return
    const free = this.fns.get(m)
    const other = this.programFn(free) ? ` (there is a function '${m}' in ${this.embedFile(free!.span.s)})` : ''
    if (owner.what === 'type') {
      const why = Object.hasOwn(TYPE_METHODS, m) ? `, or it would change what ${TYPE_METHODS[m]} a ${name} does everywhere` : ''
      this.err(`'${d.name}' is declared outside the file that declares ${name}`, d.span, [
        `a method is written in its type's file, ${home}${why}${other}: move it into that file, or make it a function with a name of its own, \`fn name(x: ${name}, ...)\``,
      ])
    }
    this.err(`'${d.name}' is declared outside the file that declares ${name}`, d.span, [
      `${name} is the ${owner.what} of ${home}, and only that file writes \`${name}.${m}\`, or a call there could mean this instead${other}: move it into that file, or make it a function with a name of its own`,
    ])
  }

  /** The same where the call is written: inside a module, \`Helper.ask\` is its own Helper's, never another file's. */
  ownQualified(fd: FnDecl, name: string, at: Span): void {
    const owner = this.owner(name, (m, k) => this.inNs(m, k))
    if (!owner || this.embedFile(owner.span.s) === this.embedFile(fd.span.s)) return
    this.err(`'${fd.name}' of ${this.embedFile(fd.span.s)} would answer for the ${owner.what} ${name} of ${this.embedFile(owner.span.s)}`, at, ['rename that function: only the file that declares a name writes its methods'])
  }

  /** x.f() where f is a standard function of arrays and x is no array. */
  arraysOnly(c: Extract<Expr, { k: 'field' }>, e: Extract<Expr, { k: 'call' }>, t: Type): never {
    const nameAt = { s: c.span.e - c.name.length, e: c.span.e }
    const text = t.k === 'string' && c.name === 'find' && e.args.length === 1 && e.args[0].k !== 'lambda'
    const bytes = this.isBytes(t) && c.name === 'find' && e.args.length === 2
    this.err(`no method '${c.name}' for ${typeStr(t)}`, c.span,
      [`'${c.name}' works on arrays`, ...(text ? ['to look for text in a string: `s.indexOf(sub)` gives the position (-1 when it is not there), `s.contains(sub)` says whether it is'] : []), ...(bytes ? ['to look for a byte: `b.indexOf(byte, from)` gives the position (-1 when it is not there)'] : [])],
      (text || bytes) && this.text(nameAt) === c.name ? { span: nameAt, text: 'indexOf', label: 'use indexOf' } : undefined)
  }

  indirect(callee: IR, args: Arg[], span: Span, written?: Expr): IR {
    const t = callee.t
    if (t.k !== 'fn') this.err(`cannot call a value of type ${typeStr(t)}: only functions and closures can be called`, span, [`a function value has a type like \`(int) => int\`; to call a method, write value.name(...)`])
    if (args.length !== t.params.length) this.err(`expected ${t.params.length} argument(s), found ${args.length}`, span)
    const [setC, c] = this.temp(callee)
    const irs = args.map((a, i) => this.ownArg(a, this.arg(a, t.params[i])))
    const apply = (xs: IR[]): IR => ({ k: 'calli', callee: load(c, 0, INT), args: [as(c, INT), ...xs], params: [INT, ...t.params], t: t.ret })
    // a spawned call takes its operands with it (checkSpawn), and raw helpers free their own
    if (this.ctx.raw || this.ctx.inSpawn) return seq([setC, apply(irs)], t.ret)
    // A closure copies what it keeps or returns, as a function does: a new string or value passed to it is freed after
    // the call, and so is a new closure that is only called (\`adder(1)(2)\`)
    const fresh = irs.map((x) => this.freshStr(x))
    const owned = irs.map((x, i) => this.isTemp(args[i], x))
    const once = !!written && !this.placeLike(written)
    const { sets, vals } = this.inOrder(irs, irs.map((_, i) => fresh[i] || owned[i]))
    const frees = vals.flatMap((x, i) => (owned[i] ? [this.dropVal(x)] : fresh[i] ? [{ k: 'free', p: as(x, INT), t: VOID } as IR] : []))
    if (once) frees.push(this.dropVal(c))
    const node = apply(vals)
    let out: IR
    if (!frees.length) out = seq([setC, node], t.ret)
    else if (t.ret.k === 'void' || t.ret.k === 'never') out = seq([setC, ...sets, node, ...frees], t.ret)
    else {
      const [setR, r] = this.temp(node)
      out = seq([setC, ...sets, setR, ...frees, r], t.ret)
    }
    if (t.ret.k === 'string') this.freshIR.add(out)
    if (isOwnedT(t.ret) && t.ret.k !== 'task') this.results.add(out)
    return out
  }

  // ── value semantics ────────────────────────────────────────────────────
  // Arrays and structs are values. Storage that can change in place (a `var`,
  // or an `inout` parameter) is never shared: a value is copied when it enters
  // such storage (unless it was just built), and when it is read out of it into
  // anything else. Everything else is immutable, so sharing it is invisible.

  // ── Json reads ─────────────────────────────────────────────────────────
  // Json.field, items and entries return their part as a new value: a deep copy. Where the program only looks at
  // that value (counts it, converts one field, walks the items) the part is read where it is. The answers, the
  // order things are evaluated in and the panics are the same; only the copy and its free are gone.

  /** \`j.method(args)\` where j is a variable holding a Json and method is the standard library's: [j, ...args]. */
  jsonCall(e: Expr, method: string, args: number): Expr[] | undefined {
    if (this.ctx.raw || !this.readsInPlace || e.k !== 'call' || e.args.length !== args || e.callee.k !== 'field' || e.callee.name !== method || e.callee.obj.k !== 'ident') return undefined
    const v = this.lookup(e.callee.obj.name, e.callee.obj.span)
    if (!v || v.type.k !== 'enum' || v.type.decl.name !== 'Json' || !v.type.decl.prelude || !this.fnNamed(`Json.${method}`)?.prelude) return undefined
    return [e.callee.obj, ...e.args]
  }

  /**
   * \`m.get(k)\` given \`d\` for its \`.or(d)\`: [m, k, d] when m is a variable holding a Map (the standard library's get,
   * getOr and or), k a variable of the key type or a literal of it (an int or float, negated or not, a bool, a string
   * with no holes) and d a literal of the value type, so getOr gives what get then or would, and a call that checks the
   * same way.
   */
  mapGetOr(e: Expr, d: Expr): Expr[] | undefined {
    if (this.ctx.raw || !this.readsInPlace || e.k !== 'call' || e.args.length !== 1 || e.callee.k !== 'field' || e.callee.name !== 'get' || e.callee.obj.k !== 'ident') return undefined
    if (!this.fnNamed('Map.get')?.prelude || !this.fnNamed('Map.getOr')?.prelude) return undefined
    const m = this.lookup(e.callee.obj.name, e.callee.obj.span)
    if (!m || !isMap(m.type)) return undefined
    const [kt, vt] = (m.type as StructType).args!
    const num = (x: Expr, k: 'int' | 'float'): boolean => x.k === k || (x.k === 'unary' && x.op === '-' && x.e.k === k)
    const lit = (x: Expr, t: Type) => (t.k === 'int' ? num(x, 'int') : t.k === 'float' ? num(x, 'float') : t.k === 'bool' ? x.k === 'bool' : t.k === 'string' ? x.k === 'str' && x.parts.every((p) => typeof p === 'string') : false)
    const k = e.args[0]
    const key = k.k === 'ident' ? this.lookup(k.name, k.span) : undefined
    if (!(key ? same(key.type, kt) : lit(k, kt)) || !lit(d, vt)) return undefined
    return [e.callee.obj, k, d]
  }

  /** \`j.field("name")\`, the name written as a string: [j, "name"]. */
  jsonFieldCall(e: Expr): Expr[] | undefined {
    const parts = this.jsonCall(e, 'field', 1)
    return parts && parts[1].k === 'str' ? parts : undefined
  }

  /** The function that gives \`e.len\` without e, when e is a Json's items or entries (or those of one field). */
  jsonCount(e: Expr): { fn: string; args: Expr[] } | undefined {
    if (e.k !== 'call' || e.args.length || e.callee.k !== 'field' || (e.callee.name !== 'items' && e.callee.name !== 'entries')) return undefined
    const m = e.callee.name
    const direct = this.jsonCall(e, m, 0)
    if (direct) return { fn: m === 'items' ? '__json_len' : '__json_entry_count', args: direct }
    const field = this.fnNamed(`Json.${m}`)?.prelude ? this.jsonFieldCall(e.callee.obj) : undefined
    return field && { fn: m === 'items' ? '__json_field_len' : '__json_field_entry_count', args: field }
  }

  /**
   * \`for x in j.items()\` (or entries): the loop borrows the array inside j, as \`for x in xs\` borrows xs. Not when
   * the body might change j, nor when j is a name a match bound.
   */
  jsonLent(e: Extract<Expr, { k: 'for' }>): { sets: IR[]; arr: IR; len: IR } | undefined {
    const it = e.iter
    if (it.k !== 'call' || it.callee.k !== 'field' || (it.callee.name !== 'items' && it.callee.name !== 'entries')) return undefined
    const parts = this.jsonCall(it, it.callee.name, 0)
    if (!parts) return undefined
    const v = this.rootVar(parts[0])
    if (!v || v.matched || (v.inplace && this.mayChange(e.body, v))) return undefined
    const j = this.checkExpr(parts[0])
    const tag = it.callee.name === 'items' ? 'Arr' : 'Obj'
    const variant = (j.t as EnumType).variants.find((x) => x.name === tag)!
    const payload = variant.fields[0]
    const [setA, a] = this.temp(iff(bin('i32.eq', load(j, 0, INT), int(variant.tag), BOOL), load(j, payload.off, payload.type), as(int(0), payload.type), payload.type))
    const [setN, n] = this.temp(iff(bin('i32.eq', load(j, 0, INT), int(variant.tag), BOOL), load(a, 0, INT), int(0), INT))
    return { sets: [setA, setN], arr: a, len: n }
  }

  /** The variable a place expression (x, x.f, x[i], nested) is rooted at. */
  rootVar(e: Expr): Var | undefined {
    if (e.k === 'ident') return this.lookup(e.name, e.span)
    if (e.k === 'field' || e.k === 'index') return this.rootVar(e.obj)
    return undefined
  }

  /** Is this place a part of a resource (x.f or x[i] somewhere below a value of a resource type)? Any holder can
   *  change it, so nothing may borrow it: what is read out is copied, and a loop or match over it takes a copy. */
  throughResource(e: Expr): boolean {
    if (e.k !== 'field' && e.k !== 'index') return false
    return isResource(this.placeType(e.obj)) || this.throughResource(e.obj)
  }

  /** Does this expression's value live in changeable storage (or, with onlyInout, in an inout parameter)? */
  shared(e: Expr, onlyInout = false): boolean {
    switch (e.k) {
      case 'ident': {
        const v = this.rootVar(e)
        return !!v && (onlyInout ? !!v.inout : !!v.inplace)
      }
      case 'field':
        // a part of a resource changes whenever any of its holders changes it: what is read out of it is copied
        return (!onlyInout && this.throughResource(e)) || this.shared(e.obj, onlyInout)
      case 'index':
        return !this.noted(this.mapReads, e) && ((!onlyInout && this.throughResource(e)) || this.shared(e.obj, onlyInout))
      case 'try':
        return this.shared(e.e, onlyInout)
      // (a block, and so an if, always gives a new value: it moves its own local out, or copies the place its tail
      // names, see dropScope; another copy would leave that one behind)
      case 'match':
        // a part of something else (see placeLike): of the subject, through a binding, or of what an arm names
        return this.placeLike(e) && ((this.placeLike(e.subject) && this.shared(e.subject, onlyInout)) || e.arms.some((a) => this.shared(a.body, onlyInout)))
      default:
        return false
    }
  }

  /** Built right here, so nothing else can hold it. */
  fresh(e: Expr): boolean {
    switch (e.k) {
      case 'int': case 'float': case 'bool': case 'char': case 'str': case 'duration': case 'frequency': case 'angle': case 'lambda':
        return true
      case 'array':
      case 'tuple':
        return e.items.every((i) => this.fresh(i))
      case 'structLit':
        return e.fields.every((f) => this.fresh(f.value))
      default:
        return false
    }
  }

  /**
   * `toVar`: the value becomes part of storage that owns it (a var, an element, a field, a
   * literal): copy unless it is a new value. Otherwise copy only out of changeable storage.
   */
  own(e: Expr, ir: IR, toVar: boolean): IR {
    if (this.ctx?.raw || !isOwnedT(ir.t) || this.guards.has(ir)) return ir
    // (a string that is already new, such as a constant built where it is named: a copy would leave it behind)
    return (toVar ? this.placeLike(e) : this.shared(e)) && !this.freshStr(ir) ? this.copyVal(ir) : ir
  }

  // ── borrows and changes ────────────────────────────────────────────────
  // A name that only borrows (a \`let\` of something unchanging, a match binding, a loop item, a parameter) must never
  // point into storage that changes while the name is alive. A \`let\` copies out of changeable storage; a match and a
  // loop take a copy when their body changes what they read; and within one expression, an operand is copied when
  // another operand changes what it points into before it is used.

  /** The places the value of \`e\` may point into, each as a path: the variable, then field names and '[]'. */
  lentPaths(e: Expr): string[][] {
    switch (e.k) {
      case 'ident':
        return this.unitVariant(e.name) ? [] : [[e.name]]
      case 'field':
        return this.lentPaths(e.obj).map((p) => [...p, e.name])
      case 'index':
        return this.lentPaths(e.obj).map((p) => [...p, '[]'])
      case 'try':
        return this.lentPaths(e.e)
      case 'match':
        // an arm's own bindings are parts of the subject, which is listed
        return [...this.lentPaths(e.subject), ...e.arms.flatMap((a) => {
          const bound = this.patternNames(a.pat)
          return this.lentPaths(a.body).filter((p) => !bound.includes(p[0]))
        })]
      default:
        return []
    }
  }

  patternNames(p: Pattern): string[] {
    if (p.k === 'bind') return [p.name]
    if (p.k === 'tuple') return p.items.flatMap((x) => this.patternNames(x))
    if (p.k === 'variant') return p.args.flatMap((a) => this.patternNames(a.pat))
    return []
  }

  placePath(e: Expr): string[] | undefined {
    if (e.k === 'ident') return [e.name]
    if (e.k !== 'field' && e.k !== 'index') return undefined
    const p = this.placePath(e.obj)
    return p && [...p, e.k === 'field' ? e.name : '[]']
  }

  /** push, pop and every method some type declares with an \`inout\` receiver. */
  changesReceiver(name: string): boolean {
    if (!this.changers) {
      this.changers = new Set(['push', 'pop'])
      for (const d of this.fns.values()) {
        if (!d.params[0]?.inout) continue
        const short = d.name.slice(Math.max(d.name.lastIndexOf('.'), d.name.lastIndexOf(':')) + 1)
        this.changers.add(short)
        if (short === 'push') this.ownPush = true
      }
    }
    return this.changers.has(name)
  }

  /**
   * The places running \`e\` may change: assignment targets, \`&\` arguments and receivers of changing methods. An
   * array's push moves or frees none of its items, so its path ends in '+', which no deeper read starts with.
   */
  changedPaths(e: unknown, out: string[][] = []): string[][] {
    this.changesReceiver('push')
    const visit = (n: any): void => {
      if (!n || typeof n !== 'object' || !this.hasChange(n)) return
      if (Array.isArray(n)) return n.forEach(visit)
      // an agent's settings and options run where it is made; its handlers run later, on what they captured
      if (n.k === 'agent') return Object.entries(n.body).forEach(([key, v]) => key === 'handlers' || visit(v))
      const target: Expr | undefined = n.k === 'assign' ? n.target : n.k === 'ref' ? n.e : n.k === 'call' && n.callee?.k === 'field' && this.changesReceiver(n.callee.name) ? n.callee.obj : undefined
      const path = target && this.placePath(target)
      // (not when a type has its own push, nor for \`m[k].push\`, which puts the entry back)
      if (path) out.push(n.k === 'call' && n.callee.name === 'push' && !this.ownPush && !path.includes('[]') ? [...path, '+'] : path)
      for (const key in n) if (key !== 'span') visit(n[key])
    }
    visit(e)
    return out
  }

  /** Is there an assignment, a \`&\` or a changing method's call anywhere in this part of the tree? (Seen once.) */
  hasChange(n: any): boolean {
    if (!n || typeof n !== 'object') return false
    let has = this.withChange.get(n)
    if (has !== undefined) return has
    has = n.k === 'assign' || n.k === 'ref' || (n.k === 'call' && n.callee?.k === 'field' && this.changesReceiver(n.callee.name))
    if (!has) for (const key in n) if (key !== 'span' && this.hasChange(n[key])) { has = true; break }
    this.withChange.set(n, has!)
    return has!
  }

  /** Could a change at one of \`changed\` move or free what is read at one of \`read\`? One path starts the other. */
  overlaps(read: string[][], changed: string[][]): boolean {
    return read.some((r) => changed.some((c) => r.every((x, i) => i >= c.length || c[i] === x)))
  }

  /** Mark the operands of \`e\` that another operand changes before \`e\` is done with them. */
  guardOperands(e: Extract<Expr, { k: 'call' | 'binary' | 'str' }>): void {
    // almost every operator and call: nothing after the first operand can change anything
    if (e.k === 'binary' && this.inert(e.r) && e.l.k !== 'ref') return
    const parts: Expr[] = []
    let receiver = false
    if (e.k === 'binary') parts.push(e.l, e.r)
    else if (e.k === 'str') {
      for (const p of e.parts) if (typeof p !== 'string') parts.push(p)
    } else {
      if (e.callee.k === 'field') {
        parts.push(e.callee.obj)
        receiver = this.changesReceiver(e.callee.name)
      } else parts.push(e.callee)
      parts.push(...e.args)
    }
    if (parts.length < 2) return
    if (parts[0].k !== 'ref' && parts.every((p, i) => i === 0 || (this.inert(p) && (!receiver || this.rootName(p) !== this.rootName(parts[0]))))) return
    // what the call itself changes: a \`&\` argument and a changing method's receiver, seen by every other operand
    const during = parts.map((p, i) => {
      const path = p.k === 'ref' ? this.placePath(p.e) : i === 0 && receiver ? this.placePath(p) : undefined
      return path ? [path] : []
    })
    const reads = parts.map((p, i) => (p.k === 'ref' || (i === 0 && receiver) ? [] : this.lentPaths(p)))
    // only what comes after the first operand that reads storage is searched for changes
    const first = reads.findIndex((r) => r.length)
    if (first < 0) return
    const changed = parts.map((p, i) => (i > first ? this.changedPaths(p) : []))
    parts.forEach((p, i) => {
      const read = reads[i]
      if (!read.length) return
      if (parts.some((_, j) => j !== i && (this.overlaps(read, during[j]) || (j > i && this.overlaps(read, changed[j]))))) this.hazards.add(this.hazardKey(p))
    })
  }

  /**
   * \`use\` only reads its operands, so a copy made for one of them (a hazard) is freed once it has run, and so is an
   * operand that is a new array, struct or enum (\`written\` as these expressions).
   */
  spent(xs: IR[], use: (xs: IR[]) => IR, written: Expr[] = []): IR {
    const owned = xs.map((x, i) => (this.guards.has(x) && x.t.k !== 'string') || (!this.ctx?.raw && ['array', 'struct', 'enum'].includes(x.t.k) && !!written[i] && this.isTemp(written[i], x)))
    return owned.some(Boolean) ? this.freeingTemps(xs, use, false, owned) : use(xs)
  }

  /** One hole of \`"{x}"\`, or what print and str show: the text of x, formatted when it has a spec. */
  shownPart(v: IR, spec: FormatSpec | undefined, span: Span, written: Expr): IR {
    let text = v
    const out = this.spent([v], (o) => (text = spec ? this.formatted(o[0], spec, span) : this.show(o[0], span)), [written])
    if (out !== text && this.freshStr(text)) this.freshIR.add(out)
    return out
  }

  /** Does running \`e\` change the variable the place \`place\` is part of? */
  changesPlace(place: Expr, e: Expr): boolean {
    if (this.ctx.raw || this.inert(e)) return false
    const path = this.placePath(place)
    return !!path && this.overlaps([[path[0]]], this.changedPaths(e))
  }

  /** The type of a place, from its variable's declared type (undefined when that does not tell). */
  placeType(e: Expr): Type | undefined {
    if (e.k === 'ident') return this.lookup(e.name, e.span)?.type
    if (e.k !== 'field' && e.k !== 'index') return undefined
    const t = this.placeType(e.obj)
    if (!t) return undefined
    if (e.k === 'field') return t.k === 'struct' ? t.fields.find((f) => f.name === e.name)?.type : undefined
    return isMap(t) ? (t as StructType).args![1] : t.k === 'array' ? t.elem : undefined
  }

  /**
   * A place with each index and key that is computed replaced by a hidden local, whose \`let\` goes to \`lets\` in the
   * order they ran (from the variable out). \`key\` names the local for one index of the place.
   */
  bindKeys(e: Expr, lets: Stmt[], key?: { at: Expr; name: string; found?: Expr }): Expr {
    if (e.k === 'field') return { ...e, obj: this.bindKeys(e.obj, lets, key) }
    if (e.k !== 'index') return e
    const obj = this.bindKeys(e.obj, lets, key)
    const at = key?.at === e
    const x = e.idx
    if (!at && (x.k === 'int' || x.k === 'char' || x.k === 'bool' || (x.k === 'str' && x.parts.every((p) => typeof p === 'string')) || (x.k === 'ident' && x.name.includes('$')))) return { ...e, obj }
    const name = at ? key!.name : `at$${++this.entryCount}`
    const t = this.placeType(e.obj)
    if (t && isMap(t)) this.holdTypes.set(name, (t as StructType).args![0])
    // an array's index is an int, and the value may need telling: a typed agent reply, \`xs[Picker.ask("which?")] += 1\`
    else if (t?.k === 'array') this.holdTypes.set(name, INT)
    lets.push({ k: 'let', name, mutable: false, value: x, span: x.span })
    const bound: Expr = { ...e, obj, idx: { k: 'ident', name, span: x.span } }
    if (at) key!.found = bound
    return bound
  }

  /** An array item that owns nothing (a number) already has its place found once for \`op=\` (below). */
  indexedOnce(target: Expr): boolean {
    if (target.k !== 'index') return false
    const t = this.placeType(target.obj)
    return t?.k === 'array' && !isOwnedT(t.elem)
  }

  /** Is some index on the way to this place more than reading: a call, or anything else that may differ when run again? */
  computedIndex(place: Expr): boolean {
    if (place.k === 'field') return this.computedIndex(place.obj)
    return place.k === 'index' && (!this.inert(place.idx) || this.computedIndex(place.obj))
  }

  /** Running it changes nothing: names, literals, and fields, items and operators over them. */
  inert(e: Expr): boolean {
    switch (e.k) {
      case 'int': case 'float': case 'bool': case 'char': case 'duration': case 'frequency': case 'angle': case 'ident':
        return true
      case 'str':
        return e.parts.every((p) => typeof p === 'string')
      case 'field':
        return this.inert(e.obj)
      case 'index':
        return this.inert(e.obj) && this.inert(e.idx)
      case 'unary':
        return this.inert(e.e)
      case 'binary':
        return this.inert(e.l) && this.inert(e.r)
      default:
        return false
    }
  }

  /** An expression by its place in the source, as the compiler written in Tin names it too. */
  hazardKey(e: Expr): string {
    return `${this.ctx?.prelude ? 'p' : ''}${e.span.s}:${e.span.e}:${e.k}`
  }

  guard(e: Expr, ir: IR): IR {
    if (this.ctx?.raw || !isOwnedT(ir.t) || !this.shared(e)) return ir
    const copy = this.copyVal(ir)
    this.guards.add(copy)
    if (copy.t.k === 'string') this.freshIR.add(copy)
    return copy
  }

  /** Does \`body\` change a variable that the value of \`e\` points into? */
  changedUnder(e: Expr, body: Expr): boolean {
    if (this.placeLike(e) && this.throughResource(e)) return true
    return this.placeLike(e) && this.lentPaths(e).some((p) => {
      const v = this.lookup(p[0], e.span)
      return !!v?.inplace && this.mayChange(body, v)
    })
  }

  /** A match reads its subject where it is. When a guard or an arm changes that storage, it matches on a copy. */
  matchChanges(e: Extract<Expr, { k: 'match' }>, t: Type): boolean {
    if (!this.placeLike(e.subject)) return false
    if (this.throughResource(e.subject)) return true
    const read = this.lentPaths(e.subject).filter((p) => !!this.lookup(p[0], e.subject.span)?.inplace)
    if (!read.length) return false
    // with nothing bound but numbers, only a guard can leave a later arm testing a value that has gone
    return this.overlaps(read, this.changedPaths(e.arms.some((a) => this.bindsOwned(a.pat, t)) ? e.arms.flatMap((a) => [a.guard, a.body]) : e.arms.map((a) => a.guard)))
  }

  /** Does the pattern, against a value of type t, bind a name to something the value owns? */
  bindsOwned(p: Pattern, t: Type): boolean {
    if (p.k === 'bind') return isOwnedT(t)
    if (p.k === 'tuple') return t.k === 'struct' && p.items.some((item, i) => !!t.fields[i] && this.bindsOwned(item, t.fields[i].type))
    if (p.k !== 'variant' || t.k !== 'enum') return false
    const variant = t.variants.find((v) => v.name === p.name)
    return !!variant && p.args.some((a, i) => {
      const f = p.positional ? variant.fields[i] : variant.fields.find((f) => f.name === a.field)
      return !!f && this.bindsOwned(a.pat, f.type)
    })
  }

  /**
   * An \`inout\` argument (a variable, or a part of one such as \`p.list\`) is found after the other arguments have run,
   * when one of them changes its variable (\`f(&xs, { xs = [2]; 5 })\`): found first, it could be gone by the time of the
   * call.
   */
  inoutLast(decl: FnDecl, args: Arg[], irs: IR[], use: (xs: IR[]) => IR): IR {
    if (this.ctx?.raw) return use(irs)
    // a receiver guardOperands left alone, because another type's method of this name changes its receiver
    const recv = args[0] && isIR(args[0]) ? this.origin.get(args[0]) : undefined
    if (recv && !decl.params[0]?.inout && !this.guards.has(irs[0]) && this.changesReceiver(decl.name.slice(Math.max(decl.name.lastIndexOf('.'), decl.name.lastIndexOf(':')) + 1))) {
      const read = this.lentPaths(recv)
      if (read.length && args.some((a, j) => j > 0 && !isIR(a) && this.overlaps(read, this.changedPaths(a)))) irs = [this.guard(recv, irs[0]), ...irs.slice(1)]
    }
    if (!decl.params.some((p) => p.inout)) return use(irs)
    const exprs = args.map((a) => (isIR(a) ? this.origin.get(a) : a))
    const late = decl.params.some((p, i) => {
      const x = exprs[i]
      if (!p.inout || !x) return false
      const root = this.placePath(x)?.slice(0, 1)
      return !!root && exprs.some((o, j) => j !== i && !!o && this.overlaps([root], this.changedPaths(o)))
    })
    if (!late) return use(irs)
    const sets: IR[] = []
    const xs = irs.map((ir, i) => {
      // (an argument without a value, such as one that always leaves, cannot be held)
      if (decl.params[i]?.inout || ir.t.k === 'void' || ir.t.k === 'never') return ir
      const [setT, t] = this.temp(ir)
      sets.push(setT)
      if (this.freshIR.has(ir)) this.freshIR.add(t)
      if (this.guards.has(ir)) this.guards.add(t)
      return t
    })
    const out = use(xs)
    return seq([...sets, out], out.t)
  }

  /** A call argument is borrowed: the callee copies whatever it keeps. A spawned call outlives the caller, so it copies.
   *  A part of a resource is never lent: the callee may change the resource through another holder, so it gets a copy. */
  ownArg(a: Arg, ir: IR): IR {
    const e = isIR(a) ? this.origin.get(a) : a
    if (!this.ctx?.inSpawn && e && !this.ctx?.raw && this.throughResource(e)) return this.guard(e, ir)
    if (!this.ctx?.inSpawn) return ir
    return e ? this.own(e, ir, true) : ir
  }

  /** A part of a new struct or enum value. */
  ownPart(a: Arg, ir: IR): IR {
    const e = isIR(a) ? this.origin.get(a) : a
    return e ? this.own(e, ir, true) : ir
  }

  /**
   * A value leaving a function. The caller owns what a call returns, so it must be
   * new: a place is copied, unless it is an owned local being moved out.
   */
  ownResult(e: Expr, ir: IR): IR {
    if (this.ctx?.raw || !isOwnedT(ir.t) || !this.placeLike(e)) return ir
    if (e.k === 'ident') {
      const v = this.lookup(e.name, e.span)
      if (v?.owned && this.ctx.scopes.some((sc) => sc.get(e.name) === v)) return ir
    }
    return this.freshStr(ir) ? ir : this.copyVal(ir)
  }

  /** Does `e` evaluate to an existing value (a variable or a part of one) rather than a new one? */
  /** The variant a name means here: library code sees library variants; a hint of a library enum picks its own. */
  variantNamed(name: string, hint?: Type): { decl: TypeDecl; index: number } | undefined {
    const lib = this.preludeVariants.get(name)
    if (lib && (this.libraryCode() || (hint?.k === 'enum' && hint.decl === lib.decl))) return lib
    return this.variants.get(name)
  }

  /** \`name\` is a variant without fields, and no variable in scope has that name. */
  unitVariant(name: string): boolean {
    if (name === 'lib::Null') return true
    const v = this.variantNamed(name)
    if (!v || v.decl.def.k !== 'enum' || v.decl.def.variants[v.index]?.fields.length) return false
    for (let c: Ctx | undefined = this.ctx; c; c = c.parent) for (const sc of c.scopes) if (sc.has(name)) return false
    return true
  }

  placeLike(e: Expr): boolean {
    switch (e.k) {
      case 'ident':
        // a payload-free variant (\`Empty\`, \`None\`) is a shared constant in static data, not a place
        return !this.unitVariant(e.name)
      case 'field':
        return true
      case 'index':
        // \`m[k]\` of a Map is what Map.at returns: a new value
        return !this.noted(this.mapReads, e)
      case 'match':
        // a part of something else only when every arm is (checkMatch copies the place arms of a mixed match, and all
        // of them when the match holds what it matches on)
        return !this.noted(this.newMatches, e) && e.arms.length > 0 && e.arms.every((a) => this.placeLike(a.body))
      case 'try':
        // x? is part of x: a place when x is one; the payload of a new Result (\`f()?\`) is new, and checkTry moves it out
        return this.placeLike(e.e)
      default:
        return false
    }
  }

  /** Argument `i` of a call to `decl`: an inout argument must be a changeable place; others are owned. */
  pass(decl: FnDecl, i: number, a: Arg, ir: IR): IR {
    if (!decl.params[i]?.inout) return this.ownArg(a, ir)
    const e = isIR(a) ? this.origin.get(a) : a
    const short = decl.name.replace(/^.*\./, '')
    if (this.ctx.inSpawn) this.err(`'${short}' changes its argument in place, so it cannot be spawned: the task could outlive the variable`, e?.span ?? { s: 0, e: 0 }, ['call it directly, or pass a copy and return the result'])
    if (!e) this.err(`'${short}' changes its argument in place, so it needs a variable`, { s: 0, e: 0 })
    this.mutableRoot(e, `call '${short}', which changes`)
    return ir
  }

  /**
   * Every argument for an `inout` parameter is marked at the call: `addJoint(&arm, 1.5)`,
   * so a reader can see which calls change what. A method receiver (`arm.addJoint(1.5)`)
   * needs no mark. Returns the arguments with the marks removed.
   */
  markedArgs(decl: FnDecl, args: Arg[]): Arg[] {
    const short = decl.name.replace(/^.*\./, '')
    return args.map((a, i) => {
      const p = decl.params[i]
      if (isIR(a)) return a
      if (a.k === 'ref') {
        if (!p?.inout) this.err(`'${short}' does not change its ${p ? `'${p.name}'` : ''} argument, so it takes no \`&\``, a.span, [], { span: { s: a.span.s, e: a.e.span.s }, text: '', label: 'remove the &' })
        return a.e
      }
      if (p?.inout && !this.ctx?.raw) {
        const root = this.rootVar(a)
        if (root && !root.inplace) this.mutableRoot(a, `call '${short}', which changes`)
        this.err(`'${short}' changes this argument in place; mark it at the call: &${this.text(a.span)}`, a.span, [`the parameter is \`${p.name}: inout ...\``], { span: { s: a.span.s, e: a.span.s }, text: '&', label: 'mark the argument with &' })
      }
      return a
    })
  }

  /** Changing a value in place needs a `var` (or an `inout` parameter) at its root. */
  /**
   * The first \`m[k]\` (from the root variable out) in a place being changed, when m is a Map:
   * \`counts[w].push(1)\` changes the entry under w. Typed from the variable's declared type.
   */
  mapEntry(e: Expr): Extract<Expr, { k: 'index' }> | undefined {
    const chain: Expr[] = []
    let x = e
    while (x.k === 'field' || x.k === 'index') {
      chain.push(x)
      x = x.obj
    }
    if (x.k !== 'ident') return undefined
    const v = this.lookup(x.name, x.span)
    if (!v || !(v.mutable || v.inout || v.inplace)) return undefined
    let t: Type = v.type
    for (const n of chain.reverse()) {
      if (n.k === 'index') {
        if (isMap(t)) return n as Extract<Expr, { k: 'index' }>
        if (t.k !== 'array') return undefined
        t = t.elem
      } else if (n.k === 'field') {
        if (t.k !== 'struct') return undefined
        const f = t.fields.find((f) => f.name === (n as Extract<Expr, { k: 'field' }>).name)
        if (!f) return undefined
        t = f.type
      }
    }
    return undefined
  }

  /**
   * A statement that changes part of a map entry, rewritten as Swift does for a subscript:
   * \`m[k].push(x)\` is \`{ let key = k; var entry = m[key]; entry.push(x); m[key] = entry }\`.
   * Without it the change would go to a copy and be lost.
   */
  mapEntryWrite(st: Expr): Stmt | undefined {
    let place: Expr | undefined
    let refArg = -1
    if (st.k === 'assign' && (st.target.k === 'field' || st.target.k === 'index')) place = st.target.obj
    else if (st.k === 'call' && st.callee.k === 'field' && this.mapEntry(st.callee.obj)) place = st.callee.obj
    else if (st.k === 'call') {
      // f(&m[k]): the entry is passed inout
      refArg = st.args.findIndex((a) => a.k === 'ref' && !!this.mapEntry(a.e))
      if (refArg >= 0) place = (st.args[refArg] as Extract<Expr, { k: 'ref' }>).e
    }
    if (!place) return undefined
    const q = this.mapEntry(place)
    if (!q) return undefined
    if (st.k === 'call' && st.callee.k === 'field' && refArg < 0) {
      // only calls that change their receiver: push/pop, or a method whose first parameter is inout
      const name = st.callee.name
      const changes = name === 'push' || name === 'pop' || [...this.fns.values()].some((d) => (d.name === name || d.name.endsWith('.' + name)) && d.params[0]?.inout)
      if (!changes) return undefined
    }
    const n = ++this.entryCount
    const span = st.span
    const key = `key$${n}`
    const entry = `entry$${n}`
    // \`m[k].f = grow(&m)\`: a value or an argument that changes the map runs before the entry is taken out of it, after
    // the keys and indexes, so what is put back is not the entry as it was before
    const lets: Stmt[] = []
    const held: Stmt[] = []
    let found = q
    const hold = (v: Expr, t: Type | undefined): Expr => {
      const name = `hold$${++this.entryCount}`
      if (t) this.holdTypes.set(name, t)
      held.push({ k: 'let', name, mutable: false, value: v, span: v.span })
      return { k: 'ident', name, span: v.span }
    }
    let source: Stmt | Expr = st
    if (st.k === 'assign') {
      const compound = st.value.k === 'binary' && st.value.l === st.target ? st.value : undefined
      if (this.changesPlace(q.obj, compound ? compound.r : st.value)) {
        const at = { at: q, name: key, found: undefined as Expr | undefined }
        const target = this.bindKeys(st.target, lets, at)
        found = at.found as typeof q
        source = { ...st, target, value: hold(compound ? { ...compound, l: target } : st.value, this.placeType(st.target)) }
      }
    } else {
      const c = st as Extract<Expr, { k: 'call' }>
      if (c.args.some((a, i) => i !== refArg && this.changesPlace(q.obj, a))) {
        const at = { at: q, name: key, found: undefined as Expr | undefined }
        const place = refArg >= 0 ? (c.args[refArg] as Extract<Expr, { k: 'ref' }>).e : (c.callee as Extract<Expr, { k: 'field' }>).obj
        const bound = this.bindKeys(place, lets, at)
        found = at.found as typeof q
        const t = refArg < 0 && (c.callee as Extract<Expr, { k: 'field' }>).name === 'push' ? this.placeType(place) : undefined
        const args = c.args.map((a, i) => (i === refArg ? { ...(a as Extract<Expr, { k: 'ref' }>), e: bound } : this.changesPlace(q.obj, a) ? hold(a, t?.k === 'array' ? t.elem : undefined) : a))
        source = { ...c, args, callee: refArg >= 0 ? c.callee : { ...(c.callee as Extract<Expr, { k: 'field' }>), obj: bound } }
      }
    }
    const subst = (x: Expr): Expr => (x === found ? { k: 'ident', name: entry, span: q.span } : x.k === 'field' || x.k === 'index' ? { ...x, obj: subst(x.obj) } : x)
    let body: Expr
    const s = source as Expr
    if (s.k === 'assign') {
      const target = subst(s.target)
      // xs[i] += v shares the target node with the value's left side: keep sharing it
      const value = s.value.k === 'binary' && s.value.l === s.target ? { ...s.value, l: target } : s.value
      body = { ...s, target, value }
    } else if (refArg >= 0) {
      const c = s as Extract<Expr, { k: 'call' }>
      body = { ...c, args: c.args.map((a, i) => (i === refArg ? { ...(a as Extract<Expr, { k: 'ref' }>), e: subst((a as Extract<Expr, { k: 'ref' }>).e) } : a)) }
    } else {
      const c = s as Extract<Expr, { k: 'call' }>
      body = { ...c, callee: subst(c.callee) }
    }
    const map = (found as typeof q).obj
    const at = (): Expr => ({ k: 'index', obj: map, idx: { k: 'ident', name: key, span: q.idx.span }, span: q.span })
    return {
      k: 'expr',
      span,
      e: {
        k: 'block',
        span,
        stmts: [
          ...(lets.length ? lets : [{ k: 'let', name: key, mutable: false, value: q.idx, span: q.idx.span } as Stmt]),
          ...held,
          { k: 'let', name: entry, mutable: true, value: at(), span: q.span },
          { k: 'expr', e: body, span },
          { k: 'expr', e: { k: 'assign', target: at(), value: { k: 'ident', name: entry, span: q.span }, span }, span },
        ],
      },
    } as Stmt
  }

  /**
   * \`xs.sort()\` as a statement: the standard library's sort, reverse, map, trim, ... return a new value and
   * leave the receiver as it is, so the call would do nothing. (Python, JS and Rust habits write exactly this.)
   */
  unusedPure(e: Expr, r: IR): void {
    if (this.ctx.prelude || this.ctx.raw) return
    this.freeCallUnused(e, r)
    if (e.k !== 'call' || e.callee.k !== 'field' || !PURE_METHODS.has(e.callee.name)) return
    if (r.t.k !== 'array' && r.t.k !== 'string') return
    const name = e.callee.name
    const recv = e.callee.obj
    const own = [`Array.${name}`, `string.${name}`, name].some((n) => this.fns.get(n) && !this.fns.get(n)!.prelude)
    if (own) return
    const what = r.t.k === 'array' ? 'array' : 'string'
    const rt = this.text(recv.span)
    const call = this.text(e.span)
    const plain = recv.k === 'ident' && !!this.lookup(recv.name, recv.span)?.mutable
    // sort() and reverse() change the array in other languages, so `x = x.sort()` is what was meant; map, filter, trim
    // and the rest return a new value there too, and where the writer wanted it is not known
    const back = plain && ['sort', 'sortBy', 'reverse'].includes(name)
    this.err(`${name}() returns a new ${what}; it does not change ${rt}`, e.span, [`keep the result: \`${rt} = ${call}\`${back ? '' : ', or `let out = ' + call + '`'}`], back ? { span: e.span, text: `${rt} = ${call}`, label: `assign it back to ${rt}` } : undefined)
  }

  /** \`sort(xs)\`, \`contains(xs, 1)\`, \`s.startsWith("a")\` on a line of their own: the library's function only answers, so
   *  the line does nothing. A program's own function of that name is its own business. */
  freeCallUnused(e: Expr, r: IR): void {
    if (e.k !== 'call') return
    const c = e.callee
    const free = c.k === 'ident' && !this.lookup(c.name, c.span)
    const name = free || c.k === 'field' ? (c as { name: string }).name : ''
    const makes = free && PURE_METHODS.has(name)
    // \`save().isOk()\` drops a Result on purpose: the line does what the inner call does
    const asks = QUESTIONS.has(name) && !e.args.some(mayAct) && !(c.k === 'field' && mayAct(c.obj))
    if (!makes && !asks) return
    for (const [n, d] of this.fns) if ((n === name || n.endsWith(`.${name}`)) && !d.prelude) return
    if (r.t.k === 'void' || r.t.k === 'never') return
    if (asks) this.err(`the result of ${name}() is not used: this statement does nothing`, e.span, ['use it, as in `if ...` or `assert(...)`, or remove the line'])
    if (r.t.k !== 'array' && r.t.k !== 'string') return
    const what = r.t.k === 'array' ? 'array' : 'string'
    const recv = e.args[0]
    const of = recv ? this.text(recv.span) : 'its argument'
    const plain = recv?.k === 'ident' && !!this.lookup(recv.name, recv.span)?.mutable
    const call = this.text(e.span)
    const back = plain && ['sort', 'sortBy', 'reverse'].includes(name)
    this.err(`${name}() returns a new ${what}; it does not change ${of}`, e.span, [`keep the result: ${plain ? `\`${of} = ${call}\`` : `\`let out = ${call}\``}`], back ? { span: e.span, text: `${of} = ${call}`, label: `assign it back to ${of}` } : undefined)
  }

  /** A statement that does nothing cannot be meant: \`x == 1\` (not an assertion), \`assert\` without its call, a value on
   *  its own line (\`assert; x == 1\` once passed for a test). */
  noEffect(e: Expr, branchEnd: boolean): void {
    if (this.ctx.prelude || this.ctx.raw) return
    const named = e.k === 'ident' && !this.lookup(e.name, e.span) && !!(this.fnNamed(e.name) || ['str', 'int', 'char', 'float', 'i64', 'exit'].includes(e.name))
    // the last line of an if's or a match arm's block: a plain value there is that branch's (unused) value
    if (branchEnd && !named && ['ident', 'int', 'float', 'duration', 'frequency', 'angle', 'bool', 'char', 'str', 'field', 'array', 'tuple', 'structLit'].includes(e.k)) return
    const nothing = 'this value is not used: the statement does nothing'
    const keep = ['print it, return it, or remove the line; `let _ = ...` says on purpose that it is dropped']
    const leading = ['a line that starts with `-` is a new statement: put the operator at the end of the line before']
    switch (e.k) {
      case 'ident':
        if (named) this.err(`\`${e.name}\` is a function: this line does not call it`, e.span, [`call it with its arguments: \`${e.name}(...)\``])
        this.err(nothing, e.span, keep)
        break
      case 'binary':
        // \`ok || fail()\` runs fail(): an operator that chooses whether the right side runs is a statement when it does
        if ((e.op === '&&' || e.op === '||') && mayAct(e.r)) return
        this.err(`the result of \`${e.op}\` is not used: this statement does nothing`, e.span, e.op === '==' ? ['to check it in a test: `assert(a == b)`; to change a variable: `a = b`'] : e.op === '-' ? leading : keep)
        break
      case 'unary':
        this.err(`the result of \`${e.op}\` is not used: this statement does nothing`, e.span, e.op === '-' ? leading : keep)
        break
      // not an index: xs[i] panics out of bounds, so it does something
      case 'int': case 'float': case 'duration': case 'frequency': case 'angle': case 'bool': case 'char': case 'str': case 'lambda': case 'field':
        this.err(nothing, e.span, keep)
        break
      case 'array': case 'tuple':
        if (!e.items.some(mayAct)) this.err(nothing, e.span, keep)
        break
      case 'structLit':
        if (!e.fields.some((f) => mayAct(f.value))) this.err(nothing, e.span, keep)
        break
    }
  }

  mutableRoot(e: Expr, what: string): void {
    if (this.ctx?.raw) return
    // as a statement this is rewritten (mapEntryWrite); inside an expression it would change a copy
    const entry = this.mapEntry(e)
    if (entry) {
      const m = this.text(entry.obj.span)
      const k = this.text(entry.idx.span)
      this.err(`cannot ${what} a map entry inside an expression: it would change a copy`, e.span, [`take the entry out, change it, and put it back: \`var entry = ${m}[${k}]\`, change \`entry\`, then \`${m}[${k}] = entry\``, 'as a statement of its own, `' + this.text(e.span) + '...` does this for you'])
    }
    const v = this.rootVar(e)
    const verb = what.endsWith('changes') ? `cannot ${what} its argument` : `cannot ${what} this`
    if (!v) this.err(`${verb}: it is a temporary value`, e.span, ['bind it first: `var x = ...`, then change x'])
    if (v.inplace) return
    // a resource changes in place through any holder: \`let\` fixes which resource the name holds, not its fields
    if (isResource(this.placeType(e)) || this.throughResource(e)) return
    if (v.loopOf?.map) {
      const m = v.loopOf.iter
      const k = v.loopOf.index!
      const rest = this.text(e.span).slice(v.name.length)
      this.err(`${verb}: '${v.name}' is the value of a for loop over ${m}, a read-only view`, e.span, [`change the entry through its key: \`for ${k}, ${v.name} in ${m} { ${m}[${k}]${rest}... }\` (${m} must be a var)`])
    }
    if (v.matched) {
      this.err(`${verb}: '${v.name}' is bound by a match arm, a read-only view of the value matched`, e.span, [`copy it into a var (\`var w = ${v.name}\`), change that, and assign the whole value back to what was matched, e.g. \`o = Some(w)\``])
    }
    if (v.loopOf) {
      const xs = v.loopOf.iter
      const i = v.loopOf.index ?? 'i'
      const rest = this.text(e.span).slice(v.name.length)
      const simple = /^[A-Za-z_][A-Za-z0-9_.]*$/.test(xs)
      this.err(`${verb}: '${v.name}' is the item of a for loop, a read-only view of ${xs}`, e.span, simple
        ? [`change the array through its index: \`for ${i}, ${v.name} in ${xs} { ${xs}[${i}]${rest}... }\` (${xs} must be a var)`]
        : ['loop over a var with an index and change the item through it: `for i, x in xs { xs[i]... }`'])
    }
    const param = v.letAt === undefined
    const fix = !param && this.src.startsWith('let', v.letAt!) ? { span: { s: v.letAt!, e: v.letAt! + 3 }, text: 'var', label: `declare ${v.name} with var` } : undefined
    this.err(`${verb}: '${v.name}' is immutable`, e.span, param
      ? [`parameters are read-only; take it as \`${v.name}: inout ${typeStr(v.type)}\` to change the caller's variable`]
      : [`declare it with \`var ${v.name} = ...\` to change it`], fix)
  }

  /**
   * End of a block: free the arrays and structs its `var`s own. A var's storage
   * is never shared (values are copied in and out of it), so nothing else can
   * still point into it. The one exception is the block's own result: a var
   * the result reads from is left alone. Leaving early (`return`, `break`,
   * `continue`) skips the frees, which only leaks.
   */
  dropScope(items: IR[], t: Type, owned: Var[], block: Expr): IR {
    if (t.k === 'never') return seq(items, t)
    const last = block.k === 'block' ? block.stmts[block.stmts.length - 1] : undefined
    const tail = last && last.k === 'expr' && t.k !== 'void' ? last.e : undefined
    // A block's value is always a new value: an owned local of this block is moved out,
    // and any other place is copied before the locals are freed.
    const keep = new Set<Var>()
    let result = tail ? items[items.length - 1] : undefined
    // so a block's string is its user's to free, when it was moved out, copied, or new (see newOrStatic)
    let mine = false
    if (tail && result && isOwnedT(result.t) && !this.ctx.raw) {
      if (this.placeLike(tail)) {
        const v = tail.k === 'ident' ? owned.find((o) => o === this.lookup(tail.name, tail.span)) : undefined
        if (v) keep.add(v)
        else result = this.copyVal(result)
        mine = result.t.k === 'string'
      } else mine = result.t.k === 'string' && this.newOrStatic(result)
    }
    const drops = owned.filter((v) => !keep.has(v)).map((v) => this.dropVal(local(v.local, v.type)))
    if (!tail || !result) return seq([...items, ...drops], t)
    let out: IR
    if (!drops.length) out = seq([...items.slice(0, -1), result], t)
    else {
      const [setR, r] = this.temp(result)
      out = seq([...items.slice(0, -1), setR, ...drops, r], t)
    }
    if (mine && t.k === 'string') this.freshIR.add(out)
    return out
  }

  /**
   * Leaving blocks early (`return`, `break`, `continue`, `?`): free the owned locals of every
   * block being left (frames from `from` on), after the value being returned is computed.
   * `moved` is an owned local handed to the caller as the result; it is not freed.
   */
  exit(from: number, jump: IR, moved?: Var): IR {
    this.exits++
    if (this.ctx.raw) return jump
    const vars = (this.ctx.frames ?? []).slice(from).flat().filter((v) => v !== moved)
    if (!vars.length) return jump
    const drops = vars.map((v) => this.dropVal(local(v.local, v.type)))
    if (jump.k === 'return' && jump.v) {
      const [setR, r] = this.temp(jump.v)
      return seq([setR, ...drops, { k: 'return', v: r, t: NEVER }], NEVER)
    }
    return seq([...drops, jump], NEVER)
  }

  /** Could running `e` change `v`? Conservative: any assignment, push/pop or call argument rooted at v. */
  /** \`b.x.y\` as "b.x.y" when it is a variable followed by fields only. */
  fieldPath(e: Expr): string | undefined {
    if (e.k === 'ident') return e.name
    if (e.k === 'field') {
      const o = this.fieldPath(e.obj)
      return o === undefined ? undefined : o + '.' + e.name
    }
    return undefined
  }

  /**
   * Loop-invariant array headers. For each array \`P\` (a variable or a field path) indexed as
   * \`P[i]\` in a loop, when nothing in the loop can change P's length or storage (no assignment to P
   * or a part of the path leading to it, no push/pop or other method call on anything rooted at
   * the same variable, no \`&root\` argument, no new binding of the root's name), P's length and data
   * pointer are read once before the loop and every \`P[i]\` inside uses them. Element stores
   * (\`P[i] = v\`) keep both. Bounds checks stay, against the same length. Value semantics make this
   * local: no other code can hold P. Lambdas get their own context and see nothing hoisted.
   */
  hoistArrays(parts: Expr[], bound: (string | undefined)[] = []): { sets: IR[]; done: () => void } {
    const none = { sets: [] as IR[], done: () => {} }
    if (!this.ctx || this.ctx.inSpawn) return none
    const paths = new Map<string, string>() // path -> root name
    const names = new Set<string>(bound.filter((x): x is string => !!x))
    let calls = false
    const visit = (n: any) => {
      if (!n || typeof n !== 'object') return
      if (Array.isArray(n)) return n.forEach(visit)
      if (n.k === 'index') {
        const p = this.fieldPath(n.obj)
        if (p !== undefined) paths.set(p, p.split('.')[0])
      }
      if (n.k === 'lambda') for (const q of n.params ?? []) if (q?.name) names.add(q.name)
      if (n.k === 'let') {
        if (n.name) names.add(n.name)
        for (const x of n.names ?? []) names.add(x)
      }
      if (n.k === 'for') {
        if (n.name) names.add(n.name)
        if (n.index) names.add(n.index)
      }
      if (n.k === 'spawn' || n.k === 'agent') calls = true
      for (const key in n) if (key !== 'span') visit(n[key])
    }
    parts.forEach(visit)
    if (!paths.size || calls) return none
    // a match arm or anything else that binds names: any non-ident node carrying the root's name
    const binds = (root: string) => {
      let hit = false
      const look = (n: any) => {
        if (hit || !n || typeof n !== 'object') return
        if (Array.isArray(n)) return n.forEach(look)
        if (n.k !== 'ident' && n.k !== 'field' && (n.name === root || n.bind === root || (Array.isArray(n.names) && n.names.includes(root)))) hit = true
        for (const key in n) if (key !== 'span') look(n[key])
      }
      parts.forEach(look)
      return hit
    }
    const changes = (path: string, root: string): boolean => {
      let hit = false
      const look = (n: any) => {
        if (hit || !n || typeof n !== 'object') return
        if (Array.isArray(n)) return n.forEach(look)
        if (n.k === 'assign') {
          // P[i] = v (or deeper, P[i].f = v) changes elements only; anything else on the path changes P
          let t = n.target
          let indexed = false
          while (t.k === 'index' || (t.k === 'field' && this.fieldPath(t) === undefined)) {
            if (t.k === 'index') indexed = true
            t = t.obj
          }
          const f = this.fieldPath(t)
          if (f !== undefined && f.split('.')[0] === root && !(indexed && f === path) && (path === f || path.startsWith(f + '.') || f.startsWith(path + '.') || !indexed)) hit = true
        }
        if (n.k === 'ref' && this.rootName(n.e) === root) hit = true
        if (n.k === 'call' && n.callee?.k === 'field' && this.rootName(n.callee.obj) === root) hit = true
        for (const key in n) if (key !== 'span') look(n[key])
      }
      parts.forEach(look)
      return hit
    }
    const outer = this.ctx.hoisted
    const mine = new Map(outer ?? [])
    const sets: IR[] = []
    for (const [path, root] of paths) {
      if (mine.has(path) || names.has(root) || binds(root) || changes(path, root)) continue
      const v = this.ctx.scopes.some((sc) => sc.has(root)) ? this.lookup(root, { s: 0, e: 0 }) : undefined
      if (!v) continue
      let obj: IR = local(v.local, v.type)
      let ok = true
      for (const name of path.split('.').slice(1)) {
        const t = obj.t
        const f = t.k === 'struct' ? t.fields.find((f) => f.name === name && !f.name.startsWith('__')) : undefined
        if (!f) {
          ok = false
          break
        }
        obj = load(obj, f.off, f.type)
      }
      if (!ok || obj.t.k !== 'array') continue
      const [setH, hdr] = this.temp(obj)
      const [setL, len] = this.temp(load(hdr, 0, INT))
      const [setD, data] = this.temp(as(load(hdr, 8, INT), obj.t))
      sets.push(setH, setL, setD)
      mine.set(path, { len, data })
    }
    if (!sets.length) return none
    this.ctx.hoisted = mine
    return { sets, done: () => void (this.ctx.hoisted = outer) }
  }

  mayChange(e: unknown, v: Var): boolean {
    const visit = (n: any): boolean => {
      if (!n || typeof n !== 'object') return false
      if (Array.isArray(n)) return n.some(visit)
      if (n.k === 'assign' && (n.target.k === 'ident' ? n.target.name === v.name : this.rootName(n.target) === v.name)) return true
      // f(&xs): an inout argument changes it
      if (n.k === 'ref' && this.rootName(n.e) === v.name) return true
      if (n.k === 'call') {
        const c = n.callee
        if (c.k === 'field' && this.rootName(c.obj) === v.name) return true
        if (n.args.some((a: Expr) => this.rootName(a) === v.name)) return true
      }
      for (const key in n) if (key !== 'span' && visit(n[key])) return true
      return false
    }
    return visit(e)
  }

  rootName(e: Expr): string | undefined {
    if (e.k === 'ident') return e.name
    if (e.k === 'field' || e.k === 'index') return this.rootName(e.obj)
    return undefined
  }

  /** Could the value of `e` point into `v`'s storage? (Places rooted at v, through if/match/blocks.) */
  readsVar(e: Expr, v: Var): boolean {
    switch (e.k) {
      case 'ident':
      case 'field':
      case 'index':
        return this.rootVar(e) === v
      case 'block': {
        const last = e.stmts[e.stmts.length - 1]
        return !!last && last.k === 'expr' && this.readsVar(last.e, v)
      }
      case 'if':
        return this.readsVar(e.then, v) || (!!e.else && this.readsVar(e.else, v))
      case 'match':
        return e.arms.some((a) => this.readsVar(a.body, v))
      default:
        return false
    }
  }

  /**
   * Make `dst`'s storage hold `src`: free what dst owns, move src's contents into dst's block,
   * and free src's now-empty block. Used for `xs = ...` on an inout parameter, whose block
   * belongs to the caller's variable.
   */
  replaceInPlace(dst: IR, src: IR): IR {
    if (dst.t.k === 'array') {
      const elem = dst.t.elem
      return call(this.prelude('__drop_replace', [elem]), [dst, src])
    }
    const t = dst.t as StructType
    return seq([
      ...t.fields.filter((f) => isOwnedT(f.type)).map((f) => this.dropVal(load(dst, f.off, f.type))),
      { k: 'copy', d: as(dst, INT), s: as(src, INT), n: int(t.size), t: VOID },
      { k: 'free', p: as(src, INT), t: VOID },
    ])
  }

  // ── labeled arguments and defaults ─────────────────────────────────────
  // \`f(a, size: 3)\`: a name before a value names the parameter it fills, in the declared order (so it can never swap
  // two values); a parameter a call leaves out takes its default, a constant written where the function is declared.

  /** A default: a constant (a literal, \`[]\`, a variant, a struct of those), after every parameter without one. */
  checkDefault(decl: FnDecl, p: Param, i: number, t: Type): void {
    if (decl.tool) this.err(`a tool's parameters take no default: the model gives every one`, p.default!.span, [`make '${p.name}' an Option<${typeStr(t)}> and pick the value in the tool`])
    if (p.inout) this.err(`an inout parameter takes no default: the call changes what it is given`, p.default!.span)
    if (!this.constDefault(p.default!)) this.err(`a default is a constant: a literal, [], a variant, or a struct of those`, p.default!.span, [`compute anything else in ${decl.name}: give '${p.name}' a constant here, or no default`])
    const after = decl.params.slice(i + 1).find((q) => !q.default)
    if (after) this.err(`'${after.name}' comes after '${p.name}', which has a default, so it needs one too`, after.span, ['put the parameters with defaults last'])
    this.coerce(this.checkExpr(p.default!, t), t, p.default!.span)
  }

  constDefault(e: Expr): boolean {
    switch (e.k) {
      case 'int': case 'float': case 'bool': case 'char': case 'duration': case 'frequency': case 'angle':
        return true
      case 'str':
        return e.parts.every((x) => typeof x === 'string')
      case 'unary':
        return e.op === '-' && ['int', 'float', 'duration', 'frequency', 'angle'].includes(e.e.k)
      case 'array':
        return e.items.every((x) => this.constDefault(x))
      case 'ident':
        return this.unitVariant(e.name)
      case 'call':
        return e.callee.k === 'ident' && !!this.variantNamed(e.callee.name) && e.args.every((x) => this.constDefault(x))
      case 'structLit':
        return e.fields.every((f) => this.constDefault(f.value))
      default:
        return false
    }
  }

  /** The arguments of a call to \`decl\`, one per parameter: names resolved, defaults written in where they are left out. */
  labeledArgs(decl: FnDecl, args: Arg[]): Arg[] {
    const named = (a: Arg): a is Extract<Expr, { k: 'labeled' }> => !isIR(a) && (a as Expr).k === 'labeled'
    if (!args.some(named) && (args.length >= decl.params.length || !decl.params[args.length]?.default)) return args
    const short = decl.name.replace(/^.*\./, '')
    // a fresh copy per call: the checker keeps notes about each expression it sees
    const fill = (p: Param): Expr => structuredClone(p.default!)
    const out: Arg[] = []
    let next = 0
    let seen = false
    for (const a of args) {
      if (!named(a)) {
        if (seen) this.err(`a value without a name comes after a named one in this call to '${short}'`, isIR(a) ? { s: 0, e: 0 } : (a as Expr).span, ['name it too, or put it before the named ones'])
        out.push(a)
        next++
        continue
      }
      seen = true
      const at = decl.params.findIndex((p, i) => i >= next && p.name === a.name)
      if (at < 0) {
        const nameAt = { s: a.span.s, e: a.span.s + a.name.length }
        if (decl.params.some((p, i) => i < next && p.name === a.name)) this.err(`'${a.name}' is given twice in this call to '${short}'`, nameAt, ['each parameter takes one value'])
        const names = decl.params.map((p) => p.name)
        const near = nearest(a.name, names)
        this.err(`'${short}' has no parameter '${a.name}'`, nameAt, [`its parameters: ${names.join(', ')}`], near ? { span: nameAt, text: near, label: `use ${near}` } : undefined)
      }
      for (; next < at; next++) {
        const p = decl.params[next]
        if (!p.default) this.err(`'${p.name}' comes before '${a.name}' in '${short}' and has no default: give it first`, a.span)
        out.push(fill(p))
      }
      out.push(a.value)
      next = at + 1
    }
    for (; next < decl.params.length && decl.params[next].default; next++) out.push(fill(decl.params[next]))
    return out
  }

  /** Free an owned value and everything it owns: strings, arrays, structs and enums are freed; closures, agents and tasks
   *  are counted references, so dropping one releases one reference. */
  dropVal(ir: IR): IR {
    if (!isOwnedT(ir.t)) return discard(ir)
    if (ir.t.k === 'string') return { k: 'free', p: as(ir, INT), t: VOID }
    if (ir.t.k === 'fn') return call(this.prelude('__drop_fn'), [as(ir, INT)])
    if (ir.t.k === 'agent') return this.host('agent_drop', [ir])
    if (ir.t.k === 'task') return call(this.dropTask(ir.t), [ir])
    if (ir.t.k === 'enum') return call(this.dropEnum(ir.t), [ir])
    if (ir.t.k === 'array') {
      const elem = ir.t.elem
      return call(this.prelude(isOwnedT(elem) ? '__drop_arr' : '__drop_flat', isOwnedT(elem) ? [elem] : []), isOwnedT(elem) ? [ir] : [as(ir, INT)])
    }
    if (isResource(ir.t)) return call(this.dropRes(ir.t), [ir])
    return call(this.dropStruct(ir.t as StructType), [ir])
  }

  /** One holder fewer of a resource; the last frees its block and what its fields own. A count at int's largest value
   *  stays (see __copy_res): the block is kept for good rather than counted wrong. */
  dropRes(t: StructType): IRFunc {
    const key = 'drop:' + typeStr(t)
    const cached = this.fnCache.get(key)
    if (cached) return cached
    const fn = this.newFunc(key, [t], VOID)
    this.fnCache.set(key, fn)
    const p = local(0, t)
    const holders = load(p, 0, INT)
    const last = seq([
      ...t.fields.filter((f) => isOwnedT(f.type)).map((f) => this.dropVal(load(p, f.off, f.type))),
      { k: 'free', p: as(p, INT), t: VOID },
    ])
    fn.body = iff(bin('i32.gt_s', holders, int(1), BOOL), store(p, 0, bin('i32.sub', holders, bin('i32.ne', holders, int(2147483647), BOOL), INT)), last)
    return fn
  }

  /**
   * One value fewer holds the task (record [state][result][holders]). The last one frees the record, and the result
   * it owns, once the task has finished (state 1: the host wrote it as the task ended and forgot the record). A
   * task still running or stopped (state 0 or 2) keeps its record: the host still writes it when the task ends.
   */
  dropTask(t: Extract<Type, { k: 'task' }>): IRFunc {
    const key = 'drop:' + typeStr(t)
    const cached = this.fnCache.get(key)
    if (cached) return cached
    const fn = this.newFunc(key, [t], VOID)
    this.fnCache.set(key, fn)
    const p = local(0, t)
    const holders = load(p, 12, INT)
    const done = seq([
      ...(isOwnedT(t.inner) ? [this.dropVal(load(p, 4, t.inner))] : []),
      { k: 'free', p: as(p, INT), t: VOID },
    ])
    const last = iff(bin('i32.eq', load(p, 0, INT), int(1), BOOL), done, store(p, 12, int(0)))
    // a count at int's largest value stays (see __copy_task): the record is kept for good
    fn.body = iff(bin('i32.gt_s', holders, int(1), BOOL), store(p, 12, bin('i32.sub', holders, bin('i32.ne', holders, int(2147483647), BOOL), INT)), last)
    return fn
  }

  dropStruct(t: StructType): IRFunc {
    const key = 'drop:' + typeStr(t)
    const cached = this.fnCache.get(key)
    if (cached) return cached
    const fn = this.newFunc(key, [t], VOID)
    this.fnCache.set(key, fn)
    const src = local(0, t)
    fn.body = seq([
      ...t.fields.filter((f) => isOwnedT(f.type)).map((f) => this.dropVal(load(src, f.off, f.type))),
      { k: 'free', p: as(src, INT), t: VOID },
    ])
    return fn
  }

  /** A copy of an owned value: arrays, structs, enums and strings are copied deep; closures, agents and tasks are shared
   *  (one more reference). */
  copyVal(ir: IR): IR {
    if (!isOwnedT(ir.t)) return ir
    if (ir.t.k === 'array' && !isOwnedT(ir.t.elem)) return as(call(this.prelude('__copy_flat'), [as(ir, INT), int(elemSize(ir.t.elem))]), ir.t)
    if (ir.t.k === 'array') return call(this.prelude('__copy_arr', [ir.t.elem]), [ir])
    if (SHARE && (ir.t.k === 'string' || ir.t.k === 'enum')) return call(this.shareFn(ir.t), [ir])
    if (ir.t.k === 'string') return call(this.prelude('__copy_str'), [ir])
    // closures are shared: a copy is one more reference (see __copy_fn)
    if (ir.t.k === 'fn') return as(call(this.prelude('__copy_fn'), [as(ir, INT)]), ir.t)
    // agents are shared too: a copy is one more reference (the host counts them)
    if (ir.t.k === 'agent') return this.host('agent_retain', [ir])
    // a task is shared too: its record counts the values that hold it (see dropTask)
    if (ir.t.k === 'task') return as(call(this.prelude('__copy_task'), [as(ir, INT)]), ir.t)
    if (ir.t.k === 'enum') return call(this.copyEnum(ir.t), [ir])
    // a resource is shared: a copy is one more holder (see dropRes)
    if (isResource(ir.t)) return as(call(this.prelude('__copy_res'), [as(ir, INT)]), ir.t)
    return call(this.copyStruct(ir.t as StructType), [ir])
  }

  /**
   * SHARE: one more holder. Static data (below the heap) has no header and is never counted. A count at its largest
   * value (all ones) stays there, and __free never takes from it: such a block is kept for good rather than counted wrong.
   */
  shareFn(t: Type): IRFunc {
    const key = 'share:' + typeStr(t)
    const cached = this.fnCache.get(key)
    if (cached) return cached
    const fn = this.newFunc(t.k === 'string' ? '__share_str' : key, [t], t)
    this.fnCache.set(key, fn)
    const src = local(0, t)
    const count = bin('i32.sub', as(src, INT), int(4))
    const heap = bin('i32.ge_u', as(src, INT), { k: 'heapbase', t: INT }, BOOL)
    const held = load(count, 0, INT)
    const more = bin('i32.add', held, int(1))
    const next = SHARE_START === 1 ? more : iff(bin('i32.eq', held, int(0), BOOL), int(SHARE_START), more, INT)
    const bump = iff(bin('i32.ne', held, int(-1), BOOL), store(count, 0, next), undefined)
    fn.body = seq([iff(heap, bump, undefined), src], t)
    return fn
  }

  /** SHARE: the block has another holder */
  held(x: IR): IR {
    return bin('i32.ne', load(bin('i32.sub', as(x, INT), int(4)), 0, INT), int(0), BOOL)
  }

  /** A deep copy of an enum value, its payload included. */
  copyEnum(t: EnumType): IRFunc {
    const key = 'copy:' + typeStr(t)
    const cached = this.fnCache.get(key)
    if (cached) return cached
    const fn = this.newFunc(key, [t], t)
    this.fnCache.set(key, fn)
    fn.locals.push(t)
    const id = fn.locals.length - 1
    const p = local(id, t)
    const src = local(0, t)
    const tag = load(src, 0, INT)
    // every variant gets a new block, payload-free ones too: a host-made unit value lives on the heap
    fn.body = t.variants.reduceRight<IR>((rest, v) => iff(bin('i32.eq', tag, int(v.tag), BOOL), seq([
      set(id, { k: 'alloc', size: int(v.size), t }),
      store(p, 0, int(v.tag)),
      ...v.fields.map((f) => store(p, f.off, this.copyVal(load(src, f.off, f.type)))),
      p,
    ], t), rest, t), src)
    return fn
  }

  /** Free an enum value and what its payload owns. */
  dropEnum(t: EnumType): IRFunc {
    const key = 'drop:' + typeStr(t)
    const cached = this.fnCache.get(key)
    if (cached) return cached
    const fn = this.newFunc(key, [t], VOID)
    this.fnCache.set(key, fn)
    const src = local(0, t)
    const tag = load(src, 0, INT)
    const fields = t.variants.filter((v) => v.fields.some((f) => isOwnedT(f.type))).reduceRight<IR | undefined>((rest, v) => iff(bin('i32.eq', tag, int(v.tag), BOOL), seq(v.fields.filter((f) => isOwnedT(f.type)).map((f) => this.dropVal(load(src, f.off, f.type)))), rest), undefined)
    const last = seq([...(fields ? [fields] : []), { k: 'free', p: as(src, INT), t: VOID }])
    // SHARE: while another holds it, giving it up only counts down (__free); what it owns stays
    fn.body = SHARE && fields ? iff(this.held(src), { k: 'free', p: as(src, INT), t: VOID }, last) : last
    if (SHARE && fields) this.sharedDrops.push({ fn, type: typeStr(t), plain: last })
    return fn
  }

  copyStruct(t: StructType): IRFunc {
    const key = 'copy:' + typeStr(t)
    const cached = this.fnCache.get(key)
    if (cached) return cached
    const fn = this.newFunc(key, [t], t)
    this.fnCache.set(key, fn)
    fn.locals.push(t)
    const id = fn.locals.length - 1
    const p = local(id, t)
    const src = local(0, t)
    fn.body = seq([
      set(id, { k: 'alloc', size: int(t.size), t }),
      ...t.fields.map((f) => store(p, f.off, this.copyVal(load(src, f.off, f.type)))),
      p,
    ], t)
    return fn
  }

  /** The ttl of `part.cached(ttl)`, when it is written as a string or a Duration literal. */
  checkCacheTtl(e: Expr) {
    // the same lifetime written another way; any other value is a choice about cost the writer makes
    let use: string | undefined
    if (e.k === 'duration') {
      if (e.ms === 300_000 || e.ms === 3_600_000) return
    } else if (e.k === 'str' && e.parts.length <= 1 && e.parts.every((x) => typeof x === 'string')) {
      const s = (e.parts[0] as string | undefined) ?? ''
      if (['5m', '5min', '300s'].includes(s)) use = '5min'
      else if (['1h', '60m', '60min', '3600s'].includes(s)) use = '1h'
    } else return
    this.err('cached() takes 5min or 1h', e.span, ['the ttl is a Duration, and a prompt cache lives 5 minutes or 1 hour'], use ? { span: e.span, text: use, label: `use ${use}` } : undefined)
  }

  callFn(decl: FnDecl, args: Arg[], hint: Type | undefined, span: Span): IR {
    // arm.ask(Pilot, goal) lends the robot's verbs by name: they are the program's tools from here
    if (decl.prelude && decl.name === 'Robot.ask') for (const v of ROBOT_VERBS) this.toolId(this.fns.get(v)!)
    this.useFn(decl, span)
    // std/regex's compile("literal"): the pattern is checked now, with the Err compile would give at run time
    if (args.length === 1 && !isIR(args[0]) && (args[0] as Expr).k === 'str' && decl.name.endsWith('.compile') && this.embedFile(decl.span.s) === 'std/regex.tin') {
      const a = args[0] as Extract<Expr, { k: 'str' }>
      if (a.parts.length <= 1 && a.parts.every((x) => typeof x === 'string')) {
        const why = regexError((a.parts[0] as string | undefined) ?? '')
        if (why) this.err(why, a.span, ['the pattern is a literal, so it is checked when the program compiles'])
      }
    }
    // part.cached(ttl): a written ttl that is not 5min or 1h is refused here, with the one that was meant
    if (decl.prelude && decl.name === 'MessagePart.cached' && args.length === 2 && !isIR(args[1])) this.checkCacheTtl(args[1] as Expr)
    args = this.labeledArgs(decl, args)
    args = this.markedArgs(decl, args)
    if (args.length !== decl.params.length) {
      const sig = `${decl.name}(${decl.params.map((p) => `${p.name}: ${typeStr2(p.type)}`).join(', ')})`
      // max(xs): the largest item of an array is xs.max()
      const one = args.length === 1 && decl.prelude && (decl.name === 'min' || decl.name === 'max') && !isIR(args[0]) ? (args[0] as Expr) : undefined
      const which = decl.name === 'min' ? 'smallest' : 'largest'
      this.err(`${decl.name} takes ${decl.params.length} argument(s), found ${args.length}`, span, one ? [`signature: ${sig}`, `the ${which} item of an array is \`xs.${decl.name}()\` (an Option: None when it is empty)`] : [`signature: ${sig}`], one ? { span, text: `${this.text(one.span)}.${decl.name}()`, label: `use .${decl.name}()` } : undefined)
    }
    if (decl.params.filter((p) => p.inout).length > 1) {
      const seen = new Map<Var, number>()
      decl.params.forEach((p, i) => {
        if (!p.inout) return
        const a = args[i]
        const ex = isIR(a) ? this.origin.get(a) : a
        const v = ex && this.rootVar(ex)
        if (v && seen.has(v)) this.err(`'${v.name}' is passed as \`inout\` twice; each inout argument must be a different variable`, ex!.span)
        if (v) seen.set(v, i)
      })
    }
    const tps = decl.typeParams
    if (!tps.length) {
      const fn = this.instFn(decl, [], span)
      const irs = args.map((a, i) => this.pass(decl, i, a, this.arg(a, fn.params[i], this.paramWhy(decl, i, fn.params[i]))))
      this.checkOverlap(decl, args, irs)
      return this.callResult(decl, this.inoutLast(decl, args, irs, (ys) => this.freeingTemps(ys, (xs) => call(fn, xs), this.keepsNothing(decl), this.ownedTemps(decl, args, ys), this.returnsCopies(decl), this.readAtUse(decl, args))))
    }
    const b = new Map<string, Type>()
    const irs: IR[] = []
    // the parameters' types are named where the function is declared (x402.paid's Usdc is x402.Usdc), wherever it is called
    const declType = (te: TypeExpr): Type => {
      const saved = this.typeNs
      this.typeNs = decl.ns ?? ''
      try {
        return this.resolveType(te, b)
      } finally {
        this.typeNs = saved
      }
    }
    const isLambda = (a: Arg) => !isIR(a) && a.k === 'lambda'
    // arguments whose own type depends on context (`[]`, `None`) wait until the others have spoken
    const needsContext = (a: Arg) => {
      if (isIR(a)) return false
      if (a.k === 'array') return a.items.length === 0
      if (a.k === 'ident' && !this.lookup(a.name, a.span)) return (this.variantNamed(a.name)?.decl.typeParams.length ?? 0) > 0
      return false
    }
    const plain = (a: Arg, i: number) => {
      const pt = decl.params[i].type
      if (!this.unbound(pt, tps, b)) irs[i] = this.arg(a, declType(pt))
      else {
        irs[i] = isIR(a) ? a : this.checkExpr(a)
        this.matchTE(pt, irs[i].t, tps, b)
      }
    }
    // pass 1: ordinary arguments pin down type parameters
    args.forEach((a, i) => {
      if (!isLambda(a) && !needsContext(a)) plain(a, i)
    })
    if (hint && decl.ret && hint.k !== 'void') this.matchTE(decl.ret, hint, tps, b)
    args.forEach((a, i) => {
      if (!isLambda(a) && needsContext(a)) plain(a, i)
    })
    // pass 2: lambdas, whose parameter types now come from the context
    args.forEach((a, i) => {
      if (!isLambda(a)) return
      const pt = decl.params[i].type
      const lam = a as Extract<Expr, { k: 'lambda' }>
      if (pt.k !== 'fn') {
        // a type parameter (reduce's init): the lambda gives its own type, from its annotations or from what is already known
        if (pt.k === 'name' && tps.includes(pt.name) && !pt.args.length) {
          const known = this.unbound(pt, tps, b) ? undefined : declType(pt)
          if (known && known.k !== 'fn') this.err(`${decl.name} takes ${typeStr(known)} here, found a function`, lam.span)
          irs[i] = this.checkLambda(lam, known as FnType | undefined)
          this.matchTE(pt, irs[i].t, tps, b)
          return
        }
        this.err(`${decl.name} does not take a function here`, lam.span, this.notFnNotes(decl.name, decl.params[i].name), this.withinFix(decl.name, args, lam, span))
      }
      const params = pt.params.map((p) => (this.unbound(p, tps, b) ? undefined : declType(p)))
      const ret = this.unbound(pt.ret, tps, b) ? undefined : declType(pt.ret)
      irs[i] = this.checkLambda(lam, undefined, params, ret)
      this.matchTE(pt, irs[i].t, tps, b)
    })
    // std span() with a block that gives no value: T cannot be void, so it is the prelude's __span_void
    if (decl.prelude && decl.name === 'span' && !b.has(tps[0]) && irs[1]?.t.k === 'fn' && (irs[1].t as FnType).ret.k === 'void' && this.fns.has('__span_void')) {
      return this.callFn(this.fnNamed('__span_void')!, args, hint, span)
    }
    for (const p of tps) {
      if (b.has(p)) continue
      const example = decl.name === 'newMap' ? 'var m: Map<string, int> = newMap()' : `let x: ... = ${decl.name}(...)`
      this.err(`cannot infer the type parameter ${p} of ${decl.name}`, span, [`nothing here says what ${p} is; write the type where the result goes: \`${example}\``])
    }
    if (decl.bounds) {
      // point at the argument that fixed the type parameter, not the whole call
      const at = (p: string) => {
        let i = decl.params.findIndex((q) => q.type.k === 'name' && q.type.name === p)
        if (i < 0) i = decl.params.findIndex((q) => this.unbound(q.type, [p], new Map()))
        const a = args[i]
        return a && !isIR(a) ? a.span : span
      }
      for (const p of tps) if (decl.bounds[p]) this.checkBounds(decl, tps.map((q) => b.get(q)!), at(p), p)
    }
    // sort() on int[] uses the prelude's radix sort (same result, O(n)); see __sort_int
    if (decl.prelude && decl.name === 'sort' && b.get(tps[0])?.k === 'int' && this.fns.has('__sort_int') && !this.ctx?.raw) {
      return this.callFn(this.fnNamed('__sort_int')!, args, hint, span)
    }
    // x.unwrap() in the program: the panic says where (unwrap() on None at line 4:9); see __unwrap_none_at
    if (decl.prelude && (decl.name === 'Option.unwrap' || decl.name === 'Result.unwrap') && !this.ctx?.raw) {
      const at = decl.name === 'Option.unwrap' ? '__unwrap_none_at' : '__unwrap_err_at'
      const site = this.siteOf(span)
      if (site && this.fns.has(at)) return this.callFn(this.fnNamed(at)!, [...args, int(site)], hint, span)
    }
    const fn = this.instFn(decl, tps.map((p) => b.get(p)!), span)
    const passed = irs.map((ir, i) => this.pass(decl, i, args[i], this.coerce(ir, fn.params[i], isIR(args[i]) ? span : (args[i] as Expr).span)))
    this.checkOverlap(decl, args, passed)
    return this.callResult(decl, this.inoutLast(decl, args, passed, (ys) => this.freeingTemps(ys, (xs) => call(fn, xs), this.keepsNothing(decl), this.ownedTemps(decl, args, ys), this.returnsCopies(decl), this.readAtUse(decl, args))))
  }

  /**
   * The caller owns the string a call returns (ownResult copies a place; a literal is static data, which free
   * ignores), so it is a fresh string: one that nothing keeps is freed after use (\`f().len\`, \`f() == s\`).
   * Not for the standard library's raw helpers, which may hand back a part of their argument.
   */
  callResult(decl: FnDecl, ir: IR): IR {
    if (ir.t.k === 'string' && !this.ctx?.raw && !(decl.prelude && /^__(copy|drop|raw)/.test(decl.name))) this.freshIR.add(ir)
    if (isOwnedT(ir.t) && ir.t.k !== 'task' && !this.ctx?.raw && this.returnsCopies(decl)) this.results.add(ir)
    return ir
  }

  /** A named function used as a value: wrap it in a (static) closure. */
  fnValue(decl: FnDecl, hint: Type | undefined, span: Span): IR {
    if (decl.params.some((p) => p.inout)) this.err(`'${decl.name}' takes an \`inout\` parameter, so it cannot be used as a value; wrap the call in a lambda`, span)
    this.useFn(decl, span)
    let fn: IRFunc
    if (decl.typeParams.length) {
      const b = new Map<string, Type>()
      if (hint?.k === 'fn') {
        decl.params.forEach((p, i) => hint.params[i] && this.matchTE(p.type, hint.params[i], decl.typeParams, b))
        if (decl.ret) this.matchTE(decl.ret, hint.ret, decl.typeParams, b)
      }
      for (const p of decl.typeParams) if (!b.has(p)) this.err(`cannot infer the type parameter ${p} of ${decl.name} when it is used as a value`, span, ['wrap it in a lambda: x => ' + decl.name + '(x)'])
      fn = this.instFn(decl, decl.typeParams.map((p) => b.get(p)!), span)
    } else fn = this.instFn(decl, [], span)
    const id = this.blob('ref:' + fn.name, () => {
      const wrap = this.newFunc(fn.name + '$ref', [INT, ...fn.params], fn.ret)
      wrap.body = call(fn, fn.params.map((t, i) => local(i + 1, t)))
      return { bytes: [0, 0, 0, 0, 0xff, 0xff, 0xff, 0xff, 0, 0, 0, 0], relocs: [{ off: 0, fn: wrap }] }
    })
    return { k: 'data', id, t: { k: 'fn', params: fn.params, ret: fn.ret } }
  }

  checkLambda(e: Extract<Expr, { k: 'lambda' }>, hint?: FnType, params?: (Type | undefined)[], ret?: Type): IR {
    const hp = params ?? hint?.params
    const hr = ret ?? hint?.ret
    if (hp && hp.length !== e.params.length) {
      const shape = `(${hp.map((p) => (p ? typeStr(p) : '_')).join(', ')}) => ${hr ? typeStr(hr) : '_'}`
      const names = hp.length === 2 ? ['a', 'b'] : hp.map((_, i) => (hp.length === 1 ? 'x' : `x${i + 1}`))
      this.err(`this function should take ${hp.length} parameter(s), found ${e.params.length}`, e.span, [`a function of type ${shape} goes here: \`(${names.join(', ')}) => ...\``, ...(hp.length === 2 && hr && same(hr, BOOL) && e.params.length === 1 ? ['it compares two items: return true when a comes first, e.g. `(a, b) => a.age < b.age`'] : [])])
    }
    const ptypes = e.params.map((p, i) => {
      if (p.type) return this.resolveType(p.type, this.ctx.tenv)
      if (hp?.[i]) return hp[i]!
      this.err(`cannot tell the type of '${p.name}'; annotate it: (${p.name}: int) => ...`, p.span)
    })
    const parent = this.ctx
    const fn = this.newFunc(`${parent.fn.name}$fn${++this.lambdaCount}`, [INT, ...ptypes], hr as Type)
    const ctx: Ctx = { fn, scopes: [new Map(), new Map()], parent, captures: [], ret: hr, tenv: parent.tenv, prelude: parent.prelude, loops: 0, note: parent.note, handlerTools: parent.handlerTools, copiesVars: this.copyingVars }
    this.copyingVars = false
    this.ctx = ctx
    try {
      e.params.forEach((p, i) => {
        if (p.name !== '_') ctx.scopes[1].set(p.name, { name: p.name, type: ptypes[i], local: i + 1, mutable: false })
      })
      let body = this.checkExpr(e.body, hr)
      if (e.body.k !== 'block') body = this.ownResult(e.body, body)
      if (hr === undefined) fn.ret = body.t.k === 'never' ? VOID : body.t
      if (fn.ret.k === 'void') body = discard(body)
      else body = this.coerce(body, fn.ret, tailSpan(e.body))
      // closure layout: [table index][reference count][drop fn table index][captured values...]
      // A closure is immutable, so copies share it: copying counts a reference, and the last
      // drop frees what it captured. A capture-free fn value is static data, count -1.
      let off = 12
      const slots = ctx.captures.map((c) => {
        const slot = { off, type: c.outer.type, local: c.local, outer: c.outer }
        off += sizeOf(c.outer.type)
        return slot
      })
      fn.body = seq([...slots.map((s) => set(s.local, load(local(0, INT), s.off, s.type))), body], body.t)
      this.ctx = parent
      const t: Type = { k: 'fn', params: ptypes, ret: fn.ret }
      if (!slots.length) {
        return { k: 'data', id: this.blob('fn:' + fn.name, () => ({ bytes: [0, 0, 0, 0, 0xff, 0xff, 0xff, 0xff, 0, 0, 0, 0], relocs: [{ off: 0, fn }] })), t }
      }
      const dropper = this.newFunc(`${fn.name}$drop`, [INT], VOID)
      {
        const envp = local(0, INT)
        dropper.body = seq([
          ...(parent.raw ? [] : slots.filter((s) => isOwnedT(s.type)).map((s) => this.dropVal(load(envp, s.off, s.type)))),
          { k: 'free', p: envp, t: VOID },
        ])
      }
      const [setP, p] = this.temp({ k: 'alloc', size: int(off), t })
      return seq([
        setP,
        store(p, 0, { k: 'fnref', fn, t: INT }),
        store(p, 4, int(1)),
        store(p, 8, { k: 'fnref', fn: dropper, t: INT }),
        // the closure owns what it captures: a copy, since the closure may outlive the variable
        ...slots.map((s) => store(p, s.off, this.ctx.raw ? local(s.outer.local, s.outer.type) : this.copyVal(local(s.outer.local, s.outer.type)))),
        p,
      ], t)
    } finally {
      this.ctx = parent
    }
  }

  arrayMethod(obj: IR, name: string, e: Extract<Expr, { k: 'call' }>): IR {
    const elem = (obj.t as Extract<Type, { k: 'array' }>).elem
    const es = int(elemSize(elem))
    const [setA, a] = this.temp(obj)
    const len = load(a, 0, INT)
    const at = (i: IR) => bin('i32.add', load(a, 8, INT), bin('i32.mul', i, es))
    if (name === 'push') {
      if (e.args.length !== 1) this.err('push takes one value', e.span)
      const [setV, v] = this.temp(this.own(e.args[0], this.arg(e.args[0], elem), true))
      // \`xs.push(f(&xs))\`: the value first, then the array it goes to
      const path = this.ctx.raw || e.callee.k !== 'field' ? undefined : this.placePath(e.callee.obj)?.slice(0, 1)
      const first = !!path && this.overlaps([path], this.changedPaths(e.args[0]))
      return seq([
        ...(first ? [setV, setA] : [setA, setV]),
        iff(bin('i32.eq', len, load(a, 4, INT), BOOL), call(this.prelude('__arr_grow'), [as(a, INT), es]), undefined),
        storeEl(at(len), 0, v, elem),
        store(a, 0, bin('i32.add', len, int(1))),
      ])
    }
    if (e.args.length) this.err('pop takes no arguments', e.span)
    return seq([
      setA,
      iff(un('i32.eqz', len, BOOL), this.panic('pop() on an empty array'), undefined),
      store(a, 0, bin('i32.sub', len, int(1))),
      loadEl(at(len), 0, elem),
    ], elem)
  }

  panic(msg: string | IR): IR {
    const m = typeof msg === 'string' ? this.str(msg) : msg
    if (this.catchPanics) return seq([call(this.panicOrThrow(), [m]), { k: 'unreachable', t: NEVER }], NEVER)
    return seq([this.host('panic', [m]), { k: 'unreachable', t: NEVER }], NEVER)
  }

  /**
   * Integer / and % trap in wasm on a zero divisor (and i32/i64 MIN / -1), with no line and no catch. So a divisor that is
   * not a literal other than 0 and -1 is tested first, inline: one unsigned compare, b + 1 <= 1 (b is 0 or -1), sends
   * only those to the prelude's __div_at / __rem_at (64-bit: __div64_at / __rem64_at), which panic with the place as an
   * index out of range does ("division by zero at line 3:9", "integer overflow in division at …"); a module that
   * catches tool panics catches these too. N3-P1: an out-of-line call on every / and % made division 2x slower on
   * wasmtime; the compare costs about nothing. The left side stays as it is only when the right side cannot change it
   * (a local or a literal).
   */
  divGuard(ir: IR, span: Span): IR {
    if (ir.k !== 'bin' || !/^i(32|64)\.(div|rem)_s$/.test(ir.op)) return ir
    if (ir.r.k === 'int' && ir.r.t.k === 'int' && ir.r.v !== 0 && ir.r.v !== -1) return ir
    const wide = ir.t.k === 'i64'
    const fn = this.prelude(`__${ir.op.endsWith('div_s') ? 'div' : 'rem'}${wide ? '64' : ''}_at`)
    const [sb, b] = this.reuse(ir.r, false)
    const [sa, a] = this.reuse(ir.l, sb.length > 0 && ir.l.k !== 'int')
    const one = (): IR => (wide ? { k: 'int', v: 1, t: ir.t, big: 1n } : int(1))
    const rare = bin(wide ? 'i64.le_u' : 'i32.le_u', bin(wide ? 'i64.add' : 'i32.add', b(), one(), ir.t), one(), BOOL)
    const pick = iff(rare, call(fn, [a(), b(), int(this.siteOf(span))]), bin(ir.op, a(), b(), ir.t), ir.t)
    return sa.length || sb.length ? seq([...sa, ...sb, pick], ir.t) : pick
  }

  /** A local read or a literal stays as it is (no statements); anything else (or anything, with always) is evaluated once
   * into a temp. Returns the statements and a maker of fresh reads. */
  reuse(ir: IR, always: boolean): [IR[], () => IR] {
    if (!always && ir.k === 'local') return [[], () => local(ir.id, ir.t)]
    if (!always && ir.k === 'int') return [[], () => ({ ...ir })]
    const id = this.newLocal(ir.t)
    return [[set(id, ir)], () => local(id, ir.t)]
  }

  /** How many \`__catch\`es are running on this stack (a 4-byte cell; the shim zeroes it around its calls into Tin). */
  catchCell(): IR {
    return { k: 'data', id: this.blob('catch-cell', () => ({ bytes: [0, 0, 0, 0], relocs: [] })), t: INT }
  }

  /** A panic: thrown to the innermost __catch when one is running, else the host's panic (the message, exit 1). */
  panicOrThrow(): IRFunc {
    const cached = this.fnCache.get('__panic_or_throw')
    if (cached) return cached
    const fn = this.newFunc('__panic_or_throw', [STR], VOID)
    this.fnCache.set('__panic_or_throw', fn)
    const m = local(0, STR)
    fn.body = seq([
      iff(bin('i32.ne', load(this.catchCell(), 0, INT), int(0), BOOL), { k: 'throw', v: as(m, INT), t: NEVER }, undefined),
      this.host('panic', [m]),
    ])
    // the shim finds the cell through this export (codegen gives every other module a stub answering 0)
    const cellFn = this.newFunc('__tin_catch_cell', [], INT)
    cellFn.body = this.catchCell()
    cellFn.exportName = '__tin_catch_cell'
    return fn
  }

  builtin(name: string, e: Extract<Expr, { k: 'call' }>, hint?: Type): IR | undefined {
    const args = e.args
    const want = (n: number) => {
      if (args.length !== n) this.err(`${name} takes ${n} argument(s), found ${args.length}`, e.span)
    }
    switch (name) {
      case '__grant': {
        // the grants check before a host call (src/grants.ts, __grant_check in the prelude): nothing at all in a program
        // whose grants name no paths, hosts, commands or variables
        want(2)
        if (!this.grantsRuntime) return this.str('')
        return this.freeingTemps([this.checkExpr(args[0], STR), this.checkExpr(args[1], STR)], (xs) => call(this.prelude('__grant_check'), xs))
      }
      case '__less': {
        // the Ord order: like '<', but floats are totally ordered with NaN after every number
        want(2)
        const x = this.checkExpr(args[0])
        const y = this.coerce(this.checkExpr(args[1], x.t), x.t, args[1].span)
        if (isF64(x.t)) {
          const [sx, a] = this.temp(x)
          const [sy, b] = this.temp(y)
          const T: IR = { k: 'int', v: 1, t: BOOL }
          const F: IR = { k: 'int', v: 0, t: BOOL }
          return seq([sx, sy, iff(bin('f64.lt', a, b, BOOL), T, iff(bin('f64.ne', b, b, BOOL), bin('f64.eq', a, a, BOOL), F, BOOL), BOOL)], BOOL)
        }
        if (x.t.k === 'int' || x.t.k === 'char') return bin('i32.lt_s', x, y, BOOL)
        if (x.t.k === 'i64') return bin('i64.lt_s', x, y, BOOL)
        if (x.t.k === 'string') return bin('i32.lt_s', call(this.prelude('__str_cmp'), [x, y]), int(0), BOOL)
        const named = this.fnNamed(`${receiverName(x.t)}.compare`)
        const cmp = this.userMethod(x.t, 'compare') ?? (named && !named.typeParams.length ? this.instFn(named, [], e.span) : undefined)
        // sortBy shares the merge sort with sort, so __less is compiled for types without an order too;
        // that branch never runs for them
        if (!cmp) return seq([discard(x), discard(y), this.panic('internal: no order for this type')], BOOL)
        return bin('i32.lt_s', call(cmp, [x, y]), int(0), BOOL)
      }
      case '__int_keys':
      case '__elem_size': {
        // the bytes one item of this array takes (for moving items in place)
        want(1)
        const xs = this.checkExpr(args[0])
        if (xs.t.k !== 'array') this.err(`internal: ${name} takes an array`, e.span)
        // The prelude may index consecutive integer keys by subtraction only for Map<int, V>.
        if (name === '__int_keys') return seq([discard(xs), { k: 'int', v: xs.t.elem.k === 'int' ? 1 : 0, t: BOOL }], BOOL)
        return seq([discard(xs), int(elemSize(xs.t.elem))], INT)
      }
      case '__copy_val':
        want(1)
        return this.copyVal(this.checkExpr(args[0]))
      case '__eq_val': {
        want(2)
        const x = this.checkExpr(args[0])
        return this.eqVal(x, this.coerce(this.checkExpr(args[1], x.t), x.t, args[1].span))
      }
      case '__drop_closure': {
        // run a closure's own drop fn (table index at offset 8) on its environment
        want(1)
        const p = this.checkExpr(args[0])
        if (p.k !== 'local') this.err('internal: __drop_closure takes a local', e.span)
        return { k: 'calli', callee: load(p, 8, INT), args: [p], params: [INT], t: VOID }
      }
      case '__drop_val':
        want(1)
        return this.dropVal(this.checkExpr(args[0]))
      case '__hash_val':
        want(1)
        return this.hashVal(this.checkExpr(args[0]))
      case '__run_test': {
        // tin test --target wasi / --native (CompileOptions.testDispatch): call test i, or say there is none
        want(1)
        const i = this.coerce(this.checkExpr(args[0], INT), INT, args[0].span)
        const [setI, iv] = this.temp(i)
        let body: IR = this.panic('no such test (tin test passes its index)')
        for (let k = this.testFns.length - 1; k >= 0; k--) body = iff(bin('i32.eq', iv, int(k), BOOL), call(this.testFns[k], []), body, VOID)
        return seq([setI, body], VOID)
      }
      case 'embed':
      case 'embedBytes': {
        // embed("rel/path"): the file's contents, read when compiling (relative to this source file, as go:embed)
        if (this.programFn(this.plainFn(name, e.callee.span, args.length))) return undefined
        want(1)
        const a = args[0]
        const lit = a && a.k === 'str' && a.parts.length === 1 && typeof a.parts[0] === 'string' ? (a.parts[0] as string) : a && a.k === 'str' && a.parts.length === 0 ? '' : undefined
        if (lit === undefined) {
          this.err(`${name} needs the path as a string literal: the file is read when compiling, not when running`, a?.span ?? e.span, ['`let prompt = embed("prompts/system.md")`; to read a file chosen at run time, use readFile (fs.read)'])
          return name === 'embed' ? this.str('') : call(this.prelude('string.bytes'), [this.str('')])
        }
        const bad = lit === '' ? 'is empty' : lit.startsWith('/') || /^[A-Za-z]:[\\/]/.test(lit) ? 'is absolute' : lit.split(/[\\/]/).includes('..') ? 'leaves the source\u2019s directory (..)' : undefined
        if (bad) {
          this.err(`${name}("${lit}"): the path ${bad}; ${name} reads files in this source file\u2019s directory or below it`, a.span, ['so a package can only embed its own files, never something elsewhere on the machine that builds it (as go:embed)'])
          return name === 'embed' ? this.str('') : call(this.prelude('string.bytes'), [this.str('')])
        }
        const from = this.embedFile(e.span.s)
        const dir = from.includes('/') ? from.slice(0, from.lastIndexOf('/')) : '.'
        const path = dir === '.' ? lit : `${dir}/${lit}`
        const got = this.readFile ? this.readFile(dir, lit) : 'files are not available to this compiler (the playground has none)'
        let bytes: Uint8Array = new Uint8Array()
        let sha = ''
        if (typeof got === 'string') this.err(`${name}("${lit}"): cannot read ${path}: ${got}`, a.span)
        else if (!(got.real === got.dirReal || got.real.startsWith(got.dirReal + '/'))) this.err(`${name}("${lit}"): ${path} is a link to a file outside the source\u2019s directory`, a.span)
        else if (got.bytes.length > EMBED_MAX) this.err(`${name}("${lit}"): ${path} is ${got.bytes.length} bytes; embed holds up to 8 MiB (8388608 bytes), since a program keeps it in memory (read a bigger file at run time with readBytes)`, a.span)
        else {
          bytes = got.bytes
          sha = got.sha256
        }
        if (name === 'embed') {
          let text = ''
          try {
            text = new TextDecoder('utf-8', { fatal: true }).decode(bytes)
          } catch {
            this.err(`embed("${lit}"): ${path} is not UTF-8 text; embedBytes("${lit}") gives its bytes`, a.span, [], { span: e.callee.span, text: 'embedBytes', label: 'use embedBytes' })
          }
          this.embedded(this.fromMain(path), bytes.length, sha)
          return this.str(text)
        }
        this.embedded(this.fromMain(path), bytes.length, sha)
        const id = this.blob('b:' + Array.from(bytes, (b) => String.fromCharCode(b)).join(''), () => ({ bytes: [...i32le(bytes.length), ...bytes], relocs: [] }))
        return call(this.prelude('string.bytes'), [{ k: 'data', id, t: STR }])
      }
      case 'toJson': {
        // toJson(x): x's JSON text, as a tool's result is written (runtime.ts toJS), so fromJson reads it back (a
        // program's own toJson wins)
        if (this.programFn(this.plainFn(name, e.callee.span, args.length))) return undefined
        want(1)
        const v = this.checkExpr(args[0])
        let text = v
        const out = this.spent([v], (o) => (text = this.jsonText(o[0], args[0].span)), [args[0]])
        if (out !== text && this.freshStr(text)) this.freshIR.add(out)
        return out
      }
      case 'fromJson':
      case 'fromToml':
      case 'fromJsonl':
      case '__json_into': {
        // fromJson(text) / fromToml(text): the expected Result<T, string> decides T, as for a typed agent reply (a
        // program's own fromJson or fromToml wins). __json_into is fromJson for the prelude (std's fromToml uses it),
        // which a program's own fromJson does not replace.
        if (name !== '__json_into' && this.programFn(this.plainFn(name, e.callee.span, args.length))) return undefined
        const what = name === '__json_into' ? 'fromJson' : name
        want(1)
        const text = this.coerce(this.checkExpr(args[0], STR), STR, args[0].span)
        const isRes = hint?.k === 'enum' && hint.decl.name === 'Result'
        if (!isRes || !same((hint as any).args[1], STR)) {
          this.err(`${what} needs the type it reads from the place it goes`, e.span, [`\`let c: Config = ${what}(text)?\` (in a function that returns Result<_, string>), or \`let r: Result<Config, string> = ${what}(text)\``])
        }
        const t = (hint as any).args[0] as Type
        if (t.k === 'fn' || t.k === 'task' || t.k === 'agent' || t.k === 'void' || t.k === 'never') this.err(`${what} cannot read a ${typeStr(t)}: ${what === 'fromToml' ? 'TOML' : 'JSON'} holds data (numbers, strings, bools, arrays, records, enums, Options, Maps)`, e.span)
        // fromToml: TOML read into a Json value in Tin, then the same decoder as fromJson (the same $.path errors)
        if (name === 'fromToml') return call(this.prelude('__from_toml', [t]), [text])
        // fromJsonl: one JSON value per line, read as one array (T is an array type: $[3].x names the fourth record)
        if (name === 'fromJsonl') {
          if (t.k !== 'array') this.err(`fromJsonl reads one value per line into an array (Event[]), not ${typeStr(t)}`, e.span, ['`let events: Event[] = fromJsonl(text)?`'])
          return call(this.prelude('__from_jsonl', [t]), [text])
        }
        const id = this.typeId(t, e.span)
        if (!(this.meta.decodeTypes ??= []).includes(id)) this.meta.decodeTypes.push(id)
        // hosts without JS: the decoders tin build compiled in (src/wasi-agents.ts decodeWrappers)
        if (this.fns.get(`__tin_decode_${typeSlug(t)}`)?.prelude) return this.callGenerated(`__tin_decode_${typeSlug(t)}`, [text], hint!, e.span)
        return call(this.prelude('__from_json', [t]), [text, int(id), int(this.typeId(hint!, e.span))])
      }
      case 'fromCsv': {
        // fromCsv(text): CSV with a header into the expected Result<Row[], string>. The checker writes the row type's
        // fields as a schema ("<kind> <name>" per line) so the prelude can type each cell; then fromJson's decoder
        // (prelude __from_csv), so a wrong cell is an Err with its place: $[2].age
        if (this.programFn(this.plainFn('fromCsv', e.callee.span, args.length))) return undefined
        want(1)
        const text = this.coerce(this.checkExpr(args[0], STR), STR, args[0].span)
        const isRes = hint?.k === 'enum' && hint.decl.name === 'Result'
        if (!isRes || !same((hint as any).args[1], STR)) {
          this.err('fromCsv needs the type it reads from the place it goes', e.span, ['`let rows: Row[] = fromCsv(text)?` (in a function that returns Result<_, string>), or `let r: Result<Row[], string> = fromCsv(text)`'])
        }
        const t = (hint as any).args[0] as Type
        const row = t.k === 'array' ? t.elem : undefined
        if (!row || row.k !== 'struct') this.err(`fromCsv reads an array of records (Row[], one per line after the header), not ${typeStr(t)}`, e.span, ['`type Row = { name: string, age: int }` then `let rows: Row[] = fromCsv(text)?`'])
        const kindOf = (ft: Type): string | undefined =>
          ft.k === 'string' ? 's' : ft.k === 'int' ? 'i' : ft.k === 'i64' ? 'I' : ft.k === 'float' ? 'f' : ft.k === 'bool' ? 'b' : undefined
        const lines = (row as StructType).fields.map((f) => {
          const ft = f.type
          const opt = ft.k === 'enum' && ft.decl.name === 'Option' ? ft.args[0] : undefined
          const k = kindOf(opt ?? ft)
          if (!k) this.err(`fromCsv: field '${f.name}' is ${typeStr(ft)}; a CSV cell holds a string, int, i64, float or bool (or an Option of one)`, e.span)
          return `${opt ? '?' : ''}${k} ${f.name}`
        })
        if (lines.length === 0) this.err(`fromCsv: ${typeStr(row!)} has no fields`, e.span)
        return call(this.prelude('__from_csv', [t]), [text, this.str(lines.join('\n'))])
      }
      case 'print':
      case 'write':
        if (args.length === 0 && name === 'print') return this.host('print', [this.str('')])
        if (args.length > 1) {
          // print(a, b) from Python or JS: one value, so put them in one string. A string literal without {holes}
          // goes in as its text (print("total:", n) → print("total: {n}")), any other value as a {hole}
          const parts = args.map((a) => this.text(a.span))
          const lit = args.map((a, i) => a.k === 'str' && a.parts.every((p) => typeof p === 'string') && parts[i].startsWith('"') && !parts[i].startsWith('"""') && !parts[i].includes('\n'))
          // (a hole may hold a quoted string, "{f("y")}", but not a brace or a line break; and a printf format,
          // print("%d items", n), is not joined: the values go where the % were)
          const printf = args.some((a, i) => a.k === 'str' && /%[-+ 0#]*[0-9]*(\.[0-9]+)?[A-Za-z]/.test(parts[i]))
          const plain = !printf && parts.every((p, i) => lit[i] || !/[{}\n]/.test(p))
          const piece = (p: string, i: number, short: boolean) => (lit[i] ? p.slice(1, -1) : `{${short && p.length > 20 ? '...' : p}}`)
          // print and eprint put a space between values in Python and JavaScript; write does not
          const fix = plain && name !== 'write' ? { span: { s: args[0].span.s, e: args.at(-1)!.span.e }, text: `"${parts.map((p, i) => piece(p, i, false)).join(' ')}"`, label: 'join them in one string' } : undefined
          const how = printf ? 'Tin has no printf formats: write each value in the string where it goes, as a {hole}: "{n} items"' : `put them in one string: ${name}("${parts.map((p, i) => piece(p, i, true)).join(' ')}")`
          this.err(`${name} takes one value, found ${args.length}`, e.span, [how], fix)
        }
        want(1)
        const text = this.shownPart(this.checkExpr(args[0]), undefined, args[0].span, args[0])
        // a spawned print takes its text with it, and the task frees it: its own copy of one read out of a variable.
        // (A print inside a block handed to a spawned call is run here, and frees its text as any other.)
        if (this.ctx.inSpawn && this.spawnedCall === e) return this.host(name, [this.own(args[0], text, true)])
        if (!this.freshStr(text) || this.ctx.raw) return this.host(name, [text])
        // a message built just for this print is freed right after
        const [setT, t] = this.temp(text)
        return seq([setT, this.host(name, [t]), { k: 'free', p: as(t, INT), t: VOID }])
      case 'str': {
        want(1)
        const shown = this.checkExpr(args[0])
        if (this.ctx.inSpawn && this.spawnedCall === e && !this.ctx.raw) return this.spawnedStr(shown, args[0])
        return ['array', 'struct', 'enum'].includes(shown.t.k) ? this.shownPart(shown, undefined, args[0].span, args[0]) : this.newString(shown, args[0].span)
      }
      case 'int': {
        want(1)
        const v = this.checkExpr(args[0])
        if (v.t.k === 'int') return v
        if (v.t.k === 'bool' || v.t.k === 'char') return as(v, INT)
        if (v.t.k === 'i64') {
          // narrowing checks the range: a wrong answer is never silent
          const [setV, x] = this.temp(v)
          const out = iff(bin('i64.lt_s', x, { k: 'int', v: -2147483648, big: -2147483648n, t: I64 }, BOOL), { k: 'int', v: 1, t: BOOL }, bin('i64.gt_s', x, { k: 'int', v: 2147483647, big: 2147483647n, t: I64 }, BOOL), BOOL)
          return seq([setV, iff(out, this.panic('integer overflow: this i64 does not fit in int'), undefined), un('i32.wrap_i64', x, INT)], INT)
        }
        if (v.t.k === 'float') {
          if (this.ctx.prelude || this.ctx.raw) return un('i32.trunc_sat_f64_s', v, INT)
          if (v.k === 'float') {
            if (!(v.v > -2147483649 && v.v < 2147483648)) this.err(`int(${this.text(args[0].span)}) does not fit in int`, args[0].span, ['int is 32-bit; use i64(x) for larger values'])
            return un('i32.trunc_sat_f64_s', v, INT)
          }
          // like narrowing an i64: a float out of int's range, or NaN, is a panic, not a clamped number
          const [setV, x] = this.temp(v)
          const ok = iff(bin('f64.gt', x, { k: 'float', v: -2147483649, t: FLOAT }, BOOL), bin('f64.lt', x, { k: 'float', v: 2147483648, t: FLOAT }, BOOL), { k: 'int', v: 0, t: BOOL }, BOOL)
          return seq([setV, iff(un('i32.eqz', ok, BOOL), this.panic('integer overflow: this float does not fit in int (or is NaN)'), undefined), un('i32.trunc_sat_f64_s', x, INT)], INT)
        }
        this.err(`cannot convert ${typeStr(v.t)} to int`, e.span, v.t.k === 'string' ? ['use parseInt(s), which returns Option<int>'] : [])
      }
      case 'char': {
        // char(n): the character with code point n; panics if n is not one (negative, a surrogate, past 0x10FFFF)
        want(1)
        const v = this.checkExpr(args[0], INT)
        if (v.t.k === 'char') return v
        if (v.t.k !== 'int') this.err(`cannot convert ${typeStr(v.t)} to char`, e.span, v.t.k === 'string' ? ['a string has characters: s.chars()'] : [])
        if (v.k === 'int') {
          if (v.v < 0 || v.v > 0x10ffff || (v.v >= 0xd800 && v.v <= 0xdfff)) this.err(`${v.v} is not a Unicode character`, args[0].span)
          return as(v, CHAR)
        }
        const [setV, x] = this.temp(v)
        const bad = iff(bin('i32.gt_u', x, int(0x10ffff), BOOL), { k: 'int', v: 1, t: BOOL }, iff(bin('i32.ge_u', x, int(0xd800), BOOL), bin('i32.le_u', x, int(0xdfff), BOOL), { k: 'int', v: 0, t: BOOL }, BOOL), BOOL)
        return seq([setV, iff(bad, this.panic('char(n): n is not a Unicode character'), undefined), as(x, CHAR)], CHAR)
      }
      case 'float': {
        want(1)
        const v = this.checkExpr(args[0], FLOAT)
        if (v.t.k === 'float') return v
        if (v.t.k === 'int') return un('f64.convert_i32_s', v, FLOAT)
        if (v.t.k === 'i64') return un('f64.convert_i64_s', v, FLOAT)
        this.err(`cannot convert ${typeStr(v.t)} to float`, e.span, v.t.k === 'string' ? ['use parseFloat(s), which returns Option<float>'] : [])
      }
      case 'i64': {
        want(1)
        const v = this.checkExpr(args[0], I64)
        if (v.t.k === 'i64') return v
        if (v.t.k === 'int') return v.k === 'int' ? { k: 'int', v: v.v, big: BigInt(v.v), t: I64 } : un('i64.extend_i32_s', v, I64)
        if (v.t.k === 'float') {
          if (this.ctx.prelude || this.ctx.raw) return un('i64.trunc_sat_f64_s', v, I64)
          const [setV, x] = this.temp(v)
          const ok = iff(bin('f64.ge', x, { k: 'float', v: -9223372036854775808, t: FLOAT }, BOOL), bin('f64.lt', x, { k: 'float', v: 9223372036854775808, t: FLOAT }, BOOL), { k: 'int', v: 0, t: BOOL }, BOOL)
          return seq([setV, iff(un('i32.eqz', ok, BOOL), this.panic('integer overflow: this float does not fit in i64 (or is NaN)'), undefined), un('i64.trunc_sat_f64_s', x, I64)], I64)
        }
        this.err(`cannot convert ${typeStr(v.t)} to i64`, e.span)
      }
      case 'panic':
        want(1)
        return this.panic(this.arg(args[0], STR))
      case 'exit':
        // exit(code): stop the program with this status; like panic, it never returns
        if (this.programFn(this.plainFn('exit', e.callee.span, args.length))) return undefined
        want(1)
        return seq([this.host('exit', [this.arg(args[0], INT)]), { k: 'unreachable', t: NEVER }], NEVER)
    }
    if (!name.startsWith('__') || this.fnNamed(name)) return undefined
    if (!this.ctx.prelude) this.err(`'${name}' is a compiler intrinsic, only usable inside the standard library`, e.span)
    const a = (i: number, t?: Type) => (t ? this.arg(args[i], t) : this.checkExpr(args[i]))
    // a load's or store's address: \`e + c\` (c a constant from 0 to 999999999) puts c in the access's own offset, and the
    // sums above it (\`p + i\`, \`d + 4 + i\`) add without an overflow check: they are addresses, which a check cannot
    // make right, and the check cost the prelude's byte loops (__copy_bytes, __str_eq, ...) more than their loads
    // (compiler/check.tin intrinsicAddr is the same rule)
    const ptr = (x: Expr): IR => (x.k === 'binary' && x.op === '+' ? bin('i32.add', ptr(x.l), this.arg(x.r, INT), INT) : this.arg(x, INT))
    const addr = (x: Expr): [IR, number] =>
      x.k === 'binary' && x.op === '+' && x.r.k === 'int' && x.r.v >= 0 && x.r.v <= 999999999 ? [ptr(x.l), x.r.v] : [ptr(x), 0]
    switch (name) {
      case '__alloc':
        return { k: 'alloc', size: a(0, INT), t: INT }
      case '__load32': {
        const [p, off] = addr(args[0])
        return load(p, off, INT)
      }
      case '__load8': {
        const [p, off] = addr(args[0])
        return { k: 'load', p, off, w: 'u8', t: INT }
      }
      // eight bytes at once (the prelude's word-at-a-time string loops)
      case '__load64': {
        const [p, off] = addr(args[0])
        return load(p, off, I64)
      }
      case '__store64': {
        const [p, off] = addr(args[0])
        return store(p, off, a(1, I64))
      }
      case '__store32': {
        const [p, off] = addr(args[0])
        return store(p, off, a(1, INT))
      }
      case '__store8': {
        const [p, off] = addr(args[0])
        return { k: 'store', p, off, v: a(1, INT), w: 'u8', t: VOID }
      }
      case '__free':
        return { k: 'free', p: a(0, INT), t: VOID }
      // __data_hex("0a1b…"): the address of these bytes, static data the program holds once (the float printer's
      // tables); a literal of hex pairs (compiler/check.tin is the same)
      case '__data_hex': {
        const lit = args.length === 1 && args[0].k === 'str' && args[0].parts.length === 1 && typeof args[0].parts[0] === 'string' ? args[0].parts[0] : undefined
        if (lit === undefined || !/^(?:[0-9a-f]{2})+$/.test(lit)) this.err('__data_hex takes one literal of lowercase hex pairs', e.span)
        return { k: 'data', id: this.blob('x:' + lit, () => ({ bytes: lit.match(/../g)!.map((h) => parseInt(h, 16)), relocs: [] })), t: INT }
      }
      case '__heap_base':
        return { k: 'heapbase', t: INT }
      case '__unheld': {
        // __unheld(p): has the block whose payload starts at p one holder only? Without sharing every block has.
        const p = a(0, INT)
        return SHARE ? un('i32.eqz', this.held(p), BOOL) : { k: 'int', v: 1, t: BOOL }
      }
      case '__copy':
        return { k: 'copy', d: a(0, INT), s: a(1, INT), n: a(2, INT), t: VOID }
      case '__catch': {
        // __catch(f(x)): 0 when f returned, else the message of the panic that stopped it (src/wasi-agents.ts tool calls)
        want(1)
        const c = this.checkExpr(args[0])
        if (c.k !== 'call' || !this.catchPanics) this.err('__catch takes one direct call, in a module built with catchPanics', e.span)
        this.panicOrThrow()
        return { k: 'catch', call: c, cell: this.catchCell(), save: this.newLocal(INT), t: INT }
      }
      case '__ptr':
        return as(a(0), INT)
      case '__str':
        return as(a(0, INT), STR)
      case '__val':
        // a pointer the host kept, read back as the value it points to (the type comes from where it goes)
        if (!hint) this.err('__val needs a type from where its value goes: `let x: T = __val(p)`', e.span)
        return as(a(0, INT), hint ?? INT)
      case '__show':
        return this.show(a(0), args[0].span, true)
      case '__json_text':
        return this.jsonText(a(0), args[0].span)
      case '__zero':
        if (hint?.k === 'float' || hint?.k === 'duration' || hint?.k === 'frequency' || hint?.k === 'angle') return { k: 'float', v: 0, t: hint }
        if (hint?.k === 'string') return this.str('')
        if (hint?.k === 'int' || hint?.k === 'bool') return { k: 'int', v: 0, t: hint }
        if (hint?.k === 'i64') return { k: 'int', v: 0, big: 0n, t: I64 }
        this.err(`this needs numbers or strings, found ${hint ? typeStr(hint) : 'an unknown type'}`, e.span)
      case '__filled': {
        // filled(n, v) for items that own nothing: one allocation, and memory that is already zero
        // (fresh and reused blocks both are) needs no stores for a zero value
        const n = a(0, INT)
        const v = a(1)
        const elem = v.t
        if (isOwnedT(elem)) return call(this.prelude('__filled_owned', [elem]), [n, v])
        const t: Type = { k: 'array', elem }
        const es = elemSize(elem)
        const [setN, nn] = this.temp(n)
        const [setV, vv] = this.temp(v)
        const limit = Math.floor(0x3fffffff / es)
        // past what one block can hold: ask for more than the allocator gives, which is out of memory
        const size = iff(bin('i32.gt_s', nn, int(limit), BOOL), int(0x7fffffff), bin('i32.mul', iff(bin('i32.lt_s', nn, int(4), BOOL), int(4), nn, INT), int(es)), INT)
        const [setH, h] = this.temp({ k: 'alloc', size: int(12), t })
        const [setD, d] = this.temp({ k: 'alloc', size, t: INT })
        const zero = (v.k === 'int' && v.v === 0 && !v.big) || (v.k === 'float' && Object.is(v.v, 0))
        const [setI, i] = this.temp(int(0))
        const fill: IR[] = zero ? [] : [setI, { k: 'loop', cond: bin('i32.lt_s', i, nn, BOOL), body: storeEl(bin('i32.add', d, bin('i32.mul', i, int(es))), 0, vv, elem), step: set((i as any).id, bin('i32.add', i, int(1))), t: VOID }]
        return seq([
          setN, setV,
          iff(bin('i32.lt_s', nn, int(0), BOOL), this.panic('filled: the length must not be negative'), undefined),
          setH, setD,
          store(h, 0, nn), store(h, 4, iff(bin('i32.lt_s', nn, int(4), BOOL), int(4), nn, INT)), store(h, 8, d),
          ...fill,
          h,
        ], t)
      }
      case '__voice_next': {
        const vt = this.instType(this.types.get('VoiceEvent')!, [])
        return this.host('voice_next', [a(0, INT), int(this.typeId(vt, e.span))], vt)
      }
      case '__mul_wrap':
        // multiplication that wraps (hashing); every other int * in Tin is checked
        return bin('i32.mul', a(0, INT), a(1, INT), INT)
      case '__shr_u':
        return bin('i32.shr_u', a(0, INT), a(1, INT), INT)
      // rotations and wrapping arithmetic behind int.rotr, int.wrapAdd, i64.lo32, ... (prelude)
      case '__rotl': case '__rotr':
        return bin(`i32.${name.slice(2)}`, a(0, INT), a(1, INT), INT)
      case '__rotl64': case '__rotr64':
        return bin(`i64.${name.slice(2, 6)}`, a(0, I64), un('i64.extend_i32_u', a(1, INT), I64), I64)
      case '__add_wrap':
        return bin('i32.add', a(0, INT), a(1, INT), INT)
      case '__sub_wrap':
        return bin('i32.sub', a(0, INT), a(1, INT), INT)
      case '__add_wrap64':
        return bin('i64.add', a(0, I64), a(1, I64), I64)
      case '__mul_wrap64':
        return bin('i64.mul', a(0, I64), a(1, I64), I64)
      case '__lo32':
        return un('i32.wrap_i64', a(0, I64), INT)
      // the trailing zero bits of an i64, as an int (the prelude's word-at-a-time searches: where a hit is)
      case '__ctz64':
        return un('i32.wrap_i64', un('i64.ctz', a(0, I64), I64), INT)
      case '__u32':
        return un('i64.extend_i32_u', a(0, INT), I64)
      case '__f64_bits':
        return un('i64.reinterpret_f64', a(0, FLOAT), I64)
      case '__f64_from_bits':
        return un('f64.reinterpret_i64', a(0, I64), FLOAT)
      case '__f64_min':
      case '__f64_max':
        return bin(name === '__f64_min' ? 'f64.min' : 'f64.max', a(0, FLOAT), a(1, FLOAT), FLOAT)
    }
    if (F64_UNARY[name]) return un(F64_UNARY[name], a(0, FLOAT), FLOAT)
    // the bits of the grants the running code is inside, and what each allows (src/grants.ts); nothing to follow
    // in a program whose grants name no paths, hosts, commands or variables
    if (name === '__grants_get') return this.grantsRuntime ? this.host('grants_get', []) : int(0)
    if (name === '__grants_set') return this.grantsRuntime ? this.host('grants_set', [a(0, INT)]) : discard(a(0, INT))
    if (name === '__grants_table') return this.str(this.grantsRuntime ? grantsTable(this.granted) : '')
    if (name === '__grants_runtime') return int(RUNTIME_BIT)
    if (name.startsWith('__host_')) {
      const h = name.slice(7)
      const sig = HOST[h]
      if (!sig) this.err(`unknown host function ${h}`, e.span)
      const toType: Record<HostType, Type> = { int: INT, float: FLOAT, bool: BOOL, string: STR, void: VOID, agent: AGENT, duration: DURATION }
      // a host copies the strings it is given: a fresh one is freed after the call (when the result can't be it)
      return this.freeingTemps(sig.params.map((p, i) => a(i, toType[p])), (xs) => this.host(h, xs))
    }
    this.err(`unknown intrinsic ${name}`, e.span)
  }

  // ── to-string for every type ───────────────────────────────────────────
  /** \`str(x)\`, \`x.show()\`: a new string its owner frees, so a string that is already one is copied. */
  /**
   * toJson(x): the JSON text of a value, the shape runtime.ts toJS writes a tool's result in and fromJson reads back:
   * records as objects (hidden \`__\` fields left out), arrays and sets as arrays, a Map with string keys as an object
   * and any other as [key, value] pairs, Option as the value or null, an enum of names alone as its name, any other
   * enum as an object whose "type" is the variant's name, i64 as a decimal string, a char as a string, a Json value as
   * itself. Structs and enums get an encoder generated once per type, as the derived printer is.
   */
  jsonText(v: IR, span: Span): IR {
    const t = v.t
    const built = (ir: IR): IR => {
      if (!this.ctx?.raw) this.freshIR.add(ir)
      return ir
    }
    switch (t.k) {
      case 'string':
        return built(call(this.prelude('__json_quote'), [v]))
      case 'int':
        return call(this.prelude('__int_to_str'), [v])
      case 'i64':
        return built(call(this.prelude('__json_i64'), [v]))
      case 'float':
      case 'duration':
      case 'frequency':
      case 'angle':
        return built(call(this.prelude('__json_num'), [as(v, FLOAT)]))
      case 'bool':
        return iff(v, this.str('true'), this.str('false'), STR)
      case 'char':
        return built(call(this.prelude('__json_char'), [v]))
      case 'never':
        return v
      case 'array':
        return built(call(this.prelude('__arr_to_json', [t.elem]), [v]))
      case 'agent':
      case 'fn':
      case 'task':
      case 'void':
        this.err(`toJson cannot write ${t.k === 'void' ? 'nothing' : t.k === 'agent' ? 'an agent' : t.k === 'fn' ? 'a function' : 'a task'}: JSON holds data (numbers, strings, bools, arrays, records, enums, Options, Maps)`, span)
    }
    if (isMap(t)) {
      const args = (t as StructType).args!
      return built(call(this.prelude(args[0].k === 'string' ? '__map_to_json' : '__map_to_json_pairs', args), [v]))
    }
    if (isSet(t)) return built(call(this.prelude('__set_to_json', ((t as StructType).fields[0].type as StructType).args), [load(v, 0, (t as StructType).fields[0].type)]))
    if (t.k === 'enum' && t.decl === this.types.get('Json')) return built(call(this.prelude('Json.stringify'), [v]))
    const key = 'json$' + t.name
    let fn = this.fnCache.get(key)
    if (!fn) {
      fn = this.newFunc(key, [t], STR)
      this.fnCache.set(key, fn)
      const saved = this.ctx
      this.ctx = { fn, scopes: [new Map()], captures: [], tenv: new Map(), prelude: true, loops: 0 }
      try {
        const self = local(0, t)
        // an object: head is "{" or {"type":"<variant>"; then each field the program can see
        const object = (head: string, fields: Variant['fields']): IR => {
          let out = this.str(head)
          let first = head === '{'
          for (const f of fields) {
            if (f.name.startsWith('__')) continue
            out = this.concat(out, this.str(`${first ? '' : ','}${JSON.stringify(f.name)}:`))
            out = this.concat(out, this.jsonText(load(self, f.off, f.type), span))
            first = false
          }
          return this.concat(out, this.str('}'))
        }
        if (t.k === 'struct') fn.body = object('{', t.fields)
        else {
          const option = t.decl.name === 'Option'
          const names = t.variants.every((x) => !x.fields.length)
          let body: IR = { k: 'unreachable', t: NEVER }
          for (const variant of [...t.variants].reverse()) {
            const r = option ? (variant.fields.length ? this.jsonText(load(self, variant.fields[0].off, variant.fields[0].type), span) : this.str('null')) : names ? this.str(JSON.stringify(variant.name)) : object(`{"type":${JSON.stringify(variant.name)}`, variant.fields)
            body = body.k === 'unreachable' ? r : iff(bin('i32.eq', load(self, 0, INT), int(variant.tag), BOOL), r, body, STR)
          }
          fn.body = body
        }
      } finally {
        this.ctx = saved
      }
    }
    return built(call(fn, [v]))
  }

  newString(v: IR, span: Span): IR {
    const out = this.show(v, span)
    if (out !== v || v.t.k !== 'string' || this.ctx?.raw || this.freshStr(v)) return out
    const copy = this.copyVal(v)
    this.freshIR.add(copy)
    return copy
  }

  /**
   * \`spawn str(x)\`: the task is the call that shows x, and it drops x when it ends. So it is given its own x, and
   * nothing is freed here.
   */
  spawnedStr(shown: IR, written: Expr): IR {
    // a set is shown by its keys, which checkSpawn copies as any other part read out of a value
    if (isSet(shown.t)) return this.show(shown, written.span)
    const mine = this.own(written, shown, true)
    // a string is its own text: the task keeps one reference and drops the one it was given
    return mine.t.k === 'string' ? this.copyVal(mine) : this.show(mine, written.span)
  }

  show(v: IR, span: Span, quoted = false): IR {
    const t = v.t
    // text built by a printer written in Tin (the library's, a derived one, the type's own show) is the caller's
    const built = (ir: IR): IR => {
      if (!this.ctx?.raw) this.freshIR.add(ir)
      return ir
    }
    switch (t.k) {
      case 'string':
        // inside a value (a list, a struct, {x:?}): in quotes, with " \\ and control characters escaped
        return quoted ? call(this.prelude('__show_quoted'), [v]) : v
      case 'int':
        return call(this.prelude('__int_to_str'), [v])
      case 'i64':
        return built(call(this.prelude('__i64_to_str'), [v]))
      case 'float':
        // printed in Tin on every host (src/prelude.ts __float_to_str)
        return call(this.prelude('__float_to_str'), [v])
      case 'duration':
        return this.host('duration_to_str', [v])
      case 'frequency':
        return built(call(this.prelude('__hz_to_str'), [as(v, FLOAT)]))
      case 'angle':
        return built(call(this.prelude('__rad_to_str'), [as(v, FLOAT)]))
      case 'bool':
        return iff(v, this.str('true'), this.str('false'), STR)
      case 'char': {
        const text = built(call(this.prelude('__char_to_str'), [v]))
        return quoted ? this.concat(this.concat(this.str("'"), text), this.str("'")) : text
      }
      case 'never':
        return v
      case 'array':
        return built(call(this.prelude('__arr_to_str', [t.elem]), [v]))
      case 'agent':
        return seq([discard(v), this.str('<agent>')], STR)
      case 'fn':
        return seq([discard(v), this.str('<fn>')], STR)
      case 'task':
        return seq([discard(v), this.str('<task>')], STR)
      case 'void':
        this.err('this expression has no value to print', span)
    }
    if (isMap(t)) return built(call(this.prelude('__map_to_str', (t as StructType).args), [v]))
    if (isSet(t)) return built(call(this.prelude('__map_keys_to_str', ((t as StructType).fields[0].type as StructType).args), [load(v, 0, (t as StructType).fields[0].type)]))
    // a type's own show replaces the derived printer everywhere it is printed
    const custom = this.userMethod(t, 'show')
    if (custom) {
      if (custom.params.length !== 1 || custom.ret?.k !== 'string') this.err(`${t.decl.name}.show must be \`fn ${t.decl.name}.show(x: ${typeStr(t)}): string\` to be used by print and "{...}"`, span)
      return built(call(custom, [v]))
    }
    // structs and sum types get a derived printer, generated once per type
    const key = 'str$' + t.name
    let fn = this.fnCache.get(key)
    if (!fn) {
      fn = this.newFunc(key, [t], STR)
      this.fnCache.set(key, fn)
      const saved = this.ctx
      this.ctx = { fn, scopes: [new Map()], captures: [], tenv: new Map(), prelude: true, loops: 0 }
      try {
        const self = local(0, t)
        const render = (name: string, fields: Variant['fields'], positional: boolean): IR => {
          fields = fields.filter((f) => !f.name.startsWith('__')) // the standard library's own fields
          if (!fields.length) return this.str(name)
          let out = this.str(positional ? `${name}(` : `${name} { `)
          fields.forEach((f, i) => {
            const label = (i ? ', ' : '') + (positional ? '' : `${f.name}: `)
            if (label) out = this.concat(out, this.str(label))
            out = this.concat(out, this.show(load(self, f.off, f.type), span, true))
          })
          return this.concat(out, this.str(positional ? ')' : ' }'))
        }
        if (t.k === 'struct') fn.body = t.decl.name.startsWith('()') ? render('', t.fields, true) : render(t.decl.name, t.fields, false)
        else {
          let body: IR = { k: 'unreachable', t: NEVER }
          for (const variant of [...t.variants].reverse()) {
            const r = render(variant.name, variant.fields, variant.positional)
            body = body.k === 'unreachable' ? r : iff(bin('i32.eq', load(self, 0, INT), int(variant.tag), BOOL), r, body, STR)
          }
          fn.body = body
        }
      } finally {
        this.ctx = saved
      }
    }
    return built(call(fn, [v]))
  }

  // ── match ──────────────────────────────────────────────────────────────
  checkMatch(e: Extract<Expr, { k: 'match' }>, hint?: Type): IR {
    for (const a of e.arms) if (a.body.k === 'block') this.branches.add(a.body.span.s)
    const read = this.checkExpr(e.subject)
    const st = read.t
    const snapshot = !this.ctx?.raw && isOwnedT(st) && this.matchChanges(e, st)
    const [setS, s] = this.temp(snapshot ? this.copyVal(read) : read)
    const voidMode = hint?.k === 'void'
    let t: Type = voidMode ? VOID : NEVER
    let armHint = voidMode ? VOID : hint
    // the unguarded arms so far, for exhaustiveness and redundancy (src/patterns.ts)
    const rows: Pat[][] = []
    let total = false
    const arms: { cond?: IR; body: IR }[] = []
    // a copy, or a new value matched on (a call, a literal), belongs to the match
    const holds = !this.ctx?.raw && !this.ctx?.inSpawn && isOwnedT(st) && (snapshot || !this.placeLike(e.subject))
    // \`return\`, \`?\`, \`break\`, \`continue\` inside a guard or an arm free it, as they free a block's locals: what they
    // hand on is a copy (a binding is a place), so nothing still points into it
    const copy: Var[] | undefined = snapshot || holds ? [{ name: '_', type: st, local: (s as Extract<IR, { k: 'local' }>).id, mutable: false, owned: true }] : undefined
    if (copy) (this.ctx.frames ??= []).push(copy)
    // the arms whose string the match's user may free (see newOrStatic)
    const mine: boolean[] = []
    for (const arm of e.arms) {
      if (total) this.err('this arm can never match: an earlier arm already catches everything', arm.pat.span)
      this.scoped(() => {
        const { cond: patCond, binds } = this.pattern(arm.pat, s)
        const low = lower(arm.pat, st)
        if (!useful(rows, [low], [st])) {
          const p = arm.pat
          const shown = p.k === 'variant' && p.args.every((a) => a.pat.k === 'bind' || a.pat.k === 'wild') ? p.name : this.text(p.span)
          this.err(`${shown} is already handled by an earlier arm`, p.span)
        }
        // a guarded arm may not match, so it covers nothing for exhaustiveness
        if (!arm.guard) rows.push([low])
        let cond = patCond
        if (arm.guard) {
          const guard = this.coerce(this.checkExpr(arm.guard, BOOL), BOOL, arm.guard.span)
          const checked = seq([...binds, guard], BOOL)
          cond = patCond ? iff(patCond, checked, { k: 'int', v: 0, t: BOOL }, BOOL) : checked
        } else if (!cond) total = true
        // a literal arm after an int arm is an int, whatever the match is wanted as
        const wanted = (armHint?.k === 'float' || armHint?.k === 'i64') && t.k === 'int' && literalOnly(arm.body) ? INT : armHint
        let body = this.checkExpr(arm.body, wanted)
        if (voidMode) body = this.unused(body)
        else {
          t = this.join(t, body.t, arm.body.span)
          if (!armHint && t.k !== 'never') armHint = t
        }
        mine.push(body.t.k === 'string' || body.t.k === 'never' ? this.newOrStatic(body) : false)
        arms.push({ cond, body: seq([...binds, body], body.t) })
      })
    }
    if (copy) this.ctx.frames!.pop()
    if (!total) {
      const missing = missingCases(rows, st)
      if (st.k === 'enum' && missing.length) {
        // a case missing with any fields is named alone: `Circle`, not `Circle { r: _ }`
        const heads = new Set(rows.map((r) => (r[0].k === 'con' ? r[0].name : '')))
        const named = missing.map((m) => (heads.has(m.split(/[ ({]/)[0]) ? m : m.replace(/^(\w+)(?:\(_(?:, _)*\)| \{ \w+: _(?:, \w+: _)* \})$/, '$1')))
        this.err(`match is not exhaustive: missing ${named.join(', ')}`, e.span, ['add the missing arms, or a catch-all `_ => ...`'], this.armsFix(e.span, missing, named))
      } else if (missing.length && st.k === 'struct' && st.decl.name.startsWith('()') && missing[0] !== '(' + st.fields.map(() => '_').join(', ') + ')') {
        // a tuple: name a case no arm handles, such as (true, Green)
        this.err(`match is not exhaustive: missing ${missing[0]}`, e.span, ['add an arm for it, or a catch-all `_ => ...`'], this.armsFix(e.span, missing, missing))
      } else if (missing.length) this.err(`match on ${typeStr(st)} needs a catch-all arm: \`_ => ...\``, e.span, [], this.armsFix(e.span, ['_'], ['the other values']))
    }
    if (!arms.length) this.err('match needs at least one arm', e.span)
    const final = t.k === 'void' ? VOID : t
    // some arms hand back a place (\`Some(x) => x\`) and others a new value: copy the places, so the match always gives
    // a new value its user owns (copying the whole match instead would lose the new values)
    this.note(this.newMatches, e, false)
    if (!this.ctx?.raw && isOwnedT(final)) {
      const places = e.arms.map((a) => this.placeLike(a.body))
      // a match that holds what it matches on (a copy, or a new value) drops it after the arms, so it may not hand
      // out parts of it: when every arm is a place, each arm copies, and the match is a new value
      const all = places.every(Boolean) && !this.ctx?.inSpawn && isOwnedT(st) && (snapshot || !this.placeLike(e.subject))
      if (all || (places.some(Boolean) && !places.every(Boolean))) arms.forEach((a, i) => { if (places[i]) { a.body = this.copyVal(a.body); mine[i] = true } })
      if (all) this.note(this.newMatches, e, true)
    }
    let acc: IR = arms[arms.length - 1].body
    if (final.k === 'void') acc = discard(acc)
    for (let i = arms.length - 2; i >= 0; i--) {
      const arm = arms[i]
      acc = iff(arm.cond!, final.k === 'void' ? discard(arm.body) : arm.body, acc, final)
    }
    // a new value matched on (a call, a literal) belongs to the match: drop it after the arms, unless an arm
    // hands back a part of it (\`Ok(j) => j\`), which the result still points into
    const owned = holds && !(isOwnedT(final) && this.placeLike(e))
    let out: IR
    if (owned) {
      if (final.k === 'void' || final.k === 'never') return seq([setS, acc, this.dropVal(s)], final)
      const [setR, r] = this.temp(acc)
      out = seq([setS, setR, this.dropVal(s), r], final)
    } else out = seq([setS, acc], final)
    if (final.k === 'string' && !this.ctx?.raw && mine.every(Boolean)) this.freshIR.add(out)
    return out
  }

  /** A fix that adds a placeholder arm for every variant a match forgot. */
  armsFix(span: Span, missing: string[], named = missing): Fix | undefined {
    const close = span.e - 1
    if (this.src[close] !== '}') return undefined
    // the message names the case without braces, which a string would read as {interpolation}
    const arms = missing.map((pat) => `${pat} => panic("todo: handle ${pat.replace(/[{}"]/g, '').replace(/\s+/g, ' ').trim()}")`)
    const lineStart = this.src.lastIndexOf('\n', close) + 1
    const indent = this.src.slice(lineStart, close)
    const label = `add ${missing.length === 1 ? 'an arm' : 'arms'} for ${named.join(', ')}`
    const placeholder = `${named.join(', ')}: ${missing.length === 1 ? 'an arm that panics' : 'arms that panic'} until you write ${missing.length === 1 ? 'it' : 'them'}`
    if (/^\s*$/.test(indent)) {
      // the closing brace is on its own line: add one arm per line above it
      return { span: { s: lineStart, e: lineStart }, text: arms.map((a) => `${indent}  ${a}\n`).join(''), label, placeholder }
    }
    const before = this.src.slice(0, close).trimEnd()
    const sep = before.endsWith(',') || before.endsWith('{') ? ' ' : ', '
    return { span: { s: before.length, e: close }, text: `${sep}${arms.join(', ')} `, label, placeholder }
  }

  /**
   * Compile a pattern against the value \`s\` (a temp, safe to read many times): the condition that
   * it matches, and the bindings to run once it has. A sub-pattern is only tested after the
   * variant's tag matched, so it never reads another variant's fields.
   */
  pattern(p: Pattern, s: IR): { cond?: IR; binds: IR[] } {
    const st = s.t
    const and = (a: IR | undefined, b: IR | undefined): IR | undefined => (!a ? b : !b ? a : iff(a, b, { k: 'int', v: 0, t: BOOL }, BOOL))
    switch (p.k) {
      case 'wild':
        return { binds: [] }
      case 'bind': {
        const v = this.declare(p.name, st, false)
        v.matched = true
        return { binds: [set(v.local, s)] }
      }
      case 'int': {
        const big = BigInt(p.text)
        if (st.k === 'i64') {
          if (big > I64_MAX || big < I64_MIN) this.err('integer literal does not fit in i64', p.span)
          return { cond: bin('i64.eq', s, { k: 'int', v: Number(big), big, t: I64 }, BOOL), binds: [] }
        }
        if (st.k !== 'int') this.err(`this pattern is an int, but the value is ${typeStr(st)}`, p.span)
        if (big > 2147483647n || big < -2147483648n) this.err('integer literal does not fit in int (32-bit)', p.span, ['int is 32-bit: from -2147483648 to 2147483647', 'for a 64-bit integer, give it the type i64: `let n: i64 = ...`'])
        return { cond: bin('i32.eq', s, int(p.v), BOOL), binds: [] }
      }
      case 'char':
        if (st.k !== 'char') this.err(`this pattern is a char, but the value is ${typeStr(st)}`, p.span, st.k === 'string' ? [`a string pattern is in double quotes: "${String.fromCodePoint(p.v)}"`] : [])
        return { cond: bin('i32.eq', s, int(p.v), BOOL), binds: [] }
      case 'bool':
        if (st.k !== 'bool') this.err(`this pattern is a bool, but the value is ${typeStr(st)}`, p.span)
        return { cond: p.v ? s : un('i32.eqz', s, BOOL), binds: [] }
      case 'str':
        if (st.k !== 'string') this.err(`this pattern is a string, but the value is ${typeStr(st)}`, p.span)
        return { cond: call(this.prelude('__str_eq'), [s, this.str(p.v)]), binds: [] }
      case 'tuple': {
        if (st.k !== 'struct' || !st.decl.name.startsWith('()')) this.err(`this pattern is a tuple, but the value is ${typeStr(st)}`, p.span)
        if (st.fields.length !== p.items.length) this.err(`this tuple has ${st.fields.length} items, but the pattern has ${p.items.length}`, p.span)
        let cond: IR | undefined
        const binds: IR[] = []
        p.items.forEach((item, i) => {
          const f = st.fields[i]
          const r = this.pattern(item, load(s, f.off, f.type))
          cond = and(cond, r.cond)
          binds.push(...r.binds)
        })
        return { cond, binds }
      }
      case 'variant': {
        if (st.k !== 'enum') this.err(`cannot match a variant against ${typeStr(st)}`, p.span)
        const variant = st.variants.find((v) => v.name === p.name)
        if (!variant) this.err(`${st.name} has no variant '${p.name}'`, p.span, [`variants: ${st.variants.map((v) => v.name).join(', ')}`])
        const binds: IR[] = []
        let cond: IR | undefined = bin('i32.eq', load(s, 0, INT), int(variant.tag), BOOL)
        const sub = (pat: Pattern, f: { off: number; type: Type }) => {
          const r = this.pattern(pat, load(s, f.off, f.type))
          cond = and(cond, r.cond)
          binds.push(...r.binds)
        }
        if (p.positional) {
          if (!variant.positional || p.args.length !== variant.fields.length) {
            this.err(`${p.name} has ${variant.fields.length} value(s)${variant.positional ? '' : `; match its fields by name: ${p.name} { ${variant.fields.map((f) => f.name).join(', ')} }`}`, p.span)
          }
          p.args.forEach((a, i) => sub(a.pat, variant.fields[i]))
        } else {
          for (const a of p.args) {
            const f = variant.fields.find((f) => f.name === a.field)
            if (!f) this.err(`${p.name} has no field '${a.field}'`, a.span, variant.fields.length ? [`fields: ${variant.fields.map((f) => f.name).join(', ')}`] : [])
            sub(a.pat, f)
          }
        }
        return { cond, binds }
      }
    }
  }

  /** `expr?` — unwrap Ok/Some, or return the Err/None from the enclosing function. */
  checkTry(e: Extract<Expr, { k: 'try' }>, hint?: Type): IR {
    // `let c: Config = fromJson(text)?`: a call learns the type it gives from the place its value goes
    const ret0 = this.ctx.ret
    const wrap = hint && hint.k !== 'void' && hint.k !== 'never' && e.e.k === 'call' && ret0?.k === 'enum' && (ret0.decl.name === 'Result' || ret0.decl.name === 'Option')
      ? this.instType(ret0.decl, ret0.decl.name === 'Result' ? [hint, ret0.args[1]] : [hint]) : undefined
    const v = this.checkExpr(e.e, wrap)
    const t = v.t
    const base = t.k === 'enum' ? t.decl.name : ''
    if (t.k !== 'enum' || (base !== 'Result' && base !== 'Option')) this.err(`\`?\` works on Result and Option, found ${typeStr(t)}`, e.span)
    const ret = this.ctx.ret
    if (!ret || ret.k !== 'enum' || ret.decl.name !== base) {
      const at = { s: e.e.span.e, e: e.e.span.e }
      const inner = this.text(e.e.span)
      if (base === 'Option' && ret?.k === 'enum' && ret.decl.name === 'Result') {
        const strErr = same(ret.args[1], STR)
        const msg = /["{}\\]/.test(inner) || inner.length > 40 ? 'missing value' : `${inner} gave None`
        this.err(`\`?\` on an Option needs a function that returns Option; this one returns ${typeStr(ret)}`, e.span,
          [`turn the Option into a Result first: \`${inner}.okOr(${strErr ? `"${msg}"` : 'yourError'})?\``],
          strErr ? { span: at, text: `.okOr("${msg}")`, label: 'use .okOr(...)' } : undefined)
      }
      if (base === 'Result' && ret?.k === 'enum' && ret.decl.name === 'Option') {
        this.err(`\`?\` on a Result needs a function that returns Result; this one returns ${typeStr(ret)}`, e.span,
          [`drop the error and keep an Option: \`${inner}.ok()?\``], { span: at, text: '.ok()', label: 'use .ok()' })
      }
      this.err(`\`?\` can only be used in a function that returns ${base}`, e.span, [ret ? `this function returns ${typeStr(ret)}` : 'declare the return type'])
    }
    const [setV, tmp] = this.temp(v)
    const good = t.variants[0]
    const payload = good.fields[0]
    let bail: IR
    if (base === 'Option') bail = { k: 'data', id: this.blob('unit:1', () => ({ bytes: i32le(1), relocs: [] })), t: ret }
    else {
      if (!same(t.args[1], ret.args[1])) {
        // turn the error into the caller's: a variant of the caller's error enum that holds exactly this error
        const from = t.args[1], to = ret.args[1]
        const fits = to.k === 'enum' && to.decl.name !== 'Result' && to.decl.name !== 'Option' ? to.variants.filter((v) => v.positional && v.fields.length === 1 && same(v.fields[0].type, from)) : []
        const wrap = fits.length === 1 ? `${fits[0].name}(e)` : '...'
        const at = { s: e.e.span.e, e: e.e.span.e }
        this.err(`\`?\` would return an error of type ${typeStr(from)}, but this function's error type is ${typeStr(to)}`, e.span,
          [`convert the error first: \`${this.text(e.e.span)}.mapErr((e) => ${wrap})?\``],
          fits.length === 1 ? { span: at, text: `.mapErr((e) => ${wrap})`, label: `use .mapErr((e) => ${wrap})` } : undefined)
      }
      // the error leaves this function: it must be a value the caller owns, not part of a borrowed one
      const mine = !this.placeLike(e.e)
      bail = same(t, ret) ? (mine ? tmp : this.copyVal(tmp)) : this.build(ret, ret.variants[1].size, 1, ret.variants[1].fields, [this.copyVal(load(tmp, 4, t.args[1]))], [e.span])
      // a new Result whose Err goes out in a Result of another type is done with once its error has been copied
      if (mine && !same(t, ret) && !this.ctx.raw) {
        const [setB, b] = this.temp(bail)
        bail = seq([setB, this.dropVal(tmp), b], ret)
      }
    }
    // \`f()?\` on a new Result or Option: its payload moves out and its box is freed (it was copied and the box kept
    // before, so every \`?\` on a call leaked its value)
    let val: IR = load(tmp, payload.off, payload.type)
    if (!this.ctx.raw && isOwnedT(t) && !this.placeLike(e.e)) {
      const [setP, p] = this.temp(val)
      // SHARE: a box another holds keeps its payload: take a copy of it instead
      const again = SHARE ? [iff(this.held(tmp), set((p as Extract<IR, { k: 'local' }>).id, this.copyVal(p)), undefined)] : []
      val = seq([setP, ...again, { k: 'free', p: as(tmp, INT), t: VOID }, p], payload.type)
    }
    const out: IR = iff(bin('i32.eq', load(tmp, 0, INT), int(good.tag), BOOL), val, this.exit(0, { k: 'return', v: bail, t: NEVER }), payload.type)
    const got = seq([setV, out], payload.type)
    // a string moved out of a new Result or Option is whoever uses it's to free
    if (payload.type.k === 'string' && !this.ctx.raw && !this.placeLike(e.e)) this.freshIR.add(got)
    return got
  }

  // ── concurrency ────────────────────────────────────────────────────────
  /** `spawn f(x)` — evaluate the arguments now, run the call as a new task on the event loop. */
  checkSpawn(e: Extract<Expr, { k: 'spawn' }>): IR {
    const wasSpawn = this.ctx.inSpawn
    const wasCall = this.spawnedCall
    this.ctx.inSpawn = true
    this.spawnedCall = e.call
    let node: IR
    try {
      node = this.checkExpr(e.call)
    } finally {
      this.ctx.inSpawn = wasSpawn
      this.spawnedCall = wasCall
    }
    const pre: IR[] = []
    while (node.k === 'seq' && node.items.length && node.items[node.items.length - 1].k !== 'seq' && ['call', 'calli', 'host'].includes(node.items[node.items.length - 1].k)) {
      pre.push(...node.items.slice(0, -1))
      node = node.items[node.items.length - 1]
    }
    if (node.k !== 'call' && node.k !== 'calli' && node.k !== 'host') this.err('`spawn` needs a function or agent call: `spawn work(x)`', e.call.span)
    // the task drops its operands when it ends: what it only borrows is copied (an agent, as in \`spawn b.ask(q)\`, is
    // one more reference); a call's other arguments were copied as they were passed (ownArg)
    // (\`spawn agents[0].ask(q)\`: an element is read behind its bounds check, so an agent from a place is that too)
    const callee = e.call.k === 'call' ? e.call.callee : undefined
    const held = !!callee && this.placeLike(callee.k === 'field' ? callee.obj : callee)
    if ((node.k === 'host' || node.k === 'call') && !this.ctx.raw) node = { ...node, args: node.args.map((a) => (isOwnedT(a.t) && (a.k === 'local' || a.k === 'load' || (held && a.t.k === 'agent' && a.k === 'seq')) ? this.copyVal(a) : a)) }
    // \`spawn f(x)\` on a closure: the task holds a reference to it (a new closure's only one) and drops it when it ends
    const closure: Type = { k: 'fn', params: [], ret: VOID }
    if (node.k === 'calli' && !this.ctx.raw && (e.call.k !== 'call' || this.placeLike(e.call.callee))) pre.push(discard(this.copyVal(as(node.args[0], closure))))
    const operands = node.k === 'calli' ? [node.callee, ...node.args] : node.args
    const inner = node.t.k === 'never' ? VOID : node.t
    const task: Type = { k: 'task', inner }
    // environment: [table index][task pointer][grants bits, when a program follows them][operands...]: a task starts
    // inside the grants of the code that spawned it (src/grants.ts)
    const bits = this.grantsRuntime
    let off = bits ? 12 : 8
    const slots = operands.map((o) => {
      const slot = { off, type: o.t }
      off += sizeOf(o.t)
      return slot
    })
    const thunk = this.newFunc(`${this.ctx.fn.name}$task${++this.lambdaCount}`, [INT], VOID)
    const env = local(0, INT)
    const reads = slots.map((s) => {
      thunk.locals.push(s.type)
      return { id: thunk.locals.length - 1, s }
    })
    const args = reads.map((r) => local(r.id, r.s.type))
    const again: IR = node.k === 'calli' ? { ...node, callee: args[0], args: args.slice(1) } : { ...node, args }
    const tp = load(env, 4, INT)
    thunk.body = seq([
      ...(bits ? [this.host('grants_set', [load(env, 8, INT)])] : []),
      ...reads.map((r) => set(r.id, load(env, r.s.off, r.s.type))),
      // the runtime marks the task finished, once its own tasks have finished too
      inner.k === 'void' ? discard(again) : store(tp, 4, again),
      // the arguments were copied for this task alone: free them once the call is done
      ...(this.ctx.raw ? [] : args.filter((a) => isOwnedT(a.t)).map((a) => this.dropVal(a))),
      ...(this.ctx.raw || node.k !== 'calli' ? [] : [this.dropVal(as(args[1], closure))]),
      // Tell JSPI the result is ready before the promise of the export resolves. The runtime joins children.
      this.host('task_done', [tp]),
      // and the environment is the task's alone: nothing reads it once the call has returned
      ...(this.ctx.raw ? [] : [{ k: 'free', p: env, t: VOID } as IR]),
    ])
    const [setEnv, envP] = this.temp({ k: 'alloc', size: int(off), t: INT })
    // the record: [state][result][holders]; the runtime writes the state, the values that hold the task count themselves
    const [setTask, taskP] = this.temp({ k: 'alloc', size: int(16), t: task })
    return seq([
      ...pre,
      setEnv, setTask,
      store(taskP, 0, int(0)),
      store(taskP, 12, int(1)),
      store(envP, 0, { k: 'fnref', fn: thunk, t: INT }),
      store(envP, 4, as(taskP, INT)),
      ...(bits ? [store(envP, 8, this.host('grants_get', []))] : []),
      ...operands.map((o, i) => store(envP, slots[i].off, o)),
      this.host('spawn', [load(envP, 0, INT), envP]),
      taskP,
    ], task)
  }

  // ── agents ─────────────────────────────────────────────────────────────
  toolId(decl: FnDecl): number {
    const cached = this.toolIds.get(decl.name)
    if (cached !== undefined) return cached
    if (decl.typeParams.length) this.err(`a tool fn cannot be generic: the model needs one concrete schema`, decl.span)
    // a dot becomes _ in a model's tool names, so web.search and web_search are one name to everything outside the program
    const model = decl.name.replace(/\./g, '_')
    for (const [other, at] of this.toolIds) {
      if (this.meta.tools[at].name !== model) continue
      this.err(`two tool fns are both named '${model}' to a model: ${other} and ${decl.name}`, decl.span, [
        'a model, TIN_APPROVE, `tin mcp` and a server know a tool by this one name (a dot becomes _), so it cannot say which of the two is meant',
        'rename one: the tool fn, or the name its file is imported as (`import "./web.tin" as search`)',
      ])
    }
    const fn = this.instFn(decl, [], decl.span)
    const id = this.meta.tools.length
    this.toolIds.set(decl.name, id)
    fn.exportName = 'tool:' + decl.name
    this.toolFns[id] = fn
    this.meta.tools.push({
      name: model, // a model's tool names have no dots (kin.reach is kin_reach)
      description: decl.doc ?? '',
      params: decl.params.map((p, i) => ({ name: p.name, type: this.typeId(fn.params[i], p.span), doc: p.doc })),
      ret: this.typeId(fn.ret, decl.ret?.span ?? decl.span),
      guarded: decl.guarded,
      export: fn.exportName,
    })
    return id
  }

  /** The lazily-created singleton behind a top-level `agent Name { ... }`. */
  agentGetter(decl: AgentDecl): IRFunc {
    const key = 'agent:' + decl.name
    const cached = this.fnCache.get(key)
    if (cached) return cached
    const fn = this.newFunc(key, [], AGENT)
    fn.exportName = key
    fn.label = decl.name
    fn.span = decl.span
    this.fnCache.set(key, fn)
    this.agentFns.set(decl.name, fn)
    this.queue.push(() => {
      const saved = this.ctx
      this.ctx = { fn, ns: decl.ns, scopes: [new Map()], captures: [], ret: AGENT, tenv: new Map(), prelude: false, loops: 0 }
      try {
        fn.body = decl.voice ? this.voiceNew(decl.body, decl.name, decl.doc ?? '', decl.span) : this.agentNew(decl.body, decl.name, decl.doc ?? '', true, decl.span)
      } finally {
        this.ctx = saved
      }
    })
    return fn
  }

  /** The fix that removes one entry (a tool listed twice): its name, its value and the separator next to it. */
  dropEntry(key: Span, value: Span): Fix {
    let { s } = key, e = value.e
    const open = () => this.text({ s, e }).split('(').length - this.text({ s, e }).split(')').length
    while (open() > 0 && /^\s*\)/.test(this.text({ s: e, e: e + 80 }))) e += /^\s*\)/.exec(this.text({ s: e, e: e + 80 }))![0].length
    const after = /^[ \t]*[,;][ \t]*/.exec(this.text({ s: e, e: e + 80 }))
    if (after) e += after[0].length
    else {
      const from = Math.max(0, s - 80)
      const before = /[,;][ \t]*$/.exec(this.text({ s: from, e: s }))
      if (before) s -= before[0].length
    }
    return { span: { s, e }, text: '', label: `remove ${this.text(key)}` }
  }

  /**
   * One name, one tool: the name in a call must say which tool runs, so no list order may decide it. `answer` and
   * `run_code` are the runtime's own tools.
   */
  uniqueToolNames(listed: ListedTool[]): void {
    listed.forEach((t, i) => {
      const model = t.name.replace(/\./g, '_')
      if (model === 'answer' || model === 'run_code') {
        this.err(`a tool cannot be named '${model}': the runtime has a tool of that name`, t.span, [
          model === 'answer' ? 'a model gives a typed reply by calling `answer`, so a call to it would never reach this tool' : '`run_code` is the tool `code: true` gives a model, so a call to it would never reach this tool',
          'rename it',
        ])
      }
      const first = listed.slice(0, i).find((o) => o.name.replace(/\./g, '_') === model)
      if (!first) return
      if (first.name === t.name) this.err(`'${t.name}' is in this agent's tools twice`, t.span, ['a model sees one tool of each name'], this.dropEntry(t.span, t.span))
      this.err(`two of this agent's tools are named '${model}' to the model: ${first.name} and ${t.name}`, t.span, ['a call names one tool, so each needs its own name', 'rename one of them'])
    })
  }

  /** A server tool or an Anthropic-defined client tool takes its own name: none of the agent's other tools may have it. */
  hostedNamesFree(listed: ListedTool[], clients: { fn: string; name: string }[], servers: { name: string; option: string }[]): void {
    const taken = [...servers, ...clients.filter((c) => c.name !== '').map((c) => ({ name: c.name, option: 'clientTools' }))]
    for (const t of listed) {
      // the fn that answers a client tool goes to the model under the API's name, not its own
      if (clients.some((c) => c.fn === t.written)) continue
      const other = taken.find((o) => o.name === t.name.replace(/\./g, '_'))
      if (other) {
        this.err(`'${other.name}' is already the name of a tool this agent gets from ${other.option}`, t.span, [
          'the model would see two tools of that name, and one would never run',
          `rename ${t.name}, or remove the ${other.option} entry`,
        ])
      }
    }
  }

  /** A function in `tools:` that is not a tool fn. `guarded fn f` becomes `guarded tool fn f`: the word order matters. */
  notATool(fd: FnDecl, t: { name: string; span: Span }): never {
    if (fd.extern) this.err(`'${t.name}' is an extern fn: it cannot be a tool itself`, t.span, [`wrap it in a tool a person approves: \`guarded tool fn use_${t.name}(...) => ${t.name}(...)\`, with a /// line, and list that`])
    // a std module's fn (x402.pay takes a wallet, which a model may not be handed): the program wraps it in its own tool
    if (this.isLibraryDecl(fd)) this.err(`'${t.name}' is a ${fd.guarded ? 'guarded' : 'plain'} fn of the standard library, not a tool`, t.span, [`write a ${fd.guarded ? 'guarded ' : ''}tool fn of your own that takes plain data, with a /// line, calls ${t.name} and is listed here`])
    const at = fd.guarded ? fd.span.s + 'guarded'.length : fd.span.s
    const fix = fd.prelude ? undefined : { span: { s: at, e: at }, text: fd.guarded ? ' tool' : 'tool ', label: `declare ${t.name} as a ${fd.guarded ? 'guarded ' : ''}tool fn` }
    this.err(`'${t.name}' is a ${fd.guarded ? 'guarded' : 'plain'} fn; mark it \`${fd.guarded ? 'guarded ' : ''}tool fn ${t.name}\` so the compiler generates its schema`, t.span, [], fix)
  }

  agentNew(body: AgentBody, name: string, description: string, singleton: boolean, span: Span): IR {
    const meta: AgentMeta = { id: this.meta.agents.length, name, description, tools: [] }
    // its tools run inside its grants too (src/grants.ts): the host adds this bit when the agent calls one
    const gbit = singleton ? this.grantedAgents.get(name)?.bit : undefined
    if (gbit !== undefined) meta.grants = 1 << gbit
    this.meta.agents.push(meta)
    const listed: ListedTool[] = []
    for (const t of body.tools) {
      // Arm.verbs: the robot's verbs (src/robot-prelude.ts robot_observe, ...), on the robot lent to the agent or opened last
      if (t.name.endsWith('.verbs') && this.robots.has(t.name.slice(0, -6))) {
        for (const v of ROBOT_VERBS) {
          const vd = this.fns.get(v)!
          meta.tools.push({ tool: this.toolId(vd) })
          listed.push({ name: vd.name, written: t.name, span: t.span })
        }
        continue
      }
      const fd = this.inNs(this.fns, t.name)
      const ad = this.inNs(this.agents, t.name)
      if (fd?.tool) meta.tools.push({ tool: this.toolId(fd) })
      else if (ad) {
        if (ad.name === name) this.err('an agent cannot be its own tool', t.span)
        this.agentGetter(ad)
        meta.tools.push({ agent: ad.name })
        if (name) this.agentRefs.push({ from: name, to: ad.name, at: t.span })
      } else if (fd) this.notATool(fd, t)
      else this.err(`unknown tool '${t.name}'`, t.span, ['tools are `tool fn` declarations or other top-level agents'])
      listed.push({ name: (fd?.tool ? fd : ad!).name, written: t.name, span: t.span })
    }
    this.uniqueToolNames(listed)
    const literal = body.model?.k === 'str' && body.model.parts.every((x) => typeof x === 'string') ? (body.model.parts as string[]).join('') : undefined
    if (literal && literal !== 'mock' && isVoiceModel(literal)) {
      this.err(`'${literal}' is a speech-to-speech model; a text agent can't use it`, body.model!.span, ['declare a talking agent: `voice agent ' + (name || 'Name') + ' { ... }`, and call it with .open() or .talk(mic(), speaker())'])
    }
    const model = body.model ? this.arg(body.model, STR) : this.str('')
    // a literal system: is passed as it is; anything else is a closure the agent runs before every model call
    const literalSystem = body.system?.k === 'str' && body.system.parts.every((x) => typeof x === 'string')
    const system = body.system && literalSystem ? this.arg(body.system, STR) : this.str('')
    const maxTurns = body.maxTurns ? this.arg(body.maxTurns, INT) : int(0)
    if (body.budgetKey && this.text(body.budgetKey) === 'maxTokens') {
      this.err('`maxTokens` is now `tokenBudget`', body.budgetKey, ['it is the budget of one question, input and output tokens together, not the most one reply may write', 'choose that number: `tokenBudget: ...`, or remove the line'])
    }
    const tokenBudget = body.tokenBudget ? this.arg(body.tokenBudget, INT) : int(0)
    if (body.code) {
      if (body.code.k !== 'bool') this.err('`code:` is either true or false', body.code.span)
      meta.code = body.code.v
    }
    const handlers: Record<string, IR> = {}
    const savedHandler = this.ctx.handlerTools
    this.ctx.handlerTools = { agent: name || 'this agent', tools: new Set(body.tools.map((t) => t.name)) }
    for (const h of body.handlers) {
      const types = AGENT_EVENTS[h.event]
      if (!types) this.err(`unknown agent event '${h.event}'`, h.span, [`events: ${Object.keys(AGENT_EVENTS).join(', ')}`])
      if (handlers[h.event]) this.err(`'on ${h.event}' is declared twice`, h.span)
      if (h.params.length > types.length) this.err(`'on ${h.event}' provides ${types.length} value(s), found ${h.params.length} parameters`, h.span)
      // pad to three parameters so the runtime can invoke every handler the same way
      const params = [0, 1, 2].map((i) => h.params[i] ?? { name: '_', span: h.span })
      const ptypes = [0, 1, 2].map((i) => types[i] ?? INT)
      handlers[h.event] = as(this.checkLambda({ k: 'lambda', params, body: h.body, span: h.span }, undefined, ptypes, VOID), INT)
    }
    this.ctx.handlerTools = savedHandler
    const h = (ev: string) => handlers[ev] ?? int(0)
    // the host keeps its own copies of the model and the prompt: one built here (\`system: "local {i}"\`) is freed after
    const freshOne = [model, system].map((x) => !this.ctx.raw && this.freshStr(x))
    const { sets: pre, vals: held } = this.inOrder([model, system], freshOne)
    const frees: IR[] = held.flatMap((x, i) => (freshOne[i] ? [{ k: 'free', p: as(x, INT), t: VOID } as IR] : []))
    let made = this.host('agent_new', [int(meta.id), held[0], held[1], maxTurns, tokenBudget, h('text'), h('toolCall'), h('toolResult'), int(singleton ? 1 : 0)])
    if (pre.length) {
      const [setM, m] = this.temp(made)
      made = seq([...pre, setM, ...frees, m], AGENT)
    }
    if (body.system && !literalSystem) made = this.dynamicSystem(made, body.system, meta.id)
    if (!body.opts?.length) return made
    // request options: one JSON string (src/agent-opts.ts), set on the agent each time the declaration is reached
    const optCtx: OptContext = { tools: body.tools.map((t) => t.name), model: literal, noJs: this.noJsAgents }
    const json = this.arg(lowerAgentOpts(body.opts, optCtx), STR)
    if (optCtx.caps?.length) meta.serverCaps = optCtx.caps
    // clientTools: the API sends {command, path, ...}; the tool fn takes it whole as `input: Json`
    for (const c of optCtx.clientFns ?? []) {
      const fd = this.inNs(this.fns, c.fn)
      const p = fd?.params ?? []
      const isJson = p.length === 1 && p[0].name === 'input' && p[0].type.k === 'name' && p[0].type.name === 'string'
      if (fd && !isJson) this.err(`clientTools.${c.tool}: '${c.fn}' must take the API's input whole: \`tool fn ${c.fn}(input: string)\` (the input as JSON text; parseJson(input) reads it)`, c.span, ['it returns the text for the model: string, or Result<string, string> (an Err is sent with is_error)', 'std/anthropic has handlers: anthropic.memoryAt(path, input), anthropic.textEditor(root).call(input)'])
    }
    this.hostedNamesFree(listed, optCtx.clientFns ?? [], optCtx.serverNames ?? [])
    if (!this.freshStr(json) || this.ctx.raw) return this.host('agent_opts', [made, json])
    const [setT, t] = this.temp(json)
    const [setA, a] = this.temp(this.host('agent_opts', [made, t]))
    return seq([setT, setA, { k: 'free', p: as(t, INT), t: VOID }, a], AGENT)
  }

  /** The agent with its `system:` as a closure (the runtime calls it before every model call, so what it reads is
   *  read then; it captures what it needs by value, as every closure does). */
  dynamicSystem(made: IR, system: Expr, site: number): IR {
    // (it may read a var: its value when the agent is made, as before system: was a closure)
    this.copyingVars = true
    const read = as(this.checkLambda({ k: 'lambda', params: [], body: system, span: system.span }, undefined, [], STR), INT)
    // what the hosts call: to copy it (fresh()), to free it, and on a JS host to run it
    for (const name of ['__raw_sys_copy', '__raw_sys_drop', ...(this.noJsAgents ? [] : ['__sys_call'])]) {
      const fn = this.prelude(name)
      fn.exportName = name
    }
    return as(this.host('agent_ctl', [int(19), as(made, INT), read, int(site)]), AGENT)
  }

  /** `voice agent Name { ... }`: tools and handlers are checked like a text agent's. */
  voiceNew(body: AgentBody, name: string, description: string, span: Span): IR {
    const meta: AgentMeta = { id: this.meta.agents.length, name, description, tools: [], voice: true }
    this.meta.agents.push(meta)
    const listed: ListedTool[] = []
    for (const t of body.tools) {
      const fd = this.inNs(this.fns, t.name)
      if (fd?.tool) meta.tools.push({ tool: this.toolId(fd) })
      else if (this.inNs(this.agents, t.name)) this.err(`a voice agent's tools are tool fns; '${t.name}' is an agent`, t.span, ['wrap it: `tool fn ask' + t.name + '(q: string): string => ' + t.name + '(q)`'])
      else if (fd) this.notATool(fd, t)
      else this.err(`unknown tool '${t.name}'`, t.span, ['tools are `tool fn` declarations'])
      listed.push({ name: fd!.name, written: t.name, span: t.span })
    }
    this.uniqueToolNames(listed)
    if (body.maxTurns) this.err('a voice agent has no maxTurns: a live session is not a turn loop the program drives', body.maxTurns.span, ['bound a call with `within`, or stop the session from a handler'])
    if (body.code) this.err('a voice agent cannot have `code: true`: code as action needs a reply to check before it runs', body.code.span)
    if (body.budgetKey) {
      this.err(`a voice agent has no ${this.text(body.budgetKey)}: no token budget is counted in a live session`, body.budgetKey, ['remove it; bound a call with `within`, or stop the session from a handler'], undefined)
    }
    const literal = body.model?.k === 'str' && body.model.parts.every((x) => typeof x === 'string') ? (body.model.parts as string[]).join('') : undefined
    if (!body.model) this.err('a voice agent needs a model: e.g. `model: "openai-realtime:gpt-realtime-mini"` (or "mock" offline)', span)
    else if (literal !== undefined && !isVoiceModel(literal)) {
      this.err(`'${literal}' is not a speech-to-speech model`, body.model.span, [`a voice agent uses one of: ${VOICE_PROVIDERS.map((p) => p + ':<model>').join(', ')}, or "mock"`])
    }
    const model = body.model ? this.arg(body.model, STR) : this.str('')
    const system = body.system ? this.arg(body.system, STR) : this.str('')
    const voice = body.voice ? this.arg(body.voice, STR) : this.str('')
    const restartAfter = body.restartAfter ? this.arg(body.restartAfter, DURATION) : ({ k: 'float', v: 0, t: DURATION } as IR)
    const handlers: Record<string, IR> = {}
    const savedHandler = this.ctx.handlerTools
    this.ctx.handlerTools = { agent: name, tools: new Set(body.tools.map((t) => t.name)) }
    for (const h of body.handlers) {
      const types = VOICE_EVENTS[h.event]
      if (!types) this.err(`unknown voice agent event '${h.event}'`, h.span, [`events: ${Object.keys(VOICE_EVENTS).join(', ')}`])
      if (handlers[h.event]) this.err(`'on ${h.event}' is declared twice`, h.span)
      if (h.params.length > types.length) this.err(`'on ${h.event}' provides ${types.length} value(s), found ${h.params.length} parameters`, h.span)
      const params = [0, 1, 2].map((i) => h.params[i] ?? { name: '_', span: h.span })
      const ptypes = [0, 1, 2].map((i) => types[i] ?? INT)
      handlers[h.event] = as(this.checkLambda({ k: 'lambda', params, body: h.body, span: h.span }, undefined, ptypes, VOID), INT)
    }
    this.ctx.handlerTools = savedHandler
    const h = (ev: string) => handlers[ev] ?? int(0)
    // the host's sixth value was the token budget a voice agent could write and nothing counted: always none
    const made = this.host('voice_new', [int(meta.id), model, system, voice, restartAfter, int(0), h('heard'), h('said'), h('text'), h('toolCall'), h('toolResult'), h('bargeIn'), int(1)])
    if (!body.opts?.length) return made
    // effort: goes the way a text agent's options go (one JSON string); the voice host reads it when a session opens
    const json = this.arg(lowerAgentOpts(body.opts, { tools: body.tools.map((t) => t.name), model: literal, noJs: this.noJsAgents }), STR)
    if (!this.freshStr(json) || this.ctx.raw) return this.host('agent_opts', [made, json])
    const [setT, t] = this.temp(json)
    const [setA, a] = this.temp(this.host('agent_opts', [made, t]))
    return seq([setT, setA, { k: 'free', p: as(t, INT), t: VOID }, a], AGENT)
  }

  /** Is this expression a top-level agent named directly? Then whether it talks is known here. */
  /** A method of an agent value (one of AGENT_METHODS; any other name is a user fn called as a method). */
  agentMethod(c: Extract<Expr, { k: 'field' }>, e: Extract<Expr, { k: 'call' }>, obj: IR, hint: Type | undefined): IR {
    const named = this.namedAgent(c.obj)
    if (c.name === 'open' || c.name === 'talk') {
      if (named && !named.voice) this.err(`${named.name} is a text agent; only a \`voice agent\` has .${c.name}()`, c.span, ['ask it a question instead: `' + named.name + '("...")`, or declare it `voice agent ' + named.name + '`'])
      if (c.name === 'open') {
        if (e.args.length) this.err('open() takes no arguments', e.span)
        return call(this.prelude('__session'), [this.host('voice_open', [obj])])
      }
      if (e.args.length !== 2) this.err('talk takes two arguments: where sound comes from and where it goes, e.g. `.talk(mic(), speaker())`', e.span)
      const input = this.arg(e.args[0], this.instType(this.types.get('AudioIn')!, []))
      const output = this.arg(e.args[1], this.instType(this.types.get('AudioOut')!, []))
      return this.host('voice_talk', [obj, load(input, 0, INT), load(output, 0, INT)])
    }
    if (named?.voice && ['ask', 'try', 'reset', 'fresh', 'turns', 'restore'].includes(c.name)) {
      this.err(`${named.name} is a voice agent: it has no .${c.name}()`, c.span, ['a voice agent has .open() (a Session) and .talk(input, output); a session has say, see, send, next, interrupt, stop, save'])
    }
    const methods: Record<string, string> = { reset: 'agent_reset', fresh: 'agent_fresh', turns: 'agent_turns', tokens: 'agent_tokens' }
    if (methods[c.name]) {
      if (e.args.length) this.err(`${c.name}() takes no arguments`, e.span)
      return this.host(methods[c.name], [obj])
    }
    if (c.name === 'with') {
      // A.with { effort: low }: request options for A's next question only (merged over its own)
      const lit = e.args[0] as Expr | undefined
      if (e.args.length !== 1 || !lit || isIR(lit) || lit.k !== 'agent') this.err('with takes options for the next question: `A.with { effort: low }.ask(q)`', e.span)
      const b = (lit as Extract<Expr, { k: 'agent' }>).body
      if (b.model || b.system || b.maxTurns || b.tokenBudget || b.code || b.tools.length || b.handlers.length) this.err('with sets request options only (thinking, effort, stop, headers, ...); make another agent for a new model, prompt or tools', lit!.span)
      if (!b.opts?.length) this.err('with needs at least one option: `A.with { effort: low }`', lit!.span)
      const decl = named
      const model = decl?.body.model?.k === 'str' && decl.body.model.parts.every((x) => typeof x === 'string') ? (decl.body.model.parts as string[]).join('') : undefined
      const optCtx: OptContext = { tools: decl?.body.tools.map((t) => t.name) ?? [], model, noJs: this.noJsAgents }
      const json = this.arg(lowerAgentOpts(b.opts!, optCtx), STR)
      // tools added for one question (serverTools) may not take the name of one of the agent's own
      const own = (decl?.body.tools ?? []).map((t) => ({ name: (this.inNs(this.fns, t.name) ?? this.inNs(this.agents, t.name))?.name ?? t.name, written: t.name, span: lit!.span }))
      this.hostedNamesFree(own, optCtx.clientFns ?? [], optCtx.serverNames ?? [])
      if (optCtx.caps?.length) this.fnCaps.set(this.ctx.fn, [...new Set([...(this.fnCaps.get(this.ctx.fn) ?? []), ...optCtx.caps])].sort())
      return this.host('agent_with', [obj, json])
    }
    if (c.name === 'ask' || c.name === 'try') {
      this.noteAsk(c.obj)
      return c.name === 'ask' ? this.ask(obj, e.args, hint, e.span) : this.tryAsk(obj, e.args, hint, e.span)
    }
    if (c.name === 'save') {
      if (e.args.length) this.err('save() takes no arguments', e.span)
      if (this.noJsAgents) return this.callGenerated('__raw_conv_save', [obj], STR, e.span)
      return this.host('agent_save', [obj])
    }
    if (c.name === 'restore') {
      // A.restore(state): put back a conversation from A.save(); Ok(messages) or Err(why)
      if (e.args.length !== 1) this.err('restore takes one argument: a string from save()', e.span)
      const state = this.arg(e.args[0], STR)
      const rt = this.instType(this.types.get('Result')!, [INT, STR])
      if (this.noJsAgents) return this.callGenerated('__raw_conv_restore', [obj, state], rt, e.span)
      return this.host('agent_restore', [obj, state, int(this.typeId(rt, e.span))], rt)
    }
    throw new Error(`internal: agent method ${c.name}`)
  }

  /**
   * \`A.fresh().ask(q)\`: an agent made just for this use is one reference nobody else holds, dropped once used
   * (a declaration's own agent, or one held by a variable or a field, is borrowed).
   */
  agentTemp(src: Expr, obj: IR, use: (o: IR) => IR): IR {
    // in \`spawn b.ask(q)\` the task holds the agent (checkSpawn): it is an operand the task drops
    if (this.ctx?.raw || this.ctx?.inSpawn || this.namedAgent(src) || this.placeLike(src)) return use(obj)
    const [setO, o] = this.temp(obj)
    const r = use(o)
    if (r.t.k === 'void' || r.t.k === 'never') return seq([setO, r, this.dropVal(o)], r.t)
    const [setR, out] = this.temp(r)
    const done = seq([setO, setR, this.dropVal(o), out], r.t)
    // the answer is still a new string the caller may free (\`A.fresh().ask(q).len\`)
    if (this.freshIR.has(r)) this.freshIR.add(done)
    return done
  }

  /** \`who\` is asked here: when it names a top-level agent (through any \`.with {...}\`; \`.fresh()\` is another agent). */
  noteAsk(who: Expr): void {
    while (who.k === 'call' && who.callee.k === 'field' && who.callee.name === 'with') who = who.callee.obj
    const decl = this.namedAgent(who)
    if (decl && who.k === 'ident' && this.ctx?.fn) this.asks.push({ fn: this.ctx.fn, agent: decl.name, as: who.name, at: who.span })
  }

  namedAgent(e: Expr): AgentDecl | undefined {
    return e.k === 'ident' && !this.lookup(e.name, e.span) ? this.inNs(this.agents, e.name) : undefined
  }

  /** Checks on every direct use (call or value) of a named function. */
  useFn(decl: FnDecl, span: Span): void {
    const ht = this.ctx?.handlerTools
    if (decl.tool && ht && !ht.tools.has(decl.name)) {
      // a guarded one needs both: given to the agent, and asked at the call (the agent loop does not ask for a handler)
      this.err(`${ht.agent} calls the ${decl.guarded ? 'guarded ' : ''}tool '${decl.name}', but it was not given that tool`, span, [
        `add it to the agent: tools: [${[...ht.tools, decl.name].join(', ')}]`,
        ...(decl.guarded ? [`and ask a person at this call, which the agent loop does not ask for: \`match approve ${decl.name}(...) { Ok(out) => ..., Err(why) => ... }\``] : []),
      ])
    }
    if (decl.guarded && this.ctx?.fn) {
      const key = `${this.ctx.fn.name}>${decl.name}`
      if (!this.guardedSites.has(key)) this.guardedSites.set(key, span)
    }
  }

  /** Calling an agent: `Bot("question")`. The expected type decides the reply's shape. */
  /** A question: a string, or MessagePart[] (text, images, documents, search results) packed into one prompt string. */
  promptArg(a: Arg): IR {
    if (isIR(a) || a.k === 'str') return this.arg(a, STR)
    const part = this.types.get('MessagePart')
    const ir = this.checkExpr(a, a.k === 'array' && part ? { k: 'array', elem: this.instType(part, []) } as Type : undefined)
    if (ir.t.k === 'array' && ir.t.elem.k === 'struct' && ir.t.elem.decl?.name === 'MessagePart') return call(this.prelude('__parts_prompt'), [ir])
    return this.coerce(ir, STR, a.span)
  }

  ask(agent: IR, args: Arg[], hint: Type | undefined, span: Span): IR {
    if (args.length !== 1) this.err('an agent takes one argument: the prompt', span)
    const prompt = this.ownArg(args[0], this.promptArg(args[0]))
    const t = !hint || hint.k === 'void' || hint.k === 'never' ? STR : hint
    if (isF64(t) || t.k === 'i64') this.err('a typed agent reply cannot be a bare float, i64, Duration, Frequency or Angle; wrap it in a type: `type Answer = { value: float }`', span)
    const id = this.typeId(t, span)
    // the reply types agents are asked for (hosts without JS check what they support: src/wasi-agents.ts)
    if (!(this.meta.askTypes ??= []).includes(id)) this.meta.askTypes.push(id)
    // hosts without JS: a typed reply is decoded by Tin code the agent runtime generates (src/wasi-agents.ts)
    if (this.noJsAgents) return this.callGenerated(`__tin_ask_${typeSlug(t)}`, [agent, prompt], t, span)
    return this.host('agent_ask', [agent, prompt, int(id)], t)
  }

  /**
   * `Bot.try("question")`: the same call, but a failed agent loop (turn limit, refusal, cut-off
   * reply, no typed answer, provider error) is `Err(AgentError)` instead of a panic. The expected
   * `Result<T, AgentError>` decides the reply's shape, as for a plain call.
   */
  tryAsk(agent: IR, args: Arg[], hint: Type | undefined, span: Span): IR {
    if (args.length !== 1) this.err('an agent takes one argument: the prompt', span)
    const prompt = this.ownArg(args[0], this.promptArg(args[0]))
    const errT = this.instType(this.types.get('AgentError')!, [])
    let t: Type = STR
    if (hint && hint.k === 'enum' && hint.decl.name === 'Result') {
      if (!same(hint.args[1], errT)) this.err(`\`try\` on an agent gives Result<T, AgentError>, but ${typeStr(hint)} was expected`, span, ['write the expected type as Result<YourType, AgentError>'])
      t = hint.args[0]
    } else if (hint && hint.k !== 'void' && hint.k !== 'never') {
      this.err(`\`try\` on an agent gives Result<T, AgentError>, but ${typeStr(hint)} was expected`, span, ['annotate it: `let r: Result<string, AgentError> = Bot.try("...")`'])
    }
    if (t.k === 'void' || t.k === 'never') t = STR
    if (isF64(t) || t.k === 'i64') this.err('a typed agent reply cannot be a bare float, i64, Duration, Frequency or Angle; wrap it in a type: `type Answer = { value: float }`', span)
    const rt = this.instType(this.types.get('Result')!, [t, errT])
    const id = this.typeId(t, span)
    if (!(this.meta.tryTypes ??= []).includes(id)) this.meta.tryTypes.push(id)
    if (this.noJsAgents) return this.callGenerated(`__tin_try_${typeSlug(t)}`, [agent, prompt], rt, span)
    return this.host('agent_try', [agent, prompt, int(id), int(this.typeId(rt, span))], rt)
  }

  /** A call of a function the compiler generated into the program (src/wasi-agents.ts). */
  callGenerated(name: string, args: IR[], t: Type, span: Span): IR {
    const decl = this.fns.get(name)
    if (!decl) this.err(`internal: ${name} was not generated`, span)
    const fn = this.instFn(decl!, [], span)
    // the generated agent runtime copies every string it keeps (the conversation holds its own copy of a prompt), so
    // a fresh string argument (A.ask("q {i}")) is freed after the call, whatever the call returns
    // (not in a spawn: a spawned call takes its arguments with it, and spawn needs the call itself)
    const fresh = args.map((a) => !this.ctx?.raw && !this.ctx?.inSpawn && this.freshStr(a))
    // and the string it returns is a new one the caller owns (a reply)
    const mark = (ir: IR) => (t.k === 'string' && !this.ctx?.raw ? (this.freshIR.add(ir), ir) : ir)
    if (!fresh.some(Boolean)) return mark({ k: 'call', fn, args, t })
    const { sets, vals } = this.inOrder(args, fresh)
    const frees = vals.flatMap((x, i) => (fresh[i] ? [{ k: 'free', p: as(x, INT), t: VOID } as IR] : []))
    if (t.k === 'void' || t.k === 'never') return seq([...sets, { k: 'call', fn, args: vals, t }, ...frees], t)
    const [setR, r] = this.temp({ k: 'call', fn, args: vals, t })
    return mark(seq([...sets, setR, ...frees, r], t))
  }
}

/** A type as part of a generated function's name: Map<string, int> → Map_string__int_. */
export const typeSlug = (t: Type): string => typeStr(t).replace(/[^A-Za-z0-9]/g, '_')

/** The name methods are declared under: `fn string.trim`, `fn Array.slice`, `fn Point.len`. */
/** Does this statement use any of these names (as an identifier anywhere inside it)? */
function mentions(s: unknown, names: Set<string>): boolean {
  if (!s || typeof s !== 'object') return false
  if (Array.isArray(s)) return s.some((x) => mentions(x, names))
  const o = s as Record<string, unknown>
  if (o.k === 'ident' && typeof o.name === 'string' && names.has(o.name)) return true
  for (const [k, v] of Object.entries(o)) if (k !== 'span' && typeof v === 'object' && mentions(v, names)) return true
  return false
}

/** Is there an item (\`[...]\`) on the way to this place? */
function hasIndex(place: Expr): boolean {
  return place.k === 'index' || (place.k === 'field' && hasIndex(place.obj))
}

/** Does running \`e\` possibly leave the statement it is in (\`?\`, return, break, continue)? */
function leaves(e: unknown): boolean {
  if (!e || typeof e !== 'object') return false
  if (Array.isArray(e)) return e.some(leaves)
  const o = e as Record<string, unknown>
  if (o.k === 'try' || o.k === 'return' || o.k === 'break' || o.k === 'continue') return true
  for (const [k, v] of Object.entries(o)) if (k !== 'span' && typeof v === 'object' && leaves(v)) return true
  return false
}

/**
 * Are \`a\` and \`b\` the same place, found the same way each time: a variable, then fields and items whose indexes only
 * read (names, literals, fields, items and operators over them; no calls, so evaluating one twice changes nothing)?
 */
function samePlace(a: Expr, b: Expr): boolean {
  if (a.k === 'ident') return b.k === 'ident' && a.name === b.name
  if (a.k === 'field') return b.k === 'field' && a.name === b.name && samePlace(a.obj, b.obj)
  if (a.k === 'index') return b.k === 'index' && samePlace(a.obj, b.obj) && sameIndex(a.idx, b.idx)
  return false
}
function sameIndex(a: Expr, b: Expr): boolean {
  if (a.k === 'int') return b.k === 'int' && a.v === b.v
  if (a.k === 'char') return b.k === 'char' && a.v === b.v
  if (a.k === 'bool') return b.k === 'bool' && a.v === b.v
  if (a.k === 'str') return b.k === 'str' && a.parts.length === b.parts.length && a.parts.every((p, i) => typeof p === 'string' && p === b.parts[i])
  if (a.k === 'unary') return b.k === 'unary' && a.op === b.op && sameIndex(a.e, b.e)
  if (a.k === 'binary') return b.k === 'binary' && a.op === b.op && sameIndex(a.l, b.l) && sameIndex(a.r, b.r)
  return samePlace(a, b)
}

/** The standard library's Map<K, V>. */
const isMap = (t: Type) => t.k === 'struct' && t.decl.name === 'Map' && t.decl.prelude
/** The standard library's Set<T>. */
const isSet = (t: Type) => t.k === 'struct' && t.decl.name === 'Set' && t.decl.prelude

function receiverName(t: Type): string {
  switch (t.k) {
    case 'array':
      return 'Array'
    case 'struct':
    case 'enum':
      return t.decl.name
    case 'agent':
      return 'Agent'
    case 'task':
      return 'Task'
    case 'fn':
      return 'Fn'
    case 'duration':
      return 'Duration'
    case 'frequency':
      return 'Frequency'
    case 'angle':
      return 'Angle'
    default:
      return t.k
  }
}

// A "did you mean" is a note. It is also a fix only when the two names can hardly be two names: `len` is not `ln`,
// `hexByte` is not `hexBytes` and `maxim` may be a function still to be written.

/** Is `b` the name `a` misspelt: another case or underscores, two neighbours swapped, a doubled letter, or in a long
 *  name one letter left out or put in between the first and the last? Digits are never typos. */
function sureTypo(a: string, b: string): boolean {
  if (a === b) return false
  if (a.length >= 3 && b.length >= 3 && a.toLowerCase().replaceAll('_', '') === b.toLowerCase().replaceAll('_', '')) return true
  const [long, short] = a.length >= b.length ? [a, b] : [b, a]
  if (long.length < 4) return false
  let i = 0
  while (i < short.length && long[i] === short[i]) i++
  if (long.length === short.length) return i + 1 < long.length && long[i] === short[i + 1] && long[i + 1] === short[i] && long.slice(i + 2) === short.slice(i + 2)
  if (long.length !== short.length + 1 || long.slice(i + 1) !== short.slice(i)) return false
  const c = long[i]
  if (c >= '0' && c <= '9') return false
  if ((i > 0 && long[i - 1] === c) || (i + 1 < long.length && long[i + 1] === c)) return true
  return short.length >= 6 && i > 0 && i < long.length - 1
}

/** \`b\` with one letter left out from between its first and last (\`cout\` for count), at least four letters written. */
function dropped(a: string, b: string): boolean {
  if (a.length < 4 || b.length !== a.length + 1) return false
  let i = 0
  while (i < a.length && a[i] === b[i]) i++
  return i > 0 && i < b.length - 1 && !(b[i] >= '0' && b[i] <= '9') && b.slice(i + 1) === a.slice(i)
}

/** The fix for `name`, a misspelling of `best`: only when `best` is the one name in `all` it surely misspells. A
 *  letter left out counts only when no other name is a single edit away (`exist` is near both exit and exists). */
function sureFix(name: string, best: string, all: string[], span: Span): Fix | undefined {
  const only = (ok: (n: string) => boolean) => ok(best) && !all.some((n) => n !== best && ok(n))
  if (!only((n) => sureTypo(name, n)) && !(dropped(name, best) && only((n) => editDistance(name, n) === 1))) return undefined
  return { span, text: best, label: `use ${best}` }
}

/** In a closed list (robot models, worlds, cameras, joints): the one entry a single edit away, when only one is. */
function onlyAtOne(name: string, all: readonly string[]): string | undefined {
  const near = [...new Set(all.filter((n) => editDistance(name, n) === 1))]
  return near.length === 1 ? near[0] : undefined
}

/** The closest name, if it is close enough to be a typo (names under 3 letters never are). */
function nearest(name: string, names: Iterable<string>): string | undefined {
  if (name.length < 3) return undefined
  let best: string | undefined
  let bestDist = Math.max(1, Math.floor(name.length / 3)) + 1
  for (const n of names) {
    const d = editDistance(name, n)
    if (d < bestDist) {
      best = n
      bestDist = d
    }
  }
  return best
}

/** nearest, ignoring case: 'Strin' finds string, 'option' finds Option. */
function nearestFolded(name: string, names: string[]): string | undefined {
  const low = names.map((n) => n.toLowerCase())
  const hit = nearest(name.toLowerCase(), low)
  return hit === undefined ? undefined : names[low.indexOf(hit)]
}

/** Edit distance where swapping two neighbouring letters counts as one edit. */
function editDistance(a: string, b: string): number {
  const d: number[][] = Array.from({ length: a.length + 1 }, (_, i) => [i, ...Array(b.length).fill(0)])
  for (let j = 0; j <= b.length; j++) d[0][j] = j
  for (let i = 1; i <= a.length; i++) {
    for (let j = 1; j <= b.length; j++) {
      d[i][j] = Math.min(d[i - 1][j] + 1, d[i][j - 1] + 1, d[i - 1][j - 1] + (a[i - 1] === b[j - 1] ? 0 : 1))
      if (i > 1 && j > 1 && a[i - 1] === b[j - 2] && a[i - 2] === b[j - 1]) d[i][j] = Math.min(d[i][j], d[i - 2][j - 2] + 1)
    }
  }
  return d[a.length][b.length]
}

/** The statements after a top-level `return` of a function body: where they are, and what removing them takes away. */
function deadAfterReturn(body: Expr): { shown: Span; cut: Span } | undefined {
  if (body.k !== 'block') return undefined
  const ss = body.stmts
  const at = ss.findIndex((st, i) => i < ss.length - 1 && st.k === 'expr' && st.e.k === 'return')
  if (at < 0) return undefined
  // a let's own span is its name: the statement ends with its value
  const last = ss[ss.length - 1]
  const end = last.k === 'let' ? Math.max(last.span.e, last.value.span.e) : last.span.e
  return { shown: { s: ss[at + 1].span.s, e: end }, cut: { s: ss[at].span.e, e: end } }
}

function tailSpan(e: Expr): Span {
  if (e.k === 'block' && e.stmts.length) {
    const last = e.stmts[e.stmts.length - 1]
    return last.k === 'expr' ? tailSpan(last.e) : last.span
  }
  return e.span
}

function typeStr2(te: TypeExpr): string {
  if (te.k === 'array') return typeStr2(te.elem) + '[]'
  if (te.k === 'fn') return `(${te.params.map(typeStr2).join(', ')}) => ${typeStr2(te.ret)}`
  return te.name + (te.args.length ? `<${te.args.map(typeStr2).join(', ')}>` : '')
}
