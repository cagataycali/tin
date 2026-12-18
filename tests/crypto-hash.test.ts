// sha512, sha1, hmacSha512, pbkdf2Sha256 (prelude) and std/password: published test vectors
// (FIPS 180-4 examples, RFC 4231, RFC 7914 / RFC 6070 style), padding edges, range panics, and the same text on
// tin run, WASI and native. Vectors were checked against Python's hashlib and hmac.

import { test } from 'node:test'
import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { mkdtempSync, writeFileSync } from 'node:fs'
import { homedir, tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { nativeAvailable } from '../src/native.ts'
import { compile } from '../src/compiler.ts'
import { bundle } from '../src/modules.ts'
import { instantiate } from '../src/runtime.ts'
import type { RuntimeOptions } from '../src/runtime.ts'
import { emptyTape } from '../src/tape.ts'
import { lines, main, runTin } from './helpers.ts'

const root = join(dirname(fileURLToPath(import.meta.url)), '..')
const tin = join(root, 'bin/tin')
const dir = mkdtempSync(join(tmpdir(), 'tin-crypto-hash-'))
/** a program with `import "std/password"`: joined as the CLI does, then run in process (so a tape can be passed) */
async function runModule(src: string, opts: RuntimeOptions = {}): Promise<string> {
  const j = bundle(join(dir, 'main.tin'), src)
  let out = ''
  const instance = await instantiate(compile(j.src, join(dir, 'main.tin'), { segments: j.segments }).wasm, { write: (t) => (out += t), compile, ...opts })
  await instance.run()
  return out
}
const wasmtime = [join(homedir(), '.wasmtime/bin/wasmtime'), 'wasmtime'].find((p) => spawnSync(p, ['--version']).status === 0)

const VECTORS = main(`
  print(sha512("abc".bytes()).hex())
  print(sha512("".bytes()).hex())
  print(sha512("abcdefghbcdefghicdefghijdefghijkefghijklfghijklmghijklmnhijklmnoijklmnopjklmnopqklmnopqrlmnopqrsmnopqrstnopqrstu".bytes()).hex())
  print(sha1("abc".bytes()).hex())
  print(sha1("".bytes()).hex())
  print(sha1("abcdbcdecdefdefgefghfghighijhijkijkljklmklmnlmnomnopnopq".bytes()).hex())
  print(hmacSha512("Jefe".bytes(), "what do ya want for nothing?".bytes()).hex())
  print(hmacSha512("key".bytes(), "The quick brown fox jumps over the lazy dog".bytes()).hex())
  print(pbkdf2Sha256("password".bytes(), "salt".bytes(), 1, 32).hex())
  print(pbkdf2Sha256("password".bytes(), "salt".bytes(), 4096, 32).hex())
  print(pbkdf2Sha256("passwordPASSWORDpassword".bytes(), "saltSALTsaltSALTsaltSALTsaltSALTsalt".bytes(), 4096, 40).hex())
  print(pbkdf2Sha256("passwd".bytes(), "salt".bytes(), 1, 64).hex())
  print(pbkdf2Sha256("x".repeat(100).bytes(), "s".bytes(), 3, 70).hex())`)
const EXPECTED = [
  'ddaf35a193617abacc417349ae20413112e6fa4e89a97ea20a9eeee64b55d39a2192992a274fc1a836ba3c23a3feebbd454d4423643ce80e2a9ac94fa54ca49f',
  'cf83e1357eefb8bdf1542850d66d8007d620e4050b5715dc83f4a921d36ce9ce47d0d13c5d85f2b0ff8318d2877eec2f63b931bd47417a81a538327af927da3e',
  '8e959b75dae313da8cf4f72814fc143f8f7779c6eb9f7fa17299aeadb6889018501d289e4900f7e4331b99dec4b5433ac7d329eeb6dd26545e96e55b874be909',
  'a9993e364706816aba3e25717850c26c9cd0d89d',
  'da39a3ee5e6b4b0d3255bfef95601890afd80709',
  '84983e441c3bd26ebaae4aa1f95129e5e54670f1',
  '164b7a7bfcf819e2e395fbe73b56e0a387bd64222e831fd610270cd7ea2505549758bf75c05a994a6d034f65f8f0e6fdcaeab1a34d4a6b4b636e070a38bce737',
  'b42af09057bac1e2d41708e48a902e09b5ff7f12ab428a4fe86653c73dd248fb82f948a549f7b791a5b41915ee4d1ec3935357e4e2317250d0372afa2ebeeb3a',
  '120fb6cffcf8b32c43e7225256c4f837a86548c92ccc35480805987cb70be17b',
  'c5e478d59288c841aa530db6845c4c8d962893a001ce4e11a4963873aa98134a',
  '348c89dbcbd32b2f32d814b8116e84cf2b17347ebc1800181c4e2a1fb8dd53e1c635518c7dac47e9',
  '55ac046e56e3089fec1691c22544b605f94185216dde0465e68b9d57c20dacbc49ca9cccf179b645991664b39d77ef317c71b845b1e30bd509112041d3a19783',
  '3857cac27a1348771a95e77308b6c8908827d474efb9772f9248e7358c87f171693c5a200ff09beafb688a3b6c5abcc42ca27f996c9f74ddc1f787ed0081305db45ec6b84878',
]

test('sha512, sha1, hmacSha512 and pbkdf2Sha256 match the published vectors', async () => {
  assert.deepEqual(await lines(VECTORS), EXPECTED)
})

test('padding edges: a message that just fits the last block, and one that spills into another', async () => {
  const out = await lines(main(`
  print(sha512("x".repeat(111).bytes()).hex().slice(0, 16))
  print(sha512("x".repeat(112).bytes()).hex().slice(0, 16))
  print(sha512("x".repeat(128).bytes()).hex().slice(0, 16))
  print(sha1("x".repeat(55).bytes()).hex().slice(0, 16))
  print(sha1("x".repeat(56).bytes()).hex().slice(0, 16))
  print(sha1("a".repeat(1000000).bytes()).hex())
  print(sha512("a".repeat(1000000).bytes()).hex().slice(0, 32))`))
  assert.deepEqual(out, ['9a2a120825c23198', 'a3722b515ef40c91', 'e2e22f8422b54b06', 'cef734ba81a02447', '901305367c259952', '34aa973cd4c4daa4f61eeb2bdbad27316534016f', 'e718483d0ce769644e2e42c7bc15b463'])
})

test('pbkdf2Sha256 refuses rounds and lengths out of range', async () => {
  for (const [args, msg] of [['0, 32', /0 iterations is out of range/], ['100000001, 32', /100000001 iterations is out of range/], ['1, 0', /a length of 0 bytes is out of range/], ['1, 1025', /a length of 1025 bytes/]] as const) {
    const r = await runTin(main(`print(pbkdf2Sha256("p".bytes(), "s".bytes(), ${args}).len)`))
    assert.equal(r.kind, 'panic', args)
    assert.match(r.error!, msg)
  }
})

const PW = `import "std/password"
fn main() {
  let h = password.hashWith("hunter2", 1000)
  print(h.startsWith("$pbkdf2-sha256$1000$"))
  print(h.split("$").len)
  print(password.verify("hunter2", h))
  print(password.verify("hunter3", h))
  print(password.verify("", h))
  print(password.verify("hunter2", "garbage"))
  print(password.verify("hunter2", "$pbkdf2-sha256$0$c2FsdA==$xeR41ZKIyEGqUw22hFxMjZYok6ABzk4RpJY4c6qYE0o="))
  print(password.verify("password", "$pbkdf2-sha256$4096$c2FsdA==$xeR41ZKIyEGqUw22hFxMjZYok6ABzk4RpJY4c6qYE0o="))
  print(password.needsRehash(h))
  print(password.hashWith("hunter2", 1000) != h)
  print(password.defaultIterations())
}
`
const PW_OUT = 'true\n5\ntrue\nfalse\nfalse\nfalse\nfalse\ntrue\ntrue\ntrue\n600000\n'

test('std/password: hash, verify (a known PBKDF2 vector too), malformed hashes, needsRehash, fresh salts', async () => {
  assert.equal(await runModule(PW), PW_OUT)
})

test('password.hash uses the default 600000 rounds and a tape replays it to the same text', async () => {
  const src = `import "std/password"\nfn main() {\n  let h = password.hash("pw")\n  print(h)\n  print(password.verify("pw", h))\n}\n`
  const tape = emptyTape()
  const first = await runModule(src, { record: tape })
  assert.match(first, /^\$pbkdf2-sha256\$600000\$[A-Za-z0-9+/=]{24}\$[A-Za-z0-9+/=]{44}\ntrue\n$/)
  assert.equal(tape.bytes!.length, 1)
  assert.equal(await runModule(src, { replay: tape }), first)
})

test('WASI 0.2 and preview 1 print the vectors and the password checks exactly', { skip: wasmtime ? false : 'wasmtime is not installed' }, () => {
  for (const [name, src, want] of [['v', VECTORS, EXPECTED.join('\n') + '\n'], ['pw', PW, PW_OUT]] as const) {
    const f = join(dir, `${name}.tin`)
    writeFileSync(f, src)
    for (const flags of [[], ['--preview1']]) {
      const out = join(dir, `${name}${flags.length}.wasm`)
      const b = spawnSync(tin, ['build', '--target', 'wasi', ...flags, f, '-o', out], { encoding: 'utf8' })
      assert.equal(b.status, 0, b.stderr)
      assert.equal(spawnSync(wasmtime!, ['run', out], { encoding: 'utf8' }).stdout, want, `${name} ${flags.join(' ')}`)
    }
  }
})

test('a native executable prints the vectors and the password checks exactly', { skip: nativeAvailable() ? false : 'wasm2c (wabt) is not installed' }, () => {
  for (const [name, src, want] of [['vn', VECTORS, EXPECTED.join('\n') + '\n'], ['pwn', PW, PW_OUT]] as const) {
    const f = join(dir, `${name}.tin`)
    writeFileSync(f, src)
    const exe = join(dir, name)
    const b = spawnSync(tin, ['build', f, '--native', '-o', exe], { encoding: 'utf8' })
    assert.equal(b.status, 0, b.stderr)
    assert.equal(spawnSync(exe, [], { encoding: 'utf8' }).stdout, want, name)
  }
})
