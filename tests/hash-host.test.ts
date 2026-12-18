// sha1, sha256, sha512, hmacSha256, hmacSha512 and std/eth's keccak256 on every path they take (src/prelude.ts hashing,
// the `digest` host import): natively src/native/digest.c (the CPU's SHA instructions; here also compiled alone, with and
// without them), under tin run node:crypto from 128 bytes on and the prelude's Tin code below that, the Tin code on WASI
// and wherever there is no node:crypto (as in a browser), the Host ABI reference (tests/tinhost.mjs). Each prints the
// bytes node:crypto gives, at every padding edge (55/56, 63/64/65, 111/112, 127/128/129), empty input, keys shorter and
// longer than a block, and a megabyte.

import { test } from 'node:test'
import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { createHash, createHmac, getHashes, randomBytes } from 'node:crypto'
import { mkdtempSync, writeFileSync } from 'node:fs'
import { homedir, tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { keccak256 } from '../src/eip8004.ts'
import { compile } from '../src/compiler.ts'
import { bundle } from '../src/modules.ts'
import { instantiate } from '../src/runtime.ts'
import { nativeAvailable } from '../src/native.ts'
import { linkWasi, parseModule, shimBytes, shimDataEnd } from '../src/wasi.ts'
import { lines } from './helpers.ts'
import { runTinhost } from './tinhost.mjs'

const root = join(dirname(fileURLToPath(import.meta.url)), '..')
const tin = join(root, 'bin/tin')
const nat = join(root, 'src/native')
const dir = mkdtempSync(join(tmpdir(), 'tin-hash-host-'))
const wasmtime = [join(homedir(), '.wasmtime/bin/wasmtime'), 'wasmtime'].find((p) => spawnSync(p, ['--version']).status === 0)
const cc = process.env.CC ?? 'cc'
const hasCc = spawnSync(cc, ['--version'], { stdio: 'ignore' }).status === 0

// the inputs: prefixes of one text, so Tin and JavaScript build the same bytes
const BASE = '0123456789abcdefghijklmnopqrstuvwxyz'
const text = (n: number) => BASE.repeat(Math.ceil(n / BASE.length) + 1).slice(0, n)
const SIZES = [0, 1, 55, 56, 57, 63, 64, 65, 111, 112, 113, 127, 128, 129, 200, 1000, 65536, 1000000]
const KEYS = [0, 1, 32, 64, 65, 128, 129, 200]
const MESSAGES = [0, 12, 127, 128, 300]

const PROGRAM = `fn text(n: int): string => "${BASE}".repeat(n / ${BASE.length} + 2).slice(0, n)
fn main() {
  for n in [${SIZES.join(', ')}] {
    let b = text(n).bytes()
    print("{n} {sha1(b).hex()} {sha256(b).hex()} {sha512(b).hex()}")
  }
  for k in [${KEYS.join(', ')}] {
    for m in [${MESSAGES.join(', ')}] {
      print("{k} {m} {hmacSha256(text(k).bytes(), text(m).bytes()).hex()} {hmacSha512(text(k).bytes(), text(m).bytes()).hex()}")
    }
  }
}
`
const hex = (alg: string, s: string) => createHash(alg).update(s).digest('hex')
const hmac = (alg: string, k: string, m: string) => createHmac(alg, k).update(m).digest('hex')
const WANT = [
  ...SIZES.map((n) => `${n} ${hex('sha1', text(n))} ${hex('sha256', text(n))} ${hex('sha512', text(n))}`),
  ...KEYS.flatMap((k) => MESSAGES.map((m) => `${k} ${m} ${hmac('sha256', text(k), text(m))} ${hmac('sha512', text(k), text(m))}`)),
]
const file = join(dir, 'hashes.tin')
writeFileSync(file, PROGRAM)

const ETH = `import "std/eth"
fn main() {
  for n in [0, 3, 135, 136, 137, 272, 1000] { print(eth.keccak256("x".repeat(n).bytes()).hex()) }
}
`
const ETH_WANT = [0, 3, 135, 136, 137, 272, 1000].map((n) => Buffer.from(keccak256(Buffer.alloc(n, 120))).toString('hex'))
const ethFile = join(dir, 'eth.tin')
writeFileSync(ethFile, ETH)

/** node:crypto as the runtime finds it (process.getBuiltinModule), with every call into it counted */
function countCrypto(): { calls: Record<string, number>; undo: () => void } {
  const c = process.getBuiltinModule('node:crypto') as Record<string, (...a: unknown[]) => unknown>
  const calls: Record<string, number> = { hash: 0, createHash: 0, createHmac: 0 }
  const real = { hash: c.hash, createHash: c.createHash, createHmac: c.createHmac }
  for (const name of Object.keys(real) as (keyof typeof real)[]) c[name] = (...a: unknown[]) => (calls[name]++, real[name](...a))
  return { calls, undo: () => Object.assign(c, real) }
}

test('tin run: every digest is the bytes node:crypto gives', async () => {
  assert.deepEqual(await lines(PROGRAM), WANT)
})

test('tin run hands 128 bytes and more to node:crypto, and hashes less in the module (a call costs about two blocks)', async () => {
  const { calls, undo } = countCrypto()
  try {
    assert.deepEqual(await lines('fn main() {\n  print(sha256("x".repeat(127).bytes()).hex())\n  print(hmacSha512("k".bytes(), "m".bytes()).hex())\n}\n'), [hex('sha256', 'x'.repeat(127)), hmac('sha512', 'k', 'm')])
    assert.deepEqual(calls, { hash: 0, createHash: 0, createHmac: 0 })
    assert.deepEqual(await lines('fn main() {\n  print(sha1("x".repeat(128).bytes()).hex())\n  print(hmacSha256("k".bytes(), "m".repeat(5000).bytes()).hex())\n}\n'), [hex('sha1', 'x'.repeat(128)), hmac('sha256', 'k', 'm'.repeat(5000))])
    assert.equal(calls.hash + calls.createHash, 1)
    assert.equal(calls.createHmac, 1)
  } finally {
    undo()
  }
})

test('the module asks its host for a digest, and every shim answers the import', () => {
  const imports = parseModule(compile(PROGRAM, 'hashes.tin').wasm).imports.map((i) => `${i.module}.${i.name}`)
  assert.ok(imports.includes('tin.digest'), imports.join(' '))
  for (const flavor of ['wasi', 'p2', 'p2http', 'abi', 'abiserve'] as const) {
    assert.ok(parseModule(shimBytes(flavor)).exports.some((e) => e.name === 'tin_digest'), flavor)
  }
  // only the Host ABI's shim passes it on (to src/native/digest.c); a WASI shim answers 0 and the Tin code hashes
  assert.ok(parseModule(shimBytes('abi')).imports.some((i) => i.module === 'tinhost' && i.name === 'digest'))
  assert.ok(!parseModule(shimBytes('wasi')).imports.some((i) => i.name === 'digest'))
})

test('without node:crypto (as in a browser) the prelude\'s Tin code gives the same bytes at every size', () => {
  // the runtime looks node:crypto up with process.getBuiltinModule: here it finds none
  const hide = 'data:text/javascript,const g = process.getBuiltinModule; process.getBuiltinModule = (m) => (m === "node:crypto" ? undefined : g(m))'
  for (const [f, want] of [[file, WANT], [ethFile, ETH_WANT]] as const) {
    const r = spawnSync(process.execPath, ['--import', hide, tin, 'run', f], { encoding: 'utf8', maxBuffer: 1 << 24 })
    assert.equal(r.status, 0, r.stderr)
    assert.deepEqual(r.stdout.trimEnd().split('\n'), want)
  }
})

test('std/eth keccak256 uses node:crypto when available and always returns the same bytes', async () => {
  const { calls, undo } = countCrypto()
  try {
    const j = bundle(ethFile, ETH)
    let out = ''
    const instance = await instantiate(compile(j.src, ethFile, { segments: j.segments }).wasm, { write: (t) => (out += t), compile })
    await instance.run()
    assert.deepEqual(out.trimEnd().split('\n'), ETH_WANT)
    assert.equal(calls.hash + calls.createHash, getHashes().includes('keccak-256') ? ETH_WANT.length : 0)
  } finally {
    undo()
  }
})

test('the Host ABI reference (tests/tinhost.mjs) prints the same digests', async () => {
  const wasm = compile(PROGRAM, 'hashes.tin', { dataStart: shimDataEnd('abi') }).wasm
  const r = await runTinhost(linkWasi(wasm, 'abi'))
  assert.deepEqual(r.stdout.trimEnd().split('\n'), WANT)
})

test('WASI 0.2 and preview 1: the Tin code, the same digests', { skip: wasmtime ? false : 'wasmtime is not installed' }, () => {
  for (const flags of [[], ['--preview1']]) {
    const out = join(dir, `hashes${flags.length}.wasm`)
    const b = spawnSync(tin, ['build', '--target', 'wasi', ...flags, file, '-o', out], { encoding: 'utf8' })
    assert.equal(b.status, 0, b.stderr)
    assert.deepEqual(spawnSync(wasmtime!, ['run', out], { encoding: 'utf8', maxBuffer: 1 << 24 }).stdout.trimEnd().split('\n'), WANT, flags.join(' '))
  }
})

test('a native executable (src/native/digest.c) prints the same digests, keccak256 too', { skip: nativeAvailable() ? false : 'wasm2c (wabt) is not installed' }, () => {
  for (const [f, want] of [[file, WANT], [ethFile, ETH_WANT]] as const) {
    const exe = f.replace(/\.tin$/, '')
    const b = spawnSync(tin, ['build', f, '--native', '-o', exe], { encoding: 'utf8' })
    assert.equal(b.status, 0, b.stderr)
    assert.deepEqual(spawnSync(exe, [], { encoding: 'utf8', maxBuffer: 1 << 24 }).stdout.trimEnd().split('\n'), want)
  }
})

// src/native/digest.c alone, from a small driver: "kind keyhex datahex" lines in, the digest's hex out; once as it builds
// for this machine (its SHA instructions, where it has them) and once with TIN_DIGEST_PORTABLE (the C of every other)
const DRIVER = `#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include "tinhost.h"
static unsigned char key[4096], data[1 << 21];
static char line[1 << 23];
static size_t unhex(const char* s, unsigned char* out) {
  size_t n = 0;
  if (*s == '-') return 0;
  for (; s[0] && s[1]; s += 2) out[n++] = (unsigned char)(((s[0] <= '9' ? s[0] - '0' : s[0] - 'a' + 10) << 4) | (s[1] <= '9' ? s[1] - '0' : s[1] - 'a' + 10));
  return n;
}
int main(void) {
  while (fgets(line, sizeof line, stdin)) {
    int kind = atoi(strtok(line, " \\n"));
    size_t kn = unhex(strtok(NULL, " \\n"), key), dn = unhex(strtok(NULL, " \\n"), data);
    unsigned char out[64];
    if (!th_digest(kind, key, kn, data, dn, out)) { puts("none"); continue; }
    for (int i = 0; i < th_digest_size(kind); i++) printf("%02x", out[i]);
    putchar('\\n');
  }
  return 0;
}
`
test('src/native/digest.c gives node:crypto\'s bytes with the CPU\'s SHA instructions and without them', { skip: hasCc ? false : 'no C compiler' }, () => {
  const algs = ['', 'sha1', 'sha256', 'sha512', 'sha256', 'sha512', 'keccak-256']
  const cases: [number, Buffer, Buffer][] = []
  for (const kind of [1, 2, 3, 6]) for (const n of [0, 1, 55, 56, 63, 64, 65, 111, 112, 119, 120, 127, 128, 129, 135, 136, 137, 255, 256, 1000, 65536, 1000003]) cases.push([kind, Buffer.alloc(0), randomBytes(n)])
  for (const kind of [4, 5]) for (const k of KEYS) for (const m of MESSAGES) cases.push([kind, randomBytes(k), randomBytes(m)])
  const want = cases.map(([kind, k, d]) => kind === 6 ? Buffer.from(keccak256(d)).toString('hex') : (kind === 4 || kind === 5 ? createHmac(algs[kind], k) : createHash(algs[kind])).update(d).digest('hex'))
  const input = cases.map(([kind, k, d]) => `${kind} ${k.length ? k.toString('hex') : '-'} ${d.length ? d.toString('hex') : '-'}`).join('\n') + '\n7 - -\n'
  writeFileSync(join(dir, 'driver.c'), DRIVER)
  for (const defs of [[], ['-DTIN_DIGEST_PORTABLE']]) {
    const exe = join(dir, `digest${defs.length}`)
    const b = spawnSync(cc, ['-O2', '-Wall', '-Werror', ...defs, `-I${nat}`, '-o', exe, join(dir, 'driver.c'), join(nat, 'digest.c')], { encoding: 'utf8' })
    assert.equal(b.status, 0, b.stderr)
    const got = spawnSync(exe, [], { input, encoding: 'utf8', maxBuffer: 1 << 24 }).stdout.trimEnd().split('\n')
    // (kind 7 is none: the module's Tin code would do it)
    assert.deepEqual(got, [...want, 'none'], defs.join(' ') || 'this machine')
  }
})

test('--cross builds for a baseline CPU still carry the SHA instructions, to use where the CPU says it has them', (t) => {
  const zig = process.env.TIN_ZIG || ['zig'].find((z) => spawnSync(z, ['version'], { stdio: 'ignore' }).status === 0) || (spawnSync('python3', ['-m', 'ziglang', 'version'], { stdio: 'ignore' }).status === 0 ? 'py' : '')
  if (!zig || !nativeAvailable()) return t.skip('zig or wasm2c is not installed')
  for (const [target, op] of [['linux-arm64', 'sha256h'], ['linux-x64', 'sha256rnds2']]) {
    const exe = join(dir, `hashes-${target}`)
    const r = spawnSync(tin, ['build', file, '--native', '--cross', target, '-o', exe], { encoding: 'utf8' })
    assert.equal(r.status, 0, r.stderr)
    // (an objdump that reads the other architecture, as LLVM's does, shows them; others are skipped)
    const d = spawnSync('objdump', ['-d', exe], { encoding: 'utf8', maxBuffer: 1 << 28 })
    if (d.status === 0 && d.stdout.includes('file format elf64')) assert.ok(d.stdout.includes(op), `${target}: no ${op}`)
  }
})
