// fakeClock(start) / advanceClock(d): now(), unixMillis(), sleep and within on a clock only the test
// sees. It jumps to the next deadline when every task waits, so tasks wake in deadline order with no real waiting, and
// moves by exact sums. The same report under tin test, --target wasi, --preview1 and --native (wasi-shim's
// scheduler runs on the same clock). Outside tests it is a compile error.
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { mkdtempSync, writeFileSync } from 'node:fs'
import { homedir, tmpdir } from 'node:os'
import { join } from 'node:path'
import { nativeAvailable } from '../src/native.ts'

const root = join(import.meta.dirname, '..')
const tin = join(root, 'bin', 'tin')
const wasmtime = [join(homedir(), '.wasmtime/bin/wasmtime'), 'wasmtime'].find((p) => spawnSync(p, ['--version']).status === 0)
const OUTPUT = 'fast woke at 100.0\nslow woke at 300.0\nmain after 3600000.0 ms\nslowfast\nNone\nnow 3602000.0\nafter advance 3607000.0\n'
const report = (flags: string[]) => {
  const r = spawnSync(process.execPath, [tin, 'test', 'tests/fixtures/fake-clock.tin', '--json', '--no-env-file', ...flags], { cwd: root, encoding: 'utf8' })
  return r.stdout.trimEnd().split('\n').map((l) => {
    const j = JSON.parse(l)
    delete j.ms
    return j
  })
}

test('fakeClock under tin test: an hour of sleeps in no time, deadlines in order, within times out, exact sums', () => {
  const t0 = Date.now()
  const got = report([])
  assert.deepEqual(got.map((x) => x.status), ['pass', 'pass', 'pass', undefined], JSON.stringify(got))
  assert.equal(got[0].output, OUTPUT)
  assert.ok(Date.now() - t0 < 30000)
})

for (const [name, flags, skip] of [
  ['--target wasi', ['--target', 'wasi'], wasmtime ? false : 'wasmtime is not installed'],
  ['--target wasi --preview1', ['--target', 'wasi', '--preview1'], wasmtime ? false : 'wasmtime is not installed'],
  ['--native', ['--native'], nativeAvailable() ? false : 'wasm2c (wabt) is not installed'],
] as const) {
  test(`fakeClock under tin test ${name}: the same report and output`, { skip }, () => {
    assert.deepEqual(report([...flags]), report([]))
  })
}

test('fakeClock and advanceClock outside tests are a compile error, naming the path', () => {
  const d = mkdtempSync(join(tmpdir(), 'tin-fake-'))
  writeFileSync(join(d, 'm.tin'), 'fn setup() {\n  fakeClock(0.0)\n}\n\nfn main() {\n  setup()\n  print(unixMillis())\n}\n')
  writeFileSync(join(d, 't.tin'), 'tool fn later(): string {\n  advanceClock(1s)\n  "ok"\n}\n\nagent A {\n  model: "mock",\n  tools: [later]\n}\n\nfn main() {\n  print(A("later"))\n}\n')
  const m = spawnSync(process.execPath, [tin, 'check', 'm.tin'], { cwd: d, encoding: 'utf8' })
  assert.equal(m.status, 1)
  assert.match(m.stderr, /^error: fakeClock is for tests, and main reaches it: a fake clock in a running program makes every timestamp and timeout lie\n --> m\.tin:1:1\n[^]*path: main → setup → fakeClock/)
  const t = spawnSync(process.execPath, [tin, 'check', 't.tin'], { cwd: d, encoding: 'utf8' })
  assert.match(t.stderr, /advanceClock is for tests, and main reaches it/)
})
