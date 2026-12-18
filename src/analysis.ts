// What editors ask about a Tin program: problems, types under the cursor, where a name is
// defined and used, what can be typed next, and an outline. The language server (`tin lsp`)
// and the playground both use this file, so it imports nothing from Node.
//
// Types come from the real checker: a subclass records the type of every expression it
// checks. Names are resolved by a scope-aware walk of the syntax tree, so go-to-definition,
// references and rename work from the source alone. The checker stops at the first error,
// so a broken file still has types for everything checked before that error.

import { check, CompileError, toCompileError } from './compiler.ts'
import type { CompileOptions } from './compiler.ts'
import { Checker } from './checker.ts'
import { typeStr } from './ir.ts'
import type { Type } from './ir.ts'
import { parse } from './parser.ts'
import { PRELUDE } from './prelude.ts'
import { STD_NOTES } from './std-notes.ts'
import { TinError, toDiagnostic } from './errors.ts'
import type { Diagnostic, Span } from './errors.ts'
import type { AgentBody, Decl, Expr, FnDecl, Pattern, Stmt, TraitDecl, TraitMethod, TypeDecl, TypeExpr } from './ast.ts'

export type DefKind = 'fn' | 'method' | 'tool' | 'type' | 'trait' | 'variant' | 'field' | 'const' | 'agent' | 'param' | 'let' | 'var' | 'test'

export interface Def {
  name: string
  kind: DefKind
  /** The name where it is declared (absent for the standard library). */
  span?: Span
  /** The whole declaration, for outlines. */
  full?: Span
  /** Where a local can be used: from just after its declaration to the end of its scope. */
  scope?: Span
  /** `fn f(x: int): int`, `x: float`, `type P = { ... }`. */
  sig: string
  doc?: string
  std?: boolean
  /** For fields and variants: the type they belong to. */
  owner?: string
  children?: Def[]
  /** The type written in the source, used when the checker never reached a use. */
  typeText?: string
}

export interface Ref {
  span: Span
  def: Def
}

export interface Analysis {
  src: string
  /** The errors, each with its fix when the compiler has one: the first exactly as `tin check` reports it, then
   *  the ones found after setting the failing statement aside. Empty when the file compiles. */
  diagnostics: Diagnostic[]
  /** The program parsed: the outline and name resolution are available. */
  parsed: boolean
  /** It parsed only after a broken declaration was set aside. */
  recovered?: boolean
  defs: Def[]
  refs: Ref[]
  /** Every expression the checker reached, with its type. */
  types: { span: Span; type: string; t: Type }[]
}

// ── the standard library, once ──────────────────────────────────────────
let stdCache: { fns: Map<string, Def>; types: Map<string, Def> } | undefined
export function std() {
  if (stdCache) return stdCache
  const fns = new Map<string, Def>()
  const types = new Map<string, Def>()
  for (const d of parse(PRELUDE, true)) {
    if (d.k === 'fn' && !d.name.startsWith('__') && !d.name.split('.').pop()!.startsWith('__')) {
      fns.set(d.name, { name: d.name, kind: d.name.includes('.') ? 'method' : 'fn', sig: fnSig(d), doc: STD_NOTES[d.name] ?? d.doc, std: true })
    } else if (d.k === 'type' && !d.name.startsWith('__')) {
      const def: Def = { name: d.name, kind: 'type', sig: typeSig(d), doc: STD_NOTES[d.name] ?? d.doc, std: true }
      types.set(d.name, def)
      if (d.def.k === 'enum') for (const v of d.def.variants) types.set(v.name, { name: v.name, kind: 'variant', sig: `${v.name} (${d.name})`, std: true, owner: d.name })
    } else if (d.k === 'trait') {
      types.set(d.name, { name: d.name, kind: 'trait', sig: traitSig(d), doc: d.doc, std: true })
    }
  }
  for (const [name, sig, doc] of BUILTINS) fns.set(name, { name, kind: 'fn', sig, doc, std: true })
  return (stdCache = { fns, types })
}

/** Functions the checker builds in rather than declaring in the standard library. */
const BUILTINS: [string, string, string][] = [
  ['print', 'fn print(value)', 'Prints any value and a line break.'],
  ['write', 'fn write(value)', 'Prints any value without a line break.'],
  ['str', 'fn str(value): string', 'Any value as text, the way print shows it.'],
  ['int', 'fn int(x): int', 'A float truncated toward zero, or an i64 that must fit.'],
  ['float', 'fn float(x: int): float', 'An int as a float.'],
  ['panic', 'fn panic(message: string)', 'Stops the program with a message.'],
]

export const KEYWORDS = ['fn', 'let', 'var', 'type', 'if', 'else', 'while', 'for', 'in', 'match', 'return', 'break', 'continue', 'spawn', 'await', 'tool', 'agent', 'voice', 'guarded', 'approve', 'on', 'inout', 'import', 'test', 'trait', 'true', 'false']

export function typeText(t: TypeExpr): string {
  if (t.k === 'array') return (t.elem.k === 'fn' ? `(${typeText(t.elem)})` : typeText(t.elem)) + '[]'
  if (t.k === 'fn') return `(${t.params.map(typeText).join(', ')}) => ${typeText(t.ret)}`
  if (t.name === '()') return `(${t.args.map(typeText).join(', ')})`
  return t.name + (t.args.length ? `<${t.args.map(typeText).join(', ')}>` : '')
}

export function fnSig(d: FnDecl): string {
  const generics = d.typeParams.length ? `<${d.typeParams.join(', ')}>` : ''
  const params = d.params.map((p) => `${p.inout ? 'inout ' : ''}${p.name}: ${typeText(p.type)}`).join(', ')
  const pre = `${d.extern ? 'extern ' : ''}${d.guarded ? 'guarded ' : ''}${d.tool ? 'tool ' : ''}fn `
  return `${pre}${d.name}${generics}(${params})${d.ret ? ': ' + typeText(d.ret) : ''}`
}

export function typeSig(d: TypeDecl): string {
  const generics = d.typeParams.length ? `<${d.typeParams.join(', ')}>` : ''
  if (d.def.k === 'struct') return `type ${d.name}${generics} = { ${d.def.fields.filter((f) => !f.name.startsWith('__')).map((f) => `${f.name}: ${typeText(f.type)}`).join(', ')} }`
  const variants = d.def.variants.map((v) => (!v.fields.length ? v.name : v.positional ? `${v.name}(${v.fields.map((f) => typeText(f.type)).join(', ')})` : `${v.name} { ${v.fields.map((f) => `${f.name}: ${typeText(f.type)}`).join(', ')} }`))
  return `type ${d.name}${generics} = ${variants.join(' | ')}`
}

export function traitMethodSig(m: TraitMethod): string {
  return `fn ${m.name}(${m.params.map((p) => `${p.inout ? 'inout ' : ''}${p.name}: ${typeText(p.type)}`).join(', ')})${m.ret ? ': ' + typeText(m.ret) : ''}`
}

export function traitSig(d: TraitDecl): string {
  return `trait ${d.name} { ${d.methods.map(traitMethodSig).join('; ')} }`
}

/** The name methods are declared under: `fn string.trim`, `fn Array.slice`, `fn Point.len`. */
export function receiverName(t: Type): string | undefined {
  switch (t.k) {
    case 'array':
      return 'Array'
    case 'struct':
    case 'enum':
      return t.decl.name.startsWith('()') ? undefined : t.decl.name
    case 'agent':
      return 'Agent'
    case 'task':
      return 'Task'
    case 'string':
    case 'int':
    case 'float':
    case 'bool':
    case 'i64':
      return t.k
    case 'duration':
      return 'Duration'
    case 'frequency':
      return 'Frequency'
    case 'angle':
      return 'Angle'
    default:
      return undefined
  }
}

/** A checker that remembers the type of every expression in the user's program. */
class Recorder extends Checker {
  /** hovers need the type of every method and its receiver, so nothing is skipped over */
  readsInPlace = false
  seen: { span: Span; t: Type }[] = []
  failure?: TinError
  run() {
    try {
      return super.run()
    } catch (e) {
      if (e instanceof TinError) this.failure = e
      throw e
    }
  }
  checkExpr(e: Expr, hint?: Type) {
    const ir = super.checkExpr(e, hint)
    if (!this.ctx?.prelude && e.span) this.seen.push({ span: { s: e.span.s, e: e.span.e }, t: ir.t })
    return ir
  }
}

const nameAt = (span: Span, name: string): Span => ({ s: span.e - name.length, e: span.e })
const nameFrom = (span: Span, name: string): Span => ({ s: span.s, e: span.s + name.length })

/** Analyze one program. `segments` come from `bundle` for a program of several files. */
export function analyze(src: string, file = 'main.tin', options: CompileOptions = {}): Analysis {
  const out: Analysis = { src, diagnostics: [], parsed: false, defs: [], refs: [], types: [] }
  // 1. parse; on a syntax error, set the broken line aside (offsets stay put) and parse the rest;
  // only if no line fixes it, the whole declaration
  let text = src
  let decls: Decl[] | undefined
  /** Names whose declaration was set aside: errors about them are echoes, not news. */
  const gone = new Set<string>()
  const forget = (before: string, after: string) => {
    for (const m of before.matchAll(/\b(?:let|var|fn|type|trait|agent)\s+([A-Za-z_][\w.]*)/g)) {
      const at = m.index! + m[0].length - 1
      if (after[at] === ' ' && before[at] !== ' ') gone.add(m[1].split('.').pop()!)
    }
  }
  for (let round = 0; round < 16 && !decls; round++) {
    try {
      decls = parse(text)
    } catch (e) {
      if (!(e instanceof TinError)) throw e
      if (round === 0) out.diagnostics.push(toCompileError(e, src, file, options.segments).diagnostic)
      // `j.` at the end of a block fails on the `}` after it: try that line, the one before, both
      const here = blankLineAt(text, e.span.s)
      const prevEnd = text.lastIndexOf('\n', text.lastIndexOf('\n', Math.min(e.span.s, text.length) - 1))
      const before = prevEnd >= 0 ? blankLineAt(text, prevEnd) : text
      const candidates = [here, before, prevEnd >= 0 ? blankLineAt(here, prevEnd) : here].filter((c) => c !== text)
      let next = blankDeclAt(text, e.span.s)
      for (const c of candidates) {
        try {
          parse(c)
          next = c
          break
        } catch {}
      }
      if (next === text) break
      forget(text, next)
      text = next
    }
  }
  if (!decls) return out
  out.parsed = true
  out.recovered = text !== src
  const tagNs = (ds: Decl[]) => {
    for (const seg of options.segments ?? []) {
      if (!seg.ns) continue
      for (const d of ds) if (d.k !== 'import' && d.span.s >= seg.start && d.span.s <= seg.end) (d as { ns?: string }).ns = seg.ns
    }
  }
  tagNs(decls)
  index(text, decls, out)
  out.src = src
  // 2. type-check; on a type error, set the failing statement aside and check again, so the code
  // after it still gets types and its own errors are found too. An error about a name whose
  // declaration was set aside is an echo of the first and is not reported.
  const seen: { span: Span; t: Type }[] = []
  const reported = new Set<string>()
  let checked = text
  for (let round = 0; round < 12; round++) {
    let rec: Recorder | undefined
    const testsOnly = round > 0 || out.recovered || (/^test\s+"/m.test(checked) && !/^fn\s+main\s*\(/m.test(checked))
    try {
      check(checked, file, options, (all, s, tests, action) => (rec = new Recorder(all, s, tests || testsOnly, action)))
      seen.push(...(rec?.seen ?? []))
      break
    } catch (e) {
      seen.push(...((rec as Recorder | undefined)?.seen ?? []))
      // the checker reports every independent error of a run (CompileError.diagnostics); later
      // rounds only collect types
      const found: Diagnostic[] =
        e instanceof CompileError ? e.diagnostics : e instanceof TinError ? [toDiagnostic(e, src, file)] : [{ message: 'internal compiler error: ' + String((e as Error)?.message ?? e), file, line: 1, col: 1, endLine: 1, endCol: 1, notes: [] }]
      for (const d of round === 0 ? found : []) {
        const echo = [...d.message.matchAll(/'([A-Za-z_][\w.]*)'/g)].some((m) => gone.has(m[1].split('.').pop()!)) || (out.recovered && afterBreak(src, text, d, file))
        const key = `${d.file}:${d.line}:${d.col}:${d.message}`
        if (echo || reported.has(key)) continue
        reported.add(key)
        out.diagnostics.push(d)
      }
      const failure = (rec as Recorder | undefined)?.failure
      if (!failure || (failure as any).inPrelude || failure.span.e === 0) break
      let ds: Decl[]
      try {
        ds = parse(checked)
      } catch {
        break
      }
      const next = setAside(checked, ds, failure.span)
      if (next === checked) break
      forget(checked, next)
      checked = next
    }
  }
  // a generic body is checked once per use: keep each span's first type
  const firstAt = new Map<string, { span: Span; t: Type }>()
  for (const r of seen) {
    const key = `${r.span.s}:${r.span.e}`
    if (!firstAt.has(key)) firstAt.set(key, r)
  }
  out.types = [...firstAt.values()].map((r) => ({ span: r.span, t: r.t, type: typeStr(r.t) }))
  // fields and methods need the receiver's type, which only the checker knows
  resolveMembers(out, decls)
  return out
}

/**
 * After a syntax error was set aside, is this type error likely caused by the gap? It is when it
 * sits in a declaration that lost lines, at or after the first lost line or on the declaration's
 * own first line (`'f' must return float` because its last line went). Errors elsewhere are real.
 */
function afterBreak(src: string, text: string, d: Diagnostic, file: string): boolean {
  if (d.file !== file) return false
  if (/no `fn main\(\)` found/.test(d.message)) return true
  const lines = src.split('\n')
  const now = text.split('\n')
  const lost = (i: number) => lines[i] !== now[i]
  const at = d.line - 1
  let start = at
  // declaration boundaries as the parser saw them: a lost `fn main() {` line joins two declarations
  while (start > 0 && !DECL_START.test(now[start])) start--
  let end = at + 1
  while (end < lines.length && !DECL_START.test(now[end])) end++
  let first = -1
  for (let i = start; i < end; i++) if (lost(i)) {
    first = i
    break
  }
  if (first < 0) return false
  return at >= first || at === start
}

/** Spaces for everything but line breaks: the text is gone, every offset stays where it was. */
const blank = (text: string, s: number, e: number) => text.slice(0, s) + text.slice(s, e).replace(/[^\n]/g, ' ') + text.slice(e)

const DECL_START = /^(?:\/\/\/|fn\s|tool\s|guarded\s|extern\s|type\s|trait\s|agent\s|let\s|test\s|import\s)/

function blankLineAt(text: string, at: number): string {
  const pos = Math.min(at, text.length)
  const s = text.lastIndexOf('\n', pos - 1) + 1
  const n = text.indexOf('\n', pos)
  return blank(text, s, n < 0 ? text.length : n)
}

/** Blank the top-level declaration around `at`: it starts on an unindented declaration line. */
function blankDeclAt(text: string, at: number): string {
  const starts: number[] = []
  let line = 0
  for (const l of text.split('\n')) {
    if (DECL_START.test(l)) starts.push(line)
    line += l.length + 1
  }
  const pos = Math.min(at, text.length)
  let s = 0
  let e = text.length
  for (const st of starts) {
    if (st <= pos) s = st
    else {
      e = st
      break
    }
  }
  // an unclosed brace makes the next declarations the error; they are set aside one per round
  // until the error reaches the end of the file, and then the declaration that opened it goes
  return blank(text, s, e)
}

/** The innermost statement holding `span`, or the top-level declaration; blanked out. */
function setAside(text: string, decls: Decl[], span: Span): string {
  let best: { s: number; e: number; annot?: { s: number; e: number } } | undefined
  const visit = (node: unknown): void => {
    if (!node || typeof node !== 'object') return
    if (Array.isArray(node)) return node.forEach(visit)
    const n = node as Record<string, unknown>
    if (n.k === 'block' && Array.isArray(n.stmts)) {
      for (const st of n.stmts as Stmt[]) {
        const r = st.k === 'let' ? { s: st.span.s, e: st.value.span.e } : { s: st.span.s, e: st.span.e }
        if (span.s >= r.s && span.s <= r.e && (!best || r.e - r.s <= best.e - best.s)) {
          // `let z: int = "s"`: dropping the annotation keeps z for the code after it
          const annot = st.k === 'let' && st.type && span.s >= st.value.span.s ? { s: st.span.e, e: st.type.span.e } : undefined
          best = { ...r, annot }
        }
      }
    }
    for (const [k, v] of Object.entries(n)) if (k !== 'span' && v && typeof v === 'object') visit(v)
  }
  for (const d of decls) if (d.span.s <= span.s) visit(d)
  if (best) return best.annot ? blank(text, best.annot.s, best.annot.e) : blank(text, best.s, best.e)
  // outside any statement (a signature, a type): set the whole declaration aside
  return blankDeclAt(text, span.s)
}

// ── name resolution ──────────────────────────────────────────────────────
interface Pending {
  /** `obj.name`: resolved after the checker has typed `obj`. */
  obj: Expr
  name: string
  span: Span
}
const pendingMembers = new WeakMap<Analysis, Pending[]>()

function index(src: string, decls: Decl[], out: Analysis): void {
  const top = new Map<string, Def>()
  /** Each declaration's own Def: two `extern fn`s may share a name. */
  const defOf = new WeakMap<Decl, Def>()
  const S = std()
  const pend: Pending[] = []
  pendingMembers.set(out, pend)
  const userTypes = new Map<string, Def>()
  const variants = new Map<string, Def>()
  const fieldsOf = new Map<string, Def[]>()
  const modules = new Set(decls.map((d) => (d as { ns?: string }).ns).filter(Boolean) as string[])
  const qualified = (d: Decl & { ns?: string }): string => {
    const name = (d as { name: string }).name
    if (!d.ns) return name
    const dot = name.indexOf('.')
    if (d.k === 'fn' && dot > 0) {
      const recv = name.slice(0, dot)
      return decls.some((o) => o.k === 'type' && (o as { ns?: string }).ns === d.ns && o.name === recv) ? `${d.ns}.${name}` : name
    }
    return `${d.ns}.${name}`
  }
  const seenRef = new Set<string>()
  const ref = (span: Span, def: Def | undefined) => {
    if (!def || span.e <= span.s) return
    // `x += 1` reads and writes the same expression: one reference
    const key = `${span.s}:${span.e}`
    if (seenRef.has(key)) return
    seenRef.add(key)
    out.refs.push({ span: { s: span.s, e: span.e }, def })
  }

  // 1. top-level declarations
  for (const d of decls) {
    if (d.k === 'import') continue
    if (d.k === 'test') {
      out.defs.push({ name: `test "${d.name}"`, kind: 'test', full: d.span, span: d.span, sig: `test "${d.name}"` })
      continue
    }
    const name = qualified(d)
    if (d.k === 'fn') {
      // `fn Point.len`: the method's own name is the last part
      const span = nameAt(d.span, d.name.split('.').pop()!)
      const def: Def = { name, kind: d.tool ? 'tool' : d.name.includes('.') ? 'method' : 'fn', span, full: { s: d.span.s, e: d.body.span.e }, sig: fnSig({ ...d, name }), doc: d.doc }
      def.children = d.params.map((p) => ({ name: p.name, kind: 'param' as const, span: nameFrom(p.span, p.name), sig: `${p.name}: ${typeText(p.type)}`, typeText: typeText(p.type), doc: p.doc }))
      top.set(name, def)
      defOf.set(d, def)
      out.defs.push(def)
    } else if (d.k === 'type') {
      const span = nameAt(d.span, d.name)
      const def: Def = { name, kind: 'type', span, full: d.span, sig: typeSig({ ...d, name }), doc: d.doc, children: [] }
      if (d.def.k === 'struct') {
        const fs = d.def.fields.filter((f) => !f.name.startsWith('__')).map((f) => ({ name: f.name, kind: 'field' as const, span: nameFrom(f.span, f.name), sig: `${f.name}: ${typeText(f.type)}`, typeText: typeText(f.type), doc: f.doc, owner: name }))
        def.children = fs
        fieldsOf.set(name, fs)
      } else {
        for (const v of d.def.variants) {
          const vd: Def = { name: v.name, kind: 'variant', span: nameFrom(v.span, v.name), sig: `${v.name}${v.fields.length ? (v.positional ? `(${v.fields.map((f) => typeText(f.type)).join(', ')})` : ` { ${v.fields.map((f) => `${f.name}: ${typeText(f.type)}`).join(', ')} }`) : ''}  (${name})`, owner: name }
          vd.children = v.positional ? [] : v.fields.map((f) => ({ name: f.name, kind: 'field' as const, span: nameFrom(f.span, f.name), sig: `${f.name}: ${typeText(f.type)}`, typeText: typeText(f.type), doc: f.doc, owner: v.name }))
          def.children!.push(vd)
          variants.set(v.name, vd)
          fieldsOf.set(v.name, vd.children)
        }
      }
      userTypes.set(name, def)
      out.defs.push(def)
    } else if (d.k === 'const') {
      const m = /^(\s*let\s+)([A-Za-z_]\w*)/.exec(src.slice(d.span.s))
      const span = m ? { s: d.span.s + m[1].length, e: d.span.s + m[1].length + d.name.length } : nameFrom(d.span, d.name)
      const def: Def = { name, kind: 'const', span, full: d.span, sig: `let ${name} = ${src.slice(d.value.span.s, d.value.span.e)}` }
      top.set(name, def)
      defOf.set(d, def)
      out.defs.push(def)
    } else if (d.k === 'trait') {
      const span = nameAt(d.span, d.name)
      const def: Def = { name, kind: 'trait', span, full: d.span, sig: traitSig(d), doc: d.doc, children: [] }
      for (const m of d.methods) {
        const mm = /^fn\s+/.exec(src.slice(m.span.s))
        const at = m.span.s + (mm ? mm[0].length : 0)
        def.children!.push({ name: m.name, kind: 'method', span: { s: at, e: at + m.name.length }, full: m.span, sig: traitMethodSig(m), doc: m.doc, owner: name })
      }
      def.full = { s: d.span.s, e: d.methods.length ? d.methods[d.methods.length - 1].span.e + 1 : d.span.e }
      userTypes.set(name, def)
      out.defs.push(def)
    } else if (d.k === 'robot') {
      // `robot Arm = so101`: both a type (Robot<Arm>) and a callable name (Arm() opens one)
      const span = nameAt(d.span, d.name)
      const def: Def = { name, kind: 'type', span, full: d.span, sig: `robot ${name} = ${d.of}  (Arm() gives a Robot<${name}>)`.replace('Arm()', `${name}()`), doc: d.doc, children: [] }
      top.set(name, def)
      userTypes.set(name, def)
      defOf.set(d, def)
      out.defs.push(def)
    } else if (d.k === 'agent') {
      const span = nameAt(d.span, d.name)
      const def: Def = { name, kind: 'agent', span, full: { s: d.span.s, e: d.body.span.e }, sig: `agent ${name}`, doc: d.doc }
      top.set(name, def)
      defOf.set(d, def)
      out.defs.push(def)
    }
  }
  const lookupTop = (name: string, ns?: string): Def | undefined => {
    if (ns) {
      const own = top.get(`${ns}.${name}`) ?? userTypes.get(`${ns}.${name}`)
      if (own) return own
    }
    return top.get(name) ?? S.fns.get(name)
  }
  const lookupType = (name: string, ns?: string): Def | undefined => (ns && userTypes.get(`${ns}.${name}`)) || userTypes.get(name) || S.types.get(name)
  const lookupVariant = (name: string): Def | undefined => variants.get(name) ?? (S.types.get(name)?.kind === 'variant' ? S.types.get(name) : undefined)

  // 2. bodies, with scopes
  type Scope = Map<string, Def>
  let scopes: Scope[] = []
  let ns: string | undefined
  let typeParams = new Set<string>()
  const local = (name: string, kind: DefKind, span: Span, scopeEnd: number, typeText?: string): Def | undefined => {
    if (name === '_') return undefined
    const def: Def = { name, kind, span, scope: { s: span.e, e: scopeEnd }, sig: `${kind === 'var' ? 'var' : kind === 'param' ? '' : 'let'} ${name}`.trim(), typeText }
    scopes[scopes.length - 1].set(name, def)
    out.defs.push(def)
    ref(span, def)
    return def
  }
  const find = (name: string): Def | undefined => {
    for (let i = scopes.length - 1; i >= 0; i--) {
      const d = scopes[i].get(name)
      if (d) return d
    }
    return undefined
  }
  const inScope = <T>(f: () => T): T => {
    scopes.push(new Map())
    try {
      return f()
    } finally {
      scopes.pop()
    }
  }
  const typeExpr = (t: TypeExpr | undefined) => {
    if (!t) return
    if (t.k === 'array') return typeExpr(t.elem)
    if (t.k === 'fn') {
      t.params.forEach(typeExpr)
      return typeExpr(t.ret)
    }
    t.args.forEach(typeExpr)
    if (t.name === '()' || typeParams.has(t.name)) return
    ref(nameFrom(t.span, t.name), lookupType(t.name, ns))
  }
  // the later sides of an or-pattern (`C { r } | Q { r }`) bind the names the first side declared
  let orSide = false
  const bind = (name: string, span: Span, end: number, typeText?: string) => {
    if (orSide && name !== '_') ref(span, find(name))
    else local(name, 'let', span, end, typeText)
  }
  const pattern = (p: Pattern, end: number) => {
    if (p.k === 'bind') bind(p.name, nameFrom(p.span, p.name), end)
    else if (p.k === 'tuple') p.items.forEach((it) => pattern(it, end))
    else if (p.k === 'variant') {
      const vd = lookupVariant(p.name)
      ref(nameFrom(p.span, p.name), vd)
      for (const a of p.args) {
        if (a.field) {
          const fd = fieldsOf.get(p.name)?.find((f) => f.name === a.field)
          // `{ r }` names the field and binds it: the binding is the field's own name
          if (a.pat.k === 'bind' && a.pat.span.s === a.span.s) {
            bind(a.pat.name, nameFrom(a.pat.span, a.pat.name), end, fd?.typeText)
            continue
          }
          ref(nameFrom(a.span, a.field), fd)
        }
        pattern(a.pat, end)
      }
    }
  }
  const agentBody = (b: AgentBody) => {
    for (const x of [b.model, b.system, b.maxTurns, b.tokenBudget, b.code]) if (x) expr(x)
    for (const t of b.tools) ref(nameFrom(t.span, t.name), lookupTop(t.name, ns))
    for (const h of b.handlers) {
      inScope(() => {
        for (const p of h.params) local(p.name, 'param', nameFrom(p.span, p.name), h.body.span.e)
        expr(h.body)
      })
    }
  }
  const stmts = (list: Stmt[], end: number) => {
    for (const s of list) {
      if (s.k === 'expr') {
        expr(s.e)
        continue
      }
      typeExpr(s.type)
      expr(s.value)
      if (s.names) {
        // let (a, b) = pair: find each name in the source between `(` and `)`
        const text = src.slice(s.span.s, s.value.span.s)
        let at = text.indexOf('(') + 1
        for (const n of s.names) {
          const m = new RegExp(`\\b${n}\\b`).exec(text.slice(at))
          if (!m) continue
          const p = s.span.s + at + m.index
          local(n, s.mutable ? 'var' : 'let', { s: p, e: p + n.length }, end)
          at += m.index + n.length
        }
      } else local(s.name, s.mutable ? 'var' : 'let', nameAt(s.span, s.name), end, s.type ? typeText(s.type) : undefined)
    }
  }
  const expr = (e: Expr | undefined): void => {
    if (!e) return
    switch (e.k) {
      case 'ident': {
        const d = find(e.name) ?? lookupTop(e.name, ns) ?? lookupVariant(e.name) ?? (/^[A-Z]/.test(e.name) ? lookupType(e.name, ns) : undefined)
        ref(e.span, d)
        return
      }
      case 'str':
        for (const p of e.parts) if (typeof p !== 'string') expr(p)
        return
      case 'unary':
      case 'ref':
      case 'await':
      case 'try':
        return expr(e.e)
      case 'spawn':
      case 'approve':
        return expr(e.call)
      case 'labeled':
        return expr(e.value)
      case 'binary':
        expr(e.l)
        return expr(e.r)
      case 'call':
        expr(e.callee)
        e.args.forEach(expr)
        return
      case 'field': {
        // `util.add`: a module alias is not a value
        if (e.obj.k === 'ident' && modules.has(e.obj.name) && !find(e.obj.name)) {
          ref(nameAt(e.span, e.name), top.get(`${e.obj.name}.${e.name}`) ?? userTypes.get(`${e.obj.name}.${e.name}`))
          return
        }
        expr(e.obj)
        pend.push({ obj: e.obj, name: e.name, span: nameAt(e.span, e.name) })
        return
      }
      case 'index':
        expr(e.obj)
        return expr(e.idx)
      case 'structLit': {
        const short = e.name.split('.').pop()!
        const tn = e.name.includes('.') ? e.name : ns ? `${ns}.${e.name}` : e.name
        const td = userTypes.get(tn) ?? userTypes.get(e.name) ?? lookupVariant(e.name) ?? S.types.get(e.name)
        ref({ s: e.span.s + e.name.length - short.length, e: e.span.s + e.name.length }, td)
        const fields = fieldsOf.get(td?.kind === 'variant' ? td.name : (td?.name ?? ''))
        for (const f of e.fields) {
          const fd = fields?.find((x) => x.name === f.name)
          if (f.value.k === 'ident' && f.value.span.s === f.span.s) {
            // shorthand `{ x }`: the name is the field and the variable at once
            ref(f.span, find(f.name) ?? lookupTop(f.name, ns))
            continue
          }
          ref(nameFrom(f.span, f.name), fd)
          expr(f.value)
        }
        return
      }
      case 'array':
      case 'tuple':
        e.items.forEach(expr)
        return
      case 'if':
        expr(e.cond)
        expr(e.then)
        return expr(e.else)
      case 'match':
        expr(e.subject)
        for (let i = 0; i < e.arms.length; i++) {
          // `A | B => body` is one arm per side sharing one body: walk the body once
          let j = i
          while (j + 1 < e.arms.length && e.arms[j + 1].body === e.arms[i].body) j++
          inScope(() => {
            for (let k = i; k <= j; k++) {
              orSide = k > i
              pattern(e.arms[k].pat, e.arms[i].body.span.e)
            }
            orSide = false
            expr(e.arms[i].guard)
            expr(e.arms[i].body)
          })
          i = j
        }
        return
      case 'block':
        inScope(() => stmts(e.stmts, e.span.e))
        return
      case 'lambda':
        inScope(() => {
          for (const p of e.params) {
            typeExpr(p.type)
            local(p.name, 'param', nameFrom(p.span, p.name), e.span.e, p.type ? typeText(p.type) : undefined)
          }
          expr(e.body)
        })
        return
      case 'return':
        return expr(e.value)
      case 'assign':
        expr(e.target)
        return expr(e.value)
      case 'while':
        expr(e.cond)
        return expr(e.body)
      case 'for':
        expr(e.iter)
        expr(e.end)
        inScope(() => {
          const head = /^for\s+([A-Za-z_]\w*)(\s*,\s*([A-Za-z_]\w*))?/.exec(src.slice(e.span.s))
          if (head) {
            // `for x in xs`, or `for i, x in xs` with the index first
            const off = (word: string, from: number) => e.span.s + head[0].indexOf(word, from)
            if (e.index && head[3]) {
              const i = off(head[1], 3)
              local(e.index, 'let', { s: i, e: i + head[1].length }, e.body.span.e, 'int')
              const x = off(head[3], head[0].indexOf(',') + 1)
              local(e.name, 'let', { s: x, e: x + head[3].length }, e.body.span.e)
            } else {
              const x = off(head[1], 3)
              local(e.name, 'let', { s: x, e: x + head[1].length }, e.body.span.e, e.end ? 'int' : undefined)
            }
          }
          expr(e.body)
        })
        return
      case 'agent':
        return agentBody(e.body)
      default:
        return
    }
  }
  for (const d of decls) {
    ns = (d as { ns?: string }).ns
    scopes = [new Map()]
    typeParams = new Set()
    if (d.k === 'fn') {
      const def = defOf.get(d)!
      ref(def.span!, def)
      typeParams = new Set(d.typeParams)
      for (const bs of Object.values(d.bounds ?? {})) for (const b of bs) ref(b.span, lookupType(b.name, ns))
      d.params.forEach((p, i) => {
        typeExpr(p.type)
        const pd = def.children![i]
        pd.scope = { s: pd.span!.e, e: d.body.span.e }
        scopes[0].set(p.name, pd)
        ref(pd.span!, pd)
      })
      typeExpr(d.ret)
      const recv = d.name.includes('.') ? d.name.split('.')[0] : undefined
      if (recv) ref(nameFrom(nameAt(d.span, d.name), recv), lookupType(recv, ns))
      if (!d.extern) expr(d.body)
    } else if (d.k === 'type') {
      const def = userTypes.get(qualified(d))!
      ref(def.span!, def)
      typeParams = new Set(d.typeParams)
      const all = d.def.k === 'struct' ? d.def.fields : d.def.variants.flatMap((v) => v.fields)
      for (const f of all) typeExpr(f.type)
      for (const c of def.children ?? []) {
        ref(c.span!, c)
        for (const g of c.children ?? []) ref(g.span!, g)
      }
    } else if (d.k === 'const') {
      const def = defOf.get(d)!
      ref(def.span!, def)
      expr(d.value)
    } else if (d.k === 'agent') {
      const def = defOf.get(d)!
      ref(def.span!, def)
      agentBody(d.body)
    } else if (d.k === 'trait') {
      const def = userTypes.get(qualified(d))!
      ref(def.span!, def)
      typeParams = new Set(['Self'])
      d.methods.forEach((m, i) => {
        ref(def.children![i].span!, def.children![i])
        m.params.forEach((p) => typeExpr(p.type))
        typeExpr(m.ret)
      })
    } else if (d.k === 'test') expr(d.body)
  }
  ;(out as Analysis & { _fields: Map<string, Def[]>; _top: Map<string, Def>; _types: Map<string, Def> })._fields = fieldsOf
  ;(out as any)._top = top
  ;(out as any)._types = userTypes
}

/** The type the checker gave the expression at exactly this span. */
export function typeOfSpan(a: Analysis, span: Span): { type: string; t: Type } | undefined {
  return a.types.find((r) => r.span.s === span.s && r.span.e === span.e)
}

/** Fields and methods available on a value of type `t`. */
export function members(a: Analysis, t: Type): Def[] {
  const out: Def[] = []
  const recv = receiverName(t)
  const fields: Map<string, Def[]> = (a as any)._fields ?? new Map()
  const top: Map<string, Def> = (a as any)._top ?? new Map()
  if (t.k === 'struct' && !t.decl.prelude) out.push(...(fields.get(t.decl.name) ?? []))
  else if (t.k === 'struct') for (const f of t.fields) if (!f.name.startsWith('__')) out.push({ name: f.name, kind: 'field', sig: `${f.name}: ${typeStr(f.type)}`, doc: f.doc, std: true, owner: t.name })
  if (recv) {
    for (const [name, d] of top) if (name.startsWith(recv + '.')) out.push({ ...d, name: name.slice(recv.length + 1) })
    for (const [name, d] of std().fns) if (name.startsWith(recv + '.')) out.push({ ...d, name: name.slice(recv.length + 1) })
  }
  if (t.k === 'array') out.push({ name: 'len', kind: 'field', sig: 'len: int', doc: 'How many items the array holds.', std: true })
  if (t.k === 'string') out.push({ name: 'len', kind: 'field', sig: 'len: int', doc: 'How many bytes the string holds.', std: true })
  if (t.k === 'struct' && t.decl.prelude && (t.decl.name === 'Map' || t.decl.name === 'Set')) out.push({ name: 'len', kind: 'field', sig: 'len: int', doc: 'How many entries it holds.', std: true })
  if (t.k === 'agent') {
    for (const [n, s, doc] of [['reset', 'fn reset()', 'Forget the conversation.'], ['turns', 'fn turns(): int', 'Model turns so far.'], ['tokens', 'fn tokens(): int', 'Tokens used so far.'], ['try', 'fn try(prompt): Result<T, AgentError>', 'Ask, and get an Err instead of a panic when there is no answer.']]) out.push({ name: n, kind: 'method', sig: s, doc, std: true })
  }
  return out
}

function resolveMembers(a: Analysis, _decls: Decl[]): void {
  const pend = pendingMembers.get(a) ?? []
  for (const p of pend) {
    const r = typeOfSpan(a, p.obj.span)
    if (!r) continue
    const m = members(a, r.t).find((d) => d.name === p.name)
    if (!m) continue
    // members() hands out copies for methods; point the reference at the real declaration
    const top: Map<string, Def> = (a as any)._top
    const recv = receiverName(r.t)
    const real = (recv && top.get(`${recv}.${p.name}`)) || m
    a.refs.push({ span: p.span, def: real })
  }
}

// ── queries ──────────────────────────────────────────────────────────────
const inside = (span: Span, off: number) => off >= span.s && off <= span.e

/** The reference under the cursor: the smallest span holding `offset`. */
export function refAt(a: Analysis, offset: number): Ref | undefined {
  let best: Ref | undefined
  for (const r of a.refs) if (inside(r.span, offset) && (!best || r.span.e - r.span.s < best.span.e - best.span.s)) best = r
  return best
}

/** The type of a definition: from the checker at any of its uses, else from the source. */
export function typeOfDef(a: Analysis, def: Def): string | undefined {
  for (const r of a.refs) {
    if (r.def !== def) continue
    const t = typeOfSpan(a, r.span)
    if (t) return t.type
  }
  return def.typeText
}

export interface Hover {
  span: Span
  /** Markdown: a ```tin block with the signature or type, then the /// doc. */
  markdown: string
}

export function hover(a: Analysis, offset: number): Hover | undefined {
  const r = refAt(a, offset)
  if (r) {
    const d = r.def
    let head = d.sig
    if (d.kind === 'let' || d.kind === 'var' || d.kind === 'param') {
      const t = typeOfDef(a, d)
      head = `${d.kind === 'param' ? '' : d.kind + ' '}${d.name}${t ? ': ' + t : ''}`
    } else if (d.kind === 'field') {
      const t = typeOfSpan(a, r.span)
      if (t && !d.std) head = `${d.owner ? d.owner + '.' : ''}${d.name}: ${t.type}`
      else if (d.owner) head = `${d.owner}.${d.sig}`
    }
    return { span: r.span, markdown: '```tin\n' + head + '\n```' + (d.doc ? '\n\n' + d.doc : '') }
  }
  // no name here: the smallest typed expression under the cursor
  let best: Analysis['types'][number] | undefined
  for (const t of a.types) if (inside(t.span, offset) && (!best || t.span.e - t.span.s < best.span.e - best.span.s)) best = t
  if (best && best.t.k !== 'void') return { span: best.span, markdown: '```tin\n' + best.type + '\n```' }
  return undefined
}

export function definition(a: Analysis, offset: number): Def | undefined {
  const r = refAt(a, offset)
  return r?.def.span ? r.def : undefined
}

export function references(a: Analysis, offset: number): Span[] {
  const r = refAt(a, offset)
  if (!r) return []
  return a.refs.filter((x) => x.def === r.def).map((x) => x.span)
}

const IDENT = /^[A-Za-z_][A-Za-z0-9_]*$/

/** The edits that rename the name under the cursor, or an error to show. */
export function rename(a: Analysis, offset: number, to: string): { edits: Span[]; error?: undefined } | { error: string; edits?: undefined } {
  const r = refAt(a, offset)
  if (!r) return { error: 'no name here to rename' }
  if (r.def.std || !r.def.span) return { error: `'${r.def.name}' is part of the standard library` }
  if (r.def.kind === 'test') return { error: 'rename a test by editing its title' }
  if (!IDENT.test(to)) return { error: `'${to}' is not a name: use letters, digits and _` }
  if (KEYWORDS.includes(to)) return { error: `'${to}' is a keyword` }
  // a method or module-qualified name is renamed in its last part only
  const last = r.def.name.split('.').pop()!
  let family = new Set<Def>([r.def])
  if (r.def.kind === 'method') {
    // a method a trait asks for: the trait's declaration and every type's method of that name
    // must move together, or the types stop satisfying the trait
    const traits = a.defs.filter((d) => d.kind === 'trait' && d.children?.some((c) => c.name === last))
    const stdTrait = [...std().types.values()].find((t) => t.kind === 'trait' && t.sig.includes(`fn ${last}(`))
    if (stdTrait && !traits.length) return { error: `'${last}' is the method the standard trait ${stdTrait.name} asks for; renaming it would stop ${r.def.name.split('.')[0]} satisfying ${stdTrait.name}` }
    if (traits.length) {
      family = new Set([...traits.flatMap((t) => t.children!.filter((c) => c.name === last)), ...a.defs.filter((d) => d.kind === 'method' && !d.scope && d.name.split('.').pop() === last)])
      family.add(r.def)
    }
  }
  const spans = a.refs.filter((x) => family.has(x.def)).map((x) => x.span)
  for (const d of family) if (d.span && !a.refs.some((x) => x.def === d)) spans.push(d.span)
  const uniq = new Map<string, Span>()
  for (const s of spans) {
    const text = a.src.slice(s.s, s.e)
    const span = text === last ? s : text.endsWith(last) ? { s: s.e - last.length, e: s.e } : s
    uniq.set(`${span.s}:${span.e}`, span)
  }
  return { edits: [...uniq.values()].sort((x, y) => x.s - y.s) }
}

export interface Completion {
  label: string
  kind: DefKind | 'keyword'
  detail: string
  doc?: string
}

/**
 * What can be typed at `offset`. After `x.` it lists x's fields and methods. `a` should be an
 * analysis of the source with the half-typed member removed: see `completionSource`.
 */
export function complete(a: Analysis, offset: number, src = a.src): Completion[] {
  const before = src.slice(0, offset)
  const member = /([A-Za-z_][\w]*|\)|\]|"|\})\s*\.\s*([A-Za-z_]\w*)?$/.exec(before)
  const seen = new Set<string>()
  const out: Completion[] = []
  const add = (label: string, kind: Completion['kind'], detail: string, doc?: string) => {
    if (seen.has(label) || label.startsWith('__')) return
    seen.add(label)
    out.push({ label, kind, detail, doc })
  }
  if (member) {
    const dot = before.length - member[0].length + member[0].indexOf('.', member[1].length - 1)
    // the receiver: the largest typed expression that ends right before the dot
    let recv: Analysis['types'][number] | undefined
    for (const t of a.types) if (t.span.e === dot && (!recv || t.span.e - t.span.s > recv.span.e - recv.span.s)) recv = t
    if (!recv && member[1]) {
      // a module alias: `util.`
      const top: Map<string, Def> = (a as any)._top ?? new Map()
      const types: Map<string, Def> = (a as any)._types ?? new Map()
      for (const [n, d] of [...top, ...types]) if (n.startsWith(member[1] + '.')) add(n.slice(member[1].length + 1), d.kind, d.sig, d.doc)
      return out
    }
    if (recv) for (const d of members(a, recv.t)) add(d.name, d.kind, d.sig, d.doc)
    return out
  }
  for (const d of a.defs) {
    if (!d.scope || !(offset >= d.scope.s && offset <= d.scope.e)) continue
    add(d.name, d.kind, `${d.kind === 'var' ? 'var' : d.kind === 'param' ? 'param' : 'let'} ${d.name}${typeOfDef(a, d) ? ': ' + typeOfDef(a, d) : ''}`)
  }
  for (const d of a.defs) {
    if (d.scope || d.kind === 'test' || d.kind === 'method') continue
    add(d.name, d.kind, d.sig, d.doc)
    if (d.kind === 'type') for (const v of d.children ?? []) if (v.kind === 'variant') add(v.name, 'variant', v.sig)
  }
  for (const [n, d] of std().fns) if (!n.includes('.')) add(n, 'fn', d.sig, d.doc)
  for (const [n, d] of std().types) add(n, d.kind, d.sig, d.doc)
  for (const k of KEYWORDS) add(k, 'keyword', 'keyword')
  for (const t of ['int', 'float', 'bool', 'char', 'string', 'i64', 'Duration', 'Frequency', 'Angle', 'Agent', 'Task', 'Map']) add(t, 'type', 'built-in type')
  return out
}

/**
 * While someone types `p.na`, the file does not parse. For completion, analyze it with the
 * half-typed `.na` blanked out (same length, so every offset stays put).
 */
export function completionSource(src: string, offset: number): string {
  const before = src.slice(0, offset)
  const m = /\.\s*[A-Za-z_]?\w*$/.exec(before)
  if (!m) return src
  let end = offset
  while (end < src.length && /\w/.test(src[end])) end++
  const patched = src.slice(0, m.index) + ' '.repeat(end - m.index) + src.slice(end)
  if (parses(patched)) return patched
  // the line around it is unfinished too (`print(p.` with no `)` yet): keep only the receiver on
  // that line, at its own offsets, so the checker types it where it stands
  const recv = /[A-Za-z_]\w*(?:\([^()\n]*\)|\.[A-Za-z_]\w*|\[[^\[\]\n]*\])*$/.exec(src.slice(0, m.index))
  if (!recv) return patched
  const ls = src.lastIndexOf('\n', m.index - 1) + 1
  let le = src.indexOf('\n', offset)
  if (le < 0) le = src.length
  const keep = src.slice(recv.index, m.index)
  // a `}` later on the line closes a block that is still needed
  const line = ' '.repeat(recv.index - ls) + keep + src.slice(m.index, le).replace(/[^}]/g, ' ')
  const alone = src.slice(0, ls) + line + src.slice(le)
  return parses(alone) ? alone : patched
}

function parses(text: string): boolean {
  try {
    parse(text)
    return true
  } catch {
    return false
  }
}

/** The outline: top-level declarations, with fields, variants and parameters inside. */
export function symbols(a: Analysis): Def[] {
  return a.defs.filter((d) => !d.scope)
}

// ── semantic tokens (what a grammar can't know from the text alone) ──────
/** The token types `tin lsp` reports, in legend order; `tool` and `agent` are Tin's own (VS Code maps them to
 *  function/class through editors/vscode/package.json semanticTokenTypes). */
export const SEMANTIC_TYPES = ['function', 'method', 'type', 'interface', 'enumMember', 'property', 'variable', 'parameter', 'tool', 'agent'] as const
/** `guarded`: a tool a person approves before it runs, at its declaration and at every call. */
export const SEMANTIC_MODIFIERS = ['declaration', 'readonly', 'defaultLibrary', 'guarded'] as const

const SEMANTIC_OF: Partial<Record<DefKind, (typeof SEMANTIC_TYPES)[number]>> = {
  fn: 'function', method: 'method', tool: 'tool', type: 'type', trait: 'interface', variant: 'enumMember', field: 'property',
  const: 'variable', agent: 'agent', param: 'parameter', let: 'variable', var: 'variable',
}

export interface SemanticToken {
  span: Span
  type: number
  /** Bit set over SEMANTIC_MODIFIERS. */
  mods: number
}

/** Every name the checker resolved, coloured by what it names: declarations, then uses. Sorted, no overlaps. */
export function semanticTokens(a: Analysis): SemanticToken[] {
  const out = new Map<number, SemanticToken>()
  const add = (span: Span | undefined, def: Def, decl: boolean) => {
    const kind = SEMANTIC_OF[def.kind]
    if (!span || !kind || span.e <= span.s || out.has(span.s)) return
    let mods = 0
    if (decl) mods |= 1
    if (def.kind === 'const' || def.kind === 'let' || def.kind === 'param') mods |= 2
    if (def.std) mods |= 4
    if (def.kind === 'tool' && def.sig.startsWith('guarded ')) mods |= 8
    out.set(span.s, { span, type: SEMANTIC_TYPES.indexOf(kind), mods })
  }
  const walk = (ds: Def[]) => {
    for (const d of ds) {
      add(d.span, d, true)
      if (d.children) walk(d.children)
    }
  }
  walk(a.defs)
  for (const r of a.refs) add(r.span, r.def, r.def.span?.s === r.span.s)
  const sorted = [...out.values()].sort((x, y) => x.span.s - y.span.s)
  return sorted.filter((t, i) => i === 0 || t.span.s >= sorted[i - 1].span.e)
}
