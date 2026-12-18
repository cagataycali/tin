// node names.mjs program.tin linked.wasm : "index name" for the functions of a native build, where index is the N of
// wasm2c's w2c_tin_fN. The names come from compiling the program again (with its imports) and reading the name section;
// the linked module adds the shim's imports in front, so N = index in the named module + the difference in imports.
import { readFileSync } from 'node:fs'
import { resolve } from 'node:path'
import { compileNoJs } from '../../../src/wasi-agents.ts'
import { bundle } from '../../../src/modules.ts'

const [file, linked] = process.argv.slice(2)
const j = bundle(resolve(file), readFileSync(file, 'utf8'))
const r = compileNoJs(j.src, resolve(file), { segments: j.segments, backtrace: true, dataStart: 0x100000 })
const m = new WebAssembly.Module(r.wasm)
const imports = (x) => WebAssembly.Module.imports(x).filter((i) => i.kind === 'function').length
const offset = imports(new WebAssembly.Module(readFileSync(linked))) - imports(m)
const b = new Uint8Array(WebAssembly.Module.customSections(m, 'name')[0])
let p = 0
const u = () => { let r = 0, s = 0, c; do { c = b[p++]; r |= (c & 127) << s; s += 7 } while (c & 128); return r }
while (p < b.length) {
  const id = b[p++], len = u(), end = p + len
  if (id === 1) for (let i = 0, n = u(); i < n; i++) { const ix = u(), l = u(); console.log(ix + offset, new TextDecoder().decode(b.subarray(p, p + l))); p += l }
  p = end
}
