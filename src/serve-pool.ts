// A pool of wasm memories, and what lets src/serve.ts reuse whole instances, for servers that make a fresh instance per
// request.
//
// V8 spends ~55 µs on every new WebAssembly.Memory (it reserves the guarded address range), which was half of a
// hello request's CPU under `tin serve`. The instance itself stays fresh per request. Only its memory is reused, and
// only when that cannot be told apart from a new one:
//
// - The module is rewritten once so its memory is imported (same limits, still exported as `memory`). Instantiation
//   writes the active data segments into it as before.
// - A memory goes back to the pool only after the request's call has returned, when it has not grown, and only for
//   a call of an export that can reach no host import outside SYNC_LOCAL below (localExports reads that from the
//   module's code): hosts that neither suspend nor start anything that outlives the call (no tasks, timers, sockets,
//   processes, agents, files left open). Wasm cannot run without a caller, so once the call returns nothing can touch
//   that memory again. A server with agents pools for its plain routes; its agents' calls get fresh memories.
// - Before reuse it is zeroed, so the next instance starts from exactly the bytes a fresh memory would hold.
//
// Any other module, or any doubt (a timeout, a grown memory), gets a new memory as before.
//
// Such a module is also given its heap pointer (Tin's first global) as the export `__heap`, so src/serve.ts can keep the
// whole instance instead: after a request that returned, runtime.ts recycle() puts the memory below the first heap
// address back as instantiation wrote it, zeroes the rest up to the heap's top (nothing above it was ever written) and
// sets the globals back, which a fresh instance cannot be told apart from. That saves V8's instance and the runtime's
// closures per request (a hello request under tin serve: 22k → 40k a second; the plain routes of a server with an agent:
// 11k → 50k).

import { parseModule, Reader, walk } from './wasm-read.ts'

/** Hosts that finish inside the call and keep nothing alive after it (src/host.ts names). */
const SYNC_LOCAL = new Set([
  'print', 'write', 'eprint', 'panic', 'float_to_str', 'float_fixed', 'parse_float', 'parse_ok', 'bytes_encode', 'bytes_decode', 'sin', 'cos', 'tan',
  'exp', 'ln', 'pow', 'random', 'random_bytes', 'digest', 'now', 'wall_ms', 'duration_to_str', 'fuel', 'span_start', 'span_end',
  'span_attr', 'env', 'json_decode', 'serve_arg', 'serve_done',
])

const MAX_POOLED = 64

interface Pooled {
  /** the exports whose calls may use a pooled memory and a kept instance: every host import they can reach is in SYNC_LOCAL */
  local: Set<string>
  module: WebAssembly.Module
  /** a memory for the next instance: pooled (zeroed) or new */
  take(): WebAssembly.Memory
  /** after the call returned: back to the pool when it is still the size it started at */
  give(m: WebAssembly.Memory): void
}

const uleb = (b: Uint8Array, at: number): [number, number] => {
  let v = 0, s = 0, x: number
  do { x = b[at++]; v += (x & 127) * 2 ** s; s += 7 } while (x & 128)
  return [v, at]
}
const ulebBytes = (v: number): number[] => {
  const out: number[] = []
  do { let x = v & 127; v = Math.floor(v / 128); if (v) x |= 128; out.push(x) } while (v)
  return out
}
const nameBytes = (s: string) => { const u = new TextEncoder().encode(s); return [...ulebBytes(u.length), ...u] }

/**
 * The exports that reach no host import outside SYNC_LOCAL, read from the module's own code: a direct call reaches its
 * callee, an indirect call every function of its type in the table, and a function taken as a value counts as reached.
 * A server with agents can then still keep instances for its plain routes (src/serve.ts).
 */
export function localExports(bytes: Uint8Array): Set<string> {
  const m = parseModule(bytes)
  const fimports = m.imports.filter((i) => i.kind === 0)
  const n = fimports.length + m.funcs.length
  const typeOf = (f: number) => (f < fimports.length ? fimports[f].type : m.funcs[f - fimports.length])
  const byType = new Map<number, number[]>()
  for (const e of m.elems) for (const f of e.funcs) byType.set(typeOf(f), [...(byType.get(typeOf(f)) ?? []), f])
  // who calls whom, backwards; and what is unsafe from the start (an import outside SYNC_LOCAL)
  const callers: number[][] = Array.from({ length: n }, () => [])
  const unsafe = new Uint8Array(n)
  fimports.forEach((imp, f) => (unsafe[f] = imp.module === 'tin' && SYNC_LOCAL.has(imp.name) ? 0 : 1))
  m.code.forEach((c, i) => {
    const f = fimports.length + i
    walk(new Reader(c.expr), (kind, at, _end, value) => {
      if (kind === 'func') callers[value].push(f)
      else if (kind === 'type' && (c.expr[at - 1] === 0x11 || c.expr[at - 1] === 0x13)) for (const g of byType.get(value) ?? []) callers[g].push(f)
    })
  })
  const todo: number[] = []
  for (let f = 0; f < n; f++) if (unsafe[f]) todo.push(f)
  while (todo.length) for (const c of callers[todo.pop()!]) if (!unsafe[c]) (unsafe[c] = 1), todo.push(c)
  return new Set(m.exports.filter((e) => e.kind === 0 && !unsafe[e.index]).map((e) => e.name))
}

/**
 * The module with its one defined memory turned into an import `tin.__memory`, or undefined when that is not safe
 * or possible (no export reaches only SYNC_LOCAL hosts, no defined memory, an imported memory already, a shared memory).
 */
export function poolable(bytes: Uint8Array): Pooled | undefined {
  const mod = new WebAssembly.Module(bytes as BufferSource)
  const imports = WebAssembly.Module.imports(mod)
  if (imports.some((i) => i.kind !== 'function' || i.module !== 'tin')) return undefined
  const local = imports.every((i) => SYNC_LOCAL.has(i.name)) ? new Set(WebAssembly.Module.exports(mod).filter((e) => e.kind === 'function').map((e) => e.name)) : localExports(bytes)
  if (!local.size) return undefined
  // walk the sections: find the import section (2) and the memory section (5)
  let at = 8
  let importSec: [number, number] | undefined // [start of payload, end]
  let memSec: [number, number, number] | undefined // [section start, payload start, end]
  const secs: [number, number, number, number][] = [] // id, section start, payload start, end
  while (at < bytes.length) {
    const id = bytes[at]
    const [len, p] = uleb(bytes, at + 1)
    secs.push([id, at, p, p + len])
    if (id === 2) importSec = [p, p + len]
    if (id === 5) memSec = [at, p, p + len]
    at = p + len
  }
  if (!memSec) return undefined
  const [count, lim] = uleb(bytes, memSec[1])
  if (count !== 1) return undefined
  const flags = bytes[lim]
  if (flags !== 0 && flags !== 1) return undefined // shared or memory64: leave it alone
  const [initial, afterMin] = uleb(bytes, lim + 1)
  const limits = Array.from(bytes.subarray(lim, flags === 1 ? uleb(bytes, afterMin)[1] : afterMin))
  const memImport = [...nameBytes('tin'), ...nameBytes('__memory'), 0x02, ...limits]
  // the new import section: the old entries plus the memory (imports come first in the memory index space,
  // so `memory` stays index 0 and every load, store and export still means it)
  let entries: number[] = []
  let n = 0
  if (importSec) {
    const [c, p] = uleb(bytes, importSec[0])
    n = c
    entries = Array.from(bytes.subarray(p, importSec[1]))
  }
  const payload = [...ulebBytes(n + 1), ...entries, ...memImport]
  const newImportSec = [0x02, ...ulebBytes(payload.length), ...payload]
  // Tin's heap pointer, its first global (a mutable i32), exported as __heap: an instance that is recycled
  // (runtime.ts recycle) zeroes up to it and sets it back (a module without one is not recycled)
  const globalSec = secs.find((x) => x[0] === 6)
  const heapFirst = !!globalSec && uleb(bytes, globalSec[2])[0] > 0 && bytes[uleb(bytes, globalSec[2])[1]] === 0x7f && bytes[uleb(bytes, globalSec[2])[1] + 1] === 0x01
  const exportSec = secs.find((x) => x[0] === 7)
  let newExportSec: number[] | undefined
  if (heapFirst && exportSec) {
    const [c, p] = uleb(bytes, exportSec[2])
    const body = [...ulebBytes(c + 1), ...bytes.subarray(p, exportSec[3]), ...nameBytes('__heap'), 0x03, 0x00]
    newExportSec = [0x07, ...ulebBytes(body.length), ...body]
  }
  const out: number[] = Array.from(bytes.subarray(0, 8))
  let placed = false
  for (const [id, start, , end] of secs) {
    if (id === 2) { out.push(...newImportSec); placed = true; continue }
    if (id === 5) continue
    if (id === 7 && newExportSec) { out.push(...newExportSec); continue }
    // no import section before: it goes before the first section that must follow it (function = 3 and up)
    if (!placed && id !== 0 && id !== 1) { out.push(...newImportSec); placed = true }
    for (let i = start; i < end; i++) out.push(bytes[i])
  }
  if (!placed) out.push(...newImportSec)
  const module = new WebAssembly.Module(new Uint8Array(out) as BufferSource)
  const descriptor: WebAssembly.MemoryDescriptor = { initial, ...(flags === 1 ? { maximum: uleb(bytes, afterMin)[0] } : {}) }
  const free: WebAssembly.Memory[] = []
  const pageBytes = initial * 65536
  return {
    local,
    module,
    take: () => free.pop() ?? new WebAssembly.Memory(descriptor),
    give(m) {
      if (m.buffer.byteLength !== pageBytes || free.length >= MAX_POOLED) return
      new Uint8Array(m.buffer).fill(0)
      free.push(m)
    },
  }
}
