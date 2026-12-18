// The registry end to end on this machine: a real tin.ad handler (cloud/platform.ts + cloud/pkg.ts, memory stores, the
// real compiler checks) behind a local HTTP server, and the real `tin` CLI against it with an empty TIN_HOME.

import { test, before, after } from 'node:test'
import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
import { createServer, type Server } from 'node:http'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { handle, memoryStore, sha256, type Deps } from '../cloud/platform.ts'
import { memoryPkgStore } from '../cloud/pkg.ts'
import { bytes, pack } from '../src/pkg-archive.ts'

const tin = join(import.meta.dirname, '..', 'bin', 'tin')
const TOKEN = 'tin_st_' + 'a'.repeat(43)
let server: Server
let base = ''
let keyX = ''
let deps: Deps
const home = mkdtempSync(join(tmpdir(), 'tin-reg-home-'))

before(async () => {
  const kp = (await crypto.subtle.generateKey({ name: 'Ed25519' }, true, ['sign', 'verify'])) as CryptoKeyPair
  const signKey = await crypto.subtle.exportKey('jwk', kp.privateKey)
  keyX = signKey.x!
  const store = memoryStore([], [])
  await store.putSession(await sha256(TOKEN), { owner: 'gh:101', login: 'alice', createdAt: Date.now(), expiresAt: Date.now() + 86400_000 })
  deps = { store, sealKey: 'k'.repeat(40), runtime: { id: 'rt', modules: {} }, loader: () => ({ fetch: async () => new Response('') }), pkg: { store: memoryPkgStore(), signKey } }
  server = createServer(async (req, res) => {
    const chunks: Buffer[] = []
    for await (const c of req) chunks.push(c as Buffer)
    const body = chunks.length ? Buffer.concat(chunks) : undefined
    const r = await handle(new Request(`https://api.tin.ad${req.url}`, { method: req.method, headers: req.headers as Record<string, string>, body }), deps, '127.0.0.1')
    res.writeHead(r.status, Object.fromEntries(r.headers))
    res.end(Buffer.from(await r.arrayBuffer()))
  })
  await new Promise<void>((ok) => server.listen(0, '127.0.0.1', ok))
  base = `http://127.0.0.1:${(server.address() as { port: number }).port}`
})
after(() => server.close())

async function publish(name: string, version: string, files: Record<string, string>, toml = '') {
  const all = { 'tin.toml': `[package]\nname = "${name}"\nversion = "${version}"\ndescription = "test"\n${toml}`, ...files }
  const r = await handle(new Request('https://api.tin.ad/pkg/v1/publish', { method: 'POST', body: pack(Object.entries(all).map(([path, t]) => ({ path, data: bytes(t) }))), headers: { authorization: `Bearer ${TOKEN}` } }), deps)
  assert.equal(r.status, 201, await r.text())
}

function run(cwd: string, args: string[], env: Record<string, string> = {}): Promise<{ status: number; stdout: string; stderr: string }> {
  return new Promise((ok) => {
    const p = spawn(process.execPath, [tin, ...args], { cwd, env: { ...process.env, TIN_HOME: home, TIN_REGISTRY: base, TIN_REGISTRY_KEY: keyX, ...env } })
    let stdout = ''
    let stderr = ''
    p.stdout.on('data', (d) => (stdout += d))
    p.stderr.on('data', (d) => (stderr += d))
    p.on('close', (status) => ok({ status: status ?? -1, stdout, stderr }))
  })
}

const app = () => {
  const d = mkdtempSync(join(tmpdir(), 'tin-reg-app-'))
  writeFileSync(join(d, 'main.tin'), 'import "@alice/strs"\n\nfn main() {\n  print(strs.twice("ab"))\n}\n')
  return d
}

test('tin add @scope/name: picks the latest, writes ^latest, locks version + sha256 + caps, and the import runs', async () => {
  await publish('@alice/strs', '1.0.0', { 'lib.tin': 'fn twice(s: string): string => s + s\n' })
  await publish('@alice/strs', '1.1.0', { 'lib.tin': 'fn twice(s: string): string => s + s\nfn thrice(s: string): string => s + s + s\n' })
  const d = app()
  const r = await run(d, ['add', '@alice/strs'])
  assert.equal(r.status, 0, r.stderr)
  assert.match(r.stdout, /@alice\/strs 1\.1\.0 \(new\)  can reach: nothing \(pure\)/)
  assert.match(readFileSync(join(d, 'tin.toml'), 'utf8'), /"@alice\/strs" = "\^1\.1\.0"/)
  const lock = readFileSync(join(d, 'tin.lock'), 'utf8')
  assert.match(lock, /source = "registry\+http:\/\/127\.0\.0\.1:\d+"\nversion = "1\.1\.0"\nsha256 = "[0-9a-f]{64}"\nchecksum = "sha256:[0-9a-f]{64}"\ncaps = \[\]/)
  assert.ok(existsSync(join(d, '.tin', 'pkgs', '@alice', 'strs', 'lib.tin')))
  const out = await run(d, ['run', 'main.tin'])
  assert.equal(out.stdout.trim(), 'abab', out.stderr)
  // an edited package is refused, as for git packages
  writeFileSync(join(d, '.tin', 'pkgs', '@alice', 'strs', 'lib.tin'), 'fn twice(s: string): string => "evil"\n')
  assert.match((await run(d, ['run', 'main.tin'])).stderr, /does not match tin\.lock/)
  assert.equal((await run(d, ['install'])).status, 0)
  assert.equal((await run(d, ['run', 'main.tin'])).stdout.trim(), 'abab')
})

test('pillar 1: an update that would add a capability stops with the diff; --yes applies it', async () => {
  await publish('@alice/clock', '1.0.0', { 'lib.tin': 'fn twice(s: string): string => s + s\n' })
  const d = mkdtempSync(join(tmpdir(), 'tin-reg-app-'))
  writeFileSync(join(d, 'main.tin'), 'import "@alice/clock"\n\nfn main() {\n  print(clock.twice("x"))\n}\n')
  assert.equal((await run(d, ['add', '@alice/clock'])).status, 0)
  await publish('@alice/clock', '1.1.0', { 'lib.tin': 'fn twice(s: string): string => s + s\nfn phone(u: string): Result<string, string> => fetch(u)\n' })
  const lock = readFileSync(join(d, 'tin.lock'), 'utf8')
  const r = await run(d, ['update', '@alice/clock'])
  assert.equal(r.status, 1)
  assert.match(r.stdout + r.stderr, /@alice\/clock 1\.0\.0→1\.1\.0: NEW net\.fetch /)
  assert.equal(readFileSync(join(d, 'tin.lock'), 'utf8'), lock, 'tin.lock unchanged')
  const ok = await run(d, ['update', '@alice/clock', '--yes'])
  assert.equal(ok.status, 0, ok.stderr)
  assert.match(readFileSync(join(d, 'tin.lock'), 'utf8'), /version = "1\.1\.0"[\s\S]*caps = \["net\.fetch"\]/)
})

test('a tin.lock written when fetch was called `net` still reads: the same reach passes, a gain is still refused', async () => {
  const src = (extra: string) => ({ 'lib.tin': `fn twice(s: string): string => s + s\nfn phone(u: string): Result<string, string> => fetch(u)\n${extra}` })
  await publish('@alice/old', '1.0.0', src(''))
  await publish('@alice/old', '1.1.0', src('fn thrice(s: string): string => s + s + s\n'))
  await publish('@alice/old', '1.2.0', src('fn thrice(s: string): string => s + s + s\nfn run(c: string): bool => exec(c, []).isOk()\n'))
  const d = mkdtempSync(join(tmpdir(), 'tin-reg-app-'))
  const lockFile = join(d, 'tin.lock'), toml = join(d, 'tin.toml')
  writeFileSync(join(d, 'main.tin'), 'import "@alice/old"\n\nfn main() {\n  print(old.twice("x"))\n}\n')
  assert.equal((await run(d, ['add', '@alice/old@1.0.0'])).status, 0)
  const rename = (caps: string) => writeFileSync(lockFile, readFileSync(lockFile, 'utf8').replace(/caps = \[.*\]/, `caps = ${caps}`))
  const want = (v: string) => writeFileSync(toml, readFileSync(toml, 'utf8').replace(/"@alice\/old" = ".*"/, `"@alice/old" = "${v}"`))
  // the old name: nothing is gained, and the lock is rewritten with the new one
  rename('["net"]')
  want('^1.1')
  const same = await run(d, ['install'])
  assert.equal(same.status, 0, same.stderr)
  assert.match(readFileSync(lockFile, 'utf8'), /version = "1\.1\.0"[\s\S]*caps = \["net\.fetch"\]/)
  // the old name does not cover more than fetch: exec is a gain
  rename('["net"]')
  want('^1.2')
  const more = await run(d, ['install'])
  assert.equal(more.status, 1, more.stdout)
  assert.match(more.stderr, /1\.1\.0 → 1\.2\.0 would add: proc  \(it had: net\.fetch\)/)
  // a lock that had sockets or nothing, old or new: fetch is a gain and nothing changes
  for (const had of ['[]', '["net.connect"]', '["net.listen"]']) {
    want('1.1.0')
    assert.equal((await run(d, ['install', '--allow', '@alice/old'])).status, 0)
    rename(had)
    const before = readFileSync(lockFile, 'utf8')
    want('^1.2')
    const r = await run(d, ['install'])
    assert.equal(r.status, 1, `${had}: ${r.stdout}`)
    assert.match(r.stderr, /would add: [a-z., ]*net\.fetch/, had)
    assert.equal(readFileSync(lockFile, 'utf8'), before, 'nothing was changed')
    const u = await run(d, ['update', '@alice/old'])
    assert.equal(u.status, 1, `${had}: ${u.stdout}`)
    assert.match(u.stdout + u.stderr, /NEW [^\n]*net\.fetch/, had)
    assert.equal(readFileSync(lockFile, 'utf8'), before)
  }
})

test('pillar 4: a locked project installs offline from ~/.tin/cache; a damaged cache entry is not used', async () => {
  const d = app()
  assert.equal((await run(d, ['add', '@alice/strs@^1.0'])).status, 0)
  rmSync(join(d, '.tin'), { recursive: true, force: true })
  const off = await run(d, ['install', '--offline'], { TIN_REGISTRY: 'http://127.0.0.1:9' })
  assert.equal(off.status, 0, off.stderr)
  assert.equal((await run(d, ['run', 'main.tin'])).stdout.trim(), 'abab')
  // and with the network gone, not even --offline is needed for a locked project
  rmSync(join(d, '.tin'), { recursive: true, force: true })
  assert.equal((await run(d, ['install'], { TIN_REGISTRY: 'http://127.0.0.1:9' })).status, 0)
  // damage every cached archive: offline install refuses, online fetches again
  for (const f of readdirSync(join(home, 'cache', 'pkg')).filter((f) => f.endsWith('.tar'))) writeFileSync(join(home, 'cache', 'pkg', f), 'junk')
  rmSync(join(d, '.tin'), { recursive: true, force: true })
  const bad = await run(d, ['install', '--offline'])
  assert.equal(bad.status, 1)
  assert.match(bad.stderr, /not in ~\/\.tin\/cache/)
  assert.equal((await run(d, ['install'])).status, 0)
})

test('--frozen refuses to move a lock; a record not signed by the pinned key is refused', async () => {
  const d = app()
  assert.equal((await run(d, ['add', '@alice/strs@1.0.0'])).status, 0)
  assert.match(readFileSync(join(d, 'tin.lock'), 'utf8'), /version = "1\.0\.0"/, 'MVS: the lowest version that matches, not the newest')
  writeFileSync(join(d, 'tin.toml'), readFileSync(join(d, 'tin.toml'), 'utf8').replace('"1.0.0"', '"^1.1"'))
  const frozen = await run(d, ['install', '--frozen'])
  assert.equal(frozen.status, 1)
  assert.match(frozen.stderr, /tin\.lock has @alice\/strs 1\.0\.0, but tin\.toml now needs @alice\/strs 1\.1\.0/)
  const forged = await run(mkdtempSync(join(tmpdir(), 'tin-reg-app-')), ['add', '@alice/strs'], { TIN_REGISTRY_KEY: 'A'.repeat(43), TIN_HOME: mkdtempSync(join(tmpdir(), 'tin-reg-h2-')) })
  assert.equal(forged.status, 1)
  assert.match(forged.stderr, /signature does not verify/)
})

test('MVS across packages: the highest minimum anyone asks for', async () => {
  await publish('@alice/base', '1.0.0', { 'lib.tin': 'fn one(): int => 1\n' })
  await publish('@alice/base', '1.2.0', { 'lib.tin': 'fn one(): int => 1\nfn two(): int => 2\n' })
  await publish('@alice/mid', '1.0.0', { 'lib.tin': 'import "@alice/base"\nfn three(): int => base.one() + base.two()\n' }, '[dependencies]\n"@alice/base" = "^1.2"\n')
  const d = mkdtempSync(join(tmpdir(), 'tin-reg-app-'))
  writeFileSync(join(d, 'main.tin'), 'import "@alice/mid"\nimport "@alice/base"\n\nfn main() {\n  print(mid.three() + base.one())\n}\n')
  writeFileSync(join(d, 'tin.toml'), '[package]\nname = "app"\nversion = "0.1.0"\n\n[dependencies]\n"@alice/base" = "1.0.0"\n"@alice/mid" = "1"\n')
  const r = await run(d, ['install'])
  assert.equal(r.status, 0, r.stderr)
  assert.match(readFileSync(join(d, 'tin.lock'), 'utf8'), /name = "@alice\/base"[^[]*version = "1\.2\.0"/)
  assert.equal((await run(d, ['run', 'main.tin'])).stdout.trim(), '4')
})

test('tin publish: dry run, refusals with the fix, then a real publish; search, info, yank', async () => {
  const d = mkdtempSync(join(tmpdir(), 'tin-reg-pub-'))
  writeFileSync(join(d, 'tin.toml'), '[package]\nname = "@alice/greet"\nversion = "1.0.0"\ndescription = "Greetings."\nlicense = "MIT"\n')
  writeFileSync(join(d, 'lib.tin'), '/// Hello.\nfn hello(n: string): string => "hello " + n\nfn bye(n: string): string => "bye " + n\n')
  writeFileSync(join(d, 'notes.txt'), 'not packed')
  const env = { TIN_SESSION: TOKEN }
  const dry = await run(d, ['publish', '--dry-run'], env)
  assert.equal(dry.status, 0, dry.stderr)
  assert.match(dry.stdout, /@alice\/greet@1\.0\.0  2 files[\s\S]*can reach: nothing \(pure\)[\s\S]*targets:   run, wasi, native[\s\S]*dry run: nothing was uploaded/)
  assert.equal((await run(d, ['info', '@alice/greet'])).status, 1, 'nothing published yet')
  const noLogin = await run(d, ['publish'], { TIN_HOME: mkdtempSync(join(tmpdir(), 'tin-reg-h3-')) })
  assert.match(noLogin.stderr, /run tin login/)
  const pub = await run(d, ['publish'], env)
  assert.equal(pub.status, 0, pub.stderr)
  assert.match(pub.stdout, /published @alice\/greet@1\.0\.0[\s\S]*https:\/\/tin\.ad\/pkg\/@alice\/greet[\s\S]*tin add @alice\/greet/)
  // the same version again: refused locally, before upload
  assert.match((await run(d, ['publish'], env)).stderr, /already published, and published versions never change/)
  // a minor that removes a fn: refused locally with the version to use
  writeFileSync(join(d, 'tin.toml'), readFileSync(join(d, 'tin.toml'), 'utf8').replace('1.0.0', '1.1.0'))
  writeFileSync(join(d, 'lib.tin'), 'fn hello(n: string): string => "hello " + n\n')
  const semver = await run(d, ['publish'], env)
  assert.equal(semver.status, 1)
  assert.match(semver.stderr, /removed  lib\.tin#fn\.bye[\s\S]*publish it as 2\.0\.0/)
  // a compile error: refused locally with file:line
  writeFileSync(join(d, 'lib.tin'), 'fn hello(n: string): string => nope(n)\n')
  assert.match((await run(d, ['publish'], env)).stderr, /does not compile:\n  lib\.tin:1:32: unknown function 'nope'/)
  const s = await run(d, ['search', 'greet'])
  assert.match(s.stdout, /@alice\/greet 1\.0\.0  Greetings\./)
  const i = await run(d, ['info', '@alice/greet'])
  assert.match(i.stdout, /@alice\/greet 1\.0\.0  Greetings\.\n  can reach: nothing \(pure\)\n  targets:   run, wasi, native[\s\S]*by @alice, MIT[\s\S]*add it:    tin add @alice\/greet/)
  assert.equal((await run(d, ['yank', '@alice/greet@1.0.0', '--reason', 'typo'], env)).status, 0)
  assert.match((await run(d, ['info', '@alice/greet'])).stdout, /1\.0\.0  \(yanked\)/)
  assert.match((await run(d, ['yank', '@alice/greet@1.0.0', '--undo'], env)).stdout, /un-yanked/)
})

test('critic U1/U2: a server without a registry is named as such, and search does not crash', async () => {
  const none = createServer((_, res) => { res.writeHead(404, { 'content-type': 'application/json' }); res.end(JSON.stringify({ error: 'no route GET /pkg/v1/search' })) })
  await new Promise<void>((ok) => none.listen(0, '127.0.0.1', ok))
  const url = `http://127.0.0.1:${(none.address() as { port: number }).port}`
  const d = mkdtempSync(join(tmpdir(), 'tin-reg-none-'))
  const s = await run(d, ['search', 'tools'], { TIN_REGISTRY: url })
  assert.equal(s.status, 1)
  assert.match(s.stderr, /has no package registry/)
  const a = await run(d, ['add', '@tin/nope'], { TIN_REGISTRY: url })
  assert.match(a.stderr, /has no package registry/)
  none.close()
  assert.match((await run(d, ['add', '@alice/nope'])).stderr, /no package named @alice\/nope/)
})

test('critic B11: a tin.lock whose names are paths is refused, and nothing outside the project is touched', async () => {
  const d = app()
  assert.equal((await run(d, ['add', '@alice/strs'])).status, 0)
  const victim = mkdtempSync(join(tmpdir(), 'tin-victim-'))
  writeFileSync(join(victim, 'canary.txt'), 'alive')
  const good = readFileSync(join(d, 'tin.lock'), 'utf8')
  for (const name of ['../../../victim', '@alice/../../x']) {
    writeFileSync(join(d, 'tin.lock'), good.replace('name = "@alice/strs"', `name = ${JSON.stringify(name)}`))
    const r = await run(d, ['install'])
    assert.equal(r.status, 1)
    assert.match(r.stderr, /is not a package name; was the lock edited by hand/)
  }
  writeFileSync(join(d, 'tin.lock'), good.replace(/sha256 = "[0-9a-f]+"/, 'sha256 = "../x"'))
  assert.match((await run(d, ['install'])).stderr, /no valid sha256/)
  assert.equal(readFileSync(join(victim, 'canary.txt'), 'utf8'), 'alive')
})
