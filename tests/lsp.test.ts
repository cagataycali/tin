// `tin lsp`, driven the way an editor drives it: JSON-RPC with Content-Length framing over stdio.

import { after, test } from 'node:test'
import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
import { mkdtempSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { pathToFileURL } from 'node:url'

const clients: Client[] = []
// a failed assertion must not leave a server running
after(() => clients.forEach((c) => c.proc.kill()))

class Client {
  proc = spawn(process.execPath, [join(import.meta.dirname, '../bin/tin'), 'lsp'], { stdio: ['pipe', 'pipe', 'inherit'] })
  buf = Buffer.alloc(0)
  next = 1
  waiting = new Map<number, (m: any) => void>()
  notes: any[] = []
  noteWaiters: ((m: any) => void)[] = []
  constructor() {
    clients.push(this)
    this.proc.stdout.on('data', (c: Buffer) => {
      this.buf = Buffer.concat([this.buf, c])
      for (;;) {
        const head = this.buf.indexOf('\r\n\r\n')
        if (head < 0) return
        const len = Number(/Content-Length: (\d+)/.exec(this.buf.subarray(0, head).toString())![1])
        if (this.buf.length < head + 4 + len) return
        const msg = JSON.parse(this.buf.subarray(head + 4, head + 4 + len).toString())
        this.buf = this.buf.subarray(head + 4 + len)
        if (msg.id !== undefined && this.waiting.has(msg.id)) {
          this.waiting.get(msg.id)!(msg)
          this.waiting.delete(msg.id)
        } else {
          const w = this.noteWaiters.shift()
          if (w) w(msg)
          else this.notes.push(msg)
        }
      }
    })
  }
  write(msg: unknown) {
    const body = Buffer.from(JSON.stringify({ jsonrpc: '2.0', ...(msg as object) }))
    this.proc.stdin.write(`Content-Length: ${body.length}\r\n\r\n`)
    this.proc.stdin.write(body)
  }
  request(method: string, params: unknown): Promise<any> {
    const id = this.next++
    this.write({ id, method, params })
    return new Promise((r) => this.waiting.set(id, r))
  }
  notify(method: string, params: unknown) {
    this.write({ method, params })
  }
  notification(): Promise<any> {
    const n = this.notes.shift()
    return n ? Promise.resolve(n) : new Promise((r) => this.noteWaiters.push(r))
  }
  async close(): Promise<number | null> {
    await this.request('shutdown', null)
    this.notify('exit', null)
    return new Promise((r) => this.proc.on('exit', (code) => r(code)))
  }
}

const SRC = `/// A point in the plane.
type Point = { x: float, y: float }

/// Distance from the origin.
fn Point.len(p: Point): float {
  sqrt(p.x * p.x + p.y * p.y)
}

fn main() {
  let p = Point { x: 3.0, y: 4.0 }
  print(p.len())
}
`
const URI = 'file:///tmp/lsp-test/main.tin'
const pos = (src: string, needle: string, k = 0) => {
  const off = src.indexOf(needle) + k
  const before = src.slice(0, off).split('\n')
  return { line: before.length - 1, character: before[before.length - 1].length }
}

async function open(c: Client, text = SRC, uri = URI) {
  c.notify('textDocument/didOpen', { textDocument: { uri, languageId: 'tin', version: 1, text } })
  return c.notification()
}

test('lsp: initialize advertises every feature, and shutdown + exit ends with 0', async () => {
  const c = new Client()
  const r = await c.request('initialize', { processId: null, rootUri: null, capabilities: {} })
  const caps = r.result.capabilities
  for (const k of ['hoverProvider', 'definitionProvider', 'referencesProvider', 'documentSymbolProvider', 'documentFormattingProvider', 'renameProvider', 'completionProvider', 'codeActionProvider']) assert.ok(caps[k], `missing ${k}`)
  assert.equal(caps.textDocumentSync.change, 1)
  assert.equal(r.result.serverInfo.name, 'tin')
  c.notify('initialized', {})
  assert.equal(await c.close(), 0)
})

test('lsp: diagnostics as you type, with the compiler fix as a quick fix', async () => {
  const c = new Client()
  await c.request('initialize', { capabilities: {} })
  const clean = await open(c)
  assert.equal(clean.method, 'textDocument/publishDiagnostics')
  assert.deepEqual(clean.params.diagnostics, [])
  const bad = 'fn main() {\n  let n = 2\n  let s: string = n\n  print(s)\n}\n'
  c.notify('textDocument/didChange', { textDocument: { uri: URI, version: 2 }, contentChanges: [{ text: bad }] })
  const d = (await c.notification()).params
  assert.equal(d.version, 2)
  assert.equal(d.diagnostics.length, 1)
  const [diag] = d.diagnostics
  assert.match(diag.message, /expected string, found int/)
  assert.deepEqual(diag.range, { start: { line: 2, character: 18 }, end: { line: 2, character: 19 } })
  const actions = (await c.request('textDocument/codeAction', { textDocument: { uri: URI }, range: diag.range, context: { diagnostics: [diag] } })).result
  assert.equal(actions.length, 1)
  assert.equal(actions[0].kind, 'quickfix')
  assert.deepEqual(actions[0].edit.changes[URI], [{ range: diag.range, newText: 'str(n)' }])
  // a half-typed line is a parse error; closing clears the problems
  c.notify('textDocument/didChange', { textDocument: { uri: URI, version: 3 }, contentChanges: [{ text: 'fn main() {\n  let = \n}\n' }] })
  assert.equal((await c.notification()).params.diagnostics[0].range.start.line, 1)
  c.notify('textDocument/didClose', { textDocument: { uri: URI } })
  assert.deepEqual((await c.notification()).params.diagnostics, [])
  await c.close()
})

test('lsp: hover, definition, references, rename, symbols', async () => {
  const c = new Client()
  await c.request('initialize', { capabilities: {} })
  await open(c)
  const td = { uri: URI }
  const h = (await c.request('textDocument/hover', { textDocument: td, position: pos(SRC, 'len()') })).result
  assert.equal(h.contents.kind, 'markdown')
  assert.match(h.contents.value, /fn Point\.len\(p: Point\): float[\s\S]*Distance from the origin/)
  assert.deepEqual(h.range, { start: pos(SRC, 'len()'), end: pos(SRC, 'len()', 3) })
  const local = (await c.request('textDocument/hover', { textDocument: td, position: pos(SRC, 'p.len()') })).result
  assert.match(local.contents.value, /let p: Point/)

  const def = (await c.request('textDocument/definition', { textDocument: td, position: pos(SRC, 'p.x', 2) })).result
  assert.deepEqual(def, { uri: URI, range: { start: pos(SRC, 'x: float'), end: pos(SRC, 'x: float', 1) } })

  const refs = (await c.request('textDocument/references', { textDocument: td, position: pos(SRC, 'Point ='), context: { includeDeclaration: true } })).result
  assert.equal(refs.length, 4)
  const noDecl = (await c.request('textDocument/references', { textDocument: td, position: pos(SRC, 'Point ='), context: { includeDeclaration: false } })).result
  assert.equal(noDecl.length, 3)

  const prep = (await c.request('textDocument/prepareRename', { textDocument: td, position: pos(SRC, 'p = Point') })).result
  assert.deepEqual(prep, { start: pos(SRC, 'p = Point'), end: pos(SRC, 'p = Point', 1) })
  const ren = (await c.request('textDocument/rename', { textDocument: td, position: pos(SRC, 'p = Point'), newName: 'origin' })).result
  assert.equal(ren.changes[URI].length, 2)
  const refused = await c.request('textDocument/rename', { textDocument: td, position: pos(SRC, 'sqrt'), newName: 'root' })
  assert.match(refused.error.message, /standard library/)

  const syms = (await c.request('textDocument/documentSymbol', { textDocument: td })).result
  assert.deepEqual(syms.map((s: any) => [s.name, s.kind]), [['Point', 23], ['Point.len', 6], ['main', 12]])
  assert.deepEqual(syms[0].children.map((s: any) => s.name), ['x', 'y'])
  assert.deepEqual(syms[0].selectionRange, { start: pos(SRC, 'Point ='), end: pos(SRC, 'Point =', 5) })
  await c.close()
})

test('lsp: completion after a dot, while the line does not parse yet', async () => {
  const c = new Client()
  await c.request('initialize', { capabilities: {} })
  await open(c)
  const typing = SRC.replace('print(p.len())', 'print(p.)')
  c.notify('textDocument/didChange', { textDocument: { uri: URI, version: 2 }, contentChanges: [{ text: typing }] })
  await c.notification()
  const r = (await c.request('textDocument/completion', { textDocument: { uri: URI }, position: pos(typing, 'p.)', 2), context: { triggerKind: 2, triggerCharacter: '.' } })).result
  assert.deepEqual(r.items.map((i: any) => i.label), ['x', 'y', 'len'])
  assert.equal(r.items[2].kind, 2)
  const all = (await c.request('textDocument/completion', { textDocument: { uri: URI }, position: pos(SRC, 'print(p') })).result
  assert.equal(all.items[0].label, 'p')
  await c.close()
})

test('lsp: formatting is tin fmt as one edit', async () => {
  const c = new Client()
  await c.request('initialize', { capabilities: {} })
  const messy = 'fn main(){print( "hi" )}\n'
  await open(c, messy)
  const edits = (await c.request('textDocument/formatting', { textDocument: { uri: URI }, options: { tabSize: 2, insertSpaces: true } })).result
  assert.equal(edits.length, 1)
  assert.match(edits[0].newText, /^fn main\(\) \{/)
  await open(c, edits[0].newText)
  assert.deepEqual((await c.request('textDocument/formatting', { textDocument: { uri: URI }, options: {} })).result, [])
  await c.close()
})

test('lsp: definitions in an imported file open that file', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'tin-lsp-'))
  writeFileSync(join(dir, 'util.tin'), '/// Twice n.\nfn twice(n: int): int { n * 2 }\n')
  const main = 'import "./util.tin"\n\nfn main() {\n  print(twice(21))\n}\n'
  writeFileSync(join(dir, 'main.tin'), main)
  const uri = pathToFileURL(join(dir, 'main.tin')).href
  const c = new Client()
  await c.request('initialize', { capabilities: {} })
  assert.deepEqual((await open(c, main, uri)).params.diagnostics, [])
  const def = (await c.request('textDocument/definition', { textDocument: { uri }, position: pos(main, 'twice(21') })).result
  assert.equal(def.uri, pathToFileURL(join(dir, 'util.tin')).href)
  assert.deepEqual(def.range.start, { line: 1, character: 3 })
  const h = (await c.request('textDocument/hover', { textDocument: { uri }, position: pos(main, 'twice(21') })).result
  assert.match(h.contents.value, /fn twice\(n: int\): int[\s\S]*Twice n\./)
  // a missing import is reported on its line
  const broken = '/*\nimport "./example.tin"\n*/\nimport "./nope.tin"\n\nfn main() {}\n'
  c.notify('textDocument/didChange', { textDocument: { uri, version: 2 }, contentChanges: [{ text: broken }] })
  const d = (await c.notification()).params.diagnostics
  assert.equal(d.length, 1)
  assert.match(d[0].message, /no such file/)
  assert.match(d[0].message, /nope\.tin/)
  assert.equal(d[0].range.start.line, 3)
  await c.close()
})

test('lsp: unknown requests get a JSON-RPC error, and the server keeps going', async () => {
  const c = new Client()
  await c.request('initialize', { capabilities: {} })
  const r = await c.request('textDocument/hover', { textDocument: { uri: 'file:///nope.tin' }, position: { line: 0, character: 0 } })
  assert.equal(r.error.code, -32602)
  const u = await c.request('workspace/whatever', {})
  assert.equal(u.error.code, -32601)
  await c.close()
})

test('lsp: semantic tokens tell tools, guarded tools, agents and parameters apart', async () => {
  const c = new Client()
  const init = await c.request('initialize', { capabilities: {} })
  const legend = init.result.capabilities.semanticTokensProvider.legend
  assert.ok(legend.tokenTypes.includes('tool') && legend.tokenModifiers.includes('guarded'))
  c.notify('initialized', {})
  const src = `/// Files in the project.
tool fn list(): string[] => ["a"]

/// Delete one.
guarded tool fn remove(path: string): string => "deleted {path}"

agent Janitor {
  model: "mock"
  tools: [list, remove]
}

fn main() {
  let answer = Janitor.ask("tidy up")
  print(answer)
  print(remove("a"))
}
`
  const uri = 'file:///tmp/semantic.tin'
  c.notify('textDocument/didOpen', { textDocument: { uri, languageId: 'tin', version: 1, text: src } })
  await c.notification()
  const r = await c.request('textDocument/semanticTokens/full', { textDocument: { uri } })
  const data: number[] = r.result.data
  assert.equal(data.length % 5, 0)
  // decode back to (text, type, modifiers)
  const lines = src.split('\n')
  const toks: string[] = []
  let line = 0
  let col = 0
  for (let i = 0; i < data.length; i += 5) {
    line += data[i]
    col = data[i] ? data[i + 1] : col + data[i + 1]
    const mods = legend.tokenModifiers.filter((_: string, k: number) => data[i + 4] & (1 << k))
    toks.push(`${lines[line].slice(col, col + data[i + 2])}:${legend.tokenTypes[data[i + 3]]}${mods.length ? '.' + mods.join('.') : ''}`)
  }
  for (const want of ['list:tool.declaration', 'remove:tool.declaration.guarded', 'path:parameter.declaration.readonly', 'Janitor:agent.declaration', 'remove:tool.guarded', 'answer:variable.declaration.readonly'])
    assert.ok(toks.includes(want), `${want} not in ${toks.join(' ')}`)
  await c.close()
})
