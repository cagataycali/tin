// npm run build:wasi-shim — rebuild the committed WASI artifacts (needs cargo and wasm-tools; users need neither):
//   src/wasi-shim.wasm         the shim on WASI preview 1   (--target wasi --preview1)
//   src/wasi-shim-p2.wasm      the shim on WASI 0.2         (--target wasi)
//   src/tinhost-shim.wasm      the shim on the Tin Host ABI (`tinhost.*` imports) for hosts that are not WASI: --native (src/native/abi.c + tinhost.c)
//   src/tinhost-serve-shim.wasm the same for a `server` (exports tin_serve(req), routed by the module's __tin_serve)
//   src/wasi-shim-p2-http.wasm WASI 0.2 + wasi:http/outgoing-handler (--target wasi of programs using fetch()/http())
//   src/wasi-shim-sqlite.wasm, src/wasi-shim-p2-sqlite.wasm  preview 1 / WASI 0.2 with SQLite compiled in (std/sqlite):
//                              also needs wasi-sdk (WASI_SDK_PATH or ~/.tin/wasi-sdk-*) and `sh scripts/install-native.sh sqlite`
//   src/wasi-p2[-http]-template.wasm  the component around a linked module, with its core module cut out:
//                              src/wasi.ts componentize() puts each program's module back in. The wrapper only
//                              depends on the shim's imports and exports, which are the same for every program.
import { execFileSync } from 'node:child_process'
import { copyFileSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { compile } from '../src/compiler.ts'
import { compileWasiServer } from '../src/wasi-serve.ts'
import { linkWasi, parseModule, shimDataEnd, TEMPLATE_HOLE } from '../src/wasi.ts'

const root = join(dirname(fileURLToPath(import.meta.url)), '..')
const shimDir = join(root, 'wasi-shim')
const out = join(shimDir, 'target/wasm32-unknown-unknown/release/tin_wasi_shim.wasm')
const cargo = (...features: string[]) =>
  execFileSync('cargo', ['build', '--release', ...(features.length ? ['--no-default-features', '--features', features.join(',')] : [])], { cwd: shimDir, stdio: 'inherit' })

cargo()
copyFileSync(out, join(root, 'src/wasi-shim.wasm'))
cargo('abi')
copyFileSync(out, join(root, 'src/tinhost-shim.wasm'))
cargo('abiserve')
copyFileSync(out, join(root, 'src/tinhost-serve-shim.wasm'))
cargo('serve')
copyFileSync(out, join(root, 'src/wasi-shim-p2-serve.wasm'))
cargo('http')
copyFileSync(out, join(root, 'src/wasi-shim-p2-http.wasm'))
cargo('p2')
copyFileSync(out, join(root, 'src/wasi-shim-p2.wasm'))
cargo('p1', 'sqlite')
copyFileSync(out, join(root, 'src/wasi-shim-sqlite.wasm'))
cargo('p2', 'sqlite')
copyFileSync(out, join(root, 'src/wasi-shim-p2-sqlite.wasm'))

function template(shimFile: string, flavor: 'p2' | 'p2http' | 'p2serve' | 'p2sql', world: string, templateFile: string): number {
const shim = new Uint8Array(readFileSync(join(root, shimFile)))
const tinMod = flavor === 'p2serve'
  ? compileWasiServer('server T grants [net.listen] {\n  get "/" (req) => ""\n}\n', 'template.tin', { dataStart: shimDataEnd(parseModule(shim)), tableStart: parseModule(shim).tables[0]?.limits.min ?? 0 }).wasm
  : compile('fn main() {}\n', 'template.tin', { dataStart: shimDataEnd(parseModule(shim)) }).wasm
const core = linkWasi(tinMod, flavor, shim)
const dir = mkdtempSync(join(tmpdir(), 'tin-template-'))
writeFileSync(join(dir, 'core.wasm'), core)
const tools = (...args: string[]) => execFileSync('wasm-tools', args, { cwd: dir, stdio: 'inherit' })
tools('component', 'embed', join(shimDir, 'wit'), '--world', world, '--features', 'cli-exit-with-code', 'core.wasm', '-o', 'embedded.wasm')
tools('component', 'new', 'embedded.wasm', '-o', 'component.wasm')
const component = new Uint8Array(readFileSync(join(dir, 'component.wasm')))

// top-level sections of the component: find the core module section that holds our module
const leb = (b: Uint8Array, at: number) => {
  let v = 0, shift = 0, byte
  do { byte = b[at++]; v += (byte & 0x7f) * 2 ** shift; shift += 7 } while (byte & 0x80)
  return [v, at]
}
const same = (a: Uint8Array, b: Uint8Array) => a.length >= b.length && b.every((x, i) => a[i] === x)
let at = 8, hole: [number, number] | undefined
while (at < component.length) {
  const start = at
  const id = component[at++]
  const [size, body] = leb(component, at)
  at = body + size
  if (id === 1 && same(component.subarray(body, at), core)) { hole = [start, at]; break }
}
if (!hole) throw new Error('wasm-tools component new did not embed the linked module as-is')
const template = new Uint8Array([...component.subarray(0, hole[0]), ...TEMPLATE_HOLE, ...component.subarray(hole[1])])
writeFileSync(join(root, templateFile), template)
return template.length
}
const t = template('src/wasi-shim-p2.wasm', 'p2', 'tin', 'src/wasi-p2-template.wasm')
const ts = template('src/wasi-shim-p2-serve.wasm', 'p2serve', 'tin-serve', 'src/wasi-p2-serve-template.wasm')
const th = template('src/wasi-shim-p2-http.wasm', 'p2http', 'tin-http', 'src/wasi-p2-http-template.wasm')
const tq = template('src/wasi-shim-p2-sqlite.wasm', 'p2sql', 'tin', 'src/wasi-p2-sqlite-template.wasm')
console.log(`shim p1 ${readFileSync(join(root, 'src/wasi-shim.wasm')).length} B, p2 ${readFileSync(join(root, 'src/wasi-shim-p2.wasm')).length} B, p2-http ${readFileSync(join(root, 'src/wasi-shim-p2-http.wasm')).length} B, templates ${t} / ${th} / ${ts} / ${tq} B, sqlite p1 ${readFileSync(join(root, 'src/wasi-shim-sqlite.wasm')).length} B, p2 ${readFileSync(join(root, 'src/wasi-shim-p2-sqlite.wasm')).length} B`)
