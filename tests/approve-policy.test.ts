// Who approves a guarded call under tin run when nobody types: TIN_APPROVE decides; with no terminal the
// call is denied and stderr says why and how to approve, never silently; piped text is never an answer.
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { mkdtempSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { approvePolicy } from '../src/approve-policy.ts'

const root = join(dirname(fileURLToPath(import.meta.url)), '..')
const tin = join(root, 'bin/tin')
const f = join(root, 'examples/learn/18-approval/approve.tin')
const run = (args: string[], env: Record<string, string> = {}, input = '') => spawnSync(tin, ['run', ...args, f], { encoding: 'utf8', input, env: { ...process.env, TIN_APPROVE: undefined, ...env } as NodeJS.ProcessEnv })

test('TIN_APPROVE: all, none, or the tools named', () => {
  assert.equal(approvePolicy(undefined, 'rm'), undefined)
  assert.equal(approvePolicy('all', 'rm'), true)
  assert.equal(approvePolicy('none', 'rm'), false)
  assert.equal(approvePolicy('ls, rm', 'rm'), true)
  assert.equal(approvePolicy('ls', 'rm'), false)
})

test('tin run with a pipe on stdin: piped y approves nothing, and stderr says why and names TIN_APPROVE', () => {
  const yes = run(['--yes'])
  const piped = run([], {}, 'y\n')
  assert.notEqual(piped.stdout, yes.stdout)
  assert.match(piped.stderr, /denied deleteFile: nobody to ask \(stdin is not a terminal\); to approve it without asking, set TIN_APPROVE=deleteFile \(or TIN_APPROVE=all; tin run also takes --yes\)/)
  assert.equal(run([], { TIN_APPROVE: 'deleteFile' }).stdout, yes.stdout)
  assert.equal(run([], { TIN_APPROVE: 'all' }).stdout, yes.stdout)
  const none = run([], { TIN_APPROVE: 'none' })
  assert.equal(none.stdout, piped.stdout)
  assert.doesNotMatch(none.stderr, /nobody to ask/)
})

test('tin test honours TIN_APPROVE as tin run does, and still never prompts', () => {
  const dir = mkdtempSync(join(tmpdir(), 'tin-approve-test-'))
  const file = join(dir, 'a_test.tin')
  writeFileSync(file, `guarded tool fn wipe(x: string): string => "wiped {x}"
test "a guarded call is approved by TIN_APPROVE" {
  match approve wipe("disk") {
    Ok(msg) => assert(msg == "wiped disk")
    Err(why) => assert(false)
  }
}
`)
  const t = (env: Record<string, string>) => spawnSync(tin, ['test', file], { encoding: 'utf8', input: '', env: { ...process.env, TIN_APPROVE: undefined, ...env } as NodeJS.ProcessEnv })
  const ok = t({ TIN_APPROVE: 'wipe' })
  assert.equal(ok.status, 0, ok.stdout + ok.stderr)
  assert.notEqual(t({}).status, 0, 'no --yes and no TIN_APPROVE: denied')
})
