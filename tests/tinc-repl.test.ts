// `tin repl` in the native tin (compiler/repl.tin): the same output and errors as the Node tin for entries that stay
// inside the program; anything that reaches outside is refused, never run.
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { mkdtempSync, readdirSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { nativeAvailable } from '../src/native.ts'
import { nativeTinc } from './tinc-native.ts'

const root = join(dirname(fileURLToPath(import.meta.url)), '..')
const tin = join(root, 'bin/tin')
const skip = nativeAvailable() ? false : 'wasm2c (wabt) is not installed'

function repl(native: boolean, entries: string[], files: Record<string, string> = {}) {
  const t = nativeTinc()
  const dir = mkdtempSync(join(tmpdir(), 'tin-repl-test-'))
  for (const [name, text] of Object.entries(files)) writeFileSync(join(dir, name), text)
  const env = { ...t.env, PWD: dir, TINC_AS: 'tin', ...(native ? {} : { PATH: process.env.PATH! }) }
  const r = spawnSync(native ? t.exe : process.execPath, [...(native ? [] : [tin]), 'repl'], { cwd: dir, encoding: 'utf8', input: entries.join('\n') + '\n', env, timeout: 300000 })
  return { stdout: r.stdout, stderr: r.stderr, status: r.status, files: readdirSync(dir).sort() }
}

test('native tin repl: the same session', { skip }, () => {
  const entries = [
    '1 + 2', 'let x = 20', 'fn dbl(n: int): int => n * 2', 'dbl(x)', 'type P = { a: int, b: string }', 'P { a: 1, b: "é" }',
    'var xs = [1, 2, 3]', 'xs.push(4)', 'for v in xs {', '  print("v={v}")', '}', 'prnt(1)', 'let y: int = "no"', 'xs[10]', 'x / 0',
    'fn dbl(n: int): int => n * 3', 'dbl(x)', 'import "./u.tin"', 'twice(x)', ':list', ':reset', 'x', ':help', ':quit',
  ]
  const files = { 'u.tin': 'fn twice(n: int): int => n * 2\n' }
  assert.deepEqual(repl(true, entries, files), repl(false, entries, files))
})

test('native tin repl: an entry that reaches outside is refused and never runs', { skip }, () => {
  const r = repl(true, [
    'guarded tool fn wipe(): int { print("WIPED"); 1 }'.replace('; ', '\n'), 'approve wipe()', 'y',
    'writeFile("made.txt", "x")', 'exec("touch", ["touched"])', 'input("name? ")', 'random()',
    'agent A { model: "mock"\n tools: [wipe] }', 'A("call wipe")', 'y', '40 + 2',
  ])
  assert.equal(r.status, 0)
  assert.deepEqual(r.files, [])
  assert.ok(!r.stdout.includes('WIPED'), r.stdout)
  assert.match(r.stdout, /^42$/m)
  assert.equal(r.stderr.match(/is not supported by the native tin yet/g)?.length, 6, r.stderr)
})
