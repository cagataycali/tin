// SQLite for Tin programs (import "std/sqlite"): the contract every host answers the same way. Browser-safe (imports
// nothing); src/sqlite-node.ts drives node:sqlite under tin run, and src/native/tinsql.c is the same contract
// in C (--target wasi, --native). Text in, text out, so the bytes a program reads are the same everywhere:
//   values: each as <t><len>:<payload>, t = n (null), i (integer, decimal), f (float: 8 bytes little-endian), s (text),
//           b (blob); raw bytes
//   answer: "+" then JSON (rows: an array of objects, column → value, integers beyond 2^53 refused, blobs as hex,
//           NaN/inf as null; run: {"changes":n,"lastId":n}; exec: null), or "-" and why
// Statement shape (sqlShape) is checked by Tin's own rules on every host before SQLite sees the text: one statement
// per call (db.exec takes a script) and only bare ? placeholders, as many as the values given.

export type SqlValue = null | bigint | number | string | Uint8Array

/** What a host's SQLite does: open → a handle (> 0) or the reason; run a statement; close. */
export interface SqliteHost {
  open(path: string): number | string
  /** mode 0: the rows (each an array of values) and the column names; 1: changes and last id; 2: exec a script */
  run(h: number, sql: string, values: SqlValue[], mode: 0 | 1 | 2): { rows?: SqlValue[][]; columns?: string[]; changes?: number; lastId?: number | bigint } | string
  close(h: number): void
}

export const SQLITE_UNAVAILABLE = 'SQLite is not available here (a browser has no file system): run it with tin run, wasmtime --dir, or build it --native'

/** The shape of one statement (tinsql.c shape): the number of ? placeholders, or why it is refused. */
export function sqlShape(s: string): number | string {
  let count = 0
  let i = 0
  const n = s.length
  const skipBlanks = (j: number): number => {
    while (j < n) {
      const c = s[j]
      if (c === ' ' || c === '\t' || c === '\n' || c === '\r' || c === ';') { j++; continue }
      if (c === '-' && s[j + 1] === '-') { while (j < n && s[j] !== '\n') j++; continue }
      if (c === '/' && s[j + 1] === '*') { j += 2; while (j + 1 < n && !(s[j] === '*' && s[j + 1] === '/')) j++; j += 2; continue }
      return j
    }
    return j
  }
  while (i < n) {
    const c = s[i]
    if (c === "'" || c === '"' || c === '`' || c === '[') {
      const close = c === '[' ? ']' : c
      i++
      while (i < n && s[i] !== close) i++
      i++
      continue
    }
    if (c === '-' && s[i + 1] === '-') { while (i < n && s[i] !== '\n') i++; continue }
    if (c === '/' && s[i + 1] === '*') { i += 2; while (i + 1 < n && !(s[i] === '*' && s[i + 1] === '/')) i++; i += 2; continue }
    if (c === '?') {
      if (s[i + 1] >= '0' && s[i + 1] <= '9') return 'numbered placeholders (?1) are not supported: write ? and pass the values in order'
      count++
    } else if ((c === ':' || c === '@' || c === '$') && /[_a-zA-Z]/.test(s[i + 1] ?? '')) {
      return 'named placeholders (:name, @name, $name) are not supported: write ? and pass the values in order'
    } else if (c === ';') {
      if (skipBlanks(i + 1) < n) return 'one statement at a time: use db.exec for a script'
      break
    }
    i++
  }
  return count
}

const utf8 = new TextDecoder()

/** The values a program passed (raw bytes, see the header). */
export function sqlValues(b: Uint8Array): SqlValue[] {
  const out: SqlValue[] = []
  let at = 0
  while (at < b.length) {
    const t = String.fromCharCode(b[at++])
    let len = 0
    while (at < b.length && b[at] !== 58) len = len * 10 + (b[at++] - 48)
    at++
    const v = b.subarray(at, at + len)
    at += len
    if (t === 'n') out.push(null)
    else if (t === 'i') out.push(BigInt(utf8.decode(v)))
    else if (t === 'f') out.push(new DataView(v.buffer, v.byteOffset, 8).getFloat64(0, true))
    else if (t === 's') out.push(utf8.decode(v))
    else out.push(v.slice())
  }
  return out
}

const hex = (b: Uint8Array) => Array.from(b, (x) => x.toString(16).padStart(2, '0')).join('')
/** A float as JSON, as tinsql.c writes one: integral below 1e16 with .0, 1e16 and up in exponent form, else digits
 *  that read back to the same double (tinsql.c's 17 digits and these decode alike) */
const floatJson = (x: number) => (!Number.isFinite(x) ? 'null' : Number.isInteger(x) && Math.abs(x) < 1e16 ? `${x === 0 ? 0 : x}.0` : Math.abs(x) >= 1e16 ? x.toExponential(16) : String(x))

/** One statement on a host: the answer text (see the header). */
export function sqliteAnswer(host: SqliteHost | undefined, h: number, sql: string, rawValues: Uint8Array, mode: number): string {
  if (!host) return '-' + SQLITE_UNAVAILABLE
  const values = sqlValues(rawValues)
  if (mode !== 2) {
    const holes = sqlShape(sql)
    if (typeof holes === 'string') return '-' + holes
    if (holes !== values.length) return `-the statement has ${holes} ? placeholder${holes === 1 ? '' : 's'} and ${values.length} value${values.length === 1 ? '' : 's'} were given`
  }
  const r = host.run(h, sql, values, mode as 0 | 1 | 2)
  if (typeof r === 'string') return '-' + r
  if (mode === 2) return '+null'
  if (mode === 1) return `+{"changes":${r.changes ?? 0},"lastId":${r.lastId ?? 0}}`
  const cols = r.columns ?? []
  const rows: string[] = []
  for (const row of r.rows ?? []) {
    const fields: string[] = []
    for (let c = 0; c < cols.length; c++) {
      const v = row[c]
      let j: string
      if (v === null || v === undefined) j = 'null'
      else if (typeof v === 'bigint') {
        if (v > 9007199254740991n || v < -9007199254740991n) return `-column ${cols[c]} holds ${v}, beyond 2^53 (Tin reads SQL integers through a float)`
        j = String(v)
      } else if (typeof v === 'number') j = floatJson(v)
      else if (typeof v === 'string') j = JSON.stringify(v)
      else j = `"${hex(v)}"`
      fields.push(`${JSON.stringify(cols[c])}:${j}`)
    }
    rows.push(`{${fields.join(',')}}`)
  }
  return `+[${rows.join(',')}]`
}
