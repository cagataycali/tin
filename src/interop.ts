// `import js "spec"` + `extern fn`: call JavaScript from Tin under tin run. A native build runs the same modules in a node
// process (src/wasi-interop.ts JS_BRIDGE, which finds and checks them with the words of loadImports: change both).
//
// Each import names an ES module: a relative path ("./mathx.mjs"), a Node built-in
// ("node:os") or a package installed next to the program ("lodash-es"). An `extern fn`
// declared inside `import js "m" { ... }` is answered by that module. Any other extern is
// answered by the one imported module that exports a function of that name: if none does,
// or several do, the program does not start. The
// arguments cross as plain data (JSON-shaped, checked against the Tin types on the way
// back), the same boundary tools use, and the function may be async.

import { existsSync, readFileSync } from 'node:fs'
import { createRequire } from 'node:module'
import { dirname, join, resolve } from 'node:path'
import { pathToFileURL } from 'node:url'
import type { Meta } from './ir.ts'

export type Externs = (name: string, args: Record<string, any>, context?: { signal: AbortSignal }) => Promise<any>

/** How `import mcp` reaches the person and the trace (src/mcp.ts ClientOptions). */
export type ImportOptions = import('./mcp.ts').ClientOptions

/**
 * An extern declared to return Result<T, string> turns a JavaScript throw into Err(message),
 * and its value into Ok(value). Any other extern's throw stops the program.
 */
export async function loadImports(meta: Meta, file: string, options: ImportOptions = {}): Promise<Externs | undefined> {
  const specs = meta.imports ?? []
  if (!specs.length) return undefined
  const modules: { spec: string; mod: Record<string, any> }[] = []
  for (const spec of specs) {
    if (spec.startsWith('mcp:')) {
      modules.push({ spec, mod: await mcpModule(spec, meta, file, options) })
      continue
    }
    if (spec.startsWith('py:')) {
      const { pyModule } = await import('./py.ts')
      modules.push({ spec, mod: await pyModule(spec, meta, file, NAMED) })
      continue
    }
    let url: string
    if (spec.startsWith('node:')) url = spec
    else if (spec.startsWith('.') || spec.startsWith('/')) {
      const path = resolve(dirname(file), spec)
      if (!existsSync(path)) throw new Error(`import js "${spec}": there is no file ${path}`)
      url = pathToFileURL(path).href
    } else {
      try {
        url = pathToFileURL(createRequire(resolve(file)).resolve(spec)).href
      } catch (e) {
        if ((e as any).code !== 'MODULE_NOT_FOUND') throw new Error(`import js "${spec}": ${(e as Error).message.split('\n')[0]}`)
        const listed = listedIn(dirname(resolve(file)), npmName(spec))
        const fix = listed ? `${listed} lists it; install its dependencies:  cd ${dirname(listed)} && npm install` : `install it next to the program:  npm install ${npmName(spec)}`
        throw new Error(`import js "${spec}": the npm package ${npmName(spec)} is not installed (no node_modules/${npmName(spec)} in ${dirname(resolve(file))} or a folder above it); ${fix}`)
      }
    }
    try {
      modules.push({ spec, mod: await import(url) })
    } catch (e) {
      throw new Error(`import js "${spec}": ${(e as Error).message.split('\n')[0]}`)
    }
  }
  // resolve every extern before anything runs, so a missing or ambiguous one fails early
  const answer = new Map<string, Record<string, any>>()
  for (const x of meta.externs ?? []) {
    if (x.module) {
      const m = modules.find((m) => m.spec === x.module)!
      if (typeof m.mod[x.name] !== 'function') throw new Error(`import js "${x.module}" has no exported function '${x.name}'`)
      answer.set(x.name, m.mod)
      continue
    }
    const found = modules.filter((m) => typeof m.mod[x.name] === 'function')
    if (!found.length) throw new Error(`no imported module exports a function '${x.name}' (imports: ${specs.join(', ')})`)
    if (found.length > 1) {
      const ty = (id: number): string => {
        const t: any = meta.types[id]
        return t.k === 'array' ? ty(t.elem) + '[]' : t.k === 'struct' || t.k === 'enum' ? t.name : t.k
      }
      const params = (meta.types[x.args] as any).fields.map((f: any) => `${f.name}: ${ty(f.type)}`).join(', ')
      const sig = `extern fn ${x.name}(${params})${x.ret >= 0 ? ': ' + ty(x.ret) : ''}`
      throw new Error(`'${x.name}' is exported by ${found.map((m) => `"${m.spec}"`).join(' and ')}; say which one answers it:\n  import js "${found[0].spec}" {\n    ${sig}\n  }`)
    }
    answer.set(x.name, found[0].mod)
  }
  return async (name, args, context) => {
    const mod = answer.get(name)
    if (!mod) throw new Error(`no imported module exports a function '${name}' (imports: ${specs.join(', ')})`)
    const found = { mod }
    const x = meta.externs?.find((e) => e.name === name)
    const ret = x && x.ret >= 0 ? meta.types[x.ret] : undefined
    const result = ret && ret.k === 'enum' && ret.base === 'Result'
    // MCP tools and Python functions take their arguments by name
    const call = () => (found.mod[name][NAMED] ? found.mod[name](args, context?.signal) : found.mod[name](...Object.values(args)))
    if (!result) return await call()
    try {
      return { type: 'Ok', value: await call() }
    } catch (e) {
      return { type: 'Err', value: e instanceof Error ? e.message : String(e) }
    }
  }
}

/** The nearest package.json at or above dir that lists pkg as a dependency, if any. */
function listedIn(dir: string, pkg: string): string | undefined {
  for (let d = dir; ; d = dirname(d)) {
    const p = join(d, 'package.json')
    if (existsSync(p)) {
      try {
        const j = JSON.parse(readFileSync(p, 'utf8'))
        if ([j.dependencies, j.devDependencies, j.optionalDependencies].some((x) => x && pkg in x)) return p
      } catch {}
    }
    if (dirname(d) === d) return undefined
  }
}

/** The package an import names: "@scope/pkg/sub" → "@scope/pkg", "pkg/sub" → "pkg". */
export const npmName = (spec: string): string => spec.split('/').slice(0, spec.startsWith('@') ? 2 : 1).join('/')

/** Marks a function of an mcp/py "module" that takes one object of named arguments. */
export const NAMED = Symbol('named arguments')

const typeName = (meta: Meta, id: number): string => {
  const t: any = meta.types[id]
  return t.k === 'array' ? typeName(meta, t.elem) + '[]' : t.k === 'struct' || t.k === 'enum' ? t.name : t.k
}

/** The plain-data kind of a Tin type, for comparing with a JSON Schema `type`. */
const jsonKind = (meta: Meta, id: number): string | undefined => {
  const t: any = meta.types[id]
  if (t.k === 'enum' && t.base === 'Option') return jsonKind(meta, t.variants[0].fields[0].type)
  return ({ int: 'integer', i64: 'integer', float: 'number', duration: 'number', frequency: 'number', angle: 'number', bool: 'boolean', string: 'string', array: 'array', struct: 'object' } as Record<string, string>)[t.k]
}

/**
 * `import mcp "command"`: start the server, list its tools, and check every extern that it
 * answers against the tool's input schema before the program runs.
 */
async function mcpModule(spec: string, meta: Meta, file: string, options: ImportOptions): Promise<Record<string, any>> {
  const { McpClient } = await import('./mcp.ts')
  const command = spec.slice(4)
  let client: InstanceType<typeof McpClient>
  try {
    client = await McpClient.start(command, dirname(resolve(file)), options)
  } catch (e) {
    throw new Error(`import mcp "${command}": ${(e as Error).message.split('\n').slice(0, 6).join('\n')}`)
  }
  // a Tin name answers the tool of the same name, or one spelled with - or . where Tin has _
  const norm = (n: string) => n.replace(/[-.]/g, '_')
  const mod: Record<string, any> = {}
  for (const tool of client.tools) {
    const name = norm(tool.name)
    const fn = async (args: Record<string, unknown>, signal?: AbortSignal) => {
      const x = meta.externs?.find((e) => e.name === name && (!e.module || e.module === spec))
      const ret: any = x && x.ret >= 0 ? meta.types[x.ret] : undefined
      const inner = ret?.k === 'enum' && ret.base === 'Result' ? meta.types[ret.variants[0].fields[0].type] : ret
      // drop absent Options: MCP servers expect a missing key, not null
      const sent = Object.fromEntries(Object.entries(args).filter(([, v]) => v !== null && v !== undefined))
      return client.call(tool.name, sent, !!inner && inner.k !== 'string', signal)
    }
    ;(fn as any)[NAMED] = true
    mod[name] = fn
  }
  for (const x of meta.externs ?? []) {
    if (x.module !== spec) continue
    const tool = client.tools.find((t) => norm(t.name) === x.name)
    const list = client.tools.map((t) => t.name).join(', ') || 'none'
    if (!tool) throw new Error(`import mcp "${command}": the server has no tool '${x.name}' (its tools: ${list})`)
    const params = (meta.types[x.args] as any).fields as { name: string; type: number }[]
    const props = tool.inputSchema?.properties ?? {}
    for (const req of tool.inputSchema?.required ?? []) {
      if (!params.some((p) => p.name === req)) throw new Error(`import mcp "${command}": tool '${tool.name}' needs the argument '${req}', which extern fn ${x.name} does not declare`)
    }
    for (const p of params) {
      const s: any = props[p.name]
      if (!s) throw new Error(`import mcp "${command}": tool '${tool.name}' has no argument '${p.name}' (it takes: ${Object.keys(props).join(', ') || 'nothing'})`)
      const want = jsonKind(meta, p.type)
      const have = Array.isArray(s.type) ? s.type : s.type ? [s.type] : []
      const fits = !want || !have.length || have.includes(want) || (want === 'integer' && have.includes('number'))
      if (!fits) throw new Error(`import mcp "${command}": argument '${p.name}' of '${tool.name}' is ${have.join(' | ')}, but extern fn ${x.name} declares it ${typeName(meta, p.type)}`)
    }
  }
  return mod
}
