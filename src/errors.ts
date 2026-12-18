// Compile errors with source positions and pretty printing.

export interface Span {
  s: number
  e: number
}

/** A source edit that would resolve an error: replace `span` with `text`. */
export interface Fix {
  span: Span
  text: string
  label: string
  /** Set when the fix makes the code compile with a value or arm the compiler made up (\`y: 0.0\`,
   *  \`Amber => panic("todo...")\`): what to check. \`tin fix\` lists these so "compiles" is not read as "right". */
  placeholder?: string
}

export class TinError extends Error {
  span: Span
  notes: string[]
  fix?: Fix
  constructor(message: string, span: Span, notes: string[] = [], fix?: Fix) {
    super(message)
    this.span = span
    this.notes = notes
    this.fix = fix
  }
}

export function lineCol(src: string, pos: number): { line: number; col: number } {
  let line = 1
  let col = 1
  for (let i = 0; i < pos && i < src.length; i++) {
    if (src.charCodeAt(i) === 10) {
      line++
      col = 1
    } else col++
  }
  return { line, col }
}

/** Render an error the way rustc does: message, location, source line, caret. */
export function formatError(err: TinError, src: string, file: string): string {
  const { line, col } = lineCol(src, err.span.s)
  const lines = src.split('\n')
  const text = lines[line - 1] ?? ''
  const gutter = String(line).length
  const pad = ' '.repeat(gutter)
  const width = Math.max(1, Math.min(err.span.e - err.span.s, text.length - col + 1))
  const out = [
    `error: ${err.message}`,
    `${pad}--> ${file}:${line}:${col}`,
    `${pad} |`,
    `${line} | ${text}`,
    `${pad} | ${' '.repeat(col - 1)}${'^'.repeat(width)}`,
  ]
  for (const n of err.notes) out.push(`${pad} = note: ${n}`)
  if (err.fix) out.push(`${pad} = fix: ${err.fix.label}`)
  return out.join('\n')
}

/** An error in a form tools and models can act on: positions are 1-based, ends are exclusive. */
export interface Diagnostic {
  message: string
  file: string
  line: number
  col: number
  endLine: number
  endCol: number
  notes: string[]
  /** Replace the range with `text` to resolve the error. */
  fix?: { label: string; line: number; col: number; endLine: number; endCol: number; text: string; start: number; end: number; placeholder?: string }
}

export function toDiagnostic(err: TinError, src: string, file: string): Diagnostic {
  const a = lineCol(src, err.span.s)
  const b = lineCol(src, Math.max(err.span.e, err.span.s))
  const d: Diagnostic = { message: err.message, file, line: a.line, col: a.col, endLine: b.line, endCol: b.col, notes: err.notes }
  if (err.fix) {
    const fa = lineCol(src, err.fix.span.s)
    const fb = lineCol(src, err.fix.span.e)
    d.fix = { label: err.fix.label, line: fa.line, col: fa.col, endLine: fb.line, endCol: fb.col, text: err.fix.text, start: err.fix.span.s, end: err.fix.span.e, ...(err.fix.placeholder ? { placeholder: err.fix.placeholder } : {}) }
  }
  return d
}
