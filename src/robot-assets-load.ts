// Fetches a robot's MuJoCo files (src/robot-assets.ts) on first use and checks every byte against its
// pinned SHA-256: a file that does not match is refused, never loaded. Browser-safe (fetch +
// crypto.subtle); a host may pass a store to keep the files between runs (Node: ~/.tin/cache, see
// nodeAssetStore in src/robot-mujoco-node.ts; the browser: the Cache API or nothing).

import { MENAGERIE_RAW, ROBOT_ASSETS, type RobotAssets } from './robot-assets.ts'
import { ROBOTS } from './robots.ts'

export interface AssetStore {
  get(key: string): Promise<Uint8Array | undefined>
  put(key: string, bytes: Uint8Array): Promise<void>
}

export type Fetcher = (url: string) => Promise<Uint8Array>

const defaultFetch: Fetcher = async (url) => {
  const r = await fetch(url)
  if (!r.ok) throw new Error(`${url}: HTTP ${r.status}`)
  return new Uint8Array(await r.arrayBuffer())
}

export async function sha256hex(bytes: Uint8Array): Promise<string> {
  const d = new Uint8Array(await globalThis.crypto.subtle.digest('SHA-256', bytes as Uint8Array<ArrayBuffer>))
  let s = ''
  for (const b of d) s += b.toString(16).padStart(2, '0')
  return s
}

/** The asset list for a registry id or alias, or undefined when the MuJoCo world has none for it. */
export function robotAssets(idOrAlias: string): RobotAssets | undefined {
  const desc = ROBOTS.find((r) => r.id === idOrAlias || r.aliases.includes(idOrAlias))
  return ROBOT_ASSETS.find((a) => a.id === (desc?.id ?? idOrAlias))
}

/** Every file of the robot's scene, verified: path (relative to its folder) → bytes. */
export async function loadRobotFiles(a: RobotAssets, opts: { store?: AssetStore, fetch?: Fetcher } = {}): Promise<Map<string, Uint8Array>> {
  const get = opts.fetch ?? defaultFetch
  const files = new Map<string, Uint8Array>()
  await Promise.all(a.files.map(async ([path, sha, size]) => {
    const key = `${a.dir}/${path}@${sha}`
    let bytes = await opts.store?.get(key)
    if (bytes && (await sha256hex(bytes)) !== sha) bytes = undefined // a damaged cache entry is fetched again
    if (!bytes) {
      bytes = await get(MENAGERIE_RAW + a.dir + '/' + path)
      const got = await sha256hex(bytes)
      if (got !== sha || bytes.length !== size) throw new Error(`robot asset ${a.dir}/${path}: expected sha256 ${sha} (${size} bytes), got ${got} (${bytes.length} bytes); refusing to load it`)
      await opts.store?.put(key, bytes)
    }
    files.set(path, bytes)
  }))
  return files
}
