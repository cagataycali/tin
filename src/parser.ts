// Recursive-descent parser: tokens -> AST.

import { TinError } from './errors.ts'
import type { Span } from './errors.ts'
import { tokenize } from './lexer.ts'
import type { Token } from './lexer.ts'
import type { AgentBody, Bound, Decl, Grant, GrantsClause, RobotDecl, RouteDecl, ServerDecl, WsHandlerDecl, WsRouteDecl, Expr, FieldDecl, FnDecl, FormatSpec, LambdaParam, Param, Pattern, Stmt, TraitDecl, TraitMethod, TypeDecl, TypeExpr, VariantDecl } from './ast.ts'
import { AGENT_OPTS } from './ast.ts'
import type { AgentOpt, OptValue } from './ast.ts'

/** `>8.2`, `08`, `?`, `x`, `*^10`: see FormatSpec. */
export function parseSpec(sp: { text: string; s: number; e: number }): FormatSpec {
  const m = /^(?:(.)?([<>^]))?(0)?([0-9]+)?(?:\.([0-9]+))?([?xXbe])?$/u.exec(sp.text)
  if (!m || !sp.text) {
    throw new TinError(`'${sp.text}' is not a format spec`, { s: sp.s, e: sp.e }, [
      'a spec is [[fill]align][0][width][.precision][type]: {x:.2} {n:>8} {n:08} {s:<10} {x:*^9} {s:?} {n:x} {n:X} {n:b}',
      'align is < left, > right, ^ centre; type is ? (quoted), x / X (hex), b (binary)',
    ])
  }
  const [, fill, align, zero, width, precision, type] = m
  return { fill: fill ?? ' ', align: align as FormatSpec['align'], zero: !!zero, width: width ? Number(width) : undefined, precision: precision !== undefined ? Number(precision) : undefined, type: type as FormatSpec['type'], span: { s: sp.s, e: sp.e } }
}

const BINARY: Record<string, number> = {
  '|>': 1,
  '||': 2,
  '&&': 3,
  '==': 4, '!=': 4, '<': 4, '>': 4, '<=': 4, '>=': 4,
  // bitwise, tighter than comparisons (unlike C): flags & MASK == MASK means what it says
  '|': 5, '^': 6, '&': 7,
  '+': 8, '-': 8,
  '*': 9, '/': 9, '%': 9,
}

const isUpper = (s: string) => s[0] >= 'A' && s[0] <= 'Z'

/** The token budget field's old name: parsed as `tokenBudget`, so the checker can refuse it with a fix. */
const OLD_BUDGET = 'maxTokens'

/** The types and traits the standard library declares, so no fix gives a program's own one of these names
 *  (tests/safe-fixes.test.ts keeps the list complete). */
const STD_DECLS = new Set(['AgentError', 'Audio', 'AudioIn', 'AudioOut', 'Bytes', 'Datagram', 'Eq', 'ExecCommand', 'ExecProcess', 'ExecResult', 'FileStat', 'HttpResponse', 'Json', 'Map', 'MessagePart', 'ModelReply', 'Option', 'Ord', 'Result', 'Session', 'Set', 'Show', 'SqlText', 'SqlValue', 'TcpConn', 'TcpListener', 'TokenUsage', 'UdpSocket', 'VoiceEvent', 'WsConn', 'WsMessage'])
/** Calls often written without parentheses elsewhere (Python's print and assert, Ruby, a shell's sleep and exit). */
/** `x as T` habits: the call that converts to T in Tin */
const AS_CONVERT: Record<string, string> = { int: 'int', i32: 'int', u8: 'int', u16: 'int', u32: 'int', usize: 'int', isize: 'int', i64: 'i64', u64: 'i64', float: 'float', f64: 'float', f32: 'float', double: 'float', string: 'str', String: 'str', str: 'str', char: 'char' }
const BUILTIN_CALLS = ['print', 'eprint', 'write', 'assert', 'assertEq', 'panic', 'sleep', 'exit']
const STATEMENT_WORDS = ['let', 'var', 'if', 'for', 'while', 'loop', 'return', 'break', 'continue', 'match']
/** Can a token end a value? */
const endsValue = (t: Token) => [')', ']', '}'].includes(t.text) || ['ident', 'int', 'float', 'str', 'char', 'duration', 'frequency', 'angle'].includes(t.kind) || (t.kind === 'kw' && ['true', 'false', 'break', 'continue'].includes(t.text))
/** Can a call's first argument start here? (`(` would already have made it a call.) */
const startsArgument = (t: Token) => (t.kind === 'op' ? t.text === '!' || t.text === '[' : t.kind === 'kw' ? ['true', 'false', 'match', 'if', 'await'].includes(t.text) : t.kind !== 'eof')

export class Parser {
  /** Externs from an `import js "m" { ... }` block, waiting to be added after the import. */
  bound: FnDecl[] = []
  toks: Token[]
  p = 0
  prelude: boolean
  /** True while parsing an `if`/`while`/`match`/`for` head, where `Name {` is not a struct literal. */
  noStruct = false
  /** in a match guard: `x => ...` is not a lambda there (`if a == b => body` ends the guard at its `=>`) */
  noArrow = false

  constructor(toks: Token[], prelude = false) {
    this.toks = toks
    this.prelude = prelude
  }

  // ── token helpers ──────────────────────────────────────────────────────
  get tok(): Token {
    return this.toks[this.p]
  }
  peek(n = 1): Token {
    return this.toks[Math.min(this.p + n, this.toks.length - 1)]
  }
  is(text: string, t: Token = this.tok): boolean {
    return (t.kind === 'op' || t.kind === 'kw') && t.text === text
  }
  eat(text: string): boolean {
    if (this.is(text)) {
      this.p++
      return true
    }
    return false
  }
  expect(text: string, what?: string): Token {
    if (!this.is(text)) {
      const prev = this.toks[this.p - 1]
      const t = this.tok
      // not x (Python)
      if (prev?.kind === 'ident' && prev.text === 'not' && t.s > prev.e) {
        throw new TinError('Tin writes not as !', prev, [], { span: { s: prev.s, e: t.s }, text: '!', label: 'use !' })
      }
      // f"{x}" (Python): every Tin string interpolates
      if (prev?.kind === 'ident' && prev.text === 'f' && t.kind === 'str' && prev.e === t.s) {
        // Python's {{ and }} are literal braces; without the f they would not be
        if (t.text.includes('{{') || t.text.includes('}}')) this.fail('every Tin string interpolates: write "{x}", without the f; a literal brace is \\{', prev)
        throw new TinError('every Tin string interpolates: write "{x}", without the f', prev, [], { span: { s: prev.s, e: prev.e }, text: '', label: 'drop the f' })
      }
      // xs[1:3] (Python slice)
      if (text === ']' && t.text === ':') this.fail('Tin has no slice syntax: use xs.slice(from, to)', t, ['to is excluded, as in Python: xs.slice(1, 3) is items 1 and 2'])
      // 1 -> x in a match arm (Rust closures, Kotlin, Elixir)
      if (text === '=>' && t.text === '-' && this.peek().text === '>' && t.e === this.peek().s) {
        throw new TinError('a match arm uses =>, not ->', { s: t.s, e: this.peek().e }, [], { span: { s: t.s, e: this.peek().e }, text: '=>', label: 'use =>' })
      }
      // print(1 }: a bracket left open, then another one closes (or the file ends)
      const open: Record<string, string> = { ')': '(', ']': '[', '}': '{' }
      if (open[text] && ((t.kind === 'op' && [')', ']', '}'].includes(t.text)) || t.kind === 'eof')) {
        this.unclosed(`expected '${text}'${what ? ' ' + what : ''}, found '${t.text}'`, t, `a '${open[text]}' is still open here: close it with '${text}'`, prev?.e ?? t.s, text)
      }
      // [1, 2 and a new line: the bracket was left open at the end of the line before
      if (open[text] && t.nl && prev) {
        this.unclosed(`expected '${text}'${what ? ' ' + what : ''}, found '${t.text}'`, t, `a '${open[text]}' is still open at the end of the line before: close it with '${text}'`, prev.e, text)
      }
      this.fail(`expected '${text}'${what ? ' ' + what : ''}, found '${this.tok.text}'`)
    }
    return this.toks[this.p++]
  }
  /** A bracket left open: the fix that closes it is offered only when there is one place it can go. */
  unclosed(msg: string, t: Span, note: string, at: number, close: string): never {
    throw new TinError(msg, t, [note], this.oneReading() ? { span: { s: at, e: at }, text: close, label: `close it with ${close}` } : undefined)
  }
  /** Walking back from here to the bracket that is still open: false when it could also close earlier and mean something
   *  else, as in `assert(even(1 == 1)` (an operator or a comma inside a nested pair) or `(a + b * c` (two operators). */
  oneReading(): boolean {
    let depth = 0
    let own = 0
    for (let i = this.p - 1; i >= 0; i--) {
      const t = this.toks[i]
      if (this.is(')', t) || this.is(']', t) || this.is('}', t)) depth++
      else if (this.is('(', t) || this.is('[', t) || this.is('{', t)) {
        if (depth === 0) return own < 2
        depth--
      } else if (t.kind === 'op') {
        const binary = BINARY[t.text] !== undefined && i > 0 && endsValue(this.toks[i - 1])
        if (depth > 0 && (binary || t.text === ',')) return false
        if (binary) own++
      }
    }
    return true
  }
  ident(what = 'a name'): Token {
    if (this.tok.kind !== 'ident') this.fail(`expected ${what}, found '${this.tok.text}'`)
    return this.toks[this.p++]
  }
  /** A field name: a name, or a keyword (`b.agent`, `{ type: string }`), since a field is always written after `.` or before `:`. */
  fieldName(what: string): Token {
    if (this.tok.kind === 'kw') return this.toks[this.p++]
    return this.ident(what)
  }
  /** A keyword field can't be a shorthand `{ agent }`: that would also be a variable named `agent`. */
  noKeywordShorthand(f: Token): void {
    if (f.kind === 'kw') this.fail(`'${f.text}' is a keyword, so it can't also be a variable here: write \`${f.text}: value\``, f)
  }
  fail(msg: string, span: Span = this.tok, notes: string[] = []): never {
    throw new TinError(msg, { s: span.s, e: span.e }, notes)
  }
  span(from: Span): Span {
    return { s: from.s, e: this.toks[Math.max(this.p - 1, 0)].e }
  }
  /** Run `f` with struct literals allowed again (inside parens, brackets, braces). */
  open<T>(f: () => T): T {
    const saved = this.noStruct
    const savedArrow = this.noArrow
    this.noStruct = false
    this.noArrow = false
    try {
      return f()
    } finally {
      this.noStruct = saved
      this.noArrow = savedArrow
    }
  }
  /**
   * A match arm's guard: an expression where a name followed by `=>` ends the guard instead of starting a lambda
   * (`Rect { w, h } if w == h => ...`); inside brackets lambdas are allowed again (`if xs.any(x => x > 1) => ...`).
   */
  guardExpr(): Expr {
    const saved = this.noArrow
    this.noArrow = true
    try {
      return this.expr()
    } finally {
      this.noArrow = saved
    }
  }
  head(): Expr {
    const saved = this.noStruct
    this.noStruct = true
    try {
      return this.expr()
    } finally {
      this.noStruct = saved
    }
  }

  // ── declarations ───────────────────────────────────────────────────────
  program(): Decl[] {
    const decls: Decl[] = []
    while (this.tok.kind !== 'eof') {
      decls.push(this.decl())
      // \`import js "m" { extern fn ... }\` declares its externs after the import
      decls.push(...this.bound.splice(0))
      while (this.eat(';')) {}
    }
    return decls
  }

  decl(): Decl {
    const start = this.tok
    const doc = start.doc
    if (this.tok.kind === 'ident' && this.tok.text === 'import' && this.peek().kind === 'str') {
      this.fail('importing Tin files needs the tin command line (`tin run main.tin`); here a program is one file')
    }
    if (this.tok.kind === 'ident' && this.tok.text === 'import' && this.peek().kind === 'ident') {
      this.p++
      const lang = this.ident('a language: js, mcp or py')
      // js: an ES module; mcp: a command that starts an MCP server; py: a Python module
      if (!['js', 'mcp', 'py'].includes(lang.text)) this.fail(`Tin imports a JavaScript module, an MCP server or a Python module: \`import js "./file.mjs"\`, \`import mcp "command"\`, \`import py "module" { extern fn ... }\``, lang)
      const example = lang.text === 'js' ? 'import js "./mathx.mjs"' : lang.text === 'mcp' ? 'import mcp "node server.mjs"' : 'import py "statistics"'
      if (this.tok.kind !== 'str' || this.tok.parts?.some((p) => typeof p !== 'string')) this.fail(`expected the ${lang.text === 'mcp' ? 'command' : 'module'} as a plain string: \`${example}\``)
      const spec = this.toks[this.p++]
      // mcp and py specs carry their kind, so the runtime knows how to answer their externs
      const text = (lang.text === 'js' ? '' : lang.text + ':') + (spec.parts as string[]).join('')
      if (lang.text === 'py' && !(this.is('{') && !this.tok.nl)) this.fail(`a Python import lists its functions: \`import py "${(spec.parts as string[]).join('')}" { extern fn name(x: int): int }\``, spec)
      if (this.is('{') && !this.tok.nl) {
        // a block of externs that this module, and only this module, answers
        this.p++
        while (this.eat(';')) {}
        while (!this.is('}')) {
          const s = this.tok
          if (!(s.kind === 'ident' && s.text === 'extern' && this.is('fn', this.peek()))) this.fail(`an \`import ${lang.text}\` block holds only \`extern fn\` declarations`)
          this.p++
          const fn = this.fnDecl(s.doc, true)
          fn.span = { s: s.s, e: fn.span.e }
          fn.module = text
          this.bound.push(fn)
          while (this.eat(';')) {}
        }
        this.expect('}')
      }
      return { k: 'import', name: `import:${text}`, lang: 'js', spec: text, prelude: this.prelude, span: { s: start.s, e: spec.e } }
    }
    if (this.tok.kind === 'ident' && this.tok.text === 'extern' && this.is('fn', this.peek())) {
      this.p++
      const fn = this.fnDecl(doc, true)
      fn.span = { s: start.s, e: fn.span.e }
      return fn
    }
    if (this.is('fn') || this.is('tool') || (this.tok.kind === 'ident' && this.tok.text === 'guarded' && (this.is('tool', this.peek()) || this.is('fn', this.peek())))) {
      return this.fnDecl(doc)
    }
    if (this.is('type')) return this.typeDecl(doc)
    // resource type Conn = { ... }   (`resource` is only special before `type`)
    if (this.tok.kind === 'ident' && this.tok.text === 'resource' && this.is('type', this.peek())) {
      const at = this.tok
      this.p++
      const d = this.typeDecl(doc)
      if (d.def.k !== 'struct') this.fail('a resource is a struct: `resource type Conn = { fd: int }`; a sum type is a value', at)
      return { ...d, resource: true }
    }
    // trait Show { fn show(x: Self): string }   (`trait` is only special here, before a name)
    if (this.tok.kind === 'ident' && this.tok.text === 'trait' && this.peek().kind === 'ident') return this.traitDecl(doc)
    // test "adds numbers" { ... }   (`test` is only special here, before a string)
    // test.skip "x" { ... } / test.only "x" { ... }
    const mode = this.tok.kind === 'ident' && this.tok.text === 'test' && this.peek().text === '.' && this.peek(2).kind === 'ident' && (this.peek(2).text === 'skip' || this.peek(2).text === 'only') && this.peek(3).kind === 'str' ? (this.peek(2).text as 'skip' | 'only') : undefined
    if (mode) this.p += 2
    if (this.tok.kind === 'ident' && this.tok.text === 'test' && this.peek().kind === 'str' || mode) {
      this.p++
      const title = this.toks[this.p++]
      if (title.parts!.length !== 1 || typeof title.parts![0] !== 'string') this.fail('a test name cannot contain {interpolation}', title)
      if (!this.is('{')) this.fail("expected '{' to start the test body")
      const body = this.block()
      return { k: 'test', name: title.parts![0] as string, ...(mode ? { mode } : {}), body, prelude: this.prelude, span: { s: start.s, e: title.e } }
    }
    // server Api grants [net.listen(8080)] { get "/" (req) => "hi" }   (`server` is only special before a name)
    if (this.tok.kind === 'ident' && this.tok.text === 'server' && this.peek().kind === 'ident') return this.serverDecl(doc)
    // robot Arm = so101 { hz: 50Hz }   (`robot` is only special before `Name =`)
    if (this.tok.kind === 'ident' && this.tok.text === 'robot' && this.peek().kind === 'ident' && this.is('=', this.toks[this.p + 2])) return this.robotDecl(doc)
    // `voice agent Name { ... }`: a talking (speech-to-speech) agent; `voice` is not a keyword elsewhere
    const voice = this.tok.kind === 'ident' && this.tok.text === 'voice' && this.peek().kind === 'kw' && this.peek().text === 'agent'
    if (voice) this.p++
    if (this.is('agent')) {
      this.p++
      const name = this.ident('an agent name')
      // `agent Reader grants [fs.read("notes/")] { ... }`: what its tools may reach when it calls them
      const grants = this.tok.kind === 'ident' && this.tok.text === 'grants' && this.is('[', this.peek()) ? this.grantsClause() : undefined
      const body = this.agentBody(voice)
      return { k: 'agent', name: name.text, body, doc, prelude: this.prelude, span: { s: start.s, e: name.e }, ...(voice ? { voice: true } : {}), ...(grants ? { grants } : {}) }
    }
    if (this.is('let')) {
      this.p++
      const name = this.ident()
      const type = this.eat(':') ? this.type() : undefined
      this.expect('=')
      const value = this.expr()
      return { k: 'const', name: name.text, ...(type ? { type } : {}), value, prelude: this.prelude, span: this.span(start) }
    }
    if (this.is('var')) this.fail('top-level variables must be constants: use `let`')
    this.declHabit()
    this.fail(`expected a declaration (fn, tool fn, type, trait, agent, voice agent, server, robot, import, let, test), found '${this.tok.text}'`)
  }

  /** A declaration written the way another language spells it (`struct P {`, `func f`, `pub fn`): say Tin's
   *  spelling, with a fix when one edit gets there. Returns only when the token is no such habit. */
  declHabit(): void {
    const w = this.tok, nx = this.peek()
    if (w.kind !== 'ident') return
    const swap = (msg: string, text: string): never => {
      throw new TinError(msg, w, [], { span: { s: w.s, e: w.e }, text, label: `use ${text}` })
    }
    if (nx.kind === 'ident' && ['func', 'function', 'def', 'fun'].includes(w.text)) swap(`Tin declares a function with \`fn\`, not \`${w.text}\``, 'fn')
    if (nx.kind === 'ident' && w.text === 'const') swap('Tin writes a constant as `let`', 'let')
    // a fix never gives the program's own type or trait a standard library name
    const taken = nx.kind === 'ident' && STD_DECLS.has(nx.text)
    const takenNote = taken ? [`${nx.text} is the standard library's: give yours another name`] : []
    if (nx.kind === 'ident' && ['interface', 'protocol'].includes(w.text)) {
      const msg = `Tin calls ${w.text === 'interface' ? 'an interface' : 'a protocol'} a trait: \`trait Named { fn name(x: Self): string }\``
      if (taken) this.fail(msg, w, takenNote)
      swap(msg, 'trait')
    }
    if (nx.kind === 'ident' && ['struct', 'class', 'record'].includes(w.text)) {
      const msg = `Tin declares a record type as \`type ${nx.text} = { x: int }\`, not \`${w.text} ${nx.text} { ... }\``
      const notes = w.text === 'class' ? [`methods are plain functions named after the type: \`fn ${nx.text}.name(p: ${nx.text}): string\``] : []
      const brace = this.peek(2)
      if (this.is('{', brace) && !taken) throw new TinError(msg, w, notes, { span: { s: w.s, e: brace.s }, text: `type ${nx.text} = `, label: `use type ${nx.text} =` })
      this.fail(msg, w, [...notes, ...takenNote])
    }
    if (nx.kind === 'ident' && w.text === 'enum') this.fail(`Tin writes an enum as a sum type: \`type ${nx.text} = Red | Green\``, w, ['a variant can carry fields: `type Shape = Circle { r: float } | Square { side: float }`'])
    if (nx.kind === 'ident' && w.text === 'impl') this.fail('Tin has no impl blocks: a method is a function named after its type, `fn P.area(p: P): float`', w)
    if ((w.text === 'pub' || w.text === 'export') && (nx.kind === 'kw' || (nx.kind === 'ident' && ['trait', 'server', 'robot', 'guarded', 'resource'].includes(nx.text)))) {
      throw new TinError(`Tin has no \`${w.text}\`: every top-level name is visible to the files that import it`, w, [], { span: { s: w.s, e: nx.s }, text: '', label: `remove ${w.text}` })
    }
  }

  /** After the `)` of a function type: `(int) -> int` (Rust, Swift, Haskell) says Tin's `=>`, with a fix. */
  arrowHabit(): void {
    if (this.is('-') && this.is('>', this.peek()) && this.peek().s === this.tok.e) {
      const span = { s: this.tok.s, e: this.peek().e }
      throw new TinError('Tin writes a function type with `=>`: `(int) => int`', span, [], { span, text: '=>', label: 'use =>' })
    }
  }

  /** `<A, B: Show + Ord>`; the bounds of the last list read are left in `this.lastBounds`. */
  typeParams(): string[] {
    const out: string[] = []
    this.lastBounds = undefined
    if (this.eat('<')) {
      do {
        const name = this.ident('a type parameter').text
        out.push(name)
        if (this.eat(':')) {
          const bs: Bound[] = []
          do {
            const b = this.ident('a trait name')
            bs.push({ name: b.text, span: { s: b.s, e: b.e } })
          } while (this.eat('+'))
          ;(this.lastBounds ??= {})[name] = bs
        }
      } while (this.eat(','))
      this.expect('>')
    }
    return out
  }
  lastBounds: Record<string, Bound[]> | undefined

  traitDecl(doc?: string): TraitDecl {
    const start = this.tok
    this.p++
    const name = this.ident('a trait name')
    if (!isUpper(name.text)) this.fail('trait names start with an uppercase letter', name)
    if (this.is('<')) this.fail('a trait takes no type parameters yet; use `Self` for the type that satisfies it')
    this.expect('{', `to start the trait '${name.text}'`)
    const methods: TraitMethod[] = []
    while (this.eat(';')) {}
    while (!this.is('}')) {
      const ms = this.tok
      if (!this.is('fn')) this.fail(`a trait lists methods: \`fn show(x: Self): string\``)
      this.p++
      const mn = this.ident('a method name')
      if (this.is('<')) this.fail('a trait method cannot be generic', this.tok)
      this.expect('(')
      const params: Param[] = []
      while (!this.is(')')) {
        const pn = this.ident('a parameter name')
        this.expect(':', `after parameter '${pn.text}' (parameters need types)`)
        let inout = false
        if (this.tok.kind === 'ident' && this.tok.text === 'inout' && (this.peek().kind === 'ident' || this.is('(', this.peek()))) {
          inout = true
          this.p++
        }
        const type = this.type()
        params.push({ name: pn.text, type, inout, span: { s: pn.s, e: type.span.e } })
        if (!this.eat(',')) break
      }
      this.expect(')')
      const ret = this.eat(':') ? this.type() : undefined
      if (this.is('{') || this.is('=>')) this.fail('a trait method has no body: each type writes its own (`fn Point.show(p: Point): string { ... }`)')
      methods.push({ name: mn.text, params, ret, doc: ms.doc, span: { s: ms.s, e: this.toks[this.p - 1].e } })
      while (this.eat(';')) {}
    }
    this.expect('}')
    return { k: 'trait', name: name.text, methods, doc, prelude: this.prelude, span: { s: start.s, e: name.e } }
  }

  fnDecl(doc?: string, extern = false): FnDecl {
    const start = this.tok
    let guarded = false
    let tool = false
    if (this.tok.kind === 'ident' && this.tok.text === 'guarded') {
      guarded = true
      this.p++
    }
    if (this.eat('tool')) tool = true
    this.expect('fn')
    const name = this.ident('a function name')
    // `fn string.shout(s: string)` declares a method: callable as s.shout()
    if (this.eat('.')) {
      const method = this.ident('a method name')
      name.text = `${name.text}.${method.text}`
      name.e = method.e
    }
    const typeParams = this.typeParams()
    const bounds = this.lastBounds
    this.expect('(')
    const params: Param[] = []
    while (!this.is(')')) {
      const pn = this.ident('a parameter name')
      this.expect(':', `after parameter '${pn.text}' (parameters need types)`)
      let inout = false
      if (this.tok.kind === 'ident' && this.tok.text === 'inout' && (this.peek().kind === 'ident' || this.is('(', this.peek()))) {
        inout = true
        this.p++
      }
      const type = this.type()
      // `size: int = 3`: a default, for calls that leave the parameter out
      const def = this.eat('=') ? this.expr() : undefined
      params.push({ name: pn.text, type, doc: pn.doc, inout, span: { s: pn.s, e: (def ?? type).span.e }, ...(def ? { default: def } : {}) })
      if (!this.eat(',')) break
    }
    this.expect(')')
    let ret: TypeExpr | undefined
    if (this.eat(':')) {
      // \`(int, int) => (1, 2)\`: a tuple return type and an arrow body, not a function type
      const at = this.p
      try {
        ret = this.type()
      } catch (e) {
        if (!this.is('(', this.toks[at])) throw e
        this.p = at
        ret = this.tupleType()
        if (!this.is('=>')) throw e
      }
    }
    // `fn note(name: string): string grants [fs.read("notes/")] => ...`: all it (and everything it calls) may reach
    const grants = this.tok.kind === 'ident' && this.tok.text === 'grants' && this.is('[', this.peek()) ? this.grantsClause() : undefined
    if (grants && extern) throw new TinError('an extern fn has no body to hold to grants', grants.span, ['put the grants on the fn that calls it'])
    let body: Expr
    let arrow = false
    if (extern) {
      if (this.is('{') || this.is('=>')) this.fail('an extern fn has no body: the host provides it')
      body = { k: 'block', stmts: [], span: { s: name.s, e: name.e } }
    } else if (this.eat('=>')) {
      arrow = true
      body = this.expr()
    } else {
      if (this.is('-') && this.is('>', this.peek()) && this.peek().s === this.tok.e) {
        // the Rust / Python / Swift habit
        const arrow = { s: this.tok.s, e: this.peek().e }
        const msg = 'Tin writes the return type after a colon: `fn f(x: int): int`'
        if (!ret) throw new TinError(msg, arrow, [], { span: { s: this.toks[this.p - 1].e, e: arrow.e }, text: ':', label: 'use :' })
        // `fn f(): int -> ...`: the type is there already, so the arrow starts the body
        const after = this.peek(2)
        const fix = this.is('{', after) ? { span: { s: arrow.s, e: after.s }, text: '', label: 'remove ->' } : { span: arrow, text: '=>', label: 'use =>' }
        throw new TinError(msg, arrow, ['the body follows the type: `{ ... }`, or `=>` and one value'], fix)
      }
      if (!this.is('{')) this.fail(`expected '{' or '=>' to start the body of '${name.text}'`)
      body = this.block()
    }
    return { k: 'fn', name: name.text, typeParams, ...(bounds ? { bounds } : {}), params, ret, body, arrow, doc, tool, guarded, extern, ...(grants ? { grants } : {}), prelude: this.prelude, span: { s: start.s, e: name.e } }
  }

  typeDecl(doc?: string): TypeDecl {
    const start = this.expect('type')
    const name = this.ident('a type name')
    if (!isUpper(name.text)) this.fail('type names start with an uppercase letter', name)
    const typeParams = this.typeParams()
    if (this.lastBounds) {
      const [p, bs] = Object.entries(this.lastBounds)[0]
      this.fail(`a type's parameters take no bounds; put \`${p}: ${bs[0].name}\` on the functions that need it`, bs[0].span)
    }
    if (this.is('{')) throw new TinError(`expected '=' before the fields: \`type ${name.text} = { ... }\``, this.tok, [], { span: { s: this.tok.s, e: this.tok.s }, text: '= ', label: "add '='" })
    this.expect('=')
    if (this.is('{')) {
      const fields = this.fields()
      return { k: 'type', name: name.text, typeParams, def: { k: 'struct', fields }, doc, prelude: this.prelude, span: { s: start.s, e: name.e } }
    }
    const variants: VariantDecl[] = []
    this.eat('|')
    do {
      const vn = this.ident('a variant name')
      if (!isUpper(vn.text)) this.fail('variant names start with an uppercase letter', vn)
      let fields: FieldDecl[] = []
      let positional = false
      if (this.is('{') && !this.tok.nl) fields = this.fields()
      else if (this.is('(') && !this.tok.nl) {
        positional = true
        this.p++
        while (!this.is(')')) {
          const t = this.type()
          fields.push({ name: fields.length === 0 ? 'value' : `value${fields.length + 1}`, type: t, span: t.span })
          if (!this.eat(',')) break
        }
        this.expect(')')
        if (fields.length === 0) this.fail('empty () on a variant; drop the parentheses', vn)
      }
      variants.push({ name: vn.text, positional, fields, span: { s: vn.s, e: vn.e } })
    } while (this.eat('|'))
    return { k: 'type', name: name.text, typeParams, def: { k: 'enum', variants }, doc, prelude: this.prelude, span: { s: start.s, e: name.e } }
  }

  fields(): FieldDecl[] {
    this.expect('{')
    const fields: FieldDecl[] = []
    while (!this.is('}')) {
      const fname = this.fieldName('a field name')
      this.expect(':')
      const type = this.type()
      fields.push({ name: fname.text, type, doc: fname.doc, span: { s: fname.s, e: type.span.e } })
      if (!this.eat(',') && !this.eat(';') && !this.tok.nl && !this.is('}')) this.fail("expected ',' or a new line between fields")
    }
    this.expect('}')
    return fields
  }

  robotDecl(doc?: string): RobotDecl {
    const start = this.tok
    this.p++
    const name = this.ident('a robot name')
    if (!isUpper(name.text)) this.fail('robot names start with an uppercase letter, like types: `robot Arm = so101`', name)
    this.expect('=')
    const of = this.ident('a robot from the registry, like so101')
    const decl: RobotDecl = { k: 'robot', name: name.text, of: of.text, ofSpan: { s: of.s, e: of.e }, fields: [], doc, prelude: this.prelude, span: { s: start.s, e: of.e } }
    if (this.is('{') && !this.tok.nl) {
      this.p++
      this.open(() => {
        while (!this.is('}')) {
          const key = this.fieldName('a robot field (world, port, calibration, scene, device, mesh, skills)')
          this.expect(':')
          decl.fields.push({ name: key.text, value: this.expr(), span: { s: key.s, e: key.e } })
          if (!this.eat(',') && !this.tok.nl) break
        }
      })
      this.expect('}')
    }
    return decl
  }

  /**
   * `grants [net.listen(8080), model]` on a server, `grants [fs.read("notes/"), net.fetch("api.example.com")]` on a fn
   * or an agent: capability names, each with a port or with plain strings (paths, hosts, commands, names).
   */
  grantsClause(): GrantsClause {
    const g0 = this.toks[this.p++]
    this.expect('[', 'after `grants`: `grants [fs.read("notes/"), net.fetch("api.example.com")]`')
    const items: Grant[] = []
    while (!this.is(']')) {
      const first = this.ident('a capability (fs.read, fs.write, net.fetch, net.connect, net.listen, proc, env, model, db, js, py, mcp, spawn, mesh)')
      let gname = first.text
      let e = first.e
      while (this.eat('.')) {
        const part = this.ident('a capability name')
        gname += '.' + part.text
        e = part.e
      }
      const item: Grant = { name: gname, span: { s: first.s, e } }
      if (this.eat('(')) {
        while (!this.is(')')) {
          const n = this.tok
          if (n.kind === 'int' && item.arg === undefined && !item.args) {
            this.p++
            item.arg = Number(n.text.replace(/_/g, ''))
          } else if (n.kind === 'str' && item.arg === undefined) {
            if (n.parts!.length !== 1 || typeof n.parts![0] !== 'string') this.fail('a grant names a fixed path, host, command or variable: a plain string, without {interpolation}', n)
            this.p++
            ;(item.args ??= []).push({ v: n.parts![0] as string, span: { s: n.s, e: n.e } })
          } else this.fail(`a capability takes a port (\`net.listen(8080)\`) or plain strings (\`fs.read("notes/", "data/")\`)`, n)
          if (!this.eat(',')) break
        }
        e = this.expect(')').e
        item.span = { s: first.s, e }
      }
      items.push(item)
      if (!this.eat(',')) break
    }
    return { items, span: { s: g0.s, e: this.expect(']').e } }
  }

  serverDecl(doc?: string): ServerDecl {
    const start = this.tok
    this.p++
    const name = this.ident('a server name')
    if (!isUpper(name.text)) this.fail('server names start with an uppercase letter, like agents: `server Api`', name)
    let grants: Grant[] = []
    let grantsSpan: Span = { s: name.e, e: name.e }
    if (this.tok.kind === 'ident' && this.tok.text === 'grants') {
      const clause = this.grantsClause()
      grants = clause.items
      grantsSpan = clause.span
    }
    const decl: ServerDecl = { k: 'server', name: name.text, grants, grantsSpan, routes: [], ws: [], wsHandlers: [], doc, prelude: this.prelude, span: { s: start.s, e: name.e } }
    this.expect('{', `to start the server '${name.text}'`)
    const names = (): { name: string; span: Span }[] => {
      const out: { name: string; span: Span }[] = []
      this.expect('[')
      while (!this.is(']')) {
        const t = this.ident('a name')
        out.push({ name: t.text, span: { s: t.s, e: t.e } })
        if (!this.eat(',')) break
      }
      this.expect(']')
      return out
    }
    const path = (): { path: string; params: string[]; span: Span } => {
      const t = this.tok
      if (t.kind !== 'str' || t.parts?.some((x) => typeof x !== 'string')) this.fail('expected the path as a plain string: `get "/hello/:name" (req) => ...`')
      this.p++
      const text = (t.parts as string[]).join('')
      const span = { s: t.s, e: t.e }
      if (!text.startsWith('/')) {
        const e = new TinError(`a route path starts with '/': "${text}"`, span)
        e.fix = { span, text: JSON.stringify('/' + text), label: 'add the leading /' }
        throw e
      }
      const params: string[] = []
      const segs = text.split('/').slice(1)
      for (const [i, seg] of segs.entries()) {
        if (seg.startsWith('*')) {
          // *name: the rest of the path, one or more segments ("a/b.css"), only last
          const p = seg.slice(1)
          if (!/^[A-Za-z_][A-Za-z0-9_]*$/.test(p)) throw new TinError(`a rest parameter is '*' and a name: '${seg}' in "${text}"`, span)
          if (i !== segs.length - 1) throw new TinError(`'${seg}' takes the rest of the path, so it comes last in "${text}"`, span)
          if (params.includes(p)) throw new TinError(`path parameter ':${p}' appears twice in "${text}"`, span)
          params.push(p)
        } else if (seg.startsWith(':')) {
          const p = seg.slice(1)
          if (!/^[A-Za-z_][A-Za-z0-9_]*$/.test(p)) throw new TinError(`a path parameter is ':' and a name: '${seg}' in "${text}"`, span)
          if (params.includes(p)) throw new TinError(`path parameter ':${p}' appears twice in "${text}"`, span)
          params.push(p)
        } else if (!/^[A-Za-z0-9._~!$&'()+,;=@-]*$/.test(seg)) throw new TinError(`'${seg}' is not a plain path segment in "${text}" (letters, digits and - . _ ~; parameters are :name, the rest of the path *name)`, span)
      }
      return { path: text, params, span }
    }
    const METHODS: Record<string, RouteDecl['method']> = { get: 'GET', post: 'POST', put: 'PUT', patch: 'PATCH', delete: 'DELETE' }
    this.open(() => {
      while (this.eat(';')) {}
      while (!this.is('}')) {
        const key = this.ident('a route (get, post, put, patch, delete, ws) or a field (agents, tools, telemetry)')
        if (key.text === 'telemetry') {
          this.expect(':')
          if (decl.telemetry) this.fail(`'telemetry' is set twice`, key)
          decl.telemetry = { key: 'telemetry', span: { s: key.s, e: key.e }, value: this.optValue() }
        } else if (key.text === 'agents' || key.text === 'tools') {
          this.expect(':')
          if ((key.text === 'agents' ? decl.agents : decl.tools)) this.fail(`'${key.text}' is set twice`, key)
          if (key.text === 'agents') decl.agents = names()
          else decl.tools = names()
        } else if (key.text === 'ws') {
          const p = path()
          if (this.is('{')) {
            decl.wsHandlers.push(this.wsHandlers(key, p, decl.wsHandlers.length))
            while (this.eat(';')) {}
            continue
          }
          if (p.params.length) this.fail('a ws path answered by an agent has no :parameters (a ws block with handlers may: `ws "/room/:id" { message(c, m) {...} }`)', p.span)
          this.expect('=', 'after the ws path: `ws "/voice" = VoiceAgent`')
          const a = this.ident('an agent name')
          decl.ws.push({ path: p.path, agent: { name: a.text, span: { s: a.s, e: a.e } }, span: { s: key.s, e: a.e } })
        } else if (Object.hasOwn(METHODS, key.text)) {
          const p = path()
          // (req): the request, typed Request; leave it out when the handler does not read it
          const params: { name: string; span: Span }[] = []
          if (this.eat('(')) {
            while (!this.is(')')) {
              const pn = this.ident('a parameter name: (req)')
              if (this.is(':')) this.fail(`the handler's parameter is always a Request; write \`(${pn.text})\` without a type`, this.tok)
              params.push({ name: pn.text, span: pn })
              if (!this.eat(',')) break
            }
            this.expect(')')
            if (params.length > 1) this.fail('a handler takes one parameter, the request: `(req)`', params[1].span)
          }
          const ret = this.eat(':') ? this.type() : undefined
          let body: Expr
          if (this.eat('=>')) body = this.expr()
          else if (this.is('{')) body = this.block()
          else this.fail(`expected '=>' or '{' to start the handler of ${key.text} "${p.path}"`)
          const span = { s: key.s, e: p.span.e }
          const index = decl.routes.length
          const fn: FnDecl = {
            k: 'fn', name: `route:${index}`, typeParams: [], tool: false, guarded: false, arrow: !ret, ret, body,
            params: params.map((x) => ({ name: x.name, type: { k: 'name', name: 'Request', args: [], span: x.span } as TypeExpr, inout: false, span: x.span })),
            prelude: this.prelude, span,
          }
          decl.routes.push({ method: METHODS[key.text], path: p.path, params: p.params, fn, span })
        } else this.fail(`'${key.text}' is not a route or a server field (get, post, put, patch, delete, ws, agents, tools)`, key)
        while (this.eat(';')) {}
      }
    })
    this.expect('}')
    decl.span = { s: start.s, e: name.e }
    return decl
  }

  /**
   * The block of `ws "/room/:id" { ... }`: options (constants) and the open / message / close handlers. Parameters
   * are positional and untyped (c: WsPeer, m: WsMessage, code: int, reason: string), except the connection's data:
   * open declares its type (`open(c): Session => ...`), message takes it as `s: inout Session`, close as `s: Session`.
   */
  wsHandlers(key: Token, p: { path: string; params: string[]; span: Span }, index: number): WsHandlerDecl {
    const decl: WsHandlerDecl = { path: p.path, params: p.params, message: undefined as unknown as FnDecl, span: { s: key.s, e: p.span.e } }
    const fns: Record<string, FnDecl> = {}
    const typeText = (t: TypeExpr): string =>
      t.k === 'array' ? `${typeText(t.elem)}[]` : t.k === 'fn' ? `(${t.params.map(typeText).join(', ')}) => ${typeText(t.ret)}` : t.args.length ? `${t.name}<${t.args.map(typeText).join(', ')}>` : t.name
    const POSITIONAL: Record<string, [string, string][]> = {
      open: [['c', 'WsPeer']],
      message: [['c', 'WsPeer'], ['m', 'WsMessage']],
      close: [['c', 'WsPeer'], ['code', 'int'], ['reason', 'string']],
    }
    const OPTIONS = ['maxMessage', 'maxBuffered', 'onSlow', 'idle']
    this.expect('{')
    this.open(() => {
      while (this.eat(';')) {}
      while (!this.is('}')) {
        const k = this.ident('a ws handler (open, message, close) or an option (maxMessage, maxBuffered, onSlow, idle)')
        const ks = { s: k.s, e: k.e }
        if (OPTIONS.includes(k.text)) {
          this.expect(':', `after '${k.text}'`)
          const seen = k.text === 'idle' ? decl.idleMs : k.text === 'onSlow' ? decl.onSlow : (decl as unknown as Record<string, unknown>)[k.text]
          if (seen !== undefined) this.fail(`'${k.text}' is set twice`, k)
          const v = this.tok
          if (k.text === 'onSlow') {
            if (v.kind !== 'ident' || (v.text !== 'drop' && v.text !== 'close')) this.fail('onSlow is drop (skip that message for a client whose queue is full) or close (close it with 1013)', v)
            decl.onSlow = v.text as 'drop' | 'close'
          } else if (k.text === 'idle') {
            if (v.kind !== 'duration') this.fail('idle is a duration: `idle: 120s`', v)
            if (!Number.isInteger(v.value)) this.fail('idle is a whole number of milliseconds', v)
            if ((v.value as number) < 1000) this.fail('idle is at least 1s', v)
            decl.idleMs = v.value as number
          } else {
            if (v.kind !== 'int') this.fail(`${k.text} is a number of bytes: \`${k.text}: 65536\``, v)
            const n = Number(v.text.replace(/_/g, ''))
            if (n < 1 || n > 1 << 30) this.fail(`${k.text} is between 1 and 1073741824 bytes`, v)
            ;(decl as unknown as Record<string, number>)[k.text] = n
          }
          this.p++
        } else if (Object.hasOwn(POSITIONAL, k.text)) {
          if (fns[k.text]) this.fail(`'${k.text}' is declared twice in ws "${p.path}"`, k)
          const want = POSITIONAL[k.text]
          const params: Param[] = []
          this.expect('(', `after '${k.text}': \`${k.text}(${want.map((w) => w[0]).join(', ')})\``)
          while (!this.is(')')) {
            const pn = this.ident('a parameter name')
            const i = params.length
            if (i < want.length) {
              if (this.is(':')) this.fail(`'${pn.text}' is always a ${want[i][1]} here; write it without a type`, this.tok)
              params.push({ name: pn.text, type: { k: 'name', name: want[i][1], args: [], span: { s: pn.s, e: pn.e } } as TypeExpr, inout: false, span: { s: pn.s, e: pn.e } })
            } else if (i === want.length && k.text !== 'open') {
              const inout = k.text === 'message'
              this.expect(':', `the connection's data needs its type: \`${pn.text}: ${inout ? 'inout ' : ''}T\` (T is what open returns)`)
              const io = this.tok.kind === 'ident' && this.tok.text === 'inout' && (this.peek().kind === 'ident' || this.is('(', this.peek()))
              if (io) this.p++
              if (io !== inout) this.fail(inout ? `message changes the connection's data in place: \`${pn.text}: inout T\`` : `close sees the data last and cannot change it: \`${pn.text}: T\` (no inout)`, this.toks[this.p - 1])
              const type = this.type()
              params.push({ name: pn.text, type, inout, span: { s: pn.s, e: type.span.e } })
            } else this.fail(`${k.text} takes ${k.text === 'open' ? 'one parameter, the connection: `open(c)`' : `${want.map((w) => w[0]).join(', ')} and, when open returns the connection's data, that data`}`, pn)
            if (!this.eat(',')) break
          }
          this.expect(')')
          const ret = this.eat(':') ? this.type() : undefined
          if (ret && k.text !== 'open') this.fail(`${k.text} returns nothing; only open returns a value (the connection's data)`, ret.span)
          let body: Expr
          if (this.eat('=>')) body = this.expr()
          else if (this.is('{')) body = this.block()
          else this.fail(`expected '=>' or '{' to start ${k.text}`)
          fns[k.text] = {
            k: 'fn', name: `__ws${index}_${k.text}`, typeParams: [], tool: false, guarded: false, arrow: false, ret, body,
            params, prelude: this.prelude, span: ks,
          }
          if (k.text === 'open' && ret) decl.data = ret
        } else this.fail(`'${k.text}' is not a ws handler (open, message, close) or option (maxMessage, maxBuffered, onSlow, idle)`, k)
        while (this.eat(';')) {}
      }
    })
    const end = this.expect('}')
    if (!fns.message) this.fail(`ws "${p.path}" needs a message handler: \`message(c, m) { ... }\``, { s: key.s, e: end.e })
    for (const h of ['message', 'close'] as const) {
      const f = fns[h]
      if (!f) continue
      const d = f.params[POSITIONAL[h].length]
      if (d && !decl.data) this.fail(`${h} takes the connection's data, but open does not return any: write \`open(c): ${typeText(d.type)} => ...\``, d.span)
      if (d && decl.data && typeText(d.type) !== typeText(decl.data)) this.fail(`the connection's data is a ${typeText(decl.data)} (what open returns), not ${typeText(d.type)}`, d.type.span)
    }
    Object.assign(decl, { open: fns.open, message: fns.message, close: fns.close })
    return decl
  }

  agentBody(voice = false): AgentBody {
    const start = this.expect('{', 'to start the agent body')
    const body: AgentBody = { tools: [], handlers: [], span: { s: start.s, e: start.e } }
    this.open(() => {
      while (!this.is('}')) {
        const key = this.ident('an agent field (model, system, tools, maxTurns, tokenBudget, code) or `on`')
        if (key.text === 'on') {
          const event = this.ident('an event name (text, toolCall, toolResult)')
          const params: { name: string; span: Span }[] = []
          if (this.eat('(')) {
            while (!this.is(')')) {
              const pn = this.ident('a parameter name')
              params.push({ name: pn.text, span: pn })
              if (!this.eat(',')) break
            }
            this.expect(')')
          }
          let hb: Expr
          if (this.eat('=>')) hb = this.expr()
          else hb = this.block()
          body.handlers.push({ event: event.text, params, body: hb, span: { s: key.s, e: event.e } })
        } else {
          this.expect(':')
          if (key.text === 'model') body.model = this.expr()
          else if (key.text === 'system') body.system = this.expr()
          else if (key.text === 'maxTurns') body.maxTurns = this.expr()
          else if (key.text === 'tokenBudget' || key.text === OLD_BUDGET) {
            body.budgetKey = { s: key.s, e: key.e }
            body.tokenBudget = this.expr()
          }
          else if (key.text === 'code') body.code = this.expr()
          else if (voice && key.text === 'voice') body.voice = this.expr()
          else if (voice && key.text === 'restartAfter') body.restartAfter = this.expr()
          // a voice agent takes one request option, effort: (the realtime models' reasoning effort)
          else if (AGENT_OPTS.includes(key.text) && (!voice || key.text === 'effort')) (body.opts ??= []).push({ key: key.text, span: { s: key.s, e: key.e }, value: this.optValue() })
          else if (key.text === 'tools') {
            this.expect('[')
            while (!this.is(']')) {
              const t = this.ident('a tool fn or agent name')
              let name = t.text
              let end = t.e
              // tools: [files.read] names a tool fn of a module or package imported as `files`; tools: [arm.tool()]
              // would hand the agent a copy of the robot, so a call there is refused
              if (this.eat('.')) {
                const m = this.fieldName('a tool fn or agent name')
                if (this.is('(') || m.kind === 'kw') this.fail(`tools name fns or agents; '${t.text}.…' would hand the agent a copy of a value (Tin values are copies), so a robot's tool could not move the program's robot or pass its safety gate`, t, ['let the agent drive the robot instead: arm.drive(Driver, goal, turns) — each turn it sees the joints and the cameras (arm.look) and answers one command the gate checks'])
                name = `${t.text}.${m.text}`
                end = m.e
              }
              body.tools.push({ name, span: { s: t.s, e: end } })
              if (!this.eat(',')) break
            }
            this.expect(']')
          } else if (voice) this.fail(`unknown voice agent field '${key.text}' (expected model, system, voice, tools, restartAfter, effort, or an \`on\` handler)`, key)
          else this.fail(`unknown agent field '${key.text}' (expected model, system, tools, maxTurns, tokenBudget, code, an option such as thinking, effort, stop, toolChoice, cache, headers or body, or an \`on\` handler)`, key)
        }
        if (!this.eat(',') && !this.eat(';') && !this.tok.nl && !this.is('}')) {
          const prev = this.toks[this.p - 1]
          throw new TinError("expected ',' or a new line between agent fields", { s: this.tok.s, e: this.tok.e }, [], { span: { s: prev.e, e: prev.e }, text: ',', label: "add ','" })
        }
      }
    })
    this.expect('}')
    return body
  }

  // ── types ──────────────────────────────────────────────────────────────
  /** \`(A, B)\` alone, without reading a following \`=>\` as a function type. */
  /** An agent option's value: `{ key: value, ... }` (keys are names or plain strings, values nest) or an expression. */
  optValue(): OptValue {
    if (!this.is('{')) return { k: 'expr', e: this.expr() }
    const start = this.expect('{')
    const entries: AgentOpt[] = []
    this.open(() => {
      while (!this.is('}')) {
        const t = this.tok
        let key: string
        if (t.kind === 'str') {
          if (t.parts!.length !== 1 || typeof t.parts![0] !== 'string') this.fail('an option key cannot contain {interpolation}', t)
          key = t.parts![0] as string
          this.p++
        } else key = this.fieldName('an option key (a name or a plain string)').text
        this.expect(':')
        entries.push({ key, span: { s: t.s, e: t.e }, value: this.optValue() })
        if (!this.eat(',') && !this.tok.nl && !this.is('}')) this.fail("expected ',' or a new line between option entries")
      }
    })
    const end = this.expect('}')
    return { k: 'obj', entries, span: { s: start.s, e: end.e } }
  }

  tupleType(): TypeExpr {
    const start = this.tok
    this.expect('(')
    const items: TypeExpr[] = []
    while (!this.is(')')) {
      items.push(this.type())
      if (!this.eat(',')) break
    }
    this.expect(')')
    const t: TypeExpr = items.length === 1 ? items[0] : { k: 'name', name: '()', args: items, span: this.span(start) }
    return t
  }

  type(): TypeExpr {
    const start = this.tok
    let t: TypeExpr
    if (this.eat('(')) {
      // function type: (int, string) => bool   — parameter names are allowed and ignored
      const params: TypeExpr[] = []
      while (!this.is(')')) {
        if (this.tok.kind === 'ident' && this.is(':', this.peek())) this.p += 2
        params.push(this.type())
        if (!this.eat(',')) break
      }
      this.expect(')')
      this.arrowHabit()
      if (!this.is('=>') && params.length >= 2) {
        // (int, string): a tuple type
        t = { k: 'name', name: '()', args: params, span: this.span(start) }
      } else if (!this.is('=>') && params.length === 1) {
        // (T): parentheses group a type, as in (() => string)[]
        t = params[0]
      } else {
        this.expect('=>', 'in function type')
        const ret = this.type()
        t = { k: 'fn', params, ret, span: this.span(start) }
      }
    } else {
      // `agent` is the keyword that declares one; the type of an agent value is `Agent`
      if (this.tok.kind === 'kw' && this.tok.text === 'agent') {
        throw new TinError("expected a type, found 'agent'", { s: this.tok.s, e: this.tok.e }, ['the type of an agent value is `Agent`'], {
          span: { s: this.tok.s, e: this.tok.e },
          text: 'Agent',
          label: 'use Agent',
        })
      }
      // fn(string) -> int (Rust): Tin writes (string) => int
      if (this.is('fn') && this.is('(', this.peek())) {
        const fnTok = this.tok
        this.p += 2
        const ps: TypeExpr[] = []
        while (!this.is(')')) {
          if (this.tok.kind === 'ident' && this.is(':', this.peek())) this.p += 2
          ps.push(this.type())
          if (!this.eat(',')) break
        }
        const close = this.expect(')')
        const arrow = (this.is('-') && this.is('>', this.peek()) && this.peek().s === this.tok.e) ? 2 : this.is('=>') || this.is(':') ? 1 : 0
        let ret: TypeExpr | undefined
        if (arrow) {
          this.p += arrow
          try {
            ret = this.type()
          } catch (err) {
            if (!(err instanceof TinError)) throw err
          }
        }
        const pieces = ps.map((x) => source.slice(x.span.s, x.span.e)).join(', ')
        const text = `(${pieces}) => ${ret ? source.slice(ret.span.s, ret.span.e) : 'void'}`
        const fix = source && (ret || !arrow) ? { span: { s: fnTok.s, e: ret ? ret.span.e : close.e }, text, label: `use ${text}` } : undefined
        throw new TinError(`Tin writes a function type as \`${text}\`, not with \`fn\``, { s: fnTok.s, e: close.e }, [], fix)
      }
      // [int] (Swift, Haskell, Python's list[int]): Tin writes int[]
      if (this.is('[')) {
        const open = this.tok
        this.p++
        const inner = this.type()
        if (this.is(']') && source) {
          const close = this.tok
          const text = source.slice(inner.span.s, inner.span.e)
          const elem = inner.k === 'fn' ? `(${text})` : text
          throw new TinError(`Tin writes an array type as \`${elem}[]\`, not \`[${text}]\``, { s: open.s, e: close.e }, [], { span: { s: open.s, e: close.e }, text: `${elem}[]`, label: `use ${elem}[]` })
        }
        throw new TinError('Tin writes an array type as `int[]`, not `[int]`', open)
      }
      const name = this.ident('a type')
      let typeName = name.text
      // kin.Pose: a type from a module imported with \`as kin\`
      if (!isUpper(name.text) && this.is('.') && this.peek().kind === 'ident' && isUpper(this.peek().text)) {
        this.p++
        typeName += '.' + this.ident('a type').text
      }
      const args: TypeExpr[] = []
      if (this.eat('<')) {
        do args.push(this.type())
        while (this.eat(','))
        this.expect('>')
      }
      t = { k: 'name', name: typeName, args, span: this.span(start) }
    }
    while (this.is('[') && this.is(']', this.peek()) && !this.tok.nl) {
      this.p += 2
      t = { k: 'array', elem: t, span: this.span(start) }
    }
    return t
  }

  // ── statements ─────────────────────────────────────────────────────────
  block(): Expr {
    const start = this.expect('{')
    const stmts: Stmt[] = []
    this.open(() => {
      while (!this.is('}')) {
        if (this.tok.kind === 'eof') this.fail("missing '}' to close this block", start)
        stmts.push(this.stmt())
        while (this.eat(';')) {}
      }
    })
    this.expect('}')
    return { k: 'block', stmts, span: this.span(start) }
  }

  stmt(): Stmt {
    const start = this.tok
    const first = this.p
    // `const n = 1` (JS, Swift's let): a constant in Tin is `let`
    if (start.kind === 'ident' && start.text === 'const' && this.peek().kind === 'ident' && (this.is('=', this.peek(2)) || this.is(':', this.peek(2)))) {
      throw new TinError('Tin writes a constant as `let`', start, [], { span: { s: start.s, e: start.e }, text: 'let', label: 'use let' })
    }
    if (this.is('let') || this.is('var')) {
      const mutable = this.tok.text === 'var'
      this.p++
      // \`let mut x\` (Rust): Tin's changeable variable is \`var x\`
      if (this.tok.kind === 'ident' && this.tok.text === 'mut' && this.peek().kind === 'ident') {
        const mut = this.tok
        throw new TinError("Tin writes a variable that can change as `var`, not `let mut`", { s: start.s, e: mut.e }, [], { span: { s: start.s, e: mut.e }, text: 'var', label: 'use var' })
      }
      if (this.is('(')) {
        // let (a, b) = pair
        this.p++
        const names: string[] = []
        while (!this.is(')')) {
          names.push(this.ident('a name to bind').text)
          if (!this.eat(',')) break
        }
        this.expect(')')
        if (names.length < 2) this.fail('destructuring needs at least two names: `let (a, b) = pair`')
        this.expect('=', 'after the names')
        const value = this.expr()
        this.endOfStatement(first)
        return { k: 'let', name: '_', names, mutable, value, span: { s: start.s, e: value.span.e } }
      }
      const name = this.ident('a variable name')
      let type: TypeExpr | undefined
      if (this.eat(':')) type = this.type()
      this.expect('=', `(variables must be initialised: \`${mutable ? 'var' : 'let'} ${name.text} = ...\`)`)
      const value = this.expr()
      this.endOfStatement(first)
      return { k: 'let', name: name.text, mutable, type, value, span: { s: start.s, e: name.e } }
    }
    if (this.is('fn')) this.fail('functions are declared at the top level; use a lambda here: `let f = (x: int) => x + 1`')
    let e = this.expr()
    const op = this.tok
    if (this.is('=') || this.is('+=') || this.is('-=') || this.is('*=') || this.is('/=')) {
      this.p++
      let value = this.expr()
      if (op.text !== '=') value = { k: 'binary', op: op.text[0], l: e, r: value, span: this.span(start) }
      e = { k: 'assign', target: e, value, span: this.span(start) }
    }
    this.endOfStatement(first)
    return { k: 'expr', e, span: this.span(start) }
  }

  /** At `(a, b, …) in`: a loop over tuples that names their parts. */
  forPattern(): boolean {
    if (!this.is('(')) return false
    let i = 1
    let n = 0
    while (this.peek(i).kind === 'ident') {
      n++
      i++
      if (this.peek(i).text !== ',') break
      i++
    }
    return n >= 2 && this.peek(i).text === ')' && this.peek(i + 1).text === 'in'
  }

  /** The names of \`(a, b, …)\` (forPattern said they are there). */
  forNames(): { names: string[]; span: Span } {
    const open = this.tok
    this.p++
    const names: string[] = []
    while (!this.is(')')) {
      names.push(this.ident('a name to bind').text)
      if (!this.eat(',')) break
    }
    const close = this.tok
    this.expect(')')
    return { names, span: { s: open.s, e: close.e } }
  }

  /** `{"a": 1, "b": 2}`, the JS/Python habit: say how Tin writes a map, with a fix that does it. */
  mapLiteral(): never {
    const start = this.tok
    this.p++
    const pairs: string[] = []
    this.open(() => {
      while (!this.is('}')) {
        const k = this.expr()
        this.expect(':')
        const v = this.expr()
        pairs.push(`(${source.slice(k.span.s, k.span.e)}, ${source.slice(v.span.s, v.span.e)})`)
        if (!this.eat(',')) break
      }
    })
    const end = this.expect('}')
    const fix = source ? { span: { s: start.s, e: end.e }, text: `mapOf([${pairs.join(', ')}])`, label: 'use mapOf' } : undefined
    throw new TinError('Tin has no { key: value } literal', { s: start.s, e: end.e }, ['build a Map from pairs: mapOf([("a", 1), ("b", 2)]); a block is { ... }'], fix)
  }

  /** At the first argument of a builtin written without parentheses: the fix wraps the rest of the line, when it reads
   *  as the arguments. A habit inside it (`a and b`) is reported first, with its own fix. */
  bareCall(): never {
    const name = this.toks[this.p - 1]
    const from = this.tok
    const msg = `\`${name.text}\` is a function: write ${name.text}(...)`
    const at = { s: name.s, e: from.e }
    const saved = this.p
    try {
      do this.expr()
      while (this.eat(','))
    } catch (e) {
      if (!(e instanceof TinError)) throw e
      this.p = saved
      throw e.fix ? e : new TinError(msg, at)
    }
    const next = this.tok
    const ended = next.nl || this.is(';') || this.is('}') || next.kind === 'eof'
    const end = this.toks[this.p - 1].e
    this.p = saved
    if (!ended) throw new TinError(msg, at)
    const args = source.slice(from.s, end)
    throw new TinError(msg, { s: name.s, e: end }, [], { span: { s: name.e, e: end }, text: `(${args})`, label: `write ${name.text}(...)` })
  }

  /** Is what was read since `first` a statement on its own: a let, an assignment, a break, or one that ends in a call or
   *  a block? A bare name or path is not (`print msg`), and neither is a return (nothing after it would run). */
  wholeStatement(first: number): boolean {
    const head = this.toks[first]
    if (this.is('return', head)) return false
    if (['let', 'var', 'break', 'continue'].some((k) => this.is(k, head))) return true
    const last = this.toks[this.p - 1]
    if (this.is(')', last) || this.is('}', last)) return true
    return this.toks.slice(first, this.p).some((t) => ['=', '+=', '-=', '*=', '/='].some((k) => this.is(k, t)))
  }

  /** Does what starts here do something: a keyword that begins a statement, a call, an assignment or a method call? */
  startsEffect(): boolean {
    const t = this.tok
    if (t.kind === 'kw') return STATEMENT_WORDS.includes(t.text) || t.text === 'await' || t.text === 'spawn'
    if (t.kind !== 'ident') return false
    if (t.text === 'loop' || t.text === 'approve') return true
    let i = 1
    while (this.is('.', this.peek(i)) && this.peek(i + 1).kind === 'ident') i += 2
    const n = this.peek(i)
    if (this.is('(', n)) return n.s === this.peek(i - 1).e
    return ['=', '+=', '-=', '*=', '/='].some((k) => this.is(k, n))
  }

  /** `name := value` (Go, Python). `let name =` when nothing here has the name yet, `name =` when this block declares it
   *  (Go refuses that, so it can only mean assignment); with the name from further out it could mean either: no fix. */
  walrus(first: number, span: Span): never {
    const msg = 'Tin assigns with =, not :='
    const notes = ['declare with `let x = ...` or `var x = ...`; change a var with `x = ...`']
    const name = this.toks[this.p - 1]
    const none = () => new TinError(msg, span, notes)
    if (this.p !== first + 1 || name.kind !== 'ident') throw none()
    let depth = 0
    let outer = false
    for (let i = first - 1; i >= 0; i--) {
      const t = this.toks[i]
      if (this.is('}', t)) depth++
      else if (this.is('{', t)) {
        if (depth === 0) outer = true
        else depth--
      } else if (depth === 0 && t.kind === 'ident' && t.text === name.text && i > 0) {
        const before = this.toks[i - 1]
        if (this.is('let', before) || this.is('var', before)) {
          if (outer) throw none()
          throw new TinError(msg, span, notes, { span, text: '=', label: 'use =' })
        }
        // a parameter or a loop variable of this name
        if (this.is('for', before) || ((this.is('(', before) || this.is(',', before)) && this.toks[i + 1] && this.is(':', this.toks[i + 1]))) throw none()
      }
    }
    throw new TinError(msg, span, notes, { span: { s: name.s, e: span.e }, text: `let ${name.text} =`, label: 'declare it with let' })
  }

  /** A statement ends at a new line, a `;` or the end of its block. \`first\`: the token it started at. */
  endOfStatement(first: number): void {
    const next = this.tok
    // `assert x == 1`, `print msg` (Python, Ruby, shell): a call written without its parentheses
    const only = this.p === first + 1 ? this.toks[first] : undefined
    if (!next.nl && only && source && only.kind === 'ident' && BUILTIN_CALLS.includes(only.text) && startsArgument(next)) this.bareCall()
    if (!next.nl && next.kind === 'ident' && (next.text === 'and' || next.text === 'or')) {
      const op = next.text === 'and' ? '&&' : '||'
      throw new TinError(`Tin writes '${next.text}' as ${op}`, { s: next.s, e: next.e }, [], { span: { s: next.s, e: next.e }, text: op, label: `use ${op}` })
    }
    if (!next.nl && !this.is(';') && !this.is('}') && next.kind !== 'eof') {
      const after = this.peek()
      const glued = (a: Token, b: Token) => a.e === b.s
      // x := 1 (Go)
      if (next.text === ':' && after.text === '=' && glued(next, after)) {
        this.walrus(first, { s: next.s, e: after.e })
      }
      // new P { ... } (JavaScript, Java): Tin builds a value with the type name alone
      const before = this.toks[this.p - 1]
      if (before && before.kind === 'ident' && before.text === 'new' && next.kind === 'ident' && /^[A-Z]/.test(next.text)) {
        throw new TinError(`Tin has no \`new\`: build a value with \`${next.text} { ... }\``, { s: before.s, e: next.e }, [], { span: { s: before.s, e: next.s }, text: '', label: 'drop new' })
      }
      // { name: "Ada" } where a value goes (a JS object literal): that `{` opened a block
      if (next.text === ':' && this.p >= 2 && this.toks[this.p - 1].kind === 'ident' && this.toks[this.p - 2].text === '{') {
        throw new TinError('a record value starts with its type name: `Point { x: 1, y: 2 }`', next, ['a `{` with no type name before it opens a block; declare the type with `type Point = { x: int, y: int }`'])
      }
      // } elif c { (Python), } elsif c { (Ruby, Perl)
      if (next.kind === 'ident' && (next.text === 'elif' || next.text === 'elsif')) {
        throw new TinError(`Tin writes ${next.text} as \`else if\``, next, [], { span: { s: next.s, e: next.e }, text: 'else if', label: 'use else if' })
      }
      // a if c else b (Python's conditional expression)
      if (next.text === 'if' && this.toks.slice(this.p, this.p + 30).some((t, i) => t.text === 'else' && !this.toks.slice(this.p, this.p + i).some((u) => u.text === '{' || u.nl))) {
        throw new TinError('a conditional value is written `if c { a } else { b }`', next, ['Tin has no `a if c else b`'])
      }
      // two statements on one line: \`print(a) print(b)\`
      const prev = this.toks[Math.max(this.p - 1, 0)]
      // a `;` only between two whole statements: after a bare name it would leave a statement that does nothing
      const fix = this.wholeStatement(first) && this.startsEffect() && endsValue(prev) ? { span: { s: prev.e, e: prev.e }, text: ';', label: "add ';'" } : undefined
      const notes = !fix && this.p === first + 1 && prev.kind === 'ident' && next.kind !== 'op' ? [`to call \`${prev.text}\`, write \`${prev.text}(...)\``] : []
      throw new TinError(`unexpected '${next.text}' — expected a new line or ';' after this statement`, { s: next.s, e: next.e }, notes, fix)
    }
  }

  /**
   * The source of the operand before the operator at this.tok, from `start`: whole, or (`bare`) without the parentheses
   * that make it the operand when it is a single parenthesised expression (`(a + b) as int` → `a + b`).
   */
  operandText(left: Expr, start: Token, grown: boolean, bare: boolean): string {
    const end = this.toks[this.p - 1].e
    if (start.text === '(' && !grown) return bare ? source.slice(left.span.s, left.span.e) : source.slice(start.s, end)
    const text = source.slice(start.s, end)
    return !bare && (left.k === 'binary' || left.k === 'unary') ? `(${text})` : text
  }
  /** At `as` after `left`: Tin's conversions are calls (`int(x)`), with a fix that writes one. */
  asHabit(left: Expr, start: Token, grown: boolean): never {
    const op = this.tok, ty = this.peek()
    const conv = AS_CONVERT[ty.text]
    const fix = conv && source ? { span: { s: start.s, e: ty.e }, text: `${conv}(${this.operandText(left, start, grown, true)})`, label: `use ${conv}(...)` } : undefined
    throw new TinError(`Tin has no \`as\`: convert by calling the type, \`${conv ?? 'int'}(x)\``, { s: op.s, e: ty.e }, ['int(x) rounds a float toward zero and panics when it does not fit; float(x), i64(x), str(x) and char(n) convert the same way'], fix)
  }
  /** At `%=`, `&=`, `|=` or `^=` after `left`: written out, `x = x % n`, by the fix. */
  compoundHabit(left: Expr, start: Token, grown: boolean): never {
    const op = this.tok, eq = this.peek()
    let fix: TinError['fix']
    if (source) {
      const l = this.operandText(left, start, grown, true)
      this.p += 2
      try {
        const right = this.expr()
        const r = source.slice(right.span.s, right.span.e)
        fix = { span: { s: start.s, e: this.toks[this.p - 1].e }, text: `${l} = ${l} ${op.text} ${right.k === 'binary' ? `(${r})` : r}`, label: `use = with ${op.text}` }
      } catch (err) {
        if (!(err instanceof TinError)) throw err
      }
    }
    throw new TinError(`Tin has no \`${op.text}=\`: write \`x = x ${op.text} n\``, { s: op.s, e: eq.e }, ['the compound assignments are +=, -=, *= and /='], fix)
  }
  /** At `<<`, `>>` or `>>>` after `left`: Tin shifts with methods, with a fix that calls one. */
  shiftHabit(left: Expr, start: Token, grown: boolean): never {
    const op = this.tok
    const three = op.text === '>' && this.is('>', this.peek(2)) && this.peek(2).s === this.peek().e
    const m = op.text === '<' ? 'shl' : three ? 'ushr' : 'shr'
    const end = three ? this.peek(2) : this.peek()
    const msg = `Tin has no \`${op.text.repeat(three ? 3 : 2)}\`: shift with a method, \`x.${m}(n)\``
    const notes = ['x.shl(n), x.shr(n) (keeps the sign) and x.ushr(n) (fills with zeros), on int and i64']
    let fix: TinError['fix']
    // no fix where C and Tin group the operand differently (Tin's & | ^ bind tighter than a comparison, C's looser)
    const clear = left.k !== 'binary' || ['+', '-', '*', '/', '%'].includes(left.op)
    if (source && clear) {
      const l = this.operandText(left, start, grown, false)
      this.p += three ? 3 : 2
      try {
        // the shift amount as C reads it: + and * bind tighter than a shift (`x << n + 1` is x << (n + 1))
        const right = this.binary(BINARY['+'])
        fix = { span: { s: start.s, e: this.toks[this.p - 1].e }, text: `${l}.${m}(${source.slice(right.span.s, right.span.e)})`, label: `use .${m}(...)` }
      } catch (err) {
        if (!(err instanceof TinError)) throw err
      }
    }
    throw new TinError(msg, { s: op.s, e: end.e }, notes, fix)
  }
  /** `if let Some(y) = o { ... } else { ... }` (Rust, Swift): Tin takes a value apart with `match`; the fix writes it. */
  ifLetHabit(start: Token): never {
    const letTok = this.tok
    let fix: TinError['fix']
    if (source) {
      this.p++
      try {
        const pat = this.pattern()
        this.expect('=')
        const subject = this.head()
        const then = this.block()
        let els = '{}'
        let fine = true
        if (this.eat('else')) {
          if (this.is('if')) fine = false
          else {
            const b = this.block()
            els = source.slice(b.span.s, b.span.e)
          }
        }
        const end = this.toks[this.p - 1].e
        const text = (x: { span: Span }) => source.slice(x.span.s, x.span.e)
        if (fine) fix = { span: { s: start.s, e: end }, text: `match ${text(subject)} { ${text(pat)} => ${text(then)}, _ => ${els} }`, label: 'use match' }
      } catch (err) {
        if (!(err instanceof TinError)) throw err
      }
    }
    throw new TinError('Tin has no `if let`: take the value apart with `match`', { s: start.s, e: letTok.e }, ['`match o { Some(y) => ..., _ => ... }`; for a default, `o.or(fallback)`'], fix)
  }

  // ── expressions ────────────────────────────────────────────────────────
  expr(): Expr {
    return this.binary(1)
  }

  binary(minPrec: number): Expr {
    // where the left operand starts in the source, and whether it is still the first operand (for the habits' fixes:
    // a parenthesised operand is one node without its parentheses)
    const leftStart = this.tok
    let grown = false
    let left = this.unary()
    for (;;) {
      const op = this.tok
      if (op.kind === 'ident' && !op.nl && (op.text === 'and' || op.text === 'or')) {
        const sym = op.text === 'and' ? '&&' : '||'
        throw new TinError(`Tin writes '${op.text}' as ${sym}`, { s: op.s, e: op.e }, [], { span: { s: op.s, e: op.e }, text: sym, label: `use ${sym}` })
      }
      // x as int (Rust, TypeScript, Swift, Kotlin): Tin converts by calling the type
      if (op.kind === 'ident' && op.text === 'as' && !op.nl && this.peek().kind === 'ident' && !this.peek().nl) this.asHabit(left, leftStart, grown)
      if (op.kind !== 'op') break
      // x %= n, x &= m, x |= m, x ^= m (C, JS, Python): Tin's compound assignments are += -= *= /=
      if (['%', '&', '|', '^'].includes(op.text) && this.peek().text === '=' && this.peek().s === op.e) this.compoundHabit(left, leftStart, grown)
      // x << n, x >> n, x >>> n (C, JS, Rust): Tin shifts with methods
      // (as C reads it: tighter than a comparison, looser than + and *, so it is taken where `|` would be)
      if ((op.text === '<' || op.text === '>') && this.peek().text === op.text && this.peek().s === op.e && minPrec <= BINARY['|']) this.shiftHabit(left, leftStart, grown)
      const prec = BINARY[op.text]
      if (prec === undefined || prec < minPrec) break
      // a leading '-' on a new line starts a new statement, not a subtraction
      if (op.text === '-' && op.nl) break
      // x++ / x-- (C, JS): the doubled operator ends the line
      const twin = this.peek()
      if ((op.text === '+' || op.text === '-') && twin.text === op.text && twin.s === op.e && (this.peek(2).nl || [';', '}', ')', '<end>'].includes(this.peek(2).text))) {
        throw new TinError(`Tin has no ${op.text}${op.text}; write x ${op.text}= 1`, { s: op.s, e: twin.e }, [], { span: { s: op.s, e: twin.e }, text: ` ${op.text}= 1`, label: `use ${op.text}= 1` })
      }
      this.p++
      const right = this.binary(prec + 1)
      const span = { s: left.span.s, e: right.span.e }
      if (op.text === '|>') {
        // a |> f(b)  ==>  f(a, b)        a |> f  ==>  f(a)
        if (right.k === 'call') left = { k: 'call', callee: right.callee, args: [left, ...right.args], span }
        else left = { k: 'call', callee: right, args: [left], span }
      } else left = { k: 'binary', op: op.text, l: left, r: right, span }
      grown = true
    }
    return left
  }

  unary(): Expr {
    const start = this.tok
    // the smallest int and the smallest i64 have no positive counterpart, so `-2147483648` and
    // `-9223372036854775808` are one literal each
    const next = this.peek()
    if (this.is('-') && next.kind === 'int' && !['.', '(', '['].includes(this.peek(2).text)) {
      if (next.value === 2147483648) {
        this.p += 2
        return { k: 'int', v: -2147483648, span: this.span(start) }
      }
      if (/^[0-9_]+$/.test(next.text) && BigInt(next.text.replace(/_/g, '')) === 9223372036854775808n) {
        this.p += 2
        return { k: 'int', v: -9223372036854775808, text: '-9223372036854775808', span: this.span(start) }
      }
    }
    if (this.is('&')) {
      this.p++
      const e = this.unary()
      return { k: 'ref', e, span: this.span(start) }
    }
    if (this.is('-') || this.is('!')) {
      this.p++
      const e = this.unary()
      return { k: 'unary', op: start.text, e, span: this.span(start) }
    }
    if (this.eat('await')) {
      const e = this.unary()
      return { k: 'await', e, span: this.span(start) }
    }
    if (this.eat('spawn')) {
      const call = this.unary()
      if (call.k !== 'call') this.fail('`spawn` takes a call: `spawn work(x)`', call.span)
      return { k: 'spawn', call, span: this.span(start) }
    }
    return this.postfix()
  }

  postfix(): Expr {
    let e = this.primary()
    for (;;) {
      const t = this.tok
      if (this.is('(') && !t.nl) {
        this.p++
        const args = this.open(() => this.callArgs())
        // telemetry: `span("name") { ... }` is `span("name", () => { ... })` (a block on the same line;
        // never in a condition, where `{` starts the if/while body)
        if (e.k === 'ident' && e.name === 'span' && this.is('{') && !this.tok.nl && !this.noStruct) {
          const body = this.block()
          args.push({ k: 'lambda', params: [], body, span: body.span })
        }
        e = { k: 'call', callee: e, args, span: this.span(e.span) }
      } else if (this.is('[') && !t.nl) {
        this.p++
        const idx = this.open(() => this.expr())
        this.expect(']')
        e = { k: 'index', obj: e, idx, span: this.span(e.span) }
      } else if (this.is('.')) {
        this.p++
        // pair.0, pair.1: tuple fields
        if (this.tok.kind === 'int') {
          const n = this.toks[this.p++]
          e = { k: 'field', obj: e, name: String(n.value), span: this.span(e.span) }
          continue
        }
        if (this.tok.kind === 'float') this.fail('write (t.0).1 for a field of a field: `t.0.1` reads as the number 0.1')
        const name = this.fieldName('a field or method name')
        e = { k: 'field', obj: e, name: name.text, span: this.span(e.span) }
        // `A.with { effort: low }`: options for A's next question, the same as `A.with(agent { effort: low })`
        if (name.text === 'with' && this.is('{') && !this.tok.nl && !this.noStruct) {
          const brace = this.tok
          const body = this.agentBody()
          e = { k: 'call', callee: e, args: [{ k: 'agent', body, span: this.span(brace) }], span: this.span(e.span) }
        }
      } else if (this.is('?') && !t.nl) {
        this.tryHabit(e)
        this.p++
        e = { k: 'try', e, span: this.span(e.span) }
      } else break
    }
    return e
  }

  /** At the `?` after e: `o ?? x` / `o ?: x` (Swift, JS, C#, Kotlin) and `c ? a : b` say Tin's spelling. Returns otherwise. */
  tryHabit(e: Expr): void {
    const q = this.tok, nx = this.peek(), after = this.peek(2)
    const isValue = (t: Token) => (t.kind !== 'op' && t.kind !== 'kw' && t.kind !== 'eof') || this.is('true', t) || this.is('false', t)
    // `o?? + 1` and `o??[0]` are two `?` on an Option<Option<T>>: the habit is a value after `??` (or `[]`, `!x`),
    // or `o ?? [1]` / `o ?? (a)` / `o ?? -1` with a space before the `??`
    const spaced = q.s > this.toks[this.p - 1].e
    const coalesce = this.is('?', nx) && !after.nl && (isValue(after) || this.is('!', after) || (this.is('[', after) && this.is(']', this.peek(3))) ||
      (spaced && (this.is('[', after) || this.is('(', after) || this.is('-', after))))
    if ((coalesce || this.is(':', nx)) && nx.s === q.e) {
      const op = `?${nx.text}`
      const msg = `Tin has no \`${op}\`: the fallback for an Option is \`o.or(x)\``
      let fix: TinError['fix']
      if (source) {
        this.p += 2
        try {
          const rhs = this.unary()
          if (this.tok.nl || [')', ',', ']', '}', ';'].some((c) => this.is(c))) fix = { span: { s: e.span.e, e: rhs.span.e }, text: `.or(${source.slice(rhs.span.s, rhs.span.e)})`, label: 'use .or(...)' }
        } catch (err) {
          if (!(err instanceof TinError)) throw err
        }
      }
      throw new TinError(msg, { s: q.s, e: nx.e }, ['for a Result it is `r.or(x)` too; `?` alone returns the None or Err to the caller'], fix)
    }
    if (isValue(nx) && !nx.nl) this.fail('Tin has no `c ? a : b`: an if is an expression, `if c { a } else { b }`', q)
  }

  /** The items of an array literal, just after its `[` at t. `[x; n]` (Rust's n copies) says Tin's `filled(n, x)`, with a fix. */
  arrayItems(t: Token): Expr[] {
    if (this.is(']')) return this.list(']')
    const x = this.expr()
    if (this.is(';')) {
      const semi = this.tok
      this.p++
      let n: Expr | undefined
      try {
        n = this.expr()
      } catch (err) {
        if (!(err instanceof TinError)) throw err
      }
      const fix = n && source && this.is(']') ? { span: { s: t.s, e: this.tok.e }, text: `filled(${source.slice(n.span.s, n.span.e)}, ${source.slice(x.span.s, x.span.e)})`, label: 'use filled(n, x)' } : undefined
      throw new TinError('Tin writes n copies of a value as `filled(n, x)`, not `[x; n]`', semi, [], fix)
    }
    if (!this.eat(',')) {
      this.expect(']')
      return [x]
    }
    return [x, ...this.list(']')]
  }

  /** A call's arguments: values, each maybe named \`size: 3\` (the parameter it fills). */
  callArgs(): Expr[] {
    const items: Expr[] = []
    while (!this.is(')')) {
      const t = this.tok
      if (t.kind === 'ident' && this.is(':', this.peek())) {
        this.p += 2
        const value = this.expr()
        items.push({ k: 'labeled', name: t.text, value, span: { s: t.s, e: value.span.e } })
      } else items.push(this.expr())
      if (!this.eat(',')) break
    }
    this.expect(')')
    return items
  }

  list(close: string): Expr[] {
    const items: Expr[] = []
    while (!this.is(close)) {
      items.push(this.expr())
      if (!this.eat(',')) break
    }
    this.expect(close)
    return items
  }

  /** Is the `(` at the current position the start of a lambda's parameter list? */
  lambdaAhead(): boolean {
    let depth = 0
    for (let i = this.p; i < this.toks.length; i++) {
      const t = this.toks[i]
      if (t.kind === 'eof') return false
      if (this.is('(', t)) depth++
      else if (this.is(')', t)) {
        depth--
        if (depth === 0) return this.is('=>', this.toks[i + 1])
      }
    }
    return false
  }

  primary(): Expr {
    const t = this.tok
    switch (t.kind) {
      case 'int':
        // range is checked by the checker, which knows whether this is an int or an i64
        this.p++
        return { k: 'int', v: t.value!, span: t, text: t.text }
      case 'float':
        this.p++
        return { k: 'float', v: t.value!, span: t }
      case 'duration':
        this.p++
        return { k: 'duration', ms: t.value!, span: t }
      case 'frequency':
        this.p++
        return { k: 'frequency', hz: t.value!, span: t }
      case 'angle':
        this.p++
        return { k: 'angle', rad: t.value!, span: t }
      case 'char':
        this.p++
        return { k: 'char', v: t.value!, span: t }
      case 'str': {
        this.p++
        const parts = t.parts!.map((part) => {
          if (typeof part === 'string') return part
          const sub = new Parser(part, this.prelude)
          const e = sub.expr()
          if (sub.tok.kind !== 'eof') sub.fail(`unexpected '${sub.tok.text}' inside {interpolation}`)
          return e
        })
        if (!t.specs) return { k: 'str', parts, span: t }
        const specs = parts.map((_, i) => (t.specs![i] ? parseSpec(t.specs![i]!) : undefined))
        return { k: 'str', parts, specs, span: t }
      }
      case 'ident': {
        // `approve tool(args)` asks a person before calling a guarded tool
        // (`approve(x)` with no space is an ordinary call to a function named approve)
        const nx = this.peek()
        if (t.text === 'approve' && !nx.nl && (nx.kind === 'ident' || (this.is('(', nx) && nx.s > t.e))) {
          this.p++
          const call = this.postfix()
          // by name, or by a module's name for it: approve x402.pay(offer) (the checker checks it is a module)
          const named = call.k === 'call' && (call.callee.k === 'ident' || (call.callee.k === 'field' && call.callee.obj.k === 'ident'))
          if (!named) this.fail('`approve` takes a call to a guarded tool by name: `approve deleteFile(path)`', call.span)
          return { k: 'approve', call, span: this.span(t) }
        }
        // `loop { ... }` runs until a break or return
        if (t.text === 'loop' && this.is('{', this.peek()) && !this.peek().nl) {
          this.p++
          const body = this.block()
          return { k: 'while', cond: { k: 'bool', v: true, span: t }, body, span: this.span(t) }
        }
        // x => x + 1 (not in a match guard, where the `=>` is the arm's)
        if (this.is('=>', this.peek()) && !this.peek().nl && !this.noArrow) {
          this.p += 2
          const body = this.expr()
          return { k: 'lambda', params: [{ name: t.text, span: t }], body, span: this.span(t) }
        }
        this.p++
        let litName = t.text
        // kin.Pose { ... }: a struct from a module imported with \`as kin\`
        if (!isUpper(t.text) && this.is('.') && this.peek().kind === 'ident' && isUpper(this.peek().text) && !!this.toks[this.p + 2] && this.is('{', this.toks[this.p + 2]) && !this.toks[this.p + 2].nl && !this.noStruct) {
          litName = t.text + '.' + this.toks[this.p + 1].text
          this.p += 2
        }
        // for p in Point { x: 1 } { ... }: in a header the brace starts the body, so say how to write it
        if (this.noStruct && isUpper(litName.split('.').pop()!) && this.is('{') && !this.tok.nl && this.peek().kind === 'ident' && this.is(':', this.toks[this.p + 2])) {
          let depth = 0
          let q = this.p
          for (; q < this.toks.length; q++) {
            if (this.is('{', this.toks[q])) depth++
            else if (this.is('}', this.toks[q]) && --depth === 0) break
          }
          const end = this.toks[q]?.e ?? this.tok.e
          const text = source.slice(t.s, end)
          const fix = text && q < this.toks.length ? { span: { s: t.s, e: end }, text: `(${text})`, label: 'wrap the struct literal in parentheses' } : undefined
          throw new TinError('a struct literal in an `if`, `while`, `for` or `match` header needs parentheses', { s: t.s, e: end }, ['the `{` after a header starts the body: write `(' + litName + ' { ... })`, or bind it first with `let`'], fix)
        }
        if (isUpper(litName.split('.').pop()!) && this.is('{') && !this.tok.nl && !this.noStruct) {
          this.p++
          const fields: { name: string; value: Expr; span: Span }[] = []
          this.open(() => {
            while (!this.is('}')) {
              // P { ...p, x: 5 } (JS, Rust's ..p): a record has no spread
              if (this.is('..') || this.is('...')) this.fail('Tin has no spread in a record: copy the value and change what differs', this.tok, [`\`var q = p\` then \`q.x = 5\`; a function that returns ${litName} { ... } with every field reads well too`])
              const fname = this.fieldName('a field name')
              let value: Expr
              if (this.eat(':')) value = this.expr()
              else {
                this.noKeywordShorthand(fname)
                value = { k: 'ident', name: fname.text, span: fname } // shorthand { x, y }
              }
              fields.push({ name: fname.text, value, span: fname })
              if (!this.eat(',')) break
            }
          })
          this.expect('}')
          return { k: 'structLit', name: litName, fields, span: this.span(t) }
        }
        return { k: 'ident', name: t.text, span: t }
      }
      case 'eof':
        this.fail('unexpected end of file')
    }
    if (this.is('true') || this.is('false')) {
      this.p++
      return { k: 'bool', v: t.text === 'true', span: t }
    }
    if (this.is('(')) {
      if (this.lambdaAhead()) {
        this.p++
        const params: LambdaParam[] = []
        while (!this.is(')')) {
          const pn = this.ident('a parameter name')
          let type: TypeExpr | undefined
          if (this.eat(':')) type = this.type()
          params.push({ name: pn.text, type, span: pn })
          if (!this.eat(',')) break
        }
        this.expect(')')
        this.expect('=>')
        const body = this.expr()
        return { k: 'lambda', params, body, span: this.span(t) }
      }
      this.p++
      const e = this.open(() => {
        const first = this.expr()
        if (!this.is(',')) return first
        // (a, b, ...): a tuple
        const items = [first]
        while (this.eat(',') && !this.is(')')) items.push(this.expr())
        return { k: 'tuple', items, span: { s: t.s, e: this.tok.e } } as Expr
      })
      this.expect(')')
      return e
    }
    if (this.is('[')) {
      this.p++
      const items = this.open(() => this.arrayItems(t))
      return { k: 'array', items, span: this.span(t) }
    }
    if (this.is('{') && ['str', 'int', 'char'].includes(this.peek().kind) && this.is(':', this.toks[this.p + 2])) this.mapLiteral()
    if (this.is('{')) return this.block()
    if (this.is('if')) return this.ifExpr()
    if (this.is('match')) return this.matchExpr()
    if (this.eat('while')) {
      const cond = this.head()
      this.assignInCond('a while')
      const body = this.block()
      return { k: 'while', cond, body, span: this.span(t) }
    }
    if (this.eat('for')) {
      // `for x in xs`, or `for i, x in xs` with the index too
      let index: string | undefined
      // for (a, b) in pairs: a hidden loop variable, and `let (a, b) = it` first in the body
      let pat: { names: string[]; span: Span } | undefined
      if (this.forPattern()) pat = this.forNames()
      if (this.is('(') && !pat) {
        // for (let i = 0; i < n; i++) → for i in 0..n
        const head = source.slice(this.tok.s, source.indexOf(')', this.tok.s) + 1)
        const m = /^\(\s*(?:let|var|int)?\s*([A-Za-z_]\w*)\s*=\s*([^;]+?)\s*;\s*\1\s*<\s*([^;]+?)\s*;\s*(?:\1\s*\+\+|\+\+\s*\1|\1\s*\+=\s*1)\s*\)$/.exec(head)
        const fix = m ? { span: { s: this.tok.s, e: this.tok.s + head.length }, text: `${m[1]} in ${m[2]}..${m[3]}`, label: `use for ${m[1]} in ${m[2]}..${m[3]}` } : undefined
        throw new TinError("Tin's for has no parentheses: `for i in 0..n` or `for x in xs`", { s: this.tok.s, e: this.tok.s + Math.max(1, head.length) }, ['a range is from..to (to excluded); while covers other loops'], fix)
      }
      let name = pat ? { text: `(${pat.names.join(', ')})` } : this.ident('a loop variable')
      if (!pat && this.eat(',')) {
        index = name.text
        if (this.forPattern()) {
          pat = this.forNames()
          name = { text: `(${pat.names.join(', ')})` }
        } else name = this.ident('a loop variable after the index')
      }
      this.expect('in')
      const saved = this.noStruct
      this.noStruct = true
      const iter = this.binary(2)
      let end: Expr | undefined
      if (this.eat('..')) end = this.binary(2)
      this.noStruct = saved
      let body = this.block()
      if (index && end) this.fail('`for i, x in ...` takes an array; a range already is the index: `for i in 0..n`', iter.span)
      if (pat && body.k === 'block') {
        const it: Expr = { k: 'ident', name: name.text, span: pat.span }
        body = { k: 'block', stmts: [{ k: 'let', name: '_', names: pat.names, mutable: false, value: it, span: pat.span }, ...body.stmts], span: body.span }
      }
      return { k: 'for', name: name.text, index, iter, end, body, span: this.span(t) }
    }
    if (this.eat('return')) {
      let value: Expr | undefined
      if (!this.tok.nl && !this.is('}') && !this.is(';') && !this.is(',')) value = this.expr()
      return { k: 'return', value, span: this.span(t) }
    }
    if (this.eat('break')) return { k: 'break', span: t }
    if (this.eat('continue')) return { k: 'continue', span: t }
    if (this.eat('agent')) {
      const body = this.agentBody()
      return { k: 'agent', body, span: this.span(t) }
    }
    if (t.kind === 'op' && [')', ']', '}', ',', '=>', ';'].includes(t.text)) this.fail(`expected a value here, found '${t.text}'`)
    const prev = this.toks[this.p - 1]
    // a === b (JS): == already compares values
    if (t.text === '=' && prev && (prev.text === '==' || prev.text === '!=') && prev.e === t.s) {
      throw new TinError(`Tin writes ${prev.text}= as ${prev.text}: it compares values, never identity`, { s: prev.s, e: t.e }, [], { span: { s: prev.s, e: t.e }, text: prev.text, label: `use ${prev.text}` })
    }
    // a ** b (Python, JS)
    if (t.text === '*' && prev && prev.text === '*' && prev.e === t.s) this.fail('Tin has no ** operator: use pow(a, b) for floats', { s: prev.s, e: t.e })
    // fn(x) => ... as a value (JS function expression)
    if (t.text === 'fn') this.fail('a function value is a lambda: `(x: int) => x * 2`', t, ['`fn` declares a named function at the top level'])
    this.fail(`unexpected '${t.text}'`)
  }

  /** `if x = 2 {`: = assigns, == compares (Tin has no assignment inside a condition) */
  assignInCond(what: string): void {
    const t = this.tok
    if (!this.is('=', t)) return
    // against a literal it can only be a comparison; `while line = next()` may mean the assignment
    const i = this.peek().text === '-' ? 2 : 1
    const v = this.peek(i)
    const literal = ['int', 'float', 'str', 'char', 'duration', 'frequency', 'angle'].includes(v.kind) || ['true', 'false', 'None'].includes(v.text)
    const fix = literal && this.is('{', this.peek(i + 1)) ? { span: { s: t.s, e: t.e }, text: '==', label: 'use ==' } : undefined
    throw new TinError(`\`=\` assigns; ${what} condition compares with \`==\``, t, ['Tin has no assignment inside a condition: assign on the line before'], fix)
  }

  ifExpr(): Expr {
    const start = this.expect('if')
    if (this.is('let')) this.ifLetHabit(start)
    const cond = this.head()
    this.assignInCond('an if')
    if (!this.is('{')) this.fail("expected '{' after the if condition")
    const then = this.block()
    let els: Expr | undefined
    if (this.eat('else')) {
      // `else elif c` / `else elsif c`
      const t = this.tok
      if (t.kind === 'ident' && (t.text === 'elif' || t.text === 'elsif')) throw new TinError(`Tin writes ${t.text} as \`if\` after else: \`else if\``, t, [], { span: { s: t.s, e: t.e }, text: 'if', label: 'use if' })
      els = this.is('if') ? this.ifExpr() : this.block()
    }
    return { k: 'if', cond, then, else: els, span: this.span(start) }
  }

  matchExpr(): Expr {
    const start = this.expect('match')
    const subject = this.head()
    this.expect('{', 'after the match subject')
    const arms: { pat: Pattern; guard?: Expr; body: Expr }[] = []
    this.open(() => {
      while (!this.is('}')) {
        const pats = [this.pattern()]
        // `Red | Amber => ...`: an or-pattern is one arm per alternative, sharing the guard and body
        while (this.eat('|')) pats.push(this.pattern())
        if (pats.length > 1) {
          const names = (p: Pattern) => [...new Set(patternBinds(p))].sort().join(', ')
          const want = names(pats[0])
          for (const q of pats.slice(1)) {
            if (names(q) !== want) this.fail(`each side of a | pattern must bind the same names: ${want ? `the first binds ${want}` : 'the first binds none'}, this one ${names(q) || 'none'}`, q.span)
          }
        }
        // `Some(x) if x > 3 => ...`: the arm matches only when the guard holds
        const guard = this.eat('if') ? this.guardExpr() : undefined
        this.expect('=>', guard ? 'after the guard' : 'after the pattern')
        let body = this.expr()
        // `Some(n) => total = n,` / `Str(s) => acc += s`: an assignment arm, as if it were in braces
        const op = this.tok
        if (!op.nl && (this.is('=') || this.is('+=') || this.is('-=') || this.is('*=') || this.is('/='))) {
          this.p++
          let value = this.expr()
          if (op.text !== '=') value = { k: 'binary', op: op.text[0], l: body, r: value, span: { s: body.span.s, e: value.span.e } }
          const span = { s: body.span.s, e: value.span.e }
          body = { k: 'block', stmts: [{ k: 'expr', e: { k: 'assign', target: body, value, span }, span }], span }
        }
        for (const pat of pats) arms.push({ pat, guard, body })
        if (!this.eat(',') && !this.tok.nl && !this.is('}')) this.fail("expected ',' or a new line between match arms")
      }
    })
    this.expect('}')
    return { k: 'match', subject, arms, span: this.span(start) }
  }

  pattern(): Pattern {
    const t = this.tok
    // whether it fits is checked against the value matched: an int or an i64
    const exact = (raw: string, neg: boolean) => {
      const b = BigInt(raw.replace(/_/g, ''))
      return (neg ? -b : b).toString()
    }
    if (t.kind === 'int') {
      this.p++
      return { k: 'int', v: t.value!, text: exact(t.text, false), span: t }
    }
    if (this.is('-') && this.peek().kind === 'int') {
      this.p += 2
      const n = this.toks[this.p - 1]
      return { k: 'int', v: -n.value!, text: exact(n.text, true), span: this.span(t) }
    }
    if (t.kind === 'char') {
      this.p++
      return { k: 'char', v: t.value!, span: t }
    }
    if (t.kind === 'str') {
      this.p++
      if (t.parts!.length !== 1 || typeof t.parts![0] !== 'string') this.fail('string patterns cannot contain {interpolation}', t)
      return { k: 'str', v: t.parts![0] as string, span: t }
    }
    if (this.is('true') || this.is('false')) {
      this.p++
      return { k: 'bool', v: t.text === 'true', span: t }
    }
    if (this.eat('(')) {
      // (p, q): a tuple pattern; (p) is just p
      const items: Pattern[] = []
      let comma = false
      while (!this.is(')')) {
        items.push(this.pattern())
        if (!this.eat(',')) break
        comma = true
      }
      this.expect(')')
      if (items.length === 1 && !comma) return items[0]
      if (items.length < 2) this.fail('a tuple pattern has at least two items: (a, b)', t)
      return { k: 'tuple', items, span: this.span(t) }
    }
    const name = this.ident('a pattern')
    if (name.text === '_') return { k: 'wild', span: name }
    if (!isUpper(name.text)) return { k: 'bind', name: name.text, span: name }
    const args: { field: string; pat: Pattern; span: Span }[] = []
    let positional = false
    if (this.eat('(')) {
      positional = true
      while (!this.is(')')) {
        const at = this.tok
        args.push({ field: '', pat: this.pattern(), span: at })
        if (!this.eat(',')) break
      }
      this.expect(')')
    } else if (this.eat('{')) {
      while (!this.is('}')) {
        const f = this.fieldName('a field name')
        // { r } binds the field to its own name; { h: height } or { h: 0.0 } matches it with a pattern
        if (!this.is(':')) this.noKeywordShorthand(f)
        const pat: Pattern = this.eat(':') ? this.pattern() : { k: 'bind', name: f.text, span: f }
        args.push({ field: f.text, pat, span: f })
        if (!this.eat(',')) break
      }
      this.expect('}')
    }
    return { k: 'variant', name: name.text, positional, args, span: this.span(name) }
  }
}

/** The names a pattern binds, in order (repeats kept). */
export function patternBinds(p: Pattern): string[] {
  switch (p.k) {
    case 'bind':
      return [p.name]
    case 'variant':
      return p.args.flatMap((a) => patternBinds(a.pat))
    case 'tuple':
      return p.items.flatMap(patternBinds)
    default:
      return []
  }
}

/** The source being parsed (token positions index into it), for fixes that need its text. */
let source = ''

export function parse(src: string, prelude = false): Decl[] {
  const saved = source
  source = src
  try {
    return new Parser(tokenize(src), prelude).program()
  } finally {
    source = saved
  }
}
