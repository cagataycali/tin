// Loaded with --import by scripts/selfhost-collect.mjs: wraps src/lexer.ts tokenize() so every whole
// source it sees is appended (as one JSON string per line) to the file in $TIN_COLLECT.
import { register } from 'node:module'
register('data:text/javascript,' + encodeURIComponent(`
export async function load(url, context, next) {
  const r = await next(url, context)
  if (url.endsWith('/src/lexer.ts')) {
    let src = String(r.source)
    src = src.replace('export function tokenize(', 'function __tokenize(')
    src += "\\nimport { appendFileSync as __a } from 'node:fs'\\nexport function tokenize(src, from = 0, to = src.length) { if (from === 0 && to === src.length) __a(process.env.TIN_COLLECT, JSON.stringify(src) + '\\\\n'); return __tokenize(src, from, to) }\\n"
    return { ...r, source: src }
  }
  return r
}`))
