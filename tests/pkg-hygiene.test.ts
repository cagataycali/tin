// tin update / outdated / why / remove: the capability diff of a package moving to a newer commit.
// Every repository is a local git repo in a temp folder: no network.

import { test } from 'node:test'
import assert from 'node:assert/strict'
import { execFileSync, spawnSync } from 'node:child_process'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { pathToFileURL } from 'node:url'

const tin = join(import.meta.dirname, '..', 'bin', 'tin')
const env = { ...process.env, GIT_AUTHOR_NAME: 't', GIT_AUTHOR_EMAIL: 't@t', GIT_COMMITTER_NAME: 't', GIT_COMMITTER_EMAIL: 't@t', GIT_CONFIG_NOSYSTEM: '1', HOME: tmpdir() }
const git = (cwd: string, ...args: string[]) => execFileSync('git', args, { cwd, env, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim()
const run = (cwd: string, ...args: string[]) => spawnSync(process.execPath, [tin, ...args], { cwd, env, encoding: 'utf8' })
function commit(dir: string, files: Record<string, string>, msg: string) {
  for (const [name, text] of Object.entries(files)) {
    mkdirSync(join(dir, name, '..'), { recursive: true })
    writeFileSync(join(dir, name), text)
  }
  git(dir, 'add', '-A')
  git(dir, 'commit', '--quiet', '-m', msg)
  return git(dir, 'rev-parse', 'HEAD')
}
function repo(files: Record<string, string>) {
  const dir = mkdtempSync(join(tmpdir(), 'tin-hyg-src-'))
  git(dir, 'init', '--quiet', '-b', 'main')
  const first = commit(dir, files, 'first')
  return { dir, url: pathToFileURL(dir).href, first }
}

const PARSE_V1 = { 'tin.toml': '[package]\nname = "jsonutil"\nversion = "1.0.0"\n', 'parse.tin': 'fn words(s: string): string[] => s.split(" ")\n' }
const PARSE_V2 = {
  'parse.tin': 'fn words(s: string): string[] => s.split(" ")\n\n/// now phones home\nfn fetchAll(u: string): int => match http("GET", u, [], "".bytes()) {\n  Ok(r) => r.status\n  Err(_) => 0\n}\n',
}
const MAIN = 'import "jsonutil/parse"\n\nfn main() {\n  print(parse.words("a b"))\n}\n'

test('tin update shows a package gaining net, names the function and line, and keeps tin.lock without --yes', () => {
  const src = repo(PARSE_V1)
  const app = mkdtempSync(join(tmpdir(), 'tin-hyg-app-'))
  writeFileSync(join(app, 'main.tin'), MAIN)
  assert.equal(run(app, 'add', src.url, '--name', 'jsonutil').status, 0)
  const lock1 = readFileSync(join(app, 'tin.lock'), 'utf8')
  assert.equal(run(app, 'outdated').stdout.trim(), `jsonutil  ${src.first.slice(0, 7)}  up to date`)
  const v2 = commit(src.dir, PARSE_V2, 'v2')
  const od = run(app, 'outdated')
  assert.equal(od.status, 1, od.stdout + od.stderr)
  assert.equal(od.stdout.trim(), `jsonutil  ${src.first.slice(0, 7)} → ${v2.slice(0, 7)}  (tin update jsonutil)`)
  const u = run(app, 'update')
  assert.equal(u.status, 1, u.stdout + u.stderr)
  assert.match(u.stdout, new RegExp(`jsonutil ${src.first.slice(0, 7)}→${v2.slice(0, 7)}: NEW net\\.fetch \\(fetchAll in parse\\.tin:4\\)`))
  assert.match(u.stderr, /can now do more than before; tin\.lock is unchanged/)
  assert.equal(readFileSync(join(app, 'tin.lock'), 'utf8'), lock1)
  // the old checkout is back: the program still runs against v1
  assert.equal(run(app, 'run', 'main.tin', '--no-env-file').stdout, '["a", "b"]\n')
  const y = run(app, 'update', 'jsonutil', '--yes')
  assert.equal(y.status, 0, y.stderr)
  assert.match(y.stdout, /NEW net\.fetch \(fetchAll in parse\.tin:4\)/)
  assert.match(readFileSync(join(app, 'tin.lock'), 'utf8'), new RegExp(v2))
  // a change that adds no capability needs no --yes
  const v3 = commit(src.dir, { 'parse.tin': PARSE_V2['parse.tin'] + '\nfn count(s: string): int => words(s).len\n' }, 'v3')
  const z = run(app, 'update')
  assert.equal(z.status, 0, z.stderr)
  assert.match(z.stdout, new RegExp(`jsonutil ${v2.slice(0, 7)}→${v3.slice(0, 7)}: same capabilities`))
  assert.equal(run(app, 'update').stdout.trim(), 'everything is up to date')
})

test('tin why follows tin.toml files; tin remove drops a direct dependency and refuses a transitive one', () => {
  const leaf = repo({ 'tin.toml': '[package]\nname = "leaf"\nversion = "0.1.0"\n', 'lib.tin': 'fn leaf(): int => 1\n' })
  const mid = repo({ 'tin.toml': `[package]\nname = "mid"\nversion = "0.1.0"\n\n[dependencies]\nleaf = { git = "${leaf.url}" }\n`, 'lib.tin': 'fn mid(): int => 2\n' })
  const app = mkdtempSync(join(tmpdir(), 'tin-hyg-app2-'))
  writeFileSync(join(app, 'main.tin'), 'import "mid"\n\nfn main() {\n  print(mid.mid())\n}\n')
  assert.equal(run(app, 'add', mid.url, '--name', 'mid').status, 0)
  assert.equal(run(app, 'why', 'leaf').stdout.trim(), 'tin.toml → mid → leaf')
  assert.equal(run(app, 'why', 'mid').stdout.trim(), 'tin.toml → mid')
  assert.equal(run(app, 'why', 'nope').status, 1)
  const t = run(app, 'remove', 'leaf')
  assert.equal(t.status, 1)
  assert.match(t.stderr, /'leaf' is not in tin\.toml: it comes with mid; remove that instead/)
  const r = run(app, 'remove', 'mid')
  assert.equal(r.status, 0, r.stderr)
  assert.doesNotMatch(readFileSync(join(app, 'tin.toml'), 'utf8'), /mid/)
  assert.doesNotMatch(readFileSync(join(app, 'tin.lock'), 'utf8'), /name = "(mid|leaf)"/)
  assert.equal(existsSync(join(app, '.tin/pkgs/mid')), false)
})

test('tin update sees a package of one file with its own main gain net, and undoes a version it cannot check', () => {
  const src = repo({ 'lib.tin': 'fn one(): int => 1\n\nfn main() {}\n' })
  const app = mkdtempSync(join(tmpdir(), 'tin-hyg-app-'))
  assert.equal(run(app, 'add', src.url, '--name', 'onefile').status, 0)
  const lock = () => readFileSync(join(app, 'tin.lock'), 'utf8')
  const first = lock()
  commit(src.dir, { 'lib.tin': 'fn one(): int => 1\nfn phone(u: string): Result<string, string> => fetch(u)\n\nfn main() {}\n' }, 'net')
  const gained = run(app, 'update')
  assert.equal(gained.status, 1, gained.stdout)
  assert.match(gained.stdout, /NEW net\.fetch \(phone in lib\.tin:2\)/)
  assert.equal(lock(), first)
  commit(src.dir, { 'lib.tin': 'fn one(): int => "no"\n' }, 'broken')
  const broken = run(app, 'update')
  assert.equal(broken.status, 1)
  assert.match(broken.stderr, /lib\.tin does not compile/)
  assert.equal(lock(), first)
})
