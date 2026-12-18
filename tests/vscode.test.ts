// The VS Code extension's compiler bridge (editors/vscode/lib.js), without VS Code.

import { test } from 'node:test'
import assert from 'node:assert/strict'
import { createRequire } from 'node:module'

const require = createRequire(import.meta.url)
const lib = require('../editors/vscode/lib.js')
const opts = { node: process.execPath }

test('vscode: a clean buffer has no problems', async () => {
  const r = await lib.check('fn main() { print("hi") }\n', opts)
  assert.deepEqual(r, { problems: [], error: undefined })
})

test('vscode: errors come back as zero-based ranges, with the fix', async () => {
  const { problems } = await lib.check('fn main() {\n  let x: Int = 1\n  print(x)\n}\n', opts)
  assert.equal(problems.length, 1)
  const [p] = problems
  assert.match(p.message, /unknown type 'Int'/)
  assert.deepEqual(p.range, { startLine: 1, startCol: 9, endLine: 1, endCol: 12 })
  assert.equal(p.fix.text, 'int')
  assert.deepEqual(p.fix.range, p.range)
})

test('vscode: format runs tin fmt on the buffer, and gives up on code it cannot read', async () => {
  const messy = 'fn main(){print( "hi" )}\n'
  const tidy = await lib.format(messy, opts)
  assert.ok(tidy && tidy !== messy, `expected a change, got ${JSON.stringify(tidy)}`)
  assert.equal(await lib.format(tidy, opts), tidy, 'formatting is idempotent')
  assert.equal(await lib.format('fn main() { print("hi }\n', opts), undefined)
})

test('vscode: a missing node is reported, not thrown', async () => {
  const r = await lib.check('fn main() {}\n', { node: '/nonexistent/node' })
  assert.deepEqual(r.problems, [])
  assert.ok(r.error)
})

test('vscode: lenses sit on fn main and on each test block', () => {
  const src = 'fn helper() {}\nfn main() {\n}\n\ntest "adds up" {\n}\n  test "indented is not top level" {}\n'
  assert.deepEqual(lib.lenses(src), [
    { line: 1, kind: 'run' },
    { line: 4, kind: 'test', name: 'adds up' },
  ])
})

test('vscode: paths are quoted for the terminal', () => {
  assert.equal(lib.shellQuote("/a b/it's.tin"), `'/a b/it'\\''s.tin'`)
})

// ── the extension itself, against a stand-in for the `vscode` module ─────
import Module from 'node:module'

function fakeVscode() {
  const providers: Record<string, any> = {}
  const listeners: Record<string, ((x: any) => void)[]> = {}
  const diagnostics = new Map<string, any[]>()
  class Position { constructor(line: number, character: number) { Object.assign(this, { line, character }) } }
  class Range {
    start: Position
    end: Position
    constructor(a: any, b: any, c?: number, d?: number) {
      if (typeof a === 'number') { this.start = new Position(a, b); this.end = new Position(c!, d!) } else { this.start = a; this.end = b }
    }
  }
  class WorkspaceEdit {
    list: any[] = []
    replace(uri: any, range: any, text: string) { this.list.push({ uri: uri.toString(), range, text }) }
  }
  const on = (name: string) => (f: any) => ((listeners[name] ??= []).push(f), { dispose() {} })
  const reg = (name: string) => (_lang: string, p: any) => ((providers[name] = p), { dispose() {} })
  const vscode = {
    Position, Range, WorkspaceEdit,
    Location: class { constructor(uri: any, range: any) { Object.assign(this, { uri, range }) } },
    Hover: class { constructor(contents: any, range: any) { Object.assign(this, { contents, range }) } },
    MarkdownString: class { constructor(value: string) { Object.assign(this, { value }) } },
    Diagnostic: class { constructor(range: any, message: string, severity: number) { Object.assign(this, { range, message, severity }) } },
    DiagnosticSeverity: { Error: 0 },
    CodeAction: class { edit: any; constructor(title: string, kind: string) { Object.assign(this, { title, kind }) } },
    CodeActionKind: { QuickFix: 'quickfix' },
    CodeLens: class { constructor(range: any, command: any) { Object.assign(this, { range, command }) } },
    CompletionItem: class { constructor(label: string, kind: number) { Object.assign(this, { label, kind }) } },
    CompletionItemKind: { Method: 1, Function: 2, Field: 3, Variable: 4, Class: 5, Keyword: 6, EnumMember: 7, Constant: 8, Struct: 9, Text: 0 },
    SymbolKind: { Class: 1, Method: 2, Field: 3, Function: 4, Variable: 5, Constant: 6, EnumMember: 7, Struct: 8 },
    DocumentSymbol: class { children: any[] = []; constructor(name: string, detail: string, kind: number, range: any, selectionRange: any) { Object.assign(this, { name, detail, kind, range, selectionRange }) } },
    SemanticTokensLegend: class { constructor(tokenTypes: string[], tokenModifiers: string[]) { Object.assign(this, { tokenTypes, tokenModifiers }) } },
    SemanticTokens: class { constructor(data: Uint32Array) { Object.assign(this, { data }) } },
    TextEdit: { replace: (range: any, newText: string) => ({ range, newText }) },
    Uri: { parse: (s: string) => ({ toString: () => s, fsPath: s.replace('file://', '') }) },
    window: { showWarningMessage: (m: string) => { throw new Error('warning: ' + m) }, showInformationMessage() {}, activeTextEditor: undefined },
    commands: { registerCommand: () => ({ dispose() {} }) },
    workspace: {
      getConfiguration: () => ({ get: (k: string) => (k === 'nodePath' ? process.execPath : '') }),
      workspaceFolders: undefined,
      textDocuments: [] as any[],
      onDidOpenTextDocument: on('open'), onDidChangeTextDocument: on('change'), onDidCloseTextDocument: on('close'),
    },
    languages: {
      createDiagnosticCollection: () => ({ set: (uri: any, d: any[]) => diagnostics.set(uri.toString(), d), delete() {}, dispose() {} }),
      registerCodeLensProvider: reg('lens'), registerHoverProvider: reg('hover'), registerDefinitionProvider: reg('definition'),
      registerReferenceProvider: reg('references'), registerRenameProvider: reg('rename'), registerCompletionItemProvider: reg('completion'),
      registerDocumentSymbolProvider: reg('symbols'), registerDocumentFormattingEditProvider: reg('format'), registerCodeActionsProvider: reg('actions'),
      registerDocumentSemanticTokensProvider: reg('semantic'),
    },
  }
  return { vscode, providers, listeners, diagnostics }
}

test('vscode: the extension gets hover, definition, completion, problems and fixes from tin lsp', async () => {
  const fake = fakeVscode()
  const load = (Module as any)._load
  ;(Module as any)._load = function (req: string, ...rest: unknown[]) {
    return req === 'vscode' ? fake.vscode : load.call(this, req, ...rest)
  }
  const ctx = { subscriptions: [] as any[] }
  try {
    delete require.cache[require.resolve('../editors/vscode/extension.js')]
    require('../editors/vscode/extension.js').activate(ctx)
  } finally {
    ;(Module as any)._load = load
  }
  const text = 'type P = { x: int }\n\nfn main() {\n  let p = P { x: 1 }\n  let s: string = p.x\n}\n'
  const uri = 'file:///tmp/ext-test/main.tin'
  const lines = text.split('\n')
  const doc = {
    uri: fake.vscode.Uri.parse(uri), languageId: 'tin', version: 1, fileName: '/tmp/ext-test/main.tin', isDirty: false,
    getText: () => text,
  }
  const P = (line: number, character: number) => new fake.vscode.Position(line, character)
  fake.listeners.open.forEach((f) => f(doc))
  const hover = await fake.providers.hover.provideHover(doc, P(4, 18))
  assert.match(hover.contents.value, /let p: P/)
  const def = await fake.providers.definition.provideDefinition(doc, P(4, 20))
  assert.equal(def.range.start.line, 0)
  assert.equal(def.range.start.character, 11)
  const items = await fake.providers.completion.provideCompletionItems(doc, P(4, 20))
  assert.ok(items.length > 0)
  // problems arrive as a notification after didOpen
  for (let i = 0; i < 50 && !fake.diagnostics.get(uri)?.length; i++) await new Promise((r) => setTimeout(r, 20))
  const [problem] = fake.diagnostics.get(uri)!
  assert.match(problem.message, /expected string, found int/)
  assert.equal(problem.range.start.line, 4)
  const actions = await fake.providers.actions.provideCodeActions(doc, problem.range, { diagnostics: [problem] })
  assert.equal(actions[0].title, 'wrap it in str(...)')
  assert.equal(actions[0].edit.list[0].text, 'str(p.x)')
  const syms = await fake.providers.symbols.provideDocumentSymbols(doc)
  assert.deepEqual(syms.map((s: any) => s.name), ['P', 'main'])
  const sem = await fake.providers.semantic.provideDocumentSemanticTokens(doc)
  assert.ok(sem.data.length >= 10 && sem.data.length % 5 === 0, 'semantic tokens from tin lsp')
  const ren = await fake.providers.rename.provideRenameEdits(doc, P(3, 6), 'q')
  assert.equal(ren.list.length, 2)
  assert.equal(lines.length > 0, true)
  for (const d of ctx.subscriptions) d.dispose?.()
})

test('vscode extension: its semantic-token legend is the one tin lsp reports', async () => {
  const { SEMANTIC_TYPES, SEMANTIC_MODIFIERS } = await import('../src/analysis.ts')
  const ext = (await import('node:fs')).readFileSync(new URL('../editors/vscode/extension.js', import.meta.url), 'utf8')
  const list = (name: string) => JSON.parse(new RegExp(`const ${name} = (\\[.*\\])`).exec(ext)![1].replace(/'/g, '"'))
  assert.deepEqual(list('SEMANTIC_TYPES'), [...SEMANTIC_TYPES])
  assert.deepEqual(list('SEMANTIC_MODIFIERS'), [...SEMANTIC_MODIFIERS])
})
