// The registry archive (src/pkg-archive.ts): deterministic ustar, and every hostile entry refused.

import { test } from 'node:test'
import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { mkdtempSync, readFileSync, symlinkSync, writeFileSync, mkdirSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { badPath, bytes, globMatch, pack, packable, text, unpack, MAX_ARCHIVE_BYTES } from '../src/pkg-archive.ts'

const files = [
  { path: 'tin.toml', data: bytes('[package]\nname = "@tin/demo"\nversion = "0.1.0"\n') },
  { path: 'lib.tin', data: bytes('fn hi(): string => "hi"\n') },
  { path: 'src/deep/' + 'a'.repeat(90) + '.tin', data: bytes('fn x(): int => 1\n') },
]

test('the same files give the same bytes, in any order', () => {
  const a = pack(files)
  const b = pack([...files].reverse())
  assert.deepEqual(a, b)
  assert.equal(a.length % 512, 0)
  const back = unpack(a)
  assert.deepEqual(back.map((f) => f.path), ['lib.tin', 'src/deep/' + 'a'.repeat(90) + '.tin', 'tin.toml'])
  assert.equal(text(back[0]), 'fn hi(): string => "hi"\n')
})

test('system tar reads our archives, and we read what it lists', () => {
  const dir = mkdtempSync(join(tmpdir(), 'tin-ar-'))
  writeFileSync(join(dir, 'p.tar'), pack(files))
  const listed = execFileSync('tar', ['-tf', join(dir, 'p.tar')], { encoding: 'utf8' }).trim().split('\n')
  assert.deepEqual(listed, ['lib.tin', 'src/deep/' + 'a'.repeat(90) + '.tin', 'tin.toml'])
  execFileSync('tar', ['-xf', join(dir, 'p.tar'), '-C', dir])
  assert.equal(readFileSync(join(dir, 'lib.tin'), 'utf8'), 'fn hi(): string => "hi"\n')
})

test('hostile paths are refused when packing', () => {
  for (const p of ['/etc/passwd', '../x.tin', 'a/../../x.tin', 'a//b.tin', './a.tin', 'a\\b.tin', 'C:/x.tin', 'a\u0000b', '']) {
    assert.notEqual(badPath(p), '', p)
    assert.throws(() => pack([{ path: p, data: bytes('') }]), /not allowed/, p)
  }
  assert.throws(() => pack([{ path: 'A.tin', data: bytes('') }, { path: 'a.tin', data: bytes('') }]), /twice/)
  // critic B1/B2: Unicode twins (APFS merges NFC/NFD), bidi/zero-width spoofing, NTFS streams, devices, trailing dot/space
  for (const p of ['caf\u00e9.tin', 'cafe\u0301.tin', 'evil\u202enit.tin', 'a\u200b.tin', 'a.tin:x', 'CON.tin', 'nul', 'src/com1.tin', 'LPT9', 'a.tin.', 'a.tin ', 'my file.tin', '.hidden.tin', 'x/.git/a.tin']) {
    assert.notEqual(badPath(p), '', JSON.stringify(p))
  }
  assert.equal(badPath('src/console.tin'), '', 'only the exact device basename')
  assert.equal(badPath('a-b_c.1.tin'), '')
  assert.throws(() => pack([{ path: 'big.bin', data: new Uint8Array(MAX_ARCHIVE_BYTES + 1) }]), /at most 10 MB of files; this one is 1 byte over/)
})

/** A tar made by the system tool (so not by our writer): links, dirs, traversal. */
function systemTar(setup: (dir: string) => string[], extra: string[] = []): Uint8Array {
  const dir = mkdtempSync(join(tmpdir(), 'tin-ar-sys-'))
  const names = setup(dir)
  execFileSync('tar', ['--format', 'ustar', '-cf', join(dir, '..', 'out-' + dir.split('/').pop() + '.tar'), ...extra, ...names], { cwd: dir })
  return new Uint8Array(readFileSync(join(dir, '..', 'out-' + dir.split('/').pop() + '.tar')))
}

test('links, folders and ../ entries in an archive are refused when reading', () => {
  const link = systemTar((d) => {
    symlinkSync('/etc/passwd', join(d, 'evil.tin'))
    return ['evil.tin']
  })
  assert.throws(() => unpack(link), /only plain files/)
  const folder = systemTar((d) => {
    mkdirSync(join(d, 'sub'))
    writeFileSync(join(d, 'sub', 'a.tin'), 'x')
    return ['sub']
  })
  assert.throws(() => unpack(folder), /only plain files/)
  // ../ by editing a header we wrote (keeps the checksum honest so only the path check can refuse it)
  const ok = pack([{ path: 'xx/a.tin', data: bytes('x') }])
  const bad = ok.slice()
  bad.set(bytes('../a.tin'), 0)
  let sum = 0
  for (let i = 0; i < 512; i++) sum += i >= 148 && i < 156 ? 32 : bad[i]
  bad.set(bytes(sum.toString(8).padStart(6, '0') + '\0 '), 148)
  assert.throws(() => unpack(bad), /'\.\.' path segment is not allowed/)
})

test('cut, padded or corrupted archives are refused', () => {
  const ok = pack(files)
  assert.throws(() => unpack(ok.slice(0, ok.length - 512)), /lone empty block/)
  assert.throws(() => unpack(ok.slice(0, ok.length - 1024)), /ends without/)
  assert.throws(() => unpack(ok.slice(0, 700)), /multiple of 512/)
  const flipped = ok.slice()
  flipped[3] ^= 1
  assert.throws(() => unpack(flipped), /checksum/)
  const trailing = new Uint8Array(ok.length + 512)
  trailing.set(ok)
  trailing[ok.length + 10] = 1
  assert.throws(() => unpack(trailing), /after the end/)
})

test('what a package may contain', () => {
  assert.ok(packable('tin.toml'))
  assert.ok(packable('src/a.tin'))
  assert.ok(packable('README.md'))
  assert.ok(!packable('.tin/pkgs/x/lib.tin'))
  assert.ok(!packable('.git/x.tin'))
  assert.ok(!packable('install.sh'))
  assert.ok(!packable('package.json'))
  assert.ok(!packable('node_modules/x.tin'))
  assert.ok(packable('assets/logo.svg', ['assets/**']))
  assert.ok(globMatch('assets/**', 'assets/a/b.png'))
  assert.ok(globMatch('data/*.json', 'data/x.json'))
  assert.ok(!globMatch('data/*.json', 'data/sub/x.json'))
  assert.ok(globMatch('**/*.svg', 'a/b/c.svg') && globMatch('**/*.svg', 'c.svg'))
})
