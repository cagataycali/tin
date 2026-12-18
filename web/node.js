// compile() for Node build scripts (the sites, benches): the compiler written in Tin, build/tinc.wasm, through
// web/tinc.js. Plain JavaScript. The module is made by `sh bootstrap.sh`; TIN_COMPILER_WASM names another.
import { existsSync, readdirSync, readFileSync, statSync } from 'node:fs'
import { fileURLToPath } from 'node:url'
import { createCompiler, CompileError } from './tinc.js'

export { CompileError }

let tin
export function compiler() {
  if (tin) return tin
  const named = process.env.TIN_COMPILER_WASM
  const path = named || fileURLToPath(new URL('../build/tinc.wasm', import.meta.url))
  if (!existsSync(path)) throw new Error(`no compiler at ${path}: run  sh bootstrap.sh  (it writes build/tinc.wasm)`)
  // a module older than its sources would build yesterday's language
  if (!named) {
    const dir = fileURLToPath(new URL('../compiler/', import.meta.url))
    const newer = readdirSync(dir).find((f) => f.endsWith('.tin') && statSync(dir + f).mtimeMs > statSync(path).mtimeMs)
    if (newer) throw new Error(`build/tinc.wasm is older than compiler/${newer}: run  sh bootstrap.sh`)
  }
  return (tin = createCompiler(readFileSync(path)))
}

export const compile = (src, file, options) => compiler().compile(src, file, options)
export const check = (src, file, options) => compiler().check(src, file, options)
