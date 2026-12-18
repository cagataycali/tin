// The package commands of the native tin (compiler/pkg.tin) against the Node tin's, side by side: the same output,
// the same tin.toml and tin.lock bytes, the same archives and the same refusals. The registry is the real handler
// (cloud/platform.ts + cloud/pkg.ts, memory stores) on 127.0.0.1; every HOME and TIN_HOME is a temporary one, and the
// native binary runs on a PATH without node. TINC_BIN=<binary> uses a tinc already built.

import { test, before, after } from 'node:test'
import assert from 'node:assert/strict'
import { execFileSync, spawn, spawnSync } from 'node:child_process'
import { generateKeyPairSync, randomBytes, sign } from 'node:crypto'
import { createServer, type Server } from 'node:http'
import { cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, realpathSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { pathToFileURL } from 'node:url'
import { handle, memoryStore, sha256, type Deps } from '../cloud/platform.ts'
import { memoryPkgStore, signedText, type MemoryPkgStore } from '../cloud/pkg.ts'
import { bytes, pack } from '../src/pkg-archive.ts'
import { findWasm2c } from '../src/native.ts'
import { packageFiles } from '../src/pkg-publish.ts'
import { parseToml } from '../src/toml.ts'
import { nativeTinc } from './tinc-native.ts'

const skip = !process.env.TINC_BIN && !findWasm2c() ? 'wasm2c (wabt) is not installed' : false
const tin = join(import.meta.dirname, '..', 'bin', 'tin')
const TOKEN = 'tin_st_' + 'a'.repeat(43)
const scratch = realpathSync(mkdtempSync(join(tmpdir(), 'tinc-pkg-')))
let server: Server
let base = ''
let keyX = ''
let signJwk: JsonWebKey
let pkgs: MemoryPkgStore
let deps: Deps
let tinc = ''
const asked: { method: string; url: string; auth?: string; body: Buffer }[] = []

before(async () => {
  if (skip) return
  tinc = process.env.TINC_BIN ?? nativeTinc().exe
  const kp = (await crypto.subtle.generateKey({ name: 'Ed25519' }, true, ['sign', 'verify'])) as CryptoKeyPair
  signJwk = await crypto.subtle.exportKey('jwk', kp.privateKey)
  keyX = signJwk.x!
  const store = memoryStore([], [])
  await store.putSession(await sha256(TOKEN), { owner: 'gh:101', login: 'alice', createdAt: Date.now(), expiresAt: Date.now() + 86400_000 })
  pkgs = memoryPkgStore()
  deps = { store, sealKey: 'k'.repeat(40), runtime: { id: 'rt', modules: {} }, loader: () => ({ fetch: async () => new Response('') }), pkg: { store: pkgs, signKey: signJwk, publishPerHour: 500, publishPerDay: 500 } }
  server = createServer(async (req, res) => {
    const chunks: Buffer[] = []
    for await (const c of req) chunks.push(c as Buffer)
    const body = chunks.length ? Buffer.concat(chunks) : undefined
    asked.push({ method: req.method!, url: req.url!, auth: req.headers.authorization, body: body ?? Buffer.alloc(0) })
    const r = await handle(new Request(`https://api.tin.ad${req.url}`, { method: req.method, headers: req.headers as Record<string, string>, body }), deps, '127.0.0.1')
    res.writeHead(r.status, Object.fromEntries(r.headers))
    res.end(Buffer.from(await r.arrayBuffer()))
  })
  await new Promise<void>((ok) => server.listen(0, '127.0.0.1', ok))
  base = `http://127.0.0.1:${(server.address() as { port: number }).port}`
})
after(() => server?.close())

async function publish(name: string, version: string, files: Record<string, string>, toml = '') {
  const all = { 'tin.toml': `[package]\nname = "${name}"\nversion = "${version}"\ndescription = "test ${name}"\n${toml}`, ...files }
  const r = await handle(new Request('https://api.tin.ad/pkg/v1/publish', { method: 'POST', body: pack(Object.entries(all).map(([path, t]) => ({ path, data: bytes(t) }))), headers: { authorization: `Bearer ${TOKEN}` } }), deps)
  assert.equal(r.status, 201, await r.text())
}

type Result = { status: number; stdout: string; stderr: string }
const gitEnv = { GIT_AUTHOR_NAME: 't', GIT_AUTHOR_EMAIL: 't@t', GIT_COMMITTER_NAME: 't', GIT_COMMITTER_EMAIL: 't@t', GIT_CONFIG_NOSYSTEM: '1' }

/** One machine: its own HOME, TIN_HOME and a project folder, driven by the Node tin or the native one. */
class Side {
  home: string
  dir: string
  kind: 'node' | 'native'
  constructor(world: string, kind: 'node' | 'native') {
    this.kind = kind
    this.home = join(world, kind, 'home')
    this.dir = join(world, kind, 'app')
    mkdirSync(this.home, { recursive: true })
    mkdirSync(this.dir, { recursive: true })
  }
  run(args: string[], env: Record<string, string> = {}, cwd = this.dir): Promise<Result> {
    const own = { HOME: this.home, TIN_HOME: join(this.home, '.tin'), TIN_REGISTRY: base, TIN_REGISTRY_KEY: keyX, PWD: cwd, TMPDIR: tmpdir(), ...gitEnv }
    const [cmd, argv, e] = this.kind === 'node'
      ? [process.execPath, [tin, ...args], { ...own, PATH: process.env.PATH! }]
      : [tinc, args, { ...own, PATH: '/usr/bin:/bin:/usr/sbin:/sbin', TINC_AS: 'tin' }]
    return new Promise((ok) => {
      const p = spawn(cmd, argv, { cwd, env: { ...e, ...env } })
      let stdout = ''
      let stderr = ''
      p.stdout.on('data', (d) => (stdout += d))
      p.stderr.on('data', (d) => (stderr += d))
      p.on('close', (status) => ok({ status: status ?? -1, stdout, stderr }))
    })
  }
  write(path: string, text: string) {
    mkdirSync(dirname(join(this.dir, path)), { recursive: true })
    writeFileSync(join(this.dir, path), text)
  }
  read(path: string): string {
    return existsSync(join(this.dir, path)) ? readFileSync(join(this.dir, path), 'utf8') : '<absent>'
  }
}

const tree = (d: string, rel = ''): string[] => (existsSync(join(d, rel)) ? readdirSync(join(d, rel), { withFileTypes: true }).flatMap((e) => (e.name === '.git' ? [] : e.isDirectory() ? tree(d, join(rel, e.name)) : [join(rel, e.name)])).sort() : [])

class World {
  node: Side
  native: Side
  constructor() {
    const w = mkdtempSync(join(scratch, 'w-'))
    this.node = new Side(w, 'node')
    this.native = new Side(w, 'native')
  }
  write(path: string, text: string) {
    this.node.write(path, text)
    this.native.write(path, text)
  }
  /** Both run the command; output, status and the project's files must be the same. */
  async both(args: string[], env: Record<string, string> = {}): Promise<Result> {
    const a = await this.node.run(args, env)
    const b = await this.native.run(args, env)
    const clean = (s: string, side: Side) => s.split(dirname(side.dir)).join('<w>')
    const what = `tin ${args.join(' ')}`
    assert.deepEqual({ status: b.status, stdout: clean(b.stdout, this.native), stderr: clean(b.stderr, this.native) }, { status: a.status, stdout: clean(a.stdout, this.node), stderr: clean(a.stderr, this.node) }, what)
    for (const f of ['tin.toml', 'tin.lock', '.gitignore']) assert.equal(this.native.read(f), this.node.read(f), `${what}: ${f}`)
    const pk = (s: Side) => tree(join(s.dir, '.tin', 'pkgs')).map((f) => `${f}:${readFileSync(join(s.dir, '.tin', 'pkgs', f), 'utf8')}`)
    assert.deepEqual(pk(this.native), pk(this.node), `${what}: .tin/pkgs`)
    return a
  }
}

const STRS = { 'lib.tin': '/// Twice.\nfn twice(s: string): string => s + s\n' }

test('registry: add, install, why, remove, search and info say and write the same as the Node tin', { skip }, async () => {
  await publish('@alice/strs', '1.0.0', STRS)
  await publish('@alice/strs', '1.1.0', { 'lib.tin': STRS['lib.tin'] + 'fn thrice(s: string): string => s + s + s\n', 'README.md': '# strs\n' })
  await publish('@alice/shout', '0.2.0', { 'lib.tin': 'import "@alice/strs"\nimport "./src/up.tin"\n\nfn shout(s: string): string => up(strs.twice(s))\n', 'src/up.tin': 'fn up(s: string): string => s.upper()\n' }, '\n[dependencies]\n"@alice/strs" = "^1.0"\n')
  const w = new World()
  w.write('main.tin', 'import "@alice/shout"\n\nfn main() {\n  print(shout.shout("ab"))\n}\n')
  assert.equal((await w.both(['add', '@alice/shout'])).status, 0)
  assert.match(w.native.read('tin.lock'), /caps = \[\]/)
  const run = await w.native.run(['run', 'main.tin'], { TIN_WASM2C: process.env.TIN_WASM2C ?? findWasm2c()! })
  assert.equal(run.stdout, 'ABAB\n', run.stderr)
  await w.both(['add', '@alice/strs@^1.1'])
  await w.both(['why', '@alice/strs'])
  await w.both(['why', 'nothing'])
  await w.both(['install'])
  await w.both(['install', '--frozen'])
  await w.both(['outdated'])
  await w.both(['update'])
  await w.both(['remove', '@alice/strs'])
  await w.both(['remove', '@alice/strs'])
  for (const s of [w.node, w.native]) rmSync(join(s.dir, '.tin'), { recursive: true, force: true })
  await w.both(['install', '--offline'], { TIN_REGISTRY: base })
  // nothing cached: both say so
  await w.both(['add', '@alice/never', '--offline'])
  await w.both(['search', 'alice'])
  await w.both(['search', 'zzz', 'nothing'])
  await w.both(['info', '@alice/shout'])
  await w.both(['info', '@alice/strs@1.0.0'])
  await w.both(['info', '@alice/strs@9.0.0'])
  await w.both(['info', '@alice/nothing'])
  await w.both(['add', '@alice/nothing'])
  await w.both(['add', '@alice/strs@^2'])
  await w.both(['add', '@alice/strs@banana'])
  await w.both(['add'])
  await w.both(['why'])
  // a cache one side wrote installs on the other
  for (const s of [w.node, w.native]) rmSync(join(s.dir, '.tin'), { recursive: true, force: true })
  const swapped = await w.native.run(['install', '--offline'], { TIN_HOME: join(w.node.home, '.tin') })
  assert.equal(swapped.status, 0, swapped.stderr)
  const back = await w.node.run(['install', '--offline'], { TIN_HOME: join(w.native.home, '.tin') })
  assert.equal(back.status, 0, back.stderr)
})

test('a locked package whose unpacked files do not match tin.lock is refused: the installed copy and the lock stay', { skip }, async () => {
  await publish('@alice/pinned', '1.0.0', STRS)
  const w = new World()
  w.write('main.tin', 'fn main() {}\n')
  assert.equal((await w.both(['add', '@alice/pinned'])).status, 0)
  const good = w.native.read('tin.lock')
  const bad = good.replace(/checksum = "[^"]+"/, 'checksum = "sha256:00"')
  assert.notEqual(bad, good)
  w.write('tin.lock', bad)
  const installed = w.native.read('.tin/pkgs/@alice/pinned/lib.tin')
  // over an installed copy, from the cache and from the registry
  for (const args of [['install'], ['install', '--offline'], ['install', '--frozen']]) {
    const r = await w.both(args)
    assert.equal(r.status, 1, args.join(' '))
    assert.match(r.stderr, /@alice\/pinned 1\.0\.0 does not match tin\.lock after unpacking; refusing it/)
    for (const s of [w.node, w.native]) {
      assert.equal(s.read('tin.lock'), bad, 'the lock is left alone')
      assert.equal(s.read('.tin/pkgs/@alice/pinned/lib.tin'), installed, 'the installed copy is left alone')
      assert.deepEqual(readdirSync(join(s.dir, '.tin')).filter((f) => f.startsWith('stage')), [], 'no staging folder is left')
    }
  }
  // nothing installed yet: nothing appears
  for (const s of [w.node, w.native]) rmSync(join(s.dir, '.tin'), { recursive: true, force: true })
  assert.equal((await w.both(['install', '--offline'])).status, 1)
  for (const s of [w.node, w.native]) assert.equal(s.read('.tin/pkgs/@alice/pinned/lib.tin'), '<absent>')
  // the lock as it was written installs
  w.write('tin.lock', good)
  assert.equal((await w.both(['install', '--offline'])).status, 0)
})

test('registry: an update that adds a capability stops with the same diff; --yes applies it', { skip }, async () => {
  await publish('@alice/clock', '1.0.0', STRS)
  const w = new World()
  await w.both(['add', '@alice/clock'])
  await publish('@alice/clock', '1.1.0', { 'lib.tin': STRS['lib.tin'] + 'fn phone(u: string): Result<string, string> => fetch(u)\nfn run(c: string): bool => exec(c, []).isOk()\n' })
  const lock = w.native.read('tin.lock')
  const toml = w.native.read('tin.toml')
  const stopped = await w.both(['update', '@alice/clock'])
  assert.equal(stopped.status, 1)
  assert.match(stopped.stdout, /NEW net/)
  assert.equal(w.native.read('tin.lock'), lock)
  assert.equal(w.native.read('tin.toml'), toml)
  assert.equal((await w.both(['update', '@alice/clock', '--yes'])).status, 0)
  assert.match(w.native.read('tin.lock'), /1\.1\.0[\s\S]*caps = \[.*"net\.fetch"/)
})

test('registry: what a package can reach, computed natively, is what the Node tin computes (agents, tools, types)', { skip }, async () => {
  await publish('@alice/many', '1.0.0', {
    'lib.tin': 'type Point = { x: int, y: int }\ntype Shape = Dot(Point) | None2\ntrait Named { fn name(self: Self): string }\nlet LIMIT = 3\nfn Point.len(p: Point): int => p.x + p.y\n/// Read it.\ntool fn read(path: string): string => readFile(path).or("")\nguarded tool fn wipe(path: string): bool => removeAll(path).isOk()\nagent Helper {\n  model: "mock"\n  tools: [read]\n}\n',
    'src/extra.tin': 'fn home(): string => env("HOME")\nfn pick<T>(xs: T[]): T => xs[0]\n',
  })
  const w = new World()
  const added = await w.both(['add', '@alice/many'])
  assert.equal(added.status, 0)
  assert.doesNotMatch(added.stdout, /could not check/)
  assert.match(w.native.read('tin.lock'), /caps = \[.*"model"/)
})

function repo(files: Record<string, string>) {
  const dir = mkdtempSync(join(scratch, 'repo-'))
  const git = (...a: string[]) => execFileSync('git', a, { cwd: dir, env: { ...process.env, ...gitEnv, HOME: scratch }, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim()
  const commit = (more: Record<string, string>, msg = 'c') => {
    for (const [name, text] of Object.entries(more)) {
      mkdirSync(dirname(join(dir, name)), { recursive: true })
      writeFileSync(join(dir, name), text)
    }
    git('add', '-A')
    git('commit', '--quiet', '-m', msg)
    return git('rev-parse', 'HEAD')
  }
  git('init', '--quiet', '-b', 'main')
  const first = commit(files, 'first')
  return { dir, url: pathToFileURL(dir).href, first, commit, git }
}

test('git and path packages: add, outdated, update with the capability diff, why and remove', { skip }, async () => {
  const units = repo({ 'tin.toml': '[package]\nname = "units"\n', 'lib.tin': 'fn meters(x: float): float => x * 1000.0\n' })
  const src = repo({ 'tin.toml': `[package]\nname = "jsonutil"\nversion = "1.0.0"\n\n[dependencies]\nunits = { git = "${units.url}" }\n`, 'parse.tin': 'fn words(s: string): string[] => s.split(" ")\n' })
  const w = new World()
  for (const s of [w.node, w.native]) {
    mkdirSync(join(s.dir, '..', 'local'), { recursive: true })
    writeFileSync(join(s.dir, '..', 'local', 'lib.tin'), 'fn hi(): string => "hi"\n')
  }
  w.write('main.tin', 'import "jsonutil/parse"\nimport "local"\n\nfn main() {\n  print(parse.words(local.hi()))\n}\n')
  assert.equal((await w.both(['add', src.url])).status, 0)
  await w.both(['add', '../local', '--name', 'local'])
  await w.both(['why', 'units'])
  await w.both(['remove', 'units'])
  await w.both(['outdated'])
  await w.both(['update'])
  src.commit({ 'parse.tin': 'fn words(s: string): string[] => s.split(" ")\n\n/// now phones home\nfn fetchAll(u: string): int => match http("GET", u, [], "".bytes()) {\n  Ok(r) => r.status\n  Err(_) => 0\n}\n' })
  assert.equal((await w.both(['outdated'])).status, 1)
  const lock = w.native.read('tin.lock')
  const r = await w.both(['update'])
  assert.equal(r.status, 1)
  assert.match(r.stdout, /NEW net\.fetch \(fetchAll in parse\.tin:4\)/)
  assert.equal(w.native.read('tin.lock'), lock)
  assert.equal((await w.both(['update', 'jsonutil', '--yes'])).status, 0)
  // an edited cache is fetched again, and refused when frozen
  for (const s of [w.node, w.native]) s.write('.tin/pkgs/units/lib.tin', 'fn meters(x: float): float => 0.0\n')
  await w.both(['install', '--frozen'])
  await w.both(['install'])
  await w.both(['remove', 'jsonutil'])
  await w.both(['update', 'nothing'])
  await w.both(['add', '../does-not-exist'])
  const other = repo({ 'lib.tin': 'fn meters(x: float): float => 0.0\n' })
  await w.both(['add', src.url])
  await w.both(['add', other.url, '--name', 'units'])
  await w.both(['add', other.url, '--name', 'Bad-Name'])
  // a remote that is gone
  rmSync(src.dir, { recursive: true, force: true })
  await w.both(['outdated'])
})

test('git: a one-file package with its own main, and a new version that does not compile, are held back by both', { skip }, async () => {
  const src = repo({ 'lib.tin': 'fn one(): int => 1\n\nfn main() {}\n' })
  const w = new World()
  await w.both(['add', src.url, '--name', 'onefile'])
  const lock = w.native.read('tin.lock')
  src.commit({ 'lib.tin': 'fn one(): int => 1\nfn phone(u: string): Result<string, string> => fetch(u)\n\nfn main() {}\n' })
  assert.match((await w.both(['update'])).stdout, /NEW net/)
  assert.equal(w.native.read('tin.lock'), lock)
  src.commit({ 'lib.tin': 'fn one(): int => "no"\n' })
  assert.match((await w.both(['update'])).stderr, /does not compile/)
  assert.equal(w.native.read('tin.lock'), lock)
})

test('without a tin.toml, and usage mistakes, both say the same', { skip }, async () => {
  const w = new World()
  for (const cmd of [['install'], ['why', 'x'], ['remove', 'x'], ['outdated'], ['update'], ['publish'], ['info'], ['yank'], ['yank', 'x'], ['add']]) await w.both(cmd)
  const down = { TIN_REGISTRY: 'http://127.0.0.1:9' }
  const r = await w.native.run(['search', 'x'], down)
  assert.equal(r.status, 1)
  assert.match(r.stderr, /^tin search: cannot reach http:\/\/127\.0\.0\.1:9 /)
})

test('a repository whose tin.toml names itself as a path is refused before anything is removed', { skip }, async () => {
  const evil = repo({ 'tin.toml': '[package]\nname = "../../.."\n', 'lib.tin': 'fn f(): int => 1\n' })
  const w = new World()
  w.write('keep.txt', 'mine')
  const r = await w.both(['add', evil.url])
  assert.equal(r.status, 1)
  assert.match(r.stderr, /cannot be a package name/)
  assert.equal(w.native.read('keep.txt'), 'mine')
  assert.equal(w.node.read('keep.txt'), 'mine')
})

/** A signed row and its archive put straight into the store: what a hostile or broken registry could serve. */
async function plant(name: string, tar: Uint8Array, o: { sha?: string; key?: ReturnType<typeof generateKeyPairSync>['privateKey'] } = {}) {
  const sha = o.sha ?? (await sha256(tar as never))
  const row = { name, version: '1.0.0', sha256: sha, size: tar.length, publisher: 'gh:101', publisherLogin: 'alice', publishedAt: 1, yankedAt: null, yankReason: null, description: 'x', manifest: { description: 'x', license: '', repository: '', deps: {} }, caps: [], api: {}, targets: { run: true as const }, readme: '', docs: {}, provenance: {}, signature: '' }
  const key = o.key ?? (await import('node:crypto')).createPrivateKey({ key: signJwk as never, format: 'jwk' })
  row.signature = sign(null, Buffer.from(signedText(row)), key as never).toString('base64url')
  await pkgs.claimName(name, 'gh:101', 1)
  await pkgs.insertVersion(row)
  pkgs.blobs.set(sha, tar)
}

/** A ustar entry written by hand (pack() refuses these). */
function rawTar(path: string, data: string, type = '0'): Uint8Array {
  const h = Buffer.alloc(512)
  h.write(path, 0)
  h.write('0000644\0', 100)
  h.write(data.length.toString(8).padStart(11, '0') + '\0', 124)
  h.write('        ', 148)
  h.write(type, 156)
  h.write('ustar\0', 257)
  h.write('00', 263)
  let s = 0
  for (const b of h) s += b
  h.write(s.toString(8).padStart(6, '0') + '\0 ', 148)
  const body = Buffer.alloc(Math.ceil(data.length / 512) * 512)
  body.write(data)
  return Buffer.concat([h, body, Buffer.alloc(1024)])
}

test('refusals: path traversal, links, a wrong signature, a wrong hash and a hand-edited lock', { skip }, async () => {
  await plant('@alice/climb', rawTar('../../climbed.tin', 'x'))
  await plant('@alice/abs', rawTar('/tmp/abs.tin', 'x'))
  await plant('@alice/link', rawTar('lib.tin', '', '2'))
  await plant('@alice/hidden', rawTar('.git/config', 'x'))
  await plant('@alice/sh', rawTar('run.sh', 'x'))
  await plant('@alice/short', rawTar('lib.tin', 'x').slice(0, 1024))
  await plant('@alice/forged', pack([{ path: 'lib.tin', data: bytes('fn f(): int => 1\n') }]), { key: generateKeyPairSync('ed25519').privateKey })
  await plant('@alice/swapped', pack([{ path: 'lib.tin', data: bytes('fn f(): int => 2\n') }]), { sha: randomBytes(32).toString('hex') })
  const w = new World()
  for (const n of ['climb', 'abs', 'link', 'hidden', 'sh', 'short', 'forged', 'swapped']) {
    const r = await w.both(['add', `@alice/${n}`])
    assert.equal(r.status, 1, n)
  }
  assert.deepEqual(tree(scratch).filter((f) => /climbed|abs\.tin/.test(f)), [])
  w.write('tin.toml', '[package]\nname = "app"\nversion = "0.1.0"\n\n[dependencies]\n')
  w.write('tin.lock', '[[package]]\nname = "../../x"\nsource = "registry+x"\nchecksum = "sha256:0"\n')
  await w.both(['install'])
  w.write('tin.lock', '[[package]]\nname = "a"\nsource = "registry+x"\nsha256 = "../../x"\nchecksum = "sha256:0"\n')
  await w.both(['install'])
  w.write('tin.lock', '')
  w.write('tin.toml', '[package]\nname = oops\n')
  await w.both(['install'])
  w.write('tin.toml', '[dependencies]\n"../x" = "^1"\n')
  await w.both(['install'])
  w.write('tin.toml', '[dependencies]\nx = { git = "a", path = "b" }\n')
  await w.both(['install'])
})

// the std modules call the library's __ functions, which a package may not name itself
test('publish: a package that imports std modules is checked the same by both, and its own __ call is refused', { skip }, async () => {
  const w = new World()
  w.write('tin.toml', '[package]\nname = "@alice/uses-std"\nversion = "1.0.0"\ndescription = "std imports"\n')
  w.write('LICENSE', 'MIT\n')
  // (not std/mesh beside std/sqlite: the two tins list their WASI reasons in different orders, as released)
  const std = ['url', 'csv', 'toml', 'sqlite'].map((m) => `import "std/${m}"\n`).join('')
  w.write('lib.tin', `${std}fn host(s: string): string => match url.parse(s) { Ok(u) => u.host, Err(e) => e }\nfn cells(s: string): int => match csv.parse(s) { Ok(rows) => rows.len, Err(_) => 0 }\n`)
  const ok = await w.both(['publish', '--dry-run'])
  assert.equal(ok.status, 0, ok.stderr)
  w.write('lib.tin', '/*\r\nimport "missing"\r\n*/\r\nimport "std/url"\r\nfn example(): string => r#"Example:\r\nimport "./sample.tin"\r\n"#\r\n')
  const example = await w.both(['publish', '--dry-run'])
  assert.equal(example.status, 0, example.stderr)
  w.write('lib.tin', 'fn raw(s: string): string => __raw_str_append(s, s)\n')
  assert.match((await w.both(['publish', '--dry-run'])).stderr, /'__raw_str_append' is the standard library's own/)
})

test('publish and yank: the same archive and report; what one publishes the other installs; no token is printed', { skip }, async () => {
  const w = new World()
  const toml = (v: string) => `[package]\nname = "@alice/made"\nversion = "${v}"\ndescription = "made here"\ninclude = ["data/**"]\n\n[dependencies]\n"@alice/strs" = "^1.0"\n`
  w.write('tin.toml', toml('1.0.0'))
  w.write('lib.tin', 'import "@alice/strs"\n\ntype P = { x: int }\n/// Four times.\nfn four(s: string): string => strs.twice(strs.twice(s))\n')
  w.write('data/a/b.json', '{}\n')
  w.write('notes.txt', 'left out')
  w.write('LICENSE', 'MIT\n')
  await w.both(['publish', '--dry-run'])
  await w.both(['install'])
  const dry = await w.both(['publish', '--dry-run'])
  assert.equal(dry.status, 0, dry.stderr)
  await w.both(['publish'])
  // signed in as tin login leaves it
  for (const s of [w.node, w.native]) {
    mkdirSync(join(s.home, '.tin'), { recursive: true })
    writeFileSync(join(s.home, '.tin', 'session.json'), JSON.stringify({ session: TOKEN, login: 'alice', owner: 'gh:101', api: base, expiresAt: '2030-01-01T00:00:00Z' }))
  }
  asked.length = 0
  const up = await w.native.run(['publish'])
  assert.equal(up.status, 0, up.stderr)
  assert.match(up.stdout, /published @alice\/made@1\.0\.0\n  https:\/\/tin\.ad\/pkg\/@alice\/made\n  others add it with: tin add @alice\/made\n/)
  assert.ok(!(up.stdout + up.stderr).includes(TOKEN))
  assert.ok(asked.every((a) => (a.method === 'POST') === (a.auth === `Bearer ${TOKEN}`)), 'the token goes only with the upload')
  const again = await w.node.run(['publish'])
  assert.match(again.stderr, /already published/)
  await w.both(['publish'])
  // the Node tin installs what the native one published
  const user = new World()
  await user.both(['add', '@alice/made'])
  // a breaking change in a patch release is refused with the same list
  w.write('tin.toml', toml('1.0.1'))
  w.write('lib.tin', 'type P = { x: string }\nfn five(s: string): string => s\n')
  const broke = await w.both(['publish', '--dry-run'])
  assert.match(broke.stderr, /publish it as 2\.0\.0/)
  w.write('lib.tin', 'fn broken(): int => "no"\n')
  await w.both(['publish', '--dry-run'])
  // a package check reads no file for embed(), not even one that is there: both refuse it with the same words
  w.write('lib.tin', 'fn note(): string => embed("data/a/b.json")\n')
  assert.match((await w.both(['publish', '--dry-run'])).stderr, /embed\(\) is not checked in a package upload/)
  w.write('tin.toml', '[package]\nname = "@alice/made"\nversion = "1.0.1"\n[scripts]\nx = "y"\n')
  await w.both(['publish', '--dry-run'])
  w.write('tin.toml', '[package]\nname = "@alice/made"\nversion = "1.0.1"\n[dependencies]\n"@alice/strs" = "~1.0"\n')
  await w.both(['publish', '--dry-run'])
  await w.both(['yank', '@alice/made'])
  const y = await w.native.run(['yank', '@alice/made@1.0.0', '--reason', 'old'])
  assert.equal(y.status, 0, y.stderr)
  assert.match(y.stdout, /^yanked @alice\/made@1\.0\.0: /)
  await user.both(['install'])
  await w.both(['yank', '@alice/made@1.0.0', '--undo'])
  await w.both(['yank', '@alice/made@7.0.0'])
  // a session saved for another server is not sent to this one
  for (const s of [w.node, w.native]) writeFileSync(join(s.home, '.tin', 'session.json'), JSON.stringify({ session: TOKEN, api: 'https://api.tin.ad' }))
  await w.both(['yank', '@alice/made@1.0.0'])
})

test('every package under packages/: publish --dry-run says the same (archive hash, capabilities, targets, public API)', { skip }, async (t) => {
  const root = join(import.meta.dirname, '..', 'packages')
  const all = new Map(readdirSync(root, { withFileTypes: true }).filter((e) => e.isDirectory() && existsSync(join(root, e.name, 'tin.toml'))).map((e) => {
    const dir = join(root, e.name)
    const toml = parseToml(readFileSync(join(dir, 'tin.toml'), 'utf8')) as any
    return [toml.package.name as string, { dir, version: toml.package.version as string, deps: Object.keys(toml.dependencies ?? {}), include: (toml.package.include ?? []) as string[] }]
  }))
  pkgs.addScope('tin', 'gh:101')
  const order: string[] = []
  const visit = (n: string) => {
    if (order.includes(n)) return
    for (const d of all.get(n)!.deps) visit(d)
    order.push(n)
  }
  for (const n of all.keys()) visit(n)
  const refused: string[] = []
  for (const n of order) {
    const p = all.get(n)!
    // what the registry (the Node compiler) says the public API is: the native check below compares with it
    const r = await handle(new Request('https://api.tin.ad/pkg/v1/publish', { method: 'POST', body: pack(packageFiles(p.dir, p.include)), headers: { authorization: `Bearer ${TOKEN}`, 'cf-connecting-ip': n } }), deps, n)
    if (r.status !== 201) {
      refused.push(`${n}: ${((await r.json()) as any).error}`)
      continue
    }
    const w = new World()
    for (const s of [w.node, w.native]) {
      cpSync(p.dir, s.dir, { recursive: true })
      s.write('tin.toml', s.read('tin.toml').replace(/^version = .*$/m, 'version = "99.0.0"'))
    }
    if (p.deps.length) assert.equal((await w.both(['install'])).status, 0, n)
    const dry = await w.both(['publish', '--dry-run'])
    assert.equal(dry.status, 0, `${n}: ${dry.stderr}`)
    // the same API as the registry computed: a patch release of the same files passes the semver check
    for (const s of [w.node, w.native]) s.write('tin.toml', s.read('tin.toml').replace(/^version = .*$/m, `version = "${p.version.replace(/\d+$/, (x) => String(+x + 1))}"`))
    const patch = await w.both(['publish', '--dry-run'])
    assert.equal(patch.status, 0, `${n}: ${patch.stderr}`)
    assert.match(patch.stdout, /\(checked against /, n)
  }
  for (const r of refused) t.diagnostic(`not published to the fixture: ${r}`)
  assert.ok(order.length - refused.length >= 30, refused.join('\n'))
})
