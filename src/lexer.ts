// Lexer: source text -> tokens.
//
// Notable choices:
//   - newlines are not tokens; each token remembers whether a newline came
//     before it (`nl`), which is how Tin gets away without semicolons.
//   - string literals are split into parts so "{expr}" interpolation can be
//     parsed as real expressions.
//   - `///` doc comments are kept and attached to the next token: the compiler
//     turns them into tool descriptions.
//   - `250ms` and `2s` are Duration literals, a different type from numbers.
//   - r"..." (and r#"..."# for text with quotes) is a raw string: no escapes, no {holes}.

import { TinError } from './errors.ts'

export type TokKind = 'int' | 'float' | 'duration' | 'frequency' | 'angle' | 'str' | 'char' | 'ident' | 'kw' | 'op' | 'eof'

export interface Token {
  kind: TokKind
  text: string
  s: number
  e: number
  nl: boolean
  value?: number
  /** For strings: literal chunks and token lists for each `{...}` hole. */
  parts?: (string | Token[])[]
  /** For strings: the format spec after a hole's top-level ':' (`{x:.2}`), by index into parts. */
  specs?: ({ text: string; s: number; e: number } | undefined)[]
  doc?: string
}

export const KEYWORDS = new Set([
  'fn', 'let', 'var', 'type', 'if', 'else', 'while', 'for', 'in', 'match',
  'return', 'break', 'continue', 'true', 'false', 'spawn', 'await',
  'tool', 'agent',
])

export const OPS = [
  '|>', '=>', '==', '!=', '<=', '>=', '&&', '||', '..', '+=', '-=', '*=', '/=',
  '+', '-', '*', '/', '%', '<', '>', '=', '!', '&', '^', '(', ')', '{', '}', '[', ']',
  ',', ':', ';', '.', '|', '?',
]

export const DURATION_UNITS: [string, number][] = [['us', 0.001], ['ms', 1], ['min', 60000], ['s', 1000], ['h', 3600000]]
/** Frequency suffixes, in hertz: 135Hz, 1.5kHz. */
export const FREQUENCY_UNITS: [string, number][] = [['Hz', 1], ['kHz', 1000], ['MHz', 1e6]]
/** Angle suffixes, in radians: 0.5rad, 30deg (π/180 written out so every host rounds the same). */
export const ANGLE_UNITS: [string, number][] = [['rad', 1], ['deg', 0.017453292519943295]]

const isDigit = (c: string) => c >= '0' && c <= '9'
const isIdentStart = (c: string) => (c >= 'a' && c <= 'z') || (c >= 'A' && c <= 'Z') || c === '_'
const isIdent = (c: string) => isIdentStart(c) || isDigit(c)

export function tokenize(src: string, from = 0, to = src.length): Token[] {
  const toks: Token[] = []
  let i = from
  let nl = false
  let doc: string[] = []

  const push = (t: Omit<Token, 'nl'>) => {
    const tok: Token = { ...t, nl }
    if (doc.length) {
      tok.doc = doc.join('\n')
      doc = []
    }
    toks.push(tok)
    nl = false
  }

  while (i < to) {
    const c = src[i]
    if (c === '\n') {
      nl = true
      i++
      continue
    }
    if (c === ' ' || c === '\t' || c === '\r') {
      i++
      continue
    }
    if (c === '/' && src[i + 1] === '/') {
      let j = i
      while (j < to && src[j] !== '\n') j++
      if (src[i + 2] === '/') doc.push(src.slice(i + 3, j).trim())
      i = j
      continue
    }
    if (c === '/' && src[i + 1] === '*') {
      const j = src.indexOf('*/', i + 2)
      if (j < 0 || j >= to) throw new TinError('unterminated block comment', { s: i, e: i + 2 }, ['a /* comment ends with */: add it where the comment stops, or use // for one line'])
      if (src.slice(i, j).includes('\n')) nl = true
      i = j + 2
      continue
    }
    if (isDigit(c)) {
      let j = i
      let isFloat = false
      if (c === '0' && (src[i + 1] === 'x' || src[i + 1] === 'X')) {
        j = i + 2
        while (j < to && /[0-9a-fA-F_]/.test(src[j])) j++
        const digits = src.slice(i + 2, j).replace(/_/g, '')
        if (!digits) throw new TinError('expected hex digits after 0x', { s: i, e: j }, ['a hex literal is 0x and the digits 0-9 a-f: 0xff, 0x1F'])
        if (isIdent(src[j] ?? '')) throw new TinError(`'${src[j]}' is not a hex digit`, { s: j, e: j + 1 })
        const hex = parseInt(digits, 16)
        if (BigInt('0x' + digits) > 0x7fffffffffffffffn) {
          throw new TinError('hex literal does not fit in i64', { s: i, e: j }, ['the largest i64 is 0x7fff_ffff_ffff_ffff; there is no unsigned integer yet'])
        }
        push({ kind: 'int', text: src.slice(i, j), s: i, e: j, value: hex })
        i = j
        continue
      }
      while (j < to && (isDigit(src[j]) || src[j] === '_')) j++
      if (src[j] === '.' && isDigit(src[j + 1] ?? '')) {
        isFloat = true
        j++
        while (j < to && (isDigit(src[j]) || src[j] === '_')) j++
      }
      if ((src[j] === 'e' || src[j] === 'E') && (isDigit(src[j + 1] ?? '') || ((src[j + 1] === '-' || src[j + 1] === '+') && isDigit(src[j + 2] ?? '')))) {
        isFloat = true
        j += 2
        while (j < to && isDigit(src[j])) j++
      }
      const value = Number(src.slice(i, j).replace(/_/g, ''))
      // a unit suffix makes it a Duration: 250ms, 1.5s, 2min (stored in milliseconds)
      const unit = DURATION_UNITS.find(([u]) => src.startsWith(u, j) && !isIdent(src[j + u.length] ?? ''))
      const freq = FREQUENCY_UNITS.find(([u]) => src.startsWith(u, j) && !isIdent(src[j + u.length] ?? ''))
      const angle = ANGLE_UNITS.find(([u]) => src.startsWith(u, j) && !isIdent(src[j + u.length] ?? ''))
      if (angle) {
        push({ kind: 'angle', text: src.slice(i, j + angle[0].length), s: i, e: j + angle[0].length, value: value * angle[1] })
        i = j + angle[0].length
        continue
      }
      if (freq) {
        push({ kind: 'frequency', text: src.slice(i, j + freq[0].length), s: i, e: j + freq[0].length, value: value * freq[1] })
        i = j + freq[0].length
        continue
      }
      if (unit) {
        push({ kind: 'duration', text: src.slice(i, j + unit[0].length), s: i, e: j + unit[0].length, value: value * unit[1] })
        i = j + unit[0].length
        continue
      }
      if (isIdentStart(src[j] ?? '')) {
        throw new TinError(`unexpected '${src[j]}' after number`, { s: j, e: j + 1 }, ['duration units are us, ms, s, min and h; frequency units are Hz, kHz and MHz; angle units are rad and deg'])
      }
      // 2147483648 is let through so that `-2147483648` (the smallest int) can be written;
      // the parser rejects it anywhere else
      if (!isFloat && (!Number.isInteger(value) || BigInt(src.slice(i, j).replace(/_/g, '')) > 9223372036854775808n)) {
        throw new TinError('integer literal does not fit in i64', { s: i, e: j })
      }
      push({ kind: isFloat ? 'float' : 'int', text: src.slice(i, j), s: i, e: j, value })
      i = j
      continue
    }
    if (c === 'r' && (src[i + 1] === '"' || (src[i + 1] === '#' && src[i + 2] === '"'))) {
      // r"C:\dir\{x}" is raw: no escapes, no {interpolation}, may span lines; r#"..."# may hold "
      const hash = src[i + 1] === '#'
      const open = hash ? 3 : 2
      const close = hash ? '"#' : '"'
      const j = src.indexOf(close, i + open)
      if (j < 0 || j + close.length > to) {
        throw new TinError('unterminated raw string', { s: i, e: i + open }, [hash ? 'a r#"..."# string ends at the next "#' : 'a r"..." string ends at the next "; write r#"..."# for text that holds a "'])
      }
      push({ kind: 'str', text: src.slice(i, j + close.length), s: i, e: j + close.length, parts: [src.slice(i + open, j)] })
      i = j + close.length
      continue
    }
    if (isIdentStart(c)) {
      let j = i
      while (j < to && isIdent(src[j])) j++
      const text = src.slice(i, j)
      push({ kind: KEYWORDS.has(text) ? 'kw' : 'ident', text, s: i, e: j })
      i = j
      continue
    }
    if (c === '"') {
      const parts: (string | Token[])[] = []
      const specs: ({ text: string; s: number; e: number } | undefined)[] = []
      let cur = ''
      let j = i + 1
      for (;;) {
        if (j >= to) throw new TinError('unterminated string', { s: i, e: i + 1 }, ['add the closing " where the text ends'])
        const ch = src[j]
        if (ch === '"') break
        if (ch === '\n') throw new TinError('unterminated string (strings cannot span lines; use \\n)', { s: i, e: j }, ['add the closing " where the text ends; a string over several lines joins parts with +, or puts \\n in one'])
        if (ch === '\\') {
          const n = src[j + 1]
          const map: Record<string, string> = { n: '\n', t: '\t', r: '\r', '0': '\0', '\\': '\\', '"': '"', '{': '{', '}': '}' }
          if (n === 'u') {
            // \u{e9}: a Unicode code point in hex
            const m = /^u\{([0-9a-fA-F]{1,6})\}/.exec(src.slice(j + 1, j + 10))
            const cp = m ? parseInt(m[1], 16) : -1
            if (!m || cp > 0x10ffff || (cp >= 0xd800 && cp <= 0xdfff)) throw new TinError('a \\u escape is \\u{hex}, a Unicode code point such as \\u{e9} or \\u{1F600}', { s: j, e: j + 2 + (m ? m[0].length - 1 : 0) })
            cur += String.fromCodePoint(cp)
            j += 1 + m[0].length
            continue
          }
          if (!(n in map)) throw new TinError(`unknown escape \\${n}`, { s: j, e: j + 2 }, ['the escapes are \\n \\t \\r \\0 \\\\ \\" \\{ \\} and \\u{hex}'])
          cur += map[n]
          j += 2
          continue
        }
        if (ch === '{') {
          // Find the closing brace and the first top-level colon together. Quotes and braces
          // in a char, string or comment are data, as is a fill character after the colon.
          let depth = 1
          let brackets = 0
          let colon = -1
          // A string in a hole may have holes of its own. Save the containing expression's
          // brace and bracket counts when entering one, then resume the string at its end.
          const parents: number[] = []
          let quoted = false
          let k = j + 1
          while (k < to && depth > 0) {
            const b = src[k]
            if (quoted) {
              if (b === '\\') k++
              else if (b === '"') quoted = false
              else if (b === '{') {
                parents.push(depth, brackets)
                depth = 1
                brackets = 0
                quoted = false
              }
            } else if (b === '}') {
              depth--
              if (depth === 0 && parents.length) {
                brackets = parents.pop()!
                depth = parents.pop()!
                colon = -1
                quoted = true
              }
            } else if (colon < 0) {
              if (b === 'r' && (src[k + 1] === '"' || (src[k + 1] === '#' && src[k + 2] === '"'))) {
                const hash = src[k + 1] === '#'
                const close = src.indexOf(hash ? '"#' : '"', k + (hash ? 3 : 2))
                k = close < 0 ? to : close + (hash ? 1 : 0)
              } else if (b === '\\' && src[k + 1] === '"') {
                // Escaped JSON quotes cannot start a string in code. Let tokenize offer the literal-brace fix.
                k++
              } else if (b === '"') {
                quoted = true
              } else if (b === "'") {
                k++
                while (k < to && src[k] !== b) k += src[k] === '\\' ? 2 : 1
              } else if (b === '/' && src[k + 1] === '*') {
                const close = src.indexOf('*/', k + 2)
                k = close < 0 ? to : close + 1
              } else if (b === '/' && src[k + 1] === '/') {
                while (k < to && src[k] !== '\n') k++
              } else if (b === '{') depth++
              else if (b === '(' || b === '[') brackets++
              else if (b === ')' || b === ']') brackets--
              else if (b === ':' && depth === 1 && brackets === 0) colon = k
            }
            if (depth > 0) k++
          }
          if (depth !== 0) throw new TinError('unterminated {interpolation} in string', { s: j, e: j + 1 })
          if (cur) parts.push(cur)
          cur = ''
          let inner: Token[]
          try {
            inner = tokenize(src, j + 1, colon >= 0 ? colon : k)
          } catch (e) {
            // "{\"a\": 1}": JSON or other text with braces, read as an {interpolation}
            if (!(e instanceof TinError)) throw e
            // text that starts with \" cannot be code (JSON in a string): the brace is literal
            const literal = src.slice(j + 1, k).trimStart().startsWith('\\') ? { span: { s: j, e: j + 1 }, text: '\\{', label: 'escape the brace' } : undefined
            throw new TinError(e.message, e.span, [...e.notes, 'this is inside {...} in a string, which is an interpolation; for a literal brace write \\{'], e.fix ?? literal)
          }
          if (inner.length <= 1) {
            // a "{}" in a string that arguments or .format() follow is another language's slot, not text
            let after = k + 1
            while (after < to && src[after] !== '"') after += src[after] === '\\' ? 2 : 1
            after++
            while (after < to && src[after] === ' ') after++
            const slot = src[after] === ',' || src.startsWith('.format', after)
            throw new TinError('empty {} in string; write \\{ for a literal brace', { s: j, e: k + 1 }, ['{x} puts the value of x in the string; a {} with nothing in it is a mistake'], slot ? undefined : { span: { s: j, e: k + 1 }, text: '\\{\\}', label: 'escape the braces' })
          }
          // "{" + base + "}" (JavaScript): the { starts an interpolation, so this is one string whose hole is the text " + base + "
          if (inner.length === 2 && inner[0].kind === 'str' && inner[0].text.startsWith('"') && inner[0].text.length >= 2) {
            const body = inner[0].text.slice(1, -1)
            if (body.trimStart().startsWith('+') || body.trimEnd().endsWith('+')) {
              throw new TinError('this { starts an {interpolation}, so the + inside it is text, not code', { s: j, e: k + 1 }, ['for a literal brace write \\{ (and \\} to close)'], { span: { s: j, e: j + 1 }, text: '\\{', label: 'escape the brace' })
            }
          }
          if (colon >= 0) {
            specs[parts.length] = { text: src.slice(colon + 1, k), s: colon + 1, e: k }
          }
          parts.push(inner)
          j = k + 1
          continue
        }
        cur += ch
        j++
      }
      if (cur || parts.length === 0) parts.push(cur)
      push({ kind: 'str', text: src.slice(i, j + 1), s: i, e: j + 1, parts, ...(specs.length ? { specs } : {}) })
      i = j + 1
      continue
    }
    if (c === "'") {
      // 'a', '\n', '\u{1F600}': one Unicode character, a char
      let j = i + 1
      let cp: number
      if (src[j] === '\\') {
        const n = src[j + 1]
        const map: Record<string, string> = { n: '\n', t: '\t', r: '\r', '0': '\0', '\\': '\\', "'": "'", '"': '"' }
        if (n === 'u') {
          const m = /^u\{([0-9a-fA-F]{1,6})\}/.exec(src.slice(j + 1, j + 10))
          cp = m ? parseInt(m[1], 16) : -1
          if (!m || cp > 0x10ffff || (cp >= 0xd800 && cp <= 0xdfff)) throw new TinError("a \\u escape is \\u{hex}, a Unicode code point such as '\\u{e9}'", { s: j, e: j + 2 })
          j += 1 + m[0].length
        } else {
          if (!(n in map)) throw new TinError(`unknown escape \\${n}`, { s: j, e: j + 2 }, ["the escapes in a char are \\n \\t \\r \\0 \\\\ \\' and \\u{hex}"])
          cp = map[n].codePointAt(0)!
          j += 2
        }
      } else {
        const ch = src.codePointAt(j)
        if (ch === undefined || ch === 39 || ch === 10) throw new TinError("a char is one character in single quotes: 'a'", { s: i, e: i + 1 }, ['text goes in double quotes: "hello"'])
        cp = ch
        j += ch > 0xffff ? 2 : 1
      }
      if (src[j] !== "'") {
        let k = j
        while (k < to && src[k] !== "'" && src[k] !== '\n') k++
        // the same text in double quotes: braces escaped, as single-quoted text never interpolates; a backslash would be
        // read twice, so there is no fix then
        const fix = src[k] === "'" && !src.slice(i + 1, k).includes('\\') ? { span: { s: i, e: k + 1 }, text: JSON.stringify(src.slice(i + 1, k)).replaceAll('{', '\\{').replaceAll('}', '\\}'), label: 'make it a string' } : undefined
        throw new TinError('a char holds one character; text goes in double quotes', { s: i, e: (src[k] === "'" ? k + 1 : j) }, [`"${src.slice(i + 1, k)}" is a string`], fix)
      }
      push({ kind: 'char', text: src.slice(i, j + 1), s: i, e: j + 1, value: cp })
      i = j + 1
      continue
    }
    const op = OPS.find((o) => src.startsWith(o, i))
    if (!op) {
      const ch = String.fromCodePoint(src.codePointAt(i) ?? 0)
      const at = { s: i, e: i + ch.length }
      // text pasted from a document or a chat: “curly quotes” around a string
      if (ch === '\u201c' || ch === '\u201d') {
        const end = src.slice(i + 1).search(/[\u201c\u201d\n]/)
        const k = end < 0 ? -1 : i + 1 + end
        const fix = k > 0 && src[k] !== '\n' && !/["\\]/.test(src.slice(i + 1, k)) ? { span: { s: i, e: k + 1 }, text: `"${src.slice(i + 1, k)}"`, label: 'use straight quotes' } : undefined
        throw new TinError(`unexpected character '${ch}': strings use straight double quotes "..."`, at, [], fix)
      }
      if (ch === '\u2018' || ch === '\u2019') throw new TinError(`unexpected character '${ch}': a char uses straight single quotes 'x', a string "..."`, at)
      if (/\p{L}/u.test(ch)) throw new TinError(`unexpected character '${ch}'`, at, ['names are ASCII letters, digits and _; text in any language goes in a string: "' + ch + '"'])
      throw new TinError(`unexpected character '${ch}'`, at, [strayNote(ch)])
    }
    push({ kind: 'op', text: op, s: i, e: i + op.length })
    i += op.length
  }
  toks.push({ kind: 'eof', text: '<end>', s: to, e: to, nl: true })
  return toks
}

/** Why a character that is not Tin syntax might be there, and what Tin writes instead. */
function strayNote(ch: string): string {
  if (ch === '$') return 'Tin has no $: a string puts a value in with {x}, and names are letters, digits and _'
  if (ch === '#') return 'a comment starts with //'
  if (ch === '`') return 'a string uses double quotes "..."; every string interpolates {x}'
  if (ch === '@') return 'Tin has no @ annotations: a tool is `tool fn`, an approval `guarded tool fn`'
  if (ch === '\\') return 'a backslash goes only inside a string or a char, as an escape like \\n'
  return "this character is not part of Tin's syntax; text goes in a string \"...\""
}
