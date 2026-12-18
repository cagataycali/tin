// Performance-only IR passes, run by the code generator. None of them changes what a
// program prints, panics with, or allocates as far as the program can observe.
//
// outlineEntryLoops: the engines that run Tin (V8 in Node and Chrome) compile every wasm
// function first with a quick baseline compiler and re-compile hot functions with the
// optimizing one, but a frame that is already running stays in baseline code: there is no
// on-stack replacement for wasm. `main` and `test` blocks are called once, so a long loop
// written directly in them would run in baseline code to the end (about 2x slower on the
// sieve benchmark). This pass moves each outermost loop of an entry function into its own
// function that runs up to CHUNK iterations per call and is called again until the loop is
// done. After a few calls the engine optimizes that function, and the rest of the loop runs
// in optimized code. The loop's locals travel through a small frame in linear memory.
//
// inlineByteAt: `s.byteAt(i)` was a call for every byte a string scan reads (the standard library's JSON, regex and
// text functions, the agent runtime of native builds, the self-hosted compiler, programs' own loops), and neither V8
// nor the C compiler of a native build inlined it. With s a local and i a local or a constant, the call becomes its
// check and its load in place: `if i <u s.len { load8(s + 4 + i) } else { s.byteAt(i) }`. Out of range the call
// still runs and panics as it did, with the same message and backtrace.

import type { IR, IRFunc, Program, Type } from './ir.ts'
import { BOOL, INT, VOID, widthOf } from './ir.ts'

/** Loop iterations per call of an outlined loop. */
export const CHUNK = 1 << 14

const isIR = (v: unknown): v is IR => !!v && typeof v === 'object' && typeof (v as any).k === 'string' && 't' in (v as any)
/** IR children of a node (never its type, its callee function or its parameter types). */
function children(ir: IR): IR[] {
  const out: IR[] = []
  for (const [key, v] of Object.entries(ir)) {
    if (key === 't' || key === 'fn' || key === 'params') continue
    if (Array.isArray(v)) for (const x of v) if (isIR(x)) out.push(x)
    if (isIR(v)) out.push(v)
  }
  return out
}

/** A copy of `ir` with every local id passed through `map`. */
function remap(ir: IR, map: (id: number) => number): IR {
  const copy: any = { ...ir }
  for (const [key, v] of Object.entries(ir)) {
    if (key === 't' || key === 'fn' || key === 'params') continue
    if (Array.isArray(v)) copy[key] = v.map((x) => (isIR(x) ? remap(x, map) : x))
    else if (isIR(v)) copy[key] = remap(v, map)
  }
  if (ir.k === 'local' || ir.k === 'set') copy.id = map(ir.id)
  return copy
}

function walk(ir: IR, visit: (n: IR) => void) {
  visit(ir)
  for (const c of children(ir)) walk(c, visit)
}

const int = (v: number): IR => ({ k: 'int', v, t: INT })
const local = (id: number, t: Type): IR => ({ k: 'local', id, t })
const set = (id: number, v: IR): IR => ({ k: 'set', id, v, t: VOID })
const seq = (items: IR[], t: Type = VOID): IR => ({ k: 'seq', items, t })

/** Read twice with the same result and no effect: a local, a constant, a string literal, a field of one of those. */
const cheap = (x: IR, depth = 0): boolean => x.k === 'local' || x.k === 'int' || x.k === 'data' || (x.k === 'load' && depth < 2 && cheap(x.p, depth + 1))

/**
 * The pass above. The string must be cheap (read twice); an index that is not is computed once, into a local the
 * function gets for it (one, the first time it needs one).
 */
export function inlineByteAt(prog: Program): void {
  const byteAt = prog.funcs.find((f) => f.name === 'string.byteAt')
  if (!byteAt) return
  // the calls left for an index out of range: never checked again
  const kept = new WeakSet<IR>()
  for (const f of prog.funcs) {
    if (!f.body || f === byteAt) continue
    let tmp = -1
    // (a node reached twice is rewritten once)
    const done = new Map<IR, IR>()
    const visit = (ir: IR): IR => {
      const seen = done.get(ir)
      if (seen) return seen
      const out = rewrite(ir)
      done.set(ir, out)
      return out
    }
    const rewrite = (ir: IR): IR => {
      const node: any = ir
      for (const [key, v] of Object.entries(ir)) {
        if (key === 't' || key === 'fn' || key === 'params') continue
        if (Array.isArray(v)) node[key] = v.map((x) => (isIR(x) ? visit(x) : x))
        else if (isIR(v)) node[key] = visit(v)
      }
      if (ir.k !== 'call' || ir.fn !== byteAt || ir.args.length !== 2 || !cheap(ir.args[0]) || kept.has(ir)) return ir
      kept.add(ir)
      const s = ir.args[0]
      let i = ir.args[1]
      let first: IR | undefined
      if (!cheap(i)) {
        if (tmp < 0) tmp = f.locals.push(INT) - 1
        first = set(tmp, i)
        i = local(tmp, INT)
        ir.args = [s, i]
      }
      // (each use its own copy of s and i)
      const copy = (x: IR) => remap(x, (id) => id)
      const len: IR = { k: 'load', p: copy(s), off: 0, w: 'i32', t: INT }
      const byte: IR = { k: 'load', p: { k: 'bin', op: 'i32.add', l: copy(s), r: copy(i), t: INT }, off: 4, w: 'u8', t: INT }
      const checked: IR = { k: 'if', c: { k: 'bin', op: 'i32.lt_u', l: copy(i), r: len, t: BOOL }, a: byte, b: ir, t: INT }
      return first ? seq([first, checked], INT) : checked
    }
    f.body = visit(f.body)
  }
}

function outlineLoop(prog: Program, owner: IRFunc, loop: Extract<IR, { k: 'loop' }>, n: number): IR | undefined {
  // a `return` inside would have to leave the caller too; such loops stay where they are
  let returns = false
  const used = new Set<number>()
  const written = new Set<number>()
  walk(loop, (x) => {
    // (and a catch keeps a local of its own the outlined copy would not have: those loops stay too)
    if (x.k === 'return' || x.k === 'catch') returns = true
    if (x.k === 'local') used.add(x.id)
    if (x.k === 'set') {
      used.add(x.id)
      written.add(x.id)
    }
  })
  if (returns) return undefined
  const shared = [...used].sort((a, b) => a - b)
  const offsets = new Map<number, number>()
  let size = 0
  for (const id of shared) {
    offsets.set(id, size)
    size += 8 // every slot is 8-aligned, so i64 and f64 values are too
  }
  const typeOf = (id: number) => owner.locals[id]
  const load = (frame: IR, id: number): IR => ({ k: 'load', p: frame, off: offsets.get(id)!, w: widthOf(typeOf(id)), t: typeOf(id) })
  const store = (frame: IR, id: number, v: IR): IR => ({ k: 'store', p: frame, off: offsets.get(id)!, v, w: widthOf(typeOf(id)), t: VOID })

  // the outlined function: locals are (frame, ...shared, counter, code)
  const inner = new Map(shared.map((id, i) => [id, i + 1] as [number, number]))
  const fn: IRFunc = {
    name: `${owner.name}:loop${n}`,
    params: [INT],
    ret: INT,
    locals: [INT, ...shared.map(typeOf), INT, INT],
    body: null,
    index: -1,
    slot: -1,
  }
  const frame = local(0, INT)
  const counter = shared.length + 1
  const code = shared.length + 2
  const mapped = remap(loop, (id) => inner.get(id)!) as Extract<IR, { k: 'loop' }>
  const brk: IR = { k: 'break', t: VOID }
  const head: IR[] = [
    // every CHUNK passes, hand control back with code 1 so the caller calls again
    { k: 'if', c: { k: 'bin', op: 'i32.eq', l: local(counter, INT), r: int(CHUNK), t: BOOL }, a: seq([set(code, int(1)), brk]), t: VOID },
    set(counter, { k: 'bin', op: 'i32.add', l: local(counter, INT), r: int(1), t: INT }),
  ]
  // the loop's own condition moves to the top of the body, after the chunk check, so it is
  // evaluated exactly once per pass, also across a hand-back
  if (mapped.cond) head.push({ k: 'if', c: { k: 'un', op: 'i32.eqz', e: mapped.cond, t: BOOL }, a: brk, t: VOID })
  fn.body = seq([
    ...shared.map((id) => set(inner.get(id)!, load(frame, id))),
    set(counter, int(0)),
    set(code, int(0)),
    { k: 'loop', body: seq([...head, mapped.body]), step: mapped.step, t: VOID },
    ...shared.filter((id) => written.has(id)).map((id) => store(frame, id, local(inner.get(id)!, typeOf(id)))),
    local(code, INT),
  ], INT)
  prog.funcs.push(fn)

  // at the loop's old place: fill a frame, call until the loop is done, read the results back
  const f = owner.locals.push(INT) - 1
  const r = owner.locals.push(INT) - 1
  const fp = local(f, INT)
  return seq([
    set(f, { k: 'alloc', size: int(Math.max(size, 8)), t: INT }),
    ...shared.map((id) => store(fp, id, local(id, typeOf(id)))),
    {
      k: 'loop',
      body: seq([
        set(r, { k: 'call', fn, args: [fp], t: INT }),
        { k: 'if', c: { k: 'bin', op: 'i32.ne', l: local(r, INT), r: int(1), t: BOOL }, a: brk, t: VOID },
      ]),
      t: VOID,
    },
    ...shared.filter((id) => written.has(id)).map((id) => set(id, load(fp, id))),
    { k: 'free', p: fp, t: VOID },
  ])
}

/** Replace the outermost loops of `main` and test blocks with outlined, re-entrant ones. */
const done = new WeakSet<Program>()
export function outlineEntryLoops(prog: Program): void {
  if (done.has(prog)) return
  done.add(prog)
  const entries = prog.funcs.filter((f) => f.body && (f.exportName === 'main' || f.exportName?.startsWith('test:')))
  for (const owner of entries) {
    let n = 0
    const visit = (ir: IR): IR => {
      if (ir.k === 'loop') return outlineLoop(prog, owner, ir, n++) ?? ir
      const copy: any = { ...ir }
      for (const [key, v] of Object.entries(ir)) {
        if (key === 't' || key === 'fn' || key === 'params') continue
        if (Array.isArray(v)) copy[key] = v.map((x) => (isIR(x) ? visit(x) : x))
        else if (isIR(v)) copy[key] = visit(v)
      }
      return copy
    }
    owner.body = visit(owner.body!)
  }
}

