// The command line: `tin new`, help and mistyped commands.

import { test } from 'node:test'
import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { scaffold } from '../src/scaffold.ts'
import { lines } from './helpers.ts'

const tin = join(import.meta.dirname, '..', 'bin', 'tin')
const sh = (...args: string[]) => spawnSync(process.execPath, [tin, ...args], { encoding: 'utf8', input: '' })

function withTmp(fn: (dir: string) => Promise<void> | void) {
  return async () => {
    const dir = mkdtempSync(join(tmpdir(), 'tin-new-'))
    try {
      await fn(dir)
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  }
}

test('tin new: the agent template compiles, runs offline and denies its guarded tool', withTmp(async (dir) => {
  const { files } = scaffold(join(dir, 'hello'))
  assert.deepEqual(files.sort(), ['.gitignore', 'README.md', 'main.tin'])
  const out = await lines(readFileSync(join(dir, 'hello', 'main.tin'), 'utf8'))
  assert.ok(out.includes('mood: Calm, next: start with the README'), out.join('\n'))
  assert.match(out.at(-1)!, /not approved/)
}))

test('tin new --plain: hello world', withTmp(async (dir) => {
  scaffold(join(dir, 'plain'), 'plain')
  assert.equal((await lines(readFileSync(join(dir, 'plain', 'main.tin'), 'utf8')))[0], 'Hello, plain!')
}))

test('tin new: refuses bad names and non-empty directories', withTmp((dir) => {
  assert.throws(() => scaffold(join(dir, '9lives')), /not a good project name/)
  scaffold(join(dir, 'taken'))
  assert.throws(() => scaffold(join(dir, 'taken')), /not empty/)
  assert.equal(readdirSync(dir).length, 1)
}))

test('cli: tin new end to end, and its next step works', withTmp((dir) => {
  const made = sh('new', join(dir, 'demo'))
  assert.equal(made.status, 0, made.stderr)
  assert.match(made.stdout, /tin run main\.tin/)
  const ran = sh('run', join(dir, 'demo', 'main.tin'))
  assert.equal(ran.status, 0, ran.stderr)
  assert.match(ran.stdout, /mood: Calm/)
}))

test('cli: tin test passes on a fresh project', withTmp((dir) => {
  for (const extra of [[], ['--plain']]) {
    const name = join(dir, extra.length ? 'plain' : 'agent')
    assert.equal(sh('new', name, ...extra).status, 0)
    const r = sh('test', join(name, 'main.tin'))
    assert.equal(r.status, 0, r.stdout + r.stderr)
    assert.match(r.stdout, /passed, 0 failed/)
  }
}))

test('cli: --help lists every command, and a typo gets a suggestion', () => {
  const help = sh('--help')
  assert.equal(help.status, 0)
  for (const c of ['new', 'run', 'test', 'check', 'fix', 'fmt', 'tools', 'caps', 'build']) assert.match(help.stdout, new RegExp(`tin ${c} `))
  const typo = sh('rnu', 'x.tin')
  assert.equal(typo.status, 2)
  assert.match(typo.stderr, /did you mean 'tin run'\?/)
})

test('cli: a reader closing the pipe early is not a crash', withTmp((dir) => {
  // far more than a pipe buffer, with pauses, so `head` is gone while tin is still writing
  const file = join(dir, 'loud.tin')
  writeFileSync(file, 'fn main() {\n  for i in 0..400 {\n    print("line {i} ................................................................")\n    if i % 50 == 0 { sleep(5ms) }\n  }\n}\n')
  const r = spawnSync('sh', ['-c', `"${process.execPath}" "${tin}" run "${file}" | head -1; echo "tin exit: \${PIPESTATUS:-ok}"`], { encoding: 'utf8' })
  assert.doesNotMatch(r.stderr, /EPIPE|Unhandled/, r.stderr)
  assert.match(r.stdout, /^line 0 /)
}))

test('cli: an extern returning a Buffer where Tin wants a string is decoded as UTF-8', withTmp((dir) => {
  writeFileSync(join(dir, 'note.txt'), 'héllo from a file\nsecond line\n')
  const file = join(dir, 'read.tin')
  writeFileSync(file, `import js "node:fs"\nextern fn readFileSync(path: string): string\nfn main() { print(readFileSync("${join(dir, 'note.txt')}").split("\\n")[0]) }\n`)
  const r = sh('run', file)
  assert.equal(r.status, 0, r.stderr)
  assert.equal(r.stdout.trim(), 'héllo from a file')
}))

test('cli: two files may declare the same extern fn; different signatures are an error', withTmp((dir) => {
  writeFileSync(join(dir, 'lib.tin'), 'import js "node:path"\nextern fn basename(p: string): string\nfn short(p: string): string => basename(p)\n')
  const main = join(dir, 'main.tin')
  writeFileSync(main, 'import "./lib.tin"\nimport js "node:path"\nextern fn basename(p: string): string\nfn main() {\n  print(basename("/a/b.tin"))\n  print(short("/x/y.tin"))\n}\n')
  const ok = sh('run', main)
  assert.equal(ok.status, 0, ok.stderr)
  assert.equal(ok.stdout, 'b.tin\ny.tin\n')
  writeFileSync(main, 'import "./lib.tin"\nimport js "node:path"\nextern fn basename(p: string, n: int): string\nfn main() { print(basename("/a/b.tin", 1)) }\n')
  const bad = sh('check', main)
  assert.equal(bad.status, 1)
  assert.match(bad.stderr, /declared again as an extern fn with a different signature/)
}))

test('tin fix: inserted stubs are listed, because they compile but panic', withTmp((dir) => {
  const f = join(dir, 'a.tin')
  writeFileSync(f, 'trait Shape { fn area(s: Self): float }\ntype Tri = { b: float }\nfn twice<T: Shape>(x: T): float => 2.0 * x.area()\nfn main() { print(twice(Tri { b: 1.0 })) }\n')
  const r = sh('fix', f)
  assert.equal(r.status, 0, r.stderr)
  assert.match(r.stdout, /compiles after 1 fix\(es\)/)
  assert.match(r.stdout, /1 stub\(s\) panic until you write them: Tri\.area/)
  assert.match(readFileSync(f, 'utf8'), /fn Tri\.area\(s: Tri\): float/)
}))

test('cli: tin check reports every independent error, text and --json', withTmp((dir) => {
  const f = join(dir, 'fx.tin')
  writeFileSync(f, 'type P = { x: int }\nfn main() {\n  let a = P { x: 1 }\n  let n: int = "s"\n  print(a.lenn)\n  let ok: string = 5\n}\n')
  const r = sh('check', f)
  assert.equal(r.status, 1)
  assert.equal((r.stderr.match(/^error:/gm) ?? []).length, 3, r.stderr)
  assert.match(r.stderr, /3 errors\n$/)
  assert.match(r.stderr, /fx\.tin:6:20/)
  const j = JSON.parse(sh('check', f, '--json').stdout)
  assert.deepEqual(j.diagnostics.map((d: any) => d.line), [4, 5, 6])
  assert.equal(j.diagnostics[2].fix.text, 'str(5)')
}))

test('tin run: a panic says which functions it happened in, innermost first', withTmp((dir) => {
  // repro (QA): `panic: integer overflow` with no hint of where, in a 4-deep call chain
  const f = join(dir, 'where.tin')
  writeFileSync(f, [
    'type P = { a: int }',
    'fn P.bump(p: P): int => p.a * 1000000',
    'fn deep(n: int): int => if n == 0 { [P { a: 5000 }].map(p => p.bump())[0] } else { deep(n - 1) }',
    'fn main() {',
    '  for i in 0..2 { print(deep(3)) }',
    '}',
  ].join('\n'))
  const r = sh('run', f)
  assert.equal(r.status, 1)
  assert.equal(r.stderr.trim(), ['panic: integer overflow at line 2:25', '  in P.bump', '  in a lambda in deep', '  in map<P, int>', '  in deep (4 calls)', '  in main'].join('\n'))
}))

test('tin fix: values and arms it makes up are listed as placeholders, never silent', withTmp((dir) => {
  const f = join(dir, 'p.tin')
  writeFileSync(f, 'type P = { x: float, y: float, name: string }\ntype L = | Red | Amber | Green\nfn main() {\n  let p = P { x: 1.0 }\n  print(match Red { Red => "stop" })\n  print(p)\n}\n')
  const r = sh('fix', f)
  assert.equal(r.status, 0, r.stderr)
  assert.match(r.stdout, /compiles after 3 fix\(es\); 3 of them made something up, check them:/)
  // a missing field is a panic, not a made-up value (newcomer report 2026-11-28)
  assert.match(r.stdout, /line 4: P\.y: it panics until you give it a value/)
  assert.match(r.stdout, /line 4: P\.name: it panics until you give it a value/)
  assert.doesNotMatch(readFileSync(f, 'utf8'), /y: 0\.0|name: ""/)
  assert.match(r.stdout, /line 5: Amber, Green: arms that panic until you write them/)
  const g = join(dir, 'g.tin')
  writeFileSync(g, 'type P = { x: float, y: float }\nfn main() { print(P { x: 1.0 }) }\n')
  const json = JSON.parse(sh('check', g, '--json').stdout)
  assert.match(json.diagnostics[0].fix.placeholder, /P\.y: it panics/)
}))

test('tin run: a stack overflow trace says its call count is a lower bound', withTmp((dir) => {
  const f = join(dir, 'deep.tin')
  writeFileSync(f, 'fn depth(n: int): int => if n == 0 { 0 } else { 1 + depth(n - 1) }\nfn main() { print(depth(10000000)) }\n')
  const r = sh('run', f)
  assert.equal(r.status, 1)
  assert.match(r.stderr, /stack overflow[^\n]*\n  in depth \(\d+\+ calls\)\n  \.\.\.\n?$/)
}))

test('tin check: a name defined twice says where the other one is, also across files (QA repro)', withTmp((dir) => {
  // repro: an imported file and main.tin both defining helper() said only "'helper' is already defined"
  writeFileSync(join(dir, 'u.tin'), 'fn helper(): int => 1\n')
  writeFileSync(join(dir, 'main.tin'), 'import "./u.tin"\nfn helper(): int => 2\nfn main() { print(helper()) }\n')
  const r = sh('check', join(dir, 'main.tin'))
  assert.equal(r.status, 1)
  assert.match(r.stderr, /'helper' is already defined/)
  assert.match(r.stderr, /the other one is at [^\n]*main\.tin:2/)
  assert.match(r.stderr, /import one of the files as a name/)
  writeFileSync(join(dir, 'one.tin'), 'fn f(): int => 1\nfn g(): int => 2\nfn f(): int => 3\nfn main() {}\n')
  const s = sh('check', join(dir, 'one.tin'))
  assert.match(s.stderr, /the other one is at [^\n]*one\.tin:1/)
  assert.doesNotMatch(s.stderr, /as x/)
}))

test('tin run: a panic in a spawned task names the task, not runtime internals', withTmp((dir) => {
  // repro: the trace read "in work / in main$task8 / in invoke0 / ..."
  const f = join(dir, 'task.tin')
  writeFileSync(f, 'fn work(n: int): int {\n  sleep(1ms)\n  if n == 3 { panic("three failed") }\n  n\n}\nfn main() {\n  let t = spawn work(3)\n  print(await t)\n}\n')
  const r = sh('run', f)
  assert.equal(r.status, 1)
  assert.equal(r.stderr.trim(), 'panic: three failed\n  in work\n  in a task spawned in main')
}))
