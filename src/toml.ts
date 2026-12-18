// The small TOML tin.toml and tin.lock use: tables, [[arrays of tables]], strings, numbers, booleans, inline tables.
// Pure (no node:*): the CLI and the tin.ad registry (cloud/pkg.ts) parse manifests with the same code.

export type TomlValue = string | number | boolean | { [k: string]: TomlValue } | TomlValue[]
export type Toml = { [k: string]: TomlValue }

export function parseToml(text: string, file = 'tin.toml'): Toml {
  const root: Toml = {}
  let table: Toml = root
  const fail = (line: number, msg: string): never => {
    throw new Error(`${file}:${line}: ${msg}`)
  }
  const lines = text.split('\n')
  lines.forEach((raw, i) => {
    const n = i + 1
    const line = stripComment(raw).trim()
    if (!line) return
    let m = /^\[\[\s*([A-Za-z0-9_.-]+)\s*\]\]$/.exec(line)
    if (m) {
      const list = (root[m[1]] ??= []) as TomlValue[]
      if (!Array.isArray(list)) fail(n, `${m[1]} is not a list of tables`)
      table = {}
      list.push(table)
      return
    }
    m = /^\[\s*([A-Za-z0-9_.-]+)\s*\]$/.exec(line)
    if (m) {
      table = root
      for (const part of m[1].split('.')) {
        const next = (table[part] ??= {}) as Toml
        if (typeof next !== 'object' || Array.isArray(next)) fail(n, `${m[1]} is not a table`)
        table = next
      }
      return
    }
    m = /^([A-Za-z0-9_-]+|"[^"]*")\s*=\s*(.+)$/.exec(line)
    if (!m) fail(n, `expected key = value, found: ${line}`)
    const key = m![1].replace(/^"|"$/g, '')
    table[key] = value(m![2].trim(), n)
  })
  return root

  function value(v: string, n: number): TomlValue {
    if (v.startsWith('"')) {
      const m = /^"((?:[^"\\]|\\.)*)"$/.exec(v)
      if (!m) fail(n, `unterminated string: ${v}`)
      return JSON.parse(`"${m![1]}"`)
    }
    if (v === 'true' || v === 'false') return v === 'true'
    if (/^-?\d+(\.\d+)?$/.test(v)) return Number(v)
    if (v.startsWith('[')) {
      if (!v.endsWith(']')) fail(n, 'a list must be on one line: ["a", "b"]')
      const body = v.slice(1, -1).trim().replace(/,\s*$/, '')
      return body ? splitTop(body).map((part) => value(part.trim(), n)) : []
    }
    if (v.startsWith('{')) {
      if (!v.endsWith('}')) fail(n, 'an inline table must be on one line: { git = "..." }')
      const out: Toml = {}
      const body = v.slice(1, -1).trim()
      if (!body) return out
      for (const part of splitTop(body)) {
        const m = /^\s*([A-Za-z0-9_-]+)\s*=\s*(.+?)\s*$/.exec(part)
        if (!m) fail(n, `expected key = value inside { }, found: ${part.trim()}`)
        out[m![1]] = value(m![2], n)
      }
      return out
    }
    return fail(n, `unsupported value: ${v} (use "strings", numbers, true/false or { inline tables })`)
  }
}

function stripComment(line: string): string {
  let inStr = false
  for (let i = 0; i < line.length; i++) {
    const c = line[i]
    if (c === '\\' && inStr) i++
    else if (c === '"') inStr = !inStr
    else if (c === '#' && !inStr) return line.slice(0, i)
  }
  return line
}

function splitTop(s: string): string[] {
  const out: string[] = []
  let cur = ''
  let inStr = false
  for (let i = 0; i < s.length; i++) {
    const c = s[i]
    if (c === '\\' && inStr) {
      cur += c + s[++i]
      continue
    }
    if (c === '"') inStr = !inStr
    if (c === ',' && !inStr) {
      out.push(cur)
      cur = ''
    } else cur += c
  }
  if (cur.trim()) out.push(cur)
  return out
}

