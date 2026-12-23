// tin test as a project runner: no file = every .tin with tests in the project (from the nearest tin.toml),
// a directory = the files under it, --filter picks tests by name; deps/, node_modules/ and hidden directories are skipped.
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { mkdirSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

const tin = join(import.meta.dirname, '..', 'bin', 'tin')
const run = (args: string[], cwd: string) => {
  const r = spawnSync(process.execPath, [tin, ...args], { cwd, encoding: 'utf8', env: { ...process.env, NO_COLOR: '1', CI: '' } }) // (under CI no snapshot is written)
  return { status: r.status, out: r.stdout.replace(/ \(\d+(\.\d+)? ms\)/g, ''), err: r.stderr }
}

function project() {
  const d = mkdtempSync(join(tmpdir(), 'tin-proj-'))
  for (const x of ['lib', 'deps/x', '.hidden', 'node_modules/y']) mkdirSync(join(d, x), { recursive: true })
  writeFileSync(join(d, 'tin.toml'), '[package]\nname = "p"\n')
  writeFileSync(join(d, 'main.tin'), 'fn add(a: int, b: int): int => a + b\n\ntest "adds" {\n  assertEq(add(1, 2), 3)\n}\n\ntest "fails on purpose" {\n  assertEq(add(1, 2), 4)\n}\n')
  writeFileSync(join(d, 'lib/t.tin'), 'fn twice(s: string): string => s + s\n\ntest "twice works" {\n  assertEq(twice("a"), "aa")\n}\n')
  writeFileSync(join(d, 'lib/plain.tin'), 'fn x(): int => 1\n')
  for (const f of ['deps/x/d.tin', '.hidden/h.tin', 'node_modules/y/n.tin']) writeFileSync(join(d, f), 'test "not mine" {\n  assert(false, "ran a dependency\'s test")\n}\n')
  return d
}

test('tin test with no file runs every file with tests in the project, from any directory in it', () => {
  const d = project()
  const want = '\nlib/t.tin\n✔ twice works\n\nmain.tin\n✔ adds\n✖ fails on purpose\n    assertEq(add(1, 2), 4): expected 4, got 3\n\n2 passed, 1 failed in 2 files\n'
  const r = run(['test'], d)
  assert.equal(r.status, 1)
  assert.equal(r.out, want)
  // from lib/, the project is still the one tin.toml names; the paths are written from where tin runs
  const sub = run(['test'], join(d, 'lib'))
  assert.equal(sub.out, want.replace('\nlib/t.tin', '\nt.tin').replace('\nmain.tin', '\n../main.tin'))
})

test('tin test dir/ runs that directory; --filter picks tests by name; a file that does not compile fails the run', () => {
  const d = project()
  const lib = run(['test', 'lib'], d)
  assert.equal(lib.status, 0)
  assert.equal(lib.out, '\nlib/t.tin\n✔ twice works\n\n1 passed, 0 failed in 1 file\n')
  const f = run(['test', '--filter', 'adds'], d)
  assert.equal(f.status, 0)
  assert.equal(f.out, '\nmain.tin\n✔ adds\n\n1 passed, 0 failed in 1 file\n')
  const none = run(['test', '--filter', 'zzz'], d)
  assert.equal(none.status, 1)
  assert.equal(none.err, "tin test: no test name contains 'zzz' in 2 files\n")
  // one file: --filter too
  assert.equal(run(['test', 'main.tin', '--filter', 'adds'], d).status, 0)
  assert.match(run(['test', 'main.tin', '--filter', 'zzz'], d).err, /main\.tin: no test name contains 'zzz' \(tests: "adds", "fails on purpose"\)/)
  writeFileSync(join(d, 'lib/bad.tin'), 'test "broken" {\n  assertEq(nope(), 1)\n}\n')
  const bad = run(['test', 'lib'], d)
  assert.equal(bad.status, 1)
  assert.match(bad.err, /unknown function 'nope'/)
  assert.match(bad.out, /1 passed, 0 failed, 1 file did not compile in 1 file\n$/)
})

test('no tests anywhere: a clear message', () => {
  const d = mkdtempSync(join(tmpdir(), 'tin-proj-none-'))
  writeFileSync(join(d, 'a.tin'), 'fn main() {}\n')
  const r = run(['test'], d)
  assert.equal(r.status, 1)
  assert.match(r.err, /^tin test: no \.tin file under \. has a test/)
})

test('test.skip is checked but not run; test.only runs only the tests marked so, in its file', () => {
  const d = mkdtempSync(join(tmpdir(), 'tin-only-'))
  writeFileSync(join(d, 'a.tin'), 'test "a" {\n  assertEq(1, 1)\n}\n\ntest.skip "b" {\n  assertEq(1, 2)\n}\n\ntest.only "c" {\n  assertEq(2, 2)\n}\n')
  writeFileSync(join(d, 'b.tin'), 'test "other file" {\n  assertEq(3, 3)\n}\n\ntest.skip "later" {\n  assertEq(0, 1)\n}\n')
  const a = run(['test', 'a.tin'], d)
  assert.equal(a.status, 0)
  assert.equal(a.out, '- a (not test.only)\n- b (skipped)\n✔ c\n\n1 passed, 0 failed, 2 skipped\n')
  // test.only is per file: b.tin still runs its tests
  assert.equal(run(['test'], d).out, '\na.tin\n- a (not test.only)\n- b (skipped)\n✔ c\n\nb.tin\n✔ other file\n- later (skipped)\n\n2 passed, 0 failed, 3 skipped in 2 files\n')
  // a skipped test is still type-checked
  writeFileSync(join(d, 'c.tin'), 'test.skip "x" {\n  let y: int = "s"\n}\n')
  assert.match(run(['test', 'c.tin'], d).err, /expected int, found string/)
  // tin fmt keeps the form; test is still a plain name elsewhere
  assert.equal(run(['fmt', '--check', 'a.tin'], d).status, 0)
  writeFileSync(join(d, 'n.tin'), 'type T = { test: int }\n\nfn main() {\n  let t = T { test: 1 }\n  print(t.test)\n}\n')
  assert.equal(run(['run', 'n.tin'], d).out, '1\n')
})

test('tin test --json: a line per test (file, line, status, ms; a failed assertEq with call, expected, actual), then a summary', () => {
  const d = project()
  writeFileSync(join(d, 'lib/s.tin'), 'test.skip "later" {\n  assertEq(1, 2)\n}\n\ntest "prints" {\n  print("hello")\n  assertEq([1, 2].len, 2)\n}\n\ntest "panics" {\n  let xs = [1]\n  print(xs[3])\n}\n')
  const r = spawnSync(process.execPath, [tin, 'test', '--json'], { cwd: d, encoding: 'utf8' })
  assert.equal(r.status, 1)
  const lines = r.stdout.trimEnd().split('\n').map((l) => JSON.parse(l))
  const strip = (x: Record<string, unknown>) => ({ ...x, ms: typeof x.ms === 'number' ? 'N' : x.ms })
  assert.deepEqual(lines.map(strip), [
    { type: 'test', file: 'lib/s.tin', name: 'later', line: 1, status: 'skipped', why: 'test.skip', ms: undefined },
    { type: 'test', file: 'lib/s.tin', name: 'prints', line: 5, status: 'pass', ms: 'N', output: 'hello\n' },
    { type: 'test', file: 'lib/s.tin', name: 'panics', line: 10, status: 'fail', ms: 'N', message: lines[2].message },
    { type: 'test', file: 'lib/t.tin', name: 'twice works', line: 3, status: 'pass', ms: 'N' },
    { type: 'test', file: 'main.tin', name: 'adds', line: 3, status: 'pass', ms: 'N' },
    { type: 'test', file: 'main.tin', name: 'fails on purpose', line: 7, status: 'fail', ms: 'N', message: 'assertEq(add(1, 2), 4): expected 4, got 3', assertion: { call: 'assertEq(add(1, 2), 4)', expected: '4', actual: '3' } },
    { type: 'summary', passed: 3, failed: 2, skipped: 1, files: 3, broken: 0, ms: 'N' },
  ])
  assert.match(lines[2].message, /index 3 is out of bounds/)
  // a file that does not compile: one record with the diagnostics (and their fixes, as check --json gives them)
  writeFileSync(join(d, 'lib/bad.tin'), 'fn half(n: int): int => n / 2\n\ntest "broken" {\n  assertEq(half("4"), 2)\n}\n')
  const b = spawnSync(process.execPath, [tin, 'test', 'lib/bad.tin', '--json'], { cwd: d, encoding: 'utf8' })
  const rec = JSON.parse(b.stdout.trim())
  assert.equal(rec.type, 'compile-error')
  assert.equal(rec.diagnostics[0].line, 4)
})

test('assertSnapshot: the first run writes __snapshots__/<file>.snap, a change fails until --update, CI never writes', () => {
  const d = mkdtempSync(join(tmpdir(), 'tin-snap-'))
  const src = (name: string) => `type P = { name: string, tags: string[] }\n\nfn render(p: P): string => "# {p.name}\\n\\n{p.tags}\\n"\n\ntest "renders" {\n  assertSnapshot(render(P { name: "${name}", tags: ["math"] }))\n  assertSnapshot(P { name: "x", tags: [] })\n}\n\ntest "plain" {\n  assertSnapshot(42)\n}\n`
  writeFileSync(join(d, 's.tin'), src('Ada'))
  const first = run(['test', 's.tin'], d)
  assert.equal(first.status, 0)
  assert.match(first.out, /  3 snapshots written \(__snapshots__\/s\.tin\.snap\)\n/)
  const file = readFileSync(join(d, '__snapshots__/s.tin.snap'), 'utf8')
  assert.match(file, /\n== renders #1\n\| # Ada\n\|\n\| \["math"\]\n\|\n\n== renders #2\n\| P \{ name: "x", tags: \[\] \}\n\n== plain #1\n\| 42\n$/)
  // the same values: nothing written
  assert.equal(run(['test', 's.tin'], d).out, '✔ renders\n✔ plain\n\n2 passed, 0 failed\n')
  writeFileSync(join(d, 's.tin'), src('Grace'))
  const changed = run(['test', 's.tin'], d)
  assert.equal(changed.status, 1)
  assert.match(changed.out, /✖ renders\n    assertSnapshot: 'renders #1' changed \(tin test --update saves the new value\)\n    --- saved\n    # Ada\n/)
  const j = spawnSync(process.execPath, [tin, 'test', 's.tin', '--json'], { cwd: d, encoding: 'utf8' })
  const rec = JSON.parse(j.stdout.split('\n')[0])
  assert.deepEqual(rec.assertion, { call: 'assertSnapshot', expected: '# Ada\n\n["math"]\n', actual: '# Grace\n\n["math"]\n' })
  const up = run(['test', 's.tin', '--update'], d)
  assert.equal(up.status, 0)
  assert.match(up.out, /1 updated/)
  assert.equal(run(['test', 's.tin'], d).status, 0)
  // CI: a missing snapshot fails, nothing is written
  const ci = spawnSync(process.execPath, [tin, 'test', 's.tin'], { cwd: d, encoding: 'utf8', env: { ...process.env, CI: 'true' } })
  assert.equal(ci.status, 0)
  writeFileSync(join(d, 't.tin'), 'test "new" {\n  assertSnapshot("x")\n}\n')
  const ci2 = spawnSync(process.execPath, [tin, 'test', 't.tin'], { cwd: d, encoding: 'utf8', env: { ...process.env, CI: 'true' } })
  assert.equal(ci2.status, 1)
  assert.match(ci2.stdout, /no snapshot 'new #1' in __snapshots__\/t\.tin\.snap \(CI is set/)
  // under tin run it says where it works
  writeFileSync(join(d, 'r.tin'), 'fn main() {\n  assertSnapshot(1)\n}\n')
  assert.match(run(['run', 'r.tin'], d).err, /assertSnapshot works under tin test on the JS host/)
})
