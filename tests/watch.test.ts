// --watch: tin run / test / check started again when a file the program is built from changes: the file,
// what it imports, tin.toml; the old run stopped first; "[watch] changed: f" on stderr before each new run.
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
import { mkdtempSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

const tin = join(import.meta.dirname, '..', 'bin', 'tin')
const until = async (f: () => boolean, ms: number) => {
  const end = Date.now() + ms
  while (!f() && Date.now() < end) await new Promise((r) => setTimeout(r, 100))
  return f()
}

test('tin run --watch runs again when an imported file changes, and stops a run that is still going', async () => {
  const d = mkdtempSync(join(tmpdir(), 'tin-watch-'))
  writeFileSync(join(d, 'm.tin'), 'import "./lib.tin"\n\nfn main() {\n  print(greet())\n  sleep(60s)\n}\n')
  writeFileSync(join(d, 'lib.tin'), 'fn greet(): string => "one"\n')
  const p = spawn(process.execPath, [tin, 'run', 'm.tin', '--watch', '--no-env-file'], { cwd: d })
  let out = ''
  let err = ''
  p.stdout.on('data', (b) => (out += b))
  p.stderr.on('data', (b) => (err += b))
  try {
    assert.ok(await until(() => out.includes('one\n'), 60000), out + err)
    // the first run is still sleeping: it is stopped, and the new one prints the change
    writeFileSync(join(d, 'lib.tin'), 'fn greet(): string => "two"\n')
    assert.ok(await until(() => out.includes('two\n'), 60000), out + err)
    assert.match(err, /\[watch\] changed: lib\.tin\n/)
    assert.equal(out, 'one\ntwo\n')
  } finally {
    p.kill('SIGINT')
  }
})

test('tin test --watch on a project reruns when a test file changes', async () => {
  const d = mkdtempSync(join(tmpdir(), 'tin-watch-t-'))
  writeFileSync(join(d, 'tin.toml'), '[package]\nname = "w"\n')
  writeFileSync(join(d, 'a.tin'), 'test "t" {\n  assertEq(1, 2)\n}\n')
  const p = spawn(process.execPath, [tin, 'test', '--watch', '--no-env-file'], { cwd: d, env: { ...process.env, NO_COLOR: '1' } })
  let out = ''
  p.stdout.on('data', (b) => (out += b))
  p.stderr.on('data', () => {})
  try {
    assert.ok(await until(() => out.includes('0 passed, 1 failed'), 60000), out)
    writeFileSync(join(d, 'a.tin'), 'test "t" {\n  assertEq(2, 2)\n}\n')
    assert.ok(await until(() => out.includes('1 passed, 0 failed'), 60000), out)
  } finally {
    p.kill('SIGINT')
  }
})
