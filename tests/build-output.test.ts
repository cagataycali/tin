// A build never writes over a source file or over a file it did not make: `-o main.tin` once replaced the program with
// a wasm module (newcomer report 2026-11-28, DEVX 1). The same rule for --record and `tin doc -o`, in both compilers.
// Replaced: nothing, an empty file, /dev/null, and what a build leaves (a .wasm module, an executable, a tape, a page).

import { test } from 'node:test'
import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { existsSync, linkSync, mkdirSync, mkdtempSync, readFileSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { nativeAvailable } from '../src/native.ts'
import { nativeTinc } from './tinc-native.ts'

const root = join(dirname(fileURLToPath(import.meta.url)), '..')
const skip = nativeAvailable() ? false : 'wasm2c (wabt) is not installed'

const FILES: Record<string, string> = {
  'main.tin': 'import "./lib.tin"\nfn main() { print(greeting() + embed("data.txt")) }\n',
  'lib.tin': 'fn greeting(): string => "my work "\n',
  'data.txt': 'in data\n',
  'README.md': '# notes\n',
  'page.wasm.txt': 'not a module\n',
}

type Run = (dir: string, args: string[]) => { status: number | null; out: string }

function project(): string {
  const dir = mkdtempSync(join(tmpdir(), 'tin-out-'))
  for (const [name, text] of Object.entries(FILES)) writeFileSync(join(dir, name), text)
  symlinkSync('main.tin', join(dir, 'soft'))
  linkSync(join(dir, 'lib.tin'), join(dir, 'hard'))
  // a program whose name has no .tin: the default output name is the file itself
  writeFileSync(join(dir, 'tool'), 'fn main() { print("tool") }\n')
  return dir
}

const untouched = (dir: string, why: string) => {
  for (const [name, text] of Object.entries(FILES)) assert.equal(readFileSync(join(dir, name), 'utf8'), text, `${why}: ${name} was changed`)
  assert.equal(readFileSync(join(dir, 'tool'), 'utf8'), 'fn main() { print("tool") }\n', `${why}: tool was changed`)
}

function refuses(run: Run, dir: string, args: string[], said: RegExp) {
  const r = run(dir, args)
  untouched(dir, args.join(' '))
  assert.equal(r.status, 2, `${args.join(' ')}: ${r.out}`)
  assert.match(r.out, said, args.join(' '))
}

const SOURCE = /not writing .*: .*(Tin source|part of this build)/
const OTHER = /not writing .*: it exists and is not/

function suite(name: string, how: () => Run, opts: { skip: string | false }) {
  for (const [kind, flags] of [['wasm', []], ['native', ['--native']], ['wasi', ['--target', 'wasi']]] as const) {
    test(`${name}: build ${kind} refuses to write over a source or another file`, opts, () => {
      const run = how()
      const dir = project()
      for (const out of ['main.tin', './main.tin', 'lib.tin', 'new.tin', 'MAIN.TIN', 'tin.toml', 'soft', 'hard', 'data.txt']) refuses(run, dir, ['build', 'main.tin', ...flags, '-o', out], SOURCE)
      for (const out of ['README.md', 'page.wasm.txt']) refuses(run, dir, ['build', 'main.tin', ...flags, '-o', out], OTHER)
      assert.ok(!existsSync(join(dir, 'new.tin')) && !existsSync(join(dir, 'tin.toml')))
    })
    test(`${name}: build ${kind} replaces its own output, an empty file and a new name`, opts, () => {
      const run = how()
      const dir = project()
      writeFileSync(join(dir, 'empty'), '')
      for (const out of ['app.bin', 'app.bin', 'empty', 'sub/dir/app']) {
        const r = run(dir, ['build', 'main.tin', ...flags, '-o', out])
        assert.equal(r.status, 0, r.out)
      }
      untouched(dir, 'a good build')
    })
  }
  test(`${name}: the default output name never lands on the source`, opts, () => {
    const run = how()
    const dir = project()
    refuses(run, dir, ['build', 'tool', '--native'], SOURCE)
    // README.md is not what a build of tool makes, so tool.wasm next to it is fine
    assert.equal(run(dir, ['build', 'tool']).status, 0)
    mkdirSync(join(dir, 'p'))
    writeFileSync(join(dir, 'p', 'notes.tin'), 'fn main() {}\n')
    writeFileSync(join(dir, 'p', 'notes'), 'keep me\n')
    refuses(run, join(dir), ['build', 'p/notes.tin', '--native', '-o', 'p/notes'], OTHER)
    assert.equal(readFileSync(join(dir, 'p', 'notes'), 'utf8'), 'keep me\n')
  })
  test(`${name}: /dev/null takes a build`, opts, () => {
    const r = how()(project(), ['build', 'main.tin', '-o', '/dev/null'])
    assert.equal(r.status, 0, r.out)
  })
  test(`${name}: --record refuses a source or another file, and replaces a tape`, opts, () => {
    const run = how()
    const dir = project()
    refuses(run, dir, ['run', 'main.tin', '--record', 'main.tin'], SOURCE)
    refuses(run, dir, ['run', 'main.tin', '--record', 'lib.tin'], SOURCE)
    refuses(run, dir, ['run', 'main.tin', '--record', 'README.md'], OTHER)
    for (let i = 0; i < 2; i++) {
      const r = run(dir, ['run', 'main.tin', '--record', 'tape.json'])
      assert.equal(r.status, 0, r.out)
    }
    untouched(dir, 'a recorded run')
  })
  test(`${name}: --speaker never writes over a source`, opts, () => {
    const run = how()
    const dir = project()
    const r = run(dir, ['run', 'main.tin', '--speaker', 'lib.tin'])
    untouched(dir, '--speaker lib.tin')
    // the native tin has no --speaker at all: it says so (3) before it would write anything
    assert.ok(r.status === 2 || r.status === 3, r.out)
  })
  test(`${name}: tin doc -o writes pages, replaces its own, and leaves another index.html alone`, opts, () => {
    const run = how()
    const dir = project()
    writeFileSync(join(dir, 'index.html'), '<h1>my site</h1>\n')
    refuses(run, dir, ['doc', 'lib.tin', '-o', '.'], OTHER)
    assert.equal(readFileSync(join(dir, 'index.html'), 'utf8'), '<h1>my site</h1>\n')
    assert.ok(!existsSync(join(dir, 'lib.html')), 'nothing is written when one page cannot be')
    for (let i = 0; i < 2; i++) {
      const r = run(dir, ['doc', 'lib.tin', '-o', 'api'])
      assert.equal(r.status, 0, r.out)
    }
  })
}

const node: Run = (dir, args) => {
  const r = spawnSync(join(root, 'bin/tin'), args, { cwd: dir, encoding: 'utf8' })
  return { status: r.status, out: r.stdout + r.stderr }
}
suite('tin (Node)', () => node, { skip })
suite('tin (native)', () => {
  const t = nativeTinc()
  return (dir, args) => {
    const r = spawnSync(t.exe, args, { cwd: dir, encoding: 'utf8', env: { ...t.env, PWD: dir, TINC_AS: 'tin', HOME: t.env.HOME } })
    return { status: r.status, out: r.stdout + r.stderr }
  }
}, { skip })

test('a platform build never wipes a folder it did not make', () => {
  // one level down in its own temporary folder: `-o ..` must never be able to reach anything else
  const dir = join(mkdtempSync(join(tmpdir(), 'tin-dist-')), 'project')
  mkdirSync(dir)
  const app = 'agent Hello { model: "mock" }\nfn main() {}\n'
  writeFileSync(join(dir, 'main.tin'), app)
  writeFileSync(join(dir, 'keep.txt'), 'mine\n')
  mkdirSync(join(dir, 'dist', 'server'), { recursive: true })
  writeFileSync(join(dir, 'dist', 'server', 'notes.md'), 'mine too\n')
  mkdirSync(join(dir, 'src'))
  writeFileSync(join(dir, 'src', 'app.tin'), app)
  for (const args of [['-o', '.'], ['-o', '..'], [], ['-o', 'src'], ['-o', 'keep.txt']]) {
    for (const target of ['server', 'cloudflare']) {
      if (target === 'cloudflare' && !args.length) continue
      const r = node(dir, ['build', 'main.tin', '--target', target, ...args])
      assert.equal(r.status, 2, `${target} ${args.join(' ')}: ${r.out}`)
      assert.match(r.out, /not writing/)
    }
  }
  assert.equal(readFileSync(join(dir, 'main.tin'), 'utf8'), app)
  assert.equal(readFileSync(join(dir, 'keep.txt'), 'utf8'), 'mine\n')
  assert.equal(readFileSync(join(dir, 'dist', 'server', 'notes.md'), 'utf8'), 'mine too\n')
  assert.equal(readFileSync(join(dir, 'src', 'app.tin'), 'utf8'), app)
  // its own output is replaced
  for (const target of ['server', 'cloudflare', 'vercel']) {
    for (let i = 0; i < 2; i++) {
      const r = node(dir, ['build', 'main.tin', '--target', target, '-o', `out-${target}`])
      assert.equal(r.status, 0, `${target} round ${i}: ${r.out}`)
    }
  }
})
