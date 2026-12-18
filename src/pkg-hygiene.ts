// Package hygiene: tin remove, tin why, tin outdated, and tin update with a capability diff.
//
// A dependency's capabilities are compiled facts, not a scan for suspicious strings: each .tin file of the package is
// compiled (with an empty main beside it), and every function the package itself defines is followed to the host
// calls it can reach (src/caps.ts). `tin update` compares them before and after the move and keeps the old lock
// unless --yes when a package gains one, naming the function that reaches it.

import { existsSync, mkdirSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { execFileSync } from 'node:child_process'
import { join, relative, resolve } from 'node:path'
import { install, LOCK, MANIFEST, packagePath, readLock, readManifest, writeManifest, type InstallResult, type Locked } from './pkg.ts'

/** capability → where the package first reaches it ("fetchAll in parse.tin:41") */
export type PkgCaps = Map<string, string>

function tinFiles(dir: string): string[] {
  const out: string[] = []
  const walk = (d: string) => {
    for (const name of readdirSync(d).sort()) {
      if (name.startsWith('.') || name === 'node_modules' || name === 'deps') continue
      const p = join(d, name)
      if (statSync(p).isDirectory()) walk(p)
      else if (name.endsWith('.tin')) out.push(p)
    }
  }
  walk(dir)
  return out
}

const lineOf = (text: string, at: number) => text.slice(0, at).split('\n').length

/** What the package's own functions can do: compiled, then followed through every call. Throws when it does not compile. */
export async function packageCaps(root: string, name: string): Promise<PkgCaps> {
  const { compile } = await import('./compiler.ts')
  const { bundle } = await import('./modules.ts')
  const l = (readLock(root) ?? []).find((x) => x.name === name)
  const dir = resolve(l?.source.startsWith('path+') ? resolve(root, l.source.slice(5)) : packagePath(root, { name }))
  const caps: PkgCaps = new Map()
  const scratch = join(root, '.tin', `caps-${process.pid}`)
  mkdirSync(scratch, { recursive: true })
  try {
    for (const file of tinFiles(dir)) {
      if (file.endsWith('.test.tin')) continue
      const src = readFileSync(file, 'utf8')
      // a file with its own main (an example) compiles as it is; a library file beside an empty main
      const own = /^fn main\(\)/m.test(src)
      const main = own ? file : join(scratch, 'main.tin')
      if (!own) writeFileSync(main, `import ${JSON.stringify(relative(scratch, file).split('\\').join('/'))}\n\nfn main() {}\n`)
      const joined = bundle(main, readFileSync(main, 'utf8'))
      let r: ReturnType<typeof compile>
      try {
        r = compile(joined.src, main, { segments: joined.segments, tests: true })
      } catch (e) {
        throw new Error(`${relative(dir, file)} does not compile: ${String((e as Error).message).split('\n')[0]}`)
      }
      const c = r.capabilities
      // a program of one file has no segments: it is its own (a package of one file with its own main is looked at too)
      const segments = joined.segments.length ? joined.segments : [{ file: main, start: 0, end: joined.src.length }]
      const fileAt = (s: number) => segments.find((g) => s >= g.start && s <= g.end)
      for (const fn of c.prog.funcs) {
        if (!fn.user || !fn.span || fn.name === 'main') continue
        const seg = fileAt(fn.span.s)
        if (!seg) continue
        const abs = resolve(seg.file)
        if (!abs.startsWith(dir + '/')) continue
        const reached = [...c.reach([fn], false).keys()]
        for (const cap of c.capabilities(reached)) {
          if (caps.has(cap)) continue
          const text = joined.src.slice(seg.start, seg.end)
          caps.set(cap, `${fn.label ?? fn.name.replace(/(\$fn\d+)+$/, '')} in ${relative(dir, abs)}:${lineOf(text, fn.span.s - seg.start)}`)
        }
      }
    }
  } finally {
    rmSync(scratch, { recursive: true, force: true })
  }
  return caps
}

/** Why a package is installed: each chain from tin.toml to it ("tin.toml → web → json"). */
export function why(root: string, name: string): string[][] {
  const out: string[][] = []
  const walk = (base: string, chain: string[], seen: Set<string>) => {
    if (!existsSync(join(base, MANIFEST))) return
    for (const d of readManifest(base).dependencies) {
      if (seen.has(d.name)) continue
      const next = [...chain, d.name]
      if (d.name === name) out.push(next)
      else {
        const dir = d.path ? resolve(base, d.path) : packagePath(root, { name: d.name })
        if (existsSync(dir)) walk(dir, next, new Set([...seen, d.name]))
      }
    }
  }
  walk(root, [MANIFEST], new Set())
  return out
}

/** tin remove <name>: off tin.toml, out of tin.lock and .tin/pkgs (unless another package still needs it). */
export async function remove(root: string, name: string): Promise<{ result: InstallResult; stillNeeded: string[][] }> {
  const m = readManifest(root)
  if (!m.dependencies.some((d) => d.name === name)) {
    const chains = why(root, name)
    throw new Error(chains.length ? `'${name}' is not in ${MANIFEST}: it comes with ${chains.map((c) => c.slice(1, -1).join(' → ')).join(' and ')}; remove that instead` : `no package '${name}' in ${MANIFEST}`)
  }
  writeManifest(root, { ...m, dependencies: m.dependencies.filter((d) => d.name !== name) })
  const result = await install(root)
  const stillNeeded = why(root, name)
  if (!result.locked.some((l) => l.name === name)) rmSync(join(root, '.tin', 'pkgs', name), { recursive: true, force: true })
  return { result, stillNeeded }
}

function lsRemote(url: string, ref: string, root: string): string | undefined {
  const abs = /^[a-z+]+:\/\//.test(url) || /^[\w.-]+@/.test(url) ? url : resolve(root, url)
  const out = execFileSync('git', ['ls-remote', abs, ref], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'], env: { ...process.env, GIT_TERMINAL_PROMPT: '0' } })
  const lines = out.trim().split('\n').filter(Boolean).map((l) => l.split('\t'))
  // a tag: its peeled commit (refs/tags/x^{}) if annotated
  const peeled = lines.find((l) => l[1].endsWith('^{}'))
  return (peeled ?? lines[0])?.[0]
}

export interface Outdated {
  name: string
  locked: string
  latest?: string
  /** "pinned" (rev is a commit), "path", or why the remote could not be asked */
  note?: string
}

/** tin outdated: each git dependency's locked commit against the newest on the ref it tracks. */
export function outdated(root: string): Outdated[] {
  const lock = new Map((readLock(root) ?? []).map((l) => [l.name, l]))
  const out: Outdated[] = []
  for (const d of readManifest(root).dependencies) {
    const l = lock.get(d.name)
    if (!d.git) {
      out.push({ name: d.name, locked: '', note: 'path' })
      continue
    }
    const locked = l?.commit ?? ''
    if (d.rev && /^[0-9a-f]{40}$/.test(d.rev)) {
      out.push({ name: d.name, locked, note: 'pinned' })
      continue
    }
    try {
      const latest = lsRemote(d.git, d.rev ?? 'HEAD', root)
      out.push({ name: d.name, locked, ...(latest ? { latest } : { note: `no ref ${d.rev ?? 'HEAD'}` }) })
    } catch (e) {
      out.push({ name: d.name, locked, note: String((e as Error).message).trim().split('\n').pop() })
    }
  }
  return out
}

export interface CapsChange {
  name: string
  from: string
  to: string
  gained: [string, string][]
  lost: string[]
}

/**
 * tin update [names]: move git packages to the newest commit of their ref, with a capability diff of each. When a
 * package gains a capability and `yes` is not set, the old tin.lock and checkouts are put back.
 */
export async function update(root: string, names: string[], yes: boolean): Promise<{ changes: CapsChange[]; applied: boolean; result: InstallResult }> {
  const m = readManifest(root)
  for (const n of names) if (!m.dependencies.some((d) => d.name === n) && !(readLock(root) ?? []).some((l) => l.name === n)) throw new Error(`no package '${n}' in ${MANIFEST}`)
  const before = readLock(root) ?? []
  const lockText = existsSync(join(root, LOCK)) ? readFileSync(join(root, LOCK), 'utf8') : undefined
  const targets = names.length ? names : before.filter((l) => l.commit || l.version).map((l) => l.name)
  const oldCaps = new Map<string, PkgCaps>()
  for (const l of before) if (targets.includes(l.name) && !l.version) oldCaps.set(l.name, await packageCaps(root, l.name).catch(() => new Map()))
  // registry packages: MVS never moves on its own, so tin update raises the minimum in tin.toml to the newest version
  // on the same line (like go get -u); install then compares capabilities (computed from the archives) and stops unless --yes
  const manifestText = readFileSync(join(root, MANIFEST), 'utf8')
  let raised = false
  for (const d of m.dependencies) {
    if (!d.registry || !targets.includes(d.name)) continue
    const { packageInfo } = await import('./pkg-registry.ts')
    const { compare, mustVersion, parseRange, satisfies } = await import('./pkg-semver.ts')
    const r = parseRange(d.registry)
    const best = (await packageInfo(d.name)).versions.filter((v) => !v.yanked && satisfies(mustVersion(v.version), r)).map((v) => mustVersion(v.version)).sort(compare).pop()
    if (best && compare(best, r.min) > 0 && !r.exact) {
      d.registry = `${d.registry.trim().startsWith('~') ? '~' : '^'}${best.major}.${best.minor}.${best.patch}${best.pre ? '-' + best.pre : ''}`
      raised = true
    }
  }
  if (raised) writeManifest(root, m)
  let result: InstallResult
  try {
    result = await install(root, { update: targets, allow: yes ? targets : [] })
  } catch (e) {
    writeFileSync(join(root, MANIFEST), manifestText)
    if (/would give packages more reach/.test((e as Error).message)) {
      // the registry gate stopped it: report it as a change, like a git package's, and keep everything as it was
      const changes: CapsChange[] = []
      for (const line of (e as Error).message.split('\n').filter((l) => / would add: /.test(l))) {
        const mm = /^\s*(\S+) (\S+) → (\S+) would add: (.*?)  \(it had: (.*)\)$/.exec(line)
        if (mm) changes.push({ name: mm[1], from: mm[2], to: mm[3], gained: mm[4].split(', ').map((c) => [c, 'its code, checked on install'] as [string, string]), lost: [] })
      }
      return { changes, applied: false, result: { locked: before, log: [] } }
    }
    throw e
  }
  /** put tin.lock back and check the old commits out again */
  const restore = async () => {
    if (lockText !== undefined) writeFileSync(join(root, LOCK), lockText)
    writeFileSync(join(root, MANIFEST), manifestText)
    await install(root)
  }
  const was = new Map(before.map((l) => [l.name, l]))
  const changes: CapsChange[] = []
  for (const l of result.locked) {
    const prev = was.get(l.name)
    const moved = !prev || prev.commit !== l.commit || prev.version !== l.version
    if (!moved || !targets.includes(l.name) && prev) continue
    if (l.version) {
      const had = prev?.caps ?? []
      changes.push({ name: l.name, from: prev?.version ?? 'new', to: l.version, gained: (l.caps ?? []).filter((c) => !had.includes(c)).map((c) => [c, 'its code, checked on install'] as [string, string]), lost: had.filter((c) => !(l.caps ?? []).includes(c)) })
      continue
    }
    let now: PkgCaps
    try {
      now = await packageCaps(root, l.name)
    } catch (e) {
      // what cannot be shown is not accepted either: without --yes the old lock comes back
      if (!yes) await restore()
      throw e
    }
    const old = oldCaps.get(l.name) ?? new Map()
    changes.push({
      name: l.name,
      from: prev?.commit?.slice(0, 7) ?? 'new',
      to: l.commit?.slice(0, 7) ?? '',
      gained: [...now].filter(([c]) => !old.has(c)).sort(([a], [b]) => a.localeCompare(b)),
      lost: [...old.keys()].filter((c) => !now.has(c)).sort(),
    })
  }
  const risky = changes.some((c) => c.gained.length)
  if (risky && !yes) {
    await restore()
    return { changes, applied: false, result }
  }
  return { changes, applied: true, result }
}

export const describeChange = (c: CapsChange): string =>
  `${c.name} ${c.from}→${c.to}: ` +
  (c.gained.length || c.lost.length
    ? [...c.gained.map(([cap, where]) => `NEW ${cap} (${where})`), ...c.lost.map((cap) => `no more ${cap}`)].join(', ')
    : 'same capabilities')

export type { Locked }
