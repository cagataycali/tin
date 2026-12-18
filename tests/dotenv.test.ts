// .env files: tin run / test / serve read ./.env.local then ./.env for keys the environment doesn't have;
// tin build never does. The parser is strict (a bad line is an error with its line number) and does no expansion.

import { test } from 'node:test'
import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { join } from 'node:path'
import { mkdtempSync, rmSync, writeFileSync, readFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { DotenvError, loadDotenv, parseDotenv } from '../src/dotenv.ts'

const root = join(import.meta.dirname, '..')

test('parseDotenv: the forms a .env file uses', () => {
  const text = [
    '# a comment',
    '',
    'PLAIN=hello world   ',
    'export EXPORTED=yes',
    'SPACED = around ',
    'COMMENTED=value # trailing comment',
    'HASH_IN=a#b',
    "SINGLE='no \\n escapes $HOME'",
    'DOUBLE="tab\\there \\"q\\" back\\\\slash\\nnl"',
    'MULTI="line one',
    'line two"',
    'EMPTY=',
    'EMPTY_COMMENT= # only a comment',
    'EQ=a=b=c',
    'NOEXPAND=$HOME/${USER}',
    'dotted.name=1',
  ].join('\n')
  assert.deepEqual(parseDotenv(text), [
    ['PLAIN', 'hello world'],
    ['EXPORTED', 'yes'],
    ['SPACED', 'around'],
    ['COMMENTED', 'value'],
    ['HASH_IN', 'a#b'],
    ['SINGLE', 'no \\n escapes $HOME'],
    ['DOUBLE', 'tab\there "q" back\\slash\nnl'],
    ['MULTI', 'line one\nline two'],
    ['EMPTY', ''],
    ['EMPTY_COMMENT', ''],
    ['EQ', 'a=b=c'],
    ['NOEXPAND', '$HOME/${USER}'],
    ['dotted.name', '1'],
  ])
  assert.deepEqual(parseDotenv('\uFEFFA=1\r\nB=2\r\n'), [['A', '1'], ['B', '2']])
})

test('parseDotenv: a bad line is an error naming file:line, never skipped', () => {
  const bad: [string, RegExp][] = [
    ['A=1\noops', /^\.env:2: expected KEY=VALUE, found 'oops'$/],
    ['1A=x', /^\.env:1: '1A' is not a variable name/],
    ['A B=x', /^\.env:1: 'A B' is not a variable name/],
    ['A="open', /^\.env:1: "…" is not closed$/],
    ['A=1\nB=2\nA=3', /^\.env:3: A is set twice \(first on line 1\); keep one$/],
    ["A='x' y", /^\.env:1: text after the closing ': 'y'$/],
  ]
  for (const [t, re] of bad) assert.throws(() => parseDotenv(t), (e: Error) => e instanceof DotenvError && re.test(e.message), t)
})

test('loadDotenv: the environment wins, then .env.local, then .env', () => {
  const dir = mkdtempSync(join(tmpdir(), 'tin-dotenv-'))
  try {
    writeFileSync(join(dir, '.env'), 'A=env\nB=env\nC=env\n')
    writeFileSync(join(dir, '.env.local'), 'B=local\n')
    const env: Record<string, string | undefined> = { A: 'real' }
    assert.deepEqual(loadDotenv(dir, env), { keys: ['B', 'C'], files: ['.env.local', '.env'] })
    assert.deepEqual(env, { A: 'real', B: 'local', C: 'env' })
    // an empty value in the environment is set: it is not overwritten
    const env2: Record<string, string | undefined> = { A: '' }
    loadDotenv(dir, env2)
    assert.equal(env2.A, '')
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

function project(files: Record<string, string>) {
  const dir = mkdtempSync(join(tmpdir(), 'tin-dotenv-cli-'))
  for (const [k, v] of Object.entries(files)) writeFileSync(join(dir, k), v)
  const env = { ...process.env }
  for (const k of ['A', 'B', 'SECRET']) delete env[k]
  const tin = (args: string[], extra: Record<string, string> = {}) => spawnSync(process.execPath, [join(root, 'bin', 'tin'), ...args], { cwd: dir, encoding: 'utf8', env: { ...env, ...extra } })
  return { dir, tin, done: () => rmSync(dir, { recursive: true, force: true }) }
}

const main = 'fn main() {\n  print("A={env("A")} B={env("B")}")\n}\n'

test('tin run: reads .env, says which names (never values) on stderr', () => {
  const p = project({ 'm.tin': main, '.env': 'A=one\nB="two words"\nSECRET=hunter2\n' })
  try {
    const r = p.tin(['run', 'm.tin'])
    assert.equal(r.status, 0, r.stderr)
    assert.equal(r.stdout, 'A=one B=two words\n')
    assert.equal(r.stderr, 'loaded .env: 3 keys (A, B, SECRET)\n')
    assert.ok(!r.stderr.includes('hunter2'))
    // the real environment wins, and isn't counted as loaded
    const r2 = p.tin(['run', 'm.tin'], { A: 'real' })
    assert.equal(r2.stdout, 'A=real B=two words\n')
    assert.equal(r2.stderr, 'loaded .env: 2 keys (B, SECRET)\n')
    // --no-env-file: not read at all
    const r3 = p.tin(['run', 'm.tin', '--no-env-file'])
    assert.equal(r3.stdout, 'A= B=\n')
    assert.equal(r3.stderr, '')
    // a flag after -- is the program's, so .env is still read
    const r4 = p.tin(['run', 'm.tin', '--', '--no-env-file'])
    assert.equal(r4.stdout, 'A=one B=two words\n')
  } finally {
    p.done()
  }
})

test('tin run: a bad .env stops before running, with the line', () => {
  const p = project({ 'm.tin': main, '.env': 'A=1\nnot a pair\n' })
  try {
    const r = p.tin(['run', 'm.tin'])
    assert.equal(r.status, 2)
    assert.equal(r.stdout, '')
    assert.equal(r.stderr, "tin run: .env:2: expected KEY=VALUE, found 'not a pair'  (or skip it: --no-env-file)\n")
  } finally {
    p.done()
  }
})

test('tin test reads .env; tin build and check never do', () => {
  const src = 'fn greet(): string => env("A")\n\nfn main() {\n  print(greet())\n}\n\ntest "from .env" {\n  assertEq(greet(), "one")\n}\n'
  const p = project({ 't.tin': src, '.env': 'A=one\n' })
  try {
    const t = p.tin(['test', 't.tin'])
    assert.equal(t.status, 0, t.stdout + t.stderr)
    assert.match(t.stderr, /^loaded \.env: 1 key \(A\)\n/)
    // a build doesn't read it (a broken .env doesn't matter), so no artifact carries a key
    writeFileSync(join(p.dir, '.env'), 'A=one\nbroken\n')
    const b = p.tin(['build', 't.tin', '-o', 't.wasm'])
    assert.equal(b.status, 0, b.stderr)
    assert.ok(!b.stderr.includes('.env'))
    assert.ok(!readFileSync(join(p.dir, 't.wasm')).includes(Buffer.from('one\n')))
    const c = p.tin(['check', 't.tin'])
    assert.equal(c.status, 0, c.stderr)
    assert.equal(c.stderr, '')
  } finally {
    p.done()
  }
})

test('tin caps names the variables each agent and main read with env()', () => {
  const src = [
    'tool fn home(): string => env("HOME")',
    '',
    'tool fn anyVar(name: string): string => env(name)',
    '',
    'agent Helper {',
    '  model: "mock",',
    '  tools: [home, anyVar]',
    '}',
    '',
    'agent Quiet {',
    '  model: "mock"',
    '}',
    '',
    'fn main() {',
    '  print(env("GREET_NAME") + env("A"))',
    '  print(Helper("hi") + Quiet("x"))',
    '}',
    '',
  ].join('\n')
  const p = project({ 'c.tin': src })
  try {
    const r = p.tin(['caps', 'c.tin'])
    assert.equal(r.status, 0, r.stderr)
    assert.match(r.stdout, /agent Helper\n(.*\n){3}  capabilities: {4}model, env\n  env: {13}HOME, and a name computed at run time\n\nagent Quiet\n(.*\n){3}  capabilities: {4}model\n\n/)
    assert.match(r.stdout, /main\n  capabilities: {4}env, model, output\n  env: {13}A, GREET_NAME, HOME, and a name computed at run time\n$/)
    const j = JSON.parse(p.tin(['caps', 'c.tin', '--json']).stdout)
    assert.deepEqual(j.agents.map((a: { env?: string[] }) => a.env), [['HOME', '*'], undefined])
    assert.deepEqual(j.mainEnv, ['A', 'GREET_NAME', 'HOME', '*'])
    // a program that reads nothing: no env line, no field (reports of such programs are unchanged)
    writeFileSync(join(p.dir, 'n.tin'), 'fn main() {\n  print("hi")\n}\n')
    const n = p.tin(['caps', 'n.tin', '--json'])
    assert.ok(!('mainEnv' in JSON.parse(n.stdout)), n.stdout)
  } finally {
    p.done()
  }
})

test('tinc parses .env the same as tin (compiler/dotenv.tin on the same cases, and random ones)', () => {
  const cases = [
    '# a comment\n\nPLAIN=hello world   \nexport EXPORTED=yes\nSPACED = around \nCOMMENTED=value # trailing comment\nHASH_IN=a#b',
    "SINGLE='no \\n escapes $HOME'\nDOUBLE=\"tab\\there \\\"q\\\" back\\\\slash\\nnl\"\nMULTI=\"line one\nline two\"\nEMPTY=\nEMPTY_COMMENT= # only a comment\nEQ=a=b=c\nNOEXPAND=$HOME/${USER}\ndotted.name=1",
    '\uFEFFA=1\r\nB=2\r\n', 'A=1\noops', '1A=x', 'A B=x', 'A="open', 'A=1\nB=2\nA=3', "A='x' y", "A='x' # ok", 'A="a\\qb"', 'A=#x', 'A= \t v \t',
    'export  B=2', '=x', 'A.b_9=1', "A='multi\nline'\nB=1", 'A="x"y',
  ]
  let seed = 3
  const r = () => ((seed = (seed * 1103515245 + 12345) % 2147483648) / 2147483648)
  const bits = ['A', 'b', '_', '9', '.', '=', ' ', '#', '"', "'", '\\', 'n', '\n', 'export ', 'x', '\t']
  for (let i = 0; i < 400; i++) {
    let t = ''
    const n = 1 + Math.floor(r() * 14)
    for (let k = 0; k < n; k++) t += bits[Math.floor(r() * bits.length)]
    cases.push(t)
  }
  const dir = mkdtempSync(join(tmpdir(), 'tin-dotenv-tinc-'))
  writeFileSync(join(dir, 'cases'), cases.join('\x1e'))
  const got = spawnSync(process.execPath, [join(root, 'bin/tin'), 'run', join(root, 'tests/fixtures/dotenv-tinc.tin'), '--no-env-file', join(dir, 'cases')], { encoding: 'utf8' })
  const esc = (v: string) => v.replaceAll('\\', '\\\\').replaceAll('\n', '\\n').replaceAll('\r', '\\r')
  const want = cases
    .map((c) => {
      try {
        return parseDotenv(c).map(([k, v]) => `${k}\t${esc(v)}\n`).join('') + '---\n'
      } catch (e) {
        if (!(e instanceof DotenvError)) throw e
        return `ERR ${e.message}\n---\n`
      }
    })
    .join('')
  const g = got.stdout.split('---\n'), w = want.split('---\n')
  const diff = cases.map((c, i) => [JSON.stringify(c), g[i], w[i]]).filter(([, a, b]) => a !== b)
  assert.deepEqual(diff.slice(0, 3), [], got.stderr)
  assert.ok(want.split('ERR ').length > 50, 'the random cases reach the errors')
  rmSync(dir, { recursive: true, force: true })
})
