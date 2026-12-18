// A CLI release must carry tinc for every host the docs promise. 0.1.0-e3d5a67 went out with only tinc_darwin-arm64:
// zig was not on PATH and publish-cli caught its own "no Linux tinc" error as a warning. These pin the rule
// (cloud/release-manifest.mjs, also run by scripts/release-check.mjs on the live latest.txt) and the refusal.
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { mkdtempSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { manifestProblems, TINC_TARGETS } from '../cloud/release-manifest.mjs'

const h = (c: string) => c.repeat(64)
const base = `version=0.1.0-abc1234\nfile=tin-0.1.0-abc1234.tgz\nsha256=${h('a')}\ncommit=abc1234\nnode=>=24\n`
const tinc = (t: string) => `tinc_${t}=tinc-0.1.0-abc1234-${t}.tgz ${h('b')}\n`
const native = `native_tools=install-native-0.1.0-abc1234.sh ${h('c')}\n`
const full = base + TINC_TARGETS.map(tinc).join('') + native

test('a complete manifest has all three tinc lines, each with a sha256', () => {
  assert.deepEqual(TINC_TARGETS, ['darwin-arm64', 'linux-arm64', 'linux-x64'])
  assert.deepEqual(manifestProblems(full), [])
})

test('the 0.1.0-e3d5a67 manifest (darwin only) is refused', () => {
  const p = manifestProblems(base + tinc('darwin-arm64') + native)
  assert.deepEqual(p, ['no tinc_linux-arm64=', 'no tinc_linux-x64='])
})

test('a tinc line without a checksum is refused', () => {
  const p = manifestProblems(full.replace(`tinc-0.1.0-abc1234-linux-x64.tgz ${h('b')}`, 'tinc-0.1.0-abc1234-linux-x64.tgz'))
  assert.equal(p.length, 1)
  assert.match(p[0], /tinc_linux-x64= is not "<file> <sha256>"/)
})

test('--no-linux / --no-tinc drop only what they say', () => {
  assert.deepEqual(manifestProblems(base + tinc('darwin-arm64') + native, { linux: false }), [])
  assert.deepEqual(manifestProblems(base + native, { tinc: false }), [])
  assert.deepEqual(manifestProblems(base + native, { linux: false }), ['no tinc_darwin-arm64='])
})

test('publish-cli refuses, before building or uploading, when zig/cmake/ninja are missing', () => {
  const home = mkdtempSync(join(tmpdir(), 'tin-pub-home-'))
  const r = spawnSync(process.execPath, [new URL('../cloud/publish-cli.mjs', import.meta.url).pathname, '--dry-run'], {
    encoding: 'utf8', env: { HOME: home, PATH: '/usr/bin:/bin' }, timeout: 30_000,
  })
  assert.equal(r.status, 1, r.stdout + r.stderr)
  assert.match(r.stderr, /refusing: the Linux builds need zig, cmake, ninja .*--no-linux/)
  assert.match(r.stderr, /nothing was uploaded/)
})
