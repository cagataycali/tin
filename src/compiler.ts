// The compiler pipeline: source -> tokens -> AST -> typed IR -> WebAssembly.

import { wsDriverSource, wsHandlerFns } from './ws-handlers.ts'
import { TinError, formatError, lineCol, toDiagnostic } from './errors.ts'
import type { Diagnostic } from './errors.ts'
import { parse } from './parser.ts'
import { Checker } from './checker.ts'
import { generate } from './codegen.ts'
import { PRELUDE } from './prelude.ts'
import { SERVE_PRELUDE } from './serve-prelude.ts'
import { ROBOT_PRELUDE, ROBOT_WORLD_PRELUDE, ROBOT_KIN_ONLY_PRELUDE, POLICY_HOST_PRELUDE, POLICY_NONE_PRELUDE, ROBOT_MOUNT_PRELUDE, ROBOT_MOUNT_NONE_PRELUDE, ROBOT_MESHWORLD_PRELUDE, ROBOT_MESHWORLD_NONE_PRELUDE, policyTinPrelude } from './robot-prelude.ts'
import { STD_SOURCES } from './std-sources.ts'
import type { Decl } from './ast.ts'
import type { Meta, Program } from './ir.ts'
import { Capabilities, children } from './caps.ts'
import { HOST } from './host.ts'
import type { IR, IRFunc } from './ir.ts'

export interface CompileResult {
  wasm: Uint8Array
  meta: Meta
  /** What every agent and tool can reach. */
  capabilities: Capabilities
  /** meta.types[id] as Tin writes the type (src/wasi-serve.ts generates code that names them) */
  typeNames?: string[]
}

/** Thrown for any problem in the user's program; `message` is already formatted. */
export class CompileError extends Error {
  /** The first error in the source. */
  diagnostic: Diagnostic
  /** Every error found, in source order (the first is \`diagnostic\`). */
  diagnostics: Diagnostic[]
  constructor(message: string, diagnostic: Diagnostic, diagnostics: Diagnostic[] = [diagnostic]) {
    super(message)
    this.diagnostic = diagnostic
    this.diagnostics = diagnostics
  }
}

/** Agent-written code may use at most this much heap (64 MiB): past it is `out of memory`. */
export const ACTION_HEAP = 64 * 1024 * 1024

let servePreludeDecls: Decl[] | undefined
let robotPreludeDecls: Decl[] | undefined
const robotWorldDecls: { kin?: Decl[]; other?: Decl[] } = {}
const policyDecls: { host?: Decl[]; none?: Decl[]; tin?: Decl[]; tinh?: Decl[] } = {}
const mountDecls: { mount?: Decl[]; none?: Decl[] } = {}
const meshWorldDecls: { mesh?: Decl[]; none?: Decl[] } = {}
let preludeDecls: Decl[] | undefined

/**
 * Where a host keeps the parsed standard library between processes (the Node CLI: a file next to dist/js, src/prelude-cache.ts).
 * key names the PRELUDE text exactly; load returns what save was given, or undefined. Parsing the prelude is most of a small
 * program's compile (BEST F10); without a cache it is parsed once per process, as before.
 */
export const preludeCache: { load?: (key: string) => Decl[] | undefined; save?: (key: string, decls: Decl[]) => void } = {}

/** FNV-1a of the text, its length and the parser's own source size: enough to tell two preludes apart. */
export const preludeKey = (text: string): string => {
  let h = 0x811c9dc5
  for (let i = 0; i < text.length; i++) h = Math.imul(h ^ text.charCodeAt(i), 0x01000193)
  return `${text.length}-${(h >>> 0).toString(16)}`
}

function loadPrelude(): Decl[] {
  const key = preludeCache.load || preludeCache.save ? preludeKey(PRELUDE) : ''
  const cached = key ? preludeCache.load?.(key) : undefined
  if (cached) return cached
  const decls = parse(PRELUDE, true)
  if (key) preludeCache.save?.(key, decls)
  return decls
}

/** path.resolve where there is a working directory (Node); undefined in a browser */
function nodeAbsPath(): Checker['absPath'] | undefined {
  const path = (globalThis as { process?: { getBuiltinModule?: (m: string) => any } }).process?.getBuiltinModule?.('node:path')
  return path ? (p: string) => path.resolve(p) : undefined
}

/** embed()'s reader where there is a file system (Node); undefined in a browser */
function nodeReadFile(): Checker['readFile'] {
  const proc = (globalThis as { process?: { getBuiltinModule?: (m: string) => any } }).process
  const fs = proc?.getBuiltinModule?.('node:fs')
  const crypto = proc?.getBuiltinModule?.('node:crypto')
  const path = proc?.getBuiltinModule?.('node:path')
  if (!fs || !crypto || !path) return undefined
  return (dir: string, rel: string) => {
    const p = path.join(dir, rel)
    try {
      const st = fs.statSync(p)
      if (st.isDirectory()) return 'it is a directory'
      const bytes: Uint8Array = fs.readFileSync(p)
      return { bytes, real: fs.realpathSync(p), dirReal: fs.realpathSync(dir), sha256: crypto.createHash('sha256').update(bytes).digest('hex') }
    } catch (e) {
      const code = (e as { code?: string }).code
      return code === 'ENOENT' ? 'no such file' : code === 'EACCES' ? 'permission denied' : (e as Error).message
    }
  }
}

export interface CompileOptions {
  /** embed()/embedBytes(): how to read a file (default: node:fs when there is one) */
  readFile?: Checker['readFile']
  /** where static data starts; `tin build --target wasi` puts it above the WASI shim (src/wasi.ts) */
  dataStart?: number
  /** where Tin's function slots start in the table (above the WASI shim's: src/wasi.ts links one table) */
  tableStart?: number
  /** tasks suspend by unwinding into memory instead of JSPI (WASI and native builds; src/resumable.ts) */
  resumable?: boolean
  /** a shadow stack for panic backtraces on hosts without JS (WASI, native) */
  backtrace?: boolean
  tests?: boolean
  /** \`tin serve\`/\`tin build --target server\`: a file of agents needs no \`main\` (each agent becomes an endpoint) */
  serve?: boolean
  /** a build to run somewhere (tin build, tin deploy): only the agents a server lists in `agents: [...]` get endpoints */
  deployed?: boolean
  action?: boolean
  poison?: boolean
  segments?: { file: string; start: number; end: number; ns?: string; std?: boolean }[]
  /** Tin source of a server's dispatcher for hosts without JS (src/wasi-serve.ts): added to the program, and each route's handler is also callable as \`__route<i>\` */
  wasiServe?: string
  /** \`approve f()\` asks this function of the generated source instead of the host (src/wasi-serve.ts APPROVE_VIA) */
  approveVia?: string
  /** more library source for hosts without JS (src/wasi-agents.ts), and the functions of it to export */
  extraSource?: string
  /**
   * tin test --target wasi / --native: a main that runs the test whose index is args()[0] (one process per test, so
   * each gets a fresh instance as under tin test); the program's own main is kept as __user_main.
   */
  testDispatch?: boolean
  extraExports?: string[]
  /** a package, not a program: no main, every non-generic fn checked (src/pkg-analyze.ts) */
  library?: boolean | ((offset: number) => boolean)
  /** typed agent replies and A.try call the generated agent runtime (src/wasi-agents.ts) */
  noJsAgents?: boolean
  /** learned policies run in Tin (std/nn) instead of through the policy_* host imports (src/wasi-agents.ts compileNoJs) */
  noJsPolicies?: boolean
  /** a panic inside a tool fn is the tool's error, not the end of the program (the agent loop's __catch; src/wasi-agents.ts) */
  catchPanics?: boolean
  /** a native build: the folder of the program's source, where an MCP server of `import mcp` starts (src/wasi-mcp.ts) and
   *  the Python and node bridges of `import py` / `import js` run (src/wasi-interop.ts) */
  sourceDir?: string
}

/**
 * Parse and type-check without generating code. Throws CompileError like `compile`.
 * `make` lets tools (the language server) use a Checker subclass that records types.
 */
export function check(src: string, file = 'main.tin', options: CompileOptions = {}, make?: (decls: Decl[], src: string, tests: boolean, action: boolean) => Checker): Program {
  try {
    preludeDecls ??= loadPrelude()
  } catch (e) {
    if (e instanceof TinError) throw new Error('internal: standard library failed to parse\n' + formatError(e, PRELUDE, '<std>'))
    throw e
  }
  try {
    const decls = parse(src)
    // a file imported \`as ns\`: its declarations live under ns.name
    for (const seg of options.segments ?? []) {
      if (!seg.ns) continue
      for (const d of decls) if (d.k !== 'import' && d.span.s >= seg.start && d.span.s <= seg.end) (d as { ns?: string }).ns = seg.ns
    }
    // a program with a server also gets Request and Response (src/serve-prelude.ts)
    if (decls.some((d) => d.k === 'server')) servePreludeDecls ??= parse(SERVE_PRELUDE, true)
    const extra: Decl[] = []
    const wsServer = decls.find((d): d is Extract<Decl, { k: 'server' }> => d.k === 'server' && d.wsHandlers.length > 0)
    if (wsServer) extra.push(...wsHandlerFns(wsServer), ...parse(wsDriverSource(wsServer, !!options.catchPanics), true))
    if (options.wasiServe !== undefined) {
      const server = decls.find((d): d is Extract<Decl, { k: 'server' }> => d.k === 'server')
      server?.routes.forEach((r, i) => extra.push({ ...r.fn, name: `__route${i}` }))
      extra.push(...parse(options.wasiServe, true))
    }
    if (options.testDispatch) {
      for (const d of decls) if (d.k === 'fn' && d.name === 'main' && !d.prelude) d.name = '__user_main'
      // a program's main (exported), with the stdlib's right to call the __run_test intrinsic
      extra.push(...parse('fn main() {\n  let a = args()\n  __run_test(if a.len > 0 { parseInt(a[0]).or(-1) } else { -1 })\n}\n', true).map((d) => Object.assign(d, { prelude: false, runtime: true, lib: true })))
    }
    // the agent runtime for hosts without JS (src/wasi-agents.ts): its env reads and network are the model's
    if (options.extraSource !== undefined) extra.push(...parse(options.extraSource, true).map((d) => Object.assign(d, { runtime: true })))
    // a program with a robot also gets Robot, Pose and the control loop (src/robot-prelude.ts)
    const robots = decls.some((d) => d.k === 'robot')
    // a robot in a world other than kin (\`world: mujoco\`) also gets the robot_* host imports; kin-only programs never import them
    // (\`Arm(world: mesh("…"))\` chooses one where a robot is made: the program's text says so)
    const worlds = decls.some((d) => d.k === 'robot' && d.fields.some((f) => f.name === 'world' && !(f.value.k === 'ident' && f.value.name === 'kin'))) || (robots && /\bworld\s*:\s*(mesh|mujoco|py)\b/.test(src)) ? 'other' : 'kin'
    // a program that names a learned policy (onnx/hub/remote) also gets the policy_* host imports
    // (on a host without JS, set by compileNoJs: the graph runs in Tin through std/nn instead)
    const learned = robots && /\b(onnx|hub|remote|agidiy|cosmos|lerobot)\s*\(/.test(src) ? (options.noJsPolicies ? (/holosoma/.test(src) ? 'tinh' : 'tin') : 'host') : 'none'
    // a robot served on the mesh (\`mesh: "tenant/id"\`) also gets the device side, and the mesh_mount/mesh_emit imports
    const serves = decls.some((d) => d.k === 'robot' && d.fields.some((f) => f.name === 'mesh')) ? 'mount' : 'none'
    // a robot whose body is a device on the mesh also gets the mesh world (std/mesh's rpcs); no other program imports them
    const meshWorld = decls.some((d) => d.k === 'robot' && d.fields.some((f) => f.name === 'world' && f.value.k === 'ident' && f.value.name === 'mesh')) || (robots && /\bworld\s*:\s*mesh\s*\(/.test(src)) ? 'mesh' : 'none'
    if (robots) {
      meshWorldDecls[meshWorld] ??= parse(meshWorld === 'mesh' ? ROBOT_MESHWORLD_PRELUDE : ROBOT_MESHWORLD_NONE_PRELUDE, true)
      mountDecls[serves] ??= parse(serves === 'mount' ? ROBOT_MOUNT_PRELUDE : ROBOT_MOUNT_NONE_PRELUDE, true)
      robotPreludeDecls ??= parse(ROBOT_PRELUDE, true)
      robotWorldDecls[worlds] ??= parse(worlds === 'other' ? ROBOT_WORLD_PRELUDE : ROBOT_KIN_ONLY_PRELUDE, true)
      policyDecls[learned] ??= parse(learned === 'host' ? POLICY_HOST_PRELUDE : learned === 'none' ? POLICY_NONE_PRELUDE : policyTinPrelude(learned === 'tinh', STD_SOURCES['std/nn.tin']), true)
    }
    const all = [...preludeDecls, ...(decls.some((d) => d.k === 'server') ? servePreludeDecls! : []), ...(robots ? [...robotPreludeDecls!, ...robotWorldDecls[worlds]!, ...policyDecls[learned]!, ...mountDecls[serves]!, ...meshWorldDecls[meshWorld]!] : []), ...decls, ...extra]
    const checker = make ? make(all, src, !!options.tests, !!options.action) : new Checker(all, src, !!options.tests, !!options.action)
    checker.libRanges = (options.segments ?? []).filter((g) => g.std)
    checker.serveMode = !!options.serve
    checker.deployed = !!options.deployed
    if (options.wasiServe !== undefined) checker.exportFns = ['__tin_serve', '__tin_serve_main', '__tin_ws_hub']
    if (options.noJsAgents) checker.noJsAgents = true
    if (options.catchPanics) checker.catchPanics = true
    if (options.backtrace) checker.wideOverflow = true
    if (options.extraExports) checker.exportFns = [...checker.exportFns, ...options.extraExports]
    if (wsServer) checker.exportFns = [...checker.exportFns, ...wsServer.wsHandlers.map((_, i) => `__ws${i}`)]
    if (options.library) checker.libraryMode = true
    if (typeof options.library === 'function') checker.libraryOwn = options.library
    checker.embedFile = (at) => options.segments?.find((g) => at >= g.start && at <= g.end)?.file ?? file
    checker.readFile = options.readFile ?? nodeReadFile()
    checker.mainFile = file
    checker.absPath = nodeAbsPath() ?? checker.absPath
    checker.testDispatch = !!options.testDispatch
    if (options.approveVia) checker.approveVia = options.approveVia
    const program = checker.run()
    const names: string[] = []
    for (const [k, id] of checker.typeIds) names[id] = k
    ;(program as Program & { typeNames?: string[] }).typeNames = names
    return program
  } catch (e) {
    if (e instanceof TinError) {
      const first = toCompileError(e, src, file, options.segments)
      const more = ((e as TinError & { more?: TinError[] }).more ?? []).map((m) => toCompileError(m, src, file, options.segments))
      if (!more.length) throw first
      const all = [first, ...more]
      const message = all.map((c) => c.message).join('\n\n') + `\n\n${all.length} errors`
      throw new CompileError(message, first.diagnostic, all.map((c) => c.diagnostic))
    }
    throw e
  }
}

/** A TinError as the user sees it: in the file (of a multi-file program) it is in. */
export function toCompileError(e: TinError, src: string, file: string, segments?: CompileOptions['segments']): CompileError {
  const inStd = (e as any).inPrelude
  if (inStd) return new CompileError(formatError(e, PRELUDE, '<std>'), toDiagnostic(e, PRELUDE, '<std>'))
  const other = (e as TinError & { other?: { s: number } }).other
  if (other) {
    // 'x' is already defined: say where the first one is, in whichever file it was
    const os = segments?.find((g) => other.s >= g.start && other.s <= g.end)
    const at = lineCol(os ? src.slice(os.start, os.end) : src, other.s - (os?.start ?? 0))
    const here = segments?.find((g) => e.span.s >= g.start && e.span.s <= g.end)
    const otherFile = os?.file ?? file
    const hereFile = here?.file ?? file
    e.notes = [`the other one is at ${otherFile}:${at.line}`, ...(otherFile !== hereFile ? ['rename one, or import one of the files as a name (`import "./x.tin" as x`) so both can stay'] : []), ...e.notes]
  }
  const seg = segments?.find((g) => e.span.s >= g.start && e.span.s <= g.end)
  if (seg && seg.start > 0) {
    const local = new TinError(e.message, { s: e.span.s - seg.start, e: e.span.e - seg.start }, e.notes, e.fix && { ...e.fix, span: { s: e.fix.span.s - seg.start, e: e.fix.span.e - seg.start } })
    const text = src.slice(seg.start, seg.end)
    return new CompileError(formatError(local, text, seg.file), toDiagnostic(local, text, seg.file))
  }
  return new CompileError(formatError(e, src, file), toDiagnostic(e, src, file))
}

/**
 * `tests`: compile for `tin test` (a file of tests needs no main).
 * `action`: compile code written by an agent: `extern fn` is allowed, and every
 * loop and call spends fuel so the code cannot run forever.
 * `poison`: freed memory is filled and never reused, to catch use-after-free in tests
 * (also on with TIN_POISON=1).
 */
export function compile(src: string, file = 'main.tin', options: CompileOptions = {}): CompileResult {
  const program = check(src, file, options)
  markSyncTools(program)
  // read the program's capabilities before code generation (it rewrites the IR: inlined calls would hide what tin caps
  // reports, such as the literal host of a tcpConnect; tinc reports from the IR as checked too)
  const capabilities = new Capabilities(program)
  return { wasm: generate(program, { poison: options.poison, dataStart: options.dataStart, tableStart: options.tableStart, resumable: options.resumable, backtrace: options.backtrace, heapLimit: options.action ? ACTION_HEAP : undefined }), meta: program.meta, capabilities, typeNames: (program as Program & { typeNames?: string[] }).typeNames }
}

/**
 * A tool is sync when nothing it can reach may suspend (a suspending host call), start or wait for
 * a task, or call a closure (which could do either). The runtime then calls it directly instead of
 * on a new stack of its own; it still runs as part of the task that asked, and cannot be stopped
 * halfway because it never pauses. Performance only: the result is the same either way.
 */
export function markSyncTools(program: Program): void {
  const own = new Map<IRFunc, { blocks: boolean; calls: IRFunc[] }>()
  const scan = (fn: IRFunc) => {
    let r = own.get(fn)
    if (r) return r
    const calls: IRFunc[] = []
    let blocks = !fn.body
    const walk = (ir: IR) => {
      if (ir.k === 'calli') blocks = true
      else if (ir.k === 'host' && (HOST[ir.name]?.suspends || ir.name === 'spawn' || ir.name.startsWith('task_') || ir.name.startsWith('agent_'))) blocks = true
      else if (ir.k === 'call') calls.push(ir.fn)
      if (!blocks) children(ir).forEach(walk)
    }
    if (fn.body) walk(fn.body)
    own.set(fn, (r = { blocks, calls }))
    return r
  }
  // everything the tool can reach, checked one by one (recursion included)
  const sync = (tool: IRFunc): boolean => {
    const seen = new Set<IRFunc>([tool])
    const queue = [tool]
    while (queue.length) {
      const r = scan(queue.pop()!)
      if (r.blocks) return false
      for (const c of r.calls) if (!seen.has(c)) seen.add(c), queue.push(c)
    }
    return true
  }
  program.toolFns.forEach((fn, i) => {
    if (fn && program.meta.tools[i] && sync(fn)) program.meta.tools[i].sync = true
  })
}
