// The developer commands in the native tin (compiler/fix.tin, compiler/doc.tin): the same output, status and files
// as the Node tin, with no node on the PATH.
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { mkdtempSync, readdirSync, readFileSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join, relative } from 'node:path'
import { fileURLToPath } from 'node:url'
import { nativeAvailable } from '../src/native.ts'
import { nativeTinc } from './tinc-native.ts'

const root = join(dirname(fileURLToPath(import.meta.url)), '..')
const tin = join(root, 'bin/tin')
const skip = nativeAvailable() ? false : 'wasm2c (wabt) is not installed'

/** Every file under dir with its text. */
const tree = (dir: string) => {
  const out: Record<string, string> = {}
  const walk = (d: string) => {
    for (const e of readdirSync(d, { withFileTypes: true })) {
      if (e.isDirectory()) walk(join(d, e.name))
      else out[relative(dir, join(d, e.name))] = readFileSync(join(d, e.name), 'utf8')
    }
  }
  walk(dir)
  return out
}

/** The command in the Node tin and in the native one, each in its own folder with these files: the same everything. */
function same(files: Record<string, string>, args: string[]) {
  const t = nativeTinc()
  const run = (exe: string, pre: string[], path: string) => {
    const dir = mkdtempSync(join(tmpdir(), 'tin-dev-'))
    for (const [name, text] of Object.entries(files)) writeFileSync(join(dir, name), text)
    const r = spawnSync(exe, [...pre, ...args], { cwd: dir, encoding: 'utf8', env: { ...t.env, PWD: dir, PATH: path, TINC_AS: 'tin' } })
    return { stdout: r.stdout, stderr: r.stderr, status: r.status, files: tree(dir) }
  }
  const node = run(process.execPath, [tin], process.env.PATH!)
  const native = run(t.exe, [], t.env.PATH)
  assert.deepEqual(native, node, args.join(' '))
  return native
}

test('native tin fix: applies the same fixes and writes the same file', { skip }, () => {
  const r = same({ 'app.tin': '// é 😀\ntype P = { x: int, y: float }\nfn main() {\n  let s = "é😀"; var n = 1\n  let p = P { x: n }\n  prnt(s)\n  print(p.x)\n}\n' }, ['fix', 'app.tin'])
  assert.match(r.stdout, /fix: /)
  same({ 'main.tin': 'fn main() { print(1) }\n' }, ['fix'])
  same({ 'u.tin': 'fn twice(n: int): int => n * 2\n', 'main.tin': 'import "./u.tin"\nfn main() { prnt(twice(2)) }\n' }, ['fix', 'main.tin'])
  same({ 'a.tin': 'fn main() { let x: int = "a" }\n' }, ['fix', 'a.tin'])
  same({ 'z.tin': 'fn main() {}' }, ['fix'])
  same({}, ['fix', 'nope.tin'])
})

const API = `// Intro **bold** \`c<a>\` [x](https://e.x/a?b=1&c=2)
//
// - one
// - two [r](./r.html) [h](#a.b-c) [no](ftp://x)

/// Doc
///
/// - \`a\`
/// - "b" & <c>
type P = { x: int, __y: int }
/// Len.
fn P.len(p: P): int => p.x
fn string.shout(s: string): string => s
let K = 3 + 4
trait Show { fn show(x: Self): string }
/// An agent
agent A { model: "mock"
 tools: [t] }
/// T
guarded tool fn t(n: int): int => n
type E = | A1 | B1(int) | C1 { z: int[], f: (int) => string, g: (int, string) }
fn __hidden() {}
fn main() {}
`

test('native tin doc: the same pages and the same --json', { skip }, () => {
  same({ 'a.tin': API }, ['doc', 'a.tin', '-o', 'out/d'])
  same({ 'a.tin': API, 'b.tin': 'fn two(): int => 2\n' }, ['doc', 'a.tin', 'b.tin'])
  same({ 'a.tin': API }, ['doc', 'a.tin', '--json'])
  same({ 'tin.toml': '[package]\nname = "geo"\nversion = "1.0.0"\n', 'lib.tin': '/// one\nfn one(): int => 1\n', 'main.tin': 'fn main() {}' }, ['doc'])
  same({ 'main.tin': 'fn main() {}' }, ['doc', '--json'])
  same({}, ['doc'])
  same({ 'b.tin': 'fn main( {' }, ['doc', 'b.tin'])
  for (const f of ['std/csv.tin', 'std/url.tin']) same({ 'm.tin': readFileSync(join(root, f), 'utf8') }, ['doc', 'm.tin'])
})
