// tin publish / yank / search / info: the CLI side of the tin.ad registry (Node only; tinc names these as tin-only).
//
// `tin publish` checks everything the registry will check, here and first: the manifest, the files, a compile of the
// package with its installed dependencies, the public-API diff against the version below, so a refusal arrives with
// the fix before anything is uploaded. --dry-run stops after that and prints what would be published.

import { execFileSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import { existsSync, readdirSync, readFileSync, statSync } from 'node:fs'
import { join, relative } from 'node:path'
import { pack, packable, MAX_ARCHIVE_BYTES, type ArchiveFile } from './pkg-archive.ts'
import { readPackageManifest } from './pkg-manifest.ts'
import { analyzePackage } from './pkg-analyze.ts'
import { compare, diffApi, mustVersion, semverProblem } from './pkg-semver.ts'
import { packageInfo, registryUrl, RegistryError, tinHome } from './pkg-registry.ts'
import { readLock } from './pkg.ts'
import { capNames } from './caps.ts'

export interface Out { log: (s: string) => void; err: (s: string) => void }

/** The tin.ad session for this registry: TIN_SESSION, or the one `tin login` saved. */
function session(): string | undefined {
  if (process.env.TIN_SESSION) return process.env.TIN_SESSION
  try {
    const s = JSON.parse(readFileSync(join(tinHome(), 'session.json'), 'utf8'))
    return s.api?.replace(/\/+$/, '') === registryUrl() ? s.session : undefined
  } catch {
    return undefined
  }
}

/** The project's packable files, sorted (what the archive will hold). */
export function packageFiles(root: string, include: string[]): ArchiveFile[] {
  const out: ArchiveFile[] = []
  const walk = (dir: string) => {
    for (const n of readdirSync(dir).sort()) {
      if (n.startsWith('.') || n === 'node_modules' || n === 'doc') continue
      const p = join(dir, n)
      const rel = relative(root, p).split('\\').join('/')
      if (statSync(p).isDirectory()) walk(p)
      else if (packable(rel, include)) out.push({ path: rel, data: new Uint8Array(readFileSync(p)) })
    }
  }
  walk(root)
  return out
}

function provenance(root: string): { repository?: string; commit?: string } {
  try {
    const git = (...a: string[]) => execFileSync('git', a, { cwd: root, encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] }).trim()
    if (git('status', '--porcelain', '--', '.')) return {} // uncommitted changes: the commit would not describe these files
    let url = git('config', '--get', 'remote.origin.url')
    url = url.replace(/^git@github\.com:/, 'https://github.com/').replace(/\.git$/, '')
    return { ...(/^https:\/\//.test(url) ? { repository: url } : {}), commit: git('rev-parse', 'HEAD') }
  } catch {
    return {}
  }
}

const sources = (files: ArchiveFile[]) => Object.fromEntries(files.filter((f) => f.path.endsWith('.tin')).map((f) => [f.path, new TextDecoder().decode(f.data)]))

/** The installed registry dependencies' sources (tin install puts them in .tin/pkgs). */
function installedDeps(root: string): Record<string, Record<string, string>> {
  const out: Record<string, Record<string, string>> = {}
  for (const l of readLock(root) ?? []) {
    if (!l.source.startsWith('registry+')) continue
    const dir = join(root, '.tin', 'pkgs', l.name)
    if (existsSync(dir)) out[l.name] = sources(packageFiles(dir, []))
  }
  return out
}

export async function publish(root: string, o: { dryRun: boolean }, out: Out): Promise<number> {
  let man: ReturnType<typeof readPackageManifest>
  let files: ArchiveFile[]
  try {
    const toml = readFileSync(join(root, 'tin.toml'))
    man = readPackageManifest([{ path: 'tin.toml', data: new Uint8Array(toml) }])
    files = packageFiles(root, man.include)
  } catch (e) {
    out.err(`tin publish: ${(e as Error).message}`)
    return 1
  }
  const size = files.reduce((n, f) => n + f.data.length, 0)
  if (size > MAX_ARCHIVE_BYTES) {
    out.err(`tin publish: the package is ${(size / 1024 / 1024).toFixed(1)} MB of files; the limit is 10 MB. Leave large data out of include = [...]`)
    return 1
  }
  const missing = Object.keys(man.deps).filter((d) => !(readLock(root) ?? []).some((l) => l.name === d && l.source.startsWith('registry+')))
  if (missing.length) {
    out.err(`tin publish: ${missing.join(', ')} ${missing.length > 1 ? 'are' : 'is'} in [dependencies] but not installed; run tin install first (the package is checked against them)`)
    return 1
  }
  const a = analyzePackage(sources(files), man.name, installedDeps(root))
  if (a.errors.length) {
    out.err(`tin publish: ${man.name} does not compile:\n${a.errors.map((e) => '  ' + e).join('\n')}`)
    return 1
  }
  let info: Awaited<ReturnType<typeof packageInfo>> | undefined
  try {
    info = await packageInfo(man.name)
  } catch (e) {
    if (!(e instanceof RegistryError) || !/no package named/.test((e as Error).message)) {
      out.err(`tin publish: ${(e as Error).message}`)
      return 1
    }
  }
  const v = mustVersion(man.version)
  if (info?.versions.some((x) => x.version === man.version)) {
    out.err(`tin publish: ${man.name}@${man.version} is already published, and published versions never change; bump version in tin.toml`)
    return 1
  }
  const below = info?.versions.map((x) => x.version).filter((x) => compare(mustVersion(x), v) < 0).sort((x, y) => compare(mustVersion(y), mustVersion(x)))[0]
  if (below) {
    const r = await fetch(`${registryUrl()}/pkg/v1/p/${man.name.split('/').map(encodeURIComponent).join('/')}/${below}`)
    const prev = r.ok ? ((await r.json()) as { api: Record<string, string> }) : undefined
    const problem = prev ? semverProblem(mustVersion(below), v, diffApi(prev.api, a.api), info!.versions.map((x) => x.version)) : ''
    if (problem) {
      out.err(`tin publish: ${problem}`)
      return 1
    }
  }
  const tar = pack(files)
  const sha = createHash('sha256').update(tar).digest('hex')
  const chips = Object.entries(a.targets).map(([t, ok]) => (ok === true ? t : `${t} (${ok})`)).join(', ')
  out.log(`${man.name}@${man.version}  ${files.length} file${files.length === 1 ? '' : 's'}, ${(tar.length / 1024).toFixed(1)} KB, sha256 ${sha.slice(0, 12)}…`)
  out.log(`  can reach: ${a.caps.join(', ') || 'nothing (pure)'}`)
  out.log(`  targets:   ${chips}`)
  out.log(`  public:    ${Object.keys(a.api).length} item${Object.keys(a.api).length === 1 ? '' : 's'}${below ? ` (checked against ${below})` : ''}`)
  if (o.dryRun) {
    out.log(`dry run: nothing was uploaded. Publish with: tin publish`)
    return 0
  }
  const token = session()
  if (!token) {
    out.err(`tin publish: publishing needs a tin.ad account; run tin login, then tin publish`)
    return 1
  }
  const prov = provenance(root)
  const r = await fetch(`${registryUrl()}/pkg/v1/publish`, { method: 'POST', body: tar, headers: { authorization: `Bearer ${token}`, 'content-type': 'application/x-tar', 'x-tin-provenance': JSON.stringify(prov) } })
  const body = (await r.json().catch(() => ({}))) as { error?: string; fix?: string; page?: string }
  if (!r.ok) {
    out.err(`tin publish: ${body.error ?? `the registry answered ${r.status}`}${body.fix ? `\n  ${body.fix}` : ''}`)
    return 1
  }
  out.log(`published ${man.name}@${man.version}${prov.commit ? ` (commit ${prov.commit.slice(0, 12)})` : ''}`)
  out.log(`  ${body.page}`)
  out.log(`  others add it with: tin add ${man.name}`)
  return 0
}

export async function yank(spec: string, o: { undo: boolean; reason?: string }, out: Out): Promise<number> {
  const at = spec.lastIndexOf('@')
  if (at <= 0) {
    out.err('tin yank: which version?  e.g.  tin yank @you/pkg@1.2.3')
    return 2
  }
  const [name, version] = [spec.slice(0, at), spec.slice(at + 1)]
  const token = session()
  if (!token) {
    out.err('tin yank: needs a tin.ad session; run tin login')
    return 1
  }
  const r = await fetch(`${registryUrl()}/pkg/v1/p/${name.split('/').map(encodeURIComponent).join('/')}/${encodeURIComponent(version)}/yank`, { method: 'POST', headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json' }, body: JSON.stringify({ undo: o.undo, reason: o.reason }) })
  const body = (await r.json().catch(() => ({}))) as { error?: string; fix?: string; note?: string }
  if (!r.ok) {
    out.err(`tin yank: ${body.error ?? r.status}${body.fix ? `\n  ${body.fix}` : ''}`)
    return 1
  }
  out.log(`${o.undo ? 'un-yanked' : 'yanked'} ${name}@${version}: ${body.note}`)
  return 0
}

export async function search(words: string[], out: Out): Promise<number> {
  const r = await fetch(`${registryUrl()}/pkg/v1/search?q=${encodeURIComponent(words.join(' '))}`).catch((e) => {
    out.err(`tin search: cannot reach ${registryUrl()} (${(e as Error).message})`)
    return undefined
  })
  if (!r) return 1
  const body = (await r.json().catch(() => ({}))) as { results?: { name: string; latest: string; description: string; downloads: number }[]; error?: string; fix?: string }
  if (!r.ok || !Array.isArray(body.results)) {
    out.err(`tin search: ${r.status === 404 && !body.results ? `${registryUrl()} has no package registry (it answered 404 for /pkg/v1/search)` : body.error ?? `the registry answered ${r.status}`}${body.fix ? `\n  ${body.fix}` : ''}`)
    return 1
  }
  const results = body.results
  if (!results.length) {
    out.log(`no packages match "${words.join(' ')}"`)
    return 0
  }
  const w = Math.max(...results.map((x) => `${x.name} ${x.latest}`.length))
  for (const x of results) out.log(`${`${x.name} ${x.latest}`.padEnd(w)}  ${x.description}`)
  return 0
}

export async function info(spec: string, out: Out): Promise<number> {
  const at = spec.lastIndexOf('@')
  const [name, want] = at > 0 ? [spec.slice(0, at), spec.slice(at + 1)] : [spec, '']
  let p: Awaited<ReturnType<typeof packageInfo>>
  try {
    p = await packageInfo(name)
  } catch (e) {
    out.err(`tin info: ${(e as Error).message}`)
    return 1
  }
  const v = p.versions.find((x) => x.version === (want || p.latest))
  if (!v) {
    out.err(`tin info: ${name} has no version ${want}; published: ${p.versions.map((x) => x.version).join(', ')}`)
    return 1
  }
  const fr = await fetch(`${registryUrl()}/pkg/v1/p/${name.split('/').map(encodeURIComponent).join('/')}/${v.version}`).catch(() => undefined)
  const full = (fr?.ok ? await fr.json().catch(() => ({})) : {}) as { targets?: Record<string, true | string>; license?: string; repository?: string; provenance?: { commit?: string } }
  out.log(`${name} ${v.version}${v.yanked ? '  (yanked)' : ''}  ${p.description}`)
  out.log(`  can reach: ${capNames(v.caps).join(', ') || 'nothing (pure)'}`)
  out.log(`  targets:   ${Object.entries(full.targets ?? {}).map(([t, ok]) => (ok === true ? t : `${t} (${ok})`)).join(', ')}`)
  if (Object.keys(v.deps).length) out.log(`  needs:     ${Object.entries(v.deps).map(([d, r]) => `${d} ${r}`).join(', ')}`)
  out.log(`  published: by @${v.publisher}${full.repository ? `, ${full.repository}` : ''}${full.provenance?.commit ? ` @ ${full.provenance.commit.slice(0, 12)}` : ''}${full.license ? `, ${full.license}` : ''}`)
  out.log(`  versions:  ${p.versions.map((x) => x.version + (x.yanked ? ' (yanked)' : '')).join(', ')}`)
  out.log(`  add it:    tin add ${name}`)
  return 0
}
