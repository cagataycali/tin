// Exhaustiveness and redundancy for `match`, with nested patterns.
//
// The classic "usefulness" algorithm (Maranget, "Warnings for pattern matching"): a pattern is
// useful after some rows if there is a value it matches that none of the rows match. A match is
// exhaustive when `_` is not useful after all its unguarded arms; an arm is redundant when its
// pattern is not useful after the arms before it. Sum types and bool have a finite set of
// constructors; ints and strings don't, so only `_` or a name covers them.

import type { Pattern } from './ast.ts'
import type { Type } from './ir.ts'

/** A pattern reduced to what matters for coverage. */
export type Pat = { k: 'wild' } | { k: 'con'; name: string; args: Pat[] } | { k: 'lit'; v: string }

const WILD: Pat = { k: 'wild' }

/** The constructors of a type, with the types of their fields; undefined for an infinite type. */
function constructors(t: Type): { name: string; fields: Type[]; positional: boolean; named: string[] }[] | undefined {
  if (t.k === 'bool') return [{ name: 'true', fields: [], positional: false, named: [] }, { name: 'false', fields: [], positional: false, named: [] }]
  // a tuple has one constructor, with an item per field: (a, b)
  if (t.k === 'struct' && t.decl.name.startsWith('()')) return [{ name: '()', fields: t.fields.map((f) => f.type), positional: true, named: [] }]
  if (t.k === 'enum') return t.variants.map((v) => ({ name: v.name, fields: v.fields.map((f) => f.type), positional: v.positional, named: v.fields.map((f) => f.name) }))
  return undefined
}

/** Lower a checked source pattern (its shapes were already validated against `t`). */
export function lower(p: Pattern, t: Type): Pat {
  switch (p.k) {
    case 'wild':
    case 'bind':
      return WILD
    case 'bool':
      return { k: 'con', name: String(p.v), args: [] }
    case 'int':
      return { k: 'lit', v: 'i' + p.text }
    case 'char':
      return { k: 'lit', v: 'c' + p.v }
    case 'str':
      return { k: 'lit', v: 's' + p.v }
    case 'tuple': {
      if (t.k !== 'struct') return WILD
      return { k: 'con', name: '()', args: p.items.map((it, i) => (t.fields[i] ? lower(it, t.fields[i].type) : WILD)) }
    }
    case 'variant': {
      if (t.k !== 'enum') return WILD
      const v = t.variants.find((x) => x.name === p.name)
      if (!v) return WILD
      const args = v.fields.map((f, i): Pat => {
        const a = p.positional ? p.args[i] : p.args.find((x) => x.field === f.name)
        return a ? lower(a.pat, f.type) : WILD
      })
      return { k: 'con', name: v.name, args }
    }
  }
}

/** Rows whose first column matches constructor `c` (with `arity` fields), with that column expanded. */
function specialize(rows: Pat[][], c: string, arity: number): Pat[][] {
  const out: Pat[][] = []
  for (const [h, ...rest] of rows) {
    if (h.k === 'wild') out.push([...Array(arity).fill(WILD), ...rest])
    else if (h.k === 'con' && h.name === c) out.push([...h.args, ...rest])
    else if (h.k === 'lit' && h.v === c) out.push(rest)
  }
  return out
}

/** Rows whose first column is a wildcard, without it. */
const defaults = (rows: Pat[][]) => rows.filter((r) => r[0].k === 'wild').map((r) => r.slice(1))

/** Is the row `q` useful after `rows`: does some value match q and none of rows? */
export function useful(rows: Pat[][], q: Pat[], types: Type[]): boolean {
  if (!q.length) return rows.length === 0
  const [h, ...rest] = q
  const [t, ...ts] = types
  const cons = constructors(t)
  if (h.k === 'con') {
    const c = cons?.find((x) => x.name === h.name)
    const fields = c?.fields ?? []
    return useful(specialize(rows, h.name, fields.length), [...h.args, ...rest], [...fields, ...ts])
  }
  if (h.k === 'lit') return useful(specialize(rows, h.v, 0), rest, ts)
  // expand only when the rows name every constructor; otherwise a missing one is matched by \`_\`
  // alone (this is also what stops recursive types from expanding forever)
  if (cons && complete(rows, cons)) return cons.some((c) => useful(specialize(rows, c.name, c.fields.length), [...Array(c.fields.length).fill(WILD), ...rest], [...c.fields, ...ts]))
  return useful(defaults(rows), rest, ts)
}

/**
 * A value that no row matches, written as patterns (one per column), or undefined if the rows
 * cover every value. Used to name what a match is missing.
 */
export function witness(rows: Pat[][], types: Type[]): string[] | undefined {
  if (!types.length) return rows.length ? undefined : []
  const [t, ...ts] = types
  const cons = constructors(t)
  if (!cons) {
    const w = witness(defaults(rows), ts)
    return w && ['_', ...w]
  }
  if (!complete(rows, cons)) {
    // some constructor never appears: it, with any fields, is missing if the wildcard rows miss the rest
    const w = witness(defaults(rows), ts)
    if (!w) return undefined
    const heads = new Set(rows.map((r) => (r[0].k === 'con' ? r[0].name : '')))
    const c = cons.find((c) => !heads.has(c.name))!
    return [show(c, c.fields.map(() => '_')), ...w]
  }
  for (const c of cons) {
    const w = witness(specialize(rows, c.name, c.fields.length), [...c.fields, ...ts])
    if (!w) continue
    return [show(c, w.slice(0, c.fields.length)), ...w.slice(c.fields.length)]
  }
  return undefined
}

type Con = { name: string; fields: Type[]; positional: boolean; named: string[] }

/** Do the first column's patterns name every constructor? */
const complete = (rows: Pat[][], cons: Con[]) => cons.every((c) => rows.some((r) => r[0].k === 'con' && r[0].name === c.name))

const show = (c: Con, inner: string[]) => (c.name === '()' ? `(${inner.join(', ')})` : !c.fields.length ? c.name : c.positional ? `${c.name}(${inner.join(', ')})` : `${c.name} { ${c.named.map((n, i) => `${n}: ${inner[i]}`).join(', ')} }`)

/** Every top-level case the rows miss, one witness per missing constructor (for messages and fixes). */
export function missingCases(rows: Pat[][], t: Type): string[] {
  const cons = constructors(t)
  if (!cons) {
    const w = witness(rows, [t])
    return w ? [w[0]] : []
  }
  const out: string[] = []
  for (const c of cons) {
    const w = witness(specialize(rows, c.name, c.fields.length), c.fields)
    if (w) out.push(show(c, w))
  }
  return out
}
