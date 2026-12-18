// `tin mesh ca | cert | whoami` in the native tin (compiler/meshcli.tin): the same messages as the Node tin, private
// files 0600, no key ever printed, and identities each of the two accepts from the other. Files only: no session is
// opened, HOME is a temporary directory.
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { mkdtempSync, readdirSync, readFileSync, realpathSync, statSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { nativeAvailable } from '../src/native.ts'
import { loadIdentity } from '../src/mesh-identity.ts'
import { nativeTinc } from './tinc-native.ts'

const root = join(dirname(fileURLToPath(import.meta.url)), '..')
const tin = join(root, 'bin/tin')
const skip = nativeAvailable() ? false : 'wasm2c (wabt) is not installed'

function side(native: boolean) {
  const t = nativeTinc()
  const home = realpathSync(mkdtempSync(join(tmpdir(), 'tin-mesh-home-')))
  const run = (args: string[], extra: Record<string, string> = {}) => {
    const env = { ...t.env, HOME: home, PWD: home, TINC_AS: 'tin', ...extra, ...(native ? {} : { PATH: process.env.PATH! }) }
    const r = spawnSync(native ? t.exe : process.execPath, [...(native ? [] : [tin]), 'mesh', ...args], { cwd: home, encoding: 'utf8', env })
    assert.ok(!/PRIVATE KEY/.test(r.stdout + r.stderr), 'a key was printed')
    return { status: r.status, stdout: r.stdout.replaceAll(home, '~'), stderr: r.stderr.replaceAll(home, '~') }
  }
  return { home, run }
}

const steps: string[][] = [
  ['whoami'], ['cert', 'early'], ['ca'], ['ca'], ['cert'], ['cert', 'bad.name'], ['cert', 'a', '--serves', 'ok,sp ace'],
  ['cert', '--serves', 'arm-*, so101', 'bench'], ['whoami'], ['cert', 'plain', '--out', 'other'], ['nope'], [],
]

test('native tin mesh: the same messages, statuses and private file modes', { skip }, () => {
  const [node, native] = [side(false), side(true)]
  for (const args of steps) assert.deepEqual(native.run(args), node.run(args), args.join(' '))
  assert.deepEqual(native.run(['whoami'], { TIN_MESH_IDENTITY: 'other' }), node.run(['whoami'], { TIN_MESH_IDENTITY: 'other' }))
  assert.deepEqual(native.run(['whoami'], { STRANDS_MESH_IDENTITY: 'gone' }), node.run(['whoami'], { STRANDS_MESH_IDENTITY: 'gone' }))
  for (const dir of ['.tin/mesh/ca', '.tin/mesh/identity', 'other']) {
    const a = join(node.home, dir), b = join(native.home, dir)
    assert.deepEqual(readdirSync(b).sort(), readdirSync(a).sort(), dir)
    for (const f of readdirSync(b)) assert.equal(statSync(join(b, f)).mode & 0o777, 0o600, `${dir}/${f}`)
    assert.equal(statSync(b).mode & 0o777, 0o700, dir)
  }
})

test('native tin mesh: each accepts the other\'s identities, and a foreign certificate is refused', { skip }, () => {
  const [node, native] = [side(false), side(true)]
  for (const s of [node, native]) {
    assert.equal(s.run(['ca']).status, 0)
    assert.equal(s.run(['cert', 'peer', '--serves', 'arm-*']).status, 0)
  }
  const dir = (s: { home: string }) => join(s.home, '.tin/mesh/identity')
  // the Node tin's loader on what the native one wrote, and the other way round
  const id = loadIdentity(dir(native))
  assert.deepEqual([id.name, id.serves], ['peer', ['arm-*']])
  assert.match(readFileSync(join(dir(native), 'key.pem'), 'utf8'), /^-----BEGIN PRIVATE KEY-----/)
  const r = native.run(['whoami'], { TIN_MESH_IDENTITY: dir(node) })
  assert.equal(r.status, 0, r.stderr)
  assert.match(r.stdout, /^peer \(.*\), serves arm-\*$/m)
  // another mesh's ca.pem beside this certificate
  const mixed = mkdtempSync(join(tmpdir(), 'tin-mesh-mixed-'))
  spawnSync('sh', ['-c', 'cp "$1/cert.pem" "$1/key.pem" "$3" && cp "$2/ca.pem" "$3"', 'sh', dir(native), dir(node), mixed])
  const a = native.run(['whoami'], { TIN_MESH_IDENTITY: mixed }), b = node.run(['whoami'], { TIN_MESH_IDENTITY: mixed })
  assert.deepEqual(a, b)
  assert.equal(a.status, 2)
  // one byte of the signed part changed: the name is not what the CA signed
  const forged = mkdtempSync(join(tmpdir(), 'tin-mesh-forged-'))
  const der = Buffer.from(readFileSync(join(dir(native), 'cert.pem'), 'utf8').replace(/-----[^-]+-----|\s/g, ''), 'base64')
  der[der.lastIndexOf('peer')] = 'x'.charCodeAt(0)
  writeFileSync(join(forged, 'cert.pem'), `-----BEGIN CERTIFICATE-----\n${der.toString('base64').match(/.{1,64}/g)!.join('\n')}\n-----END CERTIFICATE-----\n`)
  spawnSync('sh', ['-c', 'cp "$1/ca.pem" "$1/key.pem" "$2"', 'sh', dir(native), forged])
  const c = native.run(['whoami'], { TIN_MESH_IDENTITY: forged }), d = node.run(['whoami'], { TIN_MESH_IDENTITY: forged })
  assert.deepEqual(c, d)
  assert.equal(c.status, 2)
})
