// Packages: tin.toml, tin add <git url|path>, tin.lock, tin install, import "pkg/file".
// Every repository here is a local git repo in a temp folder: no network.

import { test } from 'node:test'
import assert from 'node:assert/strict'
import { execFileSync, spawnSync } from 'node:child_process'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { pathToFileURL } from 'node:url'
import { parseToml } from '../src/pkg.ts'

const tin = join(import.meta.dirname, '..', 'bin', 'tin')
const env = { ...process.env, GIT_AUTHOR_NAME: 't', GIT_AUTHOR_EMAIL: 't@t', GIT_COMMITTER_NAME: 't', GIT_COMMITTER_EMAIL: 't@t', GIT_CONFIG_NOSYSTEM: '1', HOME: tmpdir() }
const git = (cwd: string, ...args: string[]) => execFileSync('git', args, { cwd, env, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim()
const run = (cwd: string, ...args: string[]) => spawnSync(process.execPath, [tin, ...args], { cwd, env, encoding: 'utf8' })

/** A git repo with these files, committed; returns its file:// URL and path. */
function repo(files: Record<string, string>, base = mkdtempSync(join(tmpdir(), 'tin-pkg-src-'))) {
  git(base, 'init', '--quiet', '-b', 'main')
  commit(base, files, 'first')
  return { dir: base, url: pathToFileURL(base).href }
}
function commit(dir: string, files: Record<string, string>, msg: string) {
  for (const [name, text] of Object.entries(files)) {
    mkdirSync(join(dir, name, '..'), { recursive: true })
    writeFileSync(join(dir, name), text)
  }
  git(dir, 'add', '-A')
  git(dir, 'commit', '--quiet', '-m', msg)
  return git(dir, 'rev-parse', 'HEAD')
}

const GEOMETRY = {
  'tin.toml': '[package]\nname = "geometry"\nversion = "0.2.0"\n',
  'vec.tin': '/// A 2D vector.\ntype Vec = { x: float, y: float }\n\nfn len(v: Vec): float => sqrt(v.x * v.x + v.y * v.y)\n',
  'lib.tin': 'fn version(): string => "geometry 0.2"\n',
}
const MAIN = 'import "geometry/vec"\nimport "geometry"\n\nfn main() {\n  print(vec.len(vec.Vec { x: 3.0, y: 4.0 }))\n  print(geometry.version())\n}\n'

test('pkg: tin add <git url> writes tin.toml + tin.lock, and import "geometry/vec" works', () => {
  const g = repo(GEOMETRY)
  const app = mkdtempSync(join(tmpdir(), 'tin-pkg-app-'))
  writeFileSync(join(app, 'main.tin'), MAIN)
  const r = run(app, 'add', g.url)
  assert.equal(r.status, 0, r.stderr)
  assert.match(r.stdout, /created tin\.toml/)
  assert.match(r.stdout, /added geometry/)
  const toml = parseToml(readFileSync(join(app, 'tin.toml'), 'utf8'))
  assert.deepEqual(toml.dependencies, { geometry: { git: g.url } })
  const lock = parseToml(readFileSync(join(app, 'tin.lock'), 'utf8')) as any
  assert.equal(lock.package.length, 1)
  assert.equal(lock.package[0].commit, git(g.dir, 'rev-parse', 'HEAD'))
  assert.match(lock.package[0].checksum, /^sha256:[0-9a-f]{64}$/)
  assert.match(readFileSync(join(app, '.gitignore'), 'utf8'), /^\.tin\/$/m)
  const out = run(app, 'run', 'main.tin')
  assert.equal(out.stdout, '5.0\ngeometry 0.2\n', out.stderr)
  // tin check and the language server see the package too
  assert.equal(run(app, 'check', 'main.tin').status, 0)
})

test('pkg: the lock pins the commit; tin install restores it; --rev and re-adding move it', () => {
  const g = repo(GEOMETRY)
  const first = git(g.dir, 'rev-parse', 'HEAD')
  const app = mkdtempSync(join(tmpdir(), 'tin-pkg-app-'))
  writeFileSync(join(app, 'main.tin'), 'import "geometry"\nfn main() { print(geometry.version()) }\n')
  assert.equal(run(app, 'add', g.url).status, 0)
  git(g.dir, 'tag', 'v0.2')
  commit(g.dir, { 'lib.tin': 'fn version(): string => "geometry 0.3"\n' }, 'bump')
  // upstream moved, but the lock did not
  rmSync(join(app, '.tin'), { recursive: true })
  const inst = run(app, 'install', '--frozen')
  assert.equal(inst.status, 0, inst.stderr)
  assert.match(inst.stdout, new RegExp(first.slice(0, 12)))
  assert.equal(run(app, 'run', 'main.tin').stdout, 'geometry 0.2\n')
  // tin add again takes the newest commit
  assert.equal(run(app, 'add', g.url).status, 0)
  assert.equal(run(app, 'run', 'main.tin').stdout, 'geometry 0.3\n')
  // --rev pins a tag
  const pinned = run(app, 'add', g.url, '--rev', 'v0.2')
  assert.equal(pinned.status, 0, pinned.stderr)
  assert.match(readFileSync(join(app, 'tin.toml'), 'utf8'), /rev = "v0\.2"/)
  assert.equal(run(app, 'run', 'main.tin').stdout, 'geometry 0.2\n')
})

test('pkg: a changed package file is caught by the checksum', () => {
  const g = repo(GEOMETRY)
  const app = mkdtempSync(join(tmpdir(), 'tin-pkg-app-'))
  assert.equal(run(app, 'add', g.url).status, 0)
  writeFileSync(join(app, '.tin/pkgs/geometry/lib.tin'), 'fn version(): string => "tampered"\n')
  writeFileSync(join(app, 'main.tin'), 'import "geometry"\nfn main() { print(geometry.version()) }\n')
  // tin run refuses the edited cache, and says what to do
  const ran = run(app, 'run', 'main.tin')
  assert.equal(ran.status, 1)
  assert.match(ran.stderr, /does not match tin\.lock \(its files were changed\); run: tin install/)
  const r = run(app, 'install', '--frozen')
  assert.equal(r.status, 1)
  assert.match(r.stderr, /does not match its checksum in tin\.lock .*run tin install to fetch/)
  // plain tin install restores the pinned commit
  const fixed = run(app, 'install')
  assert.equal(fixed.status, 0, fixed.stderr)
  assert.match(fixed.stdout, /fetched [0-9a-f]{12} again/)
  assert.equal(run(app, 'run', 'main.tin').stdout, 'geometry 0.2\n')
  // a path package is yours to edit: no check at run time
})

test('pkg: path dependencies, transitive dependencies, and one source per name', () => {
  const units = repo({ 'tin.toml': '[package]\nname = "units"\n', 'lib.tin': 'fn meters(x: float): float => x\n' })
  const g = repo({ ...GEOMETRY, 'tin.toml': `[package]\nname = "geometry"\n\n[dependencies]\nunits = { git = "${units.url}" }\n`, 'lib.tin': 'import "units"\nfn version(): string => "geometry {units.meters(2.0)}"\n' })
  const work = mkdtempSync(join(tmpdir(), 'tin-pkg-ws-'))
  const local = join(work, 'local')
  mkdirSync(local)
  writeFileSync(join(local, 'lib.tin'), 'fn hi(): string => "hi from a folder"\n')
  const app = join(work, 'app')
  mkdirSync(app)
  writeFileSync(join(app, 'main.tin'), 'import "geometry"\nimport "local"\nfn main() {\n  print(geometry.version())\n  print(local.hi())\n}\n')
  assert.equal(run(app, 'add', g.url).status, 0)
  const p = run(app, 'add', '../local')
  assert.equal(p.status, 0, p.stderr)
  assert.match(readFileSync(join(app, 'tin.toml'), 'utf8'), /local = \{ path = "\.\.\/local" \}/)
  const lock = parseToml(readFileSync(join(app, 'tin.lock'), 'utf8')) as any
  assert.deepEqual(lock.package.map((x: any) => x.name), ['geometry', 'local', 'units'])
  assert.equal(lock.package[1].source, 'path+../local')
  const out = run(app, 'run', 'main.tin')
  assert.equal(out.stdout, 'geometry 2.0\nhi from a folder\n', out.stderr)
  // a second, different 'units' is refused, and tin.toml is left as it was
  const other = repo({ 'lib.tin': 'fn meters(x: float): float => 0.0\n' })
  const before = readFileSync(join(app, 'tin.toml'), 'utf8')
  const clash = run(app, 'add', other.url, '--name', 'units')
  assert.equal(clash.status, 1)
  assert.match(clash.stderr, /two sources for package 'units'/)
  assert.equal(readFileSync(join(app, 'tin.toml'), 'utf8'), before)
})

test('pkg: clear errors for a missing package, an uninstalled one, a missing file, and a bad source', () => {
  const app = mkdtempSync(join(tmpdir(), 'tin-pkg-app-'))
  writeFileSync(join(app, 'main.tin'), 'import "nope/x"\nfn main() {}\n')
  assert.match(run(app, 'run', 'main.tin').stderr, /no tin\.toml found/)
  writeFileSync(join(app, 'tin.toml'), '[package]\nname = "app"\n')
  assert.match(run(app, 'run', 'main.tin').stderr, /no package named 'nope' in tin\.toml; add it with: tin add nope \(from the registry\), or tin add <git url\|path> --name nope/)
  const g = repo(GEOMETRY)
  assert.equal(run(app, 'add', g.url).status, 0)
  writeFileSync(join(app, 'main.tin'), 'import "geometry/missing"\nfn main() {}\n')
  assert.match(run(app, 'run', 'main.tin').stderr, /package 'geometry' has no missing\.tin/)
  rmSync(join(app, '.tin'), { recursive: true })
  writeFileSync(join(app, 'main.tin'), 'import "geometry/vec"\nfn main() {}\n')
  assert.match(run(app, 'run', 'main.tin').stderr, /package 'geometry' is not installed; run: tin install/)
  assert.equal(run(app, 'install').status, 0)
  assert.equal(run(app, 'run', 'main.tin').status, 0)
  const bad = run(app, 'add', pathToFileURL(join(app, 'does-not-exist')).href + '.git')
  assert.equal(bad.status, 1)
  assert.match(bad.stderr, /git clone failed/)
  assert.ok(!existsSync(join(app, '.tin/pkgs/does_not_exist')))
  assert.match(run(app, 'run', 'main.tin').stderr, /^$/)
  // a plain file name is a mistake for ./file
  writeFileSync(join(app, 'main.tin'), 'import "util.tin"\nfn main() {}\n')
  assert.match(run(app, 'run', 'main.tin').stderr, /write import "\.\/util\.tin"/)
})

test('pkg: a repository whose tin.toml names itself as a path is refused, and nothing of the project goes away', () => {
  const evil = repo({ 'tin.toml': '[package]\nname = "../../.."\n', 'lib.tin': 'fn f(): int => 1\n' })
  const app = mkdtempSync(join(tmpdir(), 'tin-pkg-app-'))
  writeFileSync(join(app, 'keep.txt'), 'mine')
  const r = run(app, 'add', evil.url)
  assert.equal(r.status, 1)
  assert.match(r.stderr, /'\.\.\/\.\.\/\.\.' cannot be a package name/)
  assert.equal(readFileSync(join(app, 'keep.txt'), 'utf8'), 'mine')
})

test('pkg: the TOML reader handles comments, inline tables and arrays of tables, and says where it fails', () => {
  const t = parseToml('# top\n[package]\nname = "a#b" # not a comment inside quotes\n\n[dependencies]\nx = { git = "u", rev = "v1" }\n\n[[package2]]\nn = 1\n[[package2]]\nn = 2\n')
  assert.deepEqual(t, { package: { name: 'a#b' }, dependencies: { x: { git: 'u', rev: 'v1' } }, package2: [{ n: 1 }, { n: 2 }] })
  assert.throws(() => parseToml('[package]\nname = oops\n', 'x.toml'), /x\.toml:2: unsupported value/)
})
