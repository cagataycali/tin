#!/usr/bin/env node
// Builds bench/browser/dist: the browser subset of the benchmarks (fib, sieve, mandelbrot, nbody),
// ready to serve from any static server. No bundler: the Tin runtime's TypeScript is turned into
// plain JavaScript with Node's own type stripper, and each Tin program is compiled to .wasm by the
// real compiler.
//   node bench/browser/build.mjs     (npm run bench:browser)
import { mkdirSync, readFileSync, writeFileSync, rmSync, copyFileSync } from 'node:fs'
import { join, dirname } from 'node:path'
import { fileURLToPath } from 'node:url'
import { stripTypeScriptTypes } from 'node:module'
import { compile } from '../../src/compiler.ts'

// stripTypeScriptTypes is marked experimental; the warning is noise for a build script
const warn = process.emitWarning
process.emitWarning = (w, ...a) => (String(w).includes('stripTypeScriptTypes') ? undefined : warn.call(process, w, ...a))

const here = dirname(fileURLToPath(import.meta.url))
const root = join(here, '..', '..')
const dist = join(here, 'dist')
export const NAMES = ['fib', 'sieve', 'mandelbrot', 'nbody']

rmSync(dist, { recursive: true, force: true })
mkdirSync(join(dist, 'runtime'), { recursive: true })

// the runtime and every module it imports at run time (type-only imports are erased)
const seen = new Set()
function emit(file) {
  if (seen.has(file)) return
  seen.add(file)
  const ts = readFileSync(join(root, 'src', file), 'utf8')
  let js = stripTypeScriptTypes(ts, { mode: 'strip' })
  js = js.replace(/from '\.\/([\w-]+)\.ts'/g, (_, m) => {
    emit(`${m}.ts`)
    return `from './${m}.js'`
  })
  writeFileSync(join(dist, 'runtime', file.replace(/\.ts$/, '.js')), `// generated from src/${file} by bench/browser/build.mjs; do not edit\n` + js)
}
emit('runtime.ts')

const latest = JSON.parse(readFileSync(join(root, 'bench', 'results', 'latest.json'), 'utf8'))
const manifest = []
for (const name of NAMES) {
  const dir = join(root, 'bench', 'programs', name)
  const tin = readFileSync(join(dir, 'main.tin'), 'utf8')
  const { wasm } = compile(tin, `${name}.tin`)
  writeFileSync(join(dist, `${name}.wasm`), wasm)
  copyFileSync(join(dir, 'main.js'), join(dist, `${name}.js`))
  copyFileSync(join(dir, 'main.tin'), join(dist, `${name}.tin`))
  const native = latest.programs.find((p) => p.name === name)
  manifest.push({
    name,
    title: (tin.match(/^\/\/ (.*)/) ?? [])[1] ?? name,
    wasm: `${name}.wasm`,
    js: `${name}.js`,
    tin: `${name}.tin`,
    expected: native?.output ?? null,
  })
}
writeFileSync(join(dist, 'manifest.json'), JSON.stringify({ built: new Date().toISOString(), programs: manifest }, null, 2) + '\n')
for (const f of ['index.html', 'race.mjs', 'worker.mjs']) copyFileSync(join(here, f), join(dist, f))
console.log(`bench/browser/dist: ${manifest.length} programs, runtime from ${seen.size} modules`)
