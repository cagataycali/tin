// An ownership certifier over the typed IR (a first step, read-only): it re-checks what the checker placed, without
// using the checker's own rules. The idea is Roc's borrow certifier (src/lir/arc_certify.zig); this is far smaller.
// Along every path of every function it follows which locals have been given back to the allocator and which locals
// were read out of another local (borrows), and reports
//   - a second free of a local,
//   - a read of a local after it was freed,
//   - a read of a borrow after the local it was read out of was dropped (deep: what it owns went with it).
// What it does not do yet: leaks, borrows through arrays reached by a call, values the host keeps. A shallow `free`
// (a box whose payload moved out) ends only the box. Reference-counted kinds (closures, tasks, agents; strings and
// enums when sharing is on, so run it with TIN_SHARE=0) are not dropped-deep. Browser-safe: no imports from Node.

import type { IR, IRFunc, Program } from './ir.ts'

interface State {
  /** locals that may have been freed on a path here, with why */
  dead: Map<number, 'freed' | 'dropped' | 'borrow'>
  /** local -> the locals its value was read out of */
  from: Map<number, Set<number>>
}

const clone = (s: State): State => ({ dead: new Map(s.dead), from: new Map([...s.from].map(([k, v]) => [k, new Set(v)])) })

/** a path may arrive from either: dead if dead on either, borrowing what either borrowed */
function join(a: State | undefined, b: State | undefined): State | undefined {
  if (!a) return b && clone(b)
  if (!b) return clone(a)
  const out = clone(a)
  for (const [k, v] of b.dead) if (!out.dead.has(k)) out.dead.set(k, v)
  for (const [k, v] of b.from) out.from.set(k, new Set([...(out.from.get(k) ?? []), ...v]))
  return out
}

const same = (a: State, b: State) => a.dead.size === b.dead.size && [...a.dead.keys()].every((k) => b.dead.has(k)) &&
  a.from.size === b.from.size && [...a.from].every(([k, v]) => { const w = b.from.get(k); return !!w && w.size === v.size && [...v].every((x) => w.has(x)) })

const owns = (t: { k: string }) => t.k === 'array' || t.k === 'struct' || t.k === 'string' || t.k === 'enum'

/** The standard library's functions that free a value and everything it owns. */
const isDeepDrop = (name: string) => name.startsWith('drop:') || /^__drop_(arr|flat)\b/.test(name)

export interface Finding { fn: string; what: 'double free' | 'use after free' | 'use of a dead borrow'; local: number }

/** Standard-library functions looked at by hand: each is right for a reason no per-local state can see. */
const TRUSTED: Record<string, string> = {
  __raw_parse_json: 'the value is dropped only on the path that also sets the error, which never returns it',
}

export function certifyFunc(fn: IRFunc): Finding[] {
  const found = new Map<string, Finding>()
  if (!fn.body || fn.name in TRUSTED) return []
  const report = (what: Finding['what'], local: number) => found.set(`${what} ${local}`, { fn: fn.name, what, local })
  const loops: { breaks: State | undefined; continues: State | undefined }[] = []

  /** xs.pop(): the length goes down and the item read last leaves the array, so it is nobody's borrow */
  const movedOut = (items: IR[]) => items[items.length - 1].k === 'load' &&
    items.some((x) => x.k === 'store' && x.off === 0 && x.p.k === 'local' && x.v.k === 'bin' && x.v.op === 'i32.sub' && x.v.l.k === 'load' && x.v.r.k === 'int' && x.v.r.v === 1)

  /** the locals a value is part of: empty for a new value (a call, an allocation, a constant) */
  const roots = (e: IR, s: State): Set<number> => {
    switch (e.k) {
      case 'local': return owns(e.t) ? new Set([e.id, ...(s.from.get(e.id) ?? [])]) : new Set()
      case 'load': return owns(e.t) ? pointerRoots(e.p, s) : new Set()
      case 'seq': return e.items.length && !movedOut(e.items) ? roots(e.items[e.items.length - 1], s) : new Set()
      case 'if': return new Set([...roots(e.a, s), ...(e.b ? roots(e.b, s) : [])])
      default: return new Set()
    }
  }
  const pointerRoots = (p: IR, s: State): Set<number> => {
    if (p.k === 'local') return new Set([p.id, ...(s.from.get(p.id) ?? [])])
    if (p.k === 'load') return pointerRoots(p.p, s)
    if (p.k === 'bin') return new Set([...pointerRoots(p.l, s), ...pointerRoots(p.r, s)])
    if (p.k === 'seq' && p.items.length) return pointerRoots(p.items[p.items.length - 1], s)
    return new Set()
  }

  const kill = (id: number, how: 'freed' | 'dropped', s: State) => {
    if (s.dead.get(id) === 'freed' || s.dead.get(id) === 'dropped') report('double free', id)
    s.dead.set(id, how)
    if (how === 'dropped') for (const [k, from] of s.from) if (from.has(id) && !s.dead.has(k)) s.dead.set(k, 'borrow')
  }

  /** run e from state s: the state after it, or undefined when no path comes out */
  const run = (e: IR, s: State | undefined): State | undefined => {
    if (!s) return undefined
    const each = (list: IR[], at: State | undefined) => list.reduce<State | undefined>((st, x) => run(x, st), at)
    switch (e.k) {
      case 'local': {
        const d = s.dead.get(e.id)
        if (d) report(d === 'borrow' ? 'use of a dead borrow' : 'use after free', e.id)
        return s
      }
      case 'set': {
        const after = run(e.v, s)
        if (!after) return undefined
        const from = roots(e.v, after)
        from.delete(e.id)
        after.dead.delete(e.id)
        // what was read out of the old value no longer follows this name
        for (const f of after.from.values()) f.delete(e.id)
        if (from.size) after.from.set(e.id, from)
        else after.from.delete(e.id)
        return after
      }
      case 'free': {
        const after = run(e.p, s)
        if (after && e.p.k === 'local') kill(e.p.id, 'freed', after)
        return after
      }
      case 'call': {
        const after = each(e.args, s)
        if (after && isDeepDrop(e.fn.name) && e.args[0]?.k === 'local') kill(e.args[0].id, 'dropped', after)
        return e.t.k === 'never' ? undefined : after
      }
      case 'calli': { const after = each(e.args, run(e.callee, s)); return e.t.k === 'never' ? undefined : after }
      case 'host': { const after = each(e.args, s); return e.t.k === 'never' ? undefined : after }
      case 'bin': return run(e.r, run(e.l, s))
      case 'un': return run(e.e, s)
      case 'drop': return run(e.e, s)
      case 'seq': return each(e.items, s)
      case 'load': return run(e.p, s)
      case 'store': return run(e.v, run(e.p, s))
      case 'alloc': return run(e.size, s)
      case 'copy': return run(e.n, run(e.s, run(e.d, s)))
      case 'catch': return run(e.call, s)
      case 'throw': run(e.v, s); return undefined
      case 'unreachable': return undefined
      case 'return': if (e.v) run(e.v, s); return undefined
      case 'if': {
        const after = run(e.c, s)
        if (!after) return undefined
        const a = run(e.a, clone(after))
        const b = e.b ? run(e.b, clone(after)) : after
        return join(a, b)
      }
      case 'loop': {
        let head: State = clone(s)
        let exit: State | undefined
        for (let round = 0; round < 8; round++) {
          loops.push({ breaks: undefined, continues: undefined })
          let at: State | undefined = clone(head)
          let leave: State | undefined
          if (e.cond) { at = run(e.cond, at); leave = at && clone(at) }
          at = run(e.body, at)
          const l = loops.pop()!
          at = join(at, l.continues)
          if (e.step) at = run(e.step, at)
          exit = join(leave, l.breaks)
          const next = join(head, at)!
          if (same(next, head)) break
          head = next
        }
        return exit
      }
      case 'break': { const l = loops[loops.length - 1]; if (l) l.breaks = join(l.breaks, s); return undefined }
      case 'continue': { const l = loops[loops.length - 1]; if (l) l.continues = join(l.continues, s); return undefined }
      default: return s
    }
  }

  run(fn.body, { dead: new Map(), from: new Map() })
  return [...found.values()]
}

export const certify = (program: Program): Finding[] => program.funcs.flatMap(certifyFunc)

// ── holder balance ──────────────────────────────────────────────────────

/** A call that makes a new holder of a value (a copy, or with sharing one more count) that its caller must give up. */
const makesHolder = (name: string) => /^(copy:|share:|__share_str$|__copy_(str|flat|arr|fn|task)\b)/.test(name)
/** Library functions that take the holder of an argument over: it is theirs to give up. */
const TAKES: Record<string, number[]> = { __raw_str_append: [0], __raw_str_append_bytes: [0], __raw_str_append_int: [0] }

export interface Leak { fn: string; local: number; from: string }

/**
 * Where the checker bound a new holder to a local: is it given up, stored, returned or moved on along every path? A
 * holder that is not is a leak (and, counted, a number that only grows). Follows locals: a holder handed to a call that
 * keeps it without being listed in TAKES is reported too.
 */
export function balanceFunc(fn: IRFunc): Leak[] {
  if (!fn.body || fn.name in TRUSTED) return []
  const found = new Map<number, Leak>()
  /** local -> the holder it names: a set from another local names the same one (the two may be the same value) */
  type Held = Map<number, { id: number; local: number; from: string }>
  const loops: { breaks: Held | undefined; continues: Held | undefined }[] = []
  /** either path may arrive: a local naming different holders on the two makes them one */
  const merge = (a: Held | undefined, b: Held | undefined): Held | undefined => {
    if (!a || !b) return (a ?? b) && new Map(a ?? b)
    const one = new Map<number, number>()
    const root = (id: number): number => (one.has(id) ? root(one.get(id)!) : id)
    for (const [k, v] of b) {
      const w = a.get(k)
      if (w && root(w.id) !== root(v.id)) one.set(root(v.id), root(w.id))
    }
    return new Map([...b, ...a].map(([k, v]) => [k, { ...v, id: root(v.id) }]))
  }
  const sameKeys = (a: Held, b: Held) => a.size === b.size && [...a.keys()].every((k) => b.has(k))
  const leaks = (h: Held) => { for (const x of h.values()) found.set(x.local, { fn: fn.name, local: x.local, from: x.from }) }
  /** the locals whose value is e's value */
  const values = (e: IR | undefined): number[] => !e ? [] : e.k === 'local' ? [e.id] : e.k === 'seq' ? values(e.items[e.items.length - 1]) : e.k === 'if' ? [...values(e.a), ...values(e.b)] : []
  /** the copy e's value comes straight from, if it does */
  const holderOf = (e: IR | undefined): string | undefined => !e ? undefined : e.k === 'call' && makesHolder(e.fn.name) ? e.fn.name : e.k === 'seq' ? holderOf(e.items[e.items.length - 1]) : e.k === 'if' ? holderOf(e.a) ?? holderOf(e.b) : undefined
  /** the holder named by e's value is given up, under every name it has */
  const give = (h: Held, e: IR | undefined) => {
    for (const id of values(e)) {
      const x = h.get(id)
      if (x) for (const [k, v] of h) if (v.id === x.id) h.delete(k)
    }
  }
  let holders = 0

  const run = (e: IR, h: Held | undefined): Held | undefined => {
    if (!h) return undefined
    const each = (list: IR[], at: Held | undefined) => list.reduce<Held | undefined>((st, x) => run(x, st), at)
    switch (e.k) {
      case 'set': {
        const after = run(e.v, h)
        if (!after) return undefined
        const from = holderOf(e.v)
        const named = values(e.v).map((id) => after.get(id)).find((x) => x)
        const old = after.get(e.id)
        after.delete(e.id)
        // a value set over the last name of a holder that was never given up
        if (old && old.id !== named?.id && ![...after.values()].some((x) => x.id === old.id)) leaks(new Map([[e.id, old]]))
        if (named) after.set(e.id, named)
        else if (from) after.set(e.id, { id: ++holders, local: e.id, from })
        return after
      }
      case 'free': { const after = run(e.p, h); if (after) give(after, e.p); return after }
      case 'store': { const after = run(e.v, run(e.p, h)); if (after) give(after, e.v); return after }
      case 'return': { const after = e.v ? run(e.v, h) : h; if (after) { give(after, e.v); leaks(after) } return undefined }
      case 'call': {
        const after = each(e.args, h)
        if (!after) return undefined
        if (isDeepDrop(e.fn.name) || /^__drop_(fn|replace|val)\b/.test(e.fn.name)) give(after, e.args[0])
        for (const i of TAKES[e.fn.name] ?? []) give(after, e.args[i])
        return e.t.k === 'never' ? undefined : after
      }
      case 'calli': { const after = each(e.args, run(e.callee, h)); return e.t.k === 'never' ? undefined : after }
      case 'host': {
        const after = each(e.args, h)
        if (after && /^(agent_drop|task_)/.test(e.name)) give(after, e.args[0])
        return e.t.k === 'never' ? undefined : after
      }
      case 'bin': return run(e.r, run(e.l, h))
      case 'un': return run(e.e, h)
      case 'drop': return run(e.e, h)
      case 'seq': return each(e.items, h)
      case 'load': return run(e.p, h)
      case 'alloc': return run(e.size, h)
      case 'copy': return run(e.n, run(e.s, run(e.d, h)))
      case 'catch': return run(e.call, h)
      case 'throw': case 'unreachable': return undefined
      case 'if': {
        const after = run(e.c, h)
        if (!after) return undefined
        return merge(run(e.a, new Map(after)), e.b ? run(e.b, new Map(after)) : after)
      }
      case 'loop': {
        let head: Held = new Map(h), exit: Held | undefined
        for (let round = 0; round < 8; round++) {
          loops.push({ breaks: undefined, continues: undefined })
          let at: Held | undefined = new Map(head), leave: Held | undefined
          if (e.cond) { at = run(e.cond, at); leave = at && new Map(at) }
          at = run(e.body, at)
          const l = loops.pop()!
          at = merge(at, l.continues)
          if (e.step && at) at = run(e.step, at)
          exit = merge(leave, l.breaks)
          const next = merge(head, at)!
          if (sameKeys(next, head)) break
          head = next
        }
        return exit
      }
      case 'break': { const l = loops[loops.length - 1]; if (l) l.breaks = merge(l.breaks, h); return undefined }
      case 'continue': { const l = loops[loops.length - 1]; if (l) l.continues = merge(l.continues, h); return undefined }
      default: return h
    }
  }
  const end = run(fn.body, new Map())
  if (end) { give(end, fn.body); leaks(end) }
  return [...found.values()]
}

export const balance = (program: Program): Leak[] => program.funcs.flatMap(balanceFunc)
