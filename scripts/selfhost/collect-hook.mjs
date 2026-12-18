// Loaded with --import by scripts/selfhost-collect.mjs. Log each whole program the lexer
// sees once per test process. Ignore the old corpus itself and the fuzzer's own slice.
import { registerHooks } from 'node:module'
import { relative } from 'node:path'

export const collectTest = (f) => f.endsWith('.test.ts') && !f.startsWith('selfhost-') && f !== 'fuzz.test.ts' && f !== 'certify.test.ts'

const file = process.argv[1] && relative(process.cwd(), process.argv[1])
if (process.env.TIN_COLLECT && file?.startsWith('tests/') && collectTest(file.slice(6))) {
  registerHooks({
    load(url, context, next) {
      const r = next(url, context)
      if (!url.endsWith('/src/lexer.ts')) return r
      const src = String(r.source).replace('export function tokenize(', 'function __tokenize(')
      return { ...r, source: src + `
import { appendFileSync as __append } from 'node:fs'
const __seen = new Set()
export function tokenize(src, from = 0, to = src.length) {
  if (from === 0 && to === src.length && !__seen.has(src)) {
    __seen.add(src)
    __append(process.env.TIN_COLLECT, JSON.stringify(src) + '\\n')
  }
  return __tokenize(src, from, to)
}
` }
    },
  })
}
