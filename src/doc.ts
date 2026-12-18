// `tin doc`: API documentation from the source and its `///` comments.
//
// Every public declaration is listed with its signature as the compiler reads it: functions,
// tools (with whether they are guarded), types with their fields and variants, traits, agents
// and constants. Methods (`fn Vec.len`) sit under their type. A file's leading `//` comment block
// is its introduction. Names starting with `__` are internal and left out.
//
// Browser-safe: the docs site renders the same model inside its own layout.

import { parse } from './parser.ts'
import type { Decl, FnDecl } from './ast.ts'
import { fnSig, traitMethodSig, traitSig, typeSig, typeText } from './analysis.ts'

export interface DocItem {
  kind: 'fn' | 'tool' | 'type' | 'trait' | 'agent' | 'const' | 'method' | 'field' | 'variant'
  name: string
  /** Anchor id, unique in the module. */
  id: string
  sig: string
  doc?: string
  guarded?: boolean
  children: DocItem[]
}

export interface DocModule {
  /** As given: `geometry/vec.tin`. */
  file: string
  /** The import name: the file name without `.tin` (`lib` stands for the package). */
  name: string
  intro?: string
  items: DocItem[]
}

/** The documentation model of one file. Throws the parser's error on a file that does not parse. */
export function docModule(src: string, file: string, name = file.replace(/^.*\//, '').replace(/\.tin$/, '')): DocModule {
  const decls = parse(src)
  const lead = /^(?:[ \t]*\/\/(?!\/)[^\n]*\n)+/.exec(src)
  const intro = lead ? lead[0].split('\n').map((l) => l.replace(/^\s*\/\/ ?/, '')).join('\n').trim() : undefined
  const items: DocItem[] = []
  const types = new Map<string, DocItem>()
  const methods: FnDecl[] = []
  const hidden = (n: string) => n.split('.').some((p) => p.startsWith('__'))
  for (const d of decls as Decl[]) {
    if (d.k === 'import' || d.k === 'test' || hidden(d.name)) continue
    if (d.k === 'fn') {
      if (d.name.includes('.')) {
        methods.push(d)
        continue
      }
      items.push({ kind: d.tool ? 'tool' : 'fn', name: d.name, id: `fn.${d.name}`, sig: fnSig(d), doc: d.doc, guarded: d.guarded || undefined, children: [] })
    } else if (d.k === 'type') {
      const item: DocItem = { kind: 'type', name: d.name, id: `type.${d.name}`, sig: typeSig(d), doc: d.doc, children: [] }
      if (d.def.k === 'struct') {
        for (const f of d.def.fields) if (!hidden(f.name)) item.children.push({ kind: 'field', name: f.name, id: `${d.name}.${f.name}`, sig: `${f.name}: ${typeText(f.type)}`, doc: f.doc, children: [] })
      } else {
        for (const v of d.def.variants) {
          const sig = !v.fields.length ? v.name : v.positional ? `${v.name}(${v.fields.map((f) => typeText(f.type)).join(', ')})` : `${v.name} { ${v.fields.map((f) => `${f.name}: ${typeText(f.type)}`).join(', ')} }`
          item.children.push({ kind: 'variant', name: v.name, id: `${d.name}.${v.name}`, sig, children: [] })
        }
      }
      types.set(d.name, item)
      items.push(item)
    } else if (d.k === 'trait') {
      const item: DocItem = { kind: 'trait', name: d.name, id: `trait.${d.name}`, sig: traitSig(d), doc: d.doc, children: [] }
      for (const m of d.methods) item.children.push({ kind: 'method', name: m.name, id: `${d.name}.${m.name}`, sig: traitMethodSig(m), doc: m.doc, children: [] })
      items.push(item)
    } else if (d.k === 'agent') {
      const tools = d.body.tools.map((t) => t.name)
      items.push({ kind: 'agent', name: d.name, id: `agent.${d.name}`, sig: `agent ${d.name}${tools.length ? ` { tools: [${tools.join(', ')}] }` : ''}`, doc: d.doc, children: [] })
    } else if (d.k === 'const') {
      items.push({ kind: 'const', name: d.name, id: `const.${d.name}`, sig: `let ${d.name} = ${src.slice(d.value.span.s, d.value.span.e)}`, children: [] })
    }
  }
  // methods go under their type; methods on types from elsewhere (string, Array, ...) get a group
  for (const m of methods) {
    const recv = m.name.slice(0, m.name.indexOf('.'))
    let owner = types.get(recv)
    if (!owner) {
      owner = { kind: 'type', name: recv, id: `type.${recv}`, sig: `methods on ${recv}`, children: [] }
      types.set(recv, owner)
      items.push(owner)
    }
    owner.children.push({ kind: 'method', name: m.name.slice(recv.length + 1), id: m.name, sig: fnSig(m), doc: m.doc, guarded: m.guarded || undefined, children: [] })
  }
  return { file, name, intro, items }
}

// ── rendering ────────────────────────────────────────────────────────────
const esc = (s: string) => s.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;')

/** The small Markdown a `///` comment may use: paragraphs, `- ` lists, `code`, **bold**, [links](url). */
export function markdown(text: string): string {
  const inline = (s: string) =>
    esc(s)
      .replace(/`([^`]+)`/g, '<code>$1</code>')
      .replace(/\*\*([^*]+)\*\*/g, '<strong>$1</strong>')
      .replace(/\[([^\]]+)\]\((https?:\/\/[^)\s]+|#[\w.-]+|\.{0,2}\/[^)\s]*)\)/g, '<a href="$2">$1</a>')
  const out: string[] = []
  for (const block of text.trim().split(/\n\s*\n/)) {
    const lines = block.split('\n')
    if (lines.every((l) => /^\s*- /.test(l))) out.push('<ul>' + lines.map((l) => `<li>${inline(l.replace(/^\s*- /, ''))}</li>`).join('') + '</ul>')
    else out.push(`<p>${inline(lines.join(' '))}</p>`)
  }
  return out.join('\n')
}

const LABEL: Record<DocItem['kind'], string> = { fn: 'fn', tool: 'tool', type: 'type', trait: 'trait', agent: 'agent', const: 'const', method: 'method', field: 'field', variant: 'variant' }

/** How a signature is printed: escaped text here; the docs site passes its highlighter. */
type Code = (src: string) => string

function itemHtml(item: DocItem, depth: number, code: Code = esc): string {
  const tag = depth === 0 ? 'h3' : 'h4'
  const badge = `<span class="kind kind-${item.kind}">${item.guarded ? 'guarded ' : ''}${LABEL[item.kind]}</span>`
  const head = `<${tag} id="${esc(item.id)}">${badge} <a class="anchor" href="#${esc(item.id)}">${esc(item.name)}</a></${tag}>`
  const sig = item.sig.startsWith('methods on ') ? '' : `<pre class="doc-sig"><code>${code(item.sig)}</code></pre>`
  const doc = item.doc ? `<div class="doc">${markdown(item.doc)}</div>` : ''
  const kids = item.children.length ? `<div class="members">${item.children.map((c) => itemHtml(c, depth + 1, code)).join('\n')}</div>` : ''
  return `<section class="item depth-${depth}">${head}\n${sig}${doc}${kids}</section>`
}

/** One module as an HTML fragment (no page around it). */
export function moduleHtml(m: DocModule, code: Code = esc): string {
  const intro = m.intro ? `<div class="intro">${markdown(m.intro)}</div>` : ''
  const toc = m.items.length ? `<ul class="toc">${m.items.map((i) => `<li><a href="#${esc(i.id)}">${esc(i.name)}</a> <span class="kind">${LABEL[i.kind]}</span></li>`).join('')}</ul>` : '<p>Nothing public in this file.</p>'
  return `<article class="tin-doc"><h2 id="${esc(m.name)}"><code>${esc(m.file)}</code></h2>${intro}${toc}${m.items.map((i) => itemHtml(i, 0, code)).join('\n')}</article>`
}

const CSS = `body{font:16px/1.55 system-ui,sans-serif;max-width:52rem;margin:2rem auto;padding:0 1rem;color:#1d1d1f;background:#fff}
@media (prefers-color-scheme:dark){body{color:#e8e8ea;background:#151517}pre.doc-sig{background:#222226!important}a{color:#8cb4ff}}
pre.doc-sig{background:#f4f4f6;padding:.6rem .8rem;border-radius:6px;overflow-x:auto;margin:.3rem 0}code{font:.92em ui-monospace,Menlo,monospace}
.kind{font:600 .7rem ui-monospace,monospace;text-transform:uppercase;letter-spacing:.04em;opacity:.65;margin-right:.35rem}
.members{margin-left:1.2rem;border-left:2px solid #8884;padding-left:1rem}.anchor{color:inherit;text-decoration:none}
h3{margin-top:2rem}h4{margin:1.1rem 0 .2rem}.toc{columns:2}nav a{margin-right:1rem}`

/** A full, self-contained page: the files given, with links between them. */
export function pageHtml(modules: DocModule[], title: string, current?: DocModule): string {
  const nav = modules.length > 1 ? `<nav>${modules.map((m) => `<a href="${esc(m.name)}.html">${esc(m.name)}</a>`).join('')}</nav>` : ''
  const body = current ? moduleHtml(current) : modules.map((m) => moduleHtml(m)).join('\n')
  return `<!doctype html>\n<html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>${esc(title)}</title><style>${CSS}</style></head>\n<body><header><h1>${esc(title)}</h1>${nav}</header>\n${body}\n<footer><p>Generated by <code>tin doc</code>.</p></footer></body></html>\n`
}
