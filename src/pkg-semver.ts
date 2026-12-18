// Versions, ranges, minimal version selection and the public-API semver check. Pure (no node:*), shared by the
// CLI (src/pkg.ts) and the tin.ad registry (cloud/pkg.ts).
//
// Ranges only bound by the compatible line: "^1.2.3" (or "1.2.3", "1.2", "1") = at least 1.2.3, same major; on 0.x the
// minor is the line (cargo's rule: 0.3 → 0.4 may break). "~1.2" = at least 1.2.0, below 1.3.0. "=1.2.3" = exactly.
// Selection is Go's minimal version selection: every requirement in the graph is a minimum, and each package gets the
// highest minimum anything asks for. No solver, no backtracking; the result changes only when a requirement does.

export interface Version {
  major: number
  minor: number
  patch: number
  pre: string
}

const VERSION = /^(0|[1-9]\d{0,8})\.(0|[1-9]\d{0,8})\.(0|[1-9]\d{0,8})(?:-((?:0|[1-9]\d*|\d*[A-Za-z-][0-9A-Za-z-]*)(?:\.(?:0|[1-9]\d*|\d*[A-Za-z-][0-9A-Za-z-]*))*))?$/

export function parseVersion(s: string): Version | null {
  const m = VERSION.exec(s)
  return m ? { major: +m[1], minor: +m[2], patch: +m[3], pre: m[4] ?? '' } : null
}

export function mustVersion(s: string, what = 'version'): Version {
  const v = parseVersion(s)
  if (!v) throw new Error(`${what} ${JSON.stringify(s)} is not a version like 1.2.3 (or 1.2.3-beta.1)`)
  return v
}

export const showVersion = (v: Version): string => `${v.major}.${v.minor}.${v.patch}${v.pre ? '-' + v.pre : ''}`

function comparePre(a: string, b: string): number {
  if (a === b) return 0
  if (!a) return 1 // a release is above its pre-releases
  if (!b) return -1
  const x = a.split('.')
  const y = b.split('.')
  for (let i = 0; i < Math.max(x.length, y.length); i++) {
    if (x[i] === undefined) return -1
    if (y[i] === undefined) return 1
    const nx = /^\d+$/.test(x[i])
    const ny = /^\d+$/.test(y[i])
    if (nx && ny && +x[i] !== +y[i]) return +x[i] - +y[i]
    if (nx !== ny) return nx ? -1 : 1
    if (x[i] !== y[i]) return x[i] < y[i] ? -1 : 1
  }
  return 0
}

export function compare(a: Version, b: Version): number {
  return a.major - b.major || a.minor - b.minor || a.patch - b.patch || comparePre(a.pre, b.pre)
}

/** The compatible line a version is on: "1" for 1.x, "0.3" for 0.3.x, "0.0.4" for 0.0.4. */
export function line(v: Version): string {
  return v.major > 0 ? `${v.major}` : v.minor > 0 ? `0.${v.minor}` : `0.0.${v.patch}`
}

export interface Range {
  text: string
  min: Version
  /** exclusive upper bound, when narrower than the line (~ and =) */
  below?: Version
  exact?: boolean
}

export function parseRange(text: string): Range {
  const s = text.trim()
  const m = /^([\^~=]?)\s*(\d+)(?:\.(\d+))?(?:\.(\d+))?(?:-([0-9A-Za-z.]+))?$/.exec(s)
  if (!m) throw new Error(`version range ${JSON.stringify(text)}: write "^1.2", "~1.2", "=1.2.3" or "1.2.3"`)
  const [, op, a, b, c, pre] = m
  if (op === '=' && (b === undefined || c === undefined)) throw new Error(`version range ${JSON.stringify(text)}: = needs a full version, like =1.2.3`)
  const min = mustVersion(`${a}.${b ?? 0}.${c ?? 0}${pre ? '-' + pre : ''}`, 'version range')
  if (op === '=') return { text: s, min, below: { ...min, pre: min.pre ? min.pre + '.0' : '' }, exact: true }
  if (op === '~') return { text: s, min, below: { major: min.major, minor: min.minor + 1, patch: 0, pre: '' } }
  return { text: s, min }
}

export function satisfies(v: Version, r: Range): boolean {
  if (r.exact) return compare(v, r.min) === 0
  if (line(v) !== line(r.min) || compare(v, r.min) < 0) return false
  if (r.below && compare(v, r.below) >= 0) return false
  // a pre-release is only picked when the range names one on the same x.y.z (npm and cargo agree)
  if (v.pre && !(r.min.pre && v.major === r.min.major && v.minor === r.min.minor && v.patch === r.min.patch)) return false
  return true
}

/** What MVS needs from the registry (or the cache): the published versions of a name, and one version's requirements. */
export interface Source {
  versions(name: string): { version: string; yanked: boolean }[]
  deps(name: string, version: string): Record<string, string>
}

export interface Requirement {
  name: string
  range: string
  /** who asks: 'tin.toml' or 'name@version' */
  by: string
}

/**
 * Minimal version selection. `locked` versions are kept as they are when they still satisfy every requirement
 * (a yanked locked version keeps working, like cargo); a new pick never lands on a yanked version.
 */
export function select(root: Requirement[], src: Source, locked: Record<string, string> = {}): Map<string, string> {
  // the lowest published version that satisfies a range: the concrete "minimum" a range stands for
  const minimum = (r: Requirement): Version => {
    const range = parseRange(r.range)
    const lock = locked[r.name] ? parseVersion(locked[r.name]) : null
    // a locked version is the floor while it still satisfies the range: nothing moves until someone asks
    const floor = lock && satisfies(lock, range) ? lock : null
    const avail = src.versions(r.name).map((x) => ({ v: mustVersion(x.version), yanked: x.yanked }))
    if (!avail.length) throw new Error(`no package named ${r.name} (asked by ${r.by})`)
    const ok = avail.filter((x) => satisfies(x.v, range) && (!floor || compare(x.v, floor) >= 0) && (!x.yanked || (lock && compare(x.v, lock) === 0))).sort((a, b) => compare(a.v, b.v))
    if (!ok.length) throw new Error(`${r.name}: no version matches ${r.range} (asked by ${r.by}); published: ${avail.filter((x) => !x.yanked).map((x) => showVersion(x.v)).join(', ') || 'only yanked versions'}`)
    return ok[0].v
  }
  const best = new Map<string, { v: Version; by: string; lines: Map<string, string> }>()
  const seen = new Set<string>()
  const ranges = new Map<string, Requirement[]>()
  const queue = [...root]
  while (queue.length) {
    const r = queue.shift()!
    ;(ranges.get(r.name) ?? ranges.set(r.name, []).get(r.name)!).push(r)
    const v = minimum(r)
    const b = best.get(r.name) ?? { v, by: r.by, lines: new Map() }
    b.lines.set(line(v), r.by)
    if (b.lines.size > 1) {
      const [x, y] = [...b.lines.entries()]
      throw new Error(`${r.name}: two incompatible lines are asked for, ${x[0]}.x by ${x[1]} and ${y[0]}.x by ${y[1]}; one program has one version of a package (update the older requirement)`)
    }
    if (compare(v, b.v) > 0) Object.assign(b, { v, by: r.by })
    best.set(r.name, b)
    const key = `${r.name}@${showVersion(v)}`
    if (seen.has(key)) continue
    seen.add(key)
    for (const [name, range] of Object.entries(src.deps(r.name, showVersion(v)))) queue.push({ name, range, by: key })
  }
  // the highest minimum must still be inside every narrower range (~ and =) asked by the root or by a SELECTED version;
  // versions visited but not selected are not in the build, so their requirements do not count
  const out = new Map<string, string>()
  const chosen = new Set([...best].map(([n, b]) => `${n}@${showVersion(b.v)}`))
  for (const [name, b] of best) {
    for (const r of ranges.get(name)!.filter((x) => x.by === 'tin.toml' || chosen.has(x.by))) {
      if (!satisfies(b.v, parseRange(r.range))) throw new Error(`${name}: ${b.by} needs ${showVersion(b.v)}, but ${r.by} asks for ${r.range}; widen one of them`)
    }
    out.set(name, showVersion(b.v))
  }
  return new Map([...out].sort((a, b) => (a[0] < b[0] ? -1 : 1)))
}

// ── the public API and the bump it needs ────────────────────────────────────────────────────────
/** Public item → its full signature, e.g. { "fn parse": "fn parse(s: string): Result<Json, string>" }. */
export type Api = Record<string, string>

export interface ApiDiff {
  removed: string[]
  changed: { item: string; was: string; now: string }[]
  added: string[]
}

export function diffApi(old: Api, now: Api): ApiDiff {
  const removed = Object.keys(old).filter((k) => !(k in now)).sort()
  const changed = Object.keys(old).filter((k) => k in now && old[k] !== now[k]).sort().map((item) => ({ item, was: old[item], now: now[item] }))
  const added = Object.keys(now).filter((k) => !(k in old)).sort()
  return { removed, changed, added }
}

export type Bump = 'major' | 'minor' | 'patch'

/** The smallest bump a diff allows. On 0.x a breaking change needs the minor, and an addition only a patch (cargo). */
export function neededBump(d: ApiDiff, from: Version): Bump {
  const breaking = d.removed.length > 0 || d.changed.length > 0
  if (from.major === 0) return breaking ? 'minor' : 'patch'
  return breaking ? 'major' : d.added.length ? 'minor' : 'patch'
}

export function bumpOf(from: Version, to: Version): Bump | 'none' {
  if (compare(to, from) <= 0) return 'none'
  if (to.major !== from.major) return 'major'
  if (to.minor !== from.minor) return from.major === 0 ? 'major' : 'minor'
  return from.major === 0 && from.minor === 0 ? 'major' : 'patch'
}

const RANK = { none: -1, patch: 0, minor: 1, major: 2 }

/** Why publishing `to` after `from` with this diff is refused, or '' when it is fine. */
export function semverProblem(from: Version, to: Version, d: ApiDiff, taken: string[] = []): string {
  const need = neededBump(d, from)
  const got = bumpOf(from, to)
  // on 0.x, a minor bump is the breaking bump
  const effective = from.major === 0 && need === 'minor' ? 'major' : need
  if (RANK[got] >= RANK[effective]) return ''
  const lines: string[] = []
  for (const r of d.removed) lines.push(`  removed  ${r}`)
  for (const c of d.changed) lines.push(`  changed  ${c.was}\n       →   ${c.now}`)
  if (!lines.length) for (const a of d.added) lines.push(`  added    ${a}`)
  let next = suggest(from, need)
  // the suggestion is a version nobody has published yet (2.0.0 taken → 3.0.0)
  while (taken.includes(next)) next = suggest(mustVersion(next), need === 'patch' ? 'patch' : need === 'minor' && from.major > 0 ? 'minor' : 'major')
  return `${showVersion(to)} is a ${got === 'none' ? 'version that is not above ' + showVersion(from) : got + ' release'}, but the public API changed since ${showVersion(from)}:\n${lines.join('\n')}\npublish it as ${next} (or put the old items back)`
}

export function suggest(from: Version, need: Bump): string {
  if (need === 'major') return `${from.major + 1}.0.0`
  if (need === 'minor') return from.major === 0 ? `0.${from.minor + 1}.0` : `${from.major}.${from.minor + 1}.0`
  return `${from.major}.${from.minor}.${from.patch + 1}`
}
