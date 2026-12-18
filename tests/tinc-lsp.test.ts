// `tin lsp` in the native tin (compiler/lsp.tin on compiler/analysis.tin): the same answers as src/lsp.ts, over the
// same framing.
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { spawn, spawnSync } from 'node:child_process'
import { mkdtempSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { nativeAvailable } from '../src/native.ts'
import { nativeTinc } from './tinc-native.ts'

const root = join(dirname(fileURLToPath(import.meta.url)), '..')
const tin = join(root, 'bin/tin')
const skip = nativeAvailable() ? false : 'wasm2c (wabt) is not installed'

const frame = (m: unknown) => {
  const body = JSON.stringify(m)
  return `Content-Length: ${Buffer.byteLength(body)}\r\n\r\n${body}`
}
function unframe(out: Buffer): any[] {
  const msgs = []
  while (out.length) {
    const head = out.indexOf('\r\n\r\n')
    const n = Number(/Content-Length: (\d+)/.exec(out.subarray(0, head).toString())![1])
    msgs.push(JSON.parse(out.subarray(head + 4, head + 4 + n).toString('utf8')))
    out = out.subarray(head + 4 + n)
  }
  return msgs
}

/** The whole session at once on stdin: each message must be taken off it exactly. */
function session(native: boolean, dir: string, messages: unknown[]) {
  const t = nativeTinc()
  const env = { ...t.env, PWD: dir, TINC_AS: 'tin', ...(native ? {} : { PATH: process.env.PATH! }) }
  const r = spawnSync(native ? t.exe : process.execPath, [...(native ? [] : [tin]), 'lsp'], { cwd: dir, input: messages.map(frame).join(''), env, timeout: 120000, maxBuffer: 64 << 20 })
  return { msgs: unframe(r.stdout), status: r.status, stderr: r.stderr.toString() }
}

test('native tin lsp: diagnostics, quick fixes and formatting as tin lsp gives them', { skip }, () => {
  const dir = mkdtempSync(join(tmpdir(), 'tin-lsp-'))
  writeFileSync(join(dir, 'u.tin'), 'fn twice(n: int): int => n * 2\n')
  writeFileSync(join(dir, 'bad.tin'), 'fn broken(): int => "x"\n')
  const uri = pathToFileURL(join(dir, 'a b é.tin')).href
  const doc = { uri }
  const texts = [
    '// é 😀\nfn main() {\n  let s = "é😀"; var n = 1\n  prnt(s)\n  print(n)\n}\n',
    'import "./u.tin"\nfn main(){print( twice(2) )}\n',
    'fn lib(x: int): int => x\n',
    'import "./bad.tin"\nfn main() { print(broken()) }\n',
    '/*\nimport "./example.tin"\n*/\nimport "./nope.tin"\nfn main() {}\n',
    'type P = { x: int, y: float }\nfn main() {\n  let p = P { x: 1 }\n  let q: int = "😀"\n  print(p.x)\n}\n',
    'fn big(): string => "' + 'é'.repeat(200000) + '"\nfn main() { print(big()) }\n',
  ]
  const messages: any[] = [{ jsonrpc: '2.0', id: 1, method: 'initialize', params: {} }, { jsonrpc: '2.0', method: 'initialized', params: {} }, { jsonrpc: '2.0', method: 'textDocument/didOpen', params: { textDocument: { uri, version: 1, text: texts[0] } } }]
  let id = 2
  texts.forEach((text, i) => {
    messages.push({ jsonrpc: '2.0', method: 'textDocument/didChange', params: { textDocument: { uri, version: i + 2 }, contentChanges: [{ text }] } })
    messages.push({ jsonrpc: '2.0', id: id++, method: 'textDocument/formatting', params: { textDocument: doc, options: {} } })
    messages.push({ jsonrpc: '2.0', id: id++, method: 'textDocument/codeAction', params: { textDocument: doc, range: {}, context: { diagnostics: [{ range: { start: { line: 3, character: 2 }, end: { line: 3, character: 6 } }, message: 'x' }] } } })
  })
  messages.push({ jsonrpc: '2.0', id: id++, method: 'textDocument/formatting', params: { textDocument: { uri: 'file:///nope.tin' } } })
  messages.push({ jsonrpc: '2.0', method: 'textDocument/didClose', params: { textDocument: doc } })
  messages.push({ jsonrpc: '2.0', id: id++, method: 'shutdown' }, { jsonrpc: '2.0', method: 'exit' })
  const a = session(false, dir, messages)
  const b = session(true, dir, messages)
  assert.equal(b.status, a.status, b.stderr)
  assert.equal(b.msgs.length, a.msgs.length)
  for (let i = 0; i < a.msgs.length; i++) assert.deepEqual(b.msgs[i], a.msgs[i], `message ${i}`)
})

test('native tin lsp: hover, definition, references, rename, completion, outline and colours as tin lsp answers', { skip }, () => {
  const dir = mkdtempSync(join(tmpdir(), 'tin-lsp-'))
  writeFileSync(join(dir, 'u.tin'), '/// Twice.\nfn twice(n: int): int => n * 2\ntype Box = { size: int }\n')
  const uri = pathToFileURL(join(dir, 'main.tin')).href
  const text = 'import "./u.tin"\n// é 😀\ntype P = { x: int, name: string }\n/// Shout.\nfn P.shout(p: P): string => p.name.upper()\nguarded tool fn wipe(): int => 1\nfn main() {\n  let p = P { x: 1, name: "é😀" }\n  let b = Box { size: twice(p.x) }\n  for r in [1, 2] { print(r + b.size) }\n  let f = (n: int) => n + 1\n  print(p.shout() + str(f(2)))\n}\ntest "t" { assert(true) }\n'
  const half = text.replace('  print(p.shout() + str(f(2)))\n', '  print(p.\n')
  const messages: any[] = [{ jsonrpc: '2.0', method: 'textDocument/didOpen', params: { textDocument: { uri, version: 1, text } } }]
  let id = 1
  const ask = (method: string, params: object) => messages.push({ jsonrpc: '2.0', id: id++, method, params: { textDocument: { uri }, ...params } })
  const lines = text.split('\n')
  lines.forEach((l, line) => {
    for (const m of l.matchAll(/[A-Za-z_]\w*/g)) {
      if (line < 1) continue
      const position = { line, character: m.index! + 1 }
      ask('textDocument/hover', { position })
      ask('textDocument/definition', { position })
      if (m.index! % 3 === 0) {
        ask('textDocument/references', { position, context: { includeDeclaration: m.index! % 2 === 0 } })
        ask('textDocument/prepareRename', { position })
        ask('textDocument/rename', { position, newName: 'zz' })
      }
    }
  })
  ask('textDocument/documentSymbol', {})
  ask('textDocument/semanticTokens/full', {})
  ask('textDocument/completion', { position: { line: 11, character: 10 } })
  ask('textDocument/completion', { position: { line: 11, character: 2 } })
  messages.push({ jsonrpc: '2.0', method: 'textDocument/didChange', params: { textDocument: { uri, version: 2 }, contentChanges: [{ text: half }] } })
  ask('textDocument/completion', { position: { line: 11, character: 10 } })
  ask('textDocument/hover', { position: { line: 7, character: 6 } })
  ask('textDocument/documentSymbol', {})
  ask('nope/nothing', {})
  const a = session(false, dir, messages)
  const b = session(true, dir, messages)
  assert.equal(b.msgs.length, a.msgs.length, b.stderr)
  for (let i = 0; i < a.msgs.length; i++) assert.deepEqual(b.msgs[i], a.msgs[i], `message ${i}: ${JSON.stringify(messages.find((m) => m.id === a.msgs[i].id))}`)
})

test('native tin lsp: end of input without shutdown ends it with status 1', { skip }, () => {
  const dir = mkdtempSync(join(tmpdir(), 'tin-lsp-'))
  const r = session(true, dir, [{ jsonrpc: '2.0', id: 7, method: 'workspace/symbol', params: {} }])
  assert.equal(r.status, 1)
  assert.equal(r.msgs[0].error.code, -32601)
})
