// Reading a wasm module, with no host dependencies (browser- and Worker-safe): the byte reader, the instruction walker
// that finds every index immediate, and the parse of a module into its sections. src/wasi.ts links modules with them;
// src/serve-pool.ts reads which host imports a server's route can reach.

export class WasiLinkError extends Error {}

// ── binary reading ──────────────────────────────────────────────────────

export class Reader {
  b: Uint8Array
  at: number
  end: number
  constructor(b: Uint8Array, at = 0, end = b.length) {
    this.b = b
    this.at = at
    this.end = end
  }
  byte(): number {
    if (this.at >= this.end) throw new WasiLinkError('unexpected end of module')
    return this.b[this.at++]
  }
  u32(): number {
    let result = 0, shift = 0, byte
    do {
      byte = this.byte()
      result += (byte & 0x7f) * 2 ** shift
      shift += 7
    } while (byte & 0x80)
    return result
  }
  /** skip a signed LEB of any width */
  sleb(): void {
    while (this.byte() & 0x80);
  }
  s33(): number {
    let result = 0n, shift = 0n, byte
    do {
      byte = this.byte()
      result |= BigInt(byte & 0x7f) << shift
      shift += 7n
    } while (byte & 0x80)
    if (byte & 0x40) result -= 1n << shift
    return Number(result)
  }
  bytes(n: number): Uint8Array {
    const out = this.b.subarray(this.at, this.at + n)
    this.at += n
    return out
  }
  name(): string {
    return new TextDecoder().decode(this.bytes(this.u32()))
  }
  done(): boolean {
    return this.at >= this.end
  }
}

export interface Limits { min: number; max?: number }
export interface Import { module: string; name: string; kind: number; type: number }
export interface Module {
  types: Uint8Array[]
  imports: Import[]
  funcs: number[]
  tables: { ref: number; limits: Limits }[]
  memories: Limits[]
  globals: { type: number[]; init: Uint8Array }[]
  exports: { name: string; kind: number; index: number }[]
  elems: { table: number; offset: Uint8Array; funcs: number[] }[]
  code: { locals: Uint8Array; expr: Uint8Array }[]
  data: { passive: boolean; offset?: Uint8Array; bytes: Uint8Array }[]
  dataCount: boolean
  start?: number
  /** exception tags (their type indices): a Tin module that catches panics in tools has one */
  tags: number[]
}

function limits(r: Reader): Limits {
  const flag = r.byte()
  const min = r.u32()
  return flag & 1 ? { min, max: r.u32() } : { min }
}

/** The bytes of a constant expression up to and including its `end`. */
export function constExpr(r: Reader): Uint8Array {
  const start = r.at
  walk(r, () => {}, true)
  return r.b.subarray(start, r.at)
}

export function parseModule(bytes: Uint8Array): Module {
  const m: Module = { types: [], imports: [], funcs: [], tables: [], memories: [], globals: [], exports: [], elems: [], code: [], data: [], dataCount: false, tags: [] }
  const r = new Reader(bytes, 8)
  if (bytes[0] !== 0 || bytes[1] !== 0x61 || bytes[2] !== 0x73 || bytes[3] !== 0x6d) throw new WasiLinkError('not a wasm module')
  while (!r.done()) {
    const id = r.byte()
    const size = r.u32()
    const s = new Reader(bytes, r.at, r.at + size)
    r.at += size
    const count = id === 0 || id === 8 ? 0 : s.u32()
    switch (id) {
      case 0: break // custom sections are not kept
      case 1:
        for (let i = 0; i < count; i++) {
          const start = s.at
          if (s.byte() !== 0x60) throw new WasiLinkError('unsupported type form')
          const params = s.u32() // value types are one byte each
          s.at += params
          const results = s.u32()
          s.at += results
          m.types.push(bytes.subarray(start, s.at))
        }
        break
      case 2:
        for (let i = 0; i < count; i++) {
          const module = s.name(), name = s.name(), kind = s.byte()
          if (kind !== 0) throw new WasiLinkError(`import ${module}.${name}: only function imports are supported`)
          m.imports.push({ module, name, kind, type: s.u32() })
        }
        break
      case 3: for (let i = 0; i < count; i++) m.funcs.push(s.u32()); break
      case 4: for (let i = 0; i < count; i++) m.tables.push({ ref: s.byte(), limits: limits(s) }); break
      case 5: for (let i = 0; i < count; i++) m.memories.push(limits(s)); break
      case 6:
        for (let i = 0; i < count; i++) {
          const type = [s.byte(), s.byte()]
          m.globals.push({ type, init: constExpr(s) })
        }
        break
      case 7: for (let i = 0; i < count; i++) m.exports.push({ name: s.name(), kind: s.byte(), index: s.u32() }); break
      case 8: m.start = s.u32(); break
      case 9:
        for (let i = 0; i < count; i++) {
          const flag = s.u32()
          if (flag !== 0 && flag !== 2) throw new WasiLinkError(`element segment kind ${flag} is not supported`)
          const table = flag === 2 ? s.u32() : 0
          const offset = constExpr(s)
          if (flag === 2 && s.byte() !== 0) throw new WasiLinkError('only funcref element segments are supported')
          const n = s.u32()
          const funcs: number[] = []
          for (let j = 0; j < n; j++) funcs.push(s.u32())
          m.elems.push({ table, offset, funcs })
        }
        break
      case 10:
        for (let i = 0; i < count; i++) {
          const size = s.u32()
          const end = s.at + size
          const localsStart = s.at
          const groups = s.u32()
          for (let j = 0; j < groups; j++) { s.u32(); s.byte() }
          m.code.push({ locals: bytes.subarray(localsStart, s.at), expr: bytes.subarray(s.at, end) })
          s.at = end
        }
        break
      case 11:
        for (let i = 0; i < count; i++) {
          const flag = s.u32()
          if (flag === 1) m.data.push({ passive: true, bytes: s.bytes(s.u32()) })
          else {
            if (flag === 2 && s.u32() !== 0) throw new WasiLinkError('only memory 0 is supported')
            const offset = constExpr(s)
            m.data.push({ passive: false, offset, bytes: s.bytes(s.u32()) })
          }
        }
        break
      case 12: m.dataCount = true; break
      case 13:
        for (let i = 0; i < count; i++) {
          if (s.byte() !== 0) throw new WasiLinkError('unsupported tag kind')
          m.tags.push(s.u32())
        }
        break
      default: throw new WasiLinkError(`unsupported section ${id}`)
    }
  }
  return m
}

// ── the instruction walker ──────────────────────────────────────────────

export type Kind = 'func' | 'type' | 'global' | 'table' | 'elem' | 'data' | 'tag'
/** Walk one expression to its final `end`, calling `index` at every index immediate. */
export function walk(r: Reader, index: (kind: Kind, at: number, end: number, value: number) => void, constant = false): void {
  let depth = 1
  const idx = (kind: Kind) => {
    const at = r.at
    const v = r.u32()
    index(kind, at, r.at, v)
  }
  const blockType = () => {
    const b = r.b[r.at]
    if (b === 0x40 || (b >= 0x6f && b <= 0x7f)) r.at++
    else {
      const at = r.at
      const v = r.s33()
      index('type', at, r.at, v)
    }
  }
  const memarg = () => {
    const align = r.u32()
    if (align & 0x40) r.u32()
    r.u32()
  }
  while (depth > 0) {
    const op = r.byte()
    if (op === 0x02 || op === 0x03 || op === 0x04) { depth++; blockType(); continue }
    // exceptions: try_table bt vec(catch), throw tag, throw_ref
    if (op === 0x1f) {
      depth++
      blockType()
      const n = r.u32()
      for (let i = 0; i < n; i++) {
        const kind = r.byte()
        if (kind <= 1) idx('tag')
        r.u32()
      }
      continue
    }
    if (op === 0x08) { idx('tag'); continue }
    if (op === 0x0a) continue
    if (op === 0x0b) { depth--; continue }
    if (op <= 0x01 || op === 0x05 || op === 0x0f || op === 0x1a || op === 0x1b || op === 0xd1) continue
    if (op === 0x0c || op === 0x0d) { r.u32(); continue }
    if (op === 0x0e) { const n = r.u32(); for (let i = 0; i <= n; i++) r.u32(); continue }
    if (op === 0x10 || op === 0x12 || op === 0xd2) { idx('func'); continue }
    if (op === 0x11 || op === 0x13) { idx('type'); idx('table'); continue }
    if (op === 0x1c) { const n = r.u32(); r.at += n; continue } // value types are one byte each
    if (op >= 0x20 && op <= 0x22) { r.u32(); continue }
    if (op === 0x23 || op === 0x24) { idx('global'); continue }
    if (op === 0x25 || op === 0x26) { idx('table'); continue }
    if (op >= 0x28 && op <= 0x3e) { memarg(); continue }
    if (op === 0x3f || op === 0x40) { r.u32(); continue }
    if (op === 0x41 || op === 0x42) { r.sleb(); continue }
    if (op === 0x43) { r.at += 4; continue }
    if (op === 0x44) { r.at += 8; continue }
    if (op >= 0x45 && op <= 0xc4) continue
    if (op === 0xd0) { r.byte(); continue }
    if (op === 0xfc) {
      const sub = r.u32()
      if (sub <= 7) continue
      if (sub === 8) { idx('data'); r.u32(); continue }
      if (sub === 9) { idx('data'); continue }
      if (sub === 10) { r.u32(); r.u32(); continue }
      if (sub === 11) { r.u32(); continue }
      if (sub === 12) { idx('elem'); idx('table'); continue }
      if (sub === 13) { idx('elem'); continue }
      if (sub === 14) { idx('table'); idx('table'); continue }
      if (sub >= 15 && sub <= 17) { idx('table'); continue }
    }
    throw new WasiLinkError(`unsupported instruction 0x${op.toString(16)}${constant ? ' in a constant expression' : ''}`)
  }
}
