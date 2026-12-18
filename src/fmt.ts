// `tin fmt`: the one way to format Tin. It has no options.
//
// The formatter keeps your line breaks and comments, and decides everything
// else: two-space indentation from bracket depth, one space around binary
// operators and after commas, none inside brackets or before `(` in a call,
// at most one blank line, and no trailing whitespace. Where the grammar is
// ambiguous without types (`<` as less-than or a type argument), it keeps
// whether you wrote a space.
//
// Safety: the result must lex to exactly the same tokens as the input. If it
// doesn't, `format` throws instead of changing the meaning of a program.
// Formatting a formatted file changes nothing.

import { tokenize } from './lexer.ts'

type Kind = 'word' | 'num' | 'str' | 'op' | 'comment' | 'block'
interface Tok {
  kind: Kind
  text: string
  /** Whitespace before it in the input, on the same line. */
  gap: string
  /** For `<` and `>`: written with a space on either side. */
  wide?: boolean
}

const OPS = [
  '|>', '=>', '==', '!=', '<=', '>=', '&&', '||', '..', '+=', '-=', '*=', '/=',
  '+', '-', '*', '/', '%', '<', '>', '=', '!', '&', '^', '(', ')', '{', '}', '[', ']',
  ',', ':', ';', '.', '|', '?',
]
const KEYWORDS = new Set(['fn', 'let', 'var', 'type', 'if', 'else', 'while', 'for', 'in', 'match', 'return', 'break', 'continue', 'spawn', 'await', 'tool', 'agent', 'guarded', 'on', 'inout'])
const BINARY = new Set(['|>', '=>', '==', '!=', '<=', '>=', '&&', '||', '+=', '-=', '*=', '/=', '+', '-', '*', '/', '%', '=', '|', '^', '&'])
const OPEN = new Set(['(', '[', '{'])
const CLOSE = new Set([')', ']', '}'])
/** A line that starts with one of these continues the expression above it. */
const CONT_START = new Set(['|>', '|', '&&', '||', '.', '+', '*', '/', '=>'])
/** A line that ends with one of these continues on the next line. */
const CONT_END = new Set(['=', '=>', '|>', '&&', '||', '+', '-', '*', '/', '|'])

const isDigit = (c: string) => c >= '0' && c <= '9'
const isWord = (c: string) => /[A-Za-z0-9_]/.test(c)

/** Split one physical line into tokens (strings and line comments kept whole). */
function scanLine(line: string): Tok[] {
  const out: Tok[] = []
  let i = 0
  while (i < line.length) {
    let j = i
    while (j < line.length && (line[j] === ' ' || line[j] === '\t' || line[j] === '\r')) j++
    const gap = line.slice(i, j)
    i = j
    if (i >= line.length) break
    const c = line[i]
    if (c === '/' && line[i + 1] === '*') {
      // a block comment: kept whole; one that does not close on this line runs to its end
      const close = line.indexOf('*/', i + 2)
      const end = close < 0 ? line.length : close + 2
      out.push({ kind: close < 0 ? 'comment' : 'block', text: line.slice(i, end).replace(/\s+$/, ''), gap })
      i = end
      continue
    }
    if (c === '/' && line[i + 1] === '/') {
      out.push({ kind: 'comment', text: line.slice(i).replace(/\s+$/, ''), gap })
      break
    }
    if (c === "'") {
      // a char literal: the real lexer decides where it ends
      let end = i + 1
      try {
        end = tokenize(line, i)[0].e
      } catch {}
      out.push({ kind: 'str', text: line.slice(i, end), gap })
      i = end
      continue
    }
    if (c === 'r' && (line[i + 1] === '"' || (line[i + 1] === '#' && line[i + 2] === '"'))) {
      // a raw string r"..." / r#"..."#: kept whole (one that does not close on this line was swapped out)
      let end = line.length
      try {
        end = tokenize(line, i)[0].e
      } catch {}
      out.push({ kind: 'str', text: line.slice(i, end), gap })
      i = end
      continue
    }
    if (c === '"') {
      // the real lexer decides where a string (with its {interpolations}) ends
      let end = line.length
      try {
        end = tokenize(line, i)[0].e
      } catch {}
      out.push({ kind: 'str', text: line.slice(i, end), gap })
      i = end
      continue
    }
    if (isDigit(c)) {
      let k = i
      // a decimal exponent's sign belongs to the number (1.5e+00, 2e-3); in hex (0x1e+2) it is an addition
      const hex = line[i] === '0' && (line[i + 1] === 'x' || line[i + 1] === 'X' || line[i + 1] === 'b' || line[i + 1] === 'B')
      while (k < line.length && (isWord(line[k]) || (line[k] === '.' && isDigit(line[k + 1] ?? '')) || (!hex && (line[k] === '+' || line[k] === '-') && (line[k - 1] === 'e' || line[k - 1] === 'E') && isDigit(line[k + 1] ?? '')))) k++
      out.push({ kind: 'num', text: line.slice(i, k), gap })
      i = k
      continue
    }
    if (isWord(c)) {
      let k = i
      while (k < line.length && isWord(line[k])) k++
      out.push({ kind: 'word', text: line.slice(i, k), gap })
      i = k
      continue
    }
    const op = OPS.find((o) => line.startsWith(o, i)) ?? c
    out.push({ kind: 'op', text: op, gap })
    i += op.length
  }
  return out
}

const isUnaryPosition = (prev: Tok | undefined) =>
  !prev || (prev.kind === 'op' && !CLOSE.has(prev.text) && prev.text !== '?') || (prev.kind === 'word' && KEYWORDS.has(prev.text))

/** Should there be a space between `a` and `b` (both on one line)? */
function space(a: Tok, b: Tok, prevA: Tok | undefined): boolean {
  if (b.kind === 'comment') return true
  if (a.kind === 'block' || b.kind === 'block') return b.gap.length > 0
  const at = a.text
  const bt = b.text
  // `8 .8` and `0. 0` must not become the floats 8.8 and 0.0
  if ((a.kind === 'num' && bt === '.') || (at === '.' && b.kind === 'num')) return b.gap.length > 0
  // never glue two operators into a different one (`>` `=` is not `>=`)
  if (a.kind === 'op' && b.kind === 'op' && OPS.some((o) => o.length > at.length && o.startsWith(at + bt[0]))) return true
  // unary minus and not: no space after
  if (a.kind === 'op' && (at === '-' || at === '!' || at === '&') && isUnaryPosition(prevA)) return false
  // `<` and `>` are comparisons or type brackets; without types we keep what you wrote
  if (b.kind === 'op' && (bt === '<' || bt === '>')) return !!b.wide
  if (a.kind === 'op' && (at === '<' || at === '>')) {
    if (a.wide) return true
    // a type's closing `>`: `Map<K, V> = ...`, `Option<T>[]`, `f<T>(x)`
    // a number or a string never follows a type, so `total>3` is a comparison: keep what you wrote
    if (b.kind === 'num' || b.kind === 'str') return b.gap.length > 0
    return at === '>' && !['(', '[', ']', ')', '>', ',', ';', ':', '.', '?'].includes(bt)
  }
  if (bt === ',' || bt === ';' || bt === ':' || bt === '?' || bt === '.' || bt === '..') return false
  if (at === '.' || at === '..') return false
  if (at === '(' || at === '[') return false
  if (bt === ')' || bt === ']') return false
  if (at === '{') return bt !== '}'
  if (bt === '}') return at !== '{'
  if (at === ',' || at === ':' || at === ';') return true
  if (bt === '(' || bt === '[') {
    // calls and indexing hug; keywords and operators don't
    // `approve (f)(x)` is the approve keyword; `approve(f)` would be a call to a function named approve
    if (a.kind === 'word') return (KEYWORDS.has(at) && at !== 'fn') || (at === 'approve' && b.gap.length > 0) || (at === 'grants' && bt === '[' && ((prevA?.kind === 'word' && /^[A-Z]/.test(prevA.text)) || b.gap.length > 0))
    // a route: \`get "/hello/:name" (req) => ...\` (a string is never called, so this is the only meaning)
    if (a.kind === 'str' && bt === '(') return true
    if (a.kind === 'str' || at === ')' || at === ']' || at === '?') return false
    return a.kind === 'op' && !OPEN.has(at) && at !== '!'
  }
  if (b.kind === 'op' && BINARY.has(bt)) {
    // `-x` after an operator is unary, so the space goes before it, as usual
    return true
  }
  if (a.kind === 'op' && BINARY.has(at)) return true
  if (at === '!') return false
  return true
}

/** Would writing `a` and `b` with no space between them lex as something else (`8 .8` -> `8.8`)? */
function glues(a: Tok, b: Tok): boolean {
  if (a.kind === 'comment' || b.kind === 'comment' || a.kind === 'block' || b.kind === 'block') return false
  try {
    const t = tokenize(a.text + b.text)
    return t.length !== 3 || t[0].text !== a.text || t[1].text !== b.text
  } catch {
    return true
  }
}

/** Format Tin source. Throws if the input does not lex. */
export function format(src: string): string {
  const before = signature(src)
  // a string whose {interpolation} spans lines is kept exactly as written: it is swapped for a
  // one-line placeholder while the rest of the file is laid out, then put back
  const long = tokenize(src).filter((t) => t.kind === 'str' && src.slice(t.s, t.e).includes('\n'))
  let text = src
  const kept: { original: string; mark: string }[] = []
  long.forEach((t, i) => {
    let mark = `"__tin_fmt_${i}__"`
    while (src.includes(mark)) mark = mark.replace('__"', '_x__"')
    kept.push({ original: src.slice(t.s, t.e), mark })
  })
  for (let i = long.length - 1; i >= 0; i--) text = text.slice(0, long[i].s) + kept[i].mark + text.slice(long[i].e)
  let result = layout(text)
  for (const { original, mark } of kept) {
    const at = result.indexOf(mark)
    result = result.slice(0, at) + original + result.slice(at + mark.length)
  }
  if (signature(result) !== before) {
    throw new Error('internal: tin fmt would change the meaning of this file; leaving it alone (please report it)')
  }
  return result
}

/** The formatting itself, without the safety check. Exported for debugging. */
export function layout(src: string): string {
  const lines = src.replace(/\r\n/g, '\n').split('\n')
  const out: string[] = []
  // each open bracket remembers whether it added a level of indentation
  const stack: { ch: string; inc: number }[] = []
  let blank = 0
  let block = false
  let prevEnd: Tok | undefined
  let prevCont = false
  let prevDepth = 0
  for (const raw of lines) {
    if (block) {
      out.push(raw.replace(/\s+$/, ''))
      if (raw.includes('*/')) block = false
      continue
    }
    const trimmed = raw.trim()
    if (!trimmed) {
      blank++
      continue
    }
    if (trimmed.startsWith('/*') && !trimmed.includes('*/')) {
      block = true
      out.push(raw.replace(/\s+$/, ''))
      continue
    }
    if (out.length && blank) out.push('')
    blank = 0
    const toks = scanLine(trimmed)
    toks.forEach((t, k) => {
      // `a<b`, `a <b`, `a< b` are comparisons spaced either way; a type's closing `>` never has a space before it
      const before = k > 0 && t.gap.length > 0
      const nx = toks[k + 1]
      const after = !!nx && nx.gap.length > 0 && nx.kind !== 'comment' && !(nx.kind === 'op' && (nx.text === '<' || nx.text === '>'))
      if (t.kind === 'op' && t.text === '<') t.wide = before || after
      if (t.kind === 'op' && t.text === '>') t.wide = before
    })
    // closers at the start of the line dedent it
    let lead = 0
    while (lead < toks.length && toks[lead].kind === 'op' && CLOSE.has(toks[lead].text)) lead++
    let level = 0
    for (let k = 0; k < stack.length - Math.min(lead, stack.length); k++) level += stack[k].inc
    const first = toks[0]
    const cont =
      (first.kind === 'op' && CONT_START.has(first.text) && !(first.text === '|' && stack.length === 0 && prevEnd === undefined)) ||
      (prevEnd !== undefined && prevEnd.kind === 'op' && CONT_END.has(prevEnd.text))
    const chained: boolean = prevCont && first.kind === 'word' && first.text === 'else' && stack.length === prevDepth
    const isCont: boolean = (cont || chained) && !(first.kind === 'op' && CLOSE.has(first.text))
    if (isCont) level++
    // rebuild the line
    let text = ''
    let opened: string[] = []
    toks.forEach((t, k) => {
      if (k > 0) {
        const s = t.kind === 'comment' ? (t.gap.length ? t.gap : ' ') : space(toks[k - 1], t, toks[k - 2]) || glues(toks[k - 1], t) ? ' ' : ''
        text += s
      }
      text += t.text
      if (t.kind === 'op') {
        if (OPEN.has(t.text)) opened.push(t.text)
        else if (CLOSE.has(t.text)) {
          if (opened.length) opened.pop()
          else stack.pop()
        }
      }
    })
    // brackets still open at the end of this line: only the last one indents
    opened.forEach((ch, k) => stack.push({ ch, inc: k === opened.length - 1 ? 1 : 0 }))
    out.push('  '.repeat(level) + text)
    // `x = 1 /* starts a comment` that ends on a later line
    const last = toks[toks.length - 1]
    if (last.kind === 'comment' && last.text.startsWith('/*')) block = true
    const code = toks.filter((t) => t.kind !== 'comment' && t.kind !== 'block')
    prevEnd = code[code.length - 1] ?? prevEnd
    prevCont = isCont && opened.length === 0
    prevDepth = stack.length
  }
  return out.join('\n') + '\n'
}

/** What the compiler sees: every token with its text, its doc comment and whether a newline precedes it. */
function signature(src: string): string {
  return JSON.stringify(tokenize(src).map((t, i) => [t.kind, t.text, t.nl || i === 0, t.doc ?? '']))
}
