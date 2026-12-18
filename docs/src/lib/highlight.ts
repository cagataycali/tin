// Tin → highlighted HTML, at build time (tin.ad ships no script) and in the playground as you type.
// The rules come from editors/grammar/tin.grammar.mjs, the same source as the editor grammars, so a word is coloured the
// same everywhere. Output is `<span class="x">` with the one-letter classes from that file's `classes` table.

import { rules, classes, scanned } from '../../../editors/grammar/tin.grammar.mjs'

type Rule = { name: string; match: string; cls?: string; groups?: (string | null)[] }

const esc = (s: string) => s.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;')
const web = (cls: string | null | undefined) => (cls ? (classes as Record<string, { web: string }>)[cls]?.web ?? '' : '')
const span = (cls: string | null | undefined, s: string) => {
  const w = web(cls)
  return w && s ? `<span class="${w}">${esc(s)}</span>` : esc(s)
}

// One sticky regex: each rule is a group, followed by its own capture groups.
const layout: { rule: Rule; at: number; n: number }[] = []
let group = 1
const TOKEN = new RegExp(
  (rules() as Rule[])
    .map((rule) => {
      const n = new RegExp(`${rule.match}|`).exec('')!.length - 1
      layout.push({ rule, at: group, n })
      group += 1 + n
      return `(${rule.match})`
    })
    .join('|'),
  'my',
)
const ESCAPE = new RegExp(scanned.string.escape, 'y')
const CHAR = new RegExp(scanned.char.match, 'y')
const WORDY = /[A-Za-z0-9_]/

/** Index of the `}` closing the hole that opens at `i`, skipping nested braces and strings; -1 if it never closes. */
function holeEnd(src: string, i: number): number {
  let depth = 0
  for (let j = i; j < src.length; j++) {
    const c = src[j]
    if (c === '"') j = stringEnd(src, j) - 1
    else if (c === '{') depth++
    else if (c === '}' && --depth === 0) return j
    else if (c === '\n') return -1
  }
  return -1
}

/** Index just past the string whose quote is at `i` (an unclosed string ends at the line). */
function stringEnd(src: string, i: number): number {
  for (let j = i + 1; j < src.length; j++) {
    const c = src[j]
    if (c === '\\') j++
    else if (c === '{') {
      const e = holeEnd(src, j)
      if (e < 0) return src.length
      j = e
    } else if (c === '"') return j + 1
    else if (c === '\n') return j
  }
  return src.length
}

/** Where a hole's format spec starts (`{x:.2}` → the ':'), or `e` when it has none: the first ':' outside brackets/strings. */
function specAt(src: string, s: number, e: number): number {
  let depth = 0
  for (let j = s; j < e; j++) {
    const c = src[j]
    if (c === '"') j = stringEnd(src, j) - 1
    else if (c === '(' || c === '[' || c === '{') depth++
    else if (c === ')' || c === ']' || c === '}') depth--
    else if (c === ':' && depth === 0) return j
  }
  return e
}

/** "text {expr} text": the holes are highlighted as code, their braces as interpolation. */
function string(src: string, i: number, end: number): string {
  let out = ''
  let buf = src[i]
  for (let j = i + 1; j < end; j++) {
    const c = src[j]
    if (c === '\\') {
      ESCAPE.lastIndex = j
      const t = ESCAPE.exec(src)?.[0] ?? c
      out += span('string', buf) + span('string.escape', t)
      buf = ''
      j += t.length - 1
    } else if (c === '{') {
      const e = holeEnd(src, j)
      if (e < 0 || e >= end) {
        buf += src.slice(j, end)
        break
      }
      const spec = specAt(src, j + 1, e)
      out += span('string', buf) + span('string.interpolation', '{') + highlight(src.slice(j + 1, spec)) + span('string.interpolation', src.slice(spec, e + 1))
      buf = ''
      j = e
    } else buf += c
  }
  return out + span('string', buf)
}

export function highlight(src: string): string {
  let out = ''
  let plain = ''
  let i = 0
  const emit = (html: string, to: number) => {
    out += esc(plain) + html
    plain = ''
    i = to
  }
  while (i < src.length) {
    const c = src[i]
    const wordBefore = WORDY.test(src[i - 1] ?? '')
    if (c === '/' && src[i + 1] === '*') {
      const e = src.indexOf('*/', i + 2)
      const end = e < 0 ? src.length : e + 2
      emit(span('comment.block', src.slice(i, end)), end)
      continue
    }
    if (c === 'r' && !wordBefore && (src[i + 1] === '"' || (src[i + 1] === '#' && src[i + 2] === '"'))) {
      const hash = src[i + 1] === '#'
      const e = src.indexOf(hash ? '"#' : '"', i + (hash ? 3 : 2))
      const end = e < 0 ? src.length : e + (hash ? 2 : 1)
      emit(span('string.raw', src.slice(i, end)), end)
      continue
    }
    if (c === '"' || (c === 'f' && !wordBefore && src[i + 1] === '"')) {
      const q = c === 'f' ? i + 1 : i
      const end = stringEnd(src, q)
      emit((q > i ? span('string', 'f') : '') + string(src, q, end), end)
      continue
    }
    if (c === "'") {
      CHAR.lastIndex = i
      const m = CHAR.exec(src)
      if (m) {
        emit(span('char', m[0]), i + m[0].length)
        continue
      }
    }
    TOKEN.lastIndex = i
    const m = (wordBefore && WORDY.test(c)) || c === '\n' ? null : TOKEN.exec(src)
    if (!m || !m[0]) {
      plain += c
      i++
      continue
    }
    const { rule, at, n } = layout.find((l) => m[l.at] !== undefined)!
    let html = ''
    if (!rule.groups) html = span(rule.cls, m[0])
    else {
      // colour each group; the text between groups stays plain
      let pos = 0
      for (let g = 0; g < n; g++) {
        const t = m[at + 1 + g]
        if (t === undefined) continue
        const k = m[0].indexOf(t, pos)
        html += esc(m[0].slice(pos, k)) + span(rule.groups[g], t)
        pos = k + t.length
      }
      html += esc(m[0].slice(pos))
    }
    emit(html, i + m[0].length)
  }
  return out + esc(plain)
}
