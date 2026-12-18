// A package's tin.toml as the registry reads it (pure: the CLI checks it before upload, tin.ad checks it again).
import { parseToml, type Toml } from './toml.ts'
import { text, type ArchiveFile } from './pkg-archive.ts'
import { mustVersion, parseRange } from './pkg-semver.ts'

export const SCOPED = /^@([a-z0-9][a-z0-9-]{0,38})\/([a-z][a-z0-9_-]{0,63})$/
export const UNSCOPED = /^[a-z][a-z0-9_-]{0,63}$/
export const validName = (n: string): boolean => SCOPED.test(n) || UNSCOPED.test(n)

/** The package's tin.toml, checked: [package] with name/version, registry ranges only, and nothing that could run. */
export function readPackageManifest(files: ArchiveFile[]): { name: string; version: string; description: string; license: string; repository: string; include: string[]; deps: Record<string, string> } {
  const f = files.find((x) => x.path === 'tin.toml')
  if (!f) throw new Error('a package needs a tin.toml at its top with [package] name and version')
  const t: Toml = parseToml(text(f), 'tin.toml')
  const extra = Object.keys(t).filter((k) => k !== 'package' && k !== 'dependencies')
  if (extra.length) throw new Error(`tin.toml: [${extra.join('], [')}] ${extra.length > 1 ? 'are' : 'is'} not allowed in a package; a package has only [package] and [dependencies] (nothing runs at install: there are no scripts or build steps)`)
  const p = (t.package ?? {}) as Record<string, unknown>
  const allowed = ['name', 'version', 'description', 'license', 'repository', 'include']
  const odd = Object.keys(p).filter((k) => !allowed.includes(k))
  if (odd.length) throw new Error(`tin.toml [package]: ${odd.join(', ')} ${odd.length > 1 ? 'are' : 'is'} not a package field (known: ${allowed.join(', ')}); nothing runs at install`)
  const name = String(p.name ?? '')
  if (!validName(name)) throw new Error(`tin.toml: package name ${JSON.stringify(name)} must be @scope/name or name (lowercase letters, digits, - and _; it starts with a letter)`)
  const version = String(p.version ?? '')
  mustVersion(version, 'tin.toml: package version')
  const include = Array.isArray(p.include) ? p.include.map(String) : []
  const deps: Record<string, string> = {}
  for (const [dep, spec] of Object.entries((t.dependencies ?? {}) as Record<string, unknown>)) {
    if (typeof spec !== 'string') throw new Error(`tin.toml: dependency '${dep}' is a git or path dependency; a published package can only depend on registry packages ("${dep}" = "^1.0")`)
    if (!validName(dep)) throw new Error(`tin.toml: dependency name '${dep}' is not a package name`)
    const r = parseRange(spec)
    // a published package asks for minimums only: ~ and = would cap what its users can pick (allowed in your own project)
    if (r.below) throw new Error(`tin.toml: dependency '${dep}' = "${spec}": a published package gives a minimum ("^${spec.replace(/^[~=]\s*/, '')}"); ~ and = are for your own project's tin.toml`)
    deps[dep] = spec
  }
  const str = (k: string, max: number) => String(p[k] ?? '').slice(0, max)
  const repo = str('repository', 300)
  if (repo && !/^https:\/\/[A-Za-z0-9.-]+(?::\d+)?(?:\/[A-Za-z0-9._~%!$&'()*+,;=:@/-]*)?$/.test(repo)) throw new Error(`tin.toml: repository ${JSON.stringify(repo)} must be an https:// URL, like "https://github.com/you/project"`)
  return { name, version, description: str('description', 300), license: str('license', 100), repository: str('repository', 300), include, deps }
}

