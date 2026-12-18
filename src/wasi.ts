// `tin build --target wasi`: link a Tin module with the WASI host shim into one .wasm.
//
// A Tin module imports its host functions as `tin.<name>` (src/host.ts). Under `tin run`
// JavaScript answers them. For WASI they are answered by `src/wasi-shim.wasm`, a small
// module written in Rust (wasi-shim/) whose exports `tin_<name>` call WASI directly.
// This file is a static linker for exactly those two modules:
//
//   functions  [shim's WASI imports][Tin's functions][shim's functions]
//   tables     [Tin's table][shim's table]       (so no function pointer moves)
//   globals    [Tin's globals][shim's globals]
//   memory     one, the shim's: its stack and data sit low, Tin's data starts above them
//   exports    memory, _start (the shim's: it calls Tin's main)
//
// Every index in both code sections is rewritten by a small instruction walker.

import { existsSync, readFileSync } from 'node:fs'
import { fileURLToPath } from 'node:url'

// next to this file in src/, or two levels up when bin/load.mjs runs the stripped copy in dist/js/
/**
 * Which shim (wasi-shim/, one OS backend per build):
 * - `p2`: WASI 0.2 (wasi:cli/io/clocks/random@0.2.6) — `--target wasi`, wrapped into a component by componentize();
 * - `p2serve`: a `server` (src/wasi-serve.ts) as a wasi:http/incoming-handler component for `wasmtime serve`;
 * - `p2http`: `p2` plus wasi:http/outgoing-handler — `--target wasi` for programs that use fetch() or http() (run with `wasmtime run -S http`);
 * - `wasi`: WASI preview 1 — `--target wasi --preview1`;
 * - `abi`: only the Tin Host ABI v1 `tinhost.*` imports (wasi-shim/src/host_abi.rs).
 * - `wasisql` / `p2sql`: `wasi` / `p2` with SQLite compiled in (std/sqlite; wasi-shim/build.rs), only for programs that use it.
 */
export type { ShimFlavor } from './wasi-imports.ts'
import { ANSWERED_BY, NOT_ON_WASI, POLICY, MESH, SQLITE, NATIVE_ONLY, TCP, UDP, WSP, type ShimFlavor } from './wasi-imports.ts'
export { ANSWERED_BY, NOT_ON_WASI, POLICY, MESH, SQLITE, NATIVE_ONLY, TCP, UDP, WSP }
const SHIM_FILE: Record<ShimFlavor, string> = { wasi: 'wasi-shim.wasm', p2: 'wasi-shim-p2.wasm', p2http: 'wasi-shim-p2-http.wasm', p2serve: 'wasi-shim-p2-serve.wasm', abi: 'tinhost-shim.wasm', abiserve: 'tinhost-serve-shim.wasm', wasisql: 'wasi-shim-sqlite.wasm', p2sql: 'wasi-shim-p2-sqlite.wasm' }
const TEMPLATE_FILE: Partial<Record<ShimFlavor, string>> = { p2: 'wasi-p2-template.wasm', p2http: 'wasi-p2-http-template.wasm', p2serve: 'wasi-p2-serve-template.wasm', p2sql: 'wasi-p2-sqlite-template.wasm' }
const findFile = (name: string) => {
  const paths = ['./' + name, '../../src/' + name].map((p) => fileURLToPath(new URL(p, import.meta.url)))
  return paths.find((p) => existsSync(p)) ?? paths[0]
}

/** The shim with SQLite for a `--target wasi` build (wasi → wasisql, p2 → p2sql), when the program uses std/sqlite. */
import { Reader, parseModule, walk, WasiLinkError, type Kind, type Limits, type Module } from './wasm-read.ts'
export { parseModule, WasiLinkError }

export function sqliteFlavor(tinWasm: Uint8Array, flavor: ShimFlavor): ShimFlavor {
  if (flavor !== 'wasi' && flavor !== 'p2') return flavor
  return parseModule(tinWasm).imports.some((i) => i.module === 'tin' && i.name === 'sqlite_open') ? (flavor === 'wasi' ? 'wasisql' : 'p2sql') : flavor
}

const uleb = (n: number): number[] => {
  const out: number[] = []
  do {
    let byte = n & 0x7f
    n = Math.floor(n / 128)
    if (n) byte |= 0x80
    out.push(byte)
  } while (n)
  return out
}
const vec = (items: number[][]): number[] => [...uleb(items.length), ...items.flat()]
const nameBytes = (s: string) => { const b = [...new TextEncoder().encode(s)]; return [...uleb(b.length), ...b] }
const section = (id: number, body: number[]): number[] => [id, ...uleb(body.length), ...body]


type Remap = Partial<Record<Kind, (i: number) => number>>
/** Copy an expression, rewriting every index through `remap`. */
function relocate(expr: Uint8Array, remap: Remap): number[] {
  const out: number[] = []
  let copied = 0
  const r = new Reader(expr)
  walk(r, (kind, at, end, value) => {
    const f = remap[kind]
    if (!f) return
    out.push(...expr.subarray(copied, at))
    const v = f(value)
    // a block type index is a signed LEB (s33): keep the sign bit clear
    out.push(...(kind === 'type' && expr[at - 1] !== 0x11 && expr[at - 1] !== 0x13 ? sleb33(v) : uleb(v)))
    copied = end
  })
  if (r.at !== expr.length) throw new WasiLinkError('trailing bytes after an expression')
  out.push(...expr.subarray(copied))
  return out
}
const sleb33 = (n: number): number[] => {
  const out: number[] = []
  for (;;) {
    const byte = n & 0x7f
    n = Math.floor(n / 128)
    if (n === 0 && !(byte & 0x40)) return out.push(byte), out
    out.push(byte | 0x80)
  }
}

const shimCache: Partial<Record<ShimFlavor, Uint8Array>> = {}
export function shimBytes(flavor: ShimFlavor = 'wasi'): Uint8Array {
  return (shimCache[flavor] ??= new Uint8Array(readFileSync(findFile(SHIM_FILE[flavor]))))
}

/** Where the template has its core module cut out: an empty core-module section (id 1, size 0). */
export const TEMPLATE_HOLE = [0x01, 0x00]

/**
 * Wrap a module linked with the p2 shim into a WASI 0.2 component. The component around it (its
 * imports of wasi:* instances, canonical lowerings and the lifted wasi:cli/run export) depends only
 * on the shim's imports and exports, so it is made once by `npm run build:wasi-shim` with
 * wasm-tools and kept in src/wasi-p2-template.wasm; here the program's module goes into its hole.
 */
export function componentize(core: Uint8Array, template = templateBytes('p2')): Uint8Array {
  if (template[4] !== 0x0d || template[6] !== 0x01) throw new WasiLinkError('internal: wasi-p2-template.wasm is not a component')
  const r = new Reader(template, 8)
  while (!r.done()) {
    const start = r.at
    const id = r.byte()
    const size = r.u32()
    if (id === 1 && size === 0) return new Uint8Array([...template.subarray(0, start), 0x01, ...uleb(core.length), ...core, ...template.subarray(r.at)])
    r.at += size
  }
  throw new WasiLinkError('internal: wasi-p2-template.wasm has no hole for the module')
}

export const templateBytes = (flavor: ShimFlavor) => new Uint8Array(readFileSync(findFile(TEMPLATE_FILE[flavor]!)))

/** Which shim a `--target wasi` component needs: the network one only when the program reaches it. */
export function p2Flavor(tinWasm: Uint8Array): ShimFlavor {
  const http = ANSWERED_BY.p2http!
  return parseModule(tinWasm).imports.some((i) => i.module === 'tin' && http.has(i.name)) ? 'p2http' : 'p2'
}

/**
 * `tin build --target wasi` / `--native`: a Tin module (compiled with `dataStart: shimDataEnd(flavor)`) → the .wasm to write.
 * `p2` picks `p2http` by itself when the program uses fetch() or http().
 */
export function buildWasi(tinWasm: Uint8Array, flavor: ShimFlavor = 'p2'): Uint8Array {
  if (flavor === 'p2') flavor = p2Flavor(tinWasm)
  const linked = linkWasi(tinWasm, flavor)
  return TEMPLATE_FILE[flavor] ? componentize(linked, templateBytes(flavor)) : linked
}

/**
 * The first address above the shim's stack, data and zero-initialised statics: Tin's data
 * starts here. Read from the shim's exported `__heap_base` (the data segments alone miss
 * the statics, which live after them without bytes of their own).
 */
export function shimDataEnd(shim: Module | ShimFlavor = 'wasi'): number {
  // a p2 build may become p2http (buildWasi decides from the imports): leave room for either shim
  if (shim === 'p2') return Math.max(shimDataEnd(parseModule(shimBytes('p2'))), shimDataEnd(parseModule(shimBytes('p2http'))))
  if (typeof shim === 'string') shim = parseModule(shimBytes(shim))
  const e = shim.exports.find((x) => x.kind === 3 && x.name === '__heap_base')
  const init = e && shim.globals[e.index]?.init
  if (!init || init[0] !== 0x41) throw new WasiLinkError('internal: wasi shim does not export __heap_base')
  const r = new Reader(init, 1)
  let v = 0, shift = 0, byte
  do { byte = r.byte(); v |= (byte & 0x7f) << shift; shift += 7 } while (byte & 0x80)
  return (v + 15) & ~15
}

const sleb32 = (b: Uint8Array, at: number): number => {
  let v = 0, shift = 0, byte
  do { byte = b[at++]; v |= (byte & 0x7f) << shift; shift += 7 } while (byte & 0x80)
  return shift < 32 && byte & 0x40 ? v | (-1 << shift) : v
}

/** The shim's table size: compile Tin with \`tableStart\` = this so the linked module has one table. */
export function shimTableEnd(flavor: ShimFlavor): number {
  const t = parseModule(shimBytes(flavor)).tables
  return t.length === 1 ? t[0].limits.min : 0
}

/**
 * A host function the Tin module answers itself: its export `__tin_host_<name>` (the voice runtime of a native build,
 * src/wasi-voice.ts, answers voice_* and audio_* in Tin, with the same signatures, so the program compiles as tin run's).
 */
export const OWN_HOST = '__tin_host_'

/** Which WASI-incompatible features a Tin module uses (by its host imports). */
export function unsupportedOnWasi(tinWasm: Uint8Array, flavor: ShimFlavor = 'wasi'): string[] {
  const m = parseModule(tinWasm)
  const own = new Set(m.exports.filter((e) => e.kind === 0 && e.name.startsWith(OWN_HOST)).map((e) => e.name.slice(OWN_HOST.length)))
  const no = (n: string) => NOT_ON_WASI[n] && !ANSWERED_BY[flavor]?.has(n) && !own.has(n)
  return [...new Set(m.imports.filter((i) => no(i.name)).map((i) => NOT_ON_WASI[i.name]))]
}

/** Link a Tin module (compiled with `dataStart: shimDataEnd()`) and the shim into one WASI module. */
export function linkWasi(tinWasm: Uint8Array, flavor: ShimFlavor = 'wasi', shimWasm: Uint8Array = shimBytes(flavor)): Uint8Array {
  const tin = parseModule(tinWasm)
  const shim = parseModule(shimWasm)
  const missing = unsupportedOnWasi(tinWasm, flavor)
  if (missing.length) {
    if (flavor !== 'abi' && flavor !== 'abiserve' && unsupportedOnWasi(tinWasm, 'abi').length === 0)
      throw new WasiLinkError(`--target wasi does not support ${missing.join(', ')} yet (tin build --native does); use \`tin run\` or --native`)
    throw new WasiLinkError(`--target wasi and --native do not support ${missing.join(', ')} yet; use \`tin run\``)
  }

  // Tin's data must sit above the shim's (compile with `dataStart: shimDataEnd(flavor)`, as the CLI does);
  // linked anyway, the two overlap and the shim's buffers (stdin, for one) silently corrupt Tin's strings
  const floor = shimDataEnd(shim)
  for (const d of tin.data) {
    if (d.passive || !d.offset || d.offset[0] !== 0x41) continue
    let v = 0, shift = 0, byte, i = 1
    do { byte = d.offset[i++]; v |= (byte & 0x7f) << shift; shift += 7 } while (byte & 0x80)
    if (v < floor) throw new WasiLinkError(`internal: this module's data starts at ${v}, inside the WASI shim's (which ends at ${floor}); compile it with { dataStart: shimDataEnd() }`)
  }

  const wasiImports = shim.imports.filter((i) => i.module !== 'tin')
  const W = wasiImports.length
  const T = tin.funcs.length
  const tinImports = tin.imports.length
  const shimExport = (name: string) => shim.exports.find((e) => e.kind === 0 && e.name === name)
  const tinExport = (name: string) => tin.exports.find((e) => e.kind === 0 && e.name === name)
  const shimFunc = (i: number) => W + T + (i - shim.imports.length) // a defined shim function
  const typeOf = (m: Module, f: number) => m.types[f < m.imports.length ? m.imports[f].type : m.funcs[f - m.imports.length]]
  const same = (a: Uint8Array, b: Uint8Array) => a.length === b.length && a.every((x, i) => x === b[i])

  // Tin's host imports → the shim's tin_<name> exports (or the module's own __tin_host_<name>)
  const tinFunc = tin.imports.map((imp, i) => {
    const own = tinExport(OWN_HOST + imp.name)
    if (own && own.index >= tinImports) {
      if (!same(typeOf(tin, i), typeOf(tin, own.index))) throw new WasiLinkError(`internal: ${OWN_HOST}${imp.name} has the wrong signature`)
      return W + (own.index - tinImports)
    }
    const e = shimExport('tin_' + imp.name)
    if (!e) throw new WasiLinkError(`--target wasi has no host function '${imp.name}' yet; use \`tin run\``)
    if (!same(typeOf(tin, i), typeOf(shim, e.index))) throw new WasiLinkError(`internal: wasi shim tin_${imp.name} has the wrong signature`)
    return shimFunc(e.index)
  })
  const mapTinFunc = (i: number) => (i < tinImports ? tinFunc[i] : W + (i - tinImports))
  // the shim's imports → WASI imports, or Tin's alloc and main
  const shimImportMap = shim.imports.map((imp) => {
    if (imp.module !== 'tin') return wasiImports.indexOf(imp)
    const name = imp.name === 'alloc' ? '__alloc' : imp.name
    const e = tinExport(name)
    if (!e) throw new WasiLinkError(name === 'main' ? 'a program for --target wasi needs fn main()' : `internal: Tin module has no export ${name}`)
    if (!same(typeOf(shim, shim.imports.indexOf(imp)), typeOf(tin, e.index))) throw new WasiLinkError(`internal: the shim imports tin.${imp.name} with another signature than the Tin module exports`)
    return mapTinFunc(e.index)
  })
  const mapShimFunc = (i: number) => (i < shim.imports.length ? shimImportMap[i] : shimFunc(i))

  // one table when Tin's slots start above the shim's (compiled with tableStart: shimTableEnd(flavor)): hosts with
  // a pooling allocator (wasmtime serve) allow one table per module. Otherwise [Tin's table][shim's table].
  const shimEnd = shim.tables.length === 1 ? shim.tables[0].limits.min : -1
  const elemAt = (e: { offset: Uint8Array }) => (e.offset[0] === 0x41 ? sleb32(e.offset, 1) : -1)
  const oneTable = shimEnd >= 0 && tin.tables.length === 1 && tin.tables[0].limits.min >= shimEnd && tin.elems.every((e) => elemAt(e) >= shimEnd)
  const nTypes = tin.types.length
  const tinRemap: Remap = { func: mapTinFunc }
  const shimRemap: Remap = {
    func: mapShimFunc,
    type: (i) => i + nTypes,
    global: (i) => i + tin.globals.length,
    table: (i) => (oneTable ? 0 : i + tin.tables.length),
    elem: (i) => i + tin.elems.length,
    data: (i) => i + tin.data.length,
  }

  const types = [...tin.types, ...shim.types].map((t) => [...t])
  const imports = wasiImports.map((i) => [...nameBytes(i.module), ...nameBytes(i.name), 0x00, ...uleb(i.type + nTypes)])
  const funcs = [...tin.funcs, ...shim.funcs.map((t) => t + nTypes)].map((t) => uleb(t))
  const lim = (l: Limits) => (l.max === undefined ? [0x00, ...uleb(l.min)] : [0x01, ...uleb(l.min), ...uleb(l.max)])
  const tables = oneTable
    ? [[tin.tables[0].ref, ...lim({ min: Math.max(tin.tables[0].limits.min, shimEnd) })]]
    : [...tin.tables, ...shim.tables].map((t) => [t.ref, ...lim(t.limits)])
  const pages = Math.max(...tin.memories.map((m) => m.min), ...shim.memories.map((m) => m.min))
  const globals = [
    ...tin.globals.map((g) => [...g.type, ...relocate(g.init, tinRemap)]),
    ...shim.globals.map((g) => [...g.type, ...relocate(g.init, shimRemap)]),
  ]
  // memory, and every function the shim exports for the runtime itself: `_start` (preview 1), or
  // `cabi_realloc` + `wasi:cli/run@0.2.6#run` (WASI 0.2); its tin_<host> exports were only for Tin
  // (or `tin_serve`, the Host ABI's per-request entry of a server: --native)
  const entry = shim.exports.filter((e) => e.kind === 0 && (!e.name.startsWith('tin_') || e.name === 'tin_serve' || e.name === 'tin_ws_hub'))
  if (!entry.some((e) => e.name === '_start' || e.name === 'tin_serve' || e.name.includes('#'))) throw new WasiLinkError('internal: wasi shim has no entry point')
  const exports = [
    [...nameBytes('memory'), 0x02, 0],
    ...entry.map((e) => [...nameBytes(e.name), 0x00, ...uleb(mapShimFunc(e.index))]),
    // a native server's host zeroes each request's memory up to here before the next request reuses it
    // (src/native/wasm-rt-mem.c): the top of Tin's heap, its first global, above every byte a request can write
    ...(flavor === 'abiserve' ? [[...nameBytes('tin_heap'), 0x03, 0]] : []),
  ]
  const elems = [
    ...tin.elems.map((e) => [0x02, ...uleb(e.table), ...relocate(e.offset, tinRemap), 0x00, ...vec(e.funcs.map((f) => uleb(mapTinFunc(f))))]),
    ...shim.elems.map((e) => [0x02, ...uleb(oneTable ? 0 : e.table + tin.tables.length), ...relocate(e.offset, shimRemap), 0x00, ...vec(e.funcs.map((f) => uleb(mapShimFunc(f))))]),
  ]
  const body = (c: { locals: Uint8Array; expr: Uint8Array }, remap: Remap) => {
    const b = [...c.locals, ...relocate(c.expr, remap)]
    return [...uleb(b.length), ...b]
  }
  const code = [...tin.code.map((c) => body(c, tinRemap)), ...shim.code.map((c) => body(c, shimRemap))]
  const data = [...tin.data.map((d) => ({ d, remap: tinRemap })), ...shim.data.map((d) => ({ d, remap: shimRemap }))].map(({ d, remap }) =>
    d.passive ? [0x01, ...uleb(d.bytes.length), ...d.bytes] : [0x00, ...relocate(d.offset!, remap), ...uleb(d.bytes.length), ...d.bytes],
  )
  if (shim.start !== undefined || tin.start !== undefined) throw new WasiLinkError('internal: start sections are not supported')
  // Tin's tags keep their indices (its types come first; the shim throws nothing)
  if (shim.tags.length) throw new WasiLinkError('internal: the wasi shim declares exception tags')

  return new Uint8Array([
    0x00, 0x61, 0x73, 0x6d, 0x01, 0x00, 0x00, 0x00,
    ...section(1, vec(types)),
    ...section(2, vec(imports)),
    ...section(3, vec(funcs)),
    ...section(4, vec(tables)),
    ...section(5, vec([[0x00, ...uleb(pages)]])),
    ...(tin.tags.length ? section(13, vec(tin.tags.map((t) => [0x00, ...uleb(t)]))) : []),
    ...section(6, vec(globals)),
    ...section(7, vec(exports)),
    ...(elems.length ? section(9, vec(elems)) : []),
    ...(tin.dataCount || shim.dataCount ? section(12, uleb(data.length)) : []),
    ...section(10, vec(code)),
    ...(data.length ? section(11, vec(data)) : []),
  ])
}
