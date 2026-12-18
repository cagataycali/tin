// tin test --target wasi [--preview1] and tin test --native: the tests built into a WASI module or a native
// executable with a main that runs one test by index, run once per test (a fresh process each, as tin test gives each a
// fresh instance), with the same report as the JS runner: human and --json (a failed assertEq's call/expected/actual too).
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { mkdtempSync, writeFileSync } from 'node:fs'
import { homedir, tmpdir } from 'node:os'
import { join } from 'node:path'
import { nativeAvailable } from '../src/native.ts'

const tin = join(import.meta.dirname, '..', 'bin', 'tin')
const wasmtime = [join(homedir(), '.wasmtime/bin/wasmtime'), 'wasmtime'].find((p) => spawnSync(p, ['--version']).status === 0)
const SRC = `fn add(a: int, b: int): int => a + b

fn main() {
  print("the program's own main does not run in a test build")
}

test "adds" {
  assertEq(add(1, 2), 3)
}

test "prints, then fails" {
  print("about to fail")
  assertEq(add(1, 2), 4)
}

test.skip "later" {
  assertEq(0, 1)
}

test "an index out of bounds" {
  let xs = [1, 2]
  print(xs[5])
}

test "tasks and sleep" {
  let t = spawn add(2, 2)
  sleep(1ms)
  assertEq(await t, 4)
}
`
const strip = (s: string) => s.replace(/ \(\d+(\.\d+)? ms\)/g, '')
const jsonStrip = (s: string) => s.trimEnd().split('\n').map((l) => { const j = JSON.parse(l); delete j.ms; return j })

function project() {
  const d = mkdtempSync(join(tmpdir(), 'tin-target-'))
  writeFileSync(join(d, 't.tin'), SRC)
  return d
}
const run = (args: string[], cwd: string) => spawnSync(process.execPath, [tin, 'test', 't.tin', '--no-env-file', ...args], { cwd, encoding: 'utf8', env: { ...process.env, NO_COLOR: '1' } })

test('tin test under the JS host: the reference report', () => {
  const r = run([], project())
  assert.equal(r.status, 1)
  assert.equal(strip(r.stdout), `✔ adds
✖ prints, then fails
    assertEq(add(1, 2), 4): expected 4, got 3
    | about to fail
- later (skipped)
✖ an index out of bounds
    index 5 is out of bounds for an array of length 2 at line 22:9
✔ tasks and sleep

2 passed, 2 failed, 1 skipped
`)
})

for (const [name, flags, skip] of [
  ['--target wasi', ['--target', 'wasi'], wasmtime ? false : 'wasmtime is not installed'],
  ['--target wasi --preview1', ['--target', 'wasi', '--preview1'], wasmtime ? false : 'wasmtime is not installed'],
  ['--native', ['--native'], nativeAvailable() ? false : 'wasm2c (wabt) is not installed'],
] as const) {
  test(`tin test ${name} prints the JS host's report, and the same --json`, { skip }, () => {
    const d = project()
    const js = run([], d)
    const r = run([...flags], d)
    assert.equal(r.status, js.status)
    assert.equal(strip(r.stdout), strip(js.stdout))
    assert.deepEqual(jsonStrip(run([...flags, '--json'], d).stdout), jsonStrip(run(['--json'], d).stdout))
  })
}
