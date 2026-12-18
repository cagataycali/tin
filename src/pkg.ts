// Packages: `tin.toml` lists a project's dependencies, `tin add` fetches one, `tin.lock` pins
// exactly what was fetched, and `import "geometry/vec"` uses it.
//
// A dependency is a registry package (`"@tin/tools" = "^0.3"`, from tin.ad: src/pkg-registry.ts), a git repository
// (any URL git can clone, including a local path or file://) or a folder on disk. Registry versions are picked by
// minimal version selection (src/pkg-semver.ts); git and path dependencies are taken as they are.
// Each name has one source and one version or commit for the whole program, transitive dependencies
// included; two packages asking for the same name from different places is an error, not a
// guess. Git packages are cloned into `.tin/pkgs/<name>` next to tin.toml; commit tin.toml
// and tin.lock, not `.tin/`.

import { execFileSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import { existsSync, mkdirSync, readdirSync, readFileSync, renameSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { basename, dirname, join, relative, resolve } from 'node:path'
import { parseRange, select, type Requirement } from './pkg-semver.ts'
import { analyzePackage } from './pkg-analyze.ts'
import { capNames } from './caps.ts'

export { parseToml, type Toml, type TomlValue } from './toml.ts'
import { parseToml, type Toml } from './toml.ts'

const q = (s: string) => JSON.stringify(s)

// ── manifest and lock ─────────────────────────────────────────────────────
export interface Dependency {
  name: string
  /** a registry range: "^1.2", "1.2.3", "~1.2", "=1.2.3" */
  registry?: string
  git?: string
  /** A branch, tag or commit for git; the default branch when absent. */
  rev?: string
  path?: string
}

export interface Manifest {
  name: string
  version: string
  dependencies: Dependency[]
}

export interface Locked {
  name: string
  /** `git+<url>` or `path+<path relative to the project>`. */
  source: string
  /** For git: the exact commit. */
  commit?: string
  /** sha256 over every .tin file of the package, by relative path. */
  checksum: string
  /** registry: the version picked, the archive's sha256, and what its code can reach (computed here, from the bytes) */
  version?: string
  sha256?: string
  caps?: string[]
}

export const MANIFEST = 'tin.toml'
export const LOCK = 'tin.lock'
const NAME = /^[a-z][a-z0-9_]*$/
/** registry names: @scope/name or name (the registry's own rule, cloud/pkg.ts) */
export const REGISTRY_NAME = /^(?:@[a-z0-9][a-z0-9-]{0,38}\/)?[a-z][a-z0-9_-]{0,63}$/

export function readManifest(root: string): Manifest {
  const file = join(root, MANIFEST)
  const t = parseToml(readFileSync(file, 'utf8'), file)
  const pkg = (t.package ?? {}) as Toml
  const deps: Dependency[] = []
  for (const [name, spec] of Object.entries((t.dependencies ?? {}) as Toml)) {
    if (typeof spec === 'string') {
      if (!REGISTRY_NAME.test(name)) throw new Error(`${file}: dependency name '${name}' is not a registry package name (@scope/name or name)`)
      parseRange(spec)
      deps.push({ name, registry: spec })
      continue
    }
    if (!NAME.test(name)) throw new Error(`${file}: dependency name '${name}' must be lowercase letters, digits and _ (it is how you import it)`)
    if (typeof spec !== 'object' || Array.isArray(spec)) throw new Error(`${file}: dependency '${name}' needs "^1.0" (registry), { git = "url" } or { path = "dir" }`)
    const d = spec as Record<string, string>
    if (!d.git === !d.path) throw new Error(`${file}: dependency '${name}' needs exactly one of git or path`)
    deps.push({ name, ...(d.git ? { git: d.git } : {}), ...(d.rev ? { rev: d.rev } : {}), ...(d.path ? { path: d.path } : {}) })
  }
  return { name: String(pkg.name ?? basename(root)), version: String(pkg.version ?? '0.1.0'), dependencies: deps }
}

export function writeManifest(root: string, m: Manifest): void {
  const lines = ['[package]', `name = ${q(m.name)}`, `version = ${q(m.version)}`, '', '[dependencies]']
  for (const d of m.dependencies) {
    if (d.registry) {
      lines.push(`${NAME.test(d.name) ? d.name : q(d.name)} = ${q(d.registry)}`)
      continue
    }
    const parts = d.git ? [`git = ${q(d.git)}`, ...(d.rev ? [`rev = ${q(d.rev)}`] : [])] : [`path = ${q(d.path!)}`]
    lines.push(`${d.name} = { ${parts.join(', ')} }`)
  }
  writeFileSync(join(root, MANIFEST), lines.join('\n') + '\n')
}

export function readLock(root: string): Locked[] | undefined {
  const file = join(root, LOCK)
  if (!existsSync(file)) return undefined
  const t = parseToml(readFileSync(file, 'utf8'), file)
  // a tin.lock comes with the repository you cloned: every name and hash is checked before it can become a path
  for (const p of (t.package ?? []) as Toml[]) {
    const name = String(p.name)
    const ok = String(p.source).startsWith('registry+') ? REGISTRY_NAME.test(name) : NAME.test(name)
    if (!ok) throw new Error(`${LOCK}: package name ${JSON.stringify(name)} is not a package name; was the lock edited by hand? Delete the entry and run tin install`)
    if (p.sha256 !== undefined && !/^[0-9a-f]{64}$/.test(String(p.sha256))) throw new Error(`${LOCK}: ${name} has no valid sha256; was the lock edited by hand? Delete the entry and run tin install`)
  }
  return ((t.package ?? []) as Toml[]).map((p) => ({
    name: String(p.name), source: String(p.source), ...(p.commit ? { commit: String(p.commit) } : {}), checksum: String(p.checksum),
    ...(p.version ? { version: String(p.version) } : {}), ...(p.sha256 ? { sha256: String(p.sha256) } : {}), ...(Array.isArray(p.caps) ? { caps: capNames(p.caps.map(String)) } : {}),
  }))
}

export function writeLock(root: string, locked: Locked[]): void {
  const out = ['# Written by tin add / tin install. Commit it: it pins every package to what was fetched.', '']
  for (const p of [...locked].sort((a, b) => a.name.localeCompare(b.name))) {
    out.push('[[package]]', `name = ${q(p.name)}`, `source = ${q(p.source)}`)
    if (p.commit) out.push(`commit = ${q(p.commit)}`)
    if (p.version) out.push(`version = ${q(p.version)}`)
    if (p.sha256) out.push(`sha256 = ${q(p.sha256)}`)
    out.push(`checksum = ${q(p.checksum)}`)
    if (p.caps) out.push(`caps = [${p.caps.map(q).join(', ')}]`)
    out.push('')
  }
  writeFileSync(join(root, LOCK), out.join('\n'))
}

/** The nearest folder at or above `from` with a tin.toml. */
export function findRoot(from: string): string | undefined {
  let dir = resolve(from)
  try {
    if (!statSync(dir).isDirectory()) dir = dirname(dir)
  } catch {
    dir = dirname(dir)
  }
  for (;;) {
    if (existsSync(join(dir, MANIFEST))) return dir
    const up = dirname(dir)
    if (up === dir) return undefined
    dir = up
  }
}

/** sha256 over the package's .tin files and tin.toml, sorted by path. */
export function checksum(dir: string): string {
  const h = createHash('sha256')
  const walk = (d: string) => {
    for (const name of readdirSync(d).sort()) {
      if (name === '.git' || name === '.tin' || name === 'node_modules') continue
      const p = join(d, name)
      if (statSync(p).isDirectory()) walk(p)
      else if (name.endsWith('.tin') || name === MANIFEST) {
        h.update(relative(dir, p).split('\\').join('/') + '\0')
        h.update(readFileSync(p))
        h.update('\0')
      }
    }
  }
  walk(dir)
  return 'sha256:' + h.digest('hex')
}

/** Packages already checked against tin.lock in this process. */
const verified = new Set<string>()

const pkgDir = (root: string, name: string) => join(root, '.tin', 'pkgs', name)

function git(args: string[], cwd?: string): string {
  try {
    return execFileSync('git', args, { cwd, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'], env: { ...process.env, GIT_TERMINAL_PROMPT: '0' } }).trim()
  } catch (e: any) {
    const why = String(e.stderr || e.message).trim().split('\n').filter(Boolean).pop()
    throw new Error(`git ${args[0]} failed: ${why}`)
  }
}

/** Is this argument to `tin add` a git source (as opposed to a folder)? */
export function isGitSource(s: string): boolean {
  return /^(https?|git|ssh|file):\/\//.test(s) || /^[\w.-]+@[\w.-]+:/.test(s) || s.endsWith('.git')
}

/** Clone (or reuse) a git dependency at `want` (a rev, or a locked commit). Returns the commit. */
function fetchGit(root: string, name: string, url: string, want?: string): string {
  const dir = pkgDir(root, name)
  const absUrl = /^[a-z+]+:\/\//.test(url) || /^[\w.-]+@/.test(url) ? url : resolve(root, url)
  if (existsSync(dir)) {
    const origin = git(['config', '--get', 'remote.origin.url'], dir)
    if (origin !== absUrl) rmSync(dir, { recursive: true, force: true })
  }
  const existed = existsSync(dir)
  if (!existed) {
    mkdirSync(dirname(dir), { recursive: true })
    const tmp = `${dir}.tmp-${process.pid}`
    rmSync(tmp, { recursive: true, force: true })
    try {
      git(['clone', '--quiet', absUrl, tmp])
    } catch (e) {
      rmSync(tmp, { recursive: true, force: true })
      throw e
    }
    renameSync(tmp, dir)
  }
  const commit = want !== undefined && /^[0-9a-f]{40}$/.test(want)
  if (want && commit) {
    // a locked commit: offline when the cache has it
    try {
      git(['checkout', '--quiet', '--detach', want], dir)
    } catch {
      git(['fetch', '--quiet', 'origin'], dir)
      git(['checkout', '--quiet', '--detach', want], dir)
    }
  } else if (want) {
    // a branch or tag: its newest commit upstream (a cached clone's own branch would be stale: tin update)
    if (existed) git(['fetch', '--quiet', '--tags', '--force', 'origin'], dir)
    try {
      git(['checkout', '--quiet', '--detach', `origin/${want}`], dir)
    } catch {
      git(['checkout', '--quiet', '--detach', want], dir)
    }
  } else if (existed) {
    // the default branch, newest commit
    git(['fetch', '--quiet', 'origin', 'HEAD'], dir)
    git(['checkout', '--quiet', '--detach', 'FETCH_HEAD'], dir)
  }
  return git(['rev-parse', 'HEAD'], dir)
}

/** Where a dependency's files are on disk. */
export function packagePath(root: string, d: { name: string; path?: string }): string {
  return d.path ? resolve(root, d.path) : pkgDir(root, d.name)
}

export interface InstallResult {
  locked: Locked[]
  /** One line per package, for the command line. */
  log: string[]
}

export interface InstallOptions {
  /** names whose locked version or commit may move (tin update, tin add) */
  update?: string[]
  /** never change tin.lock: everything must already be locked (CI) */
  frozen?: boolean
  /** no network: archives and metadata from ~/.tin/cache only */
  offline?: boolean
  /** registry packages allowed to gain capabilities in this install */
  allow?: string[]
}

/**
 * Make `.tin/pkgs` match tin.toml: fetch what is missing, at the locked commit or version when the lock has
 * one (`frozen`: never move a lock), then rewrite tin.lock. Dependencies of
 * dependencies come from each package's own tin.toml and are installed next to the others.
 */
export async function install(root: string, options: InstallOptions = {}): Promise<InstallResult> {
  const manifest = readManifest(root)
  const old = new Map((readLock(root) ?? []).map((l) => [l.name, l]))
  const locked = new Map<string, Locked>()
  const from = new Map<string, string>()
  const log: string[] = []
  const wanted: Requirement[] = []
  const queue: { dep: Dependency; base: string; via: string }[] = manifest.dependencies.map((dep) => ({ dep, base: root, via: MANIFEST }))
  while (queue.length) {
    const { dep, base, via } = queue.shift()!
    if (dep.registry) {
      wanted.push({ name: dep.name, range: dep.registry, by: via })
      continue
    }
    // a path is relative to the tin.toml that names it; locks store it relative to the root
    const source = dep.git ? `git+${dep.git}` : `path+${relative(root, resolve(base, dep.path!)).split('\\').join('/') || '.'}`
    const seen = locked.get(dep.name)
    if (seen) {
      if (seen.source !== source) throw new Error(`two sources for package '${dep.name}': ${seen.source} (from ${from.get(dep.name)}) and ${source} (from ${via}); one name has one source`)
      continue
    }
    let entry: Locked
    let dir: string
    if (dep.git) {
      const prev = old.get(dep.name)
      const keep = prev && prev.source === source && prev.commit && !options.update?.includes(dep.name)
      if (options.frozen && !keep) throw new Error(`tin.lock has no commit for '${dep.name}' from ${dep.git}; run tin install without --frozen`)
      let commit = fetchGit(root, dep.name, dep.git, keep ? prev!.commit : dep.rev)
      dir = pkgDir(root, dep.name)
      entry = { name: dep.name, source, commit, checksum: checksum(dir) }
      if (keep && prev!.checksum !== entry.checksum) {
        // the cache was edited or is stale: fetch the pinned commit again (unless frozen)
        if (options.frozen) throw new Error(`package '${dep.name}' in .tin/pkgs/${dep.name} does not match its checksum in tin.lock (its files were changed); run tin install to fetch ${commit.slice(0, 12)} again`)
        rmSync(dir, { recursive: true, force: true })
        commit = fetchGit(root, dep.name, dep.git, prev!.commit)
        entry = { name: dep.name, source, commit, checksum: checksum(dir) }
        if (prev!.checksum !== entry.checksum) throw new Error(`package '${dep.name}' at ${commit.slice(0, 12)}, fetched again from ${dep.git}, still does not match tin.lock: the repository's history was rewritten, or tin.lock was edited. If you trust the new content: tin add ${dep.git} --name ${dep.name}${dep.rev ? ' --rev ' + dep.rev : ''}`)
        log.push(`${dep.name}: the cache did not match tin.lock; fetched ${commit.slice(0, 12)} again`)
      }
      log.push(`${dep.name} ${commit.slice(0, 12)} ${dep.git}${keep ? '' : ' (new)'}`)
    } else {
      dir = resolve(base, dep.path!)
      if (!existsSync(dir)) throw new Error(`package '${dep.name}': no folder ${dep.path} (from ${via})`)
      entry = { name: dep.name, source, checksum: checksum(dir) }
      log.push(`${dep.name} ${source.slice(5)}`)
    }
    locked.set(dep.name, entry)
    from.set(dep.name, via)
    if (existsSync(join(dir, MANIFEST))) {
      for (const sub of readManifest(dir).dependencies) queue.push({ dep: sub, base: dir, via: `${dep.name}/${MANIFEST}` })
    }
  }
  if (wanted.length) await installRegistry(root, wanted, old, locked, log, options)
  const list = [...locked.values()]
  writeLock(root, list)
  return { locked: list, log }
}

class MissingInfo extends Error {
  pkg: string
  constructor(pkg: string) {
    super(pkg)
    this.pkg = pkg
  }
}

/** Registry packages: minimal version selection, then each archive by sha256 (cache first), checked and unpacked. */
async function installRegistry(root: string, wanted: Requirement[], old: Map<string, Locked>, locked: Map<string, Locked>, log: string[], options: InstallOptions): Promise<void> {
  const reg = await import('./pkg-registry.ts')
  const source = `registry+${reg.registryUrl()}`
  for (const w of wanted) {
    const other = locked.get(w.name)
    if (other) throw new Error(`two sources for package '${w.name}': ${other.source} and the registry (from ${w.by}); one name has one source`)
  }
  const pins: Record<string, string> = {}
  for (const [n, l] of old) if (l.source === source && l.version && !options.update?.includes(n)) pins[n] = l.version
  const infos = new Map<string, import('./pkg-registry.ts').RemotePackage>()
  const src = {
    versions: (n: string) => {
      const i = infos.get(n)
      if (!i) throw new MissingInfo(n)
      return i.versions.map((v) => ({ version: v.version, yanked: v.yanked }))
    },
    deps: (n: string, v: string) => infos.get(n)!.versions.find((x) => x.version === v)!.deps,
  }
  let picked: Map<string, string>
  for (;;) {
    try {
      picked = select(wanted, src, pins)
      break
    } catch (e) {
      if (!(e instanceof MissingInfo)) throw e
      infos.set(e.pkg, await reg.packageInfo(e.pkg, { offline: options.offline }))
    }
  }
  const stage = join(root, '.tin', 'stage-' + process.pid)
  rmSync(stage, { recursive: true, force: true })
  const sources: Record<string, Record<string, string>> = {}
  const plan: { name: string; version: string; sha256: string; prev?: Locked; fresh: boolean; registryCaps: string[] }[] = []
  try {
    for (const [name, version] of picked) {
      const rv = infos.get(name)!.versions.find((v) => v.version === version)!
      const prev = old.get(name)
      const same = prev?.source === source && prev.version === version
      if (options.frozen && !same) throw new Error(`tin.lock has ${prev?.version ? `${name} ${prev.version}` : `no ${name}`}, but tin.toml now needs ${name} ${version}; run tin install without --frozen`)
      if (same && prev!.sha256 && prev!.sha256 !== rv.sha256) throw new Error(`the registry lists a different archive for ${name}@${version} than tin.lock pins (${prev!.sha256.slice(0, 12)}…); published versions never change, so refusing it`)
      if (rv.yanked) log.push(`${name} ${version} is yanked${same ? ' (kept: tin.lock has it)' : ''}`)
      const dir = pkgDir(root, name)
      if (same && existsSync(dir) && checksum(dir) === prev!.checksum) {
        sources[name] = readSources(dir)
        plan.push({ name, version, sha256: rv.sha256, prev, fresh: false, registryCaps: rv.caps })
        continue
      }
      const tar = await reg.archive(name, rv.sha256, { offline: options.offline })
      sources[name] = reg.extract(tar, join(stage, name))
      // the lock pins the files too: for the version it names, what the archive unpacks to must be them (nothing is
      // replaced, here or in tin.lock, when it is not)
      if (same && checksum(join(stage, name)) !== prev!.checksum) throw new Error(`${name} ${version} does not match tin.lock after unpacking; refusing it`)
      plan.push({ name, version, sha256: rv.sha256, prev, fresh: true, registryCaps: rv.caps })
    }
    // what each package can reach, computed here from the bytes just checked (not taken from the registry)
    const stops: string[] = []
    const caps = new Map<string, string[]>()
    for (const p of plan) {
      const a = analyzePackage(sources[p.name], p.name, sources)
      caps.set(p.name, a.errors.length ? capNames(p.registryCaps) : a.caps)
      if (a.errors.length) log.push(`${p.name}: this tin could not check it (${a.errors[0]}); using the registry's signed capabilities`)
      const before = p.prev?.source === source ? p.prev.caps : undefined
      const added = before ? caps.get(p.name)!.filter((c) => !before.includes(c)) : []
      if (added.length && !options.allow?.includes(p.name)) stops.push(`  ${p.name} ${p.prev!.version} → ${p.version} would add: ${added.join(', ')}  (it had: ${before!.join(', ') || 'nothing'})`)
    }
    if (stops.length) {
      const names = stops.map((l) => l.trim().split(' ')[0])
      throw new Error(`an update would give packages more reach than they had:\n${stops.join('\n')}\nnothing was changed. If that is expected: tin update ${names.join(' ')} --yes  (or tin install --allow ${names.join(',')})`)
    }
    for (const p of plan) {
      const dir = pkgDir(root, p.name)
      if (p.fresh) {
        rmSync(dir, { recursive: true, force: true })
        mkdirSync(dirname(dir), { recursive: true })
        renameSync(join(stage, p.name), dir)
      }
      const c = caps.get(p.name)!
      locked.set(p.name, { name: p.name, source, version: p.version, sha256: p.sha256, checksum: checksum(dir), caps: c })
      const was = p.prev?.source === source && p.prev.version !== p.version ? ` (was ${p.prev.version})` : !p.prev ? ' (new)' : ''
      log.push(`${p.name} ${p.version}${was}  can reach: ${c.join(', ') || 'nothing (pure)'}`)
    }
  } finally {
    rmSync(stage, { recursive: true, force: true })
  }
}

function readSources(dir: string): Record<string, string> {
  const out: Record<string, string> = {}
  const walk = (d: string, rel: string) => {
    for (const n of readdirSync(d).sort()) {
      const p = join(d, n)
      const r = rel ? `${rel}/${n}` : n
      if (statSync(p).isDirectory()) walk(p, r)
      else if (n.endsWith('.tin')) out[r] = readFileSync(p, 'utf8')
    }
  }
  walk(dir, '')
  return out
}



async function addRegistry(cwd: string, spec: string, options: { offline?: boolean; allow?: string[] }) {
  const at = spec.lastIndexOf('@')
  const name = at > 0 ? spec.slice(0, at) : spec
  if (!REGISTRY_NAME.test(name)) throw new Error(`'${name}' is not a registry package name: @scope/name or name (lowercase letters, digits, - and _)`)
  let range = at > 0 ? spec.slice(at + 1) : ''
  if (!range) {
    const { packageInfo } = await import('./pkg-registry.ts')
    const info = await packageInfo(name, { offline: options.offline })
    range = `^${info.latest}`
  }
  parseRange(range)
  let root = findRoot(cwd)
  let created = false
  if (!root) {
    root = resolve(cwd)
    writeManifest(root, { name: basename(root).toLowerCase().replace(/[^a-z0-9_]/g, '_'), version: '0.1.0', dependencies: [] })
    created = true
  }
  const manifest = readManifest(root)
  const before = manifest.dependencies.find((d) => d.name === name)
  manifest.dependencies = [...manifest.dependencies.filter((d) => d.name !== name), { name, registry: range }]
  writeManifest(root, manifest)
  try {
    const result = await install(root, { update: [name], offline: options.offline, allow: [...(options.allow ?? []), ...(before ? [] : [name])] })
    ignoreTinDir(root)
    return { root, name, result, created, registry: range }
  } catch (e) {
    manifest.dependencies = [...manifest.dependencies.filter((d) => d.name !== name), ...(before ? [before] : [])]
    writeManifest(root, manifest)
    throw e
  }
}

/** `tin add <git url|path>`: add a dependency to tin.toml (creating it) and install. */
/** `tin add @scope/name[@range]`: a registry package, or a git/path one (below). */
export function isRegistrySpec(cwd: string, source: string): boolean {
  if (existsSync(resolve(cwd, source)) || isGitSource(source)) return false
  const at = source.lastIndexOf('@')
  const name = at > 0 ? source.slice(0, at) : source
  return REGISTRY_NAME.test(name)
}

export async function add(cwd: string, source: string, options: { name?: string; rev?: string; offline?: boolean; allow?: string[] } = {}): Promise<{ root: string; name: string; result: InstallResult; created: boolean; registry?: string }> {
  if (isRegistrySpec(cwd, source)) return addRegistry(cwd, source, options)
  let root = findRoot(cwd)
  let created = false
  if (!root) {
    root = resolve(cwd)
    writeManifest(root, { name: basename(root).toLowerCase().replace(/[^a-z0-9_]/g, '_'), version: '0.1.0', dependencies: [] })
    created = true
  }
  const manifest = readManifest(root)
  const git = isGitSource(source) || (!existsSync(resolve(cwd, source)) && /[:/]/.test(source) && !source.startsWith('.'))
  let name = options.name
  if (!name) {
    // the package's own tin.toml names it; else the repository or folder name
    let own: string | undefined
    if (git) {
      const probe = pkgDir(root, '.probe')
      rmSync(probe, { recursive: true, force: true })
      fetchGit(root, '.probe', source, options.rev)
      own = existsSync(join(probe, MANIFEST)) ? readManifest(probe).name : undefined
      const fallback = basename(source.replace(/\/+$/, '')).replace(/\.git$/, '').toLowerCase().replace(/[^a-z0-9_]/g, '_').replace(/^tin_/, '')
      // the name comes from the repository: it becomes a path only once it is a package name ("../.." is not one)
      const chosen = own ?? fallback
      if (!NAME.test(chosen)) {
        rmSync(probe, { recursive: true, force: true })
        throw new Error(`'${chosen}' cannot be a package name (lowercase letters, digits and _); pass --name`)
      }
      const target = pkgDir(root, chosen)
      rmSync(target, { recursive: true, force: true })
      renameSync(probe, target)
    } else if (existsSync(join(resolve(cwd, source), MANIFEST))) own = readManifest(resolve(cwd, source)).name
    name = own ?? basename(source.replace(/\/+$/, '')).replace(/\.git$/, '').toLowerCase().replace(/[^a-z0-9_]/g, '_').replace(/^tin_/, '')
  }
  if (!NAME.test(name)) throw new Error(`'${name}' cannot be a package name (lowercase letters, digits and _); pass --name`)
  const dep: Dependency = git ? { name, git: source, ...(options.rev ? { rev: options.rev } : {}) } : { name, path: relative(root, resolve(cwd, source)).split('\\').join('/') || '.' }
  const before = manifest.dependencies.find((d) => d.name === name)
  manifest.dependencies = [...manifest.dependencies.filter((d) => d.name !== name), dep]
  writeManifest(root, manifest)
  try {
    const result = await install(root, { update: [name] })
    ignoreTinDir(root)
    return { root, name, result, created }
  } catch (e) {
    // leave tin.toml as it was
    manifest.dependencies = [...manifest.dependencies.filter((d) => d.name !== name), ...(before ? [before] : [])]
    writeManifest(root, manifest)
    throw e
  }
}

function ignoreTinDir(root: string): void {
  const file = join(root, '.gitignore')
  const text = existsSync(file) ? readFileSync(file, 'utf8') : ''
  if (/^\/?\.tin\/?$/m.test(text)) return
  writeFileSync(file, text + (text && !text.endsWith('\n') ? '\n' : '') + '.tin/\n')
}

/**
 * Resolve `import "geometry/vec"` for a program whose main file is `mainFile`: the file
 * `vec.tin` (or `src/vec.tin`) of package `geometry`; `import "geometry"` is its `lib.tin`.
 */
export function resolvePackageImport(mainFile: string, spec: string): { file: string; alias: string } {
  const segs = spec.split('/')
  const name = spec.startsWith('@') ? segs.slice(0, 2).join('/') : segs[0]
  const rest = segs.slice(spec.startsWith('@') ? 2 : 1)
  const root = findRoot(mainFile)
  const sub = rest.join('/')
  const alias = (rest.length ? rest[rest.length - 1] : name.replace(/^@[^/]+\//, '')).replace(/\.tin$/, '').replace(/-/g, '_')
  if (!root) throw new Error(`import "${spec}": no ${MANIFEST} found above ${basename(mainFile)}; a package import needs a project: tin add <git url|path>`)
  const lock = readLock(root)
  const manifest = readManifest(root)
  const entry = lock?.find((l) => l.name === name)
  const declared = manifest.dependencies.find((d) => d.name === name)
  if (!entry && !declared) {
    throw new Error(`import "${spec}": no package named '${name}' in ${relative(process.cwd(), join(root, MANIFEST)) || MANIFEST}; add it with: tin add ${name} (from the registry), or tin add <git url|path> --name ${name}`)
  }
  let dir: string
  if (entry?.source.startsWith('path+')) dir = resolve(root, entry.source.slice(5))
  else if (declared?.path) dir = resolve(root, declared.path)
  else dir = pkgDir(root, name)
  if (!existsSync(dir)) throw new Error(`import "${spec}": package '${name}' is not installed; run: tin install`)
  // a git package runs only as locked: an edited cache is refused, like cargo does
  if ((entry?.source.startsWith('git+') || entry?.source.startsWith('registry+')) && entry.checksum) {
    const key = `${dir}\0${entry.checksum}`
    if (!verified.has(key)) {
      if (checksum(dir) !== entry.checksum) throw new Error(`import "${spec}": package '${name}' in .tin/pkgs/${name} does not match tin.lock (its files were changed); run: tin install`)
      verified.add(key)
    }
  }
  const base = sub ? sub.replace(/\.tin$/, '') : 'lib'
  for (const f of [join(dir, base + '.tin'), join(dir, 'src', base + '.tin')]) if (existsSync(f)) return { file: f, alias }
  throw new Error(`import "${spec}": package '${name}' has no ${base}.tin (looked in ${relative(process.cwd(), dir) || '.'} and its src/)`)
}
