// tin secrets set|unset|ls NAME --local: model keys in this machine's keychain. A fake `security`
// (macOS) / `secret-tool` (Linux) on PATH records what tin sends it, so the test checks the value never goes in argv.

import { test } from 'node:test'
import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { join } from 'node:path'
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { localNames, withLocalSecrets, type Keychain } from '../src/local-secrets.ts'

const root = join(import.meta.dirname, '..')

test('withLocalSecrets: the environment first; the keychain only for stored names, once each', () => {
  const dir = mkdtempSync(join(tmpdir(), 'tin-ls-'))
  try {
    const asked: string[] = []
    const kc: Keychain = { where: 'test', set: () => undefined, remove: () => undefined, get: (n) => (asked.push(n), n === 'K' ? 'from-keychain' : undefined) }
    // no index: the env function itself, untouched
    const env = (n: string) => ({ E: 'from-env', EMPTY: '' } as Record<string, string>)[n]
    assert.equal(withLocalSecrets(env, dir, kc), env)
    writeFileSync(join(dir, 'local-secrets.json'), JSON.stringify({ names: ['K', 'E', 'EMPTY', 'GONE'] }))
    const look = withLocalSecrets(env, dir, kc)
    assert.equal(look('E'), 'from-env')
    assert.equal(look('K'), 'from-keychain')
    assert.equal(look('K'), 'from-keychain')
    assert.equal(look('OTHER'), undefined)
    assert.equal(look('GONE'), undefined)
    // an empty variable doesn't hide a stored key (as `ANTHROPIC_API_KEY= tin run` would otherwise)
    assert.equal(look('EMPTY'), '')
    assert.deepEqual(asked, ['K', 'GONE', 'EMPTY'])
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

// a stand-in for /usr/bin/security: `-i` reads one add-generic-password line from stdin; find/delete by account
const fakeSecurity = `#!/usr/bin/env node
const fs = require('fs'); const path = require('path')
const store = process.env.FAKE_STORE
const db = fs.existsSync(store) ? JSON.parse(fs.readFileSync(store, 'utf8')) : {}
fs.appendFileSync(store + '.argv', JSON.stringify(process.argv.slice(2)) + '\\n')
const a = process.argv.slice(2)
const save = () => fs.writeFileSync(store, JSON.stringify(db))
if (a[0] === '-i') {
  const line = fs.readFileSync(0, 'utf8')
  const toks = []; let m; const re = /"((?:[^"\\\\]|\\\\.)*)"|(\\S+)/g
  while ((m = re.exec(line))) toks.push(m[1] !== undefined ? m[1].replace(/\\\\(.)/g, '$1') : m[2])
  if (toks[0] !== 'add-generic-password' || toks[toks.indexOf('-s') + 1] !== 'tin') process.exit(3)
  db[toks[toks.indexOf('-a') + 1]] = toks[toks.indexOf('-w') + 1]; save(); process.exit(0)
}
const acct = a[a.indexOf('-a') + 1]
if (a[0] === 'find-generic-password') { if (!(acct in db)) process.exit(44); process.stdout.write(db[acct] + '\\n'); process.exit(0) }
if (a[0] === 'delete-generic-password') { if (!(acct in db)) process.exit(44); delete db[acct]; save(); process.exit(0) }
process.exit(2)
`

test('tin secrets --local: set (from stdin, never argv), ls, unset; the index holds names only', { skip: process.platform !== 'darwin' && 'the fake is for macOS security' }, () => {
  const dir = mkdtempSync(join(tmpdir(), 'tin-ls-cli-'))
  try {
    const bin = join(dir, 'bin')
    mkdirSync(bin, { recursive: true })
    writeFileSync(join(bin, 'security'), fakeSecurity)
    chmodSync(join(bin, 'security'), 0o755)
    const store = join(dir, 'store.json')
    const env: Record<string, string | undefined> = { ...process.env, PATH: `${bin}:${process.env.PATH}`, TIN_HOME: join(dir, 'home'), FAKE_STORE: store }
    delete env.TIN_TEST_KEY
    const tin = (args: string[], input = '') => spawnSync(process.execPath, [join(root, 'bin', 'tin'), ...args], { cwd: dir, input, encoding: 'utf8', env })
    const secret = 'sk-"quoted" \\ value'
    const s = tin(['secrets', 'set', 'TIN_TEST_KEY', '--local'], secret + '\n')
    assert.equal(s.status, 0, s.stderr)
    assert.match(s.stdout, /^stored TIN_TEST_KEY in the macOS Keychain/)
    assert.deepEqual(JSON.parse(readFileSync(store, 'utf8')), { TIN_TEST_KEY: secret })
    assert.ok(!readFileSync(store + '.argv', 'utf8').includes('sk-'), 'the value was in argv')
    // the index holds names only
    assert.deepEqual(localNames(join(dir, 'home')), ['TIN_TEST_KEY'])
    assert.ok(!readFileSync(join(dir, 'home', 'local-secrets.json'), 'utf8').includes('sk-'))
    assert.equal(tin(['secrets', 'ls', '--local']).stdout, 'TIN_TEST_KEY\n')
    // refused: a value in argv, --app with --local, a bad name
    assert.equal(tin(['secrets', 'set', 'X', 'value', '--local']).status, 2)
    assert.equal(tin(['secrets', 'set', 'X', '--local', '--app', 'a']).status, 2)
    assert.equal(tin(['secrets', 'set', '1X', '--local'], 'v').status, 2)
    const u = tin(['secrets', 'unset', 'TIN_TEST_KEY', '--local'])
    assert.equal(u.status, 0, u.stderr)
    assert.deepEqual(JSON.parse(readFileSync(store, 'utf8')), {})
    assert.equal(tin(['secrets', 'ls', '--local']).stdout.startsWith('(no local secrets'), true)
    assert.ok(existsSync(join(dir, 'home', 'local-secrets.json')))
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})
