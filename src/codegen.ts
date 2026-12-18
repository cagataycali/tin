// Code generator: typed IR -> a WebAssembly binary, byte by byte.
// No wabt, no binaryen, no LLVM: the whole backend is this file.

import { inlineByteAt, outlineEntryLoops } from './opt.ts'
import { HOST, hostWasmType, OOM_FLAG, OOM_MAGIC } from './host.ts'
import { resumable } from './resumable.ts'
import { isF64 } from './ir.ts'
import type { IR, IRFunc, Program, Type } from './ir.ts'

const I32 = 0x7f
const I64 = 0x7e
const F64 = 0x7c
const valType = (t: Type): number => (isF64(t) ? F64 : t.k === 'i64' ? I64 : I32)
const hasValue = (t: Type) => t.k !== 'void' && t.k !== 'never'

const OPS: Record<string, number[]> = {
  'i32.eqz': [0x45], 'i32.eq': [0x46], 'i32.ne': [0x47], 'i32.lt_s': [0x48], 'i32.lt_u': [0x49],
  'i32.gt_s': [0x4a], 'i32.gt_u': [0x4b], 'i32.le_s': [0x4c], 'i32.le_u': [0x4d], 'i32.ge_s': [0x4e], 'i32.ge_u': [0x4f],
  'f64.eq': [0x61], 'f64.ne': [0x62], 'f64.lt': [0x63], 'f64.gt': [0x64], 'f64.le': [0x65], 'f64.ge': [0x66],
  'i32.add': [0x6a], 'i32.sub': [0x6b], 'i32.mul': [0x6c], 'i32.div_s': [0x6d], 'i32.rem_s': [0x6f],
  'i32.and': [0x71], 'i32.or': [0x72], 'i32.xor': [0x73], 'i32.shl': [0x74], 'i32.shr_u': [0x76], 'i32.rotl': [0x77], 'i32.rotr': [0x78],
  'f64.abs': [0x99], 'f64.neg': [0x9a], 'f64.ceil': [0x9b], 'f64.floor': [0x9c], 'f64.trunc': [0x9d],
  'f64.nearest': [0x9e], 'f64.sqrt': [0x9f], 'f64.add': [0xa0], 'f64.sub': [0xa1], 'f64.mul': [0xa2],
  'f64.div': [0xa3], 'f64.min': [0xa4], 'f64.max': [0xa5],
  'i64.eqz': [0x50], 'i64.eq': [0x51], 'i64.ne': [0x52], 'i64.lt_s': [0x53], 'i64.gt_s': [0x55], 'i64.le_s': [0x57], 'i64.le_u': [0x58], 'i64.ge_s': [0x59],
  'i64.add': [0x7c], 'i64.sub': [0x7d], 'i64.mul': [0x7e], 'i64.div_s': [0x7f], 'i64.rem_s': [0x81], 'i64.and': [0x83], 'i64.or': [0x84], 'i64.xor': [0x85], 'i64.shl': [0x86], 'i64.shr_s': [0x87], 'i64.shr_u': [0x88], 'i64.rotl': [0x89], 'i64.rotr': [0x8a], 'i64.ctz': [0x7a], 'i64.extend_i32_u': [0xad], 'i64.reinterpret_f64': [0xbd], 'f64.reinterpret_i64': [0xbf], 'i32.shr_s': [0x75],
  'i64.extend_i32_s': [0xac], 'i32.wrap_i64': [0xa7], 'f64.convert_i64_s': [0xb9], 'i64.trunc_sat_f64_s': [0xfc, 0x06],
  'f64.convert_i32_s': [0xb7], 'i32.trunc_sat_f64_s': [0xfc, 0x02],
}

// ── binary encoding helpers ──────────────────────────────────────────────
export function uleb(n: number): number[] {
  const out: number[] = []
  n >>>= 0
  do {
    let b = n & 0x7f
    n >>>= 7
    if (n) b |= 0x80
    out.push(b)
  } while (n)
  return out
}
export function sleb64(n: bigint): number[] {
  const out: number[] = []
  for (;;) {
    const b = Number(n & 0x7fn)
    n >>= 7n
    if ((n === 0n && !(b & 0x40)) || (n === -1n && b & 0x40)) {
      out.push(b)
      return out
    }
    out.push(b | 0x80)
  }
}

export function sleb(n: number): number[] {
  const out: number[] = []
  n |= 0
  for (;;) {
    const b = n & 0x7f
    n >>= 7
    if ((n === 0 && !(b & 0x40)) || (n === -1 && b & 0x40)) {
      out.push(b)
      return out
    }
    out.push(b | 0x80)
  }
}
const f64 = (v: number) => Array.from(new Uint8Array(new Float64Array([v]).buffer))
const utf8 = (s: string) => Array.from(new TextEncoder().encode(s))
const name = (s: string) => {
  const b = utf8(s)
  return [...uleb(b.length), ...b]
}
const vec = (items: number[][]) => [...uleb(items.length), ...items.flat()]
const section = (id: number, body: number[]) => [id, ...uleb(body.length), ...body]

const DATA_START = 16
/** Global 1: which task the running code belongs to (0 is the program's main task). */
const TASK_GLOBAL = 1
/** Global 2, in programs that follow grants (src/grants.ts): the bits of the grants the running code is inside. */
const GRANTS_GLOBAL = 2
/** See poisonBody. */
const POISON = (globalThis as any).process?.env?.TIN_POISON === '1'
/** See SHARE in src/checker.ts: the allocator's second header word counts a live block's extra holders. */
const SHARE = (globalThis as any).process?.env?.TIN_SHARE !== '0'
const NUM_BUILTINS = 6 // $alloc, $invoke0..3, $free
/** Free-list heads, one per power-of-two size class; they sit at the start of the heap. */
const FREE_LISTS = 32 * 4

export function generate(prog: Program, options: { poison?: boolean; heapLimit?: number; outline?: boolean; dataStart?: number; tableStart?: number; resumable?: boolean; backtrace?: boolean } = {}): Uint8Array {
  // where Tin's function slots start in the table: above a WASI shim's own (src/wasi.ts then links one table)
  const tableStart = options.tableStart ?? 0
  // `tin build --target wasi` puts Tin's data above the WASI shim's stack and data (src/wasi.ts)
  const dataStart = options.dataStart ?? DATA_START
  const poison = options.poison || POISON
  // performance only (see src/opt.ts): s.byteAt(i) without a call, and long loops in main and tests get optimized code
  inlineByteAt(prog)
  if (options.outline ?? (globalThis as any).process?.env?.TIN_NO_OUTLINE !== '1') outlineEntryLoops(prog)
  // hosts without JSPI (WASI, native): tasks suspend by unwinding the stack into memory (src/resumable.ts)
  if (options.resumable) resumable(prog)
  // (without it: __as_cell() is 0, so a WASI shim runs main as is)
  else if (!prog.funcs.some((f) => f.exportName === '__as_cell'))
    prog.funcs.push({ name: '__as_cell', params: [], ret: { k: 'int' }, locals: [], body: { k: 'int', v: 0, t: { k: 'int' } }, exportName: '__as_cell', index: -1, slot: -1 })
  // what a WASI shim calls back (wasi-shim/src/agents.rs): stubs that trap when the program has no agent runtime
  const I: Type = { k: 'int' }
  for (const [n, arity] of [['__tin_agent_init', 5], ['__tin_agent_opts', 2], ['__tin_otel', 4], ['__raw_conv_drop', 1], ['__raw_conv_abandon', 3], ['__raw_sys_copy', 1], ['__raw_sys_drop', 1]] as const) {
    if (!prog.funcs.some((f) => f.exportName === n)) {
      const params = Array(arity).fill(I)
      prog.funcs.push({ name: n, params, ret: I, locals: [...params], body: { k: 'unreachable', t: { k: 'never' } }, exportName: n, index: -1, slot: -1 })
    }
  }
  // ── backtraces without JS (WASI, native): a shadow stack of frame ids that the shim prints on a panic,
  // in tin run's words (runtime.ts tinBacktrace). State blob: [depth][names addr][names len][ids × BT_MAX]
  const BT_MAX = 1024
  const btId = new Map<IRFunc, number>()
  let btState = -1
  const recTwin = new Map<IRFunc, IRFunc>(), recOrig = new Map<IRFunc, IRFunc>()
  const framePanics = new Map<IRFunc, Set<IRFunc>>()
  const lazyLeaf = new Set<IRFunc>()
  if (options.backtrace) {
    const entries: string[] = []
    const seen = new Map<string, number>()
    for (const f of prog.funcs) {
      const loop = /:loop\d+$/.test(f.name)
      let n = f.name.replace(/:loop\d+$/, '').replace(/\$ref$/, '')
      if (n.startsWith('__') || n.startsWith('$') || /^invoke\d+$/.test(n)) continue
      const lam = /^(.*)\$fn\d+$/.exec(n)
      if (lam) n = `a lambda in ${lam[1]}`
      const task = /^(.*)\$task\d+$/.exec(n)
      if (task) n = `a task spawned in ${task[1]}`
      const key = (loop ? 'L' : 'C') + n
      let id = seen.get(key)
      if (id === undefined) seen.set(key, (id = entries.push(key) - 1))
      btId.set(f, id)
    }
    const names = Array.from(new TextEncoder().encode(entries.join('\0')))
    prog.data.push({ bytes: names, relocs: [] } as any)
    prog.data.push({ bytes: new Array(12 + 4 * BT_MAX).fill(0), relocs: [] } as any)
    btState = prog.data.length - 1
    // A frame matters to a Tin panic (the shim's panic_text, reached through a host call); a native trap prints the frames
    // that were kept (the shim's trap_backtrace) and no more. So a function that can never be on the stack when a panic happens needs no frame: nothing it runs
    // calls a host, throws, catches, allocates (out of memory is a panic) or calls through the table, directly or through the functions it calls. Its
    // push and pop are skipped (the names table above is unchanged), which keeps every backtrace the same and lets
    // small helpers (sqrt, field getters, pure math) compile to plain code.
    const roots = new Set(['host', 'throw', 'catch', 'calli', 'alloc'])
    const callees = new Map<IRFunc, Set<IRFunc>>()
    const panics = new Set<IRFunc>()
    const scan = (ir: IR, f: IRFunc, out: Set<IRFunc>): boolean => {
      let hit = roots.has(ir.k)
      if (ir.k === 'call') out.add(ir.fn)
      for (const [key, v] of Object.entries(ir)) {
        if (key === 't' || key === 'fn' || key === 'params') continue
        if (Array.isArray(v)) { for (const x of v) if (x && typeof x === 'object' && typeof x.k === 'string' && 't' in x && scan(x, f, out)) hit = true }
        else if (v && typeof v === 'object' && typeof (v as IR).k === 'string' && 't' in v && scan(v as IR, f, out)) hit = true
      }
      return hit
    }
    for (const f of prog.funcs) {
      const out = new Set<IRFunc>()
      // a task can be rewound and re-entered (its own push/pop rules): always keep its frame
      if (!f.body || scan(f.body, f, out) || /\$task\d+$/.test(f.name)) panics.add(f)
      callees.set(f, out)
    }
    for (let changed = true; changed; ) {
      changed = false
      for (const f of prog.funcs) if (!panics.has(f) && [...(callees.get(f) ?? [])].some((g) => panics.has(g))) { panics.add(f); changed = true }
    }
    for (const f of [...btId.keys()]) if (!panics.has(f)) btId.delete(f)
    // Lazy frames for self-recursion. A function F with a frame whose recursion is DIRECT (F calls F; no catch, no
    // calli, no suspending host, not a task) gets a twin F$rec(params…, d): F's own frame is pushed as before, and
    // every self call goes to F$rec with the callee's depth d as an extra argument. F$rec touches no memory on entry
    // or return; only right before something that can panic (a host call, alloc, throw, or a call to a function
    // that can panic) it writes the frames it skipped — ids[depth..d] = F (below BT_MAX), depth = d + 1 — so the
    // shim prints the very same backtrace. Why that is exact: whenever F$rec runs, ids[d0+1 .. depth-1] all hold F
    // (depth only drops by such a write to d + 1 or by a callee popping to its own entry, and whatever a callee left
    // above that is overwritten by the next write); F puts depth back to d0 + 1 after each self call.
    const ok = (ir: IR, f: IRFunc): [boolean, boolean] => {
      let fine = true, self = false
      const walk = (x: IR) => {
        if (x.k === 'catch' || x.k === 'calli' || (x.k === 'host' && HOST[x.name].suspends)) fine = false
        if (x.k === 'call' && x.fn === f) self = true
        for (const [key, v] of Object.entries(x)) {
          if (key === 't' || key === 'fn' || key === 'params') continue
          if (Array.isArray(v)) { for (const y of v) if (y && typeof y === 'object' && typeof y.k === 'string' && 't' in y) walk(y) }
          else if (v && typeof v === 'object' && typeof (v as IR).k === 'string' && 't' in v) walk(v as IR)
        }
      }
      walk(ir)
      return [fine, self]
    }
    for (const f of [...btId.keys()]) {
      if (!f.body || /\$task\d+$/.test(f.name)) continue
      const [fine, self] = ok(f.body, f)
      if (!fine || !self) continue
      const P = f.params.length
      const twin: IRFunc = { name: `${f.name}$rec`, params: [...f.params, { k: 'int' } as Type], ret: f.ret, locals: [...f.locals.slice(0, P), { k: 'int' } as Type, ...f.locals.slice(P)], body: f.body, index: -1, slot: -1 }
      recTwin.set(f, twin)
      recOrig.set(twin, f)
      framePanics.set(f, panics)
    }
    for (const t of recOrig.keys()) prog.funcs.push(t)
    // Lazy leaf frames. A function F with a frame whose ONLY ways to panic are calls that never return (a panic
    // helper: __oob_at, __overflow_at, panic(…) — a callee whose body has type never, or the host panic itself),
    // whose arguments touch nothing (no host, alloc, throw, catch, calli, no call that can panic), pushes its frame
    // right before such a call instead of on entry, and never pops (nothing returns from there). Exact: up to that
    // point F ran only frameless code, so depth is still F's entry depth, and the push writes the very ids/depth the
    // eager entry push would have; a normal return leaves depth where the eager pop would. Hot leaves (a(i, j) in
    // spectral, small checked math) then touch no memory on entry or return.
    const isPanicSite = (x: IR) => (x.k === 'call' && x.fn.body?.t.k === 'never') || (x.k === 'host' && x.name === 'panic')
    for (const f of [...btId.keys()]) {
      if (!f.body || /\$task\d+$/.test(f.name) || recTwin.has(f)) continue
      let fine = true
      const bad = (x: IR) => roots.has(x.k) || (x.k === 'call' && panics.has(x.fn))
      const walk = (x: IR, inSite: boolean) => {
        if (!fine) return
        const site = isPanicSite(x)
        if (site ? inSite : bad(x)) { fine = false; return }
        for (const [key, v] of Object.entries(x)) {
          if (key === 't' || key === 'fn' || key === 'params') continue
          if (Array.isArray(v)) { for (const y of v) if (y && typeof y === 'object' && typeof y.k === 'string' && 't' in y) walk(y, inSite || site) }
          else if (v && typeof v === 'object' && typeof (v as IR).k === 'string' && 't' in v) walk(v as IR, inSite || site)
        }
      }
      walk(f.body, false)
      if (fine) lazyLeaf.add(f)
    }
  }
  // the cell of the running __catch count (src/checker.ts catchCell) that a WASI shim reads; 0 = never caught
  if (!prog.funcs.some((f) => f.exportName === '__tin_catch_cell'))
    prog.funcs.push({ name: '__tin_catch_cell', params: [], ret: { k: 'int' }, locals: [], body: { k: 'int', v: 0, t: { k: 'int' } }, exportName: '__tin_catch_cell', index: -1, slot: -1 })
  if (!prog.funcs.some((f) => f.exportName === '__tin_bt'))
    prog.funcs.push({ name: '__tin_bt', params: [], ret: { k: 'int' }, locals: [], body: btState >= 0 ? { k: 'data', id: btState, t: { k: 'int' } } : { k: 'int', v: 0, t: { k: 'int' } }, exportName: '__tin_bt', index: -1, slot: -1 })

  // ── types ────────────────────────────────────────────────────────────
  const typeKeys = new Map<string, number>()
  const typeDefs: number[][] = []
  const typeIndex = (params: number[], ret: number | null): number => {
    const key = params.join(',') + '>' + (ret ?? '')
    let idx = typeKeys.get(key)
    if (idx === undefined) {
      idx = typeDefs.length
      typeKeys.set(key, idx)
      typeDefs.push([0x60, ...vec(params.map((p) => [p])), ...(ret === null ? [0] : [1, ret])])
    }
    return idx
  }
  const sigOf = (params: Type[], ret: Type) => typeIndex(params.map(valType), hasValue(ret) ? valType(ret) : null)

  // ── function index space: imports, builtins, then program functions ──
  const hosts = [...prog.hosts].filter((h) => !HOST[h].inline).sort()
  const grantsBits = prog.hosts.has('grants_get') || prog.hosts.has('grants_set')
  const hostIndex = new Map(hosts.map((h, i) => [h, i] as [string, number]))
  const allocIdx = hosts.length
  const invokeIdx = (n: number) => hosts.length + 1 + n
  const freeIdx = hosts.length + 5
  prog.funcs.forEach((f, i) => (f.index = hosts.length + NUM_BUILTINS + i))

  // ── table slots for functions used as values ─────────────────────────
  const table: IRFunc[] = []
  const slotOf = (fn: IRFunc): number => {
    if (fn.slot < 0) {
      fn.slot = tableStart + table.length
      table.push(fn)
    }
    return fn.slot
  }

  // ── static data layout ───────────────────────────────────────────────
  const addrs: number[] = []
  let dataEnd = dataStart
  for (const blob of prog.data) {
    addrs.push(dataEnd)
    dataEnd = (dataEnd + blob.bytes.length + 7) & ~7
  }
  const heapStart = (dataEnd + 15) & ~7
  if (btState >= 0) {
    const st = prog.data[btState].bytes, names = prog.data[btState - 1]
    const put = (off: number, v: number) => { for (let k = 0; k < 4; k++) st[off + k] = (v >>> (8 * k)) & 255 }
    put(4, addrs[btState - 1])
    put(8, names.bytes.length)
  }
  const btAddr = btState >= 0 ? addrs[btState] : 0
  // The depth on entry is kept in a local d (the function's first extra local): one load on entry, and a
  // return puts d back (no load, no add; no value on the stack is touched). A rewound task re-enters, so it
  // pushes again.
  //   d = depth; if d < BT_MAX { ids[d] = id }; depth = d + 1      ...      return: depth = d
  const btPush = (id: number, d: number) => [
    0x41, ...sleb(btAddr), 0x28, 2, 0, 0x21, ...uleb(d),
    0x20, ...uleb(d), 0x41, ...sleb(BT_MAX), 0x49, 0x04, 0x40,
    0x20, ...uleb(d), 0x41, 4, 0x6c, 0x41, ...sleb(btAddr), 0x6a, 0x41, ...sleb(id), 0x36, 2, ...uleb(12),
    0x0b,
    0x41, ...sleb(btAddr), 0x20, ...uleb(d), 0x41, 1, 0x6a, 0x36, 2, 0,
  ]
  const btPop = (d: number) => [0x41, ...sleb(btAddr), 0x20, ...uleb(d), 0x36, 2, 0]

  // ── function bodies ──────────────────────────────────────────────────
  const bodies: number[][] = []
  /** a throw or a catch: the module declares tag 0, (param i32), the message of a Tin panic */
  let usesTag = false
  for (const fn of prog.funcs) {
    const code: number[] = []
    let depth = 0
    /** the depth of the resumable lowering's exit block (one per function at most) */
    let exitAt = -1
    const loops: { brk: number; cont: number }[] = []
    let taskSave = -1
    const blockType = (t: Type) => (hasValue(t) ? valType(t) : 0x40)
    const bt = btId.get(fn)
    const btLocal = fn.locals.length
    const lazy = lazyLeaf.has(fn)
    if (bt !== undefined && !lazy) code.push(...btPush(bt, btLocal))
    // lazy self-recursion frames (see recTwin): self = the function whose calls go to the twin
    const orig = recOrig.get(fn)
    const self = orig ?? (recTwin.has(fn) ? fn : undefined)
    const twinOf = self ? recTwin.get(self)! : undefined
    const P = orig ? orig.params.length : -1
    const loc = (id: number) => (orig && id >= P ? id + 1 : id)
    const kLocal = fn.locals.length
    const canPanic = orig ? framePanics.get(orig)! : undefined
    const sync = () => {
      if (!orig) return
      const id = btId.get(orig)!
      code.push(0x41, ...sleb(btAddr), 0x28, 2, 0, 0x21, ...uleb(kLocal))
      code.push(0x02, 0x40, 0x03, 0x40)
      code.push(0x20, ...uleb(kLocal), 0x20, ...uleb(P), 0x4b, 0x0d, 1)
      code.push(0x20, ...uleb(kLocal), 0x41, ...sleb(BT_MAX), 0x4f, 0x0d, 1)
      code.push(0x20, ...uleb(kLocal), 0x41, 4, 0x6c, 0x41, ...sleb(btAddr), 0x6a, 0x41, ...sleb(id), 0x36, 2, ...uleb(12))
      code.push(0x20, ...uleb(kLocal), 0x41, 1, 0x6a, 0x21, ...uleb(kLocal), 0x0c, 0)
      code.push(0x0b, 0x0b)
      code.push(0x41, ...sleb(btAddr), 0x20, ...uleb(P), 0x41, 1, 0x6a, 0x36, 2, 0)
    }

    const emit = (ir: IR): void => {
      switch (ir.k) {
        case 'int':
          if (ir.t.k === 'i64') code.push(0x42, ...sleb64(ir.big ?? BigInt(ir.v)))
          else code.push(0x41, ...sleb(ir.v))
          break
        case 'float':
          code.push(0x44, ...f64(ir.v))
          break
        case 'local':
          code.push(0x20, ...uleb(loc(ir.id)))
          break
        case 'set':
          emit(ir.v)
          code.push(0x21, ...uleb(loc(ir.id)))
          break
        case 'bin':
          emit(ir.l)
          emit(ir.r)
          code.push(...OPS[ir.op])
          break
        case 'un':
          emit(ir.e)
          code.push(...OPS[ir.op])
          break
        case 'call':
          ir.args.forEach(emit)
          if (twinOf && ir.fn === self) {
            // the callee's depth: one below this frame
            code.push(0x20, ...uleb(orig ? P : btLocal), 0x41, 1, 0x6a, 0x10, ...uleb(twinOf.index))
            // F itself: the twins may have left depth higher; this frame's callees push at d0 + 1
            if (!orig) code.push(0x41, ...sleb(btAddr), 0x20, ...uleb(btLocal), 0x41, 1, 0x6a, 0x36, 2, 0)
            break
          }
          if (canPanic?.has(ir.fn)) sync()
          if (lazy && ir.fn.body?.t.k === 'never') code.push(...btPush(bt!, btLocal))
          code.push(0x10, ...uleb(ir.fn.index))
          break
        case 'calli':
          ir.args.forEach(emit)
          emit(ir.callee)
          code.push(0x11, ...uleb(sigOf(ir.params, ir.t)), 0)
          break
        case 'host':
          ir.args.forEach(emit)
          if (ir.name === 'grants_get') {
            code.push(0x23, GRANTS_GLOBAL)
            break
          }
          if (ir.name === 'grants_set') {
            code.push(0x24, GRANTS_GLOBAL)
            break
          }
          sync()
          if (lazy && ir.name === 'panic') code.push(...btPush(bt!, btLocal))
          if (HOST[ir.name].suspends) {
            // Other tasks run while this one is suspended and change the
            // current-task global, so keep our value on this stack and put it
            // back the moment we resume.
            if (taskSave < 0) taskSave = fn.locals.length + (bt !== undefined ? 1 : 0)
            code.push(0x23, TASK_GLOBAL, 0x21, ...uleb(taskSave))
            code.push(0x10, ...uleb(hostIndex.get(ir.name)!))
            code.push(0x20, ...uleb(taskSave), 0x24, TASK_GLOBAL)
          } else code.push(0x10, ...uleb(hostIndex.get(ir.name)!))
          break
        case 'if':
          emit(ir.c)
          code.push(0x04, blockType(ir.t))
          depth++
          emit(ir.a)
          if (ir.b) {
            code.push(0x05)
            emit(ir.b)
          }
          depth--
          code.push(0x0b)
          if (ir.t.k === 'never') code.push(0x00)
          break
        case 'seq':
          ir.items.forEach(emit)
          break
        case 'loop': {
          code.push(0x02, 0x40) // block: break target
          depth++
          const brk = depth
          code.push(0x03, 0x40) // loop
          depth++
          if (ir.cond) {
            emit(ir.cond)
            code.push(0x45, 0x0d, ...uleb(depth - brk))
          }
          code.push(0x02, 0x40) // block: continue target
          depth++
          loops.push({ brk, cont: depth })
          emit(ir.body)
          loops.pop()
          depth--
          code.push(0x0b)
          if (ir.step) emit(ir.step)
          code.push(0x0c, 0) // jump back to the loop head
          depth--
          code.push(0x0b)
          depth--
          code.push(0x0b)
          break
        }
        case 'exitblock':
          code.push(0x02, 0x40)
          depth++
          exitAt = depth
          emit(ir.body)
          depth--
          code.push(0x0b)
          break
        case 'exit':
          code.push(0x0c, ...uleb(depth - exitAt))
          break
        case 'break':
          code.push(0x0c, ...uleb(depth - loops[loops.length - 1].brk))
          break
        case 'continue':
          code.push(0x0c, ...uleb(depth - loops[loops.length - 1].cont))
          break
        case 'return':
          if (ir.v) emit(ir.v)
          if (bt !== undefined && !lazy) code.push(...btPop(btLocal))
          code.push(0x0f)
          break
        case 'load':
          emit(ir.p)
          if (ir.w === 'u8') code.push(0x2d, 0, ...uleb(ir.off))
          else if (ir.w === 'f64') code.push(0x2b, 2, ...uleb(ir.off))
          else if (ir.w === 'i64') code.push(0x29, 2, ...uleb(ir.off))
          else code.push(0x28, 2, ...uleb(ir.off))
          break
        case 'store':
          emit(ir.p)
          emit(ir.v)
          if (ir.w === 'u8') code.push(0x3a, 0, ...uleb(ir.off))
          else if (ir.w === 'f64') code.push(0x39, 2, ...uleb(ir.off))
          else if (ir.w === 'i64') code.push(0x37, 2, ...uleb(ir.off))
          else code.push(0x36, 2, ...uleb(ir.off))
          break
        case 'data':
          code.push(0x41, ...sleb(addrs[ir.id]))
          break
        case 'fnref':
          code.push(0x41, ...sleb(slotOf(ir.fn)))
          break
        case 'drop':
          emit(ir.e)
          code.push(0x1a)
          break
        case 'alloc':
          emit(ir.size)
          sync()
          code.push(0x10, ...uleb(allocIdx))
          break
        case 'free':
          emit(ir.p)
          code.push(0x10, ...uleb(freeIdx))
          break
        case 'copy':
          emit(ir.d)
          emit(ir.s)
          emit(ir.n)
          code.push(0xfc, 0x0a, 0, 0)
          break
        case 'unreachable':
          code.push(0x00)
          break
        case 'heapbase':
          code.push(0x41, ...sleb(heapStart + FREE_LISTS + 8))
          break
        case 'throw':
          emit(ir.v)
          sync()
          code.push(0x08, 0)
          usesTag = true
          break
        case 'catch': {
          // cell += 1; [save = bt depth]
          //   block (result i32) { block (result i32) { try_table (catch tag0 → 0) { call } i32.const 0; br 1 } }
          // [bt depth = save]; cell -= 1      — 0, or the message the throw carried
          usesTag = true
          const bump = (d: number) => {
            emit(ir.cell)
            emit(ir.cell)
            code.push(0x28, 2, 0, 0x41, ...sleb(d), 0x6a, 0x36, 2, 0)
          }
          bump(1)
          if (bt !== undefined) code.push(0x41, ...sleb(btAddr), 0x28, 2, 0, 0x21, ...uleb(ir.save))
          code.push(0x02, I32, 0x02, I32, 0x1f, 0x40, 1, 0x00, 0, 0)
          depth += 3
          emit(ir.call)
          if (hasValue(ir.call.t)) code.push(0x1a)
          depth -= 3
          code.push(0x0b, 0x41, 0, 0x0c, 1, 0x0b, 0x0b)
          if (bt !== undefined) code.push(0x41, ...sleb(btAddr), 0x20, ...uleb(ir.save), 0x36, 2, 0)
          bump(-1)
          break
        }
      }
    }

    if (!fn.body) throw new Error(`internal: function ${fn.name} has no body`)
    emit(fn.body)
    if (fn.body.t.k === 'never' && hasValue(fn.ret)) code.push(0x00)
    else if (bt !== undefined && !lazy) code.push(...btPop(btLocal))
    code.push(0x0b)

    // locals (beyond the parameters), run-length encoded
    const extra = fn.locals.slice(fn.params.length).map(valType)
    if (bt !== undefined) extra.push(I32)
    if (orig) extra.push(I32) // kLocal of sync()
    if (taskSave >= 0) extra.push(I32)
    const groups: number[][] = []
    for (let i = 0; i < extra.length; ) {
      let j = i
      while (j < extra.length && extra[j] === extra[i]) j++
      groups.push([...uleb(j - i), extra[i]])
      i = j
    }
    const body = [...vec(groups), ...code]
    bodies.push([...uleb(body.length), ...body])
  }

  // ── builtin: allocator ───────────────────────────────────────────────
  // Power-of-two size classes with a free list each. Every block has an 8-byte
  // header (its class; then the next-free link while it is free), so `free`
  // needs only the pointer. Reused blocks are zeroed. New blocks come from a
  // bump pointer that grows memory; when memory can't grow, alloc records
  // OOM_MAGIC and traps, and the runtime reports "out of memory".
  //   fn alloc(n) {
  //     c = max(4, 32 - clz(n + 7)); if c > 30 { oom }; size = 1 << c
  //     if (p = lists[c]) { lists[c] = p.next; fill(p + 8, 0, size - 8); return p + 8 }
  //     p = heap; heap += size (oom on wrap); grow memory if needed; p.class = c; p + 8
  //   }
  const flBase = () => [0x41, ...sleb(heapStart)] // i32.const lists
  const slot = () => [...flBase(), 0x20, 1, 0x41, 2, 0x74, 0x6a] // lists + c*4
  const oom = [0x41, OOM_FLAG, 0x41, ...sleb(OOM_MAGIC), 0x36, 2, 0, 0x00]
  const allocBody = () => [
    1, 3, I32, // locals: c, size, p
    0x41, 32, 0x20, 0, 0x41, 7, 0x6a, 0x67, 0x6b, 0x21, 1, // c = 32 - clz(n + 7)
    0x20, 1, 0x41, 4, 0x49, 0x04, 0x40, 0x41, 4, 0x21, 1, 0x0b, // c = max(c, 4)
    0x20, 1, 0x41, 30, 0x4b, 0x04, 0x40, ...oom, 0x0b, // too big: oom
    0x41, 1, 0x20, 1, 0x74, 0x21, 2, // size = 1 << c
    ...slot(), 0x28, 2, 0, 0x22, 3, // p = lists[c]
    0x04, 0x40,
    ...slot(), 0x20, 3, 0x28, 2, 4, 0x36, 2, 0, // lists[c] = p.next
    ...(SHARE ? [0x20, 3, 0x41, 0, 0x36, 2, 4] : []), // no extra holders
    // zero the payload: small blocks with i64 stores (memory.fill is a slow call for a few bytes)
    0x20, 2, 0x41, ...sleb(128), 0x4d, 0x04, 0x40, // size <= 128
    0x20, 3, 0x41, 8, 0x6a, 0x21, 1, // c = p + 8 (c is free here)
    0x03, 0x40, 0x20, 1, 0x42, 0, 0x37, 3, 0, 0x20, 1, 0x41, 8, 0x6a, 0x22, 1, 0x20, 3, 0x20, 2, 0x6a, 0x49, 0x0d, 0, 0x0b, // do { *c = 0; c += 8 } while c < p + size
    0x05,
    0x20, 3, 0x41, 8, 0x6a, 0x41, 0, 0x20, 2, 0x41, 8, 0x6b, 0xfc, 0x0b, 0, // memory.fill
    0x0b,
    0x20, 3, 0x41, 8, 0x6a, 0x0f, // return p + 8
    0x0b,
    0x23, 0, 0x21, 3, // p = heap
    0x23, 0, 0x20, 2, 0x6a, 0x24, 0, // heap += size
    0x23, 0, 0x20, 3, 0x49, 0x04, 0x40, ...oom, 0x0b, // wrapped past 4 GiB: oom
    // a heap limit (agent-written code): past it is out of memory too
    ...(options.heapLimit ? [0x23, 0, 0x41, ...sleb(options.heapLimit), 0x4b, 0x04, 0x40, ...oom, 0x0b] : []),
    0x23, 0, 0x3f, 0, 0x41, 16, 0x74, 0x4b, // heap > memory.size << 16
    0x04, 0x40,
    0x23, 0, 0x3f, 0, 0x41, 16, 0x74, 0x6b, 0x41, 16, 0x76, 0x41, 16, 0x6a, // pages needed, plus 1 MiB of slack
    0x40, 0, 0x41, ...sleb(-1), 0x46,
    0x04, 0x40, ...oom, 0x0b,
    0x0b,
    0x20, 3, 0x20, 1, 0x36, 2, 0, // p.class = c
    ...(SHARE ? [0x20, 3, 0x41, 0, 0x36, 2, 4] : []),
    0x20, 3, 0x41, 8, 0x6a,
    0x0b,
  ]
  // fn free(q) { if q == 0 return; b = q - 8; b.next = lists[b.class]; lists[b.class] = b }
  // TIN_POISON=1 (a debugging aid for the compiler's own frees): a freed block is filled
  // with 0xAB and never reused, and freeing it twice traps. A use after free then reads
  // garbage and fails loudly instead of silently reading a recycled block.
  // a block with extra holders: one fewer, and it stays. A count of all ones is never taken from (the checker's
  // share functions never count past it): that block is kept for good
  const release = SHARE ? [0x20, 0, 0x28, 2, 4, 0x04, 0x40, 0x20, 0, 0x28, 2, 4, 0x41, 0x7f, 0x47, 0x04, 0x40, 0x20, 0, 0x20, 0, 0x28, 2, 4, 0x41, 1, 0x6b, 0x36, 2, 4, 0x0b, 0x0f, 0x0b] : []
  const poisonBody = [
    0,
    0x20, 0, 0x41, ...sleb(heapStart + FREE_LISTS + 8), 0x49, 0x04, 0x40, 0x0f, 0x0b,
    0x20, 0, 0x41, 8, 0x6b, 0x21, 0, // b = q - 8
    0x20, 0, 0x28, 2, 0, 0x41, 0x3f, 0x46, 0x04, 0x40, 0x00, 0x0b, // class 63 = already freed: trap
    ...release,
    0x20, 0, 0x41, 8, 0x6a, 0x41, ...sleb(0xab), 0x41, 1, 0x20, 0, 0x28, 2, 0, 0x74, 0x41, 8, 0x6b, 0xfc, 0x0b, 0, // fill
    0x20, 0, 0x41, 0x3f, 0x36, 2, 0, // mark freed
    0x0b,
  ]
  // static data (string literals) lives below the heap: freeing it is a no-op
  const freeBody = poison ? poisonBody : [
    0,
    0x20, 0, 0x41, ...sleb(heapStart + FREE_LISTS + 8), 0x49, 0x04, 0x40, 0x0f, 0x0b,
    0x20, 0, 0x41, 8, 0x6b, 0x21, 0,
    ...release,
    0x20, 0, ...flBase(), 0x20, 0, 0x28, 2, 0, 0x41, 2, 0x74, 0x6a, 0x28, 2, 0, 0x36, 2, 4,
    ...flBase(), 0x20, 0, 0x28, 2, 0, 0x41, 2, 0x74, 0x6a, 0x20, 0, 0x36, 2, 0,
    0x0b,
  ]
  // builtin: invokeN(closure, a1..aN) calls a closure from the host
  const invokeBody = (n: number) => {
    const code: number[] = [0]
    for (let i = 0; i <= n; i++) code.push(0x20, i)
    code.push(0x20, 0, 0x28, 2, 0, 0x11, ...uleb(typeIndex(Array(n + 1).fill(I32), null)), 0, 0x0b)
    return code
  }
  const builtinBodies = [allocBody(), invokeBody(0), invokeBody(1), invokeBody(2), invokeBody(3), freeBody].map((b) => [...uleb(b.length), ...b])
  const builtinTypes = [typeIndex([I32], I32), ...[0, 1, 2, 3].map((n) => typeIndex(Array(n + 1).fill(I32), null)), typeIndex([I32], null)]

  // ── data segment (after bodies, so every table slot is known) ────────
  const dataBytes = new Uint8Array(dataEnd - dataStart)
  prog.data.forEach((blob, i) => {
    const at = addrs[i] - dataStart
    dataBytes.set(blob.bytes, at)
    for (const r of blob.relocs) new DataView(dataBytes.buffer).setInt32(at + r.off, slotOf(r.fn), true)
  })
  // relocations may add table slots for wrappers that nothing else references

  // ── sections ─────────────────────────────────────────────────────────
  const funcTypes = prog.funcs.map((f) => sigOf(f.params, f.ret))
  const importEntries = hosts.map((h) => {
    const sig = HOST[h]
    const params = sig.params.map((p) => (hostWasmType(p) === 'f64' ? F64 : I32))
    const ret = hostWasmType(sig.ret)
    return [...name('tin'), ...name(h), 0x00, ...uleb(typeIndex(params, ret === null ? null : ret === 'f64' ? F64 : I32))]
  })
  const pages = Math.ceil((heapStart + FREE_LISTS + 1) / 65536) + 1
  const exports: number[][] = [
    [...name('memory'), 0x02, 0],
    [...name('__task'), 0x03, TASK_GLOBAL],
    ...(grantsBits ? [[...name('__grants'), 0x03, GRANTS_GLOBAL]] : []),
    [...name('__alloc'), 0x00, ...uleb(allocIdx)],
    // a host that keeps a Tin value (wasi-shim/src/agents.rs: an agent's state) frees the one it replaces
    [...name('__free'), 0x00, ...uleb(freeIdx)],
    ...[0, 1, 2, 3].map((n) => [...name('__invoke' + n), 0x00, ...uleb(invokeIdx(n))]),
    ...prog.funcs.filter((f) => f.exportName).map((f) => [...name(f.exportName!), 0x00, ...uleb(f.index)]),
  ]
  const fnNames: number[][] = [
    ...hosts.map((h, i) => [...uleb(i), ...name('host.' + h)]),
    [...uleb(allocIdx), ...name('alloc')],
    ...[0, 1, 2, 3].map((n) => [...uleb(invokeIdx(n)), ...name('invoke' + n)]),
    [...uleb(freeIdx), ...name('free')],
    ...prog.funcs.map((f) => [...uleb(f.index), ...name(f.name)]),
  ]
  const nameSection = [...name('name'), 1, ...uleb(vec(fnNames).length), ...vec(fnNames)]
  const metaSection = [...name('tin.meta'), ...utf8(JSON.stringify(prog.meta))]

  const tagType = usesTag ? typeIndex([I32], null) : -1
  const out = [
    0x00, 0x61, 0x73, 0x6d, 0x01, 0x00, 0x00, 0x00,
    ...section(1, vec(typeDefs)),
    ...section(2, vec(importEntries)),
    ...section(3, vec([...builtinTypes, ...funcTypes].map((t) => uleb(t)))),
    ...section(4, vec([[0x70, 0x00, ...uleb(Math.max(tableStart + table.length, 1))]])),
    ...section(5, vec([[0x00, ...uleb(pages)]])),
    ...(usesTag ? section(13, vec([[0x00, ...uleb(tagType)]])) : []),
    ...section(6, vec([[I32, 0x01, 0x41, ...sleb(heapStart + FREE_LISTS), 0x0b], [I32, 0x01, 0x41, 0, 0x0b], ...(grantsBits ? [[I32, 0x01, 0x41, 0, 0x0b]] : [])])),
    ...section(7, vec(exports)),
    ...(table.length ? section(9, vec([[0x00, 0x41, ...sleb(tableStart), 0x0b, ...vec(table.map((f) => uleb(f.index)))]])) : []),
    ...section(10, vec([...builtinBodies, ...bodies])),
    ...(dataBytes.length ? section(11, vec([[0x00, 0x41, ...sleb(dataStart), 0x0b, ...uleb(dataBytes.length), ...dataBytes]])) : []),
    ...section(0, nameSection),
    ...section(0, metaSection),
  ]
  return new Uint8Array(out)
}
