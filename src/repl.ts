// `tin repl`: type Tin, see the result.
//
// Every entry is compiled for real, so the REPL is the language itself. There
// is no interpreter with its own rules. Declarations (`fn`, `type`, `agent`,
// `tool fn`) collect above a synthetic `fn main()`, and statements collect in
// its body. Each entry recompiles the whole session and runs it again, with
// the output of earlier entries hidden. An expression entry prints its value.
//
// Running earlier entries again is how bindings survive between entries. What
// they took from outside is not asked for again: the session keeps a tape of
// every model reply, fetch, input line and random number, plus each approval
// answer, and earlier entries are replayed from it. Only the new entry reaches
// the outside world. The clock is not taped (\`now()\` moves on), and output an
// entry writes to a file or a JS function happens again.
//
// \`import "./x.tin"\` works when the host passes \`bundle\` (the CLI does).

import { compile, CompileError } from './compiler.ts'
import { describeError, instantiate, TinPanic, unplaced } from './runtime.ts'
import type { Approval, RuntimeOptions } from './runtime.ts'
import { tokenize } from './lexer.ts'
import { formatError, TinError } from './errors.ts'
import { emptyTape } from './tape.ts'
import type { Tape } from './tape.ts'

export interface ReplOptions extends RuntimeOptions {
  /** Join \`import "./x.tin"\` files into the source (Node: modules.ts bundle). Without it, imports are refused. */
  bundle?: (src: string) => { src: string; segments: { file: string; start: number; end: number; ns?: string }[] }
}

const MARK = '\u0000tin-repl\u0000'
const DECL = /^\s*(?:\/\/\/[^\n]*\n\s*)*(?:guarded\s+)?(?:tool\s+)?(fn|type|agent)\s+([A-Za-z_][\w.]*)/

export interface ReplResult {
  /** What the entry printed (and its value, for an expression). */
  out: string
  /** A compile error, panic or trap. The entry is then not kept. */
  error?: string
}

export const REPL_HELP = `:help          this text
:reset         forget every entry
:list          show the session as one program
:quit          leave (or Ctrl-D)
Declarations (fn, type, agent, tool fn) can be redefined by declaring them again.
import "./file.tin" brings in another file. Earlier entries are replayed, not re-run against
the outside world: a model, input or approval is asked once.`

export class Repl {
  decls: { name: string; src: string }[] = []
  stmts: string[] = []
  opts: ReplOptions
  /** Everything earlier entries took from outside, so running them again asks for nothing. */
  tape: Tape = emptyTape()
  approvals: Approval[] = []

  constructor(opts: ReplOptions = {}) {
    this.opts = opts
  }

  /** Is `src` an unfinished entry (open bracket, string or comment)? Then read another line. */
  static incomplete(src: string): boolean {
    try {
      let depth = 0
      for (const t of tokenize(src)) {
        if (t.kind !== 'op') continue
        if (t.text === '(' || t.text === '[' || t.text === '{') depth++
        else if (t.text === ')' || t.text === ']' || t.text === '}') depth--
      }
      return depth > 0
    } catch (e) {
      return e instanceof TinError && /^unterminated/.test(e.message)
    }
  }

  program(decls = this.decls, stmts = this.stmts, entry?: string): string {
    const body = [...stmts, ...(entry === undefined ? [] : [`print("${MARK}")`, entry])]
    return [...decls.map((d) => d.src), 'fn main() {', ...body.map((s) => s.replace(/^/gm, '  ')), '}', ''].join('\n')
  }

  /** The whole session as one program, the way `:list` shows it. */
  list(): string {
    return this.program()
  }

  reset(): void {
    this.decls = []
    this.stmts = []
    this.tape = emptyTape()
    this.approvals = []
  }

  async eval(input: string): Promise<ReplResult> {
    const src = input.trim()
    if (!src) return { out: '' }
    const imp = /^import\s+(?:js\s+)?"([^"]+)"/.exec(src)
    if (imp) {
      const name = 'import:' + imp[1]
      const decls = [...this.decls.filter((d) => d.name !== name), { name, src }]
      const r = await this.attempt(decls, this.stmts, '')
      if (r.error) return r
      this.decls = decls
      return { out: `imported ${imp[1]}\n` }
    }
    const decl = DECL.exec(src)
    if (decl) {
      const decls = [...this.decls.filter((d) => d.name !== decl[2]), { name: decl[2], src }]
      const r = await this.attempt(decls, this.stmts, '', { text: src, indent: '' })
      if (r.error) return r
      this.decls = decls
      return { out: `defined ${decl[2]}\n` }
    }
    // An expression prints its value; anything else (let, var, assignment, a loop) runs as a statement.
    const asValue = `let __value = (${src})\nprint("{__value}")`
    const viaValue = !/^(let|var|for|while|return|break|continue)\b/.test(src) && compiles(this.program(this.decls, this.stmts, asValue), (x) => this.build(x))
    const r = await this.attempt(this.decls, this.stmts, viaValue ? asValue : src, viaValue ? undefined : { text: src, indent: '  ' })
    if (!r.error) this.stmts = [...this.stmts, viaValue ? `let _ = (${src})` : src]
    return r
  }

  /**
   * A compile error in the entry just typed, placed in that entry (\`<repl>:1:5\`) instead of in the
   * session program it was compiled as. Undefined when an error is somewhere else.
   */
  private relative(e: CompileError, source: string, focus: { text: string; indent: string }): string | undefined {
    const shown = focus.text.replace(/^/gm, focus.indent)
    const at = source.lastIndexOf(shown)
    if (at < 0) return undefined
    const lineStarts = [0]
    for (let i = 0; i < source.length; i++) if (source[i] === '\n') lineStarts.push(i + 1)
    const firstLine = source.slice(0, at).split('\n').length
    const map = (line: number, col: number) => {
      const l = line - firstLine
      const entryLines = focus.text.split('\n')
      if (l < 0 || l >= entryLines.length || col - 1 < focus.indent.length) return undefined
      return entryLines.slice(0, l).reduce((n, x) => n + x.length + 1, 0) + col - 1 - focus.indent.length
    }
    const out: string[] = []
    for (const d of e.diagnostics) {
      const s = map(d.line, d.col)
      const end = map(d.endLine, d.endCol)
      if (s === undefined) return undefined
      const fix = d.fix && map(d.fix.line, d.fix.col) !== undefined && map(d.fix.endLine, d.fix.endCol) !== undefined
        ? { span: { s: map(d.fix.line, d.fix.col)!, e: map(d.fix.endLine, d.fix.endCol)! }, text: d.fix.text, label: d.fix.label }
        : undefined
      out.push(formatError(new TinError(d.message, { s, e: end ?? s + 1 }, d.notes, fix), focus.text, '<repl>'))
    }
    return out.length > 1 ? `${out.join('\n\n')}\n\n${out.length} errors` : out[0]
  }

  private async attempt(decls: { name: string; src: string }[], stmts: string[], entry: string, focus?: { text: string; indent: string }): Promise<ReplResult> {
    const source = this.program(decls, stmts, entry)
    let wasm: Uint8Array
    try {
      wasm = this.build(source).wasm
    } catch (e) {
      if (e instanceof CompileError) return { out: '', error: (focus && this.relative(e, source, focus)) ?? e.message }
      if (e instanceof Error && !(e instanceof TinError) && /import/.test(e.message)) return { out: '', error: 'error: ' + e.message }
      throw e
    }
    let all = ''
    // earlier entries are answered from the session tape; only this entry reaches outside
    const record = emptyTape()
    let asked = 0
    const approvals = [...this.approvals]
    const approve = this.opts.approve && (async (tool: string, input: unknown, context?: { signal: AbortSignal }) => {
      const i = asked++
      if (i < approvals.length) return approvals[i]
      const ok = await this.opts.approve!(tool, input, context)
      approvals.push(ok)
      return ok
    })
    const done = (out: string, error?: string): ReplResult => {
      if (!error) {
        this.tape = {
          version: 1,
          model: [...this.tape.model, ...record.model],
          fetch: [...this.tape.fetch, ...record.fetch],
          input: [...this.tape.input, ...record.input],
          random: [...this.tape.random, ...record.random],
        }
        this.approvals = approvals
      }
      return error ? { out, error } : { out }
    }
    try {
      const instance = await instantiate(wasm, { ...this.opts, approve, replay: this.tape, resume: true, record, write: (t) => (all += t) })
      await instance.run()
    } catch (e) {
      const i = all.indexOf(MARK + '\n')
      return done(i < 0 ? '' : all.slice(i + MARK.length + 1), `${e instanceof TinPanic ? 'panic' : 'runtime error'}: ${unplaced(describeError(e))}`)
    }
    const i = all.indexOf(MARK + '\n')
    return done(i < 0 ? '' : all.slice(i + MARK.length + 1))
  }

  /** Compile a session program, joining imported files when the host can read them. */
  build(source: string) {
    if (!this.opts.bundle || !/^import\s+"/m.test(source)) return compile(source, '<repl>')
    const joined = this.opts.bundle(source)
    return compile(joined.src, '<repl>', { segments: joined.segments })
  }
}

function compiles(src: string, build: (s: string) => unknown = (x) => compile(x, '<repl>')): boolean {
  try {
    build(src)
    return true
  } catch (e) {
    if (e instanceof CompileError) return false
    throw e
  }
}
