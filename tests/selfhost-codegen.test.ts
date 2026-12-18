// SELFHOST stage 4 and the bootstrap. compiler/build-main.tin is the Tin compiler written in Tin
// (lexer, parser, checker, code generator): it reads programs and prints the wasm it builds for each.
//  - on every corpus program the Tin checker covers, its wasm must be byte-identical to src/compiler.ts's;
//  - bootstrap: tinc1 = src/compiler.ts(build-main.tin); tinc2 = tinc1(build-main.tin); tinc3 = tinc2(build-main.tin).
//    The fixpoint is tinc2 == tinc3, and since the backends agree byte for byte, tinc1 == tinc2 as well;
//  - tinc built for WASI (under wasmtime) and as a native executable compiles itself, with no Node, to the same bytes.

import { test } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { spawnSync } from 'node:child_process'
import { PRELUDE } from '../src/prelude.ts'
import { bundle } from '../src/modules.ts'
import { compile } from '../src/compiler.ts'
import { instantiate } from '../src/runtime.ts'
import { nativeAvailable } from '../src/native.ts'
import { tsCheckDump } from './selfhost-ir.ts'
import { compileFile, compilerEnv, lexFeed, namedCorpus, root, splitDumps, tinDumps, wasmtime, LIBS } from './selfhost-helpers.ts'

/**
 * Raise this as the port grows: corpus programs whose wasm the Tin compiler builds byte for byte, not counting the
 * fuzz slice (its mutants are seeded from the example list, so adding an example changes which exist).
 */
const MIN_IDENTICAL = 1233
// programs per tinc instance: one Tin heap holds every program of a batch (no GC), and must stay under 2 GB (i32
// addresses); a batch of 100 crossed it when the robot prelude grew (camera images)
const BATCH = 50

const hex = (b: Uint8Array) => Buffer.from(b).toString('hex')
const joinHex = (dump: string | undefined) => (dump ?? '').split('\n').join('')

/** Run a tinc module (wasm bytes) on sources; one hex module (or error text) per source. */
async function runTinc(wasm: Uint8Array, srcs: string[]): Promise<string[]> {
  const feed = lexFeed([...LIBS, ...srcs])
  let k = 0
  let out = ''
  const inst = await instantiate(wasm, { env: compilerEnv, write: (t) => (out += t), input: async () => feed[k++] ?? '' })
  await inst.run()
  return splitDumps(out).map(joinHex)
}

const self = () => bundle(join(root, 'compiler/build-main.tin'), readFileSync(join(root, 'compiler/build-main.tin'), 'utf8')).src

test('selfhost stage 4: the Tin compiler builds byte-identical wasm on every corpus program it covers', async (t) => {
  const named = namedCorpus().filter(([, s]) => {
    const d = tsCheckDump(s)
    return d !== 'P' && !d.startsWith('E ')
  })
  const got: string[] = []
  for (let i = 0; i < named.length; i += BATCH) got.push(...(await tinDumps('compiler/build-main.tin', [...LIBS, ...named.slice(i, i + BATCH).map(([, s]) => s)])).map(joinHex))
  let same = 0
  let stable = 0
  let unsupported = 0
  const bad: string[] = []
  for (const [i, [name, src]] of named.entries()) {
    const mine = got[i]
    if (mine.startsWith('U ')) {
      unsupported++
      continue
    }
    const want = hex(compile(src).wasm)
    if (mine === want) {
      same++
      if (!name.startsWith('<fuzz')) stable++
    }
    else {
      let d = 0
      while (mine[d] === want[d]) d++
      bad.push(`${name}: differs at byte ${d >> 1} of ${want.length >> 1}`)
    }
  }
  t.diagnostic(`identical wasm for ${same} of ${named.length} valid corpus programs (${((100 * same) / named.length).toFixed(1)}%), ${stable} outside the fuzz slice; ${unsupported} use what the port lacks`)
  assert.equal(bad.length, 0, `${bad.length} programs differ:\n${bad.slice(0, 5).join('\n')}`)
  assert.ok(stable >= MIN_IDENTICAL, `coverage fell: ${stable} < ${MIN_IDENTICAL} (outside the fuzz slice)`)
})

test('selfhost stage 4, WASI options: with { dataStart above the shim, backtrace } (what --target wasi / --native compile with) the bytes are identical too', async (t) => {
  const { shimDataEnd } = await import('../src/wasi.ts')
  const dataStart = shimDataEnd('p2')
  // the examples (not the fuzz slice): every valid program, compiled as the CLI does for WASI
  const named = namedCorpus({ embedded: false }).filter(([n, s]) => !n.startsWith('<fuzz') && !n.startsWith('<edge') && (() => { const d = tsCheckDump(s); return d !== 'P' && !d.startsWith('E ') })())
  const got: string[] = []
  for (let i = 0; i < named.length; i += BATCH) got.push(...(await tinDumps('compiler/build-main.tin', [...LIBS, ...named.slice(i, i + BATCH).map(([, s]) => s)], ['--data-start', String(dataStart), '--backtrace'])).map(joinHex))
  let same = 0
  const bad: string[] = []
  for (const [i, [name, src]] of named.entries()) {
    if (got[i].startsWith('U ')) continue
    if (got[i] === hex(compile(src, 'main.tin', { dataStart, backtrace: true }).wasm)) same++
    else bad.push(name)
  }
  t.diagnostic(`${same} identical`)
  assert.equal(bad.length, 0, `${bad.length} differ: ${bad.slice(0, 5).join(', ')}`)
  assert.ok(same > 300, `only ${same} programs compared`)
})

test('selfhost stage 4, resumable: programs that spawn, lowered for WASI/native (compiler/resumable.tin vs src/resumable.ts), are byte-identical', async (t) => {
  const { shimDataEnd } = await import('../src/wasi.ts')
  const dataStart = shimDataEnd('abi')
  const opts = { dataStart, backtrace: true, resumable: true }
  // every valid corpus program whose module imports spawn (fuzz mutants included: they reach odd shapes)
  const named = namedCorpus().filter(([, s]) => {
    const d = tsCheckDump(s)
    if (d === 'P' || d.startsWith('E ')) return false
    try { return WebAssembly.Module.imports(new WebAssembly.Module(compile(s).wasm as BufferSource)).some((i) => i.name === 'spawn') } catch { return false }
  })
  const got: string[] = []
  for (let i = 0; i < named.length; i += BATCH) got.push(...(await tinDumps('compiler/build-main.tin', [...LIBS, ...named.slice(i, i + BATCH).map(([, s]) => s)], ['--data-start', String(dataStart), '--backtrace', '--resumable'])).map(joinHex))
  let same = 0
  const bad: string[] = []
  for (const [i, [name, src]] of named.entries()) {
    if (got[i].startsWith('U ')) continue
    if (got[i] === hex(compile(src, 'main.tin', opts).wasm)) same++
    else bad.push(name)
  }
  t.diagnostic(`${same} of ${named.length} identical`)
  assert.equal(bad.length, 0, `${bad.length} differ: ${bad.slice(0, 5).join(', ')}`)
  assert.ok(same >= 20, `only ${same} programs compared`)
})

test('selfhost bootstrap: tinc compiles itself to a fixpoint (tinc1 == tinc2 == tinc3, byte for byte)', async () => {
  const src = self()
  const tinc1 = compile(src).wasm
  const [tinc2] = await runTinc(tinc1, [src])
  assert.ok(!tinc2.startsWith('U ') && !tinc2.startsWith('E '), tinc2.slice(0, 300))
  assert.equal(tinc2.length, tinc1.length * 2, 'tinc2 has another size than tinc1')
  assert.equal(tinc2, hex(tinc1), 'tinc2 != tinc1')
  const [tinc3] = await runTinc(Buffer.from(tinc2, 'hex'), [src])
  assert.equal(tinc3, tinc2, 'the fixpoint does not hold: tinc3 != tinc2')
})

test('selfhost bootstrap: tinc built for WASI compiles itself under wasmtime (no Node) to the same bytes', { skip: wasmtime ? false : 'wasmtime is not installed' }, () => {
  const src = self()
  const dir = mkdtempSync(join(tmpdir(), 'tin-selfhost-'))
  try {
    const wasm = join(dir, 'tinc.wasm')
    writeFileSync(wasm, compileFile(join(root, 'compiler/build-main.tin'), true))
    const r = spawnSync(wasmtime!, ['run', `--env=TIN_SHARE=${process.env.TIN_SHARE ?? ''}`, wasm], { input: lexFeed([...LIBS, src]).join('\n') + '\n', encoding: 'utf8', maxBuffer: 1 << 28 })
    assert.equal(r.status, 0, r.stderr)
    assert.equal(joinHex(splitDumps(r.stdout)[0]), hex(compile(src).wasm))
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('selfhost bootstrap: tinc as one native executable compiles itself (no Node, no wasm runtime) to the same bytes', { skip: nativeAvailable() ? false : 'wasm2c (wabt) is not installed' }, () => {
  const src = self()
  const dir = mkdtempSync(join(tmpdir(), 'tin-selfhost-'))
  try {
    const exe = join(dir, 'tinc')
    // the user's path: tin build --native
    const b = spawnSync(process.execPath, [join(root, 'bin/tin'), 'build', '--native', join(root, 'compiler/build-main.tin'), '-o', exe], { encoding: 'utf8' })
    assert.equal(b.status, 0, b.stderr)
    const r = spawnSync(exe, [], { input: lexFeed([...LIBS, src]).join('\n') + '\n', encoding: 'utf8', maxBuffer: 1 << 28 })
    assert.equal(r.status, 0, r.stderr)
    assert.equal(joinHex(splitDumps(r.stdout)[0]), hex(compile(src).wasm))
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})
