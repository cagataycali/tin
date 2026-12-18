// `tin lsp`: a Language Server Protocol server over stdin/stdout.
//
// Every answer comes from src/analysis.ts (the same core the playground uses), which runs the
// real parser and checker. Documents are synced in full; positions are UTF-16, the protocol's
// default. A program of several files (`import "./x.tin"`) is joined the way the CLI joins it,
// so definitions in an imported file open that file.

import { readFileSync } from 'node:fs'
import { resolve } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { analyze, complete, completionSource, definition, hover, references, rename, semanticTokens, symbols, SEMANTIC_MODIFIERS, SEMANTIC_TYPES } from './analysis.ts'
import type { Analysis, Def } from './analysis.ts'
import type { Diagnostic, Span } from './errors.ts'
import { format } from './fmt.ts'
import { fileImports } from './bundle.ts'
import { bundle } from './modules.ts'
import type { Segment } from './modules.ts'

interface Position {
  line: number
  character: number
}
interface Range {
  start: Position
  end: Position
}
interface Location {
  uri: string
  range: Range
}

/** Line starts of a text, to turn offsets into positions and back. */
class Lines {
  starts = [0]
  text: string
  constructor(text: string) {
    this.text = text
    for (let i = 0; i < text.length; i++) if (text.charCodeAt(i) === 10) this.starts.push(i + 1)
  }
  pos(off: number): Position {
    let lo = 0
    let hi = this.starts.length - 1
    while (lo < hi) {
      const mid = (lo + hi + 1) >> 1
      if (this.starts[mid] <= off) lo = mid
      else hi = mid - 1
    }
    return { line: lo, character: off - this.starts[lo] }
  }
  off(p: Position): number {
    const start = this.starts[Math.min(p.line, this.starts.length - 1)] ?? 0
    const next = this.starts[p.line + 1] ?? this.text.length + 1
    return Math.min(start + p.character, next - 1, this.text.length)
  }
  range(s: Span): Range {
    return { start: this.pos(s.s), end: this.pos(s.e) }
  }
}

interface Doc {
  uri: string
  path: string
  text: string
  version: number
  /** The joined source (the main file first, at its own offsets) and where each file sits. */
  joined: string
  segments: Segment[]
  analysis: Analysis
  /** The newest analysis that parsed: hover and the outline survive a half-typed line. */
  good?: Analysis
  lines: Lines
}

const SYMBOL: Record<string, number> = { trait: 11, fn: 12, method: 6, tool: 12, type: 23, variant: 22, field: 8, const: 14, agent: 5, param: 13, let: 13, var: 13, test: 12 }
const COMPLETION: Record<string, number> = { trait: 8, fn: 3, method: 2, tool: 3, type: 22, variant: 20, field: 5, const: 21, agent: 7, param: 6, let: 6, var: 6, test: 3, keyword: 14 }

export interface Transport {
  send(msg: unknown): void
}

export class Server {
  docs = new Map<string, Doc>()
  shutdown = false
  /** Resolves with the exit code when the client sends `exit`. */
  done: Promise<number>
  private finish!: (code: number) => void
  out: Transport
  constructor(out: Transport) {
    this.out = out
    this.done = new Promise((r) => (this.finish = r))
  }

  private load(uri: string, text: string, version: number): Doc {
    let path: string
    try {
      path = uri.startsWith('file:') ? fileURLToPath(uri) : uri
    } catch {
      path = uri
    }
    let joined = text
    let segments: Segment[] = []
    let bundleError: { message: string; line: number } | undefined
    if (/^import\s+"/m.test(text)) {
      try {
        const b = bundle(path, text)
        joined = b.src
        segments = b.segments
      } catch (e) {
        // still check the rest of the file, without its imports
        const parsed = fileImports(text)
        joined = parsed.text
        const line = text.slice(0, parsed.imports[0]?.at ?? 0).split('\n').length
        bundleError = { message: (e as Error).message, line }
      }
    }
    const analysis = analyze(joined, path, { segments })
    if (bundleError) {
      const { line, message } = bundleError
      analysis.diagnostics.unshift({ message: message.replace(/^[^:]*: /, ''), file: path, line, col: 1, endLine: line, endCol: (text.split('\n')[line - 1] ?? '').length + 1, notes: [] })
    }
    const prev = this.docs.get(uri)
    const doc: Doc = { uri, path, text, version, joined, segments, analysis, good: analysis.parsed ? analysis : prev?.good, lines: new Lines(text) }
    this.docs.set(uri, doc)
    return doc
  }

  /** The analysis to answer from: the current one if it parsed, else the last that did. */
  private best(doc: Doc): Analysis {
    return doc.analysis.parsed ? doc.analysis : (doc.good ?? doc.analysis)
  }

  /** A span of the joined source, in the file it belongs to. */
  private where(doc: Doc, span: Span): Location | undefined {
    const seg = doc.segments.find((g) => span.s >= g.start && span.s <= g.end)
    if (!seg || seg.start === 0) return { uri: doc.uri, range: doc.lines.range(span) }
    const path = resolve(seg.file)
    let text: string
    try {
      text = readFileSync(path, 'utf8')
    } catch {
      return undefined
    }
    const lines = new Lines(text)
    return { uri: pathToFileURL(path).href, range: lines.range({ s: span.s - seg.start, e: span.e - seg.start }) }
  }

  private publish(doc: Doc): void {
    const diagnostics = doc.analysis.diagnostics.map((d) => this.toLsp(doc, d))
    this.out.send({ jsonrpc: '2.0', method: 'textDocument/publishDiagnostics', params: { uri: doc.uri, version: doc.version, diagnostics } })
  }

  private toLsp(doc: Doc, d: Diagnostic) {
    const mine = d.file === doc.path || !doc.segments.length
    const range: Range = mine
      ? { start: { line: d.line - 1, character: d.col - 1 }, end: { line: d.endLine - 1, character: Math.max(d.endCol - 1, d.col - 1) } }
      : { start: { line: 0, character: 0 }, end: { line: 0, character: 0 } }
    // another file by its absolute path (as tinc lsp): relative to the server's directory it depended on symlinks
    const message = (mine ? '' : `${resolve(d.file ?? '')}:${d.line}:${d.col}: `) + d.message + d.notes.map((n) => `\nnote: ${n}`).join('')
    return { range, severity: 1, source: 'tin', message, data: mine && d.fix ? { fix: d.fix } : undefined }
  }

  private symbol(doc: Doc, d: Def): unknown {
    const loc = this.where(doc, d.span!)
    const full = d.full ? this.where(doc, d.full) : loc
    return {
      name: d.name,
      detail: d.sig,
      kind: SYMBOL[d.kind] ?? 13,
      range: full?.range ?? loc?.range,
      selectionRange: loc?.range,
      children: (d.children ?? []).filter((c) => c.span && c.kind !== 'param').map((c) => this.symbol(doc, c)),
    }
  }

  /** Handle one message; returns the response for a request, or undefined for a notification. */
  handle(msg: { id?: number | string; method?: string; params?: any }): unknown {
    const { id, method, params } = msg
    const reply = (result: unknown) => (id === undefined ? undefined : { jsonrpc: '2.0', id, result })
    const fail = (code: number, message: string) => (id === undefined ? undefined : { jsonrpc: '2.0', id, error: { code, message } })
    if (!method) return undefined
    if (this.shutdown && method !== 'exit') return fail(-32600, 'the server is shut down')
    try {
      switch (method) {
        case 'initialize':
          return reply({
            capabilities: {
              positionEncoding: 'utf-16',
              textDocumentSync: { openClose: true, change: 1 },
              hoverProvider: true,
              definitionProvider: true,
              referencesProvider: true,
              documentSymbolProvider: true,
              documentFormattingProvider: true,
              renameProvider: { prepareProvider: true },
              completionProvider: { triggerCharacters: ['.'] },
              codeActionProvider: { codeActionKinds: ['quickfix'] },
              semanticTokensProvider: { legend: { tokenTypes: [...SEMANTIC_TYPES], tokenModifiers: [...SEMANTIC_MODIFIERS] }, full: true },
            },
            serverInfo: { name: 'tin', version: '0.1.0' },
          })
        case 'initialized':
        case '$/cancelRequest':
        case '$/setTrace':
        case 'workspace/didChangeConfiguration':
          return undefined
        case 'shutdown':
          this.shutdown = true
          return reply(null)
        case 'exit':
          this.finish(this.shutdown ? 0 : 1)
          return undefined
        case 'textDocument/didOpen': {
          const t = params.textDocument
          this.publish(this.load(t.uri, t.text, t.version))
          return undefined
        }
        case 'textDocument/didChange': {
          const t = params.textDocument
          const last = params.contentChanges[params.contentChanges.length - 1]
          this.publish(this.load(t.uri, last.text, t.version))
          return undefined
        }
        case 'textDocument/didSave':
          return undefined
        case 'textDocument/didClose':
          this.docs.delete(params.textDocument.uri)
          this.out.send({ jsonrpc: '2.0', method: 'textDocument/publishDiagnostics', params: { uri: params.textDocument.uri, diagnostics: [] } })
          return undefined
      }
      const doc = params?.textDocument ? this.docs.get(params.textDocument.uri) : undefined
      if (method.startsWith('textDocument/') && !doc) return fail(-32602, `not open: ${params?.textDocument?.uri}`)
      if (!doc) return fail(-32601, `unknown method ${method}`)
      const off = params.position ? doc.lines.off(params.position) : 0
      const a = this.best(doc)
      switch (method) {
        case 'textDocument/hover': {
          const h = hover(a, off)
          if (!h) return reply(null)
          return reply({ contents: { kind: 'markdown', value: h.markdown }, range: doc.lines.range(h.span) })
        }
        case 'textDocument/definition': {
          const d = definition(a, off)
          return reply(d?.span ? (this.where(doc, d.span) ?? null) : null)
        }
        case 'textDocument/references': {
          const spans = references(a, off)
          const decl = definition(a, off)?.span
          const keep = params.context?.includeDeclaration === false && decl ? spans.filter((s) => s.s !== decl.s) : spans
          return reply(keep.map((s) => this.where(doc, s)).filter(Boolean))
        }
        case 'textDocument/prepareRename': {
          const r = rename(a, off, 'x')
          if (r.error) return fail(-32602, r.error)
          const span = r.edits!.find((s) => off >= s.s && off <= s.e)
          return reply(span ? doc.lines.range(span) : null)
        }
        case 'textDocument/rename': {
          const r = rename(a, off, params.newName)
          if (r.error) return fail(-32602, r.error)
          const changes: Record<string, { range: Range; newText: string }[]> = {}
          for (const s of r.edits!) {
            const loc = this.where(doc, s)
            if (loc) (changes[loc.uri] ??= []).push({ range: loc.range, newText: params.newName })
          }
          return reply({ changes })
        }
        case 'textDocument/completion': {
          const src = doc.joined
          const patched = completionSource(src, off)
          const base = patched === src && a === doc.analysis ? a : analyze(patched, doc.path, { segments: doc.segments })
          const items = complete(base.parsed ? base : a, off, src).map((c, i) => ({
            label: c.label,
            kind: COMPLETION[c.kind] ?? 1,
            detail: c.detail,
            documentation: c.doc ? { kind: 'markdown', value: c.doc } : undefined,
            sortText: String(i).padStart(4, '0'),
          }))
          return reply({ isIncomplete: false, items })
        }
        case 'textDocument/documentSymbol':
          return reply(symbols(a).filter((d) => d.span && (this.where(doc, d.span)?.uri ?? doc.uri) === doc.uri).map((d) => this.symbol(doc, d)))
        case 'textDocument/formatting': {
          let after: string
          try {
            after = format(doc.text)
          } catch (e) {
            return fail(-32603, `tin fmt: ${(e as Error).message}`)
          }
          if (after === doc.text) return reply([])
          return reply([{ range: { start: { line: 0, character: 0 }, end: doc.lines.pos(doc.text.length) }, newText: after }])
        }
        case 'textDocument/semanticTokens/full': {
          // only this file's own names (an imported file's sit after it in the joined source)
          const own = doc.segments.find((g) => g.start === 0)?.end ?? doc.text.length
          const data: number[] = []
          let line = 0
          let col = 0
          for (const t of semanticTokens(a)) {
            if (t.span.e > own || t.span.e > doc.text.length) continue
            const p = doc.lines.pos(t.span.s)
            const end = doc.lines.pos(t.span.e)
            if (end.line !== p.line) continue
            data.push(p.line - line, p.line === line ? p.character - col : p.character, t.span.e - t.span.s, t.type, t.mods)
            line = p.line
            col = p.character
          }
          return reply({ data })
        }
        case 'textDocument/codeAction': {
          const actions = []
          for (const d of params.context?.diagnostics ?? []) {
            const fix = d.data?.fix ?? doc.analysis.diagnostics.find((x) => x.fix && x.line - 1 === d.range.start.line && x.col - 1 === d.range.start.character)?.fix
            if (!fix) continue
            const range = doc.lines.range({ s: fix.start, e: fix.end })
            actions.push({ title: fix.placeholder ? `${fix.label} (placeholder: check it)` : fix.label, kind: 'quickfix', diagnostics: [d], isPreferred: !fix.placeholder, edit: { changes: { [doc.uri]: [{ range, newText: fix.text }] } } })
          }
          return reply(actions)
        }
      }
      return fail(-32601, `unknown method ${method}`)
    } catch (e) {
      return fail(-32603, `internal error: ${(e as Error)?.stack ?? e}`)
    }
  }
}

/** Serve over stdio with Content-Length framing; resolves with the exit code. */
export function serve(input: NodeJS.ReadableStream = process.stdin, output: NodeJS.WritableStream = process.stdout): Promise<number> {
  const send = (msg: unknown) => {
    const body = Buffer.from(JSON.stringify(msg), 'utf8')
    output.write(`Content-Length: ${body.length}\r\n\r\n`)
    output.write(body)
  }
  const server = new Server({ send })
  let buf = Buffer.alloc(0)
  input.on('data', (chunk: Buffer) => {
    buf = Buffer.concat([buf, chunk])
    for (;;) {
      const head = buf.indexOf('\r\n\r\n')
      if (head < 0) return
      const m = /content-length:\s*(\d+)/i.exec(buf.subarray(0, head).toString('ascii'))
      if (!m) {
        buf = buf.subarray(head + 4)
        continue
      }
      const len = Number(m[1])
      if (buf.length < head + 4 + len) return
      const body = buf.subarray(head + 4, head + 4 + len).toString('utf8')
      buf = buf.subarray(head + 4 + len)
      let msg
      try {
        msg = JSON.parse(body)
      } catch {
        send({ jsonrpc: '2.0', id: null, error: { code: -32700, message: 'parse error' } })
        continue
      }
      const res = server.handle(msg)
      if (res) send(res)
    }
  })
  input.on('end', () => server.handle({ method: 'exit' }))
  return server.done
}
