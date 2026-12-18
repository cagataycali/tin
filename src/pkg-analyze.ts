// What a package is, as the compiler sees it: its public API (every top-level item, with signatures), what its code
// can reach (capabilities), its docs, and its compile errors. Pure (no node:*): the tin.ad registry runs this on every
// upload (cloud/pkg.ts) and the CLI runs the same thing on the bytes it downloaded, so neither trusts the other.
//
// A package is checked the way its users import it: each file nothing else in the package imports is an entry, imported
// `as <file name>` (lib.tin as the package name), and every fn that is not generic is checked as if it were called.

import { fileImports } from './bundle.ts'
import { compile, CompileError } from './compiler.ts'
import { ANSWERED_BY, NOT_ON_WASI, VOICE, importNames } from './wasi-imports.ts'
import { docModule, type DocItem, type DocModule } from './doc.ts'
import { STD_SOURCES } from './std-sources.ts'
import type { Api } from './pkg-semver.ts'

export interface PackageAnalysis {
  caps: string[]
  /** run: it checks; wasi / native: true, or what the build would refuse (the shims' host-import rules, src/wasi-imports.ts) */
  targets: Record<string, true | string>
  api: Api
  docs: DocModule[]
  errors: string[]
}

/** posix join + normalize, refusing to climb out of the package */
function join(dir: string, rel: string): string | null {
  const out: string[] = dir ? dir.split('/') : []
  for (const part of rel.split('/')) {
    if (part === '.' || part === '') continue
    if (part === '..') {
      if (!out.length) return null
      out.pop()
    } else out.push(part)
  }
  return out.join('/')
}
const dirOf = (p: string) => p.split('/').slice(0, -1).join('/')

/** A package's import name for a file: lib.tin is the package itself, src/x.tin and x.tin are x. */
export function aliasOf(path: string, pkg: string): string {
  const base = path.split('/').pop()!.replace(/\.tin$/, '')
  return (base === 'lib' ? pkg.replace(/^@[^/]+\//, '') : base).replace(/[^A-Za-z0-9_]/g, '_').replace(/^[^a-z]/, 'p')
}

/**
 * `files`: path → source of the package's .tin files. `deps`: package name → (path → source) for the packages it
 * depends on (resolved from the registry), so `import "dep/x"` checks against the real dependency.
 */
export function analyzePackage(files: Record<string, string>, pkg: string, deps: Record<string, Record<string, string>> = {}): PackageAnalysis {
  const errors: string[] = []
  const docs: DocModule[] = []
  const api: Api = {}
  const tin = Object.keys(files).filter((p) => p.endsWith('.tin') && !/(^|\/)(tests?|examples?)\//.test(p)).sort()
  const sources = new Map(tin.map((p) => [p, fileImports(files[p])]))
  for (const p of tin) {
    try {
      const m = docModule(sources.get(p)!.text, p, aliasOf(p, pkg))
      docs.push(m)
      const put = (item: DocItem, prefix: string) => {
        // an agent is called with a string and its reply is typed by the caller, so its shape is its tools and whether it is a voice agent
        const voice = item.kind === 'agent' && new RegExp(`^\\s*voice\\s+agent\\s+${item.name}\\b`, 'm').test(files[p]) ? 'voice ' : ''
        api[`${prefix}${item.id}`] = voice + item.sig
        for (const c of item.children) put(c, prefix)
      }
      for (const item of m.items) put(item, `${p}#`)
    } catch (e) {
      const at = (e as { span?: { s: number } }).span?.s
      const before = at === undefined ? '' : files[p].slice(0, at)
      const where = at === undefined ? '' : `:${before.split('\n').length}:${at - before.lastIndexOf('\n')}`
      errors.push(`${p}${where}: ${(e as Error).message.split('\n')[0]}`)
    }
  }
  if (errors.length) return { caps: [], targets: {}, api, docs, errors }
  // which files are imported by other files of the package (they are not entries)
  const imported = new Set<string>()
  const resolve = (from: string, spec: string): { key: string; src: string } | string => {
    if (spec.startsWith('std/')) {
      const k = spec.endsWith('.tin') ? spec : spec + '.tin'
      return k in STD_SOURCES ? { key: 'std:' + k, src: STD_SOURCES[k] } : `no std module ${spec}`
    }
    if (from.startsWith('std:') && spec.startsWith('./')) {
      const k = join(dirOf(from.slice(4)), spec)
      return k && k in STD_SOURCES ? { key: 'std:' + k, src: STD_SOURCES[k] } : `no std file ${spec}`
    }
    if (spec.startsWith('.')) {
      if (from.startsWith('dep:')) {
        const [, name, ...rest] = from.split(':')
        const k = join(dirOf(rest.join(':')), spec)
        return k && deps[name]?.[k] !== undefined ? { key: `dep:${name}:${k}`, src: deps[name][k] } : `${name} has no file ${spec}`
      }
      const k = join(dirOf(from), spec)
      if (k === null) return `import "${spec}" leaves the package`
      return files[k] !== undefined ? { key: k, src: files[k] } : `no file ${k} in the package`
    }
    // a dependency: "name/sub" or "@scope/name/sub"
    const parts = spec.split('/')
    const name = spec.startsWith('@') ? parts.slice(0, 2).join('/') : parts[0]
    const sub = (spec.startsWith('@') ? parts.slice(2) : parts.slice(1)).join('/') || 'lib'
    const d = deps[name]
    if (!d) return `import "${spec}": ${name} is not in [dependencies]`
    for (const k of [sub + '.tin', 'src/' + sub + '.tin']) if (d[k] !== undefined) return { key: `dep:${name}:${k}`, src: d[k] }
    return `import "${spec}": ${name} has no ${sub}.tin`
  }
  for (const p of tin) {
    for (const { spec } of sources.get(p)!.imports) {
      const r = resolve(p, spec)
      if (typeof r !== 'string' && !r.key.includes(':')) imported.add(r.key)
    }
  }
  const entries = tin.filter((p) => !imported.has(p))
  // bundle: like src/modules.ts, over the in-memory files
  const how = new Map<string, string>()
  const parts: { file: string; text: string; ns?: string }[] = []
  const pending: [string, string][] = []
  const root = '__package__.tin'
  const used = new Set<string>()
  const rootSrc = entries.map((p) => {
    let a = aliasOf(p, pkg)
    while (used.has(a)) a += '_'
    used.add(a)
    return `import "./${p}" as ${a}`
  }).join('\n') + '\n'
  const visit = (path: string, text: string) => {
    const { text: blanked, imports } = path === root ? fileImports(text) : sources.get(path) ?? fileImports(text)
    for (const { spec, alias } of imports) {
      const r = path === root ? { key: spec.slice(2), src: files[spec.slice(2)] } : resolve(path, spec)
      if (typeof r === 'string') {
        errors.push(`${path}: ${r}`)
        continue
      }
      const as = alias ?? (r.key.startsWith('std:') ? r.key.slice(4, -4).split('/').pop()! : r.key.startsWith('dep:') ? aliasOf(r.key.split(':').pop()!, r.key.split(':')[1]) : '')
      if (how.has(r.key) && how.get(r.key) !== as) errors.push(`${path}: "${spec}" is imported ${as ? 'as ' + as : 'without a name'} here and another way elsewhere; import a file one way`)
      if (!how.has(r.key)) {
        how.set(r.key, as)
        pending.push([r.key, r.src])
      }
    }
    parts.push({ file: path.startsWith('dep:') ? path.slice(4).replace(':', '/') : path, text: blanked, ns: how.get(path) || undefined })
  }
  visit(root, rootSrc)
  while (pending.length) {
    const [p, t] = pending.shift()!
    visit(p, t)
  }
  if (errors.length) return { caps: [], targets: {}, api, docs, errors }
  const segments: { file: string; start: number; end: number; ns?: string; std?: boolean }[] = []
  let src = ''
  for (const part of parts) {
    if (src) src += '\n'
    // a std module is the library's code, as src/bundle.ts marks it: it may name the library's __ functions
    segments.push({ file: part.file, start: src.length, end: src.length + part.text.length, ...(part.ns ? { ns: part.ns } : {}), ...(part.file.startsWith('std:') ? { std: true } : {}) })
    src += part.text
  }
  try {
    const own = segments.filter((g) => tin.includes(g.file))
    const r = compile(src, root, { library: (at: number) => own.some((g) => at >= g.start && at <= g.end), segments, readFile: () => 'embed() is not checked in a package upload' })
    const caps = r.capabilities
    // what the package's own functions reach, through its dependencies too
    const start = r.capabilities.prog.funcs.filter((f) => f.user && f.exportName)
    const all = new Set(caps.capabilities(caps.reach(start, false).keys()))
    // and its agents and tools, as `tin caps` reports them (an agent's model, a guarded tool's exec): critic B9
    const ownNames = new Set(docs.flatMap((d) => d.items.filter((i) => i.kind === 'agent' || i.kind === 'tool').map((i) => i.name)))
    const mine = (n: string) => ownNames.has(n.split('.').pop()!)
    const rep = caps.report()
    for (const a of rep.agents) if (mine(a.name)) for (const c of a.capabilities) all.add(c)
    for (const t of rep.tools) if (mine(t.name)) for (const c of t.capabilities) all.add(c)
    const capList = [...all].sort()
    return { caps: capList, targets: targetsOf(importNames(r.wasm), capList), api, docs, errors }
  } catch (e) {
    if (e instanceof CompileError) return { caps: [], targets: {}, api, docs, errors: e.diagnostics.map((d) => `${d.file}:${d.line}:${d.col}: ${d.message}`) }
    return { caps: [], targets: {}, api, docs, errors: [String((e as Error)?.message ?? e)] }
  }
}

/** tin build lowers these for hosts without JavaScript (src/wasi-agents.ts compileNoJs): not a reason to refuse a target. */
const LOWERED = new Set(['agent_ask', 'agent_try', 'agent_save', 'agent_restore', 'json_decode'])
/** A native build answers these itself (src/wasi-voice.ts): voice agents and audio. */
const NATIVE_LOWERED = new Set(VOICE)

/**
 * Where a package works. A target refused by tin build says what it lacks; one it builds for but where a capability the
 * package needs is missing at run time says that too (exec() on WASI answers "running programs is not available here").
 */
export function targetsOf(imports: string[], caps: string[] = []): Record<string, true | string> {
  const refused = (answered: Set<string>, own = new Set<string>()) => [...new Set(imports.filter((n) => NOT_ON_WASI[n] && !LOWERED.has(n) && !answered.has(n) && !own.has(n)).map((n) => NOT_ON_WASI[n]))]
  const wasi = refused(ANSWERED_BY.p2http!)
  const native = refused(ANSWERED_BY.abi!, NATIVE_LOWERED)
  const wasiNote = wasi.length ? `not yet: ${wasi.join(', ')}` : caps.includes('proc') ? 'builds, but exec() is not available on WASI' : true
  return { run: true, wasi: wasiNote, native: native.length ? `not yet: ${native.join(', ')}` : true }
}
