// Lazy frames for direct self-recursion (src/codegen.ts recTwin): a self-recursive function's twin skips the
// backtrace shadow stack and writes the skipped frames only right before something can panic. The backtrace a
// panic prints must stay exactly what the eager shadow stack printed. tests/fixtures/lazyframes/*.expected were
// made by the compiler before the change (stdout + stderr, then "exit N"); native and WASI must match them.
// p8–p12: lazy LEAF frames (src/codegen.ts lazyLeaf), expected outputs from main a2327da1 (eager leaf frames).
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { mkdtempSync, readFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { nativeAvailable } from '../src/native.ts'

const root = join(dirname(fileURLToPath(import.meta.url)), '..')
const tin = join(root, 'bin/tin')
const fx = join(root, 'tests/fixtures/lazyframes')
const dir = mkdtempSync(join(tmpdir(), 'tin-lazy-frames-'))
const progs = ['p1', 'p2', 'p3', 'p4', 'p5', 'p6', 'p7', 'p8', 'p9', 'p10', 'p11', 'p12']
const both = (r: ReturnType<typeof spawnSync>) => `${r.stdout}${r.stderr}exit ${r.status}\n`

test('native: a panic under self-recursion prints the same backtrace as the eager shadow stack', { skip: nativeAvailable() ? false : 'wasm2c (wabt) is not installed' }, () => {
  for (const p of progs) {
    const exe = join(dir, p)
    const b = spawnSync(tin, ['build', join(fx, `${p}.tin`), '--native', '-o', exe], { encoding: 'utf8' })
    assert.equal(b.status, 0, b.stderr)
    assert.equal(both(spawnSync(exe, [], { encoding: 'utf8' })), readFileSync(join(fx, `${p}.expected`), 'utf8'), p)
  }
})

const wasmtime = spawnSync('wasmtime', ['--version']).status === 0
test('wasi: the same backtraces under wasmtime', { skip: wasmtime ? false : 'wasmtime is not installed' }, () => {
  for (const p of progs) {
    const w = join(dir, `${p}.wasm`)
    const b = spawnSync(tin, ['build', join(fx, `${p}.tin`), '--target', 'wasi', '-o', w], { encoding: 'utf8' })
    assert.equal(b.status, 0, b.stderr)
    assert.equal(both(spawnSync('wasmtime', ['run', w], { encoding: 'utf8' })), readFileSync(join(fx, `${p}.expected`), 'utf8'), p)
  }
})
