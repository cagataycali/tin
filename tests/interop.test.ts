// import js + extern fn: Tin calls JavaScript through the same plain-data boundary as tools.

import { test } from 'node:test'
import assert from 'node:assert/strict'
import { execFileSync, spawnSync } from 'node:child_process'
import { mkdtempSync, readFileSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { runTin } from './helpers.ts'

const root = join(dirname(fileURLToPath(import.meta.url)), '..')
const tin = join(root, 'bin/tin')

test('the interop example calls a local module, async functions and a Node built-in', () => {
  const out = execFileSync(tin, ['run', join(root, 'examples/interop/main.tin')], { encoding: 'utf8' })
  assert.deepEqual(out.trimEnd().split('\n'), ['5.0', '4 corners, first at (1.0, 0.0)', 'TIN', 'pose.tin'])
})

test('values coming back are checked against the Tin type', () => {
  const dir = mkdtempSync(join(tmpdir(), 'tin-interop-'))
  writeFileSync(join(dir, 'm.mjs'), 'export const half = (n) => "not a number"\nexport const twice = (s) => s + s\n')
  writeFileSync(join(dir, 'ok.tin'), 'import js "./m.mjs"\nextern fn twice(s: string): string\nfn main() { print(twice("ab")) }\n')
  writeFileSync(join(dir, 'bad.tin'), 'import js "./m.mjs"\nextern fn half(n: int): int\nfn main() { print(half(4)) }\n')
  writeFileSync(join(dir, 'missing.tin'), 'import js "./m.mjs"\nextern fn nope(): int\nfn main() { print(nope()) }\n')
  assert.equal(execFileSync(tin, ['run', join(dir, 'ok.tin')], { encoding: 'utf8' }), 'abab\n')
  const bad = spawnSync(tin, ['run', join(dir, 'bad.tin')], { encoding: 'utf8' })
  assert.notEqual(bad.status, 0)
  assert.match(bad.stderr, /expected an integer/)
  const missing = spawnSync(tin, ['run', join(dir, 'missing.tin')], { encoding: 'utf8' })
  assert.match(missing.stderr, /no imported module exports a function 'nope'/)
})

test('a missing npm package or file says how to fix it, before main runs', () => {
  const dir = mkdtempSync(join(tmpdir(), 'tin-interop-'))
  writeFileSync(join(dir, 'pkg.tin'), 'import js "@nosuch-zz/pkg/sub" {\n  extern fn f(): int\n}\nfn main() { print("main ran") }\n')
  writeFileSync(join(dir, 'file.tin'), 'import js "./nofile.mjs"\nextern fn f(): int\nfn main() { print("main ran") }\n')
  const pkg = spawnSync(tin, ['run', join(dir, 'pkg.tin')], { encoding: 'utf8' })
  assert.notEqual(pkg.status, 0)
  assert.equal(pkg.stdout, '')
  assert.match(pkg.stderr, /import js "@nosuch-zz\/pkg\/sub": the npm package @nosuch-zz\/pkg is not installed .*npm install @nosuch-zz\/pkg\n/)
  const file = spawnSync(tin, ['run', join(dir, 'file.tin')], { encoding: 'utf8' })
  assert.notEqual(file.status, 0)
  assert.match(file.stderr, /import js "\.\/nofile\.mjs": there is no file \S*nofile\.mjs/)
})

test('an extern fn needs an import; js, mcp and py are the imports', async () => {
  const r1 = await runTin('extern fn f(): int\nfn main() { print(f()) }')
  assert.match(r1.error!, /needs somewhere to come from: add `import js/)
  const r2 = await runTin('import c "motor.h"\nfn main() {}')
  assert.match(r2.error!, /Tin imports a JavaScript module, an MCP server or a Python module/)
  const r3 = await runTin('import py "numpy"\nfn main() {}')
  assert.match(r3.error!, /a Python import lists its functions: `import py "numpy" \{ extern fn/)
})

test('a free tool may not reach JavaScript; caps report js; Result externs catch throws; imports say what they accept', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'tin-interop2-'))
  writeFileSync(join(dir, 'm.mjs'), 'export function risky(n) { if (n < 0) throw new Error("negative"); return n * 2 }\nexport const run = (c) => "ran " + c\n')
  writeFileSync(join(dir, 'free.tin'), 'import js "./m.mjs"\nextern fn run(cmd: string): string\n/// Count words.\ntool fn wordcount(s: string): int {\n  run("echo")\n  s.len\n}\nagent A { model: "mock", tools: [wordcount] }\nfn main() { print(A("use wordcount")) }\n')
  const free = spawnSync(tin, ['check', join(dir, 'free.tin')], { encoding: 'utf8' })
  assert.match(free.stderr, /tool 'wordcount' can call JavaScript/)
  writeFileSync(join(dir, 'guarded.tin'), 'import js "./m.mjs"\nextern fn run(cmd: string): string\n/// Run a command.\nguarded tool fn sh(c: string): string => run(c)\nagent A { model: "mock", tools: [sh] }\nfn main() { print(A("sh \'ls\'")) }\n')
  const caps = execFileSync(tin, ['caps', join(dir, 'guarded.tin')], { encoding: 'utf8' })
  assert.match(caps, /sh\s+guarded\s+js/)
  writeFileSync(join(dir, 'r.tin'), 'import js "./m.mjs"\nextern fn risky(n: int): Result<int, string>\nfn main() {\n  print(risky(4))\n  print(risky(0 - 1))\n}\n')
  assert.equal(execFileSync(tin, ['run', join(dir, 'r.tin')], { encoding: 'utf8' }), 'Ok(8)\nErr("negative")\n')
  writeFileSync(join(dir, 'i.tin'), 'import "/etc/passwd"\nfn main() {}\n')
  assert.match(spawnSync(tin, ['run', join(dir, 'i.tin')], { encoding: 'utf8' }).stderr, /a Tin import is a relative path to a \.tin file/)
  const { compile } = await import('../src/compiler.ts')
  assert.throws(() => compile('import js "node:fs"\nfn main() {}', 'a.tin', { action: true }), /code an agent writes cannot import JavaScript/)
})

test('tin caps names the outside code main and each agent reach, by import (all of it is the capability js)', () => {
  const caps = execFileSync(tin, ['caps', join(root, 'examples/py/stats.tin')], { encoding: 'utf8' })
  assert.match(caps, /capabilities:\s+js, output\n\s+outside code:\s+py "math" \(gcd\), py "stats" \(must_be_positive, parse_csv_row, summarize\)/)
  const mcp = JSON.parse(execFileSync(tin, ['caps', '--json', join(root, 'examples/mcp/client.tin')], { encoding: 'utf8' }))
  assert.deepEqual(mcp.mainOutside, ['mcp "node ../../tests/fixtures/fake-mcp.mjs" (add, fail, weather)'])
  const dir = mkdtempSync(join(tmpdir(), 'tin-interop-caps-'))
  writeFileSync(join(dir, 'm.mjs'), 'export const run = (c) => "ran " + c\n')
  writeFileSync(join(dir, 'a.tin'), 'import js "./m.mjs"\nimport py "math" {\n  extern fn gcd(a: int, b: int): int\n}\nextern fn run(cmd: string): string\n/// Run a command.\nguarded tool fn sh(c: string): string => run(c)\nagent A { model: "mock", tools: [sh] }\nfn main() { print(A("hi")) }\n')
  const r = JSON.parse(execFileSync(tin, ['caps', '--json', join(dir, 'a.tin')], { encoding: 'utf8' }))
  assert.deepEqual(r.agents[0].outside, ['js "./m.mjs" (run)'])
  assert.equal(r.mainOutside, undefined) // main reaches the agent, not its guarded tool
})

test('examples/interop/libraries: caps without installing; an uninstalled package names the setup command', () => {
  const libs = join(root, 'examples/interop/libraries')
  const caps = execFileSync(tin, ['caps', join(libs, 'agent.tin')], { encoding: 'utf8' })
  assert.match(caps, /needs approval:  slug .*\n  capabilities:    model, js\n  outside code:    js "change-case" \(kebabCase\)/)
  // a copy without node_modules or .venv: the error points at package.json / requirements.txt
  const dir = mkdtempSync(join(tmpdir(), 'tin-libs-'))
  for (const f of ['package.json', 'requirements.txt', 'npm.tin', 'pypi.tin']) writeFileSync(join(dir, f), readFileSync(join(libs, f)))
  const npm = spawnSync(tin, ['run', join(dir, 'npm.tin')], { encoding: 'utf8' })
  assert.notEqual(npm.status, 0)
  assert.match(npm.stderr, /the npm package change-case is not installed .*package\.json lists it; install its dependencies:  cd \S+ && npm install\n/)
  const py = spawnSync(tin, ['run', join(dir, 'pypi.tin')], { encoding: 'utf8', env: { ...process.env, PYTHON: '' } })
  if (py.status !== 0 && /No module named 'humanize'/.test(py.stderr)) assert.match(py.stderr, /requirements\.txt is next to the program; make a \.venv there \(Tin uses it first\):  cd \S+ && python3 -m venv \.venv && \.venv\/bin\/pip install -r requirements\.txt/)
})

test('two modules exporting the same name: the program does not start until one is chosen', () => {
  const dir = mkdtempSync(join(tmpdir(), 'tin-interop-'))
  writeFileSync(join(dir, 'a.mjs'), 'export const f = (n) => n + 1\nexport const onlyA = () => "a"\n')
  writeFileSync(join(dir, 'b.mjs'), 'export const f = (n) => n + 100\n')
  const run = (name: string, src: string) => {
    writeFileSync(join(dir, name), src)
    return spawnSync(tin, ['run', join(dir, name)], { encoding: 'utf8' })
  }
  // flat: ambiguous, and nothing runs (no side effect printed)
  const amb = run('amb.tin', 'import js "./a.mjs"\nimport js "./b.mjs"\nextern fn f(n: int): int\nfn main() {\n  print("started")\n  print(f(1))\n}\n')
  assert.notEqual(amb.status, 0)
  assert.equal(amb.stdout, '')
  assert.match(amb.stderr, /'f' is exported by "\.\/a\.mjs" and "\.\/b\.mjs"; say which one answers it/)
  assert.match(amb.stderr, /import js "\.\/a\.mjs" \{\n\s+extern fn f\(n: int\): int\n\s+\}/)
  // a block binds the extern to its module; other flat externs still resolve
  const bound = run('bound.tin', 'import js "./a.mjs"\nimport js "./b.mjs" {\n  extern fn f(n: int): int\n}\nextern fn onlyA(): string\nfn main() { print(f(1)); print(onlyA()) }\n')
  assert.equal(bound.stderr, '')
  assert.equal(bound.stdout, '101\na\n')
  // a bound extern the module does not export is an error before the program runs
  const wrong = run('wrong.tin', 'import js "./b.mjs" { extern fn onlyA(): string }\nfn main() { print("started") }\n')
  assert.match(wrong.stderr, /import js "\.\/b\.mjs" has no exported function 'onlyA'/)
  assert.equal(wrong.stdout, '')
})

test('import js blocks: one Tin name from one module; a flat redeclaration agrees with the block', async () => {
  const twice = await runTin('import js "./a.mjs" { extern fn f(): int }\nimport js "./b.mjs" { extern fn f(): int }\nfn main() {}')
  assert.equal(twice.kind, 'compile')
  assert.match(twice.error!, /'f' is bound to "\.\/a\.mjs" and again to "\.\/b\.mjs"/)
  const junk = await runTin('import js "./a.mjs" { fn f(): int => 1 }\nfn main() {}')
  assert.match(junk.error!, /an `import js` block holds only `extern fn` declarations/)
  const { compile } = await import('../src/compiler.ts')
  const { meta } = compile('import js "./a.mjs"\nimport js "./b.mjs" { extern fn f(): int }\nextern fn f(): int\nfn main() { print(f()) }', 'm.tin')
  assert.equal(meta.externs!.find((x) => x.name === 'f')!.module, './b.mjs')
})
