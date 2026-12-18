// Tin for VS Code. The editing features come from `tin lsp`, the language server in the Tin CLI:
// problems as you type with one-click compiler fixes, hover types and /// docs, go to definition,
// find references, rename, completion, the outline, and Format Document (tin fmt).
// lib.js holds a small LSP client so the extension has no npm dependencies.
'use strict'

const vscode = require('vscode')
const { lenses, shellQuote, bundledTin, startServer } = require('./lib.js')

// the legend `tin lsp` reports (src/analysis.ts SEMANTIC_TYPES / SEMANTIC_MODIFIERS; tests/vscode.test.ts keeps them equal)
const SEMANTIC_TYPES = ['function', 'method', 'type', 'interface', 'enumMember', 'property', 'variable', 'parameter', 'tool', 'agent']
const SEMANTIC_MODIFIERS = ['declaration', 'readonly', 'defaultLibrary', 'guarded']

function settings() {
  const c = vscode.workspace.getConfiguration('tin')
  return { node: c.get('nodePath') || 'node', tin: c.get('cliPath') || bundledTin }
}

const pos = (p) => new vscode.Position(p.line, p.character)
const range = (r) => new vscode.Range(pos(r.start), pos(r.end))
const lspPos = (p) => ({ line: p.line, character: p.character })
const location = (l) => new vscode.Location(vscode.Uri.parse(l.uri), range(l.range))
const SYMBOL = { 11: vscode.SymbolKind.Interface, 5: vscode.SymbolKind.Class, 6: vscode.SymbolKind.Method, 8: vscode.SymbolKind.Field, 12: vscode.SymbolKind.Function, 13: vscode.SymbolKind.Variable, 14: vscode.SymbolKind.Constant, 22: vscode.SymbolKind.EnumMember, 23: vscode.SymbolKind.Struct }
const COMPLETION = { 8: vscode.CompletionItemKind.Interface, 2: vscode.CompletionItemKind.Method, 3: vscode.CompletionItemKind.Function, 5: vscode.CompletionItemKind.Field, 6: vscode.CompletionItemKind.Variable, 7: vscode.CompletionItemKind.Class, 14: vscode.CompletionItemKind.Keyword, 20: vscode.CompletionItemKind.EnumMember, 21: vscode.CompletionItemKind.Constant, 22: vscode.CompletionItemKind.Struct }

function toSymbol(s) {
  const sym = new vscode.DocumentSymbol(s.name, s.detail || '', SYMBOL[s.kind] ?? vscode.SymbolKind.Variable, range(s.range), range(s.selectionRange))
  sym.children = (s.children || []).map(toSymbol)
  return sym
}

function edits(changes) {
  const edit = new vscode.WorkspaceEdit()
  for (const [uri, list] of Object.entries(changes || {})) for (const e of list) edit.replace(vscode.Uri.parse(uri), range(e.range), e.newText)
  return edit
}

function activate(context) {
  const problems = vscode.languages.createDiagnosticCollection('tin')
  let server
  let warned = false
  const open = new Set()

  function client() {
    if (server && !server.failed) return server
    server = startServer({ ...settings(), cwd: vscode.workspace.workspaceFolders?.[0]?.uri.fsPath })
    server.on('textDocument/publishDiagnostics', ({ uri, diagnostics }) => {
      problems.set(
        vscode.Uri.parse(uri),
        diagnostics.map((d) => Object.assign(new vscode.Diagnostic(range(d.range), d.message, vscode.DiagnosticSeverity.Error), { source: 'tin', lsp: d })),
      )
    })
    open.clear()
    server.request('initialize', { processId: process.pid, rootUri: vscode.workspace.workspaceFolders?.[0]?.uri.toString() ?? null, capabilities: {} }).then(
      () => server.notify('initialized', {}),
      (e) => {
        if (warned) return
        warned = true
        vscode.window.showWarningMessage(`Tin: could not start the language server (${e.message}). Set tin.nodePath (Node 24+) or tin.cliPath.`)
      },
    )
    return server
  }

  function didOpen(doc) {
    if (doc.languageId !== 'tin') return
    const c = client()
    const key = doc.uri.toString()
    if (open.has(key)) return
    open.add(key)
    c.notify('textDocument/didOpen', { textDocument: { uri: key, languageId: 'tin', version: doc.version, text: doc.getText() } })
  }

  const ask = async (method, doc, extra) => {
    if (doc.languageId !== 'tin') return undefined
    didOpen(doc)
    try {
      return await client().request(method, { textDocument: { uri: doc.uri.toString() }, ...extra })
    } catch (e) {
      // a refused rename carries its reason ("part of the standard library") to the user
      if (method === 'textDocument/rename' || method === 'textDocument/prepareRename') throw e
      return undefined
    }
  }

  let terminal
  async function inTerminal(cmd, uri) {
    const doc = uri ? await vscode.workspace.openTextDocument(uri) : vscode.window.activeTextEditor?.document
    if (!doc || doc.languageId !== 'tin') return vscode.window.showInformationMessage('Tin: open a .tin file first.')
    if (doc.isDirty) await doc.save()
    const { node, tin } = settings()
    if (!terminal || terminal.exitStatus) terminal = vscode.window.createTerminal('Tin')
    terminal.show(true)
    terminal.sendText(`${shellQuote(node)} ${shellQuote(tin)} ${cmd} ${shellQuote(doc.fileName)}`)
  }

  context.subscriptions.push(
    problems,
    vscode.commands.registerCommand('tin.run', (uri) => inTerminal('run', uri)),
    vscode.commands.registerCommand('tin.test', (uri) => inTerminal('test', uri)),
    vscode.commands.registerCommand('tin.caps', (uri) => inTerminal('caps', uri)),
    vscode.commands.registerCommand('tin.restartServer', async () => {
      await server?.stop()
      server = undefined
      vscode.workspace.textDocuments.forEach(didOpen)
    }),
    vscode.languages.registerCodeLensProvider('tin', {
      provideCodeLenses(doc) {
        return lenses(doc.getText()).map(({ line, kind }) => {
          const r = new vscode.Range(line, 0, line, 0)
          return kind === 'run'
            ? new vscode.CodeLens(r, { title: '▶ Run', command: 'tin.run', arguments: [doc.uri] })
            : new vscode.CodeLens(r, { title: '▶ Run tests', command: 'tin.test', arguments: [doc.uri] })
        })
      },
    }),
    vscode.workspace.onDidOpenTextDocument(didOpen),
    vscode.workspace.onDidChangeTextDocument((e) => {
      if (e.document.languageId !== 'tin') return
      if (!open.has(e.document.uri.toString()) || !server || server.failed) return didOpen(e.document)
      server.notify('textDocument/didChange', { textDocument: { uri: e.document.uri.toString(), version: e.document.version }, contentChanges: [{ text: e.document.getText() }] })
    }),
    vscode.workspace.onDidCloseTextDocument((doc) => {
      if (!open.delete(doc.uri.toString())) return
      server?.notify('textDocument/didClose', { textDocument: { uri: doc.uri.toString() } })
      problems.delete(doc.uri)
    }),
    vscode.languages.registerHoverProvider('tin', {
      async provideHover(doc, p) {
        const h = await ask('textDocument/hover', doc, { position: lspPos(p) })
        return h ? new vscode.Hover(new vscode.MarkdownString(h.contents.value), h.range && range(h.range)) : undefined
      },
    }),
    vscode.languages.registerDefinitionProvider('tin', {
      async provideDefinition(doc, p) {
        const l = await ask('textDocument/definition', doc, { position: lspPos(p) })
        return l ? location(l) : undefined
      },
    }),
    vscode.languages.registerReferenceProvider('tin', {
      async provideReferences(doc, p, ctx) {
        return ((await ask('textDocument/references', doc, { position: lspPos(p), context: { includeDeclaration: ctx.includeDeclaration } })) || []).map(location)
      },
    }),
    vscode.languages.registerRenameProvider('tin', {
      async prepareRename(doc, p) {
        return range(await ask('textDocument/prepareRename', doc, { position: lspPos(p) }))
      },
      async provideRenameEdits(doc, p, newName) {
        const r = await ask('textDocument/rename', doc, { position: lspPos(p), newName })
        return edits(r.changes)
      },
    }),
    vscode.languages.registerCompletionItemProvider(
      'tin',
      {
        async provideCompletionItems(doc, p) {
          const r = await ask('textDocument/completion', doc, { position: lspPos(p) })
          return (r?.items || []).map((i) => {
            const item = new vscode.CompletionItem(i.label, COMPLETION[i.kind] ?? vscode.CompletionItemKind.Text)
            item.detail = i.detail
            if (i.documentation) item.documentation = new vscode.MarkdownString(i.documentation.value)
            item.sortText = i.sortText
            return item
          })
        },
      },
      '.',
    ),
    vscode.languages.registerDocumentSymbolProvider('tin', {
      async provideDocumentSymbols(doc) {
        return ((await ask('textDocument/documentSymbol', doc, {})) || []).map(toSymbol)
      },
    }),
    // what the grammar can't know: a tool vs a plain fn, a guarded tool at every call, an agent, a parameter
    vscode.languages.registerDocumentSemanticTokensProvider('tin', {
      async provideDocumentSemanticTokens(doc) {
        const r = await ask('textDocument/semanticTokens/full', doc, {})
        return new vscode.SemanticTokens(new Uint32Array(r?.data ?? []))
      },
    }, new vscode.SemanticTokensLegend(SEMANTIC_TYPES, SEMANTIC_MODIFIERS)),
    vscode.languages.registerDocumentFormattingEditProvider('tin', {
      async provideDocumentFormattingEdits(doc, options) {
        return ((await ask('textDocument/formatting', doc, { options: { tabSize: options.tabSize, insertSpaces: options.insertSpaces } })) || []).map((e) => vscode.TextEdit.replace(range(e.range), e.newText))
      },
    }),
    vscode.languages.registerCodeActionsProvider('tin', {
      async provideCodeActions(doc, r, ctx) {
        const diagnostics = ctx.diagnostics.filter((d) => d.source === 'tin' && d.lsp).map((d) => d.lsp)
        if (!diagnostics.length) return []
        const actions = (await ask('textDocument/codeAction', doc, { range: { start: lspPos(r.start), end: lspPos(r.end) }, context: { diagnostics } })) || []
        return actions.map((a) => {
          const action = new vscode.CodeAction(a.title, vscode.CodeActionKind.QuickFix)
          action.edit = edits(a.edit.changes)
          action.isPreferred = !!a.isPreferred
          action.diagnostics = ctx.diagnostics.filter((d) => d.source === 'tin')
          return action
        })
      },
    }),
    { dispose: () => server?.stop() },
  )
  vscode.workspace.textDocuments.forEach(didOpen)
}

module.exports = { activate, deactivate() {} }
