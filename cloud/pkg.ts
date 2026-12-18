// The tin.ad package registry: api.tin.ad/pkg/v1/*. Storage and the compiler checks come in through PkgDeps, so the
// Worker wires D1 + R2 (cloud/worker.ts) and the tests use memory.
//
// Rules the server enforces, whatever the client says:
// - a package is a deterministic ustar of source files (src/pkg-archive.ts); nothing in it runs, at publish or install
// - @scope/name publishes only from the account whose GitHub login is the scope (or a member of pkg_scopes);
//   an unscoped name belongs to the account that first published it; owners are gh:<id>, so a renamed login can't take one
// - a version is immutable: publishing it again is 409, even after a yank (a yank is a flag; the bytes never change)
// - caps, public API, targets and docs are computed here from the archive (deps.analyze), not taken from the client;
//   a minor/patch that removes or changes a public signature is refused with the list (src/pkg-semver.ts)
// - every version row is signed (Ed25519): name, version, sha256, publisher, time, repository, commit
// - a new name one edit away from a popular name of another owner is refused (typosquatting)

import { readPackageManifest, SCOPED, validName } from '../src/pkg-manifest.ts'
export { readPackageManifest, SCOPED, UNSCOPED, validName } from '../src/pkg-manifest.ts'
import { MAX_ARCHIVE_BYTES, packable, text, unpack, type ArchiveFile } from '../src/pkg-archive.ts'
import { analyzePackage } from '../src/pkg-analyze.ts'
import { compare, diffApi, mustVersion, parseRange, satisfies, semverProblem, showVersion, type Api } from '../src/pkg-semver.ts'

export interface PkgVersionRow {
  name: string
  version: string
  sha256: string
  size: number
  publisher: string
  publisherLogin: string
  publishedAt: number
  yankedAt: number | null
  yankReason: string | null
  description: string
  manifest: { description: string; license: string; repository: string; deps: Record<string, string> }
  caps: string[]
  api: Api
  targets: Record<string, true | string>
  readme: string
  docs: unknown
  provenance: { repository?: string; commit?: string }
  signature: string
}

export interface PkgStore {
  nameOwner(name: string): Promise<string | null>
  /** insert the name for owner; false when someone else got it first */
  claimName(name: string, owner: string, at: number): Promise<boolean>
  /** the accounts (gh:<id>) a scope belongs to; empty = unclaimed */
  scopeOwners(scope: string): Promise<string[]>
  addScopeOwner(scope: string, owner: string): Promise<void>
  /** scopes with the most downloads, for the scope look-alike guard */
  topScopes(limit: number): Promise<{ scope: string; owners: string[] }[]>
  versions(name: string): Promise<PkgVersionRow[]>
  version(name: string, version: string): Promise<PkgVersionRow | null>
  /** insert only; false when (name, version) exists */
  insertVersion(row: PkgVersionRow): Promise<boolean>
  setYank(name: string, version: string, at: number | null, reason: string | null): Promise<void>
  /** how many versions this owner published since `since` */
  publishedSince(owner: string, since: number): Promise<number>
  search(q: string, limit: number, offset: number): Promise<{ name: string; description: string; latest: string; downloads: number }[]>
  /** the most downloaded names (all names while the registry is small), for the typosquat guard */
  topNames(limit: number): Promise<{ name: string; owner: string }[]>
  countDownload(name: string, day: string): Promise<void>
  /** the console's Packages page: names this account owns or publishes in through a scope, with all-time downloads */
  namesOf(owner: string): Promise<{ name: string; downloads: number }[]>
  putBlob(sha: string, bytes: Uint8Array): Promise<void>
  getBlob(sha: string): Promise<Uint8Array | null>
}

/** What the compiler says about a package (cloud/pkg-analyze.ts in the Worker). */
export interface Analysis {
  caps: string[]
  api: Api
  targets: Record<string, true | string>
  docs: unknown
  /** compile errors: a package that does not check is refused */
  errors: string[]
}

export interface PkgDeps {
  /** a per-day counter (the platform's usage table): returns the new count. Absent = no attempt/download dedupe limits. */
  bump?: (key: string, day: string) => Promise<number>
  store: PkgStore
  /** default: registryAnalyze (src/pkg-analyze.ts over the files + their registry dependencies); tests pass a fake */
  analyze?: (files: ArchiveFile[], name: string, deps: Record<string, string>) => Promise<Analysis>
  /** Ed25519 private key (JWK) that signs versions; its public half is GET /pkg/v1/key */
  signKey: JsonWebKey
  publishPerHour?: number
  publishPerDay?: number
}

export interface PkgSession { owner: string; login: string }

const SHA = /^[0-9a-f]{64}$/
const HDR = { 'content-type': 'application/json; charset=utf-8', 'access-control-allow-origin': '*', 'x-content-type-options': 'nosniff' }

const json = (body: unknown, status = 200, extra: Record<string, string> = {}) => new Response(JSON.stringify(body, null, 2) + '\n', { status, headers: { ...HDR, 'cache-control': 'no-store', ...extra } })
const fail = (status: number, error: string, fix?: string) => json({ error, ...(fix ? { fix } : {}) }, status)


/** Scopes kept for the Tin project (members in pkg_scopes), and nobody's GitHub login by accident. */
export const RESERVED_SCOPES = ['tin', 'std', 'official', 'tinlang', 'tinpm', 'tinad', 'tin-lang', 'tin-ad', 'admin', 'registry']

/** Lowercase, drop - _ and fold look-alike characters: 1/i → l, 0 → o, 5 → s, rn → m. */
export const fold = (s: string): string => s.toLowerCase().replace(/[-_]/g, '').replace(/rn/g, 'm').replace(/[1i]/g, 'l').replace(/0/g, 'o').replace(/5/g, 's')

/** Optimal string alignment distance (one swap of neighbours counts as one edit), after fold(). */
export function squatDistance(a: string, b: string): number {
  const f = fold
  const x = f(a)
  const y = f(b)
  const d: number[][] = Array.from({ length: x.length + 1 }, (_, i) => Array.from({ length: y.length + 1 }, (_, j) => (i === 0 ? j : j === 0 ? i : 0)))
  for (let i = 1; i <= x.length; i++) {
    for (let j = 1; j <= y.length; j++) {
      d[i][j] = Math.min(d[i - 1][j] + 1, d[i][j - 1] + 1, d[i - 1][j - 1] + (x[i - 1] === y[j - 1] ? 0 : 1))
      if (i > 1 && j > 1 && x[i - 1] === y[j - 2] && x[i - 2] === y[j - 1]) d[i][j] = Math.min(d[i][j], d[i - 2][j - 2] + 1)
    }
  }
  return d[x.length][y.length]
}

/** A short hash of the client IP: the counter keys never hold the address itself. */
async function ipKey(ip: string): Promise<string> {
  return hex(await crypto.subtle.digest('SHA-256', new TextEncoder().encode('tinpm-ip:' + ip))).slice(0, 16)
}

const hex = (b: ArrayBuffer) => [...new Uint8Array(b)].map((x) => x.toString(16).padStart(2, '0')).join('')
const b64u = (b: ArrayBuffer) => btoa(String.fromCharCode(...new Uint8Array(b))).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '')

/** The exact bytes a version's signature covers. */
export function signedText(r: Pick<PkgVersionRow, 'name' | 'version' | 'sha256' | 'publisher' | 'publisherLogin' | 'publishedAt' | 'provenance' | 'caps' | 'targets'>): string {
  // caps and targets are signed too: a CLI that cannot check a package itself trusts only signed caps
  return ['tinpm-v1', r.name, r.version, r.sha256, r.publisher, r.publisherLogin, String(r.publishedAt), r.provenance.repository ?? '', r.provenance.commit ?? '', JSON.stringify(r.caps), JSON.stringify(r.targets)].join('\n')
}

export function publicKey(jwk: JsonWebKey): JsonWebKey {
  return { kty: jwk.kty, crv: jwk.crv, x: jwk.x }
}

async function sign(jwk: JsonWebKey, msg: string): Promise<string> {
  // only the key material: workerd refuses a JWK whose alg is "Ed25519" (it wants "EdDSA"), Node takes either
  const key = await crypto.subtle.importKey('jwk', { kty: jwk.kty, crv: jwk.crv, x: jwk.x, d: jwk.d }, { name: 'Ed25519' }, false, ['sign'])
  return b64u(await crypto.subtle.sign({ name: 'Ed25519' }, key, new TextEncoder().encode(msg)))
}

async function readBody(req: Request, max: number): Promise<Uint8Array | 'too big'> {
  const len = Number(req.headers.get('content-length') ?? '0')
  if (len > max) return 'too big'
  if (!req.body) return new Uint8Array(0)
  const reader = req.body.getReader()
  const parts: Uint8Array[] = []
  let n = 0
  for (;;) {
    const { done, value } = await reader.read()
    if (done) break
    n += value.length
    if (n > max) {
      await reader.cancel()
      return 'too big'
    }
    parts.push(value)
  }
  const out = new Uint8Array(n)
  let at = 0
  for (const p of parts) {
    out.set(p, at)
    at += p.length
  }
  return out
}

/** The archive limit plus tar headers (512 per file) and the end blocks. */
const MAX_UPLOAD = MAX_ARCHIVE_BYTES + 2002 * 1024

function versionView(r: PkgVersionRow, full: boolean) {
  const base = { version: r.version, sha256: r.sha256, size: r.size, caps: r.caps, targets: r.targets, deps: r.manifest.deps, yanked: r.yankedAt !== null, ...(r.yankedAt !== null ? { yankReason: r.yankReason ?? '' } : {}), publishedAt: new Date(r.publishedAt).toISOString(), publisher: r.publisherLogin, signature: r.signature, signed: signedText(r) }
  if (!full) return base
  return { ...base, name: r.name, description: r.description, license: r.manifest.license, repository: r.manifest.repository, api: r.api, docs: r.docs, readme: r.readme, provenance: r.provenance }
}

/** Highest version that is not yanked and not a pre-release (else the highest of any), or null. */
export function latestOf(rows: PkgVersionRow[]): PkgVersionRow | null {
  const sorted = [...rows].sort((a, b) => compare(mustVersion(b.version), mustVersion(a.version)))
  return sorted.find((r) => r.yankedAt === null && !mustVersion(r.version).pre) ?? sorted.find((r) => r.yankedAt === null) ?? sorted[0] ?? null
}

/** Who may publish or yank `name`: its owner; for a new name, the scope's account. '' = allowed. */
//
// Scopes: the first publish in @login claims that scope for the account id (gh:<id>), so a GitHub rename freezes it:
// the old @login stays with the same account, the new login is a new scope, and whoever registers the old login later
// can't publish in it. Reserved scopes (and look-alikes of them) need a pkg_scopes row.
async function mayWrite(p: PkgDeps, name: string, s: PkgSession): Promise<string> {
  const owner = await p.store.nameOwner(name)
  if (owner) return owner === s.owner ? '' : `${name} belongs to another account`
  const m = SCOPED.exec(name)
  if (!m) return ''
  const scope = m[1]
  const me = s.login.toLowerCase()
  const owners = await p.store.scopeOwners(scope)
  if (owners.length) return owners.includes(s.owner) ? '' : `@${scope} belongs to another account; publish as @${me}/${m[2]}`
  if (RESERVED_SCOPES.includes(scope)) return `@${scope} is reserved for the Tin project; publish as @${me}/${m[2]}`
  if (scope !== me) return `@${scope} is not your scope (you are @${me}); publish as @${me}/${m[2]}`
  // look-alikes of short reserved scopes (t1n, tln); one edit away from the longer ones (offical, tinlnag)
  // a short reserved scope: look-alikes (t1n, tln) and one letter more or less (tinn, tn), not other words (tim, ten)
  const near = RESERVED_SCOPES.find((r) => fold(r).length <= 3 ? squatDistance(r, scope) === 0 || (squatDistance(r, scope) === 1 && fold(r).length !== fold(scope).length) : squatDistance(r, scope) <= 1)
  if (near) return `@${scope} looks too much like the reserved scope @${near}; people would mistake one for the other. Publish without a scope, or ask on github.com/cagataycali/tin to release it`
  if (scope.length >= 4) {
    for (const t of await p.store.topScopes(50)) {
      if (t.scope !== scope && !t.owners.includes(s.owner) && squatDistance(t.scope, scope) <= 1) return `@${scope} looks too much like @${t.scope}, a popular scope of another account; publish without a scope instead`
    }
  }
  return ''
}

export async function pkgApi(req: Request, path: string, url: URL, p: PkgDeps | undefined, session: PkgSession | null, now: number, waitUntil: (x: Promise<unknown>) => void = () => {}, ip = '0.0.0.0'): Promise<Response> {
  if (!p) return fail(503, 'the package registry is not configured on this server')
  const sub = path.slice('/pkg/v1'.length) || '/'
  if (req.method === 'GET' && sub === '/') return json({ registry: 'tin.ad', search: 'GET /pkg/v1/search?q=', package: 'GET /pkg/v1/p/<name>', version: 'GET /pkg/v1/p/<name>/<version>', blob: 'GET /pkg/v1/blob/<sha256>', publish: 'POST /pkg/v1/publish (tin publish)', yank: 'POST /pkg/v1/p/<name>/<version>/yank', key: 'GET /pkg/v1/key' })
  if (req.method === 'GET' && sub === '/key') return json({ alg: 'Ed25519', key: publicKey(p.signKey), signs: 'tinpm-v1\\nname\\nversion\\nsha256\\npublisher\\nlogin\\npublishedAt\\nrepository\\ncommit\\ncaps (JSON)\\ntargets (JSON)' }, 200, { 'cache-control': 'public, max-age=3600' })
  if (req.method === 'GET' && sub === '/search') {
    const q = (url.searchParams.get('q') ?? '').trim().toLowerCase().slice(0, 100)
    const page = Math.max(0, Math.min(50, Number(url.searchParams.get('page') ?? '0') | 0))
    return json({ q, page, results: await p.store.search(q, 20, page * 20) }, 200, { 'cache-control': 'public, max-age=30' })
  }
  let m = /^\/blob\/([^/]+)$/.exec(sub)
  if (m && req.method === 'GET') {
    if (!SHA.test(m[1])) return fail(400, 'a blob is named by its sha256: 64 lowercase hex characters')
    const b = await p.store.getBlob(m[1])
    if (!b) return fail(404, `no package archive with sha256 ${m[1]}`)
    // a download counts for a name only when the blob is one of its versions, once per client IP per name per day
    // (counts rank search and the typosquat list, so they must not be cheap to inflate; they stay approximate)
    const name = url.searchParams.get('for')
    if (name && validName(name)) {
      const day = new Date(now).toISOString().slice(0, 10)
      waitUntil((async () => {
        if (!(await p.store.versions(name)).some((r) => r.sha256 === m![1])) return
        if (p.bump && (await p.bump(`pkgdl:${name}:${await ipKey(ip)}`, day)) > 1) return
        await p.store.countDownload(name, day)
      })())
    }
    return new Response(b, { headers: { 'content-type': 'application/x-tar', 'cache-control': 'public, max-age=31536000, immutable', 'access-control-allow-origin': '*', 'x-content-type-options': 'nosniff' } })
  }
  if (sub === '/publish') {
    if (req.method !== 'POST') return fail(405, 'publish is POST /pkg/v1/publish with the package archive as the body (tin publish does it)')
    if (!session) return fail(401, 'publishing needs a tin.ad session', 'run `tin login`, then `tin publish`')
    // every attempt counts, failed ones too (each runs the compiler): per account and per IP, per hour
    if (p.bump) {
      const hour = new Date(now).toISOString().slice(0, 13)
      const [a, b] = [await p.bump(`pkgpub:${session.owner}`, hour), await p.bump(`pkgpubip:${await ipKey(ip)}`, hour)]
      if (a > 60 || b > 120) return fail(429, `too many publish attempts this hour (${Math.max(a, b)})`, 'fix the errors with tin publish --dry-run, which checks locally, then try again next hour')
    }
    return publish(req, p, session, now)
  }
  let plain = sub
  try { plain = decodeURIComponent(sub) } catch { return fail(400, 'bad percent-encoding in the path') }
  m = /^\/p\/((?:@[^/]+\/)?[^/@]+)(?:\/([^/]+))?(\/yank)?$/.exec(plain)
  if (!m) return fail(404, `no registry route ${req.method} ${path}`)
  const [, name, ver, yank] = m
  if (!validName(name)) return fail(400, `${JSON.stringify(name)} is not a package name (@scope/name or name)`)
  if (yank) {
    if (req.method !== 'POST') return fail(405, 'yank is POST')
    if (!session) return fail(401, 'yanking needs a tin.ad session', 'run `tin login`')
    const why = await mayWrite(p, name, session)
    const row = await p.store.version(name, ver)
    // the same 404 for "no such version" and "not yours", so names and versions are not probed this way
    if (why || !row) return fail(404, `no version ${name}@${ver} that @${session.login} can yank`, why ? 'only the package owner can yank' : undefined)
    let body: { undo?: boolean; reason?: string } = {}
    try { body = (await req.json()) ?? {} } catch { /* no body = yank */ }
    const undo = body.undo === true
    await p.store.setYank(name, ver, undo ? null : now, undo ? null : String(body.reason ?? '').slice(0, 300))
    return json({ name, version: ver, yanked: !undo, note: undo ? 'available again for new installs' : 'new installs will not pick it; projects that already locked it keep working' })
  }
  if (req.method !== 'GET') return fail(405, `${req.method} is not allowed here`)
  const rows = await p.store.versions(name)
  if (!rows.length) return fail(404, `no package named ${name}`, 'tin search <words> finds packages')
  if (ver) {
    const row = rows.find((r) => r.version === ver)
    if (!row) return fail(404, `${name} has no version ${ver}`, `published: ${rows.map((r) => r.version).join(', ')}`)
    return json(versionView(row, true), 200, { 'cache-control': 'public, max-age=60' })
  }
  const latest = latestOf(rows)!
  return json({ name, owner: latest.publisherLogin, description: latest.description, latest: latest.version, versions: rows.sort((a, b) => compare(mustVersion(b.version), mustVersion(a.version))).map((r) => versionView(r, false)) }, 200, { 'cache-control': 'public, max-age=30' })
}

async function publish(req: Request, p: PkgDeps, s: PkgSession, now: number): Promise<Response> {
  const hour = await p.store.publishedSince(s.owner, now - 3600_000)
  const day = await p.store.publishedSince(s.owner, now - 86400_000)
  if (hour >= (p.publishPerHour ?? 20) || day >= (p.publishPerDay ?? 100)) return fail(429, `@${s.login} published ${hour} versions in the last hour and ${day} today; the limit is ${p.publishPerHour ?? 20} an hour and ${p.publishPerDay ?? 100} a day`, 'try again later')
  const body = await readBody(req, MAX_UPLOAD)
  if (body === 'too big') return fail(413, `a package is at most ${MAX_ARCHIVE_BYTES / 1024 / 1024} MB`, 'leave large data out of include = [...] and fetch it at run time')
  let files: ArchiveFile[]
  let man: ReturnType<typeof readPackageManifest>
  try {
    files = unpack(body)
    man = readPackageManifest(files)
  } catch (e) {
    return fail(400, (e as Error).message)
  }
  const stray = files.filter((f) => !packable(f.path, man.include)).map((f) => f.path)
  if (stray.length) return fail(400, `these files are not source and not in [package] include: ${stray.slice(0, 10).join(', ')}${stray.length > 10 ? ', …' : ''}`, 'add them to include = [...] in tin.toml, or leave them out')
  if (!files.some((f) => f.path.endsWith('.tin'))) return fail(400, 'a package needs at least one .tin file')
  const { name, version } = man
  const why = await mayWrite(p, name, s)
  if (why) return fail(403, why)
  const owner = await p.store.nameOwner(name)
  if (!owner) {
    // typosquat guard: a new name one edit from a popular name of someone else
    if (SCOPED.test(name) || name.length >= 4) {
      for (const top of await p.store.topNames(500)) {
        if (top.owner !== s.owner && top.name !== name && squatDistance(top.name, name) <= 1) return fail(403, `${name} is too close to ${top.name}, which another account publishes`, 'pick a more distinct name (people mistype names; this keeps them from installing the wrong package)')
      }
    }
  }
  const rows = owner ? await p.store.versions(name) : []
  if (rows.some((r) => r.version === version)) return fail(409, `${name}@${version} is already published, and published versions never change`, 'bump the version in tin.toml (tin publish suggests the right one)')
  let a: Analysis
  try {
    a = await (p.analyze ?? ((f, n, d) => registryAnalyze(p.store, f, n, d)))(files, name, man.deps)
  } catch (e) {
    return fail(422, `the package could not be checked: ${(e as Error).message}`)
  }
  if (a.errors.length) return fail(422, `the package does not compile:\n${a.errors.slice(0, 20).join('\n')}`, 'tin check each file, then tin publish again')
  const v = mustVersion(version)
  const below = rows.filter((r) => compare(mustVersion(r.version), v) < 0).sort((x, y) => compare(mustVersion(y.version), mustVersion(x.version)))[0]
  if (below) {
    const problem = semverProblem(mustVersion(below.version), v, diffApi(below.api, a.api), rows.map((r) => r.version))
    if (problem) return json({ error: problem, previous: below.version, diff: diffApi(below.api, a.api) }, 422)
  }
  // published out of order (1.4.0 after 1.5.0): the step up to the next version must be legal too
  const above = rows.filter((r) => compare(mustVersion(r.version), v) > 0).sort((x, y) => compare(mustVersion(x.version), mustVersion(y.version)))[0]
  if (above) {
    const up = diffApi(a.api, above.api)
    const problem = semverProblem(v, mustVersion(above.version), up)
    if (problem) return json({ error: `${above.version} is already published, and going from ${showVersion(v)} up to it would break users:\n${problem.split('\n').slice(1, -1).join('\n')}\nmatch ${above.version}'s API, or publish this as a patch of an older line`, next: above.version, diff: up }, 422)
  }
  let provenance: PkgVersionRow['provenance'] = {}
  try {
    const raw = JSON.parse(req.headers.get('x-tin-provenance') ?? '{}')
    if (typeof raw.repository === 'string' && /^https:\/\/[^\s]{1,300}$/.test(raw.repository)) provenance.repository = raw.repository
    if (typeof raw.commit === 'string' && /^[0-9a-f]{40}$/.test(raw.commit)) provenance.commit = raw.commit
  } catch { provenance = {} }
  const sha256 = hex(await crypto.subtle.digest('SHA-256', body))
  const readme = files.find((f) => /^README(\.md)?$/i.test(f.path))
  const row: PkgVersionRow = {
    name, version: showVersion(v), sha256, size: body.length, publisher: s.owner, publisherLogin: s.login, publishedAt: now, yankedAt: null, yankReason: null,
    description: man.description, manifest: { description: man.description, license: man.license, repository: man.repository, deps: man.deps },
    caps: a.caps, api: a.api, targets: a.targets, readme: readme ? text(readme).slice(0, 64 * 1024) : '', docs: a.docs, provenance, signature: '',
  }
  row.signature = await sign(p.signKey, signedText(row))
  if (!owner && !(await p.store.claimName(name, s.owner, now))) return fail(409, `${name} was just taken by another account`)
  const scoped = SCOPED.exec(name)
  if (scoped && !(await p.store.scopeOwners(scoped[1])).length) await p.store.addScopeOwner(scoped[1], s.owner)
  await p.store.putBlob(sha256, body)
  if (!(await p.store.insertVersion(row))) return fail(409, `${name}@${version} is already published, and published versions never change`)
  return json({ published: `${name}@${row.version}`, sha256, size: row.size, caps: row.caps, targets: row.targets, page: `https://tin.ad/pkg/${name}`, ...(below ? { previous: below.version } : {}) }, 201)
}

/**
 * The compiler's view of an upload. Dependencies are the registry's own bytes: for each range the lowest matching
 * version that is not yanked (what minimal version selection starts from), and theirs in turn, at most 50 packages.
 */
export async function registryAnalyze(store: PkgStore, files: ArchiveFile[], name: string, deps: Record<string, string>): Promise<Analysis> {
  const src = (fs: ArchiveFile[]) => Object.fromEntries(fs.filter((f) => f.path.endsWith('.tin')).map((f) => [f.path, text(f)]))
  const loaded: Record<string, Record<string, string>> = {}
  const queue = Object.entries(deps)
  while (queue.length) {
    const [dep, range] = queue.shift()!
    if (loaded[dep]) continue
    if (Object.keys(loaded).length >= 50) return { caps: [], api: {}, targets: {}, docs: [], errors: ['more than 50 packages in the dependency graph'] }
    const r = parseRange(range)
    const row = (await store.versions(dep)).filter((x) => x.yankedAt === null && satisfies(mustVersion(x.version), r)).sort((a, b) => compare(mustVersion(a.version), mustVersion(b.version)))[0]
    if (!row) return { caps: [], api: {}, targets: {}, docs: [], errors: [`dependency ${dep} = "${range}": no published version matches`] }
    const blob = await store.getBlob(row.sha256)
    if (!blob) return { caps: [], api: {}, targets: {}, docs: [], errors: [`dependency ${dep}@${row.version}: its archive is missing`] }
    loaded[dep] = src(unpack(blob))
    queue.push(...Object.entries(row.manifest.deps))
  }
  const a = analyzePackage(src(files), name, loaded)
  return { caps: a.caps, api: a.api, targets: a.targets, docs: a.docs, errors: a.errors }
}

/** In-memory store (tests, `tin` dev server). */
export type MemoryPkgStore = PkgStore & { blobs: Map<string, Uint8Array>; downloads: Map<string, number>; addScope(scope: string, owner: string): void }

export function memoryPkgStore(): MemoryPkgStore {
  const names = new Map<string, { owner: string; at: number }>()
  const scopes = new Map<string, string[]>()
  const rows = new Map<string, PkgVersionRow>()
  const blobs = new Map<string, Uint8Array>()
  const downloads = new Map<string, number>()
  const all = (n: string) => [...rows.values()].filter((r) => r.name === n)
  const dl = (n: string) => [...downloads].filter(([k]) => k.startsWith(n + '\0')).reduce((x, [, c]) => x + c, 0)
  return {
    blobs, downloads,
    async nameOwner(n) { return names.get(n)?.owner ?? null },
    async claimName(n, owner, at) { if (names.has(n)) return names.get(n)!.owner === owner; names.set(n, { owner, at }); return true },
    async scopeOwners(scope) { return [...(scopes.get(scope) ?? [])] },
    async addScopeOwner(scope, owner) { scopes.set(scope, [...new Set([...(scopes.get(scope) ?? []), owner])]) },
    async topScopes(limit) {
      return [...scopes].map(([scope, owners]) => ({ scope, owners, d: [...names.keys()].filter((n) => n.startsWith(`@${scope}/`)).reduce((x, n) => x + dl(n), 0) }))
        .sort((a, b) => b.d - a.d).slice(0, limit).map(({ scope, owners }) => ({ scope, owners }))
    },
    async versions(n) { return all(n).map((r) => structuredClone(r)) },
    async version(n, v) { const r = rows.get(`${n}@${v}`); return r ? structuredClone(r) : null },
    async insertVersion(r) { if (rows.has(`${r.name}@${r.version}`)) return false; rows.set(`${r.name}@${r.version}`, structuredClone(r)); return true },
    async setYank(n, v, at, reason) { const r = rows.get(`${n}@${v}`); if (r) Object.assign(r, { yankedAt: at, yankReason: reason }) },
    async publishedSince(owner, since) { return [...rows.values()].filter((r) => r.publisher === owner && r.publishedAt > since).length },
    async search(q, limit, offset) {
      return [...names.keys()].filter((n) => !q || n.includes(q) || (latestOf(all(n))?.description ?? '').toLowerCase().includes(q))
        .map((n) => ({ name: n, description: latestOf(all(n))!.description, latest: latestOf(all(n))!.version, downloads: dl(n) }))
        .sort((a, b) => b.downloads - a.downloads || (a.name < b.name ? -1 : 1)).slice(offset, offset + limit)
    },
    async topNames(limit) { return [...names].map(([name, x]) => ({ name, owner: x.owner, d: dl(name) })).sort((a, b) => b.d - a.d).slice(0, limit).map(({ name, owner }) => ({ name, owner })) },
    async namesOf(owner) {
      const mine = (n: string) => names.get(n)?.owner === owner || [...scopes].some(([sc, os]) => os.includes(owner) && n.startsWith(`@${sc}/`))
      return [...names.keys()].filter(mine).sort().map((name) => ({ name, downloads: dl(name) }))
    },
    async countDownload(n, day) { downloads.set(`${n}\0${day}`, (downloads.get(`${n}\0${day}`) ?? 0) + 1) },
    async putBlob(sha, b) { if (!blobs.has(sha)) blobs.set(sha, b.slice()) },
    async getBlob(sha) { return blobs.get(sha) ?? null },
    addScope(scope: string, owner: string) { scopes.set(scope, [...(scopes.get(scope) ?? []), owner]) },
  }
}

