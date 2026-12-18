// Loads Tin's own TypeScript sources (src/*.ts) as plain JavaScript.
//
// Node can run .ts directly, but it strips the types on every start: about 40 MB of
// memory and 25 ms per process. So the first run writes stripped copies to dist/js/
// (same line numbers, types replaced by spaces) and later runs import those. A stamp of
// every source's size and mtime decides when to strip again. TIN_JS_CACHE=0 imports the
// .ts files directly; so does any failure to strip or write.
// (built-ins through getBuiltinModule: an ESM \`import 'node:fs'\` alone costs ~2 MB of memory)
const { mkdirSync, readdirSync, readFileSync, renameSync, statSync, writeFileSync } = process.getBuiltinModule('node:fs')
const { fileURLToPath, pathToFileURL } = process.getBuiltinModule('node:url')
const { join } = process.getBuiltinModule('node:path')

// V8's code cache for the stripped modules (Node's own, keyed by each file's contents): ~10 ms less per \`tin\` start
// (BEST F10). TIN_JS_CACHE=0 turns it off with the stripped copies; NODE_COMPILE_CACHE picks its directory.
if (process.env.TIN_JS_CACHE !== '0') try { process.getBuiltinModule('node:module').enableCompileCache?.() } catch {}

const root = fileURLToPath(new URL('..', import.meta.url))
const src = join(root, 'src')
const out = join(root, 'dist', 'js')

function stampOf() {
  const files = readdirSync(src).filter((f) => f.endsWith('.ts')).sort()
  return JSON.stringify([process.version, ...files.map((f) => {
    const s = statSync(join(src, f))
    return `${f}:${s.size}:${s.mtimeMs}`
  })])
}

function build(stamp) {
  const { stripTypeScriptTypes } = process.getBuiltinModule('node:module')
  const warn = process.emitWarning
  process.emitWarning = () => {} // "stripTypeScriptTypes is experimental", once per build
  try {
    mkdirSync(out, { recursive: true })
    // parsed-prelude caches of older sources (src/prelude-cache.ts names them by the stamp, so they'd only pile up)
    for (const f of readdirSync(out)) if (/^prelude-.*\.v8$/.test(f)) try { process.getBuiltinModule('node:fs').rmSync(join(out, f)) } catch {}
    const tmp = `.${process.pid}.tmp`
    for (const f of readdirSync(src).filter((f) => f.endsWith('.ts'))) {
      const js = stripTypeScriptTypes(readFileSync(join(src, f), 'utf8'), { mode: 'strip' })
        .replace(/((?:from|import)\s*\(?\s*['"]\.{1,2}\/[^'"]*)\.ts(['"])/g, '$1.js$2')
      const dest = join(out, f.replace(/\.ts$/, '.js'))
      writeFileSync(dest + tmp, js)
      renameSync(dest + tmp, dest) // parallel builders write the same bytes; rename is atomic
    }
    writeFileSync(join(out, 'package.json') + tmp, '{"type":"module"}\n')
    renameSync(join(out, 'package.json') + tmp, join(out, 'package.json'))
    for (const [name, entries] of Object.entries(BUNDLES)) {
      let js
      try {
        js = bundle(entries)
      } catch {
        js = '' // an empty bundle: bundleUrl sees it and the modules load one by one
      }
      writeFileSync(join(out, name + '.js') + tmp, js)
      renameSync(join(out, name + '.js') + tmp, join(out, name + '.js'))
    }
    writeFileSync(join(out, 'stamp') + tmp, stamp)
    renameSync(join(out, 'stamp') + tmp, join(out, 'stamp'))
  } finally {
    process.emitWarning = warn
  }
}

/**
 * One-file bundles of the stripped modules, for the paths where memory matters: running a
 * compiled program needs the runtime and the model providers only, and one module costs less
 * to load than seven (about 2.5 MB less peak memory for \`hello\`). Each module becomes a
 * function scope that returns its exports; its static imports read them from the modules
 * before it. Only the forms Tin's sources use are handled (single-line named imports of
 * relative modules, \`export\` on declarations, \`export { x }\`); anything else throws and the
 * caller falls back to the separate files.
 */
const BUNDLES = { run: ['runtime', 'providers'] }
function bundle(entries) {
  const order = []
  const seen = new Set()
  const visit = (name) => {
    if (seen.has(name)) return
    seen.add(name)
    const js = readFileSync(join(out, name + '.js'), 'utf8')
    for (const m of js.matchAll(/^import \{[^}]*\} from '\.\/([a-z-]+)\.js'/gm)) visit(m[1])
    order.push([name, js])
  }
  entries.forEach(visit)
  const id = (name) => '__tin_' + name.replace(/-/g, '_')
  const parts = []
  for (const [name, js] of order) {
    const exports = []
    let body = js.replace(/^import \{([^}]*)\} from '\.\/([a-z-]+)\.js'/gm, (_, names, from) =>
      `const { ${names.split(',').map((n) => n.trim()).filter(Boolean).map((n) => n.replace(/\s+as\s+/, ': ')).join(', ')} } = ${id(from)}`)
    body = body.replace(/^export \{([^}]*)\}/gm, (_, names) => {
      for (const n of names.split(',').map((x) => x.trim()).filter(Boolean)) exports.push(n.replace(/\s+as\s+/, ' as '))
      return ''
    })
    body = body.replace(/^export ((?:async )?function\*? ?|class |const |let )([A-Za-z_$][\w$]*)/gm, (_, kw, n) => {
      exports.push(n)
      return kw + n
    })
    if (/^(import|export)\b/m.test(body)) throw new Error(`load.mjs: cannot bundle ${name}.js (an import or export form it does not know)`)
    const ret = exports.map((e) => (e.includes(' as ') ? `${e.split(' as ')[1]}: ${e.split(' as ')[0]}` : e)).join(', ')
    parts.push(`const ${id(name)} = (() => {\n${body}\nreturn { ${ret} }\n})()`)
  }
  const out_ = entries.map((e) => `export const { ${[...new Set(parts.length ? exportNames(order, e) : [])].join(', ')} } = ${id(e)}`)
  return `// generated by bin/load.mjs from dist/js/*.js: ${order.map(([n]) => n).join(', ')}\n${parts.join('\n')}\n${out_.join('\n')}\n`
}
function exportNames(order, name) {
  const js = order.find(([n]) => n === name)[1]
  const names = []
  for (const m of js.matchAll(/^export ((?:async )?function\*? ?|class |const |let )([A-Za-z_$][\w$]*)/gm)) names.push(m[2])
  for (const m of js.matchAll(/^export \{([^}]*)\}/gm)) for (const n of m[1].split(',').map((x) => x.trim()).filter(Boolean)) names.push(n.split(/\s+as\s+/).pop())
  return names
}

/** The URL of a bundle (see BUNDLES), or undefined when it can't be used: then import the modules one by one. */
export function bundleUrl(name) {
  if (process.env.TIN_JS_CACHE === '0') return undefined
  try {
    const url = srcUrl(BUNDLES[name][0])
    if (!url.endsWith('.js')) return undefined
    if (!statSync(join(out, name + '.js')).size) return undefined
    return pathToFileURL(join(out, name + '.js')).href
  } catch {
    return undefined
  }
}

/** The URL to import for src/<name>.ts: the stripped copy when it is current. */
export function srcUrl(name) {
  const ts = pathToFileURL(join(src, name + '.ts')).href
  if (process.env.TIN_JS_CACHE === '0') return ts
  try {
    const stamp = stampOf()
    let current = ''
    try { current = readFileSync(join(out, 'stamp'), 'utf8') } catch {}
    if (current !== stamp) build(stamp)
    return pathToFileURL(join(out, name + '.js')).href
  } catch {
    return ts
  }
}

export const load = (name) => import(srcUrl(name))
