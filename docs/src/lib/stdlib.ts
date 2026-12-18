// The standard library page is generated from the library's own source
// (src/prelude.ts), parsed with the real parser. Signatures cannot drift.
// The one-line descriptions (src/std-notes.ts) are the only hand-written part; a function
// without one is still listed, with its signature alone.

import { parse } from '../../../src/parser.ts'
import { PRELUDE } from '../../../src/prelude.ts'
import type { FnDecl, TraitDecl, TypeDecl, TypeExpr } from '../../../src/ast.ts'
import { STD_NOTES as NOTES } from '../../../src/std-notes.ts'


function typeText(t: TypeExpr): string {
  if (t.k === 'array') return (t.elem.k === 'fn' ? `(${typeText(t.elem)})` : typeText(t.elem)) + '[]'
  if (t.k === 'fn') return `(${t.params.map(typeText).join(', ')}) => ${typeText(t.ret)}`
  if (t.name === '()') return `(${t.args.map(typeText).join(', ')})` // a tuple: (K, V), as it is written
  return t.name + (t.args.length ? `<${t.args.map(typeText).join(', ')}>` : '')
}

export function signature(d: FnDecl): string {
  const generics = d.typeParams.length ? `<${d.typeParams.map((p) => (d.bounds?.[p] ? `${p}: ${d.bounds[p].map((b) => b.name).join(' + ')}` : p)).join(', ')}>` : ''
  const params = d.params.map((p) => `${p.name}: ${(p as any).inout ? 'inout ' : ''}${typeText(p.type)}`).join(', ')
  return `fn ${d.name}${generics}(${params})${d.ret ? ': ' + typeText(d.ret) : ''}`
}

export function typeSignature(d: TypeDecl): string {
  const generics = d.typeParams.length ? `<${d.typeParams.join(', ')}>` : ''
  if (d.def.k === 'struct') return `type ${d.name}${generics} = { ${d.def.fields.filter((f) => !f.name.startsWith('__')).map((f) => `${f.name}: ${typeText(f.type)}`).join(', ')} }`
  const variants = d.def.variants.map((v) => (!v.fields.length ? v.name : v.positional ? `${v.name}(${v.fields.map((f) => typeText(f.type)).join(', ')})` : `${v.name} { ${v.fields.map((f) => `${f.name}: ${typeText(f.type)}`).join(', ')} }`))
  return `type ${d.name}${generics} = ${variants.join(' | ')}`
}

export interface Entry {
  name: string
  decl: string
  note?: string
}
export interface Section {
  id: string
  title: string
  entries: Entry[]
}

/** The public standard library, grouped by the section comments in its source. */
export function stdlib(): Section[] {
  const headers = [...PRELUDE.matchAll(/^\/\/ ── (.+?) ─+$/gm)].map((m) => ({ at: m.index!, title: m[1] }))
  const sections: Section[] = []
  const sectionAt = (pos: number): Section | undefined => {
    const header = [...headers].reverse().find((h) => h.at < pos)
    if (!header || header.title.startsWith('runtime support')) return undefined
    const title = header.title.replace(/:.*$/, '').trim()
    const pretty = title[0].toUpperCase() + title.slice(1)
    let section = sections.find((s) => s.title === pretty)
    if (!section) sections.push((section = { id: pretty.toLowerCase().replace(/[^a-z]+/g, '-'), title: pretty, entries: [] }))
    return section
  }
  for (const d of parse(PRELUDE, true)) {
    if (d.k === 'fn') {
      const method = d.name.split('.').pop()!
      if (d.name.startsWith('__') || d.name.endsWith('__') || method.startsWith('__')) continue
      sectionAt(d.span.s)?.entries.push({ name: d.name, decl: signature(d), note: NOTES[d.name] ?? d.doc })
    } else if (d.k === 'trait') {
      const methods = d.methods.map((m) => `fn ${m.name}(${m.params.map((p) => `${p.name}: ${typeText(p.type)}`).join(', ')})${m.ret ? ': ' + typeText(m.ret) : ''}`)
      sectionAt(d.span.s)?.entries.push({ name: d.name, decl: `trait ${d.name} { ${methods.join('; ')} }`, note: NOTES[d.name] ?? d.doc })
    } else if (d.k === 'type' && !d.name.endsWith('__')) {
      // Option and Result are declared before the first section; Map inside its own
      const section = sectionAt(d.span.s)
      if (section) section.entries.unshift({ name: d.name, decl: typeSignature(d), note: d.name === 'Map' ? 'An insertion-ordered hash map: `get`, `set` and `has` take constant time on average (from 8 entries on; smaller maps are scanned). Keys are compared with `==`; a type with its own `equals` should also define `hash` (an `int` that is equal for equal keys), or lookups fall back to a scan. `m[k]` reads (panics if k is missing) and `m[k] = v` sets. `for k, v in m` walks it in insertion order; `keys()`, `values()` and `entries()` copy it out.' : d.doc })
    }
  }
  return sections
}

/** Types and constants declared ahead of the first section. */
export function coreTypes(): Entry[] {
  const out: Entry[] = []
  for (const d of parse(PRELUDE, true)) {
    if (d.k === 'type' && (d.name === 'Option' || d.name === 'Result' || d.name === 'AgentError')) {
      const notes: Record<string, string> = {
        Option: 'A value that may be missing. Tin has no null.',
        Result: 'The outcome of something that can fail. Tin has no exceptions.',
        AgentError: 'Why an agent call gave no answer, from A.try(prompt).',
      }
      out.push({ name: d.name, decl: typeSignature(d), note: notes[d.name] })
    }
  }
  return out
}
