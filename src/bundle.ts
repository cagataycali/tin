// The joining of a program's files, for any host: `import "./other.tin"`, `import "std/x"` and package imports become
// one source before compiling. Node reads files from disk (src/modules.ts); the playground has the std modules and the
// files of the example it opened. Browser-safe: no Node built-ins.
//
// The files are joined into one source: the main file first, at its own offsets (so `tin fix` positions stay right),
// then each imported file once, in the order they are first imported. Every file shares one namespace, as if it were one
// file; a name defined twice is the usual "already defined" error. `segments` lets errors point at the right file and line.

import { TinError } from './errors.ts'
import { tokenize } from './lexer.ts'
import { STD_SOURCES } from './std-sources.ts'

/** The files of one host. Paths are whatever `resolve` returns. */
export interface BundleHost {
  /** An absolute path from `parts`, as node:path resolve does. */
  resolve(...parts: string[]): string
  dirname(path: string): string
  /** The path as messages name it. */
  shown(path: string): string
  /** A file's text; throws when there is none. */
  read(path: string): string
  /** `import "pkg/file"` from the program `main`: the file it names and the module name it gets. */
  packageImport(main: string, spec: string): { file: string; alias: string }
}

export interface Segment {
  file: string
  start: number
  end: number
  /** The file was imported with \`as ns\`: its top-level names are \`ns.name\`. */
  ns?: string
  /** A \`std/...\` module: its code calls the standard library's functions, whatever the program names its own. */
  std?: boolean
}

/** Files of the standard library live in STD_SOURCES, not on disk: their paths start with this. */
const STD = 'std:'
const stdKey = (spec: string) => (spec.endsWith('.tin') ? spec : spec + '.tin')

const IMPORT = /^import[ \t]+"([^"\r\n]+)"(?:[ \t]+as[ \t]+([A-Za-z_][A-Za-z0-9_]*))?[ \t]*$/gm
interface FileImport { spec: string; alias?: string; at: number }

/** Keep offsets intact while taking out whole-line imports. A prompt or a block comment can contain
 * an exact copy of an import. Only ask the lexer when a candidate follows a possible multiline opener. */
export function fileImports(src: string): { text: string; imports: FileImport[] } {
  const imports: FileImport[] = []
  // Imports usually occupy only the first few lines. Leave the rest of a large file untouched.
  let last = src.startsWith('import') ? 0 : -1
  for (let i = src.indexOf('\nimport'); i >= 0; i = src.indexOf('\nimport', i + 1)) last = i + 1
  if (last < 0) return { text: src, imports }
  const end = src.indexOf('\n', last)
  const head = end < 0 ? src : src.slice(0, end)
  const opener = head.search(/\/\*|r#?"/)
  let starts: Set<number> | undefined
  const text = head.replace(IMPORT, (line, spec: string, alias: string | undefined, at: number) => {
    if (at && src[at - 1] !== '\n') return line
    if (opener >= 0 && opener < at) {
      if (!starts) {
        starts = new Set()
        // The last candidate may itself be inside a multiline token. Retry with its closing delimiter.
        for (const part of [head, src]) {
          try {
            for (const t of tokenize(part)) if (t.text === 'import') starts.add(t.s)
            break
          } catch (e) {
            if (!(e instanceof TinError)) throw e
            if (part.length === src.length) break // the compiler reports lexical errors
          }
        }
      }
      if (!starts.has(at)) return line
    }
    imports.push({ spec, alias, at })
    return ' '.repeat(line.length)
  })
  return { text: imports.length ? text + src.slice(head.length) : src, imports }
}

/** Names a module alias may not take: they already mean something before a dot. */
const RESERVED = new Set(['string', 'int', 'i64', 'float', 'bool', 'Array', 'Map', 'Option', 'Result', 'Agent', 'Task', 'Duration', 'Frequency', 'Angle', 'std'])

export function bundleWith(host: BundleHost, file: string, src: string): { src: string; segments: Segment[] } {
  const { resolve, dirname } = host
  /** A path for messages. */
  const shown = (p: string) => (p.startsWith(STD) ? p.slice(STD.length) : host.shown(p))
  const seen = new Set<string>([resolve(file)])
  /** How each file was imported: '' flat, or its alias. */
  const how = new Map<string, string>([[resolve(file), '']])
  const parts: { file: string; text: string; ns?: string; std?: boolean }[] = []
  const visit = (path: string, text: string) => {
    const { text: blanked, imports } = fileImports(text)
    for (let { spec, alias } of imports) {
      let target: string
      if (path.startsWith(STD) && spec.startsWith('./')) {
        // a std module importing a sibling, e.g. std/anthropic.tin → ./models/common.tin
        const dir = path.slice(STD.length).split('/').slice(0, -1).join('/')
        target = STD + dir + '/' + spec.slice(2)
        if (!(target.slice(STD.length) in STD_SOURCES)) throw new Error(`${shown(path)}: cannot import "${spec}": no such std file`)
      } else if (spec.startsWith('.')) {
        if (!spec.endsWith('.tin')) throw new Error(`${shown(path)}: import "${spec}": a file import ends in .tin, like import "./util.tin"; for JavaScript write import js "${spec}"`)
        target = resolve(dirname(path), spec)
      } else if (spec.endsWith('.tin') && !spec.includes('/')) {
        throw new Error(`${shown(path)}: import "${spec}": a file import starts with ./ — write import "./${spec}"`)
      } else if (spec.startsWith('std/') && !spec.includes('..')) {
        // the standard library written in Tin: import "std/anthropic" is std/anthropic.tin, named anthropic
        const key = stdKey(spec)
        if (!(key in STD_SOURCES) || key.startsWith('std/models/')) {
          const mods = Object.keys(STD_SOURCES).filter((k) => !k.startsWith('std/models/')).map((k) => '"' + k.slice(0, -4) + '"')
          throw new Error(`${shown(path)}: import "${spec}": no such std module; std modules: ${mods.join(', ') || 'none'}`)
        }
        target = STD + key
        alias ??= key.slice(0, -4).split('/').pop()!
      } else if (!/^(?:@[a-z0-9][a-z0-9-]*\/[a-z][a-z0-9_-]*|[a-z][a-z0-9_-]*)(\/[A-Za-z0-9_./-]+)?$/.test(spec) || spec.includes('..')) {
        throw new Error(`${shown(path)}: import "${spec}": a Tin import is a relative path to a .tin file (import "./util.tin") or a package from tin.toml (import "geometry/vec"); for JavaScript write import js "${spec}"`)
      } else {
        // a package from tin.toml: import "geometry/vec" is geometry's vec.tin, named vec
        let found: { file: string; alias: string }
        try {
          found = host.packageImport(file, spec)
        } catch (e) {
          throw new Error(`${shown(path)}: ${(e as Error).message}`)
        }
        target = found.file
        alias ??= found.alias
      }
      const as = alias ?? ''
      if (as && (RESERVED.has(as) || /^[A-Z]/.test(as))) {
        throw new Error(`${shown(path)}: import "${spec}" as ${as}: a module name is lowercase and not a built-in type name`)
      }
      if (how.has(target) && how.get(target) !== as) {
        const was = how.get(target) ? `as ${how.get(target)}` : 'without a name'
        throw new Error(`${shown(path)}: "${spec}" is imported ${as ? 'as ' + as : 'without a name'} here but ${was} elsewhere; import a file one way`)
      }
      for (const [t, a] of how) if (as && a === as && t !== target) throw new Error(`${shown(path)}: two different files are imported as ${as}`)
      how.set(target, as)
      if (!seen.has(target)) {
        seen.add(target)
        let body: string
        try {
          body = target.startsWith(STD) ? STD_SOURCES[target.slice(STD.length)] : host.read(target)
        } catch {
          throw new Error(`${shown(path)}: cannot import "${spec}": no such file`)
        }
        pending.push([target, body])
      }
    }
    parts.push({ file: path === resolve(file) ? file : shown(path), text: blanked, ns: how.get(path) || undefined, std: path.startsWith(STD) })
  }
  const pending: [string, string][] = []
  visit(resolve(file), src)
  while (pending.length) {
    const [p, t] = pending.shift()!
    visit(p, t)
  }
  if (parts.length === 1) return { src: parts[0].text, segments: [] }
  if (parts[0].ns) throw new Error(`${file}: the main file cannot be imported with a name`)
  const segments: Segment[] = []
  let out = ''
  for (const part of parts) {
    if (out) out += '\n'
    segments.push({ file: part.file, start: out.length, end: out.length + part.text.length, ...(part.ns ? { ns: part.ns } : {}), ...(part.std ? { std: true } : {}) })
    out += part.text
  }
  return { src: out, segments }
}
