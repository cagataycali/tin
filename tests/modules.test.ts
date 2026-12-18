// import "./other.tin": a program in several files, one namespace, errors in the right file.

import { test } from 'node:test'
import assert from 'node:assert/strict'
import { execFileSync, spawnSync } from 'node:child_process'
import { mkdtempSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { runTin } from './helpers.ts'

const root = join(dirname(fileURLToPath(import.meta.url)), '..')
const tin = join(root, 'bin/tin')

test('the modules example runs', () => {
  assert.equal(execFileSync(tin, ['run', join(root, 'examples/modules/main.tin')], { encoding: 'utf8' }), 'over the limit: ["elbow"]\n')
})

test('imports nest, each file is read once, and errors point at the right file and line', () => {
  const dir = mkdtempSync(join(tmpdir(), 'tin-mod-'))
  writeFileSync(join(dir, 'a.tin'), 'import "./b.tin"\nimport "./c.tin"\nfn main() { print(fromB() + fromC()) }\n')
  writeFileSync(join(dir, 'b.tin'), 'import "./c.tin"\nfn fromB(): int => fromC() * 10\n')
  writeFileSync(join(dir, 'c.tin'), 'import "./b.tin"\nfn fromC(): int => 4\n')
  assert.equal(execFileSync(tin, ['run', join(dir, 'a.tin')], { encoding: 'utf8' }), '44\n')
  writeFileSync(join(dir, 'd.tin'), 'import "./e.tin"\nfn main() { print(e()) }\n')
  writeFileSync(join(dir, 'e.tin'), '// e\n\nfn e(): int => oops\n')
  const r = spawnSync(tin, ['check', join(dir, 'd.tin')], { encoding: 'utf8' })
  assert.match(r.stderr, /e\.tin:3:16/)
  assert.match(r.stderr, /unknown name 'oops'/)
  writeFileSync(join(dir, 'f.tin'), 'import "./nowhere.tin"\nfn main() {}\n')
  assert.match(spawnSync(tin, ['run', join(dir, 'f.tin')], { encoding: 'utf8' }).stderr, /cannot import "\.\/nowhere\.tin": no such file/)
})

test('file imports in raw strings and comments stay in the source', () => {
  const dir = mkdtempSync(join(tmpdir(), 'tin-prompt-'))
  const prompt = 'Example 😀\nimport "./util.tin" as util\nimport "std/csv"\n'
  writeFileSync(join(dir, 'util.tin'), 'fn answer(): int => 42\n')
  writeFileSync(join(dir, 'prompt.tin'), 'fn prompt(): string => r#"' + prompt + '"#\n')
  writeFileSync(join(dir, 'main.tin'), '/*\nimport "./not-found.tin"\n*/\nimport "./prompt.tin"\nimport "./util.tin" as util\nfn main() { print(prompt() + str(util.answer())) }\n')
  assert.equal(execFileSync(tin, ['run', 'main.tin'], { cwd: dir, encoding: 'utf8' }), prompt + '42\n')
})

test('without the command line (playground, compile()), importing a Tin file is a clear error', async () => {
  const r = await runTin('import "./x.tin"\nfn main() {}')
  assert.match(r.error!, /importing Tin files needs the tin command line/)
})

test('namespaces: the example runs; two modules may define the same names', () => {
  const out = execFileSync(tin, ['run', join(root, 'examples/namespaces/main.tin')], { encoding: 'utf8' })
  assert.equal(out, 'arm over the limit: ["elbow"]\nelbow over: true\nbase over the limit: ["left"]\nreach is 0.55 m\nmock: true\n')
  const tools = JSON.parse(execFileSync(tin, ['tools', join(root, 'examples/namespaces/main.tin')], { encoding: 'utf8' }))
  assert.deepEqual(tools.map((t: any) => t.name), ['arm_canReach'])
})

test('namespaces: inside a module its own names come first; locals still shadow them', () => {
  const dir = mkdtempSync(join(tmpdir(), 'tin-ns-'))
  writeFileSync(join(dir, 'k.tin'), 'let LIMIT = 2\ntype P = { x: int }\nfn P.twice(p: P): int => p.x * 2\nfn clamp(v: int): int => if v > LIMIT { LIMIT } else { v }\nfn use(p: P): int => clamp(p.twice())\nfn shadow(clamp: int): int => clamp + 1\nagent A { model: "mock" }\nfn ask(): string => A("hi")\n')
  writeFileSync(join(dir, 'flat.tin'), 'fn clamp(v: int): int => -1\n')
  writeFileSync(join(dir, 'main.tin'), 'import "./k.tin" as k\nimport "./flat.tin"\nfn main() {\n  let p: k.P = k.P { x: 5 }\n  print(k.use(p))\n  print(clamp(9))\n  print(k.clamp(9))\n  print(k.shadow(1))\n  print(p.twice())\n  print(k.LIMIT)\n  print(k.ask())\n  let f = k.clamp\n  print(f(1))\n  print(p)\n}\n')
  const out = execFileSync(tin, ['run', join(dir, 'main.tin')], { encoding: 'utf8' })
  assert.deepEqual(out.trimEnd().split('\n'), ['2', '-1', '2', '2', '10', '2', 'mock: hi', '1', 'k.P { x: 5 }'])
})

test('namespaces: mistakes say what to write', () => {
  const dir = mkdtempSync(join(tmpdir(), 'tin-ns-'))
  writeFileSync(join(dir, 'k.tin'), 'type P = { x: int }\nfn reach(): int => 1\n')
  const run = (name: string, src: string) => {
    writeFileSync(join(dir, name), src)
    return spawnSync(tin, ['run', join(dir, name)], { encoding: 'utf8' }).stderr
  }
  assert.match(run('a.tin', 'import "./k.tin" as k\nfn main() { print(reach()) }\n'), /unknown function 'reach'[\s\S]*it is in a module: k\.reach/)
  assert.match(run('b.tin', 'import "./k.tin" as k\nfn main() { let p: P = k.P { x: 1 } }\n'), /unknown type 'P'[\s\S]*it is in a module: k\.P/)
  assert.match(run('c.tin', 'import "./k.tin" as k\nfn main() { print(k) }\n'), /'k' is a module; use one of its names/)
  assert.match(run('d.tin', 'import "./k.tin" as k\nfn main() { print(k.nope()) }\n'), /unknown function 'k\.nope'/)
  assert.match(run('e.tin', 'import "./k.tin" as k\nimport "./k.tin"\nfn main() {}\n'), /imported without a name here but as k elsewhere/)
  assert.match(run('f.tin', 'import "./k.tin" as string\nfn main() {}\n'), /a module name is lowercase and not a built-in type name/)
  writeFileSync(join(dir, 'k2.tin'), 'fn other(): int => 2\n')
  assert.match(run('g.tin', 'import "./k.tin" as k\nimport "./k2.tin" as k\nfn main() {}\n'), /two different files are imported as k/)
})
