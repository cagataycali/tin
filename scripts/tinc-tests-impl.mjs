// compile() of src/compiler.ts, answered by web/tinc.js over build/tinc.wasm (see scripts/tinc-tests-hook.mjs).
import { appendFileSync } from 'node:fs'
import { compiler, CompileError as WebError } from '../web/node.js'

const TAKES = new Set(['serve', 'tests', 'action', 'poison', 'segments'])

const note = (why) => { if (process.env.TIN_HOOK_LOG) appendFileSync(process.env.TIN_HOOK_LOG, `${why}\t${process.argv[1] ?? ''}\n`) }

export function viaTinc(src, file, options, tsCompile, TsError) {
  const other = Object.keys(options).find((k) => options[k] !== undefined && options[k] !== false && !TAKES.has(k))
  if (other) { note('option ' + other); return tsCompile(src, file, options) }
  const asked = process.env.TIN_POISON === '1' ? { ...options, poison: true } : options
  let made
  try {
    made = compiler().compile(src, file, asked)
  } catch (e) {
    if (!(e instanceof WebError)) throw e
    if (e.status === 3) { note('unsupported: ' + e.message.split('\n')[0]); return tsCompile(src, file, options) }
    throw new TsError(e.message, e.diagnostic, e.diagnostics)
  }
  let real
  const ts = () => (real ??= tsCompile(src, file, options))
  const capabilities = new Proxy(made.capabilities, {
    get(t, k) {
      if (k in t || typeof k === 'symbol' || k === 'then') return t[k]
      // the TypeScript Capabilities object has more than the compiler in JavaScript offers: TypeScript's, and say so
      note('capabilities.' + String(k))
      const c = ts().capabilities
      return typeof c[k] === 'function' ? c[k].bind(c) : c[k]
    },
  })
  // meta.types as Tin writes them (typeNames): only the TypeScript back end for hosts without JavaScript (src/wasi-*.ts)
  // reads it, and that goes with src/: `tin build --target wasi` and `--native` do its work in compiler/*.tin
  return { wasm: made.wasm, meta: made.meta, capabilities, get typeNames() { note('typeNames'); return ts().typeNames } }
}
