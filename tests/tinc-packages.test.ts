// The native tin builds what imports a package as the Node tin does: the test blocks of an imported file see that
// file's own names, and every package under packages/ builds with the program in its README, to the same bytes or the
// same errors. The packages are laid into .tin/pkgs with a tin.lock, so nothing is fetched. TINC_BIN=<binary> uses a
// tinc already built.

import { test, before } from 'node:test'
import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, realpathSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { checksum } from '../src/pkg.ts'
import { parseToml } from '../src/toml.ts'
import { findWasm2c } from '../src/native.ts'
import { mbedtlsDir, nativeTinc } from './tinc-native.ts'

const skip = !process.env.TINC_BIN && !findWasm2c() ? 'wasm2c (wabt) is not installed' : false
const root = join(import.meta.dirname, '..')
const tin = join(root, 'bin', 'tin')
const home = mkdtempSync(join(tmpdir(), 'tinc-pk-home-'))
let tinc = ''
before(() => {
  if (!skip) tinc = process.env.TINC_BIN ?? nativeTinc().exe
})

const node = (cwd: string, ...args: string[]) => spawnSync(process.execPath, [tin, ...args], { cwd, env: { ...process.env, HOME: home, PWD: cwd }, encoding: 'utf8' })
const native = (cwd: string, ...args: string[]) => spawnSync(tinc, args, { cwd, env: { PATH: '/usr/bin:/bin', HOME: home, PWD: cwd, TINC_AS: 'tin', TIN_WASM2C: findWasm2c()!, TIN_MBEDTLS: mbedtlsDir() }, encoding: 'utf8' })
const project = () => realpathSync(mkdtempSync(join(tmpdir(), 'tinc-pk-')))

/** Both build main.tin: the same bytes, or the same errors. Returns what the Node tin said. */
function sameBuild(d: string, what: string) {
  const a = node(d, 'build', 'main.tin', '-o', 'node.wasm')
  const b = native(d, 'build', 'main.tin', '-o', 'native.wasm')
  assert.equal(b.status, a.status, `${what}: ${b.stderr}${a.stderr}`)
  if (a.status === 0) assert.ok(readFileSync(join(d, 'native.wasm')).equals(readFileSync(join(d, 'node.wasm'))), `${what}: the two .wasm files differ`)
  else assert.equal(b.stderr, a.stderr, what)
  return a
}

test('an imported file\'s test blocks see its own names, as under the Node tin', { skip }, () => {
  const d = project()
  writeFileSync(join(d, 'text.tin'), 'type Word = { s: string }\nfn slug(s: string): string => s.lower()\nfn Word.size(w: Word): int => w.s.len\n\ntest "slug" {\n  assertEq(slug("A"), "a")\n  assertEq(Word { s: "ab" }.size(), 2)\n  let f = (x: string) => slug(x)\n  assertEq(f("B"), "b")\n}\n')
  writeFileSync(join(d, 'main.tin'), 'import "./text.tin" as text\n\nfn main() {\n  print(text.slug("Hi"))\n}\n')
  assert.equal(sameBuild(d, 'build').status, 0)
  for (const cmd of [['check', 'main.tin'], ['test', 'main.tin']]) {
    const a = node(d, ...cmd)
    const b = native(d, ...cmd)
    assert.equal(b.status, a.status, `${cmd[0]}: ${b.stderr}`)
  }
  // a name the file does not have is still an error, the same one
  writeFileSync(join(d, 'text.tin'), 'fn slug(s: string): string => s\ntest "slug" {\n  assertEq(slugg("A"), "a")\n}\n')
  assert.equal(sameBuild(d, 'a wrong name').status, 1)
})

/** The packages under packages/, by name. */
const packages = new Map(readdirSync(join(root, 'packages'), { withFileTypes: true }).filter((e) => e.isDirectory() && existsSync(join(root, 'packages', e.name, 'tin.toml'))).map((e) => {
  const dir = join(root, 'packages', e.name)
  const t = parseToml(readFileSync(join(dir, 'tin.toml'), 'utf8')) as any
  return [t.package.name as string, { dir, deps: Object.keys(t.dependencies ?? {}) }]
}))

test('every package under packages/ builds with its README program, the same from both tins', { skip }, (t) => {
  assert.ok(packages.size >= 30)
  const failed: string[] = []
  let built = 0
  for (const [name, p] of packages) {
    const readme = join(p.dir, 'README.md')
    const program = existsSync(readme) ? [...readFileSync(readme, 'utf8').matchAll(/^```[a-z]*\n([^]*?)^```/gm)].map((m) => m[1]).find((c) => c.includes(`import "${name}`) && /^fn main\(\)|^server |^agent /m.test(c)) : undefined
    const d = project()
    writeFileSync(join(d, 'main.tin'), program ?? `import "${name}"\n\nfn main() {}\n`)
    const need = [name]
    for (let i = 0; i < need.length; i++) for (const dep of packages.get(need[i])?.deps ?? []) if (!need.includes(dep)) need.push(dep)
    let lock = ''
    for (const n of need) {
      const to = join(d, '.tin', 'pkgs', n)
      mkdirSync(dirname(to), { recursive: true })
      cpSync(packages.get(n)!.dir, to, { recursive: true })
      lock += `[[package]]\nname = "${n}"\nsource = "registry+http://127.0.0.1:9"\nversion = "1.0.0"\nchecksum = "${checksum(to)}"\n\n`
    }
    writeFileSync(join(d, 'tin.toml'), `[package]\nname = "app"\nversion = "0.1.0"\n\n[dependencies]\n${need.map((n) => `"${n}" = "^1.0"`).join('\n')}\n`)
    writeFileSync(join(d, 'tin.lock'), lock)
    try {
      const r = sameBuild(d, `${name}${program ? '' : ' (no program in its README: an empty main)'}`)
      if (r.status === 0) built++
      else t.diagnostic(`${name}: neither tin builds its README program: ${r.stderr.split('\n')[0]}`)
    } catch (e) {
      failed.push((e as Error).message.slice(0, 600))
    }
  }
  t.diagnostic(`${built} of ${packages.size} packages build from both tins`)
  assert.deepEqual(failed, [])
})
