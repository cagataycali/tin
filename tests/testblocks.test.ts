// `test "name" { ... }` blocks and the pieces `tin test` is built from.

import { test } from 'node:test'
import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { compile, CompileError } from '../src/compiler.ts'
import { describeError, instantiate } from '../src/runtime.ts'
import { runTin } from './helpers.ts'

const root = join(dirname(fileURLToPath(import.meta.url)), '..')

/** Run every test block the way `tin test` does: a fresh instance each. */
async function runTests(src: string): Promise<Record<string, string>> {
  const { wasm, meta } = compile(src, 'test.tin', { tests: true })
  const results: Record<string, string> = {}
  for (const t of meta.tests ?? []) {
    try {
      const instance = await instantiate(wasm)
      await instance.run(t.export)
      results[t.name] = 'pass'
    } catch (e) {
      results[t.name] = describeError(e)
    }
  }
  return results
}

test('test blocks pass and fail independently', async () => {
  const results = await runTests(`
fn double(n: int): int => n * 2
test "passes" { assertEq(double(4), 8) }
test "fails" { assertEq(double(4), 9) }
test "compares structures" { assertEq([Some(1), None], [Some(1), None]) }
test "structures differ" { assertEq([1, 2], [1, 3]) }
test "assert" { assert(double(1) == 3, "doubling one") }
test "panics" { panic("boom") }
test "passes after a failure" { assertEq("a" + "b", "ab") }
`)
  assert.deepEqual(results, {
    passes: 'pass',
    fails: 'assertEq(double(4), 9): expected 9, got 8',
    'compares structures': 'pass',
    'structures differ': 'assertEq([1, 2], [1, 3]): expected [1, 3], got [1, 2]',
    assert: 'assertion failed: doubling one',
    panics: 'boom',
    'passes after a failure': 'pass',
  })
})

test('a test waits for the tasks it spawned, and a failing task fails it', async () => {
  const results = await runTests(`
fn later(ok: bool) {
  sleep(10ms)
  if !ok { panic("task failed") }
}
test "waits" { spawn later(true) }
test "task fails" { spawn later(false) }
`)
  assert.deepEqual(results, { waits: 'pass', 'task fails': 'task failed' })
})

test('each test starts from a fresh program', async () => {
  const results = await runTests(`
agent A { model: "mock" }
test "first" {
  A("one")
  assertEq(A.turns(), 1)
}
test "second" {
  A("two")
  assertEq(A.turns(), 1)
}
`)
  assert.deepEqual(results, { first: 'pass', second: 'pass' })
})

test('test blocks are type-checked even when the program is only run', async () => {
  const r = await runTin('test "broken" { let n: int = "text" }\nfn main() { print("ran") }')
  assert.equal(r.kind, 'compile')
  assert.match(r.error!, /expected int, found string/)
  assert.equal((await runTin('test "fine" { assertEq(1, 1) }\nfn main() { print("ran") }')).out, 'ran\n')
})

test('a file of tests needs no main under tin test, and says so under tin run', async () => {
  const src = 'test "only" { assertEq(1, 1) }'
  assert.deepEqual(await runTests(src), { only: 'pass' })
  assert.throws(() => compile(src), (e: unknown) => e instanceof CompileError && /no `fn main\(\)`/.test(e.message) && /run it with `tin test`/.test(e.message))
})

test('test names are unique and plain', () => {
  assert.throws(() => compile('test "a" {}\ntest "a" {}\nfn main() {}'), /already a test named "a"/)
  assert.throws(() => compile('test "n {1}" {}\nfn main() {}'), /cannot contain \{interpolation\}/)
})

test('`test` is still an ordinary name everywhere else', async () => {
  assert.equal((await runTin('fn test(n: int): int => n + 1\nfn main() {\n  let test2 = test(1)\n  print(test2)\n}')).out, '2\n')
})

test('a test cannot reach guarded code either', () => {
  assert.throws(() => compile('guarded fn wipe(): string => "gone"\ntest "sneaky" { print(wipe()) }\nfn main() {}'), /guarded/)
})

test('the tin test command reports results and sets the exit code', () => {
  const tin = (file: string) => {
    try {
      return { code: 0, out: execFileSync(process.execPath, [join(root, 'bin/tin'), 'test', file], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }) }
    } catch (e: any) {
      return { code: e.status as number, out: String(e.stdout) + String(e.stderr) }
    }
  }
  const ok = tin(join(root, 'examples/16-tests.tin'))
  assert.equal(ok.code, 0)
  assert.match(ok.out, /✔ a cart adds up/)
  assert.match(ok.out, /4 passed, 0 failed/)
  const none = tin(join(root, 'examples/01-hello.tin'))
  assert.equal(none.code, 1)
  assert.match(none.out, /no tests/)
})
