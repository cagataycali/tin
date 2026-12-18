// randomBytes, uuid, uuidV7 and constantTimeEquals: secure randomness on every host (tin run,
// WASI p1/p2, native), taped for record/replay, and the same text from the same program everywhere.

import { test } from 'node:test'
import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { mkdtempSync, writeFileSync } from 'node:fs'
import { homedir, tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { nativeAvailable } from '../src/native.ts'
import { emptyTape } from '../src/tape.ts'
import { lines, main, runTin } from './helpers.ts'

const root = join(dirname(fileURLToPath(import.meta.url)), '..')
const tin = join(root, 'bin/tin')
const dir = mkdtempSync(join(tmpdir(), 'tin-secure-random-'))
const wasmtime = [join(homedir(), '.wasmtime/bin/wasmtime'), 'wasmtime'].find((p) => spawnSync(p, ['--version']).status === 0)

const V4 = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/
const V7 = /^[0-9a-f]{8}-[0-9a-f]{4}-7[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/

test('randomBytes gives n bytes, different each call, covering every byte value', async () => {
  const out = await lines(main(`
  let a = randomBytes(32)
  let b = randomBytes(32)
  print(a.len)
  print(a.hex() != b.hex())
  print(randomBytes(0).len)
  print(randomBytes(65536).len)
  var seen = filled(256, false)
  let big = randomBytes(65536)
  for i in 0..big.len { seen[big.at(i)] = true }
  print(seen.filter(x => x).len)`))
  assert.deepEqual(out, ['32', 'true', '0', '65536', '256'])
})

test('randomBytes outside 0..65536 panics with the range', async () => {
  for (const n of ['-1', '65537']) {
    const r = await runTin(main(`print(randomBytes(${n}).len)`))
    assert.equal(r.kind, 'panic')
    assert.match(r.error!, new RegExp(`randomBytes: ${n} bytes is out of range \\(0 to 65536\\)`))
  }
})

test('uuid() is version 4 and uuidV7() is version 7 with the wall clock in its first 48 bits', async () => {
  const before = Date.now()
  const out = await lines(main(`
  print(uuid())
  print(uuidV7())
  print(uuid() != uuid())`))
  const after = Date.now()
  assert.match(out[0], V4)
  assert.match(out[1], V7)
  const ms = parseInt(out[1].replace(/-/g, '').slice(0, 12), 16)
  assert.ok(ms >= before && ms <= after, `${ms} not in [${before}, ${after}]`)
  assert.equal(out[2], 'true')
})

test('uuidV7 ids sort by creation time', async () => {
  const out = await lines(main(`
  let a = uuidV7()
  sleep(3ms)
  let b = uuidV7()
  print(a < b)`))
  assert.deepEqual(out, ['true'])
})

test('a tape records randomBytes and the clock, and a replay hands back the same bytes and uuids', async () => {
  const src = main(`
  print(randomBytes(8).hex())
  print(uuid())
  print(uuidV7())
  print(unixMillis() > 0.0)`)
  const tape = emptyTape()
  const first = await runTin(src, { record: tape })
  assert.equal(first.error, undefined)
  assert.equal(tape.bytes!.length, 3)
  assert.equal(tape.bytes![0].length, 16)
  assert.equal(tape.wall!.length, 2)
  const again = await runTin(src, { replay: JSON.parse(JSON.stringify(tape)) })
  assert.equal(again.out, first.out)
  // a tape without the bytes the program asks for is a TapeMismatch, not fresh randomness
  const short = await runTin(src, { replay: { ...JSON.parse(JSON.stringify(tape)), bytes: [] } })
  assert.match(short.error!, /more bytes values than the tape holds/)
})

test('a tape from before randomBytes and the clock were taped still replays (no bytes, no wall field)', async () => {
  const tape = emptyTape()
  assert.equal('bytes' in tape, false)
  assert.equal('wall' in tape, false)
  const r = await runTin(main('print(unixMillis() > 0.0)'), { replay: tape })
  assert.equal(r.out, 'true\n')
})

test('constantTimeEquals compares every byte and length', async () => {
  const out = await lines(main(`
  let a = "secret-token".bytes()
  print(constantTimeEquals(a, "secret-token".bytes()))
  print(constantTimeEquals(a, "secret-tokeN".bytes()))
  print(constantTimeEquals(a, "Secret-token".bytes()))
  print(constantTimeEquals(a, "secret".bytes()))
  print(constantTimeEquals("".bytes(), "".bytes()))
  print(constantTimeEquals(sha256(a), sha256(a)))`))
  assert.deepEqual(out, ['true', 'false', 'false', 'false', 'true', 'true'])
})

test('tin caps lists random for randomBytes, uuid and uuidV7 (and no other capability)', () => {
  const f = join(dir, 'caps.tin')
  writeFileSync(f, main('print(uuid())\nprint(uuidV7())\nprint(randomBytes(4).len)\nprint(constantTimeEquals("a".bytes(), "a".bytes()))'))
  const r = spawnSync(tin, ['caps', f], { encoding: 'utf8' })
  assert.equal(r.status, 0, r.stderr)
  assert.match(r.stdout, /capabilities:\s+output, random\n/)
})

// the same program on every host: shape checks only, so the text is identical
const PORTABLE = main(`
  let a = randomBytes(32)
  print(a.len)
  print(a.hex() != randomBytes(32).hex())
  let u = uuid()
  print(u.len)
  print(u.slice(14, 15))
  let v = uuidV7()
  print(v.slice(14, 15))
  print(constantTimeEquals(a, a))
  print(constantTimeEquals(a, randomBytes(32)))`)
const EXPECTED = '32\ntrue\n36\n4\n7\ntrue\nfalse\n'

test('the portable program prints the same under tin run', async () => {
  assert.equal((await runTin(PORTABLE)).out, EXPECTED)
})

test('WASI 0.2 (wasi:random) and preview 1 (random_get) under wasmtime print the same', { skip: wasmtime ? false : 'wasmtime is not installed' }, () => {
  const f = join(dir, 'portable.tin')
  writeFileSync(f, PORTABLE)
  for (const flags of [[], ['--preview1']]) {
    const out = join(dir, `p${flags.length}.wasm`)
    const b = spawnSync(tin, ['build', '--target', 'wasi', ...flags, f, '-o', out], { encoding: 'utf8' })
    assert.equal(b.status, 0, b.stderr)
    const r = spawnSync(wasmtime!, ['run', out], { encoding: 'utf8' })
    assert.equal(r.stderr, '')
    assert.equal(r.stdout, EXPECTED, `wasi ${flags.join(' ')}`)
  }
})

test('a native executable (getentropy) prints the same', { skip: nativeAvailable() ? false : 'wasm2c (wabt) is not installed' }, () => {
  const f = join(dir, 'portable-n.tin')
  writeFileSync(f, PORTABLE)
  const exe = join(dir, 'portable-n')
  const b = spawnSync(tin, ['build', f, '--native', '-o', exe], { encoding: 'utf8' })
  assert.equal(b.status, 0, b.stderr)
  const r = spawnSync(exe, [], { encoding: 'utf8' })
  assert.equal(r.stdout, EXPECTED)
  assert.equal(r.status, 0)
})
