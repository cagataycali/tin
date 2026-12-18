// `tin test` in the native tin (compiler/testrun.tin): the same lines, exit codes, refusals and snapshot files as the
// Node tin, with no node on the PATH. Only the times differ.
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { cpSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join, relative } from 'node:path'
import { fileURLToPath } from 'node:url'
import { nativeAvailable } from '../src/native.ts'
import { nativeTinc } from './tinc-native.ts'

const root = join(dirname(fileURLToPath(import.meta.url)), '..')
const tin = join(root, 'bin/tin')
const skip = nativeAvailable() ? false : 'wasm2c (wabt) is not installed'

const times = (s: string) => s.replace(/\([0-9.]+ ms\)/g, '(T ms)').replace(/"ms":[0-9.]+/g, '"ms":T')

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

/** tin test and the native tinc test, each in its own copy of `from`: same output, status and files afterwards. */
function same(from: string, args: string[], extra: Record<string, string> = {}, input = '', cwd = '.') {
  const t = nativeTinc()
  const [a, b] = [mkdtempSync(join(tmpdir(), 'tin-test-node-')), mkdtempSync(join(tmpdir(), 'tin-test-native-'))]
  cpSync(from, a, { recursive: true })
  cpSync(from, b, { recursive: true })
  const env = { ...t.env, ...extra }
  const node = spawnSync(process.execPath, [tin, 'test', ...args], { cwd: join(a, cwd), encoding: 'utf8', input, env: { ...env, PWD: join(a, cwd), PATH: process.env.PATH! } })
  const native = spawnSync(t.exe, ['test', ...args], { cwd: join(b, cwd), encoding: 'utf8', input, env: { ...env, PWD: join(b, cwd), TINC_AS: 'tin' } })
  const what = `${args.join(' ')} ${JSON.stringify(extra)}`
  assert.equal(times(native.stdout), times(node.stdout), `${what}\n${native.stderr}`)
  assert.equal(native.stderr, node.stderr, what)
  assert.equal(native.status, node.status, what)
  assert.deepEqual(tree(b), tree(a), `${what}: the files afterwards`)
  return native
}

test('native tin test: every Learn test file, as tin test runs it', { skip }, () => {
  const learn = join(root, 'examples/learn')
  let n = 0
  for (const d of readdirSync(learn)) for (const f of readdirSync(join(learn, d))) {
    if (!f.endsWith('.test.tin')) continue
    const m = readFileSync(join(learn, d, f), 'utf8').match(/^\/\/ run: --replay (\S+)/)
    same(join(learn, d), [f, ...(m ? ['--replay', join(root, m[1])] : [])])
    n++
  }
  assert.ok(n >= 10, String(n))
})

const EDGE = `guarded tool fn wipe(path: string): string => "wiped {path}"
/// Boom.
tool fn boom(n: int): int => n / 0
agent B {
  model: "mock"
  tools: [wipe]
}
agent C {
  model: "mock"
  tools: [boom]
}
fn deep(n: int): int => deep(n + 1) + 1
fn sq(x: int): int => x * x
fn zero(): int => 0
test "prints and fails" {
  print("one")
  eprint("on stderr")
  print("two ünï 😀")
  assertEq("a\\nb", "a\\nc")
}
test "passes with output" { print("hi") }
test "panic" { panic("boom\\nsecond line") }
test "index" { let xs = [1]; print(xs[zero() + 3]) }
test "division" { print(1 / zero()) }
test "overflow" { var x = 2147483647; x += 1; print(x) }
test "recursion" { print(deep(0)) }
test "unwrap" { let n: Option<int> = None; print(n.unwrap()) }
test "exit zero" { exit(0) }
test "exit three" { exit(3) }
test "input" { print(input("? ")) }
test "guarded" {
  print(B("wipe \\"/x\\""))
  match approve wipe("/y") {
    Ok(s) => print(s)
    Err(e) => assertEq(e, "x")
  }
}
test "tool panic" { assertEq(C("boom 3"), "x") }
test "env" { assertEq(env("HELLO"), "world") }
test "tasks" {
  let a = spawn sq(3)
  let b = spawn sq(4)
  assertEq(await a + await b, 25)
}
test "clock" {
  fakeClock(0.0)
  let t = now()
  sleep(5s)
  assertEq(now() - t, 5s)
}
test.skip "never" { panic("no") }
test "assert message" { assert(1 > 2) }
test "snap" {
  assertSnapshot([1, 2, 3])
  assertSnapshot("line\\n\\n== odd\\n| x")
}
`

function project(): string {
  const d = mkdtempSync(join(tmpdir(), 'tin-test-src-'))
  mkdirSync(join(d, 'sub'))
  mkdirSync(join(d, 'deps'))
  writeFileSync(join(d, 'edge.tin'), EDGE)
  writeFileSync(join(d, 'only.tin'), 'test "a" { assert(true) }\ntest.only "b \\"quoted\\"" { assert(true) }\ntest.skip "c" { assert(false) }\n')
  writeFileSync(join(d, 'sub/s.tin'), 'test "in sub" { assertSnapshot(1) }\n')
  writeFileSync(join(d, 'deps/d.tin'), 'test "deps are not run" { assert(false) }\n')
  writeFileSync(join(d, 'broken.tin'), 'test "x" { let y: int = "s" }\n')
  writeFileSync(join(d, 'none.tin'), 'fn main() {}\n')
  writeFileSync(join(d, 'tin.toml'), '[package]\nname = "p"\n')
  writeFileSync(join(d, '.env'), 'HELLO=world\n')
  return d
}

test('native tin test: results, panics, filters, --json, only / skip and a whole project, as tin test', { skip }, () => {
  const d = project()
  for (const args of [['edge.tin'], ['edge.tin', '--json'], ['edge.tin', '--filter', 'snap'], ['edge.tin', '--filter', 'nothing'], ['only.tin'], ['only.tin', '--json'], ['none.tin'], ['broken.tin'], ['broken.tin', '--json'], ['missing.tin'], ['edge.tin', '--no-env-file', '--filter', 'env']]) same(d, args)
  for (const args of [[], ['sub'], ['--filter', 'snap'], ['--filter', 'zzz'], ['--json', '--filter', 'b']]) same(d, args)
  // from a folder inside the project: tin.toml above it names the root
  same(d, [], {}, '', 'sub')
})

test('native tin test never asks: a guarded call is refused unless --yes or TIN_APPROVE says so, whatever is typed', { skip }, () => {
  const d = project()
  for (const [args, env] of [[[], {}], [['--yes'], {}], [[], { TIN_APPROVE: 'wipe' }], [[], { TIN_APPROVE: 'all' }], [[], { TIN_APPROVE: 'none' }], [[], { TIN_APPROVE: '' }]] as [string[], Record<string, string>][]) {
    const r = same(d, ['edge.tin', '--filter', 'guarded', ...args], env, 'y\ny\n')
    const approved = args.includes('--yes') || env.TIN_APPROVE === 'wipe' || env.TIN_APPROVE === 'all'
    assert.equal(r.stdout.includes('✔ guarded'), approved, JSON.stringify([args, env]))
  }
  // and the run that follows a --yes run asks again: the cache keeps two different executables
  same(d, ['edge.tin', '--filter', 'guarded', '--yes'])
  assert.match(same(d, ['edge.tin', '--filter', 'guarded']).stdout, /✖ guarded/)
})

test('native tin test keeps snapshots as tin test does: written, changed, --update, CI, and the entries of tests that did not run', { skip }, () => {
  const d = mkdtempSync(join(tmpdir(), 'tin-snap-'))
  mkdirSync(join(d, '__snapshots__'))
  writeFileSync(join(d, 's.tin'), 'test "one" { assertSnapshot("new value") }\ntest "two" { assertSnapshot(2) }\ntest "fails after" {\n  assertSnapshot("kept?")\n  panic("x")\n}\ntest "fresh" { assertSnapshot("fresh") }\n')
  writeFileSync(join(d, '__snapshots__/s.tin.snap'), '# tin snapshots: each entry is the text a test passed to assertSnapshot. tin test writes new ones;\n# tin test --update rewrites changed ones. Commit this file.\n# for s.tin\n\n== one #1\n| old value\n\n== two #1\n| 2\n\n== two #2\n| gone with --update\n\n== other #1\n| kept\n')
  for (const [args, env] of [[[], {}], [['--json'], {}], [['--update'], {}], [['--update', '--filter', 'two'], {}], [['--update', '--json'], {}], [[], { CI: 'true' }], [[], { CI: 'false' }]] as [string[], Record<string, string>][]) same(d, ['s.tin', ...args], env)
})

test('native tin test --replay: no model and no network; a mismatch is that test’s failure, as under tin test', { skip }, () => {
  const d = mkdtempSync(join(tmpdir(), 'tin-replay-'))
  writeFileSync(join(d, 'r.tin'), 'agent A { model: "openai:m" }\ntest "mismatch" { print(A("hi")) }\ntest "dice" { print(random()) }\ntest "try" { assert(A.try("x").isErr()) }\ntest "input replayed" { assertEq(input("name? "), "Ada") }\n')
  writeFileSync(join(d, 't.json'), '{"version":1,"model":[],"fetch":[],"input":["Ada"],"random":[]}')
  for (const args of [['--replay', 't.json'], ['--replay', 't.json', '--json'], ['--replay', 'no.json']]) same(d, ['r.tin', ...args])
})

test('native tin test stops on a flag it does not act on, running nothing', { skip }, () => {
  const t = nativeTinc()
  const d = mkdtempSync(join(tmpdir(), 'tin-flag-'))
  writeFileSync(join(d, 'a.tin'), 'test "writes" { writeFile("ran", "1").unwrap() }\n')
  for (const [flag, status] of [['--bogus', 2], ['--record', 2], ['--trace', 2], ['--target', 3]] as [string, number][]) {
    const r = spawnSync(t.exe, ['test', 'a.tin', flag], { cwd: d, encoding: 'utf8', env: { ...t.env, PWD: d } })
    assert.equal(r.status, status, `${flag}: ${r.stderr}`)
    assert.equal(r.stdout, '')
  }
  assert.ok(!existsSync(join(d, 'ran')))
})
