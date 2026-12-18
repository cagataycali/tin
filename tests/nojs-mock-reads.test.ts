// The agent loop without JavaScript (src/wasi-agents.ts) reads the conversation in place (tool names, results, text
// blocks, tool schemas). Every shape of that reading answers as `tin run` does: several tools named in one prompt, a
// refused guarded call, a tool that fails, a typed reply built from tool results, and a conversation that goes on.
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

const SRC = `/// Add two integers.
tool fn add(a: int, b: int): int => a + b
/// Say a word.
tool fn say(word: string): string => "said {word}"
/// Divide two integers.
tool fn divide(a: int, b: int): int => a / b
/// Delete a file.
guarded tool fn remove(path: string): string => "removed {path}"

type Total = { value: int, note: string }

agent Helper {
  model: "mock"
  system: "Use the tools."
  tools: [add, say, divide, remove]
}

fn main() {
  print(Helper("add 2 and 3"))
  print(Helper("now say 'hello' and add 10 and 20"))
  print(Helper("divide 1 by 0"))
  print(Helper("remove 'notes.txt'"))
  print(Helper("nothing to do here"))
  let t: Total = Helper("add 40 and 2, note 'sum'")
  print(t)
  print(Helper.turns())
  Helper.reset()
  print(Helper("add 7 and 8"))
}
`

test('the mock agent loop answers the same under tin run, WASI and native', { skip: wasmtime && nativeAvailable() ? false : 'wasmtime or wasm2c is not installed' }, () => {
  const dir = mkdtempSync(join(tmpdir(), 'tin-mockreads-'))
  const file = join(dir, 'm.tin')
  writeFileSync(file, SRC)
  const want = spawnSync(process.execPath, [tin, 'run', file, '--no-env-file'], { encoding: 'utf8' })
  assert.equal(want.status, 0, want.stderr)
  assert.match(want.stdout, /not approved/)
  assert.match(want.stdout, /error: /)
  assert.equal(spawnSync(tin, ['build', file, '--target', 'wasi', '-o', join(dir, 'm.wasm')]).status, 0)
  assert.equal(spawnSync(wasmtime!, ['run', join(dir, 'm.wasm')], { encoding: 'utf8' }).stdout, want.stdout)
  assert.equal(spawnSync(tin, ['build', file, '--native', '-o', join(dir, 'm')]).status, 0)
  assert.equal(spawnSync(join(dir, 'm'), [], { encoding: 'utf8' }).stdout, want.stdout)
})
