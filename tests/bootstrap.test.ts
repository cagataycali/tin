// The source install and the native test runner are a contributor's first commands.
// Exercise their failure paths without rebuilding the compiler or touching the real build.
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

function shell(args: string[], env: Record<string, string> = {}) {
  return spawnSync('sh', args, {
    cwd: join(import.meta.dirname, '..'),
    encoding: 'utf8',
    env: { ...process.env, ...env },
  })
}

test('a failed bootstrap preserves unrelated files and a previous build in TIN_BUILD', (t) => {
  const dir = mkdtempSync(join(tmpdir(), "Tin's build "))
  t.after(() => rmSync(dir, { recursive: true, force: true }))
  const run = () => shell(['bootstrap.sh'], { TIN_BUILD: dir, CC: 'false' })
  writeFileSync(join(dir, 'notes'), 'keep')
  const failed = run()
  assert.equal(failed.status, 1)
  assert.match(failed.stderr, /could not compile bootstrap/)
  assert.deepEqual(readdirSync(dir), ['notes'])
  const launcher = '#!/bin/sh\n# the native tin built by bootstrap.sh\n'
  writeFileSync(join(dir, 'tin'), launcher)
  assert.match(run().stderr, /could not compile bootstrap/)
  assert.equal(readFileSync(join(dir, 'tin'), 'utf8'), launcher)
  writeFileSync(join(dir, 'tin'), 'something else')
  assert.match(run().stderr, /unrecognized build output/)
  assert.equal(readFileSync(join(dir, 'tin'), 'utf8'), 'something else')
  assert.equal(readFileSync(join(dir, 'notes'), 'utf8'), 'keep')
})

test('golden.sh fails if workers cannot start, even when there are no failure lines', (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'tin-golden-'))
  t.after(() => rmSync(dir, { recursive: true, force: true }))
  const args = ['tests/golden.sh', '--filter', '01-hello.out', '--tin', 'bin/tin']
  for (const jobs of ['0', '-1', 'invalid']) {
    const bad = shell([...args, '--jobs', jobs])
    assert.equal(bad.status, 2)
    assert.match(bad.stderr, /--jobs/)
  }
  writeFileSync(join(dir, 'xargs'), '#!/bin/sh\nexit 1\n', { mode: 0o755 })
  const failed = shell(args, { PATH: dir + ':' + process.env.PATH })
  assert.equal(failed.status, 1)
  assert.match(failed.stderr, /could not run all cases/)
  assert.doesNotMatch(failed.stdout, /0 failed/)
})

test('golden.sh checks expected compiler failures and only excuses known gaps for native Tin', () => {
  const run = (filter: string, tin: string, oracle = '') =>
    shell(['tests/golden.sh', '--filter', filter, '--tin', tin], { CASES_ORACLE: oracle })
  const ok = run('01-hello-typo.fails.check', 'bin/tin')
  assert.equal(ok.status, 0, ok.stdout + ok.stderr)
  assert.match(ok.stdout, /1 cases, 0 failed/)
  const gap = '22-code-as-action/escape.out'
  assert.match(run(gap, '/usr/bin/false').stdout, /1 known native gaps/)
  const bad = run(gap, '/usr/bin/false', '1')
  assert.equal(bad.status, 1)
  assert.match(bad.stdout, /1 failed, 0 known native gaps/)
})
