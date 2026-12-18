// OTLP wire helpers shared by otel.ts (traces) and otel-metrics.ts (metrics): attribute values, the
// OTLP/JSON attribute mapping, a minimal protobuf writer and the `k=v,…` list parser of the OTEL_* vars.
// No imports (keeps the run bundle free of cycles). Browser-safe.

export type AttrValue = string | number | boolean | string[] | number[] | boolean[]
export type Attrs = Record<string, AttrValue | undefined>

/** Integers export as OTLP int unless the attribute is a known double (temperature, top_p, durations…). */
const DOUBLE_ATTR = /(temperature|top_p|penalty|time_to_first_chunk|ratio|duration)$/

const jsonValue = (key: string, v: AttrValue): any => {
  if (Array.isArray(v)) return { arrayValue: { values: (v as AttrValue[]).map((x) => jsonValue(key, x)) } }
  if (typeof v === 'boolean') return { boolValue: v }
  if (typeof v === 'number') return Number.isInteger(v) && !DOUBLE_ATTR.test(key) ? { intValue: String(v) } : { doubleValue: v }
  return { stringValue: v }
}

export const jsonAttrs = (a: Attrs) =>
  Object.entries(a)
    .filter(([, v]) => v !== undefined)
    .map(([key, v]) => ({ key, value: jsonValue(key, v!) }))


/** A tiny protobuf writer: enough for OTLP (varint, fixed64, fixed32, length-delimited). */
export class Pb {
  private parts: number[] = []
  private static enc = new TextEncoder()
  bytes(): Uint8Array {
    return Uint8Array.from(this.parts)
  }
  private varint(n: bigint | number): void {
    let v = BigInt.asUintN(64, BigInt(n))
    while (v >= 0x80n) {
      this.parts.push(Number(v & 0x7fn) | 0x80)
      v >>= 7n
    }
    this.parts.push(Number(v))
  }
  private tag(field: number, wire: number) {
    this.varint((field << 3) | wire)
  }
  uint(field: number, n: bigint | number) {
    this.tag(field, 0)
    this.varint(n)
  }
  fixed64(field: number, n: bigint) {
    this.tag(field, 1)
    let v = BigInt.asUintN(64, n)
    for (let i = 0; i < 8; i++, v >>= 8n) this.parts.push(Number(v & 0xffn))
  }
  sfixed64(field: number, n: bigint) {
    this.fixed64(field, n)
  }
  fixed32(field: number, n: number) {
    this.tag(field, 5)
    for (let i = 0; i < 4; i++) this.parts.push((n >>> (8 * i)) & 0xff)
  }
  double(field: number, d: number) {
    this.tag(field, 1)
    const b = new Uint8Array(new Float64Array([d]).buffer)
    for (const x of b) this.parts.push(x)
  }
  raw(field: number, b: Uint8Array) {
    this.tag(field, 2)
    this.varint(b.length)
    for (const x of b) this.parts.push(x)
  }
  str(field: number, s: string) {
    this.raw(field, Pb.enc.encode(s))
  }
  hexBytes(field: number, h: string) {
    const b = new Uint8Array(h.length / 2)
    for (let i = 0; i < b.length; i++) b[i] = parseInt(h.slice(2 * i, 2 * i + 2), 16)
    this.raw(field, b)
  }
  /** packed repeated fixed64 */
  packedFixed64(field: number, ns: (bigint | number)[]) {
    const w = new Pb()
    for (const n of ns) {
      let v = BigInt.asUintN(64, BigInt(n))
      for (let i = 0; i < 8; i++, v >>= 8n) w.parts.push(Number(v & 0xffn))
    }
    this.raw(field, w.bytes())
  }
  /** packed repeated double */
  packedDouble(field: number, ds: number[]) {
    const b = new Uint8Array(new Float64Array(ds).buffer)
    this.raw(field, b)
  }
  msg(field: number, build: (w: Pb) => void) {
    const w = new Pb()
    build(w)
    this.raw(field, w.bytes())
  }
}

const pbValue = (w: Pb, key: string, v: AttrValue): void => {
  if (Array.isArray(v)) w.msg(5, (arr) => (v as AttrValue[]).forEach((x) => arr.msg(1, (av) => pbValue(av, key, x))))
  else if (typeof v === 'boolean') w.uint(2, v ? 1 : 0)
  else if (typeof v === 'number') Number.isInteger(v) && !DOUBLE_ATTR.test(key) ? w.uint(3, BigInt(v)) : w.double(4, v)
  else w.str(1, v)
}
export const pbAttrs = (w: Pb, field: number, a: Attrs) => {
  for (const [key, v] of Object.entries(a)) {
    if (v === undefined) continue
    w.msg(field, (kv) => {
      kv.str(1, key)
      kv.msg(2, (av) => pbValue(av, key, v))
    })
  }
}


/** `k1=v1,k2=v2` (values URL-encoded), as in OTEL_EXPORTER_OTLP_HEADERS and OTEL_RESOURCE_ATTRIBUTES. */
export function parseKeyValues(s: string | undefined): Record<string, string> {
  const out: Record<string, string> = {}
  for (const part of (s ?? '').split(',')) {
    const i = part.indexOf('=')
    if (i <= 0) continue
    try {
      out[decodeURIComponent(part.slice(0, i).trim())] = decodeURIComponent(part.slice(i + 1).trim())
    } catch {
      out[part.slice(0, i).trim()] = part.slice(i + 1).trim()
    }
  }
  return out
}
