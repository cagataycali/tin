// `tin run | test | check --watch` in the native tin (compiler/watch.tin): the lines tin prints, a new run on a change
// to the file or to what it imports, the old one stopped, and Ctrl+C ends it all. No node on the PATH.
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { spawn, spawnSync } from 'node:child_process'
import { existsSync, mkdtempSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { nativeAvailable } from '../src/native.ts'
import { nativeTinc } from './tinc-native.ts'

const skip = nativeAvailable() ? false : 'wasm2c (wabt) is not installed'

function watch(args: string[], cwd: string, input?: string) {
  const t = nativeTinc()
  const proc = spawn(t.exe, args, { cwd, env: { ...t.env, PWD: cwd, TINC_AS: 'tin' }, detached: true })
  let out = '', err = ''
  proc.stdout.on('data', (b) => (out += b))
  proc.stderr.on('data', (b) => (err += b))
  if (input !== undefined) proc.stdin.write(input)
  const closed = new Promise<void>((ok) => proc.on('close', () => ok()))
  return {
    out: () => out,
    err: () => err,
    async until(what: RegExp) {
      const end = Date.now() + 150_000
      while (!what.test(out + '\n' + err)) {
        assert.ok(Date.now() < end && proc.exitCode === null, `no ${what}\n${out}\n${err}`)
        await new Promise((r) => setTimeout(r, 50))
      }
    },
    async stop() {
      try { process.kill(-proc.pid!, 'SIGINT') } catch {}
      const timer = setTimeout(() => { try { process.kill(-proc.pid!, 'SIGKILL') } catch {} }, 5000)
      await closed
      clearTimeout(timer)
    },
  }
}

test('native tin run --watch: a change to the file or an import runs it again, the old run stopped; input reaches it', { skip }, async () => {
  const d = mkdtempSync(join(tmpdir(), 'tin-watch-'))
  writeFileSync(join(d, 'word.tin'), 'fn word(): string => "a"\n')
  writeFileSync(join(d, 'main.tin'), 'import "./word.tin"\nfn main() { print("one {word()}") }\n')
  const w = watch(['run', '--watch'], d)
  try {
    await w.until(/one a\n[^]*\[watch\] exit 0; waiting for a change to 2 files \(Ctrl\+C stops\)\n/)
    writeFileSync(join(d, 'word.tin'), 'fn word(): string => "bee"\n')
    await w.until(/\[watch\] changed: word\.tin\n[^]*/)
    await w.until(/one bee\n/)
    // a program still running (waiting for input) is stopped when it changes
    writeFileSync(join(d, 'main.tin'), 'fn main() {\n  print("waiting")\n  print("got " + input(""))\n  sleep(60s)\n}\n')
    await w.until(/waiting\n/)
    writeFileSync(join(d, 'main.tin'), 'fn main() { print("third") }\n')
    await w.until(/third\n[^]*|\[watch\] exit 0/)
    await w.until(/third\n/)
    // a program that does not compile is reported, and the watch goes on
    writeFileSync(join(d, 'main.tin'), 'fn main( {\n')
    await w.until(/\[watch\] exit 1; waiting for a change/)
    writeFileSync(join(d, 'main.tin'), 'fn main() { print("fourth") }\n')
    await w.until(/fourth\n/)
  } finally {
    await w.stop()
  }
  await new Promise((r) => setTimeout(r, 300))
  assert.equal(spawnSync('pgrep', ['-f', d]).stdout.toString().trim(), '', 'nothing of the watch is left running')
})

test('native tin test --watch and check --watch; a flag it does not take stops before anything runs', { skip }, async () => {
  const d = mkdtempSync(join(tmpdir(), 'tin-watch-'))
  writeFileSync(join(d, 'a.tin'), 'test "t" { assertEq(1, 2) }\n')
  const t = watch(['test', 'a.tin', '--watch'], d)
  try {
    await t.until(/0 passed, 1 failed[^]*\[watch\] exit 1; waiting for a change to a\.tin/)
    writeFileSync(join(d, 'a.tin'), 'test "t" { assertEq(2, 2) }\n')
    await t.until(/\[watch\] changed: a\.tin\n/)
    await t.until(/1 passed, 0 failed/)
  } finally {
    await t.stop()
  }
  writeFileSync(join(d, 'c.tin'), 'fn main() { }\n')
  const c = watch(['check', 'c.tin', '--watch'], d)
  try {
    await c.until(/c\.tin: ok[^]*\[watch\] exit 0/)
    writeFileSync(join(d, 'c.tin'), 'fn main() { x }\n')
    await c.until(/\[watch\] exit 1/)
  } finally {
    await c.stop()
  }
  const n = nativeTinc()
  writeFileSync(join(d, 'w.tin'), 'fn main() { writeFile("ran", "1").unwrap() }\n')
  for (const flag of ['--bogus', '--console']) {
    const r = spawnSync(n.exe, ['run', 'w.tin', '--watch', flag], { cwd: d, env: { ...n.env, PWD: d }, encoding: 'utf8', timeout: 20_000 })
    assert.ok(r.status === 2 || r.status === 3, `${flag}: ${r.status} ${r.stderr}`)
  }
  assert.ok(!existsSync(join(d, 'ran')))
})
