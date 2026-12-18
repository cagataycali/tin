// Resumable lowering: tasks (spawn/await/sleep…) without JavaScript and without stack switching.
//
// On a JS host a suspending host call parks the wasm stack with JSPI. WASI and native hosts have no such
// thing (wasmtime 50 rejects stack-switching on aarch64; wasm2c has none), so for those builds every
// function that may suspend is rewritten so that its stack can be *unwound* into memory and *rewound*
// later (the asyncify technique, done on Tin's IR instead of on wasm):
//
//   state cell (Tin data, address from the exported `__as_cell`): [state: 0 normal | 1 unwinding | 2 rewinding][stack ptr]
//
//   - A host that must wait (the shim's tin_sleep, tin_await_task, …) sets state=1 and returns.
//   - Each suspending call site k is followed by `if state == 1 { at = k; leave the body }`: the body runs inside one
//     exit block, and after it, only when unwinding, the frame (every local, `at` last) is pushed once and the
//     function returns 0. So the whole stack of the task pops into its save area up to the scheduler, which is not
//     instrumented, and a function's code grows with its sites plus its locals, not their product (saving the frame
//     at every site made the agent runtime 2.8 times as big: a 48 s native build of bench/features/app.tin).
//   - To resume, the scheduler sets state=2 and calls the task's entry again. A function entered in state 2
//     pops its frame, and runs its body with every statement that is not on the way to site k skipped; site k
//     is called again (the callee rewinds the same way) until the host itself sees state 2, sets it to 0 and
//     answers for real. A run of statements with no site in it is skipped by one test, not one each.
//
// For that, suspending calls are first lifted out of expressions (ANF): their arguments and everything
// evaluated before them go to locals (saved with the frame), and so do the conditions of the ifs and the
// values of the blocks around them. A loop condition is not re-evaluated while rewinding.

import { BOOL, INT, VOID, type IR, type IRFunc, type Program, type Type, type Width } from './ir.ts'
import { HOST } from './host.ts'

const NORMAL = 0, UNWIND = 1, REWIND = 2

const width = (t: Type): Width => (t.k === 'float' || t.k === 'duration' || t.k === 'frequency' || t.k === 'angle' ? 'f64' : t.k === 'i64' ? 'i64' : 'i32')
const hasValue = (t: Type) => t.k !== 'void' && t.k !== 'never'
const zero = (t: Type): IR => (width(t) === 'f64' ? { k: 'float', v: 0, t } : width(t) === 'i64' ? { k: 'int', v: 0, t, big: 0n } : { k: 'int', v: 0, t })
const int = (v: number): IR => ({ k: 'int', v, t: INT })
const seq = (items: IR[], t: Type = VOID): IR => ({ k: 'seq', items, t })

/** Which functions may suspend: a suspending host call, a call of one that may, or any indirect call. */
export function suspendingFuncs(prog: Program): Set<IRFunc> {
  const direct = new Map<IRFunc, IRFunc[]>()
  const out = new Set<IRFunc>()
  for (const f of prog.funcs) {
    const callees: IRFunc[] = []
    let sus = false
    const walk = (ir: IR | undefined): void => {
      if (!ir) return
      if (ir.k === 'host' && HOST[ir.name].suspends) sus = true
      if (ir.k === 'calli') sus = true
      if (ir.k === 'call') callees.push(ir.fn)
      forChildren(ir, walk)
    }
    if (f.body) walk(f.body)
    direct.set(f, callees)
    if (sus) out.add(f)
  }
  for (let changed = true; changed; ) {
    changed = false
    for (const [f, cs] of direct) if (!out.has(f) && cs.some((c) => out.has(c))) (out.add(f), (changed = true))
  }
  return out
}

function forChildren(ir: IR, f: (c: IR) => void): void {
  switch (ir.k) {
    case 'set': return f(ir.v)
    case 'bin': return f(ir.l), f(ir.r)
    case 'un': return f(ir.e)
    case 'call': case 'host': return ir.args.forEach(f)
    case 'calli': return ir.args.forEach(f), f(ir.callee)
    case 'if': return f(ir.c), f(ir.a), ir.b && f(ir.b)
    case 'seq': return ir.items.forEach(f)
    case 'loop': return ir.cond && f(ir.cond), f(ir.body), ir.step && f(ir.step)
    case 'return': return ir.v && f(ir.v)
    case 'load': return f(ir.p)
    case 'store': return f(ir.p), f(ir.v)
    case 'drop': return f(ir.e)
    case 'alloc': return f(ir.size)
    case 'free': return f(ir.p)
    case 'copy': return f(ir.d), f(ir.s), f(ir.n)
    case 'catch': return f(ir.call)
    case 'throw': return f(ir.v)
  }
}

/** Rewrite the program so that tasks can suspend by unwinding (see the top of this file). */
export function resumable(prog: Program): void {
  const sus = suspendingFuncs(prog)
  const cellId = prog.data.length
  prog.data.push({ bytes: new Array(8).fill(0), relocs: [] } as any)
  const cell: IR = { k: 'data', id: cellId, t: INT }
  const state: IR = { k: 'load', p: cell, off: 0, w: 'i32', t: INT }
  const setState = (v: number): IR => ({ k: 'store', p: cell, off: 0, v: int(v), w: 'i32', t: VOID })
  const ptr: IR = { k: 'load', p: cell, off: 4, w: 'i32', t: INT }
  const setPtr = (v: IR): IR => ({ k: 'store', p: cell, off: 4, v, w: 'i32', t: VOID })
  const is = (v: number): IR => ({ k: 'bin', op: 'i32.eq', l: state, r: int(v), t: BOOL })
  const not = (c: IR): IR => ({ k: 'un', op: 'i32.eqz', e: c, t: BOOL })
  const and = (a: IR, b: IR): IR => ({ k: 'if', c: a, a: b, b: { k: 'int', v: 0, t: BOOL }, t: BOOL })
  const or = (a: IR, b: IR): IR => ({ k: 'if', c: a, a: { k: 'int', v: 1, t: BOOL }, b, t: BOOL })

  // the module tells its hosts where the cell is
  const cellFn: IRFunc = { name: '__as_cell', params: [], ret: INT, locals: [], body: cell, exportName: '__as_cell', index: -1, slot: -1 }
  prog.funcs.push(cellFn)

  // a catch around a call that may suspend is itself the call site: its try_table is left by the unwind (count -1) and
  // entered again by the rewind (+1), so each task's count stays right
  const isSusCall = (ir: IR): boolean => (ir.k === 'host' && HOST[ir.name].suspends) || ir.k === 'calli' || (ir.k === 'call' && sus.has(ir.fn)) || (ir.k === 'catch' && isSusCall(ir.call))
  const memo = new WeakMap<IR, boolean>()
  const hasSite = (ir: IR): boolean => {
    let v = memo.get(ir)
    if (v !== undefined) return v
    v = isSusCall(ir)
    if (!v) forChildren(ir, (c) => (v ||= hasSite(c)))
    memo.set(ir, v)
    return v
  }

  for (const fn of sus) {
    if (!fn.body) continue
    const temp = (t: Type) => (fn.locals.push(t), fn.locals.length - 1)
    const local = (id: number): IR => ({ k: 'local', id, t: fn.locals[id] })
    const sites: IR[] = [] // site k = the statement that calls
    const resume = temp(INT) // which site to rewind into (read from the frame)
    let siteMark = new WeakSet<IR>()

    // ── ANF: statements, with every suspending call alone in a statement ──
    /** Lift `e` (a value) so that its suspending calls are statements in `pre`; returns a pure expression. */
    const value = (e: IR, pre: IR[]): IR => {
      if (!hasSite(e)) {
        return e
      }
      switch (e.k) {
        case 'call': case 'host': case 'calli': {
          const args = e.args.map((a) => toTemp(a, pre))
          const callee = e.k === 'calli' ? toTemp(e.callee, pre) : undefined
          const call: IR = e.k === 'calli' ? { ...e, args, callee: callee! } : { ...e, args }
          if (!isSusCall(e)) return call
          if (!hasValue(e.t)) {
            site(call, pre)
            return e.t.k === 'never' ? { k: 'unreachable', t: e.t } : seq([])
          }
          const r = temp(e.t)
          site({ k: 'set', id: r, v: call, t: VOID }, pre)
          return local(r)
        }
        case 'catch': {
          const c = e.call as Extract<IR, { k: 'call' }>
          const call: IR = { ...e, call: { ...c, args: c.args.map((a) => toTemp(a, pre)) } }
          if (!isSusCall(e)) return call
          const r = temp(e.t)
          site({ k: 'set', id: r, v: call, t: VOID }, pre)
          return local(r)
        }
        case 'set': {
          const v = value(e.v, pre)
          pre.push({ k: 'set', id: e.id, v, t: VOID })
          return seq([])
        }
        case 'bin': {
          const l = toTemp(e.l, pre)
          return { ...e, l, r: value(e.r, pre) }
        }
        case 'un': return { ...e, e: value(e.e, pre) }
        case 'load': return { ...e, p: value(e.p, pre) }
        case 'store': {
          const p = toTemp(e.p, pre)
          pre.push({ ...e, p, v: value(e.v, pre) })
          return seq([])
        }
        case 'drop': {
          const v = value(e.e, pre)
          if (hasValue(v.t) && v.k !== 'local') pre.push({ k: 'drop', e: v, t: VOID })
          return seq([])
        }
        case 'alloc': return { ...e, size: value(e.size, pre) }
        case 'free': {
          pre.push({ ...e, p: value(e.p, pre) })
          return seq([])
        }
        case 'copy': {
          const d = toTemp(e.d, pre)
          const s = toTemp(e.s, pre)
          pre.push({ ...e, d, s, n: value(e.n, pre) })
          return seq([])
        }
        case 'seq': {
          if (!e.items.length) return e
          for (const it of e.items.slice(0, -1)) stmt(it, pre)
          return value(e.items[e.items.length - 1], pre)
        }
        case 'if': {
          // the condition is kept in a local: rewinding takes the same branch
          const c = toTemp(e.c, pre, true)
          if (!hasValue(e.t)) {
            pre.push({ k: 'if', c, a: block(e.a), b: e.b && block(e.b), t: e.t.k === 'never' ? e.t : VOID })
            return e.t.k === 'never' ? { k: 'unreachable', t: e.t } : seq([])
          }
          const r = temp(e.t)
          const arm = (x: IR): IR => {
            const p: IR[] = []
            const v = value(x, p)
            if (x.t.k !== 'never') p.push({ k: 'set', id: r, v, t: VOID })
            // a branch that always leaves (\`return\`, \`break\`, \`continue\`, a panic) and suspends nowhere comes back
            // from value() as itself: it is the branch's statement, or the branch would fall through and give nothing
            else if (v.k !== 'unreachable' && !(v.k === 'seq' && !v.items.length)) p.push(v)
            return seq(p)
          }
          pre.push({ k: 'if', c, a: arm(e.a), b: e.b && arm(e.b), t: VOID })
          return local(r)
        }
        case 'loop': {
          // while c { body; step }  →  loop { if !rewinding && !c' { break }; body; step }
          const body: IR[] = []
          if (e.cond) {
            const p: IR[] = []
            const c = value(e.cond, p)
            body.push(...p, { k: 'if', c: and(not(is(REWIND)), not(c)), a: { k: 'break', t: VOID }, t: VOID })
          }
          body.push(block(e.body))
          pre.push({ k: 'loop', body: seq(body), step: e.step && block(e.step), t: VOID })
          return seq([])
        }
        case 'return': {
          const v = e.v && value(e.v, pre)
          pre.push({ k: 'return', v, t: e.t })
          return { k: 'unreachable', t: e.t }
        }
        default:
          return e
      }
    }
    /** `e`'s value in a local (or a constant), its calls lifted before it. */
    const toTemp = (e: IR, pre: IR[], always = false): IR => {
      if (e.k === 'int' || e.k === 'float' || e.k === 'data' || e.k === 'fnref') return e
      if (!always && !hasSite(e) && e.k === 'local') return e
      const v = value(e, pre)
      if (!hasValue(e.t)) {
        if (hasValue(v.t)) pre.push({ k: 'drop', e: v, t: VOID })
        return v
      }
      const id = temp(e.t)
      pre.push({ k: 'set', id, v, t: VOID })
      return local(id)
    }
    const stmt = (e: IR, pre: IR[]) => {
      const v = value(e, pre)
      if (v.k === 'seq' && !v.items.length) return
      if (hasValue(v.t) && v.k !== 'local' && v.k !== 'int' && v.k !== 'float') pre.push({ k: 'drop', e: v, t: VOID })
      else if (v.t.k === 'never' && v.k === 'unreachable') return
      else if (!hasValue(v.t)) pre.push(v)
    }
    const block = (e: IR): IR => {
      if (!hasSite(e)) return e
      const p: IR[] = []
      const v = value(e, p)
      if (hasValue(v.t)) p.push({ k: 'drop', e: v, t: VOID })
      else if (!(v.k === 'seq' && !v.items.length)) p.push(v)
      return seq(p)
    }
    const site = (call: IR, pre: IR[]) => {
      const k = sites.length
      sites.push(call)
      siteMark.add(call)
      pre.push(call)
    }

    // the body as statements; its value, if any, in a local
    const top: IR[] = []
    const out = value(fn.body, top)
    let ret: number | undefined
    if (hasValue(fn.ret) && fn.body.t.k !== 'never') {
      ret = temp(fn.ret)
      top.push({ k: 'set', id: ret, v: out, t: VOID })
    } else if (!(out.k === 'seq' && !out.items.length) && !hasValue(out.t) && out.k !== 'unreachable') top.push(out)

    // ── the frame: every local (8 bytes each) + the site index ──
    // A site that sees the unwind notes its index and leaves the body by the one exit block; the frame is saved once,
    // after it (code grows with sites + locals, not sites × locals)
    const at = temp(INT)
    const n = fn.locals.length
    const frame = n * 8 + 8
    const save = (k: IR): IR[] => [
      ...fn.locals.map((t, i): IR => ({ k: 'store', p: ptr, off: i * 8, v: local(i), w: width(t), t: VOID })),
      { k: 'store', p: ptr, off: n * 8, v: k, w: 'i32', t: VOID },
      setPtr({ k: 'bin', op: 'i32.add', l: ptr, r: int(frame), t: INT }),
    ]
    const restore: IR[] = [
      setPtr({ k: 'bin', op: 'i32.sub', l: ptr, r: int(frame), t: INT }),
      ...fn.locals.map((t, i): IR => ({ k: 'set', id: i, v: { k: 'load', p: ptr, off: i * 8, w: width(t), t }, t: VOID })),
    ]
    const bail = (k: number): IR => ({ k: 'if', c: is(UNWIND), a: seq([{ k: 'set', id: at, v: int(k), t: VOID }, { k: 'exit', t: VOID }]), t: VOID })

    // ── guards: while rewinding, run only what leads to the site we left from ──
    const guard = (s: IR): IR => {
      if (siteMark.has(s)) {
        const k = sites.indexOf(s)
        return seq([
          { k: 'if', c: or(is(NORMAL), { k: 'bin', op: 'i32.eq', l: local(resume), r: int(k), t: BOOL }), a: s, t: VOID },
          bail(k),
        ])
      }
      if (!containsSite(s)) return { k: 'if', c: not(is(REWIND)), a: s, t: VOID }
      switch (s.k) {
        // a run of statements with no site in it is skipped by one test while rewinding (only a site changes the state)
        case 'seq': {
          const out: IR[] = []
          let run: IR[] = []
          const flush = () => {
            if (run.length) out.push({ k: 'if', c: not(is(REWIND)), a: seq(run), t: VOID })
            run = []
          }
          for (const it of s.items) {
            if (containsSite(it)) {
              flush()
              out.push(guard(it))
            } else run.push(it)
          }
          flush()
          return seq(out)
        }
        case 'if': return { ...s, a: guard(s.a), b: s.b && guard(s.b), t: VOID }
        case 'loop': {
          // while rewinding, enter the loop only if the site we left from is in it (its sites are numbered in a row)
          const ks: number[] = []
          const collect = (x: IR) => (siteMark.has(x) ? ks.push(sites.indexOf(x)) : forChildren(x, collect))
          collect(s)
          const inRange: IR = and({ k: 'bin', op: 'i32.ge_s', l: local(resume), r: int(Math.min(...ks)), t: BOOL }, { k: 'bin', op: 'i32.le_s', l: local(resume), r: int(Math.max(...ks)), t: BOOL })
          return { k: 'if', c: or(not(is(REWIND)), inRange), a: { ...s, body: guard(s.body), step: s.step && guard(s.step) }, t: VOID }
        }
        default: throw new Error(`internal: resumable: a site inside ${s.k}`)
      }
    }
    const containsSite = (s: IR): boolean => {
      if (siteMark.has(s)) return true
      let v = false
      forChildren(s, (c) => (v ||= containsSite(c)))
      return v
    }

    // the frame's locals were written by restore; the resume index is the last word of the frame
    const prologue: IR = {
      k: 'if', c: is(REWIND),
      a: seq([...restore, { k: 'set', id: resume, v: { k: 'load', p: ptr, off: n * 8, w: 'i32', t: INT }, t: VOID }]),
      t: VOID,
    }
    // locals were counted before `resume` was saved? resume is a local too: its slot is overwritten by the load above
    // the body runs in the exit block; it is left early only by an unwind, which then saves the frame and returns
    const epilogue: IR = { k: 'if', c: is(UNWIND), a: seq([...save(local(at)), { k: 'return', v: hasValue(fn.ret) ? zero(fn.ret) : undefined, t: VOID }]), t: VOID }
    fn.body = seq([prologue, { k: 'exitblock', body: guard(seq(top)), t: VOID }, epilogue, ...(ret !== undefined ? [local(ret)] : [])], ret !== undefined ? fn.ret : fn.body.t.k === 'never' ? fn.body.t : VOID)
    siteMark = new WeakSet()
  }
}
