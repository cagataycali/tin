// Agents without JavaScript (WASI, native): the agent loop of src/runtime.ts (askNow) and the offline
// `mock` model of src/models.ts, written as Tin source and compiled into the module, the way
// src/wasi-serve.ts does a server's router. The shim (wasi-shim/src/agents.rs) answers the agent_*
// host imports by calling the exports below; it keeps each agent's settings (JSON text), its counters and its
// conversation, and lets one question at a time into each agent (agent_begin, agent_ctl), as src/runtime.ts ask does.
//
//   __tin_agent_init(site, model, system, maxTurns, maxTokens): string    a new agent's settings
//   __raw_conv_abandon(conversation, start, packed): conversation          puts right the history of a question that will
//                                                                          never finish (its task was stopped)
//
// Tool specs (JSON Schema from the types) are made here in TypeScript with the same code the JS host
// uses, so the model sees byte-identical requests and the mock's token counts match `tin run`.
// The loop calls the shim back through the host `agent_event` for the `on` handlers and the mock's ids.
//
// Voice agents: natively, their runtime written in Tin (src/wasi-voice.ts) answers the voice and audio imports, with
// this file's tool specs and tool calls; a WASI module has no voice (no WebSocket client, no processes for audio).
// Refused with the reason: code: true agents (they need a JavaScript host; src/nojs-info.ts), and voice agents on a
// provider a native build does not have (gemini-live:, bedrock-sonic:).

import { compile, type CompileResult } from './compiler.ts'
import type { TypeDesc } from './ir.ts'
import { schemaOf } from './runtime.ts'
import { modelsSource } from './tin-models.ts'
import { otelSource } from './wasi-otel.ts'
import { PREFIXES } from './otel-genai.ts'
import { tokenize } from './lexer.ts'
import { allMcp } from './wasi-mcp.ts'
import { allAnswered, externsSource, hasInterop, interopFlags } from './wasi-interop.ts'
import { usesVoice, voiceExports, voiceModels, voiceRefusal, voiceSource } from './wasi-voice.ts'

export class WasiAgentsError extends Error {}

type Meta = CompileResult['meta']
const q = (s: string) => JSON.stringify(s).replace(/\{/g, '\\{')

/** A JSON array as a Tin Json[] expression that builds exactly what parseJson of its JSON.stringify text gives, or undefined
 *  (compiler/nojs.tin njJsonExpr says the same, for tinc). */
function jsonExpr(arr: unknown[]): string | undefined {
  const plain = (t: string) => /^[^\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f\u2028\u2029\ud800-\udfff]*$/.test(t)
  const ex = (v: unknown): string | undefined => {
    if (v === null) return 'Null'
    if (typeof v === 'boolean') return `Bool(${v})`
    if (typeof v === 'number') return Number.isInteger(v) && Math.abs(v) < 2 ** 31 && !Object.is(v, -0) ? `Num(${v}.0)` : undefined
    if (typeof v === 'string') return plain(v) ? `Str(${q(v)})` : undefined
    if (Array.isArray(v)) {
      const xs = v.map(ex)
      return xs.every((x) => x !== undefined) ? `Arr([${xs.join(', ')}])` : undefined
    }
    const es = Object.entries(v as object)
    if (es.some(([k]) => /^(0|[1-9][0-9]*)$/.test(k) || !plain(k))) return undefined
    const xs = es.map(([k, x]) => { const e = ex(x); return e === undefined ? undefined : `(${q(k)}, ${e})` })
    return xs.every((x) => x !== undefined) ? `Obj([${xs.join(', ')}])` : undefined
  }
  const xs = arr.map(ex)
  return xs.every((x) => x !== undefined) ? `[${xs.join(', ')}]` : undefined
}

/** The tool result of a guarded call that was not approved (src/runtime.ts notApproved, with no reason). */
export const NOT_APPROVED = 'Tool call not approved. Do not retry it; continue without it.'

// A decimal string as an i64: Err(1) when it is not one, Err(2) when it does not fit (runtime.ts fromJS: BigInt + range)
export const I64_HELPER = `fn __tin_i64(s: string): Result<i64, int> {
  let neg = s.startsWith("-")
  let ds = if neg { s.slice(1, s.len) } else { s }
  if ds.len == 0 { return Err(1) }
  for i in 0..ds.len { if ds.byteAt(i) < 48 || ds.byteAt(i) > 57 { return Err(1) } }
  var k = 0
  while k < ds.len - 1 && ds.byteAt(k) == 48 { k += 1 }
  let d = ds.slice(k, ds.len)
  if d.len > 19 || (d.len == 19 && d > (if neg { "9223372036854775808" } else { "9223372036854775807" })) { return Err(2) }
  // accumulated negative, so -2^63 fits
  var n = i64(0)
  for i in 0..d.len { n = n * i64(10) - i64(d.byteAt(i) - 48) }
  Ok(if neg { n } else { i64(0) - n })
}
`

// runtime.ts DECIMAL (whole: -?[0-9]+) and JSON_NUMBER (-?(0|[1-9][0-9]*)(.[0-9]+)?([eE][+-]?[0-9]+)?), space/tab/CR/LF around
export const NUMTEXT_HELPER = `fn __tin_numtext(text: string, whole: bool): bool {
  let s = text.trim()
  let n = s.len
  var i = 0
  if i < n && s.byteAt(i) == 45 { i += 1 }
  let digits = (from: int) => {
    var k = from
    while k < n && s.byteAt(k) >= 48 && s.byteAt(k) <= 57 { k += 1 }
    k
  }
  let a = digits(i)
  if a == i { return false }
  if whole { return a == n }
  if s.byteAt(i) == 48 && a > i + 1 { return false }
  var k = a
  if k < n && s.byteAt(k) == 46 {
    let b = digits(k + 1)
    if b == k + 1 { return false }
    k = b
  }
  if k < n && (s.byteAt(k) == 101 || s.byteAt(k) == 69) {
    k += 1
    if k < n && (s.byteAt(k) == 43 || s.byteAt(k) == 45) { k += 1 }
    let e = digits(k)
    if e == k { return false }
    k = e
  }
  k == n
}
`


// runtime.ts fromJS writeFields: a required field missing while there are keys it does not know names both
export const FIELDS_HELPER = `fn __tin_fields(j: Json, path: string, fields: string[], optional: bool[]): Result<int, string> {
  var unknown: string[] = []
  for kv in j.entries() { if kv.0 != "type" && !fields.contains(kv.0) { unknown.push("\\"" + kv.0 + "\\"") } }
  if unknown.len == 0 { return Ok(0) }
  var missing: string[] = []
  for i in 0..fields.len { if !optional[i] && !j.has(fields[i]) { missing.push("\\"" + fields[i] + "\\"") } }
  if missing.len == 0 { return Ok(0) }
  let all = map(fields, (f) => "\\"" + f + "\\"")
  Err("{path}: missing field{if missing.len > 1 { "s" } else { "" }} {join(missing, ", ")}; got unknown field{if unknown.len > 1 { "s" } else { "" }} {join(unknown, ", ")} instead (the fields are {join(all, ", ")})")
}
`

/** The Tin source of the agent runtime for this program (meta and type names from a first compile). */
/** Json ↔ Tin value code for the types of a program: decoders (Json → Result<T, string>, at a JSON path; lenient as
 *  runtime.ts fromJS for a model's answer and tool inputs, strict as fromJS with strict = true for fromJson) and encoders. */
export function codecs(types: TypeDesc[], typeName: (id: number) => string) {
  // decoders: Json → T (the non-strict coercions of runtime.ts fromJS for the common cases)
  // a Map's (or a Set's inner Map's) key and value type ids
  const stdKV = (t: any): [number, number] => {
    const m = t.std === 'set' ? (types[t.fields[0].type] as any) : t
    const elem = (name: string) => (types[m.fields.find((f: any) => f.name === name).type] as { elem: number }).elem
    return [elem('__keys'), elem('__vals')]
  }
  const stdKey = (t: any) => types[stdKV(t)[0]]
  // what fromJS says it expected, for a value of type id (its bad(...) texts)
  const wantOf = (id: number): string => {
    const t = types[id] as any
    switch (t.k) {
      case 'int': return 'an integer'
      case 'i64': return 'a 64-bit integer as a decimal string'
      case 'float': case 'duration': case 'frequency': case 'angle': return 'a number'
      case 'bool': return 'true or false'
      case 'char': return 'one character'
      case 'string': return 'a string'
      case 'array': return 'an array'
      case 'struct': {
        if (t.std === 'set') return `an array (${t.name})`
        if (t.std === 'map') return stdKey(t).k === 'string' ? `an object (${t.name})` : `a list of [key, value] pairs (${t.name})`
        return `an object (${t.name})`
      }
      case 'enum': {
        if (t.base === 'Json') return 'any JSON value'
        const names = t.variants.map((v: any) => v.name).join(', ')
        const units = t.variants.filter((v: any) => !v.fields.length).map((v: any) => v.name)
        return units.length === t.variants.length ? `one of ${names}` : `an object whose "type" is one of ${names}${units.length ? ` (or the name alone for ${units.join(', ')})` : ''}`
      }
    }
    return t.k
  }
  const dec = new Map<number, string>()
  const fns: string[] = []
  const helpers = new Set<string>()
  const helper = (name: string, src: string) => {
    if (!helpers.has(name)) helpers.add(name), fns.push(src)
  }
  // the fields of a struct or an enum variant: fromJS writeFields' check (a required field missing while
  // there are keys it does not know: name both), then each field decoded at path.<name>
  // a key that is not there at all: fromJS says "is missing"; j.field() would say null
  const absent = (obj: string, f: { name: string; type: number }, path: string, pad: string, fail = (m: string) => `Err(${m})`) => {
    const t = types[f.type] as any
    if (t.base === 'Option' || t.k === 'void') return ''
    return `${pad}if !${obj}.has(${q(f.name)}) { return ${fail(`"${path} is missing (expected ${wantOf(f.type).replace(/"/g, '\\"')})"`)} }\n`
  }
  const fieldLets = (fs: { name: string; type: number }[], indent: number, strict = false) => {
    const pad = ' '.repeat(indent)
    helper('fields', FIELDS_HELPER)
    const names = `[${fs.map((f) => q(f.name)).join(', ')}]`
    const opt = `[${fs.map((f) => String((types[f.type] as any).base === 'Option')).join(', ')}]`
    const check = `${pad}match __tin_fields(j, path, ${names}, ${opt}) { Ok(_) => {}, Err(e) => return Err(e) }`
    return [check, ...fs.map((f) => `${absent('j', f, '{path}.' + f.name, pad)}${pad}let f_${f.name} = match ${decoder(f.type, strict)}(j.field(${q(f.name)}), "{path}.${f.name}") {\n${pad}  Ok(v) => v,\n${pad}  Err(e) => return Err(e),\n${pad}}`)].join('\n')
  }
  const decoder = (id: number, strict = false): string => {
    const key = strict ? -1 - id : id
    const have = dec.get(key)
    if (have) return have
    const name = strict ? `__tin_ds${id}` : `__tin_d${id}`
    dec.set(key, name)
    const t = types[id]
    const T = typeName(id)
    // a Json value holds any JSON as it is (runtime.ts fromJS)
    if (t.k === 'enum' && t.base === 'Json') {
      fns.push(`fn ${name}(j: Json, path: string): Result<Json, string> => Ok(j)\n`)
      return name
    }
    let body: string
    const bad = (want: string) => `Err("{path}: expected ${want.replace(/"/g, '\\"')}, got {j.stringify()}")`
    switch (t.k) {
      case 'int': {
        // as fromJS: a whole number, then in range (a string only in DECIMAL's grammar)
        const fit = (x: string) => `if ${x} > 2147483647.0 || ${x} < -2147483648.0 { ${bad('a 32-bit integer')} } else { Ok(int(${x})) }`
        body = `match j {\n  Num(x) => if x != floor(x) { ${bad('an integer')} } else { ${fit('x')} },\n${strict ? '' : `  Str(s) => if !__tin_numtext(s, true) { ${bad('an integer')} } else { match parseFloat(s.trim()) { Some(x) => ${fit('x')}, None => ${bad('an integer')} } },\n`}  _ => ${bad('an integer')},\n}`
        helper('numtext', NUMTEXT_HELPER)
        break
      }
      case 'float':
      case 'duration':
      case 'frequency':
      case 'angle': {
        const unit = t.k === 'float' ? '' : t.k === 'duration' ? ' * 1ms' : t.k === 'angle' ? ' * 1rad' : ' * 1Hz'
        body = `match j {\n  Num(x) => Ok(x${unit}),\n${strict ? '' : `  Str(s) => if !__tin_numtext(s, false) { ${bad('a number')} } else { match parseFloat(s.trim()) { Some(x) => Ok(x${unit}), None => ${bad('a number')} } },\n`}  _ => ${bad('a number')},\n}`
        helper('numtext', NUMTEXT_HELPER)
        break
      }
      case 'i64':
        // a decimal string (what the schema asks for) or an exactly representable number, as fromJS
        body = `match j {\n  Str(s) => match __tin_i64(s.trim()) {\n    Ok(n) => Ok(n),\n    Err(k) => if k == 2 { ${bad('a 64-bit integer')} } else { ${bad('a 64-bit integer as a decimal string')} },\n  },\n  Num(x) => if x == floor(x) && abs(x) <= 9007199254740991.0 { Ok(i64(x)) } else { ${bad('a 64-bit integer as a decimal string')} },\n  _ => ${bad('a 64-bit integer as a decimal string')},\n}`
        helper('i64', I64_HELPER)
        break
      case 'bool':
        body = `match j {\n  Bool(b) => Ok(b),\n${strict ? '' : `  Str(s) => if s == "true" { Ok(true) } else if s == "false" { Ok(false) } else { ${bad('true or false')} },\n`}  _ => ${bad('true or false')},\n}`
        break
      case 'char':
        // one character (fromJS: one code point)
        body = `match j {\n  Str(s) => {\n    let cs = s.chars()\n    if cs.len == 1 { Ok(cs[0]) } else { ${bad('one character')} }\n  }\n  _ => ${bad('one character')},\n}`
        break
      case 'string':
        body = `match j {\n  Str(s) => Ok(s),\n${strict ? '' : `  Num(_) => Ok(j.stringify()),\n  Bool(_) => Ok(j.stringify()),\n`}  _ => ${bad('a string')},\n}`
        break
      case 'array': {
        const e = decoder(t.elem, strict)
        body = `{\n  var out: ${typeName(t.elem)}[] = []\n  match j {\n    Arr(xs) => {\n      for i in 0..xs.len {\n        match ${e}(xs[i], "{path}[{i}]") {\n          Ok(v) => out.push(v),\n          Err(e) => return Err(e),\n        }\n      }\n      Ok(out)\n    }\n    _ => ${bad('an array')},\n  }\n}`
        break
      }
      case 'enum': {
        if (t.base !== 'Option' && t.variants.every((v) => !v.fields.length)) {
          body = `match j {\n  Str(s) => {\n${t.variants.map((v) => `    if s == ${q(v.name)} { return Ok(${v.name}) }`).join('\n')}\n    ${bad(`one of ${t.variants.map((v) => v.name).join(', ')}`)}\n  }\n  _ => ${bad(`one of ${t.variants.map((v) => v.name).join(', ')}`)},\n}`
          break
        }
        if (t.base !== 'Option') {
          // runtime.ts fromJS: {"type": "<Variant>", ...fields}, the fields as for a struct
          const arms = t.variants.map((v) => {
            const fs = v.fields.filter((f) => !f.name.startsWith('__'))
            if (!fs.length) return `  if tag == ${q(v.name)} { return Ok(${v.name}) }`
            const make = v.positional ? `${v.name}(${fs.map((f) => `f_${f.name}`).join(', ')})` : `${v.name} { ${fs.map((f) => `${f.name}: f_${f.name}`).join(', ')} }`
            return `  if tag == ${q(v.name)} {\n${fieldLets(fs, 4, strict)}\n    return Ok(${make})\n  }`
          })
          // a variant without fields may also be its name alone, as fromJS reads it
          const units = t.variants.filter((v) => !v.fields.filter((f) => !f.name.startsWith('__')).length).map((v) => q(v.name))
          const named = units.length ? `Str(s) => if ${units.map((u) => `s == ${u}`).join(' || ')} { s } else { "" }, ` : ''
          body = `{\n  let tag = match j { Obj(_) => j.field("type").asStr().or(""), ${named}_ => "" }\n${arms.join('\n')}\n  ${bad(wantOf(id))}\n}`
          break
        }
        const inner = t.variants.find((v) => v.fields.length)!.fields[0].type
        body = `match j {\n  Null => Ok(None),\n  _ => match ${decoder(inner, strict)}(j, path) {\n    Ok(v) => Ok(Some(v)),\n    Err(e) => Err(e),\n  },\n}`
        break
      }
      case 'struct': {
        if (t.std) {
          // fromJS: an object (string keys, in JavaScript's property order), a list of [key, value] pairs, or for a Set
          // an array; one entry per key (as JSON), the last value winning; every key decoded, then every value
          const [kt, vt] = stdKV(t)
          const set = t.std === 'set'
          const read = set
            ? `match j {\n    Arr(xs) => { for x in xs { __tin_entry(&rk, &rv, x, Bool(true)) } }\n    _ => return ${bad(wantOf(id))},\n  }`
            : types[kt].k === 'string'
              ? `match j {\n    Obj(fs) => { for kv in __tin_jsobj(fs) { rk.push(Str(kv.0)); rv.push(kv.1) } }\n    _ => return ${bad(wantOf(id))},\n  }`
              : `match j {\n    Arr(ps) => {\n      for p in ps { match p { Arr(kv) => if kv.len != 2 { return ${bad(wantOf(id))} }, _ => return ${bad(wantOf(id))} } }\n      for p in ps { __tin_entry(&rk, &rv, p.item(0), p.item(1)) }\n    }\n    _ => return ${bad(wantOf(id))},\n  }`
          const dk = decoder(kt, strict)
          const dv = set ? '' : decoder(vt, strict)
          body = `{\n  var rk: Json[] = []\n  var rv: Json[] = []\n  ${read}\n  var ks: ${typeName(kt)}[] = []\n  for i in 0..rk.len {\n    match ${dk}(rk[i], "{path}[{i}]") { Ok(x) => ks.push(x), Err(e) => return Err(e) }\n  }\n` +
            (set
              ? `  var out: ${T} = newSet()\n  for k in ks { out.add(k) }\n  Ok(out)\n}`
              : `  var vs: ${typeName(vt)}[] = []\n  for i in 0..rv.len {\n    match ${dv}(rv[i], "{path}[{i}]") { Ok(x) => vs.push(x), Err(e) => return Err(e) }\n  }\n  var out: ${T} = newMap()\n  for i in 0..ks.len { out.set(ks[i], vs[i]) }\n  Ok(out)\n}`)
          break
        }
        const fs = t.fields.filter((f) => !f.name.startsWith('__'))
        // a tuple is written as one: (a, b), read from {"0": a, "1": b} as toJS writes it
        const made = T.startsWith('(') ? `(${fs.map((f) => `f_${f.name}`).join(', ')})` : `${T} { ${fs.map((f) => `${f.name}: f_${f.name}`).join(', ')} }`
        body = `{\n  match j { Obj(_) => {}, _ => return ${bad(wantOf(id))} }\n${fieldLets(fs, 2, strict)}\n  Ok(${made})\n}`
        break
      }
      default:
        throw new WasiAgentsError(`a tool parameter of type ${T} is not on WASI yet`)
    }
    fns.push(`fn ${name}(j: Json, path: string): Result<${T}, string> ${body.startsWith('{') ? body : `=> ${body}`}\n`)
    return name
  }
  // encoders: T → Json (as toJS + JSON.stringify)
  const enc = new Map<number, string>()
  const encoder = (id: number): string => {
    const have = enc.get(id)
    if (have) return have
    const name = `__tin_e${id}`
    enc.set(id, name)
    const t = types[id]
    const T = typeName(id)
    // a Json value is the JSON it holds (runtime.ts toJS)
    if (t.k === 'enum' && t.base === 'Json') {
      fns.push(`fn ${name}(v: Json): Json => v\n`)
      return name
    }
    let body: string
    switch (t.k) {
      case 'int': case 'float': body = `Num(float(v))`; break
      // a unit value is the number runtime.ts toJS shows: milliseconds, hertz, radians
      case 'duration': body = `Num(v / 1ms)`; break
      case 'frequency': body = `Num(v / 1Hz)`; break
      case 'angle': body = `Num(v / 1rad)`; break
      case 'i64': case 'char': body = `Str(str(v))`; break
      case 'bool': body = `Bool(v)`; break
      case 'string': body = `Str(v)`; break
      case 'void': body = `Null`; break
      case 'array': body = `{\n  var out: Json[] = []\n  for x in v { out.push(${encoder(t.elem)}(x)) }\n  Arr(out)\n}`; break
      case 'struct': {
        if (t.std) {
          // toJS: a Set is an array, a Map an object (string keys, in JavaScript's property order) or [key, value] pairs
          const [kt, vt] = stdKV(t)
          if (t.std === 'set') body = `{\n  var out: Json[] = []\n  for x in v.values() { out.push(${encoder(kt)}(x)) }\n  Arr(out)\n}`
          else if (types[kt].k === 'string') {
              body = `{\n  var out: (string, Json)[] = []\n  for kv in v.entries() { out.push((kv.0, ${encoder(vt)}(kv.1))) }\n  Obj(__tin_jsobj(out))\n}`
          } else body = `{\n  var out: Json[] = []\n  for kv in v.entries() { out.push(Arr([${encoder(kt)}(kv.0), ${encoder(vt)}(kv.1)])) }\n  Arr(out)\n}`
        } else body = `Obj([${t.fields.filter((f) => !f.name.startsWith('__')).map((f) => `(${q(f.name)}, ${encoder(f.type)}(v.${f.name}))`).join(', ')}])`
        break
      }
      case 'enum': {
        if (t.base === 'Option') body = `match v {\n  Some(x) => ${encoder(t.variants.find((x) => x.fields.length)!.fields[0].type)}(x),\n  None => Null,\n}`
        else if (t.variants.every((x) => !x.fields.length)) body = `match v {\n${t.variants.map((x) => `  ${x.name} => Str(${q(x.name)}),`).join('\n')}\n}`
        else {
          // toJS: {"type": "<Variant>", ...fields}
          const arms = t.variants.map((x) => {
            const fs = x.fields
            if (!fs.length) return `  ${x.name} => Obj([("type", Str(${q(x.name)}))]),`
            const pat = x.positional ? `${x.name}(${fs.map((_, i) => `b${i}`).join(', ')})` : `${x.name} { ${fs.map((f, i) => `${f.name}: b${i}`).join(', ')} }`
            return `  ${pat} => Obj([("type", Str(${q(x.name)})), ${fs.map((f, i) => `(${q(f.name)}, ${encoder(f.type)}(b${i}))`).join(', ')}]),`
          })
          body = `match v {\n${arms.join('\n')}\n}`
        }
        break
      }
      default:
        throw new WasiAgentsError(`a tool result of type ${T} is not on WASI yet`)
    }
    fns.push(`fn ${name}(v: ${T}): Json ${body.startsWith('{') ? body : `=> ${body}`}\n`)
    return name
  }
  return { decoder, encoder, absent, fns }
}

/** fromJson on hosts without JS: one `__tin_decode_<T>(text)` per type the program reads; Tin's parseJson says what is not
 *  JSON, then the strict decoder (src/checker.ts builtin fromJson calls one when the program has it) */
export function decodeWrappers(meta: Meta, typeName: (id: number) => string, decoder: (id: number, strict?: boolean) => string): string {
  const slug = (id: number) => typeName(id).replace(/[^A-Za-z0-9]/g, '_')
  return (meta.decodeTypes ?? []).map((id) => `fn __tin_decode_${slug(id)}(text: string): Result<${typeName(id)}, string> {
  match parseJson(text) {
    Ok(j) => ${decoder(id, true)}(j, "$"),
    Err(e) => Err(e),
  }
}
`).join('\n')
}

/** fromJson in a program without agents (WASI/native): the decoders alone. `externDir`: also the clients and the
 *  functions that answer the program's import mcp / py / js externs (src/wasi-mcp.ts, src/wasi-interop.ts), with
 *  servers and bridges started in that folder. */
export function decodeSource(meta: Meta, typeName: (id: number) => string, externDir?: string): string {
  const { decoder, encoder, fns } = codecs(meta.types as TypeDesc[], typeName)
  const wrappers = decodeWrappers(meta, typeName, decoder)
  const mcp = externDir !== undefined ? externsSource(meta, externDir, typeName, decoder, encoder) + '\n' : ''
  return wrappers + '\n' + mcp + fns.join('\n') + '\n' + JSOBJ_HELPERS
}

/** `served`: tool fns the dispatch also runs though no agent lists them (a server's tools on /mcp, src/wasi-endpoints.ts). */
export function agentsSource(meta: Meta, typeName: (id: number) => string, providers = true, externDir?: string, served: number[] = []): string {
  const types = meta.types as TypeDesc[]
  for (const a of meta.agents) {
    if (a.code) throw new WasiAgentsError(`agent ${a.name} has code: true: the code the model writes is compiled and run while the program runs, which needs the Tin compiler and a wasm engine inside the program; a WASI module or a native executable carries neither`)
  }

  // the same tool specs as runtime.ts buildSpecs/toolSpec
  const toolSpec = (index: number) => {
    const tm = meta.tools[index]
    const properties: Record<string, any> = {}
    const required: string[] = []
    for (const p of tm.params) {
      const pt = types[p.type]
      const schema = schemaOf(types, p.type)
      properties[p.name] = p.doc ? { ...schema, description: p.doc } : schema
      if (!(pt.k === 'enum' && pt.base === 'Option')) required.push(p.name)
    }
    return { name: tm.name, description: tm.description || tm.name, schema: { type: 'object', properties, required, additionalProperties: false } }
  }

  const { decoder, encoder, absent, fns } = codecs(types, typeName)
  /** runtime.ts toolOutcome: the text the model reads, and whether it failed */
  const outcome = (id: number, call: string): string => {
    const t = types[id]
    if (t.k === 'void') return `${call}\n      ("ok", false)`
    if (t.k === 'enum' && t.base === 'Result') {
      const ok = t.variants.find((v) => v.name === 'Ok')!.fields[0].type
      const err = t.variants.find((v) => v.name === 'Err')!.fields[0].type
      return `match ${call} {\n        Ok(x) => (__tin_text(${encoder(ok)}(x)), false),\n        Err(e) => (__tin_text(${encoder(err)}(e)), true),\n      }`
    }
    return `(__tin_text(${encoder(id)}(${call})), false)`
  }

  const used = new Set<number>()
  const subs = new Set<string>()
  for (const a of meta.agents) for (const t of a.tools) ('agent' in t ? subs.add(t.agent) : used.add(t.tool))
  // a robot's verbs, lent to an agent for one question (Robot.ask: A.with { lend: [...] }) though none lists them
  const lendable = meta.tools.flatMap((t, i) => (robotTool(t.name) ? [i] : []))
  for (const i of lendable) used.add(i)
  for (const i of served) used.add(i)
  const catchers: string[] = []
  const toolCases = [...used].map((i) => {
    const tm = meta.tools[i]
    const lets = tm.params.map((p) => `${absent('input', p, p.name, '      ', (m) => `("Error: " + ${m}, true)`)}      let a_${p.name} = match ${decoder(p.type)}(input.field(${q(p.name)}), ${q(p.name)}) {\n        Ok(v) => v,\n        Err(e) => return ("Error: " + e, true),\n      }`)
    const fnName = tm.export.replace(/^tool:/, '')
    // the person sees the decoded arguments the tool will run with, not the model's input (as runtime.ts shows them)
    const guard = tm.guarded ? `      if !__host_approve_call(${q(tm.name)}, Obj([${tm.params.map((p) => `(${q(p.name)}, ${encoder(p.type)}(a_${p.name}))`).join(', ')}]).stringify()) { return ("${NOT_APPROVED}", true) }\n` : ''
    // the call runs under __catch: a panic in the tool is its error for the model (runtime.ts runTool), not the end
    const args = tm.params.map((p) => `a_${p.name}`)
    catchers.push(`fn __tin_tc${i}(${[...tm.params.map((p) => `a_${p.name}: ${typeName(p.type)}`), 'out: inout TinToolOut__'].join(', ')}) {\n  let r = {\n      ${outcome(tm.ret, `${fnName}(${args.join(', ')})`)}\n  }\n  out = TinToolOut__ { text: r.0, failed: r.1 }\n}`)
    return `  if name == ${q(tm.name)} {\n${lets.join('\n')}\n${guard}      var out = TinToolOut__ { text: "", failed: false }\n      let began = __host_agent_ctl(2, 0, 0, 0)\n      let m = __catch(__tin_tc${i}(${[...args, '&out'].join(', ')}))\n      if m != 0 {\n        __host_agent_ctl(3, 0, began, 0)\n        return ("Error: " + __tin_unplaced(__str(m)), true)\n      }\n      return (out.text, out.failed)\n  }`
  })
  const textId = types.findIndex((t) => t.k === 'string')
  // a sub-agent is a tool: a panic under its question (its on handler's) is this tool's error, as on tin run
  const subCases = [...subs].map((name, k) => {
    catchers.push(`fn __tin_sc${k}(prompt: string, out: inout TinToolOut__) {
  let raw = __tin_run(${name}, prompt, ${textId})
  if raw.startsWith("O") {
    out = TinToolOut__ { text: raw.slice(1, raw.len), failed: false }
  } else {
    let parts = raw.slice(1, raw.len).split("\\n")
    out = TinToolOut__ { text: "Error: " + join(parts.slice(2, parts.len), "\\n"), failed: true }
  }
}`)
    return `  if name == ${q(name.replace(/\./g, '_'))} {
    let prompt = match input.field("input") { Str(s) => s, Null => "", other => other.stringify() }
    var out = TinToolOut__ { text: "", failed: false }
    let began = __host_agent_ctl(2, 0, 0, 0)
    let m = __catch(__tin_sc${k}(prompt, &out))
    if m != 0 {
      __host_agent_ctl(3, 0, began, 0)
      return ("Error: " + __tin_unplaced(__str(m)), true)
    }
    return (out.text, out.failed)
  }`
  })
  const toolSpecOf = (t: { tool: number } | { agent: string }) => {
    if ('agent' in t) {
      const sub = meta.agents.find((m) => m.name === t.agent)!
      return { name: t.agent.replace(/\./g, '_'), description: sub.description || `Ask the ${t.agent} agent. It answers in text.`, schema: { type: 'object', properties: { input: { type: 'string', description: 'What to ask.' } }, required: ['input'], additionalProperties: false } }
    }
    return toolSpec(t.tool)
  }
  const specs = meta.agents.map((a) => JSON.stringify(a.tools.map(toolSpecOf)))
  const names = meta.agents.map((a) => a.name || 'agent')
  const known = meta.agents.map((a) => a.tools.map((t) => ('agent' in t ? t.agent.replace(/\./g, '_') : meta.tools[t.tool].name)).join(', ') || 'none')

  // typed replies and A.try: one answer spec per reply type, and the functions the checker calls instead of the hosts
  const replyIds = [...new Set([...(meta.askTypes ?? []).filter((id) => types[id].k !== 'string'), ...(meta.tryTypes ?? []).filter((id) => types[id].k !== 'string')])]
  const answers = replyIds.map((id) => {
    const schema = schemaOf(types, id)
    const wrapped = types[id].k !== 'struct'
    return { id, wrapped, spec: JSON.stringify({ name: 'answer', description: 'Give your final answer in the required shape. Call this exactly once, when you are done.', schema: wrapped ? { type: 'object', properties: { value: schema }, required: ['value'], additionalProperties: false } : schema }) }
  })
  const slug = (id: number) => typeName(id).replace(/[^A-Za-z0-9]/g, '_')
  const replyFns = [
    `/// One question to an agent: the loop runs here, in Tin (so a task can wait inside a tool), the agent kept by the
/// host. The agent is this question's until it ends (agent_begin waits for a busy one, or refuses a call that would
/// wait for itself)
fn __tin_run(who: Agent, prompt: string, want: int): string {
  // A.with's options belong to this call, whenever it is answered
  let nextAt = __host_agent_ctl(12, __ptr(who), 0, 0)
  let next = if nextAt == 0 { "" } else { __raw_string(nextAt) }
  let st = parseJson(__host_agent_state(who)).or(Null)
  let code = __host_agent_begin(__ptr(who), st.field("maxTokens").asInt().or(0))
  if code != 0 { return __tin_refused(__tin_label(st.field("site").asInt().or(0)), code) }
  let out = __raw_conv_ask(who, prompt, want, next)
  __host_agent_ctl(1, __ptr(who), 0, 0)
  out
}
fn __tin_ask_string(who: Agent, prompt: string): string {
  let raw = __tin_run(who, prompt, ${textId})
  if !raw.startsWith("O") {
    let parts = raw.slice(1, raw.len).split("\\n")
    let why = join(parts.slice(2, parts.len), "\\n")
    __host_agent_event(4, why, "", 0) // an agent failure: tin run shows it with no backtrace
    panic(why)
  }
  raw.slice(1, raw.len)
}`,
    ...answers.map((a, k) => `fn __tin_ask_${slug(a.id)}(who: Agent, prompt: string): ${typeName(a.id)} {
  let raw = __tin_run(who, prompt, ${1000000 + k})
  if !raw.startsWith("O") {
    let parts = raw.slice(1, raw.len).split("\\n")
    let why = join(parts.slice(2, parts.len), "\\n")
    __host_agent_event(4, why, "", 0) // an agent failure: tin run shows it with no backtrace
    panic(why)
  }
  match ${decoder(a.id)}(parseJson(raw.slice(1, raw.len)).or(Null), "answer") {
    Ok(v) => v,
    Err(e) => panic(e),
  }
}`),
    ...[...new Set(meta.tryTypes ?? [])].map((id) => {
      const k = answers.findIndex((a) => a.id === id)
      const T = typeName(id)
      const ok = k < 0 ? `Ok(raw.slice(1, raw.len))` : `match ${decoder(id)}(parseJson(raw.slice(1, raw.len)).or(Null), "answer") {\n      Ok(v) => Ok(v),\n      Err(e) => Err(Failed(e)),\n    }`
      return `fn __tin_try_${slug(id)}(who: Agent, prompt: string): Result<${T}, AgentError> {
  let raw = __tin_run(who, prompt, ${k < 0 ? textId : 1000000 + k})
  if raw.startsWith("O") {
    return ${ok}
  }
  let parts = raw.slice(1, raw.len).split("\\n")
  let v = parts[0]
  let d = if parts.len > 1 { parts[1] } else { "" }
  let n = parseInt(d).or(0)
  Err(if v == "TurnLimit" { TurnLimit(n) } else if v == "OverBudget" { OverBudget(n) } else if v == "Refused" { Refused(d) } else if v == "Cut" { Cut } else if v == "NoAnswer" { NoAnswer } else { Failed(d) })
}`
    }),
  ]
  const answerChecks = answers.map((a, k) => `  if k == ${k} {\n    match ${decoder(a.id)}(v, "answer") { Ok(_) => return "", Err(e) => return e }\n  }`)

  const decodes = decodeWrappers(meta, typeName, decoder)
  return `
fn __tin_specs(site: int): string {
${specs.map((s, i) => `  if site == ${i} { return ${q(s)} }`).join('\n')}
  "[]"
}
/// the same tool specs as values, built without parsing them on every question (BEST F3); a spec that a Tin
/// expression can't say exactly (an odd number or character, a key JSON.parse would reorder) is parsed as before
fn __tin_specs_json(site: int): Json[] {
${specs.map((s, i) => `  if site == ${i} { return ${jsonExpr(JSON.parse(s)) ?? `parseJson(${q(s)}).or(Arr([])).items()`} }`).join('\n')}
  []
}
fn __tin_label(site: int): string {
${names.map((s, i) => `  if site == ${i} { return ${q(s)} }`).join('\n')}
  "agent"
}
fn __tin_name(site: int): string {
${meta.agents.map((a, i) => `  if site == ${i} { return ${q(a.name)} }`).join('\n')}
  ""
}
fn __tin_known(site: int): string {
${known.map((s, i) => `  if site == ${i} { return ${q(s)} }`).join('\n')}
  "none"
}

fn __tin_answer_spec(k: int): string {
${answers.map((a, k) => `  if k == ${k} { return ${q(a.spec)} }`).join('\n')}
  "null"
}
fn __tin_answer_wrapped(k: int): bool {
${answers.map((a, k) => `  if k == ${k} { return ${a.wrapped} }`).join('\n')}
  false
}
/// "" when v is a valid answer of reply type k, else why not
fn __tin_answer_check(k: int, v: Json): string {
${answerChecks.join('\n')}
  "no such answer"
}
${replyFns.join('\n\n')}

/// runtime.ts toolOutcome: a string as itself, anything else as JSON
fn __tin_text(j: Json): string => match j { Str(s) => s, _ => j.stringify() }

${decodes}${externDir !== undefined ? externsSource(meta, externDir, typeName, decoder, encoder) + '\n' : ''}${fns.join('\n')}
${catchers.length ? 'type TinToolOut__ = { text: string, failed: bool }\n\n' : ''}${catchers.join('\n\n')}

/// runtime.ts unplaced: a panic as a model reads it, without the program's " at line 4:9"
fn __tin_unplaced(s: string): string {
  let i = s.lastIndexOf(" at line ")
  if i < 0 { return s }
  let parts = s.slice(i + 9, s.len).split(":")
  if parts.len == 2 && __tin_digits(parts[0]) && __tin_digits(parts[1]) { s.slice(0, i) } else { s }
}
fn __tin_digits(s: string): bool {
  if s.len == 0 { return false }
  for c in s.chars() {
    if c < '0' || c > '9' { return false }
  }
  true
}

/// the spec of a tool lent for one question, by name (null: not one this program has)
fn __tin_lent_spec(name: string): Json {
${lendable.map((i) => `  if name == ${q(meta.tools[i].name)} { return parseJson(${q(JSON.stringify(toolSpec(i)))}).or(Null) }`).join('\n')}
  Null
}

/// a tool the agent at site calls runs inside its grants too (src/grants.ts)
fn __tin_tool_granted(site: int, name: string, input: Json): (string, bool) {
  let bits = __tin_site_grants(site)
  if bits == 0 { return __tin_tool(site, name, input) }
  let m = __grants_get()
  __grants_set(m | bits)
  let r = __tin_tool(site, name, input)
  __grants_set(m)
  r
}

fn __tin_site_grants(site: int): int {
${meta.agents.filter((a) => a.grants).map((a) => `  if site == ${a.id} { return ${a.grants} }`).join('\n')}
  0
}

fn __tin_tool(site: int, name: string, input: Json): (string, bool) {
${toolCases.join('\n')}
${subCases.join('\n')}
  ("Unknown tool: {name}. Available tools: {__tin_known(site)}", true)
}

${agentsTail(providers)}`
}

/** fromJS's object order and dedupe, for decoders of Maps and for the agent loop (agentsTail starts with it). */
export const JSOBJ_HELPERS = `// fromJS reads an object through JavaScript: one entry per key (the last value winning, in the place of the first) and
// keys that are array indices (0, 1, ... below 2^32 - 1) first, by value; __tin_entry dedupes [key, value] pairs by the
// key's JSON, as fromJS does with JSON.stringify
fn __tin_isindex(k: string): bool {
  if k.len == 0 || k.len > 10 || (k.len > 1 && k.byteAt(0) == 48) { return false }
  for i in 0..k.len { if k.byteAt(i) < 48 || k.byteAt(i) > 57 { return false } }
  k.len < 10 || k < "4294967295"
}
fn __tin_entry(ks: inout Json[], vs: inout Json[], k: Json, v: Json) {
  let id = k.stringify()
  for i in 0..ks.len {
    if ks[i].stringify() == id {
      vs[i] = v
      return
    }
  }
  ks.push(k)
  vs.push(v)
}
fn __tin_jsobj(fs: (string, Json)[]): (string, Json)[] {
  var ks: string[] = []
  var vs: Json[] = []
  for kv in fs {
    var at = -1
    for i in 0..ks.len { if ks[i] == kv.0 { at = i } }
    if at >= 0 { vs[at] = kv.1 } else {
      ks.push(kv.0)
      vs.push(kv.1)
    }
  }
  var out: (string, Json)[] = []
  var taken: bool[] = []
  for _ in 0..ks.len { taken.push(false) }
  while true {
    var best = -1
    for i in 0..ks.len {
      if !taken[i] && __tin_isindex(ks[i]) && (best < 0 || parseFloat(ks[i]).or(0.0) < parseFloat(ks[best]).or(0.0)) { best = i }
    }
    if best < 0 { break }
    taken[best] = true
    out.push((ks[best], vs[best]))
  }
  for i in 0..ks.len { if !taken[i] { out.push((ks[i], vs[i])) } }
  out
}
`

/**
 * The agent runtime's fixed part (the mock model, the providers' glue, the loop): it depends only on whether the
 * real providers are compiled in. compiler/nojs.tin carries both variants (scripts/gen-std-source.ts), so tinc
 * generates the same source.
 */
export function agentsTail(providers: boolean): string {
  return `${JSOBJ_HELPERS}/// A JSON value as JSON.parse would give it to JavaScript code (objects deduped and in property order, all the way
/// down): what a model sent, before the loop keeps it, so the conversation sent back is the one the JS host sends
fn __tin_jsorder(j: Json): Json {
  match j {
    Obj(fs) => {
      var out: (string, Json)[] = []
      for kv in __tin_jsobj(fs) { out.push((kv.0, __tin_jsorder(kv.1))) }
      Obj(out)
    }
    Arr(xs) => {
      var out: Json[] = []
      for x in xs { out.push(__tin_jsorder(x)) }
      Arr(out)
    }
    _ => j,
  }
}

// ── the mock model (src/models.ts mockChat) ──────────────────────────────

type TinMockPool__ = { nums: float[], strs: string[], prompt: string }

fn __tin_isdigit(c: int): bool => c >= 48 && c <= 57
/// the matches of /-?\\d+(\\.\\d+)?/g, as numbers
fn __tin_nums(s: string): float[] {
  var out: float[] = []
  var i = 0
  while i < s.len {
    let c = s.byteAt(i)
    var st = -1
    if __tin_isdigit(c) { st = i } else if c == 45 && i + 1 < s.len && __tin_isdigit(s.byteAt(i + 1)) { st = i }
    if st < 0 { i += 1; continue }
    var j = st + 1
    while j < s.len && __tin_isdigit(s.byteAt(j)) { j += 1 }
    if j + 1 < s.len && s.byteAt(j) == 46 && __tin_isdigit(s.byteAt(j + 1)) {
      j += 1
      while j < s.len && __tin_isdigit(s.byteAt(j)) { j += 1 }
    }
    out.push(parseFloat(s.slice(st, j)).or(0.0))
    i = j
  }
  out
}
/// the matches of /"([^"]+)"|'([^']+)'/g
fn __tin_strs(s: string): string[] {
  var out: string[] = []
  var i = 0
  while i < s.len {
    let c = s.byteAt(i)
    if c == 34 || c == 39 {
      var j = i + 1
      while j < s.len && s.byteAt(j) != c { j += 1 }
      if j < s.len && j > i + 1 {
        out.push(s.slice(i + 1, j))
        i = j + 1
        continue
      }
    }
    i += 1
  }
  out
}
fn __tin_word(s: string, w: string): bool {
  var at = 0
  loop {
    let rest = s.slice(at, s.len)
    let k = rest.indexOf(w)
    if k < 0 { return false }
    let st = at + k
    let en = st + w.len
    let before = st == 0 || !__tin_wordc(s.byteAt(st - 1))
    let after = en >= s.len || !__tin_wordc(s.byteAt(en))
    if before && after { return true }
    at = st + 1
  }
  false
}
fn __tin_wordc(c: int): bool => (c >= 48 && c <= 57) || (c >= 65 && c <= 90) || (c >= 97 && c <= 122) || c == 95

fn __tin_sample(schema: Json, pool: inout TinMockPool__): Json {
  match schema { Null => return Null, _ => {} }
  if schema.has("enum") {
    let lower = pool.prompt.lower()
    let vals = schema.field("enum").items()
    for v in vals {
      if lower.contains(__tin_text(v).lower()) { return v }
    }
    return if vals.len > 0 { vals[0] } else { Null }
  }
  if schema.has("anyOf") { return __tin_sample(schema.field("anyOf").item(0), &pool) }
  let t = schema.field("type").asStr().or("")
  if t == "integer" {
    if pool.nums.len == 0 { return Num(0.0) }
    let x = pool.nums[0]
    pool.nums = pool.nums.slice(1, pool.nums.len)
    return Num(round(x))
  }
  if t == "number" {
    if pool.nums.len == 0 { return Num(0.0) }
    let x = pool.nums[0]
    pool.nums = pool.nums.slice(1, pool.nums.len)
    return Num(x)
  }
  if t == "boolean" {
    let l = pool.prompt.lower()
    return Bool(__tin_word(l, "yes") || __tin_word(l, "true"))
  }
  if t == "string" {
    if pool.strs.len == 0 { return Str(pool.prompt) }
    let s = pool.strs[0]
    pool.strs = pool.strs.slice(1, pool.strs.len)
    return Str(s)
  }
  if t == "array" { return Arr([__tin_sample(schema.field("items"), &pool)]) }
  if t == "object" {
    let props = schema.field("properties")
    var req: string[] = []
    if schema.has("required") { for r in schema.field("required").items() { req.push(r.asStr().or("")) } } else { for kv in props.entries() { req.push(kv.0) } }
    var out: (string, Json)[] = []
    for k in req { out.push((k, __tin_sample(props.field(k), &pool))) }
    return Obj(out)
  }
  Null
}

fn __tin_ceil4(n: int): int => (n + 3) / 4
/// The JSON length of the messages' contents, from the cached length of the first known ones (every message but the last
/// can't change any more), and the new cache: (length, known, sum)
fn __tin_convlen(messages: Json[], known0: int, sum0: int): (int, int, int) {
  var known = known0
  var sum = sum0
  while known < messages.len - 1 {
    sum += __tin_fieldlen16(messages[known], "content")
    known += 1
  }
  var n = sum
  for i in known..messages.len { n += __tin_fieldlen16(messages[i], "content") }
  (n, known, sum)
}
/// JavaScript's length (UTF-16 code units) of Str(s).stringify(), what the JS host's token count measures, without
/// writing the text (the escapes __raw_json_quote writes; a 4-byte UTF-8 character is 2 units)
fn __tin_strlen16(s: string): int {
  var n = 2
  for i in 0..s.len {
    let c = s.byteAt(i)
    if c < 32 { n += if c == 8 || c == 9 || c == 10 || c == 12 || c == 13 { 2 } else { 6 } }
    else if c == 34 || c == 92 { n += 2 }
    else {
      if c < 128 || c >= 192 { n += 1 }
      if c >= 240 { n += 1 }
    }
  }
  n
}
/// The same for j.stringify()
fn __tin_jlen16(j: Json): int {
  match j {
    Null => 4,
    Bool(b) => if b { 4 } else { 5 },
    Num(x) => __json_num(x).len,
    Str(s) => __tin_strlen16(s),
    Arr(xs) => __tin_arrlen16(xs),
    Obj(fs) => {
      var n = 2 + max(0, fs.len - 1)
      for f in fs { n += __tin_strlen16(f.0) + 1 + __tin_jlen16(f.1) }
      n
    }
  }
}
fn __tin_arrlen16(xs: Json[]): int {
  var n = 2 + max(0, xs.len - 1)
  for x in xs { n += __tin_jlen16(x) }
  n
}
/// __tin_jlen16(j.field(name)) without copying the field (the last one wins, as in Json.field)
fn __tin_fieldlen16(j: Json, name: string): int {
  match j {
    Obj(fs) => {
      var i = fs.len - 1
      while i >= 0 {
        if fs[i].0 == name { return __tin_jlen16(fs[i].1) }
        i -= 1
      }
      4
    }
    _ => 4,
  }
}

/// j.field(name).asStr().or("") without copying the field (the last one wins, as in Json.field). The loop reads the
/// conversation through this and the two below: Json.field and Json.items return deep copies
fn __tin_str(j: Json, name: string): string {
  match j {
    Obj(fs) => {
      var i = fs.len - 1
      while i >= 0 {
        if fs[i].0 == name { return match fs[i].1 { Str(s) => s, _ => "" } }
        i -= 1
      }
      ""
    }
    _ => "",
  }
}
/// the text blocks among these, joined (but for the loop's own reminder to call answer)
fn __tin_texts(blocks: Json): string {
  var out = ""
  var any = false
  match blocks {
    Arr(bs) => {
      for b in bs {
        if __tin_str(b, "type") == "text" {
          let t = __tin_str(b, "text")
          if !t.startsWith("Reply by calling the \`answer\` tool") {
            out = if any { out + "\\n" + t } else { t }
            any = true
          }
        }
      }
    }
    _ => {}
  }
  out
}
fn __tin_textof(m: Json): string {
  match m {
    Obj(fs) => {
      var i = fs.len - 1
      while i >= 0 {
        if fs[i].0 == "content" { return __tin_texts(fs[i].1) }
        i -= 1
      }
      ""
    }
    _ => "",
  }
}
/// what the tool results among these blocks say, joined, and whether there was one
fn __tin_summary(blocks: Json): (string, bool) {
  var summary = ""
  var has = false
  match blocks {
    Arr(bs) => {
      for b in bs {
        if __tin_str(b, "type") == "tool_result" {
          let said = __tin_str(b, "text")
          // a refusal is not a failure, and a server's reason comes along (src/models.ts mockChat)
          let piece = if !b.field("isError").asBool().or(false) { said } else { __tin_refusal(said) }
          summary = if has { summary + "; " + piece } else { piece }
          has = true
        }
      }
    }
    _ => {}
  }
  (summary, has)
}
/// What the mock says of a tool result that failed: a refusal ("Tool call not approved[: why]. Do not retry it; continue
/// without it.", src/runtime.ts notApproved) as not approved, with the reason; anything else as an error
fn __tin_refusal(said: string): string {
  let pre = "Tool call not approved"
  let post = ". Do not retry it; continue without it."
  if !said.startsWith(pre) || !said.endsWith(post) || said.len < pre.len + post.len { return "error: " + said }
  if said.len == pre.len + post.len { return "not approved, nothing was done" }
  if !said.slice(pre.len, said.len).startsWith(": ") { return "error: " + said }
  let why = said.slice(pre.len + 2, said.len - post.len)
  if why.len == 0 { "not approved, nothing was done" } else { "not approved, nothing was done ({why})" }
}
fn __tin_results(m: Json): (string, bool) {
  match m {
    Obj(fs) => {
      var i = fs.len - 1
      while i >= 0 {
        if fs[i].0 == "content" { return __tin_summary(fs[i].1) }
        i -= 1
      }
      ("", false)
    }
    _ => ("", false),
  }
}
/// __tin_sample of j.field(name), without copying the schema first
fn __tin_sample_field(j: Json, name: string, pool: inout TinMockPool__): Json {
  match j {
    Obj(fs) => {
      var i = fs.len - 1
      while i >= 0 {
        if fs[i].0 == name { return __tin_sample(fs[i].1, &pool) }
        i -= 1
      }
      Null
    }
    _ => Null,
  }
}

/// the question being answered: the most recent thing the user actually said (models.ts questionOf)
fn __tin_question(messages: Json[]): string {
  var i = messages.len - 1
  while i >= 0 {
    if __tin_str(messages[i], "role") == "user" {
      let t = __tin_textof(messages[i])
      if t.len > 0 { return t }
    }
    i -= 1
  }
  ""
}
fn __tin_answer_with(messages: Json[], answer: Json, summary: string): Json {
  let q = __tin_question(messages)
  let props = answer.field("schema").field("properties")
  var keys: string[] = []
  for kv in props.entries() { keys.push(kv.0) }
  let scalar = join(keys, ",") == "value"
  let fromResults = __tin_nums(summary)
  var nums: float[] = []
  if scalar {
    for x in fromResults { nums.push(x) }
    for x in __tin_nums(q) { nums.push(x) }
  } else {
    for x in __tin_nums(q) { nums.push(x) }
    for x in fromResults { nums.push(x) }
  }
  var pool = TinMockPool__ { nums: nums, strs: __tin_strs(q), prompt: q }
  let id = __host_agent_event(0, "", "", 0)
  Obj([("type", Str("tool_use")), ("id", Str("mock_{id}")), ("name", Str("answer")), ("input", __tin_sample(answer.field("schema"), &pool))])
}

/// mockChat: (content blocks, stop, input tokens, output tokens)
fn __tin_mock(system: string, messages: Json[], tools: Json[], convLen: int, toolsLen: int): (Json[], string, int, int) {
  let at = messages.len - 1
  var answer = Null
  // the tools by index: a spec (its schema too) is not copied to be looked at
  var others: int[] = []
  for i in 0..tools.len { if __tin_str(tools[i], "name") == "answer" { answer = tools[i] } else { others.push(i) } }
  let typed = match answer { Null => false, _ => true }
  let results = __tin_results(messages[at])
  let summary = results.0
  let has = results.1
  let prompt = __tin_textof(messages[at])
  var content: Json[] = []
  var stop = "end"
  if has && prompt.len == 0 {
    if typed {
      content.push(__tin_answer_with(messages, answer, summary))
      stop = "tool_use"
    } else {
      content.push(Obj([("type", Str("text")), ("text", Str("mock: " + summary))]))
    }
  } else {
    let lower = prompt.lower()
    var calls: int[] = []
    for i in others { if lower.contains(__tin_str(tools[i], "name").lower()) { calls.push(i) } }
    if calls.len == 0 && prompt.len > 0 && others.len > 0 { calls.push(others[0]) }
    if calls.len > 0 {
      var pool = TinMockPool__ { nums: __tin_nums(prompt), strs: __tin_strs(prompt), prompt: prompt }
      for i in calls {
        let id = __host_agent_event(0, "", "", 0)
        let input = __tin_sample_field(tools[i], "schema", &pool)
        content.push(Obj([("type", Str("tool_use")), ("id", Str("mock_{id}")), ("name", Str(__tin_str(tools[i], "name"))), ("input", input)]))
      }
      stop = "tool_use"
    } else if typed {
      content.push(__tin_answer_with(messages, answer, ""))
      stop = "tool_use"
    } else {
      content.push(Obj([("type", Str("text")), ("text", Str("mock: " + prompt))]))
    }
  }
  // the length of [system, contents, tools] as JSON, measured without writing it (the history is walked every turn)
  // convLen: the messages' contents (the loop keeps a running total, so this is not a walk of the whole history)
  let input = 2 + __tin_strlen16(system) + 1 + 2 + max(0, messages.len - 1) + convLen + 1 + toolsLen
  let output = __tin_arrlen16(content)
  (content, stop, __tin_ceil4(input), __tin_ceil4(output))
}

// ── real models: the providers written in Tin (std/models), picked by name as src/providers.ts does ──
${providers ? modelsSource().replace(/\nfn main\(\) \{\}\n?/, '\n').replace('guarded tool fn chat(provider: string, options: string, request: string): string {', 'fn __tin_chat(provider: string, options: string, request: string, h: int): string {').replace('let onText: (string) => void = (t) => write(t)', 'let onText: (string) => void = (t) => { __host_agent_event(1, t, "", 0) }') : ''}

fn __tin_envor(name: string, fallback: string): string {
  let v = env(name)
  if v.len > 0 { v } else { fallback }
}
/// (provider, model id, options JSON) for a model name, or ("", "", why). Names, fallback chains
/// and routes resolve as src/env-models.ts + src/routing.ts do (std/models/route.tin: envModel,
/// ModelRouter); a chain or a route is checked when it is called.
fn __tin_resolve(wanted: string): (string, string, string) {
  if wanted.contains("|") || wanted.trim().startsWith("route") { return ("route", wanted, "") }
  match envModel(wanted) {
    Ok(r) => (r.0, r.1, r.2.stringify()),
    Err(e) => ("", "", e.message + " here (under WASI: mock, or provider:model for anthropic, openai, openai-responses, gemini, mistral, ollama, llamacpp, llamaapi, litellm, writer, vercel, bedrock)"),
  }
}

// ── the agent loop (runtime.ts askNow, text replies) ─────────────────────

fn __tin_agent_init(site: int, model: string, system: string, maxTurns: int, maxTokens: int): string =>
  Obj([("site", Num(float(site))), ("model", Str(model)), ("system", Str(system)), ("maxTurns", Num(float(maxTurns))), ("maxTokens", Num(float(maxTokens)))]).stringify()

/// a question as content blocks (runtime.ts promptBlocks): plain text, or A.ask([text(...), image(...)])
fn __tin_prompt_blocks(prompt: string): Json[] {
  let mark = "\\u{0}tin-parts\\u{0}"
  if !prompt.startsWith(mark) { return [Obj([("type", Str("text")), ("text", Str(prompt))])] }
  map(parseJson(prompt.slice(mark.len, prompt.len)).or(Arr([])).items(), (b) => if b.field("type").asStr().or("") == "text" && b.entries().len == 2 { b } else { Obj([("type", Str("part")), ("block", b)]) })
}

/// A.lastReply(): what the last model call reported (runtime.ts replyInfo)
fn __tin_reply_info(r: Json): Json {
  var out = Obj([("stop", r.field("stop")), ("input", r.field("inputTokens")), ("output", r.field("outputTokens"))])
  for k in ["responseId", "responseModel", "stopReason", "stopSequence", "cacheReadTokens", "cacheWriteTokens", "reasoningTokens", "usage", "citations", "extra"] {
    if r.has(k) { out = out.with(k, r.field(k)) }
  }
  out
}

/// agent_opts: the request options go in the state (the loop puts them in each request)
fn __tin_agent_opts(state: string, json: string): string => parseJson(state).or(Null).with("options", parseJson(json).or(Null)).stringify()

// The conversation lives in Tin memory between questions: the host keeps a pointer to the Json[] (agent_conv) and
// these raw wrappers lend it to the loop as an inout value, so a question changes it in place instead of parsing,
// copying and writing the whole history each time. reset() drops it (__raw_conv_drop, called by the host). The host
// has the pointer all along (__tin_keep): a question whose task is stopped is put right where it is (__raw_conv_abandon).
fn __raw_conv_ask(who: Agent, prompt: string, want: int, next: string): string {
  let p = __host_agent_conv(who)
  var m: Json[] = if p == 0 { [] } else { __val(p) }
  __host_agent_set_conv(who, __ptr(m))
  let out = __tin_agent_ask(who, prompt, want, next, &m)
  __host_agent_set_conv(who, __ptr(m))
  out
}
fn __raw_conv_abandon(p: int, n0: int, packed: int): int {
  var m: Json[] = __val(p)
  __tin_settle(&m, n0, packed, false)
  __ptr(m)
}
fn __raw_string(p: int): string => __str(p)
fn __raw_system(p: int): string {
  let f: () => string = __val(p)
  f()
}
fn __tin_keep(who: Agent, messages: inout Json[]) {
  __host_agent_set_conv(who, __ptr(messages))
}
/// A question that ends without an answer (runtime.ts settleHistory, the same rule). When it ran no tool, the conversation is
/// as it was before it (n0 messages; the one before may have been merged into). Else what its tools did stays, up to the
/// last results, and a note says that it ended. shrink: the model could not take the conversation, so what unanswered
/// questions left in it is cut short (__tin_shorten).
fn __tin_settle(messages: inout Json[], n0: int, packed: int, shrink: bool) {
  if messages.len < n0 { return }
  let structured = packed % 2 == 1
  var ran = false
  for i in n0..messages.len {
    if __tin_str(messages[i], "role") != "assistant" { continue }
    for b in messages[i].field("content").items() {
      if __tin_str(b, "type") == "tool_use" && !(structured && __tin_str(b, "name") == "answer") { ran = true }
    }
  }
  if !ran {
    while messages.len > n0 { messages.pop() }
    let len = packed / 2
    if n0 > 0 && __tin_blocks(messages[n0 - 1]) > len { messages[n0 - 1] = messages[n0 - 1].with("content", Arr(messages[n0 - 1].field("content").items().slice(0, len))) }
  } else {
    while messages.len > n0 && !__tin_results(messages[messages.len - 1]).1 { messages.pop() }
    messages.push(__tin_said(__tin_note()))
  }
  if shrink { __tin_shorten(&messages) }
}
fn __tin_note(): string => "(That question ended without an answer. The tool calls above did run, except where a result says it may not have.)"
/// An assistant message of one text
fn __tin_said(text: string): Json => Obj([("role", Str("assistant")), ("content", Arr([Obj([("type", Str("text")), ("text", Str(text))])]))])
/// The model could not take the conversation (runtime.ts shortenEnded, the same rule): what every unanswered question
/// left in it is cut short, in place. Its long results are removed; one that is still long becomes a record: the start of
/// the question and the names of the tools it called.
fn __tin_shorten(messages: inout Json[]) {
  var end = messages.len - 1
  while end >= 0 {
    if !__tin_is_note(messages[end]) {
      end -= 1
      continue
    }
    var start = end - 1
    while start >= 0 && !__tin_asked(messages[start]) { start -= 1 }
    if start < 0 {
      end -= 1
      continue
    }
    // (results in the message the question begins in answer the question before it)
    var span: Json[] = [messages[start]]
    for i in start + 1..end + 1 { span.push(__tin_shrunk(messages[i])) }
    if __tin_units(Arr(span).stringify()) > 2000 { span = __tin_record(span) }
    var after: Json[] = []
    for i in end + 1..messages.len { after.push(messages[i]) }
    while messages.len > start { messages.pop() }
    for m in span { messages.push(m) }
    for m in after { messages.push(m) }
    end = start - 1
  }
}
fn __tin_is_note(m: Json): bool {
  if __tin_str(m, "role") != "assistant" { return false }
  let blocks = m.field("content").items()
  blocks.len == 1 && __tin_str(blocks[0], "type") == "text" && __tin_str(blocks[0], "text") == __tin_note()
}
/// Does a question begin in m: a user message with more than results and the loop's own words (runtime.ts NUDGES)
fn __tin_asked(m: Json): bool {
  if __tin_str(m, "role") != "user" { return false }
  for b in m.field("content").items() {
    let ty = __tin_str(b, "type")
    if ty == "tool_result" { continue }
    let text = __tin_str(b, "text")
    if ty != "text" || !(text.startsWith("Your last reply was empty. Reply with your final answer.") || text.startsWith("Reply by calling the \`answer\` tool with your final answer.") || text.startsWith("That was not a valid answer (")) { return true }
  }
  false
}
/// The short record of an unanswered question: the start of what was asked, and which tools it called
fn __tin_record(span: Json[]): Json[] {
  var names: string[] = []
  var counts: int[] = []
  for m in span {
    for b in m.field("content").items() {
      if __tin_str(b, "type") != "tool_use" || __tin_str(b, "name") == "answer" { continue }
      let name = __tin_str(b, "name")
      let at = names.indexOf(name)
      if at >= 0 { counts[at] += 1 } else {
        names.push(name)
        counts.push(1)
      }
    }
  }
  var called: string[] = []
  for i in 0..names.len { called.push(if counts[i] > 1 { "{names[i]} ({counts[i]} times)" } else { names[i] }) }
  var blocks: Json[] = []
  for b in span[0].field("content").items() { if __tin_str(b, "type") == "tool_result" { blocks.push(b) } }
  for b in span[0].field("content").items() { if __tin_str(b, "type") != "tool_result" { blocks.push(__tin_short(b)) } }
  let said = "(That question ended without an answer: the model could not take the conversation with it, so its tool calls and results are gone. It called: {join(called, ", ")}.)"
  [Obj([("role", Str("user")), ("content", Arr(blocks))]), __tin_said(said)]
}
/// A block of a question, as its short record keeps it: the first 500 characters of a text
fn __tin_short(b: Json): Json {
  if __tin_str(b, "type") != "text" { return Obj([("type", Str("text")), ("text", Str("(an image or a document, removed)"))]) }
  let text = __tin_str(b, "text")
  var n = 0
  for i in 0..text.len {
    let c = text.byteAt(i)
    if c < 128 || c >= 192 {
      if n == 500 { return Obj([("type", Str("text")), ("text", Str(text.slice(0, i) + "…"))]) }
      n += 1
    }
  }
  b
}
/// m with its long tool results removed
fn __tin_shrunk(m: Json): Json {
  if !__tin_results(m).1 { return m }
  var blocks: Json[] = []
  for b in m.field("content").items() {
    if __tin_str(b, "type") == "tool_result" && __tin_units(__tin_str(b, "text")) > 1000 {
      blocks.push(b.with("text", Str("(result removed: the model could not take the conversation with it)")))
    } else {
      blocks.push(b)
    }
  }
  m.with("content", Arr(blocks))
}
/// JavaScript's s.length (UTF-16 code units)
fn __tin_units(s: string): int {
  var n = 0
  for i in 0..s.len {
    let c = s.byteAt(i)
    if c < 128 || c >= 192 { n += 1 }
    if c >= 240 { n += 1 }
  }
  n
}
fn __raw_conv_save(who: Agent): string {
  let p = __host_agent_conv(who)
  var m: Json[] = if p == 0 { [] } else { __val(p) }
  let out = __tin_save(who, &m)
  __host_agent_set_conv(who, __ptr(m))
  out
}
fn __raw_conv_restore(who: Agent, text: string): Result<int, string> {
  let p = __host_agent_conv(who)
  var m: Json[] = if p == 0 { [] } else { __val(p) }
  let out = __tin_restore(who, text, &m)
  __host_agent_set_conv(who, __ptr(m))
  out
}
fn __raw_conv_drop(p: int): int {
  let m: Json[] = __val(p)
  __drop_val(m)
  0
}

/// A.save(): the conversation and counters as runtime.ts writes them. While a question is being answered, the
/// conversation as it was before that question
fn __tin_save(who: Agent, messages: inout Json[]): string {
  let st = parseJson(__host_agent_state(who)).or(Null)
  let began = __host_agent_ctl(5, __ptr(who), 0, 0)
  var kept: Json[] = []
  if began >= 0 {
    for i in 0..min(began, messages.len) { kept.push(messages[i]) }
    // the question's text may have joined the message before it
    let len = __host_agent_ctl(6, __ptr(who), 0, 0) / 2
    if kept.len == began && began > 0 && kept[began - 1].field("content").items().len > len {
      var blocks: Json[] = []
      let all = kept[began - 1].field("content").items()
      for i in 0..len { blocks.push(all[i]) }
      kept[began - 1] = kept[began - 1].with("content", Arr(blocks))
    }
  }
  Obj([("tin", Str("agent")), ("version", Num(1.0)), ("agent", Str(__tin_name(st.field("site").asInt().or(0)))), ("messages", Arr(if began >= 0 { kept } else { messages })), ("turns", Num(float(__host_agent_turns(who)))), ("tokens", Num(float(__host_agent_tokens(who))))]).stringify()
}
fn __tin_okblock(b: Json): bool {
  let ty = b.field("type").asStr().or("")
  let isStr = (j: Json) => match j { Str(_) => true, _ => false }
  (ty == "text" && isStr(b.field("text"))) || (ty == "part" && (match b.field("block") { Obj(_) => true, _ => false })) || (ty == "tool_use" && isStr(b.field("id")) && isStr(b.field("name"))) || (ty == "tool_result" && isStr(b.field("id")) && isStr(b.field("text")))
}
/// Whether each tool call is answered by the message after it, and each result answers one (runtime.ts paired)
fn __tin_paired(messages: Json[]): bool {
  var open: string[] = []
  for m in messages {
    var calls: string[] = []
    var results: string[] = []
    for b in m.field("content").items() {
      let ty = __tin_str(b, "type")
      if ty == "tool_use" {
        let id = __tin_str(b, "id")
        if calls.contains(id) { return false }
        calls.push(id)
      }
      if ty == "tool_result" { results.push(__tin_str(b, "id")) }
    }
    let user = __tin_str(m, "role") == "user"
    if (user && calls.len > 0) || (!user && results.len > 0) || results.len != open.len { return false }
    for id in open { if !results.contains(id) { return false } }
    open = calls
  }
  open.len == 0
}
/// A.restore(text): checked as runtime.ts checks it; Ok(messages) or Err(why)
fn __tin_restore(who: Agent, text: string, messages: inout Json[]): Result<int, string> {
  let s = match parseJson(text) {
    Ok(j) => j,
    Err(_) => return Err("not a saved agent: the text is not JSON"),
  }
  var valid = s.field("tin").asStr().or("") == "agent" && s.field("version").asNum().or(0.0) == 1.0
  let msgs = match s.field("messages") { Arr(xs) => xs, _ => { valid = false; [] } }
  for m in msgs {
    let role = m.field("role").asStr().or("")
    if role != "user" && role != "assistant" { valid = false }
    match m.field("content") {
      Arr(bs) => { for b in bs { if !__tin_okblock(b) { valid = false } } }
      _ => { valid = false }
    }
  }
  if !valid { return Err("not a saved agent: expected the text A.save() returns") }
  let st = parseJson(__host_agent_state(who)).or(Null)
  if __host_agent_ctl(5, __ptr(who), 0, 0) >= 0 {
    return Err("{__tin_label(st.field("site").asInt().or(0))} is answering a question: restore it when that question is done")
  }
  var tools: string[] = []
  for t in parseJson(__tin_specs(st.field("site").asInt().or(0))).or(Arr([])).items() { tools.push(t.field("name").asStr().or("")) }
  for m in msgs {
    for b in m.field("content").items() {
      if b.field("type").asStr().or("") == "tool_use" {
        let n = b.field("name").asStr().or("")
        if !tools.contains(n) && n != "answer" { return Err("the saved conversation calls '{n}', which this agent does not have") }
      }
    }
  }
  if !__tin_paired(msgs) { return Err("not a saved agent: a tool call in it has no result, or a result answers no call") }
  match s.field("agent") {
    Str(of) => {
      let me = __tin_name(st.field("site").asInt().or(0))
      if of != me {
        let theirs = if of.len > 0 { "agent {of}" } else { "an agent without a name" }
        let mine = if me.len > 0 { "agent {me}" } else { "an agent without a name" }
        return Err("this is a saved conversation of {theirs}, and this is {mine}")
      }
    }
    _ => {}
  }
  messages = msgs
  __host_agent_ctl(17, __ptr(who), s.field("turns").asInt().or(0), s.field("tokens").asInt().or(0))
  __host_agent_ctl(16, __ptr(who), 0, 0)
  Ok(msgs.len)
}

fn __tin_push(messages: inout Json[], role: string, content: Json[]) {
  if messages.len > 0 && __tin_str(messages[messages.len - 1], "role") == role && !messages[messages.len - 1].has("raw") {
    let last = messages[messages.len - 1]
    var all = last.field("content").items()
    for b in content { all.push(b) }
    messages[messages.len - 1] = Obj([("role", Str(role)), ("content", Arr(all))])
  } else {
    messages.push(Obj([("role", Str(role)), ("content", Arr(content))]))
  }
}

/// The loop failed (runtime.ts AgentFailure): "E" + variant, detail, message
fn __tin_fail(variant: string, detail: string, message: string): string => "E" + variant + "\\n" + detail + "\\n" + message

/// A call agent_begin refused (runtime.ts refusal), in the same words
fn __tin_refused(label: string, code: int): string {
  let why = if code == 1 {
    "asked again while it is answering a question this call is part of, so the answer would never come; ask {label}.fresh() for a separate conversation"
  } else if code == 2 {
    "agents nested more than 16 deep (a recursion that does not end?)"
  } else {
    "waiting for it would never end: the question it is answering waits for an agent that this call is part of"
  }
  __tin_fail("Failed", why, "{label}: {why}")
}

/// A question that gave no answer: the history is put right, then the failure
fn __tin_gaveup(who: Agent, messages: inout Json[], n0: int, packed: int, shrink: bool, variant: string, detail: string, message: string): string {
  __tin_settle(&messages, n0, packed, shrink)
  __tin_keep(who, &messages)
  __tin_fail(variant, detail, message)
}

/// One question (runtime.ts askNow). want: a string type id (text), or 1000000 + k for typed reply k.
/// "O" + reply text or answer JSON, or a failure (__tin_fail)
/// gen_ai.provider.name / gen_ai.request.model for a model string (src/otel-genai.ts providerOf)
fn __otel_provider(m: string): string {
  if m == "mock" { return "tin.mock" }
  if m.contains("|") || m.trim().startsWith("route") { return "tin.routing" }
  let i = m.indexOf(":")
  let p = if i > 0 { m.slice(0, i).lower() } else { "" }
  if [${PREFIXES.map((x) => JSON.stringify(x)).join(', ')}].contains(p) {
    if p == "openai-responses" { return "openai" }
    if p == "gemini" { return "gcp.gemini" }
    if p == "mistral" { return "mistral_ai" }
    if p == "bedrock" { return "aws.bedrock" }
    return p
  }
  "anthropic"
}
fn __otel_model(m: string): string {
  let i = m.indexOf(":")
  let p = if i > 0 { m.slice(0, i).lower() } else { "" }
  if [${PREFIXES.map((x) => JSON.stringify(x)).join(', ')}].contains(p) { m.slice(i + 1, m.len) } else { m }
}
/// One question as an invoke_agent span (the loop is __tin_agent_loop); without telemetry sp is 0
fn __tin_agent_ask(who: Agent, prompt: string, want: int, next: string, messages: inout Json[]): string {
  let st0 = parseJson(__host_agent_state(who)).or(Null)
  let tokens0 = __host_agent_tokens(who)
  let label0 = __tin_label(st0.field("site").asInt().or(0))
  var model0 = st0.field("model").asStr().or("")
  if model0.len == 0 { model0 = env("TIN_MODEL") }
  let sp = __host_span_start("invoke_agent {label0}")
  if sp > 0 {
    __host_span_attr("gen_ai.operation.name", "invoke_agent")
    __host_span_attr("gen_ai.provider.name", __otel_provider(model0))
    __host_span_attr("gen_ai.agent.name", label0)
    __host_span_attr("gen_ai.request.model", __otel_model(model0))
    __host_span_attr("gen_ai.output.type", if want >= 1000000 { "json" } else { "text" })
  }
  let out = __tin_agent_loop(who, st0, prompt, want, next, &messages)
  if sp > 0 {
    if out.startsWith("E") { __host_span_attr("error.type", out.slice(1, max(1, out.indexOf("\\n")))) }
    __host_span_attr("#tin.agent.tokens", "{__host_agent_tokens(who) - tokens0}")
    __host_span_end(sp)
  }
  out
}
/// st0 is the agent's settings parsed (by __tin_agent_ask, once per question)
fn __tin_agent_loop(who: Agent, st0: Json, prompt: string, want: int, next: string, messages: inout Json[]): string {
  var st = st0
  // the agent's own handle (who may be a value A.with made)
  let h = __host_agent_ctl(22, __ptr(who), 0, 0)
  let site = st.field("site").asInt().or(0)
  let label = __tin_label(site)
  let structured = want >= 1000000
  let k = want - 1000000
  var model = st.field("model").asStr().or("")
  if model.len == 0 { model = env("TIN_MODEL") }
  ${providers ? `// no model: and no TIN_MODEL means tin; where no Tin model answers (it runs on Apple-silicon Macs) the agent answers with the
  // offline mock instead of failing (BEST F1), said once per agent on stderr, in the words of src/providers.ts NO_LOCAL_MODEL_NOTE
  if model.len == 0 && env("TIN_LOCAL_URL").len == 0 && http("GET", "http://127.0.0.1:8431/v1/models", [], "".bytes()).isErr() {
    model = "mock"
    if !st.field("mockNoted").asBool().or(false) {
      eprint("note: no Tin model answers on this machine (it runs on Apple-silicon Macs: tin model serve), so agents without model: answer with the offline mock. For a real model, set model: \\"claude-opus-5-5\\" (with ANTHROPIC_API_KEY), TIN_MODEL, or TIN_LOCAL_URL.")
      st = st.with("mockNoted", Bool(true))
      __host_agent_set_state(who, st.stringify())
    }
  }` : ''}
  let live = if model == "mock" { ("", "", "") } else { ${providers ? '__tin_resolve(model)' : '("", "", "no model provider for \'{model}\' here (this build has only the mock: every agent says model: mock)")'} }
  if model != "mock" && live.0.len == 0 { return __tin_fail("Failed", live.2, "{label}: {live.2}") }
  // system: a string, or a closure run before every model call
  let literal = st.field("system").asStr().or("")
  let systemFn = __host_agent_ctl(18, h, 0, 0)
  let maxTurns = st.field("maxTurns").asInt().or(0)
  // where this question begins: what a failure keeps and takes away starts here (__tin_settle)
  let n0 = messages.len
  let packed = 2 * (if n0 > 0 { __tin_blocks(messages[n0 - 1]) } else { 0 }) + (if structured { 1 } else { 0 })
  __host_agent_ctl(4, h, n0, packed)
  // the JSON length of every message but the last, measured once (the mock's token count; models.ts caches it too)
  var lenKnown = __host_agent_ctl(14, h, 0, 0)
  var lenSum = __host_agent_ctl(15, h, 0, 0)
  if lenKnown > n0 { lenKnown = 0; lenSum = 0 }
  // this question's options: the declaration's, with A.with { ... } over them (once)
  var callOpts = st.field("options")
  var lent: Json[] = []
  if next.len > 0 {
    if callOpts.isNull() { callOpts = Obj([]) }
    for kv in parseJson(next).or(Null).entries() {
      // lend: tools for this question only (a robot's verbs, Robot.ask), not a request option
      if kv.0 == "lend" { for n in kv.1.items() { lent.push(__tin_lent_spec(n.asStr().or(""))) } } else { callOpts = callOpts.with(kv.0, kv.1) }
    }
  }
  var tools = __tin_specs_json(site)
  for t in lent {
    if !t.isNull() && !tools.any(x => x.field("name").stringify() == t.field("name").stringify()) { tools.push(t) }
  }
  let wrapped = structured && __tin_answer_wrapped(k)
  if structured { tools.push(parseJson(__tin_answer_spec(k)).or(Null)) }
  // the tools' JSON length, for the mock's token count: once per question, not per turn (BEST F3)
  let toolsLen = if model == "mock" { __tin_arrlen16(tools) } else { 0 }
  __tin_push(&messages, "user", __tin_prompt_blocks(prompt))
  __tin_keep(who, &messages)
  let limit = if maxTurns > 0 { maxTurns } else { 20 }
  var nudges = 0
  // text of earlier requests of this turn that the API paused (stop_reason pause_turn)
  var paused = ""
  var turn = 1
  var reply = ""
  ${providers ? 'var router = modelRouter()' : ''}
  loop {
    if turn > limit { return __tin_gaveup(who, &messages, n0, packed, false, "TurnLimit", "{limit}", "{label} did not finish within {limit} turns (set maxTurns to allow more)") }
    // a token budget: no new model call once this question, or one it is part of, has used it up (the host adds up)
    let over = __host_agent_ctl(9, h, 1, 0)
    if over != 0 { return __tin_gaveup(who, &messages, n0, packed, false, "OverBudget", "{__host_agent_ctl(10, over, 1, 0)}", "{__tin_spent(label, h, over)} (set tokenBudget to allow more)") }
    __host_agent_ctl(8, h, 0, 0)
    // the budget that leaves the least room, this question's or one above it
    let binds = __host_agent_ctl(9, h, 2, 0)
    // what is left of the tokenBudget; 0: nothing set a limit, so none of Tin's is sent and the model's own applies
    let outLimit = if binds != 0 { max(1, __host_agent_ctl(9, h, 0, 0)) } else { 0 }
    let said = if systemFn != 0 { __raw_system(systemFn) } else { literal }
    let system = if structured { (said + "\\n\\nWhen you have your final answer, give it by calling the \`answer\` tool. Do not answer in plain text.").trim() } else { said }
    var raw = Null
    var container = ""
    var detail = ""
    var error = ""
    var errorStatus = 0
    let csp = __host_span_start("chat {__otel_model(model)}")
    if csp > 0 {
      __host_span_attr("span.kind", "client")
      __host_span_attr("gen_ai.operation.name", "chat")
      __host_span_attr("gen_ai.provider.name", __otel_provider(model))
      __host_span_attr("gen_ai.request.model", __otel_model(model))
      if outLimit > 0 { __host_span_attr("#gen_ai.request.max_tokens", "{outLimit}") }
      __host_span_attr("gen_ai.agent.name", label)
      __host_span_attr("#tin.agent.turn", "{turn}")
    }
    let res = if model == "mock" {
      let cl = __tin_convlen(messages, lenKnown, lenSum)
      lenKnown = cl.1
      lenSum = cl.2
      let m = __tin_mock(system, messages, tools, cl.0, toolsLen)
      for b in m.0 {
        if __tin_str(b, "type") == "text" { __host_agent_event(1 + 16 * h, __tin_str(b, "text"), "", 0) }
      }
      m
    } else {
      ${providers ? `let req0 = Obj([("model", Str(live.1)), ("system", Str(system)), ("messages", Arr(messages)), ("tools", Arr(tools)), ("maxTokens", Num(float(outLimit)))])
      let req = if !callOpts.isNull() { req0.with("options", callOpts) } else { req0 }
      var r = Null
      match router.call(model, req, (t) => { __host_agent_event(1 + 16 * h, t, "", 0) }) {
        Ok(j) => { r = j }
        Err(e) => {
          error = e.message
          errorStatus = e.status
          __tin_last(h, Obj([("error", Str(e.message)), ("status", Num(float(e.status)))]))
        }
      }
      if error.len == 0 { __tin_last(h, __tin_reply_info(r)) }
      raw = r.field("raw")
      container = r.field("container").asStr().or("")
      detail = r.field("detail").asStr().or("")
      (r.field("content").items(), r.field("stop").asStr().or("end"), r.field("inputTokens").asInt().or(0), r.field("outputTokens").asInt().or(0))` : '__tin_mock(system, messages, tools, __tin_convlen(messages, lenKnown, lenSum).0, toolsLen)'}
    }
    if csp > 0 {
      if error.len > 0 {
        __host_span_attr("error.type", "provider_error")
      } else {
        __host_span_attr("#gen_ai.usage.input_tokens", "{res.2}")
        __host_span_attr("#gen_ai.usage.output_tokens", "{res.3}")
        // the provider's own words where it gave them (lastReply: __tin_reply_info), as on the JS host
        let lr = if model == "mock" { Null } else { parseJson(__host_agent_reply(who)).or(Null) }
        let sr = lr.field("stopReason").asStr().or("")
        __host_span_attr("gen_ai.response.finish_reasons", if sr.len > 0 { sr } else if res.1 == "end" { "stop" } else if res.1 == "tool_use" { "tool_call" } else if res.1 == "max_tokens" { "length" } else { res.1 })
        for kv in [("cacheReadTokens", "#gen_ai.usage.cache_read.input_tokens"), ("cacheWriteTokens", "#gen_ai.usage.cache_write.input_tokens"), ("reasoningTokens", "#gen_ai.usage.reasoning.output_tokens")] {
          let n = lr.field(kv.0).asInt().or(0)
          if n > 0 { __host_span_attr(kv.1, "{n}") }
        }
        if lr.field("responseId").asStr().or("").len > 0 { __host_span_attr("gen_ai.response.id", lr.field("responseId").asStr().or("")) }
        if lr.field("responseModel").asStr().or("").len > 0 { __host_span_attr("gen_ai.response.model", lr.field("responseModel").asStr().or("")) }
        if model != "mock" { __host_span_attr("!gen_ai.request.stream", "true") }
      }
      __host_span_end(csp)
    }
    if error.len > 0 { return __tin_gaveup(who, &messages, n0, packed, errorStatus == 400 || errorStatus == 413, "Failed", error, "{label}: {error}") }
    if model == "mock" { __tin_last(h, Obj([("stop", Str(res.1)), ("input", Num(float(res.2))), ("output", Num(float(res.3)))])) }
    // the task that asked was stopped while the model was thinking: drop the reply, run no tools
    if __host_agent_ctl(11, h, 0, 0) == 1 { return __tin_gaveup(who, &messages, n0, packed, false, "Failed", "stopped", "{label}: stopped") }
    // the reply as the JS host holds it (JSON.parse): tool inputs and raw blocks in JavaScript's property order
    var content: Json[] = []
    for b in res.0 { content.push(__tin_jsorder(b)) }
    raw = __tin_jsorder(raw)
    if __tin_distinct(&content) { raw = Null }
    // calls whose arguments were not JSON (src/models.ts invalid): answered with an error, never run; the mark stays
    // out of the conversation. By the ids the calls have after __tin_distinct: of two that shared one, only the marked
    // one is held back, and it is
    var unread: string[] = []
    for i in 0..content.len {
      if content[i].field("invalid").asBool().or(false) {
        unread.push(content[i].field("id").stringify())
        content[i] = Obj(filter(content[i].entries(), (kv) => kv.0 != "invalid"))
      }
    }
    __host_agent_ctl(7, h, res.2 + res.3, 0)
    // a budget counts what the provider reports: a reply without usage fails the question under one (runtime.ts unreported)
    if binds != 0 && (res.2 <= 0 || (res.3 <= 0 && any(res.0, (b) => __tin_str(b, "type") == "tool_use" || __tin_str(b, "text").len > 0))) {
      let why = "the model reported no token usage, so the tokenBudget of {__host_agent_ctl(10, binds, 1, 0)} cannot be kept"
      return __tin_gaveup(who, &messages, n0, packed, false, "Failed", why, "{label}: {why}: use a model server that reports usage, or remove tokenBudget")
    }
    let why = if detail.len > 0 { " (" + detail + ")" } else { "" }
    if res.1 == "refusal" { return __tin_gaveup(who, &messages, n0, packed, false, "Refused", detail, "{label}: the model declined this request{why}") }
    if res.1 == "max_tokens" {
      if binds != 0 && res.3 >= outLimit { return __tin_gaveup(who, &messages, n0, packed, false, "OverBudget", "{__host_agent_ctl(10, binds, 1, 0)}", "{__tin_spent(label, h, binds)}: the last reply was cut off at the {outLimit} output tokens left (set tokenBudget to allow more)") }
      return __tin_gaveup(who, &messages, n0, packed, false, "Cut", "", "{label}: the model ran out of output tokens mid-reply")
    }
    if res.1 == "context" { return __tin_gaveup(who, &messages, n0, packed, true, "Cut", "", "{label}: the conversation filled the model's context window (reset() it, or start fresh())") }
    if content.len == 0 { content.push(Obj([("type", Str("text")), ("text", Str(""))])) }
    match raw {
      Null => __tin_push(&messages, "assistant", content),
      _ => messages.push(if container.len > 0 { Obj([("role", Str("assistant")), ("content", Arr(content)), ("raw", raw), ("container", Str(container))]) } else { Obj([("role", Str("assistant")), ("content", Arr(content)), ("raw", raw)]) }),
    }
    var text = ""
    var uses: Json[] = []
    for b in content {
      let ty = __tin_str(b, "type")
      if ty == "text" { text = text + __tin_str(b, "text") }
      if ty == "tool_use" { uses.push(b) }
    }
    // pause_turn: a server tool loop hit its limit; sending the paused reply back unchanged continues it
    if res.1 == "pause" && uses.len == 0 {
      paused = paused + text
      turn += 1
      continue
    }
    text = paused + text
    if uses.len == 0 {
      if !structured && text.trim().len == 0 && res.1 == "end" {
        nudges += 1
        if nudges > 2 { return __tin_gaveup(who, &messages, n0, packed, false, "NoAnswer", "", "{label}: the model ended its turn {nudges} times without an answer") }
        __tin_push(&messages, "user", [Obj([("type", Str("text")), ("text", Str("Your last reply was empty. Reply with your final answer."))])])
        turn += 1
        continue
      }
      if !structured {
        reply = text
        break
      }
      nudges += 1
      if nudges > 3 { return __tin_gaveup(who, &messages, n0, packed, false, "NoAnswer", "", "{label} never produced a typed answer") }
      __tin_push(&messages, "user", [Obj([("type", Str("text")), ("text", Str("Reply by calling the \`answer\` tool with your final answer."))])])
      turn += 1
      continue
    }
    // each call has its result in the history from the start: "interrupted" until it comes in
    var waiting: Json[] = []
    for u in uses { waiting.push(__tin_result(u.field("id"), "interrupted: the question ended before this call finished; it may or may not have taken effect", true)) }
    __tin_push(&messages, "user", waiting)
    __tin_keep(who, &messages)
    let at = messages.len - 1
    var final = ""
    var done = false
    var n = -1
    for u in uses {
      n += 1
      let name = u.field("name").asStr().or("")
      let input = match u.field("input") { Obj(fs) => Obj(fs), _ => Obj([]) }
      let bad = unread.contains(u.field("id").stringify())
      let unreadWhy = "Error: the arguments for {name} were not valid JSON, so the call did not run. Call it again with the arguments as one JSON object."
      if structured && name == "answer" && bad {
        __tin_put(who, &messages, at, n, __tin_result(u.field("id"), unreadWhy, true))
        continue
      }
      if structured && name == "answer" {
        let v = if wrapped { u.field("input").field("value") } else { u.field("input") }
        let why = __tin_answer_check(k, v)
        if why.len == 0 {
          final = v.stringify()
          done = true
          __tin_put(who, &messages, at, n, __tin_result(u.field("id"), "Answer accepted.", false))
        } else {
          __tin_put(who, &messages, at, n, __tin_result(u.field("id"), "Error: {why}. Call \`answer\` again with a corrected value.", true))
        }
        continue
      }
      __host_agent_event(2 + 16 * h, name, input.stringify(), 0)
      let tsp = __host_span_start("execute_tool {name}")
      if tsp > 0 {
        __host_span_attr("gen_ai.operation.name", "execute_tool")
        __host_span_attr("gen_ai.tool.name", name)
        __host_span_attr("gen_ai.tool.call.id", u.field("id").asStr().or(""))
        __host_span_attr("gen_ai.tool.type", "function")
        __host_span_attr("gen_ai.agent.name", label)
      }
      // only a tool this question offers (the agent's, or lent to it): another agent's tools are not this one's
      let offered = tools.any(x => x.field("name").asStr().or("") == name)
      let r = if bad { (unreadWhy, true) } else if !offered { ("Unknown tool: {name}. Available tools: {__tin_known(site)}", true) } else { __tin_tool_granted(site, name, input) }
      if tsp > 0 {
        if r.1 { __host_span_attr("error.type", "tool_error") }
        __host_span_end(tsp)
      }
      __tin_put(who, &messages, at, n, __tin_result(u.field("id"), r.0, r.1))
      __host_agent_event(3 + 16 * h, name, r.0, if r.1 { 0 } else { 1 })
      if __host_agent_ctl(11, h, 0, 0) == 1 { return __tin_gaveup(who, &messages, n0, packed, false, "Failed", "stopped", "{label}: stopped") }
    }
    if done {
      reply = final
      break
    }
    turn += 1
  }
  __host_agent_ctl(16, h, lenKnown, lenSum)
  "O" + reply
}

/// "<who> used N tokens, its budget is M" for the question of agent over, asked by agent h (runtime.ts spent)
fn __tin_spent(label: string, h: int, over: int): string {
  let who = if over == h { label } else { "{label}: {__tin_label(__host_agent_ctl(20, over, 0, 0))}" }
  "{who} used {__host_agent_ctl(10, over, 0, 0)} tokens, its budget is {__host_agent_ctl(10, over, 1, 0)}"
}
/// Every call of a reply has an id of its own (runtime.ts distinctCalls): later repeats get _2, _3...; true when one did
fn __tin_distinct(content: inout Json[]): bool {
  var taken: string[] = []
  for b in content { if __tin_str(b, "type") == "tool_use" { taken.push(__tin_str(b, "id")) } }
  var seen: string[] = []
  var changed = false
  for i in 0..content.len {
    if __tin_str(content[i], "type") != "tool_use" { continue }
    let id = __tin_str(content[i], "id")
    if !seen.contains(id) {
      seen.push(id)
      continue
    }
    var n = 2
    while taken.contains("{id}_{n}") { n += 1 }
    taken.push("{id}_{n}")
    content[i] = content[i].with("id", Str("{id}_{n}"))
    changed = true
  }
  changed
}
/// What the model call reported, for A.lastReply()
fn __tin_last(h: int, report: Json) {
  let text = report.stringify()
  __host_agent_ctl(13, h, __ptr(text), 0)
}
fn __tin_result(id: Json, text: string, failed: bool): Json => Obj([("type", Str("tool_result")), ("id", id), ("text", Str(text)), ("isError", Bool(failed))])
/// Block k of message at is now this one
fn __tin_put(who: Agent, messages: inout Json[], at: int, k: int, block: Json) {
  var blocks = messages[at].field("content").items()
  blocks[k] = block
  messages[at] = messages[at].with("content", Arr(blocks))
  __tin_keep(who, &messages)
}
/// How many content blocks a message holds
fn __tin_blocks(m: Json): int {
  match m {
    Obj(fs) => {
      var i = fs.len - 1
      while i >= 0 {
        if fs[i].0 == "content" { return match fs[i].1 { Arr(bs) => bs.len, _ => 0 } }
        i -= 1
      }
      0
    }
    _ => 0,
  }
}
`
}

/** The agent loop calls tool fns and sub-agents: their panics are caught (\`__catch\`), as tin run's are. */
export const catchesPanics = (meta: Meta): boolean => meta.agents.some((a) => a.tools.length > 0) || meta.tools.some((t) => robotTool(t.name))
// Robot.ask can lend a tool for one question even if no agent lists it.
const robotTool = (name: string) => /^robot_(observe|reach|hold|run|estop)$/.test(name)

/** What the last compileNoJs (or a native compileWasiServer: its router too) compiled in, for tests that hold tinc's text to
 *  it (TINC_DUMP_NOJS). */
export const noJsLast = { source: '', serve: '' }

/** Compile for a host without JS: the resumable lowering when the program spawns, the agent runtime when it has agents. */
export function compileNoJs(src: string, file: string, options: import('./compiler.ts').CompileOptions): CompileResult {
  let r = compile(src, file, options)
  let imports = WebAssembly.Module.imports(new WebAssembly.Module(r.wasm as BufferSource)).map((i) => i.name)
  // learned policies: the graph runs in Tin (std/nn) instead of the policy_* imports
  if (imports.includes('policy_open') && !options.noJsPolicies) {
    options = { ...options, noJsPolicies: true }
    r = compile(src, file, options)
    imports = WebAssembly.Module.imports(new WebAssembly.Module(r.wasm as BufferSource)).map((i) => i.name)
  }
  const resumable = imports.includes('spawn')
  // voice agents and audio, natively: their runtime in Tin (src/wasi-voice.ts), with the agent runtime's tool calls; a
  // WASI build keeps the imports, which its linker refuses with the reason
  const voice = options.sourceDir !== undefined && usesVoice(imports)
  const voiced = voice ? voiceModels(src, tokenize) : []
  const refused = voice ? voiceRefusal(voiced) : undefined
  if (refused) throw new WasiAgentsError(refused)
  // (a WASI build with voice agents, used or beside text agents: its linker would refuse their imports anyway)
  if (!voice && options.sourceDir === undefined && r.meta.agents.some((a) => a.voice) && (usesVoice(imports) || imports.some((n) => n.startsWith('agent_')))) throw new WasiAgentsError(`voice agent ${r.meta.agents.find((a) => a.voice)!.name} needs audio devices and a realtime model session over a WebSocket, which a WASI module does not have (a native build does: tin build --native)`)
  const agents = (r.meta.agents.length > 0 && imports.some((n) => n.startsWith('agent_'))) || (voice && r.meta.agents.length > 0)
  // fromJson: Tin decoders in place of the json_decode import (with agents, agentsSource carries them)
  const decodes = imports.includes('json_decode')
  // import mcp / py / js in a native build (sourceDir set): clients in Tin answer the externs (src/wasi-mcp.ts, src/wasi-
  // interop.ts): MCP servers at the first call, Python and JavaScript checked before main even when nothing calls them.
  // A WASI module starts no programs
  const interop = hasInterop(r.meta) && allAnswered(r.meta)
  const mcpDir = options.sourceDir !== undefined && ((imports.includes('js_call') && allMcp(r.meta)) || interop) ? options.sourceDir : undefined
  // telemetry: std span() or an agent (whose loop makes invoke_agent / chat / execute_tool spans)
  const spans = agents || imports.includes('span_start')
  if (!resumable && !agents && !spans && !decodes && mcpDir === undefined && !voice) return r
  // the text agents' providers unless each of them is on mock (a voice agent's "mock" is not one of theirs)
  const mockOnly = mockModelCount(src) - voiced.filter((a) => a.model === 'mock').length >= r.meta.agents.filter((a) => !a.voice).length
  // the OTLP exporter needs http(): only when the program reaches the network anyway
  const net = (agents && !mockOnly) || imports.some((n) => n === 'fetch' || n.startsWith('http_'))
  const catchPanics = (agents && catchesPanics(r.meta)) || undefined
  // the realtime provider unless every voice agent is on mock (a model that is not a literal may be anything)
  const realtime = voiced.length < r.meta.agents.filter((a) => a.voice).length || voiced.some((a) => a.model !== 'mock')
  const extra = (agents ? agentsSource(r.meta, (id) => r.typeNames![id], !mockOnly, mcpDir) : decodes || mcpDir !== undefined ? decodeSource(r.meta, (id) => r.typeNames![id], mcpDir) : '') + (spans ? otelSource(net) : '') + (mcpDir !== undefined && interop ? interopFlags(resumable, !!catchPanics) : '') + (voice ? voiceSource(realtime, !!catchPanics, r.meta.tools.filter((t) => t.guarded).map((t) => t.name)) : '')
  const exports = [...(agents ? ['__tin_agent_init', '__tin_agent_opts', '__raw_conv_drop', '__raw_conv_abandon'] : []), ...(spans ? ['__tin_otel'] : []), ...(voice ? voiceExports(imports) : [])]
  noJsLast.source = extra
  return compile(src, file, { ...options, resumable: resumable || undefined, ...(extra ? { noJsAgents: agents || undefined, catchPanics, extraSource: extra, extraExports: exports } : {}) })
}

/** How many `model: "mock"` lines the source has, counted from tokens (as deploy-build does) so a comment or a
 *  string that mentions `model: "mock"` cannot make a build with real models look mock-only. */
export function mockModelCount(src: string): number {
  let toks
  try {
    toks = tokenize(src)
  } catch {
    return 0
  }
  let n = 0
  toks.forEach((t, i) => {
    const v = toks[i + 2]
    if (t.kind === 'ident' && t.text === 'model' && toks[i + 1]?.text === ':' && v?.kind === 'str' && v.parts?.length === 1 && v.parts[0] === 'mock') n++
  })
  return n
}
