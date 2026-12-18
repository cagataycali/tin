// Pure helpers for the extension, kept free of the `vscode` module so `npm test` can cover them.
'use strict'

const { spawn } = require('node:child_process')
const { mkdtempSync, writeFileSync, readFileSync, rmSync } = require('node:fs')
const { tmpdir } = require('node:os')
const { join, basename } = require('node:path')

/** The repo's own CLI, two folders up from editors/vscode. */
const bundledTin = join(__dirname, '..', '..', 'bin', 'tin')

/** Turn `tin check --json` output into zero-based ranges (VS Code's convention). */
function toProblems(json) {
  let parsed
  try {
    parsed = JSON.parse(json)
  } catch {
    return []
  }
  return (parsed.diagnostics || []).map((d) => ({
    message: d.notes && d.notes.length ? `${d.message}\n${d.notes.map((n) => `note: ${n}`).join('\n')}` : d.message,
    range: { startLine: d.line - 1, startCol: d.col - 1, endLine: (d.endLine || d.line) - 1, endCol: (d.endCol || d.col + 1) - 1 },
    fix: d.fix
      ? { label: d.fix.label, text: d.fix.text, range: { startLine: d.fix.line - 1, startCol: d.fix.col - 1, endLine: d.fix.endLine - 1, endCol: d.fix.endCol - 1 } }
      : undefined,
  }))
}

/** Run the CLI on `source` (the unsaved buffer) via a temp copy. Resolves with stdout. */
function runTin({ node = 'node', tin = bundledTin, args, source, name = 'main.tin' }) {
  const dir = mkdtempSync(join(tmpdir(), 'tin-vscode-'))
  const file = join(dir, basename(name))
  writeFileSync(file, source)
  return new Promise((resolve) => {
    const child = spawn(node, [tin, ...args, file], { cwd: dir })
    let out = ''
    let err = ''
    child.stdout.on('data', (b) => (out += b))
    child.stderr.on('data', (b) => (err += b))
    const done = (code) => {
      let after = source
      try {
        after = readFileSync(file, 'utf8')
      } catch {}
      rmSync(dir, { recursive: true, force: true })
      resolve({ code, out, err, after })
    }
    child.on('error', (e) => ((err += String(e)), done(-1)))
    child.on('close', done)
  })
}

async function check(source, opts = {}) {
  const r = await runTin({ ...opts, args: ['check', '--json'], source })
  return { problems: toProblems(r.out), error: r.code === -1 || (!r.out.trim() && r.code !== 0) ? r.err.trim() : undefined }
}

async function format(source, opts = {}) {
  const r = await runTin({ ...opts, args: ['fmt'], source })
  return r.code === 0 ? r.after : undefined
}

/** Where to put "Run" / "Run tests" lenses: the `fn main` line and every `test "..."` line (zero-based). */
function lenses(source) {
  const out = []
  source.split('\n').forEach((line, i) => {
    if (/^fn\s+main\s*\(/.test(line)) out.push({ line: i, kind: 'run' })
    const t = /^test\s+"([^"]*)"/.exec(line)
    if (t) out.push({ line: i, kind: 'test', name: t[1] })
  })
  return out
}

/** Quote a path for the integrated terminal (POSIX shells and PowerShell both accept single quotes). */
const shellQuote = (s) => `'${String(s).replace(/'/g, `'\\''`)}'`

/**
 * A minimal Language Server Protocol client: starts `tin lsp` and speaks JSON-RPC with
 * Content-Length framing. VS Code's own client library would add a dependency to an extension
 * that has none; this is all the extension needs.
 */
function startServer({ node = 'node', tin = bundledTin, cwd } = {}) {
  const child = spawn(node, [tin, 'lsp'], { cwd, stdio: ['pipe', 'pipe', 'pipe'] })
  const pending = new Map()
  const listeners = new Map()
  let nextId = 1
  let buf = Buffer.alloc(0)
  let failed
  let stderr = ''
  const fail = (why) => {
    if (failed) return
    failed = why
    for (const { reject } of pending.values()) reject(new Error(why))
    pending.clear()
  }
  child.on('error', (e) => fail(String(e.message || e)))
  child.on('exit', (code) => fail(`tin lsp exited (${code})${stderr ? ': ' + stderr.trim().split('\n').pop() : ''}`))
  child.stderr.on('data', (b) => (stderr = (stderr + b).slice(-2000)))
  child.stdout.on('data', (chunk) => {
    buf = Buffer.concat([buf, chunk])
    for (;;) {
      const head = buf.indexOf('\r\n\r\n')
      if (head < 0) return
      const m = /content-length:\s*(\d+)/i.exec(buf.subarray(0, head).toString('ascii'))
      const len = m ? Number(m[1]) : 0
      if (buf.length < head + 4 + len) return
      let msg
      try {
        msg = JSON.parse(buf.subarray(head + 4, head + 4 + len).toString('utf8'))
      } catch {
        msg = undefined
      }
      buf = buf.subarray(head + 4 + len)
      if (!msg) continue
      if (msg.id !== undefined && pending.has(msg.id) && !msg.method) {
        const { resolve, reject } = pending.get(msg.id)
        pending.delete(msg.id)
        if (msg.error) reject(Object.assign(new Error(msg.error.message), { code: msg.error.code }))
        else resolve(msg.result)
      } else if (msg.method) for (const f of listeners.get(msg.method) || []) f(msg.params)
    }
  })
  const write = (msg) => {
    if (failed) return
    const body = Buffer.from(JSON.stringify({ jsonrpc: '2.0', ...msg }), 'utf8')
    child.stdin.write(`Content-Length: ${body.length}\r\n\r\n`)
    child.stdin.write(body)
  }
  return {
    request(method, params) {
      if (failed) return Promise.reject(new Error(failed))
      const id = nextId++
      write({ id, method, params })
      return new Promise((resolve, reject) => pending.set(id, { resolve, reject }))
    },
    notify(method, params) {
      write({ method, params })
    },
    on(method, f) {
      listeners.set(method, [...(listeners.get(method) || []), f])
    },
    get failed() {
      return failed
    },
    async stop() {
      if (failed) return
      try {
        await this.request('shutdown', null)
        this.notify('exit', null)
      } catch {}
      setTimeout(() => child.kill(), 500).unref()
    },
  }
}

module.exports = { toProblems, runTin, check, format, lenses, shellQuote, bundledTin, startServer }
