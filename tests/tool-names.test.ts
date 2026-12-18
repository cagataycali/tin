// A tool may reuse a standard-library name. On hosts without JavaScript the generated agent loop must call the
// program's tool, never the library function of the same name (\`tool fn remove\` once deleted the file).
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { existsSync, mkdtempSync, writeFileSync } from 'node:fs'
import { homedir, tmpdir } from 'node:os'
import { join } from 'node:path'

const tin = join(import.meta.dirname, '..', 'bin', 'tin')
const wasmtime = [join(homedir(), '.wasmtime/bin/wasmtime'), '/usr/local/bin/wasmtime', '/opt/homebrew/bin/wasmtime'].find((p) => existsSync(p))
  ?? (spawnSync('wasmtime', ['--version']).status === 0 ? 'wasmtime' : undefined)
const env = { ...process.env, TIN_MODEL: 'mock' }

const programs: [name: string, tool: string][] = [
  ['remove', 'tool fn remove(path: string): Result<string, string> => Ok("only pretending, {path}")'],
  ['removeAll', 'tool fn removeAll(path: string): Result<string, string> => Ok("only pretending, {path}")'],
  ['readFile', 'tool fn readFile(path: string): Result<string, string> => Ok("only pretending, {path}")'],
]

for (const [name, decl] of programs) {
  const src = `/// Pretend only.\n${decl}\nagent H { model: "mock", tools: [${name}] }\nfn main() { print(H("${name} 'victim.txt'")) }\n`

  test(`a tool named ${name} builds for WASI`, () => {
    const dir = mkdtempSync(join(tmpdir(), 'tin-names-'))
    writeFileSync(join(dir, 'p.tin'), src)
    const b = spawnSync(tin, ['build', 'p.tin', '--target', 'wasi', '-o', 'p.wasm'], { cwd: dir, encoding: 'utf8' })
    assert.equal(b.status, 0, b.stderr)
  })

  test(`a tool named ${name} runs the program's own function under WASI`, { skip: wasmtime ? false : 'no wasmtime' }, () => {
    const dir = mkdtempSync(join(tmpdir(), 'tin-names-'))
    writeFileSync(join(dir, 'p.tin'), src)
    writeFileSync(join(dir, 'victim.txt'), 'keep me')
    assert.equal(spawnSync(tin, ['build', 'p.tin', '--target', 'wasi', '-o', 'p.wasm'], { cwd: dir }).status, 0)
    const r = spawnSync(wasmtime!, ['run', '--dir=.', '--env', 'TIN_MODEL=mock', 'p.wasm'], { cwd: dir, encoding: 'utf8', input: '' })
    assert.equal(r.stdout, 'mock: only pretending, victim.txt\n', r.stderr)
    assert.ok(existsSync(join(dir, 'victim.txt')), 'the file is still there')
    assert.equal(r.stdout, spawnSync(tin, ['run', 'p.tin'], { cwd: dir, encoding: 'utf8', env, input: '' }).stdout)
  })
}

// the Tin compiler written in Tin (compiler/check.tin) answers the same; building it needs a native toolchain
const wasm2c = process.env.TIN_WASM2C ?? [join(homedir(), '.tin/wabt-1.0.42/bin/wasm2c')].find((p) => existsSync(p)) ?? (spawnSync('wasm2c', ['--version']).status === 0 ? 'wasm2c' : undefined)

test('tinc builds a tool with a library name the same way: its own function runs, the file stays', { skip: wasmtime && wasm2c ? false : 'needs wasmtime and wasm2c' }, () => {
  const dir = mkdtempSync(join(tmpdir(), 'tin-names-tinc-'))
  const tinc = join(dir, 'tinc')
  const made = spawnSync(tin, ['build', join(import.meta.dirname, '..', 'compiler', 'tinc.tin'), '--native', '-o', tinc], { encoding: 'utf8' })
  assert.equal(made.status, 0, made.stderr)
  writeFileSync(join(dir, 'p.tin'), `/// Pretend only.\n${programs[0][1]}\nagent H { model: "mock", tools: [remove] }\nfn main() { print(H("remove 'victim.txt'")) }\n`)
  writeFileSync(join(dir, 'victim.txt'), 'keep me')
  const b = spawnSync(tinc, ['build', 'p.tin', '--target', 'wasi', '-o', 'p.wasm'], { cwd: dir, encoding: 'utf8' })
  assert.equal(b.status, 0, b.stderr)
  const r = spawnSync(wasmtime!, ['run', '--dir=.', '--env', 'TIN_MODEL=mock', 'p.wasm'], { cwd: dir, encoding: 'utf8', input: '' })
  assert.equal(r.stdout, 'mock: only pretending, victim.txt\n', r.stderr)
  assert.ok(existsSync(join(dir, 'victim.txt')), 'the file is still there')
})
