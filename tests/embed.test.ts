// embed("path") / embedBytes("path"): a file read at compile time, relative to the source that names it,
// so a --native binary or a deployed agent carries its prompts and fixtures with no fs capability at run time.

import { test } from 'node:test'
import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import { dirname, join } from 'node:path'
import { homedir, tmpdir } from 'node:os'
import { mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { nativeAvailable } from '../src/native.ts'

const root = join(import.meta.dirname, '..')
const tin = join(root, 'bin', 'tin')
const wasmtime = [join(homedir(), '.wasmtime/bin/wasmtime'), 'wasmtime'].find((p) => spawnSync(p, ['--version']).status === 0)

const blob = Buffer.from([0, 1, 0xff, 0xfe, 10])
const sha = createHash('sha256').update(blob).digest('hex')
const main = [
  'import "./lib/greet.tin"',
  '',
  'fn main() {',
  '  let p = embed("prompts/system.md")',
  '  print(p.trim())',
  '  let b = embedBytes("data/blob.bin")',
  '  print("{b.len} {sha256(b).hex()} {b.at(2)}")',
  '  print(greeting())',
  '}',
  '',
].join('\n')

function project() {
  const dir = mkdtempSync(join(tmpdir(), 'tin-embed-'))
  for (const d of ['prompts', 'data', 'lib/text']) mkdirSync(join(dir, d), { recursive: true })
  writeFileSync(join(dir, 'main.tin'), main)
  writeFileSync(join(dir, 'prompts/system.md'), 'You are terse. ✓\n')
  writeFileSync(join(dir, 'data/blob.bin'), blob)
  // an imported file embeds relative to itself, not to main.tin
  writeFileSync(join(dir, 'lib/greet.tin'), 'fn greeting(): string => embed("text/hello.txt").trim()\n')
  writeFileSync(join(dir, 'lib/text/hello.txt'), 'hello from lib\n')
  return dir
}
const want = `You are terse. ✓\n5 ${sha} 255\nhello from lib\n`
const run = (args: string[], cwd: string) => spawnSync(process.execPath, [tin, ...args], { cwd, encoding: 'utf8' })

test('embed / embedBytes under tin run; no capability needed', () => {
  const dir = project()
  try {
    const r = run(['run', 'main.tin'], dir)
    assert.equal(r.status, 0, r.stderr)
    assert.equal(r.stdout, want)
    const caps = run(['caps', 'main.tin', '--json'], dir)
    const j = JSON.parse(caps.stdout)
    assert.deepEqual(j.main, ['output'])
    // tin caps names every embedded file relative to main.tin's directory, with its size and SHA-256
    const h = (t: string | Buffer) => createHash('sha256').update(t).digest('hex')
    assert.deepEqual(j.embeds, [
      { path: 'prompts/system.md', size: Buffer.byteLength('You are terse. ✓\n'), sha256: h('You are terse. ✓\n') },
      { path: 'data/blob.bin', size: 5, sha256: sha },
      { path: 'lib/text/hello.txt', size: 15, sha256: h('hello from lib\n') },
    ])
    const text = run(['caps', 'main.tin'], dir).stdout
    assert.match(text, /\n\nembedded \(compiled in, read by nothing at run time\)\n  prompts\/system\.md   19 bytes  sha256 [0-9a-f]{64}\n  data\/blob\.bin       5 bytes  sha256 [0-9a-f]{64}\n  lib\/text\/hello\.txt  15 bytes  sha256 [0-9a-f]{64}\n$/)
    // the same names when tin is run from elsewhere (the module's meta doesn't depend on the cwd)
    const away = run(['caps', join(dir, 'main.tin'), '--json'], tmpdir())
    assert.deepEqual(JSON.parse(away.stdout).embeds, j.embeds)
    // and on a path with no link in it (Linux's temporary directory; macOS's has one), from the folder above
    const real = realpathSync(dir)
    const above = run(['caps', join(real, 'main.tin'), '--json'], dirname(real))
    assert.deepEqual(JSON.parse(above.stdout).embeds, j.embeds)
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('embed under WASI prints what tin run prints, with no --dir (the bytes are in the module)', { skip: wasmtime ? false : 'wasmtime is not installed' }, () => {
  const dir = project()
  try {
    assert.equal(run(['build', 'main.tin', '--target', 'wasi', '-o', 'm.wasm'], dir).status, 0)
    rmSync(join(dir, 'prompts'), { recursive: true })
    const r = spawnSync(wasmtime!, ['run', join(dir, 'm.wasm')], { encoding: 'utf8' })
    assert.equal(r.stdout, want, r.stderr)
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('embed in a native executable prints what tin run prints, after the files are gone', { skip: nativeAvailable() ? false : 'wasm2c (wabt) is not installed' }, () => {
  const dir = project()
  try {
    const b = run(['build', 'main.tin', '--native', '-o', 'm'], dir)
    assert.equal(b.status, 0, b.stderr)
    rmSync(join(dir, 'prompts'), { recursive: true })
    rmSync(join(dir, 'data'), { recursive: true })
    const r = spawnSync(join(dir, 'm'), [], { encoding: 'utf8', cwd: tmpdir() })
    assert.equal(r.stdout, want, r.stderr)
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('embed refuses what it should, at the path, with the reason', () => {
  const dir = project()
  try {
    writeFileSync(join(dir, 'big.txt'), Buffer.alloc(8 * 1024 * 1024 + 1, 97))
    symlinkSync('/etc/hosts', join(dir, 'out.txt'))
    const cases: [string, RegExp][] = [
      ['embed("../x")', /^error: embed\("\.\.\/x"\): the path leaves the source’s directory \(\.\.\); embed reads files in this source file’s directory or below it\n --> e\.tin:2:15/],
      ['embed("/etc/hosts")', /the path is absolute/],
      ['embed("nope.md")', /^error: embed\("nope\.md"\): cannot read nope\.md: no such file/],
      ['embed("data/blob.bin")', /^error: embed\("data\/blob\.bin"\): data\/blob\.bin is not UTF-8 text; embedBytes\("data\/blob\.bin"\) gives its bytes/],
      ['embed("pro" + "mpts")', /^error: embed needs the path as a string literal: the file is read when compiling, not when running/],
      ['embed("p{1}")', /needs the path as a string literal/],
      ['embed("out.txt")', /out\.txt is a link to a file outside the source’s directory/],
      ['embed("prompts")', /cannot read prompts: it is a directory/],
      ['embed("")', /the path is empty/],
      ['embedBytes("big.txt").len', /big\.txt is 8388609 bytes; embed holds up to 8 MiB \(8388608 bytes\)/],
    ]
    for (const [e, re] of cases) {
      writeFileSync(join(dir, 'e.tin'), `fn main() {\n  print(${e})\n}\n`)
      const r = run(['check', 'e.tin'], dir)
      assert.equal(r.status, 1, e)
      assert.match(r.stderr, re, e)
    }
    // tin fix turns embed of a binary file into embedBytes
    writeFileSync(join(dir, 'e.tin'), 'fn main() {\n  let b = embed("data/blob.bin")\n  print(b.len)\n}\n')
    const j = JSON.parse(run(['check', 'e.tin', '--json'], dir).stdout)
    assert.equal(j.diagnostics[0].fix.text, 'embedBytes')
    // a program's own embed() wins
    writeFileSync(join(dir, 'e.tin'), 'fn embed(s: string): string => s + "!"\n\nfn main() {\n  print(embed("../anything"))\n}\n')
    assert.equal(run(['run', 'e.tin', '--no-env-file'], dir).stdout, '../anything!\n')
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})
