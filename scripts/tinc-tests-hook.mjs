// The test suite with the compiler written in Tin in place of src/compiler.ts compile():
//
//   node --import ./scripts/tinc-tests-hook.mjs --test "tests/**/*.test.ts"      (needs build/tinc.wasm)
//   TIN_HOOK_LOG=<file>   one line per compile the Tin compiler could not take over (the option), answered by TypeScript
//
// This is how the tests move off the TypeScript compiler: a test that passes this way needs no change but its import
// when src/ goes. Transitional.
import { register } from 'node:module'

const impl = new URL('./tinc-tests-impl.mjs', import.meta.url).href
register('data:text/javascript,' + encodeURIComponent(`
export async function load(url, context, next) {
  const r = await next(url, context)
  if (url.endsWith('/src/compiler.ts')) {
    let src = String(r.source)
    src = src.replace('export function compile(', 'function __tsCompile(')
    src += "\\nimport { viaTinc as __viaTinc } from ${JSON.stringify(impl).replace(/"/g, "'")}\\nexport function compile(src, file = 'main.tin', options = {}) { return __viaTinc(src, file, options, __tsCompile, CompileError) }\\n"
    return { ...r, source: src }
  }
  return r
}`))
