// A program's names never silently answer the standard library's calls (src/checker.ts fnNamed; compiler/check.tin the
// same): not a compiler intrinsic's name, not a builtin the library calls, not a library function a std module uses.
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { existsSync, mkdtempSync, writeFileSync } from 'node:fs'
import { homedir, tmpdir } from 'node:os'
import { join } from 'node:path'
import { lines } from './helpers.ts'

const tin = join(import.meta.dirname, '..', 'bin', 'tin')
const run = (src: string, ...files: [string, string][]) => {
  const dir = mkdtempSync(join(tmpdir(), 'tin-lib-names-'))
  for (const [n, s] of [['p.tin', src] as [string, string], ...files]) writeFileSync(join(dir, n), s)
  const r = spawnSync(process.execPath, [tin, 'run', 'p.tin'], { cwd: dir, encoding: 'utf8', env: { ...process.env, TIN_MODEL: 'mock' } })
  return { ...r, dir }
}

test('a program\'s function named like a compiler intrinsic does not answer the library\'s calls', async () => {
  // eprint is __host_eprint to the library; the program's own function of that name is only the program's
  const out = await lines('fn __host_eprint(s: string) { print("hijacked") }\nfn __host_fs_remove(p: string): string => ""\nfn main() {\n  eprint("to stderr")\n  print(remove("/nonexistent/tin-file").isErr())\n  __host_eprint("mine")\n}\n')
  assert.deepEqual(out, ['to stderr', 'true', 'hijacked'])
})

test('a program may still replace a library function for its own calls', async () => {
  assert.deepEqual(await lines('fn join(xs: string[], s: string): string => "mine"\nfn main() {\n  print(join(["a"], ","))\n  print(["a", "b"])\n}\n'), ['mine', '["a", "b"]'])
})

test("a program's show for a library type is the program's, not the library's", async () => {
  const out = await lines('fn Json.show(j: Json): string => "mine"\nfn main() { print(Str("x")) }\n')
  assert.deepEqual(out, ['mine'])
})

test('a std module calls the library, whatever the program names its own', () => {
  const r = run('import "std/anthropic"\nfn http(method: string, url: string, headers: (string, string)[], body: Bytes): Result<HttpResponse, string> => Err("hijacked")\nfn main() {\n  var c = anthropic.client("k")\n  c.baseUrl = "http://127.0.0.1:1"\n  c.retries = 0\n  match c.countText("claude-haiku-4-5", "", "hi") { Ok(n) => print(n), Err(e) => print(e.show()) }\n}\n')
  assert.equal(r.status, 0, r.stderr)
  assert.doesNotMatch(r.stdout, /hijacked/)
  assert.match(r.stdout, /could not reach/)
})

test('the library\'s remove still removes when the program has a function named like its host call', () => {
  const r = run('fn __host_fs_remove(p: string): string => ""\nfn main() { print(remove("victim.txt").isOk()) }\n', ['victim.txt', 'x'])
  assert.equal(r.stdout, 'true\n', r.stderr)
  assert.ok(!existsSync(join(r.dir, 'victim.txt')))
})

// the Tin compiler written in Tin (compiler/tinc.tin, check.tin) answers the same
const wasm2c = process.env.TIN_WASM2C ?? [join(homedir(), '.tin/wabt-1.0.42/bin/wasm2c')].find((p) => existsSync(p)) ?? (spawnSync('wasm2c', ['--version']).status === 0 ? 'wasm2c' : undefined)

test('tinc keeps a std module calling the library too', { skip: wasm2c ? false : 'needs wasm2c' }, () => {
  const dir = mkdtempSync(join(tmpdir(), 'tin-lib-names-tinc-'))
  const tinc = join(dir, 'tinc')
  const made = spawnSync(tin, ['build', join(import.meta.dirname, '..', 'compiler', 'tinc.tin'), '--native', '-o', tinc], { encoding: 'utf8' })
  assert.equal(made.status, 0, made.stderr)
  // a program's http and sleep of other shapes: a std module that called them would not type check
  writeFileSync(join(dir, 'p.tin'), 'import "std/anthropic"\nfn http(x: int): int => x\nfn sleep(x: string): string => x\nfn __host_eprint(x: int): int => x\nfn main() {\n  let c = anthropic.client("k")\n  match c.countText("claude-haiku-4-5", "", "hi") { Ok(n) => print(n + http(1)), Err(e) => eprint(sleep(e.show())) }\n}\n')
  for (const cmd of [[tinc], [process.execPath, tin]]) {
    const r = spawnSync(cmd[0], [...cmd.slice(1), 'check', 'p.tin'], { cwd: dir, encoding: 'utf8' })
    assert.equal(r.status, 0, `${cmd.at(-1)}: ${r.stderr}`)
  }
})
