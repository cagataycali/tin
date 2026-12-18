// What the registry (and tin update) computes from a package's own files: API, caps, docs, errors (src/pkg-analyze.ts).

import { test } from 'node:test'
import assert from 'node:assert/strict'
import { analyzePackage } from '../src/pkg-analyze.ts'
import { diffApi, mustVersion, semverProblem } from '../src/pkg-semver.ts'

const LIB = {
  'lib.tin': 'import "./util.tin"\n/// Say hi.\nfn hi(name: string): string => "hi " + shout(name)\n',
  'util.tin': 'fn shout(s: string): string => s.upper()\nfn id<T>(x: T): T => x\n',
  'vec.tin': 'type Vec = { x: float, y: float }\nfn len(v: Vec): float => sqrt(v.x * v.x + v.y * v.y)\n',
}

test('a pure package: API with signatures, no capabilities, no main needed', () => {
  const a = analyzePackage(LIB, '@tin/demo')
  assert.deepEqual(a.errors, [])
  assert.deepEqual(a.caps, [])
  assert.equal(a.api['lib.tin#fn.hi'], 'fn hi(name: string): string')
  assert.equal(a.api['util.tin#fn.id'], 'fn id<T>(x: T): T')
  assert.equal(a.api['vec.tin#Vec.x'], 'x: float')
  assert.deepEqual(a.docs.map((d) => d.name), ['demo', 'util', 'vec'])
})

test('caps come from what the code calls, through other files of the package', () => {
  const a = analyzePackage({ ...LIB, 'util.tin': LIB['util.tin'] + 'fn grab(u: string): Result<string, string> => fetch(u)\n', 'run.tin': 'guarded tool fn run(p: string): Result<ExecResult, string> => exec(p, [])\n' }, '@tin/demo')
  assert.deepEqual(a.errors, [])
  assert.deepEqual(a.caps, ['net.fetch', 'proc'])
  assert.equal(a.api['run.tin#fn.run'], 'guarded tool fn run(p: string): Result<ExecResult, string>')
})

test('a package that does not compile reports file:line errors', () => {
  const invalid = analyzePackage({ 'lib.tin': 'fn a(): int => b()\n' }, 'x')
  assert.deepEqual(invalid.errors, ["lib.tin:1:16: unknown function 'b'"])
  assert.deepEqual(invalid.targets, {})
  assert.match(analyzePackage({ 'lib.tin': 'import "../up.tin"\n' }, 'x').errors[0], /leaves the package/)
  assert.match(analyzePackage({ 'lib.tin': 'import "json_kit/x"\n' }, 'x').errors[0], /json_kit is not in \[dependencies\]/)
})

test('file imports in package examples inside strings and comments are not dependencies', () => {
  const a = analyzePackage({
    'lib.tin': '/*\nimport "missing"\n*/\nimport "./util.tin"\nfn snippet(): string => example()\n',
    'util.tin': 'fn example(): string => r#"Example:\nimport "./not-found.tin"\n"#\n',
  }, 'demo')
  assert.deepEqual(a.errors, [])
  assert.equal(a.api['lib.tin#fn.snippet'], 'fn snippet(): string')
})

test('a dependency is checked from its real files', () => {
  const deps = { '@tin/strs': { 'lib.tin': 'fn twice(s: string): string => s + s\n' } }
  const a = analyzePackage({ 'lib.tin': 'import "@tin/strs"\nfn hey(): string => strs.twice("hey")\n' }, '@me/x', deps)
  assert.deepEqual(a.errors, [])
  assert.match(analyzePackage({ 'lib.tin': 'import "@tin/strs"\nfn hey(): string => strs.nope("hey")\n' }, '@me/x', deps).errors[0], /nope/)
})

test('the semver check on real signatures', () => {
  const v1 = analyzePackage(LIB, '@tin/demo').api
  const v2 = analyzePackage({ ...LIB, 'vec.tin': 'type Vec = { x: float, y: float }\nfn len(v: Vec): int => 0\n' }, '@tin/demo').api
  assert.match(semverProblem(mustVersion('1.0.0'), mustVersion('1.0.1'), diffApi(v1, v2)), /changed  fn len\(v: Vec\): float\n\s+→\s+fn len\(v: Vec\): int/)
})

test('critic B9: an agent\'s model and a guarded tool\'s exec count, as tin caps says', () => {
  const a = analyzePackage({ 'lib.tin': 'guarded tool fn run(p: string): Result<ExecResult, string> => exec(p, [])\nagent Bot { model: "openai:gpt-6.1", tools: [run] }\nfn hi(): string => "hi"\n' }, 'x')
  assert.deepEqual(a.errors, [])
  assert.deepEqual(a.caps, ['model', 'proc'])
  assert.deepEqual(a.targets, { run: true, wasi: 'builds, but exec() is not available on WASI', native: true })
})

test('critic B10: targets follow the same host-import rules tin build uses', async () => {
  const { compile } = await import('../src/compiler.ts')
  const { compileNoJs } = await import('../src/wasi-agents.ts')
  const { unsupportedOnWasi } = await import('../src/wasi.ts')
  const { importNames } = await import('../src/wasi-imports.ts')
  const { targetsOf } = await import('../src/pkg-analyze.ts')
  const { bundle } = await import('../src/modules.ts')
  const { readdirSync, readFileSync } = await import('node:fs')
  const { join } = await import('node:path')
  const dir = join(import.meta.dirname, '..', 'examples')
  let compared = 0
  const seen = new Set<string>()
  const { mkdtempSync, writeFileSync } = await import('node:fs')
  const { tmpdir } = await import('node:os')
  const extra = mkdtempSync(join(tmpdir(), 'tin-targets-'))
  writeFileSync(join(extra, 'mesh.tin'), 'import "std/mesh"\nfn main() { print(mesh.peers().or([]).len) }\n')
  const files = [...readdirSync(dir).filter((x) => x.endsWith('.tin')).sort().map((f) => join(dir, f)), join(extra, 'mesh.tin')]
  for (const file of files) {
    const f = file.split('/').pop()
    let b, src, real
    try {
      b = bundle(file, readFileSync(file, 'utf8'))
      src = b.src
      real = compileNoJs(src, file, { segments: b.segments }).wasm
    } catch { continue }
    const mine = targetsOf(importNames(compile(src, file, { segments: b.segments }).wasm))
    assert.equal(mine.wasi === true, unsupportedOnWasi(real, 'p2http').length === 0, `wasi: ${f} ${mine.wasi}`)
    assert.equal(mine.native === true, unsupportedOnWasi(real, 'abi').length === 0, `native: ${f} ${mine.native}`)
    seen.add(`${mine.wasi === true}/${mine.native === true}`)
    compared++
  }
  assert.ok(compared >= 30, `compared ${compared} examples`)
  assert.ok(seen.size >= 2, 'both kinds of answer were checked')
  const mesh = analyzePackage({ 'lib.tin': 'import "std/mesh"\nfn n(): int => mesh.peers().or([]).len\n' }, 'x')
  assert.deepEqual(mesh.errors, [])
  assert.match(String(mesh.targets.wasi), /not yet: the mesh/)
})

test('critic S1/S4: a package that runs programs is marked as not working on WASI; a voice agent is part of the API', () => {
  const a = analyzePackage({ 'lib.tin': 'guarded tool fn run(p: string): Result<ExecResult, string> => exec(p, [])\n' }, 'x')
  assert.equal(a.targets.wasi, 'builds, but exec() is not available on WASI')
  assert.equal(a.targets.native, true)
  const v = analyzePackage({ 'lib.tin': 'voice agent Talk { model: "mock" }\n' }, 'x')
  assert.match(v.api['lib.tin#agent.Talk'], /^voice agent Talk/)
})

test('a syntax error says file:line:col too', () => {
  assert.deepEqual(analyzePackage({ 'lib.tin': 'fn a(): int => 1\nfn b(): int =>' }, 'x').errors, ['lib.tin:2:15: unexpected end of file'])
})
