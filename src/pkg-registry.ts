// The CLI side of the tin.ad registry: metadata and archives over HTTPS, a content-addressed cache in ~/.tin/cache, the
// signature check, and unpacking. Nothing a package contains ever runs here: installing is hash, check, write files.
//
// Offline: archives are found by sha256 in the cache, so a locked project installs with no network at all; metadata
// (needed only to pick versions) falls back to the last copy fetched.

import { createHash, createPublicKey, verify } from 'node:crypto'
import { existsSync, mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs'
import { homedir } from 'node:os'
import { dirname, join } from 'node:path'
import { packable, unpack } from './pkg-archive.ts'
import { parseToml } from './toml.ts'

/** The registry's Ed25519 public key (GET https://api.tin.ad/pkg/v1/key), pinned so a mirror or proxy can't forge rows. */
export const REGISTRY_KEY_X = 'sAK3arOJrdS0xaIkVpFyMOipwYlekirACYaOkNm_A-s'
export const DEFAULT_REGISTRY = 'https://api.tin.ad'

export const registryUrl = (): string => (process.env.TIN_REGISTRY ?? DEFAULT_REGISTRY).replace(/\/+$/, '')
export const tinHome = (): string => process.env.TIN_HOME ?? join(homedir(), '.tin')
const cacheDir = () => join(tinHome(), 'cache', 'pkg')

export interface RemoteVersion {
  version: string
  sha256: string
  deps: Record<string, string>
  caps: string[]
  yanked: boolean
  signature: string
  signed: string
  publisher: string
}
export interface RemotePackage {
  name: string
  latest: string
  description: string
  versions: RemoteVersion[]
}

export class RegistryError extends Error {}

const enc = (name: string) => name.split('/').map(encodeURIComponent).join('/')
const metaFile = (name: string) => join(cacheDir(), 'meta', name.replace('/', '__') + '.json')

async function get(path: string): Promise<Response> {
  try {
    return await fetch(registryUrl() + path, { headers: { 'user-agent': 'tin', accept: 'application/json' }, signal: AbortSignal.timeout(20_000) })
  } catch (e) {
    throw new RegistryError(`cannot reach the registry at ${registryUrl()} (${(e as Error).message}); use tin install --offline to install from ~/.tin/cache`)
  }
}

/** A signature over `signed`, and `signed` names this name, version and sha256. */
export function verifyRow(name: string, v: RemoteVersion): void {
  const lines = v.signed.split('\n')
  const [tag, n, ver, sha] = lines
  if (tag !== 'tinpm-v1' || n !== name || ver !== v.version || sha !== v.sha256 || lines[9] !== JSON.stringify(v.caps)) throw new RegistryError(`${name}@${v.version}: the registry's signed record does not match what it lists; refusing it`)
  const x = process.env.TIN_REGISTRY_KEY ?? REGISTRY_KEY_X
  const key = createPublicKey({ key: { kty: 'OKP', crv: 'Ed25519', x }, format: 'jwk' })
  const sig = Buffer.from(v.signature.replace(/-/g, '+').replace(/_/g, '/'), 'base64')
  if (!verify(null, Buffer.from(v.signed), key, sig)) throw new RegistryError(`${name}@${v.version}: the registry signature does not verify (wrong registry key, or the record was changed in transit); refusing it`)
}

/** A package's versions: from the registry (and saved for offline use), or the saved copy when offline. */
export async function packageInfo(name: string, o: { offline?: boolean } = {}): Promise<RemotePackage> {
  const file = metaFile(name)
  const saved = () => {
    if (!existsSync(file)) throw new RegistryError(`${name}: not in the offline cache (~/.tin/cache); run tin install once with the network`)
    return JSON.parse(readFileSync(file, 'utf8')) as RemotePackage
  }
  if (o.offline) return saved()
  let r: Response
  try {
    r = await get(`/pkg/v1/p/${enc(name)}`)
  } catch (e) {
    if (existsSync(file)) return saved()
    throw e
  }
  if (r.status === 404) {
    // a 404 for the package, or a server with no registry at all (an older or self-hosted tin.ad): tell them apart
    const body = (await r.json().catch(() => ({}))) as { error?: string }
    if (/no (registry )?route/.test(body.error ?? '') || !body.error) throw new RegistryError(`${registryUrl()} has no package registry (it answered 404 for /pkg/v1); set TIN_REGISTRY to one that has`)
    throw new RegistryError(`no package named ${name} on ${registryUrl().replace(/^https?:\/\//, '')}; tin search <words> finds packages`)
  }
  if (!r.ok) throw new RegistryError(`the registry answered ${r.status} for ${name}: ${(await r.text()).slice(0, 300)}`)
  const body = (await r.json()) as RemotePackage
  for (const v of body.versions) verifyRow(name, v)
  mkdirSync(dirname(file), { recursive: true })
  writeFileSync(file, JSON.stringify(body))
  return body
}

const sha256 = (b: Uint8Array) => createHash('sha256').update(b).digest('hex')

/** The archive with this sha256: from the cache, or downloaded (then checked and cached). */
export async function archive(name: string, sha: string, o: { offline?: boolean } = {}): Promise<Uint8Array> {
  if (!/^[0-9a-f]{64}$/.test(sha)) throw new RegistryError(`${name}: ${sha} is not a sha256`)
  const file = join(cacheDir(), `${sha}.tar`)
  if (existsSync(file)) {
    const b = new Uint8Array(readFileSync(file))
    if (sha256(b) === sha) return b
    rmSync(file) // a damaged cache entry: fetch it again
  }
  if (o.offline) throw new RegistryError(`${name}: archive ${sha.slice(0, 12)} is not in ~/.tin/cache; run tin install once with the network`)
  const r = await get(`/pkg/v1/blob/${sha}?for=${encodeURIComponent(name)}`)
  if (!r.ok) throw new RegistryError(`${name}: the registry answered ${r.status} for archive ${sha.slice(0, 12)}`)
  const b = new Uint8Array(await r.arrayBuffer())
  if (sha256(b) !== sha) throw new RegistryError(`${name}: the archive downloaded does not have sha256 ${sha.slice(0, 12)}…; refusing it (try again; if it repeats, report it)`)
  mkdirSync(cacheDir(), { recursive: true })
  writeFileSync(file + '.part', b)
  renameSync(file + '.part', file)
  return b
}

/** Write an archive's files into `dir` (replacing it): every entry checked again, nothing run. */
export function extract(tar: Uint8Array, dir: string): Record<string, string> {
  const files = unpack(tar)
  const toml = files.find((f) => f.path === 'tin.toml')
  const include = toml ? ((parseToml(new TextDecoder().decode(toml.data)).package as Record<string, unknown> | undefined)?.include as string[] | undefined) ?? [] : []
  const tmp = dir + '.tmp-' + process.pid
  rmSync(tmp, { recursive: true, force: true })
  const sources: Record<string, string> = {}
  for (const f of files) {
    if (!packable(f.path, include)) throw new RegistryError(`archive entry ${f.path} is not a package file; refusing it`)
    const out = join(tmp, f.path)
    mkdirSync(dirname(out), { recursive: true })
    writeFileSync(out, f.data)
    if (f.path.endsWith('.tin')) sources[f.path] = new TextDecoder().decode(f.data)
  }
  rmSync(dir, { recursive: true, force: true })
  mkdirSync(dirname(dir), { recursive: true })
  renameSync(tmp, dir)
  return sources
}
