// within() never answers Some for work that finished after its limit, on every host: work that does not pause runs to
// its end inside spawn (its time counts), a task that computes past the limit between pauses is late, and so is one
// that could only end after another task gave up the processor. One program, the same lines under tin run, --target
// wasi (0.2 and preview 1) and --native.

import { test } from 'node:test'
import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { mkdtempSync, writeFileSync } from 'node:fs'
import { homedir, tmpdir } from 'node:os'
import { join } from 'node:path'
import { nativeAvailable } from '../src/native.ts'
import { lines } from './helpers.ts'

const root = join(import.meta.dirname, '..')
const tin = join(root, 'bin', 'tin')
const wasmtime = [join(homedir(), '.wasmtime/bin/wasmtime'), 'wasmtime'].find((p) => spawnSync(p, ['--version']).status === 0)

// busy(150ms) computes for that long without pausing
const PROGRAM = `
fn busy(time: Duration): int {
  let until = now() + time
  var turns = 0
  while now() < until { turns += 1 }
  7
}
fn rest(time: Duration): int {
  sleep(time)
  7
}
fn busyThenRest(a: Duration, b: Duration): int {
  let n = busy(a)
  sleep(b)
  n
}
fn restThenBusy(a: Duration, b: Duration): int {
  sleep(a)
  busy(b)
}
fn main() {
  print("never pauses, late: {spawn busy(300ms) |> within(20ms)}")
  let kept = spawn busy(300ms)
  print("kept, late: {kept.within(20ms)} {kept.within(100ms)}")
  print("never pauses, in time: {spawn busy(5ms) |> within(2s)}")
  print("busy before the first pause: {spawn busyThenRest(300ms, 1ms) |> within(100ms)}")
  print("busy before the first pause, in time: {spawn busyThenRest(30ms, 1ms) |> within(2s)}")
  print("busy after a pause: {spawn restThenBusy(1ms, 300ms) |> within(50ms)}")
  // Arm the earlier timer first. If quiet starts first and the process is descheduled
  // for 10ms between spawns, quiet is due before loud and nothing holds it up.
  let loud = spawn restThenBusy(1ms, 400ms)
  let quiet = spawn rest(10ms)
  print("held up by another task: {quiet.within(100ms)}")
  print("the other: {await loud}")
  let done = spawn rest(2ms)
  sleep(60ms)
  print("ended earlier: {done.within(100ms)}")
  print("in time: {spawn rest(5ms) |> within(2s)}")
  print("asleep past it: {spawn rest(1h) |> within(20ms)}")
}
`
const EXPECTED = [
  'never pauses, late: None',
  'kept, late: None None',
  'never pauses, in time: Some(7)',
  'busy before the first pause: None',
  'busy before the first pause, in time: Some(7)',
  'busy after a pause: None',
  'held up by another task: None',
  'the other: 7',
  'ended earlier: Some(7)',
  'in time: Some(7)',
  'asleep past it: None',
]

test('within is None for work that ends after its limit, under tin run', async () => {
  assert.deepEqual(await lines(PROGRAM), EXPECTED)
})

const dir = mkdtempSync(join(tmpdir(), 'tin-within-'))
const source = join(dir, 'within.tin')
writeFileSync(source, PROGRAM)
const build = (out: string, flags: string[]) => {
  const r = spawnSync(process.execPath, [tin, 'build', source, ...flags, '-o', out], { encoding: 'utf8' })
  assert.equal(r.status, 0, r.stderr + r.stdout)
}
const output = (cmd: string, args: string[]) => {
  const r = spawnSync(cmd, args, { encoding: 'utf8' })
  assert.equal(r.status, 0, r.stderr)
  return r.stdout.trimEnd().split('\n')
}

for (const [name, flags] of [['WASI 0.2', ['--target', 'wasi']], ['WASI preview 1', ['--target', 'wasi', '--preview1']]] as const) {
  test(`the same under ${name}`, { skip: wasmtime ? false : 'needs wasmtime' }, () => {
    const out = join(dir, `${flags.length}.wasm`)
    build(out, [...flags])
    assert.deepEqual(output(wasmtime!, [out]), EXPECTED)
  })
}

test('the same natively', { skip: nativeAvailable() ? false : 'needs wabt and a C compiler (scripts/install-native.sh)' }, () => {
  const out = join(dir, 'within.bin')
  build(out, ['--native'])
  assert.deepEqual(output(out, []), EXPECTED)
})
