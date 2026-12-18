// `tinc build --poison` (freed memory is filled and never reused, to catch a use after free) reaches every build, not
// only the JavaScript target: --target wasi and --native, a program and a server. Found by review: the flag was read
// and then dropped for both, so checks said to run poisoned ran unpoisoned.

import { test } from 'node:test'
import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { mkdtempSync, readFileSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { nativeAvailable } from '../src/native.ts'
import { wasmtime } from './selfhost-helpers.ts'
import { nativeTinc } from './tinc-native.ts'

const root = join(dirname(fileURLToPath(import.meta.url)), '..')
const skip = nativeAvailable() ? false : 'wasm2c (wabt) is not installed'

// 3,000 arrays of 64 KB, each freed before the next: a few hundred KB when freed blocks are reused, about 200 MB when
// they never are
const CHURN = `fn main() {
  var n = 0
  for i in 0..3000 {
    let xs = filled(16000, i)
    n += xs[100] % 7
  }
  print(n)
}
`
const SERVER = `server P grants [net.listen] {
  get "/hello" (req) => text("hello")
}
`
const PRINTS = '8994\n'

const dir = mkdtempSync(join(tmpdir(), 'tinc-poison-'))
writeFileSync(join(dir, 'churn.tin'), CHURN)
writeFileSync(join(dir, 'server.tin'), SERVER)

function build(args: string[]) {
  const { exe, env } = nativeTinc()
  const r = spawnSync(exe, ['build', ...args], { cwd: dir, encoding: 'utf8', env: { ...env, PWD: dir, TINC_AS: 'tin' } })
  assert.equal(r.status, 0, `tinc build ${args.join(' ')}: ${r.stderr}${r.stdout}`)
}

function nodeBuild(args: string[]) {
  const r = spawnSync(join(root, 'bin/tin'), ['build', ...args], { cwd: dir, encoding: 'utf8', env: { ...process.env, TIN_POISON: '1' } })
  assert.equal(r.status, 0, `tin build ${args.join(' ')}: ${r.stderr}${r.stdout}`)
}

for (const [name, flags] of [['churn', ['--target', 'wasi']], ['churn', ['--target', 'wasi', '--preview1']], ['server', ['--target', 'wasi']]] as const) {
  test(`tinc build --poison ${flags.join(' ')} (${name}): the module is poisoned, the one TIN_POISON=1 tin build writes`, { skip, timeout: 600_000 }, () => {
    const id = `${name}-${flags.length}`
    build([`${name}.tin`, ...flags, '-o', `${id}.plain.wasm`])
    build([`${name}.tin`, ...flags, '--poison', '-o', `${id}.poison.wasm`])
    nodeBuild([`${name}.tin`, ...flags, '-o', `${id}.tin.wasm`])
    const [plain, poison, tin] = ['plain', 'poison', 'tin'].map((k) => readFileSync(join(dir, `${id}.${k}.wasm`)))
    assert.ok(!poison.equals(plain), 'the flag changed nothing')
    assert.ok(poison.equals(tin), `${poison.length} bytes, tin writes ${tin.length}`)
  })
}

test('tinc build --poison --target wasi: freed memory is never reused', { skip: skip || (wasmtime ? false : 'no wasmtime'), timeout: 600_000 }, () => {
  const run = (flags: string[], out: string) => {
    build(['churn.tin', '--target', 'wasi', ...flags, '-o', out])
    // 64 MiB of memory is plenty when blocks are reused, and a third of what 3,000 of them take
    return spawnSync(wasmtime!, ['run', '-W', 'max-memory-size=67108864', join(dir, out)], { encoding: 'utf8' })
  }
  const plain = run([], 'run.plain.wasm')
  assert.deepEqual([plain.status, plain.stdout], [0, PRINTS], plain.stderr)
  const poison = run(['--poison'], 'run.poison.wasm')
  assert.notEqual(poison.status, 0, 'it ran in memory that only reuse can keep it in')
  // (out of memory is a trap: the allocator has nowhere left to go)
  assert.match(poison.stderr, /out of memory|`unreachable` instruction/)
})

test('tinc build --poison --native: freed memory is never reused', { skip, timeout: 600_000 }, () => {
  const peak = (flags: string[], out: string) => {
    build(['churn.tin', '--native', ...flags, '-o', out])
    const mac = process.platform === 'darwin'
    const r = spawnSync('/usr/bin/time', [mac ? '-l' : '-v', join(dir, out)], { encoding: 'utf8' })
    assert.deepEqual([r.status, r.stdout], [0, PRINTS], r.stderr)
    const m = mac ? /(\d+)\s+maximum resident set size/.exec(r.stderr) : /Maximum resident set size \(kbytes\): (\d+)/.exec(r.stderr)
    return Number(m![1]) * (mac ? 1 : 1024)
  }
  const plain = peak([], 'native.plain'), poison = peak(['--poison'], 'native.poison')
  assert.ok(plain < 60e6 && poison > 150e6, `peak memory ${plain} bytes plain, ${poison} poisoned`)
})
