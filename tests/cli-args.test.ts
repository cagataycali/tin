// args(), exit(code) and how tin run splits its own flags from the program's arguments.

import { test } from 'node:test'
import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { join } from 'node:path'
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { runTin } from './helpers.ts'

const root = join(import.meta.dirname, '..')
const tin = (...a: string[]) => spawnSync(process.execPath, [join(root, 'bin', 'tin'), ...a], { encoding: 'utf8' })
const hello = join(root, 'examples/cli/hello.tin')

test('args: the words after the file, and everything after --', () => {
  const r = tin('run', hello, 'Ada', 'Grace')
  assert.equal(r.status, 0, r.stderr)
  assert.equal(r.stdout, 'hello, Ada\nhello, Grace\n')
  const r2 = tin('run', hello, 'Ada', '--yes', '--', '--loud', 'x')
  assert.equal(r2.stdout, 'hello, Ada\nhello, --loud\nhello, x\n')
})

test('exit: the program stops with that status and prints nothing more', () => {
  const r = tin('run', hello)
  assert.equal(r.status, 2)
  assert.equal(r.stdout, 'usage: tin run hello.tin <name>...\n')
  assert.equal(r.stderr, '')
})

test('exit never returns, so it types as any value; a task or tool cannot swallow it', async () => {
  const r = await runTin(`fn pick(n: int): int => if n > 0 { n } else { exit(4) }
fn work() { print(pick(0)) }
fn main() {
  print(pick(1))
  let t = spawn work()
  await t
  print("not reached")
}`)
  assert.equal(r.out, '1\n')
  assert.match(r.error!, /exit\(4\)/)
})

test('args() is empty without a command line, and a program may define its own exit', async () => {
  const r = await runTin('fn main() { print(args()) }')
  assert.equal(r.out, '[]\n')
  const r2 = await runTin('fn exit(n: int): int => n + 1\nfn main() { print(exit(1)) }')
  assert.equal(r2.out, '2\n')
})

test('code an agent writes cannot call exit', async () => {
  const { compile } = await import('../src/compiler.ts')
  const { actionViolation } = await import('../src/action.ts')
  const c = compile('fn main() { exit(1) }', 'a.tin', { action: true })
  assert.match(actionViolation(c.capabilities) ?? '', /stopping the program \(exit\)/)
})

test('flags after -- belong to the program: `-- --yes` does not approve guarded tools (QA repro)', () => {
  const dir = mkdtempSync(join(tmpdir(), 'tin-args-'))
  try {
    const f = join(dir, 'g.tin')
    writeFileSync(f, '/// Delete.\nguarded tool fn rm(p: string): string => "removed {p}"\nagent A { model: "mock", tools: [rm] }\nfn main() {\n  print(args())\n  print(A("rm x"))\n}\n')
    const r = spawnSync(process.execPath, [join(root, 'bin', 'tin'), 'run', f, '--', '--yes'], { encoding: 'utf8', input: '' })
    assert.equal(r.status, 0, r.stderr)
    assert.match(r.stdout, /^\["--yes"\]\n/)
    assert.match(r.stdout, /not approved/)
    assert.doesNotMatch(r.stdout, /removed/)
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('an unknown flag is an error that says how to pass it to the program, not silently dropped', () => {
  const r = tin('run', hello, 'Ada', '--loud')
  assert.equal(r.status, 2)
  assert.equal(r.stdout, '')
  assert.match(r.stderr, /unknown flag --loud/)
  assert.match(r.stderr, /-- --loud/)
  assert.match(tin('run', hello, '--yse').stderr, /did you mean --yes\?/)
})
