// EIP-8004 ("Trustless Agents") registration files for deployed Tin agents.
// Spec: https://eips.ethereum.org/EIPS/eip-8004 (read 2026-11-16). What this file implements:
//   - the agent registration file (type `…#registration-v1`, name, description, image, services[],
//     x402Support, active, registrations[], supportedTrust[]) — one per agent, served at
//     https://<host>/agents/<Name>/registration.json; that URL is the agentURI an Identity Registry points at;
//   - the optional endpoint-domain verification file https://<host>/.well-known/agent-registration.json,
//     which must hold at least a `registrations` list (we serve every agent's registrations on the host);
//   - a validator used by the tests, `tin deploy` and the control plane, so a malformed file never ships.
// On-chain registration (`register(agentURI)` on an Identity Registry, ERC-721) is opt-in and testnet only;
// it is not part of this file. Nothing here talks to a chain.

export const REGISTRATION_TYPE = 'https://eips.ethereum.org/EIPS/eip-8004#registration-v1'
export const MCP_VERSION = '2025-06-18'

/** `{namespace}:{chainId}:{identityRegistry}` with namespace eip155 (EVM chains). */
export const AGENT_REGISTRY = /^eip155:[1-9][0-9]*:0x[0-9a-fA-F]{40}$/

export type Registration = { agentId: number; agentRegistry: string }
export type Service = { name: string; endpoint: string; version?: string; [k: string]: unknown }
export type RegistrationFile = {
  type: typeof REGISTRATION_TYPE
  name: string
  description: string
  image?: string
  services: Service[]
  x402Support?: boolean
  active?: boolean
  registrations: Registration[]
  supportedTrust?: string[]
  [k: string]: unknown
}

export type AgentInfo = {
  name: string
  /** The agent's /// doc, if it has one. */
  doc?: string
  /** Whether the deployment serves `/mcp` with this agent as a tool. */
  mcp?: boolean
  /** Whether `/agents/<Name>/ws` is served (needs a target that holds WebSockets). */
  ws?: boolean
  /** On-chain registrations, once the owner ran `tin deploy --register`. */
  registrations?: Registration[]
}

export function agentPath(name: string): string {
  return `/agents/${encodeURIComponent(name)}`
}

export function registrationPath(name: string): string {
  return `${agentPath(name)}/registration.json`
}

export const WELL_KNOWN_PATH = '/.well-known/agent-registration.json'

/** The registration file for one agent on `origin` (e.g. https://happy-otter-k3m9.tin.ad). */
export function registrationFile(origin: string, a: AgentInfo, active = true): RegistrationFile {
  const base = origin.replace(/\/+$/, '')
  const http = `${base}${agentPath(a.name)}`
  const how = `POST ${agentPath(a.name)} with {"prompt": "..."}; the answer streams as Server-Sent Events.` +
    (a.ws ? ` WebSocket: ${agentPath(a.name)}/ws.` : '') + (a.mcp ? ' MCP: /mcp.' : '')
  const services: Service[] = [{ name: 'web', endpoint: http }]
  if (a.mcp) services.push({ name: 'MCP', endpoint: `${base}/mcp`, version: MCP_VERSION })
  return {
    type: REGISTRATION_TYPE,
    name: a.name,
    description: `${(a.doc ?? '').trim() || `A Tin agent named ${a.name}.`} ${how} Built with Tin (https://tin.ad/docs/).`,
    image: `${http}/image.svg`,
    services,
    x402Support: false,
    active,
    registrations: a.registrations ?? [],
    supportedTrust: [],
  }
}

/** The endpoint-domain verification file: every registration of every agent on this host. */
export function wellKnownFile(agents: AgentInfo[]): { registrations: Registration[] } {
  return { registrations: agents.flatMap((a) => a.registrations ?? []) }
}

/** A small square image for ERC-721 apps: the agent's initial on Tin's colours. */
export function agentImage(name: string): string {
  const ch = (name.match(/[A-Za-z0-9]/)?.[0] ?? 'T').toUpperCase()
  return `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 64 64" width="256" height="256"><rect width="64" height="64" rx="12" fill="#1f2328"/><text x="32" y="43" font-family="system-ui,sans-serif" font-size="30" font-weight="700" text-anchor="middle" fill="#e9eef3">${ch}</text></svg>`
}

export type Problem = { path: string; message: string; level: 'error' | 'warning' }

const isUri = (s: unknown) => typeof s === 'string' && /^(https?:\/\/[^\s]+|ipfs:\/\/[^\s]+|data:[^\s]+)$/.test(s)

/** Check a registration file against EIP-8004. Errors break the spec's MUSTs; warnings its SHOULDs. */
export function validateRegistration(v: unknown): Problem[] {
  const out: Problem[] = []
  const err = (path: string, message: string) => out.push({ path, message, level: 'error' })
  const warn = (path: string, message: string) => out.push({ path, message, level: 'warning' })
  if (!v || typeof v !== 'object' || Array.isArray(v)) return [{ path: '', message: 'must be a JSON object', level: 'error' }]
  const r = v as Record<string, unknown>
  if (r.type !== REGISTRATION_TYPE) err('type', `must be "${REGISTRATION_TYPE}"`)
  if (typeof r.name !== 'string' || !r.name.trim()) err('name', 'must be a non-empty string')
  if (typeof r.description !== 'string') err('description', 'must be a string')
  else if (!r.description.trim()) warn('description', 'should say what the agent does')
  if (r.image === undefined) warn('image', 'should be present for ERC-721 apps')
  else if (!isUri(r.image)) err('image', 'must be a URI (https://, ipfs:// or data:)')
  if (!Array.isArray(r.services)) err('services', 'must be an array')
  else r.services.forEach((s, i) => {
    const p = `services[${i}]`
    if (!s || typeof s !== 'object') return err(p, 'must be an object')
    const e = s as Record<string, unknown>
    if (typeof e.name !== 'string' || !e.name) err(`${p}.name`, 'must be a non-empty string')
    if (typeof e.endpoint !== 'string' || !e.endpoint) err(`${p}.endpoint`, 'must be a non-empty string')
    else if (['web', 'A2A', 'MCP'].includes(e.name as string) && !/^https:\/\//.test(e.endpoint)) err(`${p}.endpoint`, `${e.name} endpoints must be https:// URLs`)
    if (e.version !== undefined && typeof e.version !== 'string') err(`${p}.version`, 'must be a string')
    if (['A2A', 'MCP'].includes(e.name as string) && e.version === undefined) warn(`${p}.version`, 'should be set')
  })
  for (const k of ['x402Support', 'active'] as const) if (r[k] !== undefined && typeof r[k] !== 'boolean') err(k, 'must be a boolean')
  if (!Array.isArray(r.registrations)) {
    if (r.registrations === undefined) warn('registrations', 'should list at least one registration')
    else err('registrations', 'must be an array')
  } else {
    if (r.registrations.length === 0) warn('registrations', 'should list at least one registration (empty until registered on a chain)')
    r.registrations.forEach((g, i) => checkRegistration(g, `registrations[${i}]`, err))
  }
  if (r.supportedTrust !== undefined) {
    if (!Array.isArray(r.supportedTrust) || r.supportedTrust.some((t) => typeof t !== 'string')) err('supportedTrust', 'must be an array of strings')
  }
  return out
}

/** Check the /.well-known/agent-registration.json file: a `registrations` list at least. */
export function validateWellKnown(v: unknown): Problem[] {
  const out: Problem[] = []
  const err = (path: string, message: string) => out.push({ path, message, level: 'error' })
  if (!v || typeof v !== 'object' || Array.isArray(v)) return [{ path: '', message: 'must be a JSON object', level: 'error' }]
  const r = (v as Record<string, unknown>).registrations
  if (!Array.isArray(r)) err('registrations', 'must be an array')
  else r.forEach((g, i) => checkRegistration(g, `registrations[${i}]`, err))
  return out
}

function checkRegistration(g: unknown, p: string, err: (path: string, m: string) => void) {
  if (!g || typeof g !== 'object') return err(p, 'must be an object')
  const e = g as Record<string, unknown>
  if (typeof e.agentId !== 'number' || !Number.isSafeInteger(e.agentId) || e.agentId < 0) err(`${p}.agentId`, 'must be a non-negative integer (the ERC-721 tokenId)')
  if (typeof e.agentRegistry !== 'string' || !AGENT_REGISTRY.test(e.agentRegistry)) err(`${p}.agentRegistry`, 'must be "eip155:<chainId>:<0x registry address>"')
}

/** Is the domain verified for an on-chain agent? (the spec's check, given the fetched well-known file) */
export function domainVerifies(wellKnown: unknown, reg: Registration): boolean {
  if (validateWellKnown(wellKnown).length) return false
  return (wellKnown as { registrations: Registration[] }).registrations
    .some((g) => g.agentId === reg.agentId && g.agentRegistry.toLowerCase() === reg.agentRegistry.toLowerCase())
}

// ---- on-chain registration (opt-in, testnets only) --------------------------------------------------------
// Identity Registry addresses from https://github.com/erc-8004/erc-8004-contracts (README, read 2026-11-16).
// Only testnets: tin never helps spend real funds.

export const TESTNETS: Record<string, { chainId: number; rpc: string; registry: string; explorer: string }> = {
  'base-sepolia': { chainId: 84532, rpc: 'https://sepolia.base.org', registry: '0x8004A818BFB912233c491871b3d84c89A494BD9e', explorer: 'https://sepolia.basescan.org' },
  sepolia: { chainId: 11155111, rpc: 'https://ethereum-sepolia-rpc.publicnode.com', registry: '0x8004A818BFB912233c491871b3d84c89A494BD9e', explorer: 'https://sepolia.etherscan.io' },
}

export function agentRegistryId(chain: string): string {
  const c = TESTNETS[chain]
  if (!c) throw new Error(`unknown chain '${chain}' (testnets: ${Object.keys(TESTNETS).join(', ')})`)
  return `eip155:${c.chainId}:${c.registry}`
}

/** Keccak-256 (the pre-NIST padding Ethereum uses), for function selectors. */
export function keccak256(data: Uint8Array): Uint8Array {
  const RC = [1n, 0x8082n, 0x800000000000808an, 0x8000000080008000n, 0x808bn, 0x80000001n, 0x8000000080008081n, 0x8000000000008009n, 0x8an, 0x88n,
    0x80008009n, 0x8000000an, 0x8000808bn, 0x800000000000008bn, 0x8000000000008089n, 0x8000000000008003n, 0x8000000000008002n, 0x8000000000000080n,
    0x800an, 0x800000008000000an, 0x8000000080008081n, 0x8000000000008080n, 0x80000001n, 0x8000000080008008n]
  const R = [0, 1, 62, 28, 27, 36, 44, 6, 55, 20, 3, 10, 43, 25, 39, 41, 45, 15, 21, 8, 18, 2, 61, 56, 14]
  const M = (1n << 64n) - 1n
  const rot = (x: bigint, n: number) => (n === 0 ? x : ((x << BigInt(n)) | (x >> BigInt(64 - n))) & M)
  const s = new Array<bigint>(25).fill(0n)
  const rate = 136
  const padded = new Uint8Array(Math.ceil((data.length + 1) / rate) * rate)
  padded.set(data)
  padded[data.length] ^= 0x01
  padded[padded.length - 1] ^= 0x80
  for (let off = 0; off < padded.length; off += rate) {
    for (let i = 0; i < rate / 8; i++) {
      let w = 0n
      for (let b = 7; b >= 0; b--) w = (w << 8n) | BigInt(padded[off + i * 8 + b])
      s[i] ^= w
    }
    for (let round = 0; round < 24; round++) {
      const C = [0, 1, 2, 3, 4].map((x) => s[x] ^ s[x + 5] ^ s[x + 10] ^ s[x + 15] ^ s[x + 20])
      for (let x = 0; x < 5; x++) {
        const D = C[(x + 4) % 5] ^ rot(C[(x + 1) % 5], 1)
        for (let y = 0; y < 25; y += 5) s[x + y] ^= D
      }
      const B = new Array<bigint>(25)
      for (let x = 0; x < 5; x++) for (let y = 0; y < 5; y++) B[y + 5 * ((2 * x + 3 * y) % 5)] = rot(s[x + 5 * y], R[x + 5 * y])
      for (let x = 0; x < 5; x++) for (let y = 0; y < 5; y++) s[x + 5 * y] = B[x + 5 * y] ^ (~B[((x + 1) % 5) + 5 * y] & M & B[((x + 2) % 5) + 5 * y])
      s[0] ^= RC[round]
    }
  }
  const out = new Uint8Array(32)
  for (let i = 0; i < 4; i++) for (let b = 0; b < 8; b++) out[i * 8 + b] = Number((s[i] >> BigInt(8 * b)) & 0xffn)
  return out
}

const hex = (b: Uint8Array) => Array.from(b, (x) => x.toString(16).padStart(2, '0')).join('')
export function selector(signature: string): string {
  return '0x' + hex(keccak256(new TextEncoder().encode(signature)).subarray(0, 4))
}

/** ABI calldata for `register(string agentURI)`. */
export function registerCalldata(agentURI: string): string {
  const bytes = new TextEncoder().encode(agentURI)
  const word = (n: number | bigint) => BigInt(n).toString(16).padStart(64, '0')
  const data = hex(bytes).padEnd(Math.ceil(bytes.length / 32) * 64, '0')
  return selector('register(string)') + word(32) + word(bytes.length) + data
}

/** ABI calldata for `tokenURI(uint256)`, the agentURI of an agentId. */
export function tokenUriCalldata(agentId: number): string {
  return selector('tokenURI(uint256)') + BigInt(agentId).toString(16).padStart(64, '0')
}

/** Decode an ABI-encoded single `string` return value. */
export function decodeString(result: string): string {
  const h = result.replace(/^0x/, '')
  if (h.length < 128) throw new Error('not an ABI string')
  const off = Number(BigInt('0x' + h.slice(0, 64))) * 2
  const len = Number(BigInt('0x' + h.slice(off, off + 64)))
  const body = h.slice(off + 64, off + 64 + len * 2)
  return new TextDecoder().decode(Uint8Array.from(body.match(/../g) ?? [], (x) => parseInt(x, 16)))
}

/** Ask the chain what agentURI an agentId has (eth_call tokenURI). */
export async function onChainAgentURI(chain: string, agentId: number, fetchFn: typeof fetch = fetch): Promise<string> {
  const c = TESTNETS[chain]
  if (!c) throw new Error(`unknown chain '${chain}'`)
  const r = await fetchFn(c.rpc, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'eth_call', params: [{ to: c.registry, data: tokenUriCalldata(agentId) }, 'latest'] }) })
  const j = await r.json() as { result?: string; error?: { message: string } }
  if (!j.result || j.result === '0x') throw new Error(j.error?.message ?? `agentId ${agentId} has no agentURI on ${chain}`)
  return decodeString(j.result)
}
