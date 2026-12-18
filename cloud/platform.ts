// tin.ad platform: the control plane (api.tin.ad) and the runtime (<name>.tin.ad) as one web-standard handler.
// Everything Cloudflare-specific is behind `Deps` (storage, the isolate loader, rate limits), so this file runs
// in Node tests with in-memory fakes and in the `tin-cloud` Worker (cloud/worker.ts) with D1, KV and the Worker Loader.
//
// Tenancy (the security property):
//   - every deployment runs in its own isolate (Worker Loader), created with ONLY its own secrets in `env`;
//   - secrets are sealed with AES-GCM under a key derived from the platform key AND the deployment name, with the
//     name as associated data, so a row copied onto another deployment does not open;
//   - tenant code has no bindings to storage; its outbound fetch goes through `Outbound`, which refuses tin.ad
//     itself (no reaching the control plane or another tenant as the platform), plain http and private hosts;
//   - every control-plane call that touches a deployment needs that deployment's deploy key (only its SHA-256 is stored).

import { randomName, checkName } from '../src/cloud-names.ts'
import { registrationFile, wellKnownFile, agentImage, registrationPath, WELL_KNOWN_PATH, validateRegistration, agentRegistryId, TESTNETS, onChainAgentURI, type AgentInfo, type Registration } from '../src/eip8004.ts'
import { checkTarget, forTarget, type Manifest } from '../src/deploy.ts'
import { landingPage } from './landing.ts'
import { DESIGN_CSS } from './design.ts'
import { header as siteHeader, footer as siteFooter } from '../site/chrome.mjs'
import { mark } from '../site/brand.mjs'
import { type ObsStore, routeOf } from './obs.ts'
import { consoleRoutes, themeScript, THEME_PATH } from './console.ts'
import { themeHead } from '../site/theme.mjs'
import type { SpanStore } from './spans.ts'
import { pkgApi, type PkgDeps } from './pkg.ts'
import { pkgPage, PKG_THEME_PATH } from './pkg-pages.ts'
import { bearerSession, cookie, identify, newSessionToken, newState, ownerOf, CALLBACK_URL, GITHUB_CLIENT_ID, SESSION_RE, CI_RE, SESSION_TTL_MS, type GitHub, type Session } from './auth.ts'

export const ZONE = 'tin.ad'
/** Where tin.ad/docs/* is fetched from (Cloudflare Pages project tin-docs). */
export const DOCS_ORIGIN = 'https://tin-docs-ecf.pages.dev'
/** Where the tin.ad site pages are fetched from (Cloudflare Pages project tin-site, built from site/). */
export const SITE_ORIGIN = 'https://tin-site-224.pages.dev'
export const API_HOST = `api.${ZONE}`

export interface Limits {
  /** Anonymous deployments live this long. */
  anonTtlMs: number
  /** Upload size: wasm + manifest. */
  maxBundleBytes: number
  anonDeploysPerIpPerDay: number
  /** All live anonymous deployments together. */
  maxLiveAnon: number
  maxSecrets: number
  maxSecretBytes: number
  /** Log lines kept per deployment. */
  maxLogLines: number
  /** Requests one anonymous deployment may serve per UTC day. */
  anonRequestsPerDay: number
  /** Requests all tenant deployments together may serve per UTC day (the money cap). */
  globalRequestsPerDay: number
  /** Kept deployments one signed-in owner may have. */
  maxOwnedPerOwner: number
}

export const DEFAULT_LIMITS: Limits = {
  anonTtlMs: 24 * 3600_000,
  maxBundleBytes: 6 * 1024 * 1024,
  anonDeploysPerIpPerDay: 10,
  maxLiveAnon: 200,
  maxSecrets: 20,
  maxSecretBytes: 4096,
  maxLogLines: 1000,
  anonRequestsPerDay: 1000,
  globalRequestsPerDay: 50_000,
  maxOwnedPerOwner: 20,
}

export type LogLevel = 'info' | 'warn' | 'error'
export interface LogEntry { id: number; at: number; line: string; level: LogLevel; traceId: string }
export interface LogQuery { q?: string; level?: LogLevel; since?: number; until?: number; afterId?: number; traceId?: string; limit?: number }
/** A tenant output line's level: panics and errors are 'error', warnings 'warn'. */
export function levelOf(line: string): LogLevel {
  // the runtime's own request lines ("GET /x 404 3ms"): by status
  const st = /^(?:\S+Z )?(?:GET|POST|PUT|PATCH|DELETE|HEAD|OPTIONS) \S+ (\d{3})\b/.exec(line)
  if (st) return Number(st[1]) >= 500 ? 'error' : Number(st[1]) >= 400 ? 'warn' : 'info'
  return /\b(panic|error|crash|failed|exception)\b/i.test(line) ? 'error' : /\bwarn(ing)?\b/i.test(line) ? 'warn' : 'info'
}

export interface Deployment {
  name: string
  version: number
  /** `anon`, or `gh:<numeric GitHub user id>` for a signed-in owner (cloud/auth.ts). */
  owner: string
  keyHash: string
  ip: string
  createdAt: number
  updatedAt: number
  /** null = never (logged-in owners). */
  expiresAt: number | null
  manifest: Manifest
  /** Sealed JSON record of secret values, or null. */
  secrets: string | null
  secretNames: string[]
  /** On-chain EIP-8004 registrations by agent name, each checked against the chain when added. */
  registrations?: Record<string, Registration[]>
  /** Taken down by the operator (console → Operator): every request answers 451 with the reason. */
  killed?: { at: number; reason: string } | null
  /** The last versions (newest first, ≤ 20): what was deployed when; rollback targets (CONSOLE). */
  history?: VersionInfo[]
}

export interface VersionInfo { version: number; at: number; source: string; compiler: string; note?: string; /** the manifest's granted caps (older rows have none) */ caps?: string[] }
const MAX_HISTORY = 20
export function withHistory(d: Deployment, v: VersionInfo): VersionInfo[] {
  return [v, ...(d.history ?? []).filter((h) => h.version !== v.version)].slice(0, MAX_HISTORY)
}

/** What a tenant uploads: only the compiled module. The JavaScript around it is the platform's own. */
export interface Bundle {
  wasm: Uint8Array
  /** The manifest it was deployed with (stored next to the wasm since CONSOLE slice 5; older bundles have none). */
  manifest?: Manifest
}

/** The platform's runtime: server.js (createHandler) + tin/*.js, built from this repo by cloud/build.mjs. */
export interface Runtime {
  modules: Record<string, string>
  /** Precompiled wasm modules (base64) every tenant gets, e.g. std-models.wasm: the providers written in Tin. */
  wasm?: Record<string, string>
  /** Hash of the modules; part of every isolate id, so a platform update starts fresh isolates. */
  id: string
}

/** A custom section of a wasm binary, parsed by hand (Workers may not compile wasm from bytes). */
export function customSection(wasm: Uint8Array, name: string): Uint8Array | null {
  let i = 8
  const leb = () => { let r = 0, sh = 0, b: number; do { b = wasm[i++]; r |= (b & 0x7f) << sh; sh += 7 } while (b & 0x80 && i < wasm.length); return r >>> 0 }
  while (i < wasm.length) {
    const id = wasm[i++]
    const size = leb()
    const end = i + size
    if (end > wasm.length) return null
    if (id === 0) {
      const n = leb()
      const sname = dec.decode(wasm.subarray(i, i + n))
      if (sname === name) return wasm.subarray(i + n, end)
    }
    i = end
  }
  return null
}

interface MetaLite { agents: { name: string; description: string; code?: boolean; voice?: boolean }[]; imports?: string[]; externs?: unknown[] }

export interface Store {
  get(name: string): Promise<Deployment | null>
  put(d: Deployment): Promise<void>
  delete(name: string): Promise<void>
  putBundle(name: string, version: number, b: Bundle): Promise<void>
  getBundle(name: string, version: number, o?: { manifest?: boolean }): Promise<Bundle | null>
  deleteBundles(name: string): Promise<void>
  /** Deployments made from this IP since `since` (ms). */
  countByIp(ip: string, since: number): Promise<number>
  countLiveAnon(now: number): Promise<number>
  expired(now: number): Promise<string[]>
  appendLog(name: string, line: string, keep: number, meta?: { level?: LogLevel; traceId?: string }): Promise<void>
  logs(name: string, n: number): Promise<string[]>
  /** The console's log view: newest first, filtered (cloud/console.ts). */
  logEntries(name: string, q: LogQuery): Promise<LogEntry[]>
  /** Hostname mode 'pool': take a pre-provisioned name (its custom domain already exists), or null when empty. */
  takePooled(): Promise<string | null>
  /** Add one to a daily counter and return the new value (keys: a deployment name, or '*' for all of them). */
  bump(key: string, day: string): Promise<number>
  report(r: { url: string; reason: string; ip: string; at: number }): Promise<void>
  /** Hostname mode 'pool': claim this exact pooled name (a custom name reserved with cloud/pool.mjs --reserve). */
  takeNamed(name: string): Promise<boolean>
  /** Sessions by SHA-256 of the token (cloud/auth.ts). */
  putSession(hash: string, s: Session): Promise<void>
  getSession(hash: string): Promise<Session | null>
  deleteSession(hash: string): Promise<void>
  touchSession(hash: string, now: number): Promise<void>
  /** every session and CI token of an owner, with its hash (the Account page shows a prefix as the id) */
  sessionsOf(owner: string): Promise<(Session & { hash: string })[]>
  /** Deployments of one owner, newest first. */
  byOwner(owner: string): Promise<Deployment[]>
  /** The published CLI (cloud/publish-cli.mjs): `<version>.txt` manifests, `latest.txt`, and `tin-<version>.tgz`. */
  getCli(key: string): Promise<Uint8Array | null>
}

/** Runs a deployment's code. The Worker passes the Worker Loader; tests pass a fake. */
export type Loader = (id: string, code: TenantCode) => { fetch(req: Request): Promise<Response> }

export interface TenantCode {
  mainModule: string
  modules: Record<string, string | { wasm: ArrayBuffer } | { json: unknown }>
  /** The deployment's own secrets, nothing else. */
  secrets: Record<string, string>
  /** For logs and egress control. */
  name: string
}

export interface Deps {
  store: Store
  loader: Loader
  /** Platform key (Worker secret TIN_SEAL_KEY), ≥32 chars. */
  sealKey: string
  now?: () => number
  limits?: Limits
  /** 'wildcard': *.tin.ad reaches the Worker, any free name works. 'pool': only names from cloud/pool.mjs have DNS. */
  hostnames?: 'wildcard' | 'pool'
  runtime: Runtime
  /** The agentURI an agentId has on a testnet (eth_call tokenURI). Default: src/eip8004.ts onChainAgentURI. */
  chainAgentURI?: (chain: string, agentId: number) => Promise<string>
  /** Per-IP short-window limit (the Workers Rate Limiting binding); true = allowed. Absent = no per-IP limit. */
  ipLimit?: (ip: string) => Promise<boolean>
  /** GitHub for sign-in (cloud/auth.ts githubClient; tests pass a fake). Absent = sign-in answers 503. */
  github?: GitHub
  /** cloud/install.sh, served at https://tin.ad/install.sh. */
  installSh?: string
  /** Origin for tin.ad/docs/* (default DOCS_ORIGIN); tests point it elsewhere. */
  docsOrigin?: string
  /** Origin for the tin.ad site pages (cloud/worker.ts passes SITE_ORIGIN). Absent = the built-in one-page landing (tests, fallback). */
  siteOrigin?: string
  /** Observability records (cloud/obs.ts; D1 in the Worker). Absent = nothing is recorded. */
  obs?: ObsStore
  /** Tenant OpenTelemetry spans (cloud/spans.ts; D1 in the Worker). */
  spans?: SpanStore
  /** ctx.waitUntil: keeps a write alive after the response is sent. Absent = fire and forget (tests pass a collector). */
  waitUntil?: (p: Promise<unknown>) => void
  /** Live tail connections: how long one stays open (default 25 s) and how often it polls (default 1 s). */
  tailWindowMs?: number
  tailEveryMs?: number
  /** Platform-wide numbers for the operator view (cloud/ops.ts). */
  ops?: import('./ops.ts').OpsStore
  /** The console's stylesheet (cloud/build.mjs: docs/public/m.css tokens + cloud/console.ts CONSOLE_CSS). */
  consoleCss?: string
  /** The two web fonts, base64 by name, served under /console/f/ (cloud/build.mjs). */
  consoleFonts?: Record<string, string>
  /** The package registry (cloud/pkg.ts): api.tin.ad/pkg/v1. Absent = 503 on those routes. */
  pkg?: PkgDeps
}

// ---- small helpers ------------------------------------------------------------------------------------------

const enc = new TextEncoder()
const dec = new TextDecoder()

function b64u(bytes: Uint8Array): string {
  let s = ''
  for (const b of bytes) s += String.fromCharCode(b)
  return btoa(s).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '')
}
function unb64(s: string): Uint8Array {
  const t = atob(s.replace(/-/g, '+').replace(/_/g, '/'))
  const out = new Uint8Array(t.length)
  for (let i = 0; i < t.length; i++) out[i] = t.charCodeAt(i)
  return out
}

export async function sha256(s: string): Promise<string> {
  return b64u(new Uint8Array(await crypto.subtle.digest('SHA-256', enc.encode(s))))
}

export function newDeployKey(): string {
  return `tin_dk_${b64u(crypto.getRandomValues(new Uint8Array(32)))}`
}

async function nameKey(sealKey: string, name: string): Promise<CryptoKey> {
  const base = await crypto.subtle.importKey('raw', enc.encode(sealKey), 'HKDF', false, ['deriveKey'])
  return crypto.subtle.deriveKey({ name: 'HKDF', hash: 'SHA-256', salt: enc.encode('tin.ad secrets v1'), info: enc.encode(name) },
    base, { name: 'AES-GCM', length: 256 }, false, ['encrypt', 'decrypt'])
}

/** Seal a deployment's secrets: AES-GCM, key from (platform key, name), the name as associated data. */
export async function seal(sealKey: string, name: string, values: Record<string, string>): Promise<string> {
  const iv = crypto.getRandomValues(new Uint8Array(12))
  const ct = await crypto.subtle.encrypt({ name: 'AES-GCM', iv, additionalData: enc.encode(name) }, await nameKey(sealKey, name), enc.encode(JSON.stringify(values)))
  return `v1.${b64u(iv)}.${b64u(new Uint8Array(ct))}`
}

export async function unseal(sealKey: string, name: string, sealed: string): Promise<Record<string, string>> {
  const [v, iv, ct] = sealed.split('.')
  if (v !== 'v1') throw new Error('unknown seal version')
  const pt = await crypto.subtle.decrypt({ name: 'AES-GCM', iv: unb64(iv), additionalData: enc.encode(name) }, await nameKey(sealKey, name), unb64(ct))
  return JSON.parse(dec.decode(pt))
}

export const json = (body: unknown, status = 200, headers: Record<string, string> = {}) =>
  new Response(JSON.stringify(body, null, 2) + '\n', { status, headers: { 'content-type': 'application/json; charset=utf-8', 'access-control-allow-origin': '*', ...headers } })
export const fail = (status: number, error: string, fix?: string, headers: Record<string, string> = {}) => json(fix ? { error, fix } : { error }, status, headers)

/** The deployment a hostname names: `<name>.tin.ad` (one label only), else null. */
export function hostToName(host: string): string | null {
  const h = host.toLowerCase().replace(/:\d+$/, '').replace(/\.$/, '')
  if (!h.endsWith(`.${ZONE}`)) return null
  const label = h.slice(0, -ZONE.length - 1)
  return /^[a-z0-9-]{1,63}$/.test(label) ? label : null
}

export function urlOf(name: string): string {
  return `https://${name}.${ZONE}`
}

/** The tenant's main module: loads the SERVE contract's createHandler with its wasm and manifest. */
export const TENANT_MAIN = `import { createHandler, useModelsModule, Tracer, telemetryFromEnv } from './server.js'
import wasm from './app.wasm'
import models from './std-models.wasm'
// Workers may not compile wasm from bytes: the model providers written in Tin arrive compiled, like app.wasm
useModelsModule(models)
let h, lastCtx
let cold = true
// Log writes are RPC calls to the platform; waitUntil keeps them alive after the response is sent.
const log = (line) => { const p = env0?.TIN_LOG?.write(String(line)); if (p && lastCtx) lastCtx.waitUntil(p.catch(() => {})) }
let env0
// Telemetry (src/otel.ts): every ended span goes to the tin.ad console over TIN_SPANS (the platform knows which
// deployment from the binding's props), and also to the owner's own collector when OTEL_EXPORTER_OTLP_* secrets are set.
let buf = []
let queued = false
const us = (ns) => Number(ns / 1000n)
const ship = () => {
  queued = false
  const b = buf.splice(0)
  if (!b.length || !env0?.TIN_SPANS) return Promise.resolve()
  const p = env0.TIN_SPANS.write(b).catch(() => {})
  if (lastCtx) lastCtx.waitUntil(p)
  return p
}
const telemetry = (secrets) => {
  const own = telemetryFromEnv((k) => secrets?.[k], { simple: true, service: 'tin.ad' })
  const processor = {
    onEnd(s) {
      if (buf.length < 512) buf.push({ t: s.ctx.traceId, s: s.ctx.spanId, p: s.parentSpanId ?? '', n: s.name, k: s.kind, st: us(s.start), d: us(s.end - s.start), c: s.status.code, m: s.status.message ?? '', a: s.attrs, e: s.events.map((e) => ({ n: e.name, t: us(e.time), a: e.attrs })) })
      if (!queued) { queued = true; queueMicrotask(ship) }
      own?.tracer.processor.onEnd(s)
    },
    flush: () => Promise.all([ship(), own?.flush()]).then(() => {}),
    shutdown: () => Promise.all([ship(), own?.shutdown()]).then(() => {}),
  }
  const tracer = new Tracer(processor, { attrs: { 'service.name': secrets?.OTEL_SERVICE_NAME || 'tin.ad', 'telemetry.sdk.name': 'tin', 'telemetry.sdk.language': 'tin' } })
  processor.tracer = tracer
  return { tracer, captureContent: /^(1|true|yes|on)$/i.test(secrets?.OTEL_INSTRUMENTATION_GENAI_CAPTURE_MESSAGE_CONTENT ?? ''), flush: processor.flush, shutdown: processor.shutdown }
}
export default {
  async fetch(req, env, ctx) {
    env0 = env
    lastCtx = ctx
    h ??= createHandler({ wasm, env: env.SECRETS, log, telemetry: telemetry(env.SECRETS) })
    // a WebSocket to an agent (/agents/<Name>/ws, a ws route): accepted here, served by the handler
    if (h.wants?.(req)) {
      const [client, server] = Object.values(new WebSocketPair())
      server.accept()
      const conn = { send: (d) => server.send(d), close: (c, r) => server.close(c, r) }
      // binary arrives as a Blob on Workers: read it in order, so {"type":"end"} cannot pass the audio before it
      let order = Promise.resolve()
      server.addEventListener('message', (e) => (order = order.then(async () => conn.onmessage?.(typeof e.data === 'string' || e.data instanceof ArrayBuffer ? e.data : new Uint8Array(await e.data.arrayBuffer())))))
      server.addEventListener('close', () => conn.onclose?.())
      h.socket(conn, req, env.SECRETS)
      return new Response(null, { status: 101, webSocket: client })
    }
    const r = await h.fetch(req, env.SECRETS, ctx)
    if (!cold) return r
    // the first request of this isolate: tell the platform (it strips the header) so the console can count cold starts
    cold = false
    const hh = new Headers(r.headers)
    hh.set('x-tin-cold', '1')
    return new Response(r.body, { status: r.status, statusText: r.statusText, headers: hh })
  },
}
`

export function agentsOf(m: Manifest, regs: Record<string, Registration[]> = {}): AgentInfo[] {
  return m.agents.filter((a) => !a.voice).map((a) => ({
    name: a.name, doc: a.description, mcp: !!a.endpoints.mcp, ws: !!a.endpoints.ws, registrations: regs[a.name] ?? [],
  }))
}

// ---- egress -------------------------------------------------------------------------------------------------

/** May a tenant's fetch go to this URL? (tin.ad itself, plain http and private/loopback hosts are refused) */
export function egressAllowed(url: string): { ok: true } | { ok: false; why: string } {
  let u: URL
  try { u = new URL(url) } catch { return { ok: false, why: 'not a URL' } }
  if (u.protocol !== 'https:') return { ok: false, why: 'only https:// is allowed from tin.ad' }
  const h = u.hostname.toLowerCase().replace(/\.$/, '')
  if (h === ZONE || h.endsWith(`.${ZONE}`)) return { ok: false, why: 'tin.ad deployments cannot call tin.ad itself' }
  if (h === 'localhost' || h.endsWith('.localhost') || h.endsWith('.internal') || h.endsWith('.local')) return { ok: false, why: 'private host' }
  if (/^\[?[0-9a-f:.]+\]?$/i.test(h) && privateAddress(h)) return { ok: false, why: 'private address' }
  return { ok: true }
}

const v4Private = (a: number[]): boolean =>
  a[0] === 0 || a[0] === 10 || a[0] === 127 || (a[0] === 169 && a[1] === 254) || (a[0] === 172 && a[1] >= 16 && a[1] <= 31) ||
  (a[0] === 192 && a[1] === 168) || (a[0] === 100 && a[1] >= 64 && a[1] <= 127) /* CGNAT 100.64/10 */ || a[0] >= 224 /* multicast, reserved */

/** Is this IP literal (as URL.hostname writes it: dotted IPv4, or [IPv6]) loopback, private, link-local, CGNAT or unspecified? */
export function privateAddress(host: string): boolean {
  const h = host.replace(/^\[|\]$/g, '').toLowerCase()
  const v4 = /^(\d+)\.(\d+)\.(\d+)\.(\d+)$/.exec(h)
  if (v4) return v4Private(v4.slice(1).map(Number))
  if (!h.includes(':')) return false
  // expand the IPv6 text into 8 groups (an embedded dotted IPv4 tail counts as two)
  let text = h
  const tail = /(\d+\.\d+\.\d+\.\d+)$/.exec(text)
  if (tail) {
    const b = tail[1].split('.').map(Number)
    text = text.slice(0, -tail[1].length) + ((b[0] << 8) | b[1]).toString(16) + ':' + ((b[2] << 8) | b[3]).toString(16)
  }
  const [head, rest] = text.split('::')
  const hs = head ? head.split(':') : []
  const rs = rest !== undefined && rest ? rest.split(':') : []
  const groups = rest === undefined ? hs : [...hs, ...Array(Math.max(0, 8 - hs.length - rs.length)).fill('0'), ...rs]
  if (groups.length !== 8) return true // not a well-formed address: refuse rather than guess
  const g = groups.map((x) => parseInt(x || '0', 16))
  if (g.some((x) => Number.isNaN(x) || x > 0xffff)) return true
  if (g.slice(0, 7).every((x) => x === 0) && (g[7] === 0 || g[7] === 1)) return true // :: and ::1
  if (g.slice(0, 5).every((x) => x === 0) && (g[5] === 0xffff || g[5] === 0)) return v4Private([g[6] >> 8, g[6] & 255, g[7] >> 8, g[7] & 255]) // ::ffff:a.b.c.d, ::a.b.c.d
  if (g[0] === 0x64 && g[1] === 0xff9b) return v4Private([g[6] >> 8, g[6] & 255, g[7] >> 8, g[7] & 255]) // NAT64 64:ff9b::/96
  if ((g[0] & 0xfe00) === 0xfc00) return true // unique local fc00::/7
  if ((g[0] & 0xffc0) === 0xfe80) return true // link-local fe80::/10
  if ((g[0] & 0xffc0) === 0xfec0) return true // site-local fec0::/10 (deprecated)
  if ((g[0] & 0xff00) === 0xff00) return true // multicast
  return false
}

/** A tenant's fetch through tin.ad's egress rule: every redirect hop is checked again (redirect: 'manual'), at most `maxHops`. */
export async function egressFetch(req: Request, send: (r: Request) => Promise<Response> = (r) => fetch(r), maxHops = 10): Promise<Response> {
  const refuse = (why: string) => new Response(`tin.ad refused this outbound request: ${why}\n`, { status: 403 })
  const first = egressAllowed(req.url)
  if (!first.ok) return refuse(first.why)
  const follow = req.redirect !== 'manual' && req.redirect !== 'error'
  let cur = new Request(req, { redirect: 'manual' })
  for (let hop = 0; ; hop++) {
    const r = await send(cur)
    const loc = r.status >= 300 && r.status < 400 ? r.headers.get('location') : null
    if (!loc) return r
    if (req.redirect === 'error') return refuse('a redirect, and the request said redirect: error')
    if (!follow) return r
    if (hop >= maxHops) return refuse(`more than ${maxHops} redirects`)
    let next: URL
    try { next = new URL(loc, cur.url) } catch { return refuse('a redirect to something that is not a URL') }
    const ok = egressAllowed(next.href)
    if (!ok.ok) return refuse(`a redirect to ${next.host}: ${ok.why}`)
    // fetch's rules: 303 (and 301/302 after POST) become a GET without a body
    const toGet = r.status === 303 || ((r.status === 301 || r.status === 302) && cur.method === 'POST')
    const headers = new Headers(cur.headers)
    if (new URL(cur.url).origin !== next.origin) headers.delete('authorization'), headers.delete('cookie')
    if (toGet) headers.delete('content-type'), headers.delete('content-length')
    cur = new Request(next.href, { method: toGet ? 'GET' : cur.method, headers, body: toGet || cur.method === 'GET' || cur.method === 'HEAD' ? undefined : await cur.clone().arrayBuffer(), redirect: 'manual' })
  }
}

// ---- the handler --------------------------------------------------------------------------------------------

export async function handle(req: Request, deps: Deps, ip = '0.0.0.0'): Promise<Response> {
  const url = new URL(req.url)
  const host = url.hostname.toLowerCase()
  if (req.method === 'OPTIONS') return new Response(null, { status: 204, headers: cors() })
  // tin.ad, www and api are https only (tenant hosts are left to their owners). 308 keeps a POST a POST.
  if (url.protocol === 'http:' && (host === ZONE || host === `www.${ZONE}` || host === API_HOST)) {
    return new Response(null, { status: req.method === 'GET' || req.method === 'HEAD' ? 301 : 308, headers: { location: `https://${host}${url.pathname}${url.search}` } })
  }
  if (host === API_HOST) {
    // HSTS on the control plane and console; tenant hosts are left to their owners
    // robots: the API and the signed-in console are not for crawlers
    const r = url.pathname === '/robots.txt' && req.method === 'GET'
      ? new Response('User-agent: *\nDisallow: /\n', { headers: { 'content-type': 'text/plain; charset=utf-8', 'cache-control': 'public, max-age=3600' } })
      : await api(req, url, deps, ip)
    try { r.headers.set('strict-transport-security', 'max-age=31536000; includeSubDomains') } catch { /* immutable (a fetched response) */ }
    return r
  }
  if (host === ZONE && (req.method === 'GET' || req.method === 'HEAD')) {
    // HEAD answers as GET does, without the body
    const bodyOf = <T>(b: T) => (req.method === 'HEAD' ? null : b)
    // The CLI: curl -fsSL https://tin.ad/install.sh | bash, then the files it names (cloud/publish-cli.mjs).
    if (url.pathname === '/install.sh' && deps.installSh) return new Response(bodyOf(deps.installSh), { headers: { 'content-type': 'text/x-shellscript; charset=utf-8', 'cache-control': 'public, max-age=300', 'x-content-type-options': 'nosniff' } })
    // .sh: the native toolchain script of a version (install-native-<version>.sh), for installs without Node
    const m = /^\/cli\/([A-Za-z0-9._-]{1,80}\.(?:txt|tgz|sh))$/.exec(url.pathname)
    if (m) {
      const body = await deps.store.getCli(m[1])
      if (!body) return new Response(bodyOf(`no ${m[1]} on tin.ad\n`), { status: 404, headers: { 'content-type': 'text/plain; charset=utf-8' } })
      const tgz = m[1].endsWith('.tgz')
      const sh = m[1].endsWith('.sh')
      return new Response(bodyOf(body), { headers: { 'content-type': tgz ? 'application/gzip' : sh ? 'text/x-shellscript; charset=utf-8' : 'text/plain; charset=utf-8', 'x-content-type-options': 'nosniff', 'cache-control': tgz || sh ? 'public, max-age=31536000, immutable' : 'public, max-age=60' } })
    }
  }
  if (host === ZONE && (url.pathname === '/docs' || url.pathname.startsWith('/docs/')) && (req.method === 'GET' || req.method === 'HEAD')) {
    // The docs site (Cloudflare Pages project tin-docs, built with DOCS_BASE=/docs/), served under tin.ad/docs.
    if (url.pathname === '/docs') return new Response(null, { status: 301, headers: { location: `https://${ZONE}/docs/` } })
    const origin = deps.docsOrigin ?? DOCS_ORIGIN
    const r = await fetch(new URL(url.pathname + url.search, origin), { method: req.method, headers: { accept: req.headers.get('accept') ?? '*/*', 'accept-encoding': req.headers.get('accept-encoding') ?? '' }, redirect: 'manual' })
    // no-transform on every status (the 404 too): the zone must not inject its analytics beacon into the docs
    const h = new Headers(r.headers)
    const cc = h.get('cache-control') ?? ''
    if (!/no-transform/i.test(cc)) h.set('cache-control', cc ? `${cc}, no-transform` : 'no-transform')
    return squeeze(req, new Response(r.body, { status: r.status, statusText: r.statusText, headers: h }))
  }
  if (host === ZONE && (url.pathname === '/pkg' || url.pathname.startsWith('/pkg/')) && (req.method === 'GET' || req.method === 'HEAD')) {
    // the registry's pages (cloud/pkg-pages.ts); tin.ad/pkg/v1/* is the read-only API, as on api.tin.ad
    // the theme script (site/theme.mjs) of every page the Worker draws on tin.ad: /pkg and the fallback landing
    if (url.pathname === PKG_THEME_PATH) return themeScript()
    const pkgDeps = deps.pkg ? { bump: (k: string, d: string) => deps.store.bump(k, d), ...deps.pkg } : undefined
    if (url.pathname === '/pkg/v1' || url.pathname.startsWith('/pkg/v1/')) return pkgApi(req, url.pathname.replace(/\/+$/, ''), url, pkgDeps, null, (deps.now ?? Date.now)(), deps.waitUntil, ip)
    return pkgPage(url, pkgDeps)
  }
  if (host === `www.${ZONE}`) return new Response(null, { status: 301, headers: { location: `https://${ZONE}${url.pathname}${url.search}` } })
  if (host === ZONE && deps.siteOrigin && (req.method === 'GET' || req.method === 'HEAD')) {
    // The site (Cloudflare Pages project tin-site, built from site/): every apex path the platform does not own above.
    try {
      const r = await fetch(new URL(url.pathname + url.search, deps.siteOrigin), { method: req.method, headers: { accept: req.headers.get('accept') ?? '*/*', 'accept-encoding': req.headers.get('accept-encoding') ?? '' }, redirect: 'manual' })
      if (r.status < 500) return squeeze(req, r)
    } catch { /* fall through to the built-in landing */ }
    if (url.pathname !== '/') return fail(503, 'the tin.ad site is not reachable right now; try again')
  }
  if (host === ZONE) {
    if (url.pathname !== '/') return new Response(null, { status: 301, headers: { location: `https://${ZONE}/` } })
    return new Response(landingPage(deps.limits ?? DEFAULT_LIMITS), { headers: { 'content-type': 'text/html; charset=utf-8', 'content-security-policy': "default-src 'none'; script-src 'self'; font-src 'self'; img-src data:; style-src 'unsafe-inline'; base-uri 'none'; form-action 'none'; frame-ancestors 'none'", 'x-content-type-options': 'nosniff', 'cache-control': 'public, max-age=300' } })
  }
  const name = hostToName(host)
  if (!name) return fail(404, `no tin.ad deployment at ${host}`)
  return runtime(req, url, name, deps, ip)
}

/** Pages behind this Worker carry `no-transform` (so the zone injects no analytics beacon), which also stops the edge from
 *  compressing them: tin.ad and /docs went out uncompressed (the playground page was 127 KB instead of 40 KB). So the Worker
 *  gzips text itself and tells the runtime the body is already encoded. fetch() hands the Worker a decoded body. */
function squeeze(req: Request, r: Response): Response {
  const type = r.headers.get('content-type') ?? ''
  if (req.method !== 'GET' || !r.body || r.status === 204 || r.status === 304 || !/\bgzip\b/.test(req.headers.get('accept-encoding') ?? '')) return r
  if (!/^(text\/|application\/(javascript|json|xml|manifest\+json)|image\/svg\+xml)/.test(type)) return r
  const h = new Headers(r.headers)
  h.set('content-encoding', 'gzip'); h.delete('content-length'); h.append('vary', 'accept-encoding')
  return new Response(r.body.pipeThrough(new CompressionStream('gzip')), { status: r.status, statusText: r.statusText, headers: h, encodeBody: 'manual' } as ResponseInit)
}

function cors(): Record<string, string> {
  return { 'access-control-allow-origin': '*', 'access-control-allow-methods': 'GET, POST, PUT, DELETE, OPTIONS', 'access-control-allow-headers': 'authorization, content-type, accept, x-tin-deploy-key', 'access-control-max-age': '86400' }
}

/** A deployment opens with its own deploy key, or with a session of the account that owns it (never for 'anon'). */
export async function authorize(req: Request, d: Deployment | null, s: Session | null): Promise<boolean> {
  if (!d) return false
  if (s && d.owner !== 'anon' && s.owner === d.owner && (!s.names || s.names.includes(d.name))) return true
  // The key comes as the bearer token, or (when the bearer is a session, e.g. adopting an anonymous deployment
  // after `tin login`) in x-tin-deploy-key.
  const m = /^(?:Bearer )?(tin_dk_[A-Za-z0-9_-]{43})$/.exec(req.headers.get('x-tin-deploy-key') ?? req.headers.get('authorization') ?? '')
  return !!(m && (await sha256(m[1])) === d.keyHash)
}

export const COOKIE = '__Host-tin_session'
const STATE_COOKIE = '__Host-tin_oauth_state'
// script-src 'self': the theme script (/console/theme.js), the only script, which a sign-in page shares with the console
const PAGE_CSP = "default-src 'none'; script-src 'self'; style-src 'unsafe-inline'; font-src 'self'; img-src data:; base-uri 'none'; form-action 'self'; frame-ancestors 'none'"
const esc = (s: string) => s.replace(/[&<>"']/g, (c) => `&#${c.charCodeAt(0)};`)
// The sign-in pages: a friendly plate (ink outline, hard shadow, two rivets) with the mark on its sun tile, the words GitHub
// or the platform gave, and the way back as the one sun pill. Signing in is not an approval: nothing here is tomato.
function page(title: string, body: string, status = 200, headers: Record<string, string> = {}): Response {
  const html = `<!doctype html><html lang="en"><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1">${themeHead(THEME_PATH)}<title>${esc(title)} · tin.ad</title><link rel="preload" href="/console/f/recursive.woff2" as="font" type="font/woff2" crossorigin><link rel="preload" href="/console/f/recursive-mono.woff2" as="font" type="font/woff2" crossorigin>
<style>${DESIGN_CSS.replaceAll('/docs/fonts/', '/console/f/')}
main{position:relative;width:min(32rem,100% - 32px);margin:64px auto;padding:32px;background:var(--panel);border:var(--edge);border-radius:var(--r);box-shadow:var(--lift)}main h1{margin:16px 0}main>:last-child{margin-bottom:0}
main::before,main::after{content:"";position:absolute;top:12px;left:12px;width:12px;height:12px;border:var(--edge);border-radius:50%;background:var(--tin)}main::after{left:auto;right:12px}
.tile{display:inline-flex;padding:8px;border:var(--edge);border-radius:var(--r);background:var(--sun);color:var(--on-fill)}
@media (max-width:480px){main{margin:32px auto;padding:32px 20px 24px}}</style>
${siteHeader({ current: 'console', origin: `https://${ZONE}` })}<main><span class="tile">${mark(40)}</span><h1>${esc(title)}</h1>${body.replaceAll('<a href="/auth/github">', '<a class="go" href="/auth/github">')}</main>
${siteFooter({ origin: `https://${ZONE}` })}</html>`
  return new Response(html, { status, headers: { 'content-type': 'text/html; charset=utf-8', 'content-security-policy': PAGE_CSP, 'x-content-type-options': 'nosniff', 'cache-control': 'no-store', 'referrer-policy': 'same-origin', ...headers } })
}

/** Sign-in routes. Returns null when the path is not one of them. */
async function authRoutes(req: Request, url: URL, path: string, deps: Deps, ip: string, now: number): Promise<Response | null> {
  const isAuth = path.startsWith('/v1/auth/') || path.startsWith('/auth/') || path === '/me'
  if (!isAuth) return null
  const gh = deps.github
  if (!gh && path !== '/me') return fail(503, 'sign-in is not configured on this tin.ad', 'the operator sets GITHUB_CLIENT_SECRET')
  if (deps.ipLimit && path !== '/me' && !(await deps.ipLimit(`auth:${ip}`))) return fail(429, 'too many sign-in requests from your address', 'wait a minute', { 'retry-after': '60' })
  // ---- CLI: device flow, run by the server so the GitHub token never leaves it
  if (path === '/v1/auth/device' && req.method === 'POST') {
    const d = await gh!.deviceStart()
    if (!d?.device_code) return fail(502, 'GitHub did not start a device sign-in', 'try again')
    return json({ device_code: d.device_code, user_code: d.user_code, verification_uri: d.verification_uri, expires_in: d.expires_in, interval: d.interval })
  }
  if (path === '/v1/auth/device/token' && req.method === 'POST') {
    const b = await readJson<{ device_code?: string }>(req, 4096)
    if (!b || typeof b.device_code !== 'string' || b.device_code.length > 200) return fail(400, 'body must be JSON {"device_code": "..."}')
    const t = await gh!.devicePoll(b.device_code)
    if ('error' in t) {
      if (t.error === 'authorization_pending' || t.error === 'slow_down') return json({ pending: true, error: t.error, ...(t.interval ? { interval: t.interval } : {}) }, 202)
      const why: Record<string, string> = { expired_token: 'the code expired', access_denied: 'you declined on GitHub', incorrect_device_code: 'GitHub does not know this code' }
      return fail(400, `sign-in did not finish: ${why[t.error] ?? t.error}`, 'run `tin login` again')
    }
    if (typeof (t as { access_token?: unknown }).access_token !== 'string') {
      // GitHub answered with neither an error code nor a token (seen live from the Worker): say what it said, don't call it a refusal
      const g = t as Record<string, unknown>
      const said = String(g.message ?? g.error_description ?? JSON.stringify(Object.keys(g))).slice(0, 200)
      console.error(`device token poll: no token and no error from GitHub: ${said}`)
      // GitHub throttles polling from shared egress ("Access to this site has been restricted. Please wait a few minutes"):
      // keep the sign-in alive and tell the CLI to poll less often, as for slow_down
      return json({ pending: true, error: 'slow_down', interval: 30, detail: said }, 202)
    }
    const user = await identify(gh!, t.access_token)
    if (!user) return fail(401, 'GitHub did not confirm this sign-in for the tin.ad app', 'run `tin login` again')
    const { token, session } = await startSession(deps, user, now, 'cli')
    return json({ session: token, login: session.login, owner: session.owner, expiresAt: new Date(session.expiresAt).toISOString() }, 201)
  }
  // ---- web: authorization-code flow with a state cookie
  if (path === '/auth/github' && req.method === 'GET') {
    const state = newState()
    const to = `https://github.com/login/oauth/authorize?${new URLSearchParams({ client_id: GITHUB_CLIENT_ID, redirect_uri: CALLBACK_URL, state, scope: '', allow_signup: 'true' })}`
    return new Response(null, { status: 302, headers: { location: to, 'set-cookie': `${STATE_COOKIE}=${state}; Path=/; Max-Age=600; HttpOnly; Secure; SameSite=Lax`, 'cache-control': 'no-store' } })
  }
  if (path === '/auth/github/callback' && req.method === 'GET') {
    const state = url.searchParams.get('state') ?? ''
    const code = url.searchParams.get('code') ?? ''
    const clear = `${STATE_COOKIE}=; Path=/; Max-Age=0; HttpOnly; Secure; SameSite=Lax`
    if (url.searchParams.get('error')) return page('Not signed in', `<p>GitHub said: ${esc(url.searchParams.get('error_description') ?? url.searchParams.get('error')!)}</p><p><a href="/auth/github">Try again</a></p>`, 400, { 'set-cookie': clear })
    if (!state || state !== cookie(req, STATE_COOKIE) || !code) return page('Not signed in', '<p>This sign-in link is stale or was not started here.</p><p><a href="/auth/github">Sign in with GitHub</a></p>', 400, { 'set-cookie': clear })
    const t = await gh!.exchangeCode(code)
    const user = 'access_token' in t ? await identify(gh!, t.access_token) : null
    if (!user) return page('Not signed in', '<p>GitHub did not confirm this sign-in.</p><p><a href="/auth/github">Try again</a></p>', 401, { 'set-cookie': clear })
    const { token } = await startSession(deps, user, now, 'web')
    const h = new Headers({ location: '/console', 'cache-control': 'no-store' })
    h.append('set-cookie', clear)
    h.append('set-cookie', `${COOKIE}=${token}; Path=/; Max-Age=${SESSION_TTL_MS / 1000}; HttpOnly; Secure; SameSite=Lax`)
    return new Response(null, { status: 303, headers: h })
  }
  if (path === '/me' && req.method === 'GET') return new Response(null, { status: 302, headers: { location: '/console', 'cache-control': 'no-store' } })
  if (path === '/auth/logout' && req.method === 'POST') {
    // SameSite=Lax stops other sites, but every <name>.tin.ad is the same site until tin.ad is on the Public Suffix
    // List, so the form must also come from api.tin.ad itself.
    const sameOrigin = req.headers.get('origin') === `https://${API_HOST}` || req.headers.get('sec-fetch-site') === 'same-origin'
    if (!sameOrigin) return page('Not signed out', '<p>Sign out from <a href="/console">api.tin.ad/console</a>.</p>', 403)
    const t = cookie(req, COOKIE)
    if (t && SESSION_RE.test(t)) await deps.store.deleteSession(await sha256(t))
    // Back to /console (same origin): CSP form-action 'self' also governs where the form's redirect may go.
    return new Response(null, { status: 303, headers: { location: '/console', 'set-cookie': `${COOKIE}=; Path=/; Max-Age=0; HttpOnly; Secure; SameSite=Lax`, 'cache-control': 'no-store' } })
  }
  return fail(404, `no route ${req.method} ${path}`)
}

/** The live session a token names, or null (unknown, expired). */
export async function sessionOf(token: string | null, deps: Deps, now: number): Promise<Session | null> {
  if (!token || !(SESSION_RE.test(token) || CI_RE.test(token))) return null
  const h = await sha256(token)
  const s = await deps.store.getSession(h)
  if (!s || s.expiresAt <= now) return null
  // a CI token row only answers to a tin_ci_ token (and a session row only to tin_st_)
  if ((s.kind === 'ci') !== CI_RE.test(token)) return null
  // "last seen" for the Account page: at most one write per 10 minutes per session, after the response
  if (!s.lastSeen || now - s.lastSeen > 600_000) {
    const p = deps.store.touchSession(h, now).catch(() => {})
    deps.waitUntil ? deps.waitUntil(p) : void p
  }
  return s
}

async function startSession(deps: Deps, user: { id: number; login: string }, now: number, kind: 'cli' | 'web'): Promise<{ token: string; session: Session }> {
  const token = newSessionToken()
  const session: Session = { owner: ownerOf(user), login: user.login, createdAt: now, expiresAt: now + SESSION_TTL_MS, kind, lastSeen: now }
  await deps.store.putSession(await sha256(token), session)
  return { token, session }
}

type DeployBody = { name?: string; manifest: Manifest; wasm: string; modules?: unknown; secrets?: Record<string, string> }

async function api(req: Request, url: URL, deps: Deps, ip: string): Promise<Response> {
  const L = deps.limits ?? DEFAULT_LIMITS
  const now = (deps.now ?? Date.now)()
  const path = url.pathname.replace(/\/+$/, '') || '/'
  if (req.method === 'GET' && (path === '/' || path === '/v1')) {
    return json({ service: 'tin.ad', docs: 'https://tin.ad/docs/', deploy: 'POST /v1/deployments', abuse: 'POST /v1/abuse {"url", "reason"}', limits: { anonRequestsPerDay: L.anonRequestsPerDay, anonTtlHours: L.anonTtlMs / 3600_000, maxBundleBytes: L.maxBundleBytes, anonDeploysPerIpPerDay: L.anonDeploysPerIpPerDay } })
  }
  const t0 = Date.now()
  let con: Response | null
  try {
    con = await consoleRoutes(req, url, path, deps, ip, now)
  } catch (e) {
    // never Cloudflare's bare 1101: an answer that says what failed
    console.error(`console ${req.method} ${path}: ${(e as Error)?.stack ?? e}`)
    return fail(500, 'the console failed on this request', 'try again; if it keeps failing, report it with the time (UTC)', { 'cache-control': 'no-store' })
  }
  if (con) {
    // how long the console took on the server (D1 included), for the console's p95 budget
    if (con.headers.get('content-type')?.startsWith('text/event-stream') !== true) try { con.headers.set('server-timing', `app;dur=${Date.now() - t0}`) } catch { /* immutable (a fetched response) */ }
    return con
  }
  const auth = await authRoutes(req, url, path, deps, ip, now)
  if (auth) return auth
  const session = await sessionOf(bearerSession(req), deps, now)
  if (bearerSession(req) && !session) return fail(401, 'this tin.ad session is unknown or expired', 'run `tin login` again')
  // CI tokens: 'read' may only GET; account routes are for people (sessions), not tokens
  if (session?.kind === 'ci') {
    if (session.scope !== 'deploy' && req.method !== 'GET' && !(path === '/v1/session' && req.method === 'DELETE')) return fail(403, `the CI token "${session.label}" is read-only`, 'make a deploy token in the console (Account → CI tokens)')
    if (path.startsWith('/v1/sessions') || path.startsWith('/v1/tokens')) return fail(403, 'CI tokens cannot manage sessions or tokens', 'sign in with `tin login`')
  }
  if (path === '/pkg/v1' || path.startsWith('/pkg/v1/')) return pkgApi(req, path, url, deps.pkg ? { bump: (k, d) => deps.store.bump(k, d), ...deps.pkg } : undefined, session, now, deps.waitUntil, ip)
  if (path === '/v1/deployments' && req.method === 'POST') return create(req, deps, ip, now, L, session)
  if (path === '/v1/deployments' && req.method === 'GET') {
    if (!session) return fail(401, 'listing deployments needs a tin.ad session', 'run `tin login`')
    return json({ owner: session.owner, login: session.login, deployments: (await ownedBy(deps, session)).map((d) => view(d, now)) })
  }
  if (path === '/v1/me' && req.method === 'GET') {
    if (!session) return fail(401, 'not signed in', 'run `tin login`')
    return json({ login: session.login, owner: session.owner, expiresAt: new Date(session.expiresAt).toISOString(), deployments: (await deps.store.byOwner(session.owner)).map((d) => d.name) })
  }
  if (path === '/v1/session' && req.method === 'DELETE') {
    const t = bearerSession(req)
    if (t) await deps.store.deleteSession(await sha256(t))
    return json({ signedOut: true })
  }
  if (path === '/v1/abuse' && req.method === 'POST') {
    const b = await readJson<{ url?: string; reason?: string }>(req, 8192)
    let host = ''
    try { host = new URL(String(b?.url)).hostname } catch {}
    if (!b || typeof b.url !== 'string' || !hostToName(host)) return fail(400, 'body must be JSON {"url": "https://<name>.tin.ad/...", "reason": "..."}')
    await deps.store.report({ url: b.url.slice(0, 500), reason: String(b.reason ?? '').slice(0, 2000), ip, at: now })
    return json({ received: true, note: 'thank you; reports are read by a person' }, 202)
  }
  const m = /^\/v1\/deployments\/([a-z0-9-]{1,63})(\/secrets|\/logs|\/registrations)?$/.exec(path)
  if (!m) return fail(404, `no route ${req.method} ${path}`)
  const [, name, sub] = m
  const d = await deps.store.get(name)
  // Same answer for "no such deployment" and "not yours / wrong key": 404 once a credential was sent (it does
  // not reveal which names exist); 401 only when none was sent.
  if (!(await authorize(req, d, session)) || !d) {
    const sent = !!session || /tin_dk_/.test(req.headers.get('x-tin-deploy-key') ?? req.headers.get('authorization') ?? '')
    if (!sent) return fail(401, 'this needs a tin.ad session or the deployment\'s deploy key', 'use the key `tin deploy` saved in ~/.tin/cloud.json, or `tin login` as its owner')
    return fail(404, `no deployment named ${name} that ${session ? session.login : 'this deploy key'} can see`, session ? 'tin ls shows the deployments you own' : 'use the key `tin deploy` saved in ~/.tin/cloud.json, or `tin login` as its owner')
  }
  if (!sub && req.method === 'GET') return json(view(d, now))
  if (!sub && req.method === 'PUT') return update(req, d, deps, now, L, session)
  if (!sub && req.method === 'DELETE') {
    await removeDeployment(deps, name)
    return json({ deleted: name })
  }
  if (sub === '/secrets' && req.method === 'GET') return json({ names: d.secretNames })
  if (sub === '/secrets' && req.method === 'PUT') {
    const body = await readJson<{ set?: Record<string, string>; unset?: string[] }>(req, 64 * 1024)
    if (!body) return fail(400, 'body must be JSON {"set": {"NAME": "value"}, "unset": ["NAME"]}')
    const r = await changeSecrets(deps, d, body.set ?? {}, body.unset ?? [], now, L)
    if ('error' in r) return fail(400, r.error)
    return json({ names: r.names })
  }
  if (sub === '/registrations' && req.method === 'PUT') {
    // Opt-in EIP-8004: the owner minted an agent on a testnet Identity Registry pointing at this deployment's
    // registration file; record it only if the chain says so (tokenURI(agentId) == our agentURI).
    const b = await readJson<{ agent?: string; chain?: string; agentId?: number }>(req, 4096)
    const chain = b?.chain ?? 'base-sepolia'
    if (!b || typeof b.agent !== 'string' || !Number.isSafeInteger(b.agentId) || (b.agentId as number) < 0) return fail(400, 'body must be JSON {"agent": "Name", "agentId": 7, "chain": "base-sepolia"}')
    if (!TESTNETS[chain]) return fail(400, `tin.ad records testnet registrations only (${Object.keys(TESTNETS).join(', ')})`)
    if (!agentsOf(d.manifest).some((a) => a.name === b.agent)) return fail(404, `this deployment has no agent ${JSON.stringify(b.agent)}`)
    const want = `${urlOf(d.name)}${registrationPath(b.agent)}`
    let got: string
    try { got = await (deps.chainAgentURI ?? ((c, id) => onChainAgentURI(c, id)))(chain, b.agentId as number) } catch (e) {
      return fail(422, `could not read agentId ${b.agentId} on ${chain}: ${(e as Error).message}`, 'wait for the register() transaction to confirm, then try again')
    }
    if (got !== want) return fail(422, `agentId ${b.agentId} on ${chain} points at ${JSON.stringify(got)}, not ${want}`, `register() with exactly ${want}, or setAgentURI(${b.agentId}, "${want}")`)
    const reg: Registration = { agentId: b.agentId as number, agentRegistry: agentRegistryId(chain) }
    const regs = { ...(d.registrations ?? {}) }
    regs[b.agent] = [...(regs[b.agent] ?? []).filter((r) => r.agentRegistry !== reg.agentRegistry), reg]
    await deps.store.put({ ...d, registrations: regs, updatedAt: now })
    return json({ agent: b.agent, registrations: regs[b.agent], registrationFile: want, wellKnown: `${urlOf(d.name)}${WELL_KNOWN_PATH}` })
  }
  // GET /v1/deployments/<name>/logs is answered by cloud/console.ts (consoleRoutes runs first)
  return fail(405, `${req.method} not allowed on ${path}`)
}

/** The deployments a session may see: all of its owner's, or a CI token's named ones. */
export async function ownedBy(deps: Deps, s: Session): Promise<Deployment[]> {
  const all = await deps.store.byOwner(s.owner)
  return s.names ? all.filter((d) => s.names!.includes(d.name)) : all
}

/** Delete a deployment, its bundles, and its console data: a name that comes back later starts with nothing (isolation). */
export async function removeDeployment(deps: Deps, name: string): Promise<void> {
  await deps.store.delete(name)
  await deps.store.deleteBundles(name)
  await deps.obs?.purge(name)
  await deps.spans?.purge(name)
}

/** Set and unset secrets of a deployment (re-sealed; the next request gets a fresh isolate). */
export async function changeSecrets(deps: Deps, d: Deployment, set: Record<string, string>, unset: string[], now: number, L: Limits = deps.limits ?? DEFAULT_LIMITS): Promise<{ names: string[] } | { error: string }> {
  const cur = d.secrets ? await unseal(deps.sealKey, d.name, d.secrets) : {}
  for (const k of unset) delete cur[k]
  const bad = checkSecrets({ ...cur, ...set }, L)
  if (bad) return { error: bad }
  Object.assign(cur, set)
  const names = Object.keys(cur).sort()
  await deps.store.put({ ...d, secrets: names.length ? await seal(deps.sealKey, d.name, cur) : null, secretNames: names, version: d.version, updatedAt: now })
  return { names }
}

/** Serve an earlier version again, as a new version (its wasm + manifest; secrets stay as they are now). */
export async function rollback(deps: Deps, d: Deployment, to: number, now: number): Promise<{ version: number } | { error: string }> {
  if (!Number.isSafeInteger(to) || to < 1 || to >= d.version) return { error: `pick an earlier version than v${d.version}` }
  const b = await deps.store.getBundle(d.name, to, { manifest: true })
  if (!b) return { error: `v${to} is no longer stored` }
  if (!b.manifest) return { error: `v${to} was deployed before tin.ad kept manifests (2026-11-16); redeploy that source with \`tin deploy\` instead` }
  const v = d.version + 1
  await deps.store.putBundle(d.name, v, b)
  await deps.store.put({ ...d, version: v, updatedAt: now, manifest: b.manifest, history: withHistory(d, { version: v, at: now, source: b.manifest.source, compiler: b.manifest.compiler, note: `rollback to v${to}`, caps: b.manifest.capabilities?.granted ?? [] }) })
  return { version: v }
}

function view(d: Deployment, now: number) {
  return {
    name: d.name, url: urlOf(d.name), version: d.version, owner: d.owner,
    createdAt: new Date(d.createdAt).toISOString(), updatedAt: new Date(d.updatedAt).toISOString(),
    expiresAt: d.expiresAt === null ? null : new Date(d.expiresAt).toISOString(),
    expired: d.expiresAt !== null && d.expiresAt <= now,
    agents: agentsOf(d.manifest).map((a) => ({ name: a.name, endpoint: `${urlOf(d.name)}/agents/${a.name}`, registration: `${urlOf(d.name)}${registrationPath(a.name)}` })),
    secrets: d.secretNames,
  }
}

export function checkSecrets(s: Record<string, string>, L: Limits): string | null {
  const names = Object.keys(s)
  if (names.length > L.maxSecrets) return `at most ${L.maxSecrets} secrets per deployment`
  for (const k of names) {
    if (!/^[A-Z_][A-Z0-9_]{0,63}$/.test(k)) return `secret name '${k}' must be UPPER_SNAKE_CASE`
    if (typeof s[k] !== 'string' || enc.encode(s[k]).length > L.maxSecretBytes) return `secret '${k}' must be a string of at most ${L.maxSecretBytes} bytes`
  }
  return null
}

async function readJson<T>(req: Request, max: number): Promise<T | null> {
  const len = Number(req.headers.get('content-length') ?? 0)
  if (len > max) return null
  const text = await req.text()
  if (text.length > max * 1.4) return null
  try { return JSON.parse(text) as T } catch { return null }
}

/** Validate an upload. Returns the decoded bundle or a 4xx response. */
function checkUpload(body: DeployBody | null, L: Limits): { bundle: Bundle; manifest: Manifest } | Response {
  if (!body || typeof body !== 'object' || typeof body.wasm !== 'string' || !body.manifest) {
    return fail(400, 'body must be JSON {"manifest": {...}, "wasm": "<base64>"}', 'run `tin deploy`; it builds and uploads these')
  }
  if (body.modules !== undefined) return fail(400, 'tin.ad runs its own Tin runtime; upload only the compiled wasm and its manifest', 'update tin (tin deploy sends wasm + manifest)')
  const m = body.manifest
  if (m.tin !== 'manifest/1') return fail(400, `manifest must be "tin": "manifest/1" (got ${JSON.stringify(m.tin)})`, 'update tin and rebuild')
  let wasm: Uint8Array
  try { wasm = unb64(body.wasm) } catch { return fail(400, 'wasm must be base64') }
  if (wasm[0] !== 0 || wasm[1] !== 0x61 || wasm[2] !== 0x73 || wasm[3] !== 0x6d) return fail(400, 'wasm is not a WebAssembly module')
  const size = wasm.length + JSON.stringify(m).length
  if (size > L.maxBundleBytes) return fail(413, `bundle is ${size} bytes; tin.ad takes at most ${L.maxBundleBytes}`)
  // The manifest is the client's word; the module's own tin.meta is the compiler's. Check one against the other.
  const raw = customSection(wasm, 'tin.meta')
  if (!raw) return fail(400, 'not a Tin module: no tin.meta section', 'build it with tin')
  let meta: MetaLite
  try { meta = JSON.parse(dec.decode(raw)) } catch { return fail(400, 'tin.meta is not JSON') }
  if (!Array.isArray(meta.agents)) return fail(400, 'tin.meta has no agents list')
  if (meta.imports?.length || meta.externs?.length) return fail(422, 'tin.ad runs on Cloudflare Workers: this program uses `import js/py/mcp` or extern fns, which need Node', 'use --target cloudrun')
  const code = meta.agents.filter((a) => a.code).map((a) => a.name)
  if (code.length) return fail(422, `tin.ad runs on Cloudflare Workers: agent ${code.join(', ')} has \`code: true\`, which compiles wasm at run time; Workers forbid that`, 'use --target vercel, cloudrun, azure or lambda, or drop `code: true`')
  const known = new Map(meta.agents.map((a) => [a.name, a]))
  for (const a of m.agents ?? []) if (!known.has(a.name)) return fail(422, `manifest names agent ${JSON.stringify(a.name)}, which the module does not have`)
  const errs = checkTarget(m, 'cloudflare')
  if (errs.length) return fail(422, `tin.ad runs on Cloudflare Workers: ${errs.map((e) => e.message).join('; ')}`, errs[0].fix)
  // Descriptions come from the module, not the client (they end up in public EIP-8004 files).
  const fixed: Manifest = { ...m, agents: (m.agents ?? []).map((a) => ({ ...a, description: known.get(a.name)!.description ?? '', voice: !!known.get(a.name)!.voice })) }
  for (const a of agentsOf(fixed)) {
    const problems = validateRegistration(registrationFile(urlOf('x'), a)).filter((p) => p.level === 'error')
    if (problems.length) return fail(422, `agent ${a.name}: its EIP-8004 file would be invalid (${problems.map((p) => `${p.path} ${p.message}`).join('; ')})`)
  }
  return { bundle: { wasm }, manifest: forTarget(fixed, 'cloudflare') }
}

async function create(req: Request, deps: Deps, ip: string, now: number, L: Limits, session: Session | null): Promise<Response> {
  const body = await readJson<DeployBody>(req, L.maxBundleBytes * 1.4)
  const up = checkUpload(body, L)
  if (up instanceof Response) return up
  let name = ''
  if (body!.name !== undefined) {
    const c = checkName(body!.name)
    if (!c.ok) return fail(400, c.reason, c.fix)
  }
  if (session?.names && (body!.name === undefined || !session.names.includes(body!.name))) return fail(403, `the CI token "${session.label}" may only deploy ${session.names.join(', ')}`, 'pass --name with one of them')
  if (session) {
    // Signed in: kept (no expiry), owned, no anonymous caps; a per-owner count instead.
    const owned = await deps.store.byOwner(session.owner)
    if (owned.length >= L.maxOwnedPerOwner && !owned.some((d) => d.name === body!.name)) return fail(429, `${session.login} has ${L.maxOwnedPerOwner} deployments, the most one account may keep`, 'remove one with `tin undeploy <name>`')
  } else {
    if (body!.name !== undefined) {
      // Custom names need an account so a squatter can't hold one for free.
      return fail(403, 'custom names need `tin login`', 'sign in with `tin login`, or deploy without --name for a generated name (expires in 24 h)')
    }
    if ((await deps.store.countByIp(ip, now - 24 * 3600_000)) >= L.anonDeploysPerIpPerDay) return fail(429, `at most ${L.anonDeploysPerIpPerDay} anonymous deploys per day from one address`, 'redeploy the same file with `tin deploy` (it reuses its name and key), or wait a day; `tin login` lifts the cap')
    if ((await deps.store.countLiveAnon(now)) >= L.maxLiveAnon) return fail(503, 'tin.ad is full of anonymous deployments right now', 'try again later')
  }
  if (body!.name !== undefined) {
    const ex = await deps.store.get(body!.name)
    // the owner deploying to a name it already has (another machine, CI): a new version of it, not a conflict
    if (ex && session && ex.owner !== 'anon' && ex.owner === session.owner && (!session.names || session.names.includes(ex.name))) return update(req, ex, deps, now, L, session, body!)
    if (ex) return fail(409, `${body!.name}.${ZONE} is taken`, 'pick another --name')
    if (deps.hostnames === 'pool' && !(await deps.store.takeNamed(body!.name))) {
      return fail(503, `${body!.name}.${ZONE} has no DNS record yet: tin.ad hands out custom names once the *.tin.ad record exists`, 'deploy without --name for now (kept, since you are signed in); the operator can reserve a name with cloud/pool.mjs --reserve')
    }
    name = body!.name
  }
  if (!name && deps.hostnames === 'pool') {
    name = (await deps.store.takePooled()) ?? ''
    if (!name) return fail(503, 'tin.ad has no free names right now', 'try again in a few minutes')
  }
  for (let i = 0; i < 8 && !name; i++) {
    const n = randomName()
    if (!(await deps.store.get(n))) name = n
  }
  if (!name) return fail(503, 'could not find a free name; try again')
  const secrets = body!.secrets ?? {}
  const bad = checkSecrets(secrets, L)
  if (bad) return fail(400, bad)
  const key = newDeployKey()
  const names = Object.keys(secrets).sort()
  const d: Deployment = {
    name, version: 1, owner: session ? session.owner : 'anon', keyHash: await sha256(key), ip, createdAt: now, updatedAt: now,
    expiresAt: session ? null : now + L.anonTtlMs, manifest: up.manifest,
    secrets: names.length ? await seal(deps.sealKey, name, secrets) : null, secretNames: names,
  }
  d.history = withHistory(d, { version: 1, at: now, source: up.manifest.source, compiler: up.manifest.compiler, caps: up.manifest.capabilities?.granted ?? [] })
  await deps.store.putBundle(name, 1, { ...up.bundle, manifest: up.manifest })
  await deps.store.put(d)
  return json({ ...view(d, now), key, missingSecrets: missing(d) }, 201)
}

async function update(req: Request, d: Deployment, deps: Deps, now: number, L: Limits, session: Session | null, parsed?: DeployBody): Promise<Response> {
  const body = parsed ?? await readJson<DeployBody>(req, L.maxBundleBytes * 1.4)
  const up = checkUpload(body, L)
  if (up instanceof Response) return up
  // Redeploying an anonymous deployment (its key) while signed in adopts it: owned, kept, no expiry.
  let owner = d.owner, expiresAt = d.expiresAt
  if (session && d.owner === 'anon') {
    if ((await deps.store.byOwner(session.owner)).length >= L.maxOwnedPerOwner) return fail(429, `${session.login} has ${L.maxOwnedPerOwner} deployments, the most one account may keep`, 'remove one with `tin undeploy <name>`')
    owner = session.owner; expiresAt = null
  }
  let secrets = d.secrets ? await unseal(deps.sealKey, d.name, d.secrets) : {}
  if (body!.secrets) secrets = { ...secrets, ...body!.secrets }
  const bad = checkSecrets(secrets, L)
  if (bad) return fail(400, bad)
  const names = Object.keys(secrets).sort()
  const next: Deployment = { ...d, owner, expiresAt, version: d.version + 1, updatedAt: now, manifest: up.manifest,
    secrets: names.length ? await seal(deps.sealKey, d.name, secrets) : null, secretNames: names }
  next.history = withHistory(d, { version: next.version, at: now, source: up.manifest.source, compiler: up.manifest.compiler, caps: up.manifest.capabilities?.granted ?? [] })
  await deps.store.putBundle(d.name, next.version, { ...up.bundle, manifest: up.manifest })
  await deps.store.put(next)
  return json({ ...view(next, now), missingSecrets: missing(next) })
}

/** Required secrets the deployment does not have (counting the `or` alternatives). */
export function missing(d: Deployment): string[] {
  const have = new Set(d.secretNames)
  return d.manifest.secrets.filter((s) => s.required && !have.has(s.name) && !(s.or ?? []).some((set) => set.every((n) => have.has(n)))).map((s) => s.name)
}

const wasmCache = new WeakMap<Runtime, Record<string, { wasm: ArrayBuffer }>>()
/** The runtime's precompiled modules as Worker Loader wasm modules (decoded once per runtime). */
function runtimeWasm(rt: Runtime): Record<string, { wasm: ArrayBuffer }> {
  let out = wasmCache.get(rt)
  if (!out) {
    out = {}
    for (const [k, v] of Object.entries(rt.wasm ?? {})) out[k] = { wasm: unb64(v).slice().buffer }
    wasmCache.set(rt, out)
  }
  // a fresh copy per tenant: the loader may transfer the buffer
  return Object.fromEntries(Object.entries(out).map(([k, v]) => [k, { wasm: v.wasm.slice(0) }]))
}

// ---- runtime ------------------------------------------------------------------------------------------------

async function runtime(req: Request, url: URL, name: string, deps: Deps, ip: string): Promise<Response> {
  const now = (deps.now ?? Date.now)()
  const d = await deps.store.get(name)
  if (!d) return fail(404, `nothing is deployed at ${name}.${ZONE}`, 'deploy one with `tin deploy`')
  if (d.expiresAt !== null && d.expiresAt <= now) return fail(410, `${name}.${ZONE} expired (anonymous deployments live ${Math.round((deps.limits ?? DEFAULT_LIMITS).anonTtlMs / 3600_000)} h)`, 'run `tin deploy` again, or `tin login` to keep deployments')
  // taken down: everything answers 451, its public EIP-8004 files too (they were served before this check)
  if (d.killed) return fail(451, `${name}.${ZONE} was taken down by tin.ad: ${d.killed.reason}`, 'its owner can see this in the console; report mistakes to abuse@tin.ad')
  const agents = agentsOf(d.manifest, d.registrations)
  const origin = urlOf(name)
  if (req.method === 'GET' && url.pathname === WELL_KNOWN_PATH) return json(wellKnownFile(agents))
  for (const a of agents) {
    if (req.method !== 'GET') break
    if (url.pathname === registrationPath(a.name)) return json(registrationFile(origin, a, true))
    if (url.pathname === `/agents/${encodeURIComponent(a.name)}/image.svg`) return new Response(agentImage(a.name), { headers: { 'content-type': 'image/svg+xml', 'cache-control': 'public, max-age=86400' } })
  }
  if (url.pathname.startsWith('/.well-known/')) return fail(404, `${url.pathname} is not served`)
  // Money caps: per IP per minute, per anonymous deployment per day, all tenants per day.
  const L = deps.limits ?? DEFAULT_LIMITS
  const day = new Date(now).toISOString().slice(0, 10)
  // the operator view counts how often each cap answered (one counter per cap per day)
  const capped = (k: string) => { const p = deps.store.bump(`cap:${k}`, day).catch(() => 0); deps.waitUntil ? deps.waitUntil(p) : void p }
  if (deps.ipLimit && !(await deps.ipLimit(ip))) { capped('ip'); return fail(429, 'too many requests from your address; slow down', 'wait a minute', { 'retry-after': '60' }) }
  if ((await deps.store.bump('*', day)) > L.globalRequestsPerDay) { capped('global'); return fail(503, 'tin.ad has served its daily request budget; try again tomorrow (UTC)', undefined, { 'retry-after': '3600' }) }
  const used = await deps.store.bump(name, day)
  if (d.owner === 'anon' && used > L.anonRequestsPerDay) capped('anon')
  if (d.owner === 'anon' && used > L.anonRequestsPerDay) return fail(429, `${name}.${ZONE} has served its ${L.anonRequestsPerDay} requests for today (anonymous deployment)`, '`tin login` lifts this cap', { 'retry-after': '3600' })
  const bundle = await deps.store.getBundle(name, d.version)
  if (!bundle) return fail(503, `${name}.${ZONE} is between versions; try again`)
  const secrets = d.secrets ? await unseal(deps.sealKey, name, d.secrets) : {}
  // An id no other deployment, version, secret set or runtime can ever have: the loader reuses a warm
  // isolate (with the code and secrets it was created with) for as long as the id is the same.
  const id = `${name}@${d.version}@${(await sha256(`${d.keyHash}|${d.createdAt}|${d.secrets ?? ''}|${deps.runtime.id}`)).slice(0, 22)}`
  const tenant = deps.loader(id, {
    name, mainModule: 'main.js', secrets,
    modules: {
      ...deps.runtime.modules,
      ...runtimeWasm(deps.runtime),
      'main.js': TENANT_MAIN,
      'app.wasm': { wasm: bundle.wasm.slice().buffer },
      'manifest.json': { json: d.manifest },
    },
  })
  const t0 = (deps.now ?? Date.now)()
  const later = (p: Promise<unknown>) => { const q = p.catch(() => {}); deps.waitUntil ? deps.waitUntil(q) : void q }
  // One trace per request: continue the caller's traceparent, else start one. The platform's request id is the
  // parent span id the tenant sees, so the tenant's spans hang under this request.
  const incoming = /^00-([0-9a-f]{32})-([0-9a-f]{16})-([0-9a-f]{2})$/.exec(req.headers.get('traceparent') ?? '')
  const traceId = incoming && !/^0+$/.test(incoming[1]) ? incoming[1] : randomHex(16)
  const rid = randomHex(8)
  const fwdHeaders = new Headers(req.headers)
  fwdHeaders.set('traceparent', `00-${traceId}-${rid}-01`)
  const fwd = new Request(req, { headers: fwdHeaders })
  const { route, agent } = routeOf(d.manifest, req.method, url.pathname)
  let crash = ''
  let res: Response
  try {
    res = await tenant.fetch(fwd)
  } catch (e) {
    crash = String((e as Error)?.message ?? e).slice(0, 300)
    res = fail(500, 'the deployment crashed on this request', `see \`tin logs ${name}\``)
    later(deps.store.appendLog(name, `${new Date(now).toISOString()} crash ${req.method} ${url.pathname}: ${crash}`, L.maxLogLines, { level: 'error', traceId }))
  }
  const cold = res.headers.get('x-tin-cold') === '1'
  const finish = (bytesOut: number, errText: string) => {
    const dur = (deps.now ?? Date.now)() - t0
    later(deps.store.appendLog(name, `${new Date(now).toISOString()} ${req.method} ${url.pathname} ${res.status} ${dur}ms trace=${traceId}`, L.maxLogLines, { level: res.status >= 500 ? 'error' : res.status >= 400 ? 'warn' : 'info', traceId }))
    if (deps.obs) later(deps.obs.record({ name, at: now, rid, method: req.method, path: url.pathname, route, agent, status: res.status, durMs: dur, traceId, err: crash || errText, cold, bytesOut }))
  }
  const out = harden(res, d)
  if (res.status === 101 || !out.body) {
    finish(0, '')
    return out
  }
  // Measure to the last byte (SSE answers stream for seconds); keep the first bytes of a 5xx as its error text.
  const reader = out.body.getReader()
  let bytes = 0
  let head = ''
  const keepHead = res.status >= 500
  let done = false
  const end = () => { if (!done) { done = true; finish(bytes, errorText(head)) } }
  const body = new ReadableStream<Uint8Array>({
    async pull(c) {
      try {
        const r = await reader.read()
        if (r.done) { end(); c.close(); return }
        bytes += r.value.byteLength
        if (keepHead && head.length < 300) head += dec.decode(r.value.slice(0, 300))
        c.enqueue(r.value)
      } catch (e) { end(); c.error(e) }
    },
    cancel(why) { end(); return reader.cancel(why) },
  })
  const h = new Headers(out.headers)
  h.set('x-tin-trace', traceId)
  return new Response(body, { status: out.status, statusText: out.statusText, headers: h })
}

/** The error text of a 5xx answer's first bytes: the `error` field of a JSON body (Tin servers answer {"error": "..."}), else the text. */
export function errorText(head: string): string {
  const m = /^\s*\{\s*"error"\s*:\s*"((?:[^"\\]|\\.)*)"/.exec(head)
  if (m) { try { return (JSON.parse(`"${m[1]}"`) as string).slice(0, 300) } catch { /* fall through */ } }
  return head.replace(/\s+/g, ' ').trim().slice(0, 300)
}

function randomHex(bytes: number): string {
  return [...crypto.getRandomValues(new Uint8Array(bytes))].map((b) => b.toString(16).padStart(2, '0')).join('')
}

/** Tenant responses: no sniffing, no cookies for the whole zone, and HTML from anonymous tenants is sandboxed
 *  (no scripts, no forms, no same-origin) so a fresh name can't host a working phishing page. */
export function harden(res: Response, d: Pick<Deployment, 'owner'>): Response {
  const h = new Headers(res.headers)
  h.set('x-content-type-options', 'nosniff')
  h.set('x-tin-deployment', 'tin.ad; report abuse: POST https://api.tin.ad/v1/abuse')
  h.delete('x-tin-cold')
  const cookies = (res.headers as any).getSetCookie?.() as string[] | undefined ?? []
  h.delete('set-cookie')
  for (const c of cookies) if (!/;\s*domain\s*=/i.test(c)) h.append('set-cookie', c)
  if (d.owner === 'anon') h.set('content-security-policy', 'sandbox; default-src \'none\'; img-src data:; style-src \'unsafe-inline\'')
  // A 101 (WebSocket) must keep its socket; everything else is re-wrapped with the new headers.
  if (res.status === 101) return res
  return new Response(res.body, { status: res.status, statusText: res.statusText, headers: h })
}

/** Delete expired anonymous deployments (cron). Returns their names. */
export async function sweep(deps: Deps): Promise<string[]> {
  const now = (deps.now ?? Date.now)()
  const names = await deps.store.expired(now)
  for (const n of names) {
    await removeDeployment(deps, n)
  }
  return names
}

// ---- in-memory store (tests, `tin cloud dev`) ---------------------------------------------------------------

export function memoryStore(pool: string[] = [], reserved: string[] = []): Store & { rows: Map<string, Deployment>; reports: { url: string; reason: string; ip: string; at: number }[]; sessions: Map<string, Session>; cli: Map<string, Uint8Array>; usage: Map<string, number> } {
  const sessions = new Map<string, Session>()
  const cli = new Map<string, Uint8Array>()
  const rows = new Map<string, Deployment>()
  const bundles = new Map<string, Bundle>()
  const logs = new Map<string, LogEntry[]>()
  let logId = 0
  const ips: { ip: string; at: number }[] = []
  const usage = new Map<string, number>()
  const reports: { url: string; reason: string; ip: string; at: number }[] = []
  return {
    rows, reports, sessions, cli, usage,
    async get(n) { const d = rows.get(n); return d ? structuredClone(d) : null },
    async put(d) { if (!rows.has(d.name)) ips.push({ ip: d.ip, at: d.createdAt }); rows.set(d.name, structuredClone(d)) },
    async delete(n) { rows.delete(n); logs.delete(n) },
    async putBundle(n, v, b) { bundles.set(`${n}@${v}`, b) },
    async getBundle(n, v) { return bundles.get(`${n}@${v}`) ?? null },
    async deleteBundles(n) { for (const k of [...bundles.keys()]) if (k.startsWith(`${n}@`)) bundles.delete(k) },
    async countByIp(ip, since) { return ips.filter((x) => x.ip === ip && x.at > since).length },
    async countLiveAnon(now) { return [...rows.values()].filter((d) => d.owner === 'anon' && (d.expiresAt ?? Infinity) > now).length },
    async expired(now) { return [...rows.values()].filter((d) => d.expiresAt !== null && d.expiresAt <= now).map((d) => d.name) },
    async appendLog(n, line, keep, meta) {
      const l = logs.get(n) ?? []
      const at = Date.parse(line.slice(0, 24))
      l.push({ id: ++logId, at: isNaN(at) ? Date.now() : at, line, level: meta?.level ?? 'info', traceId: meta?.traceId ?? '' })
      logs.set(n, l.slice(-keep))
    },
    async logs(n, k) { return (logs.get(n) ?? []).slice(-k).map((e) => e.line) },
    async logEntries(n, q) {
      const needle = q.q?.toLowerCase()
      return (logs.get(n) ?? []).filter((e) => (!needle || e.line.toLowerCase().includes(needle)) && (!q.level || e.level === q.level || (q.level === 'warn' && e.level === 'error'))
        && (q.since === undefined || e.at >= q.since) && (q.until === undefined || e.at < q.until) && (q.afterId === undefined || e.id > q.afterId) && (!q.traceId || e.traceId === q.traceId))
        .reverse().slice(0, Math.min(q.limit ?? 200, 1000)).map((e) => ({ ...e }))
    },
    async takePooled() { return pool.shift() ?? null },
    async bump(key, day) { const k = `${key}|${day}`; const n = (usage.get(k) ?? 0) + 1; usage.set(k, n); return n },
    async report(r) { reports.push(r) },
    async takeNamed(n) { const i = reserved.indexOf(n); if (i < 0) return false; reserved.splice(i, 1); return true },
    async putSession(h, s) { sessions.set(h, structuredClone(s)) },
    async getSession(h) { const s = sessions.get(h); return s ? structuredClone(s) : null },
    async deleteSession(h) { sessions.delete(h) },
    async touchSession(h, now) { const x = sessions.get(h); if (x) x.lastSeen = now },
    async sessionsOf(o) { return [...sessions.entries()].filter(([, x]) => x.owner === o).map(([hash, x]) => ({ ...structuredClone(x), hash })).sort((a, b) => b.createdAt - a.createdAt) },
    async getCli(k) { return cli.get(k) ?? null },
    async byOwner(o) { return [...rows.values()].filter((d) => d.owner === o).sort((a, b) => b.createdAt - a.createdAt).map((d) => structuredClone(d)) },
  }
}
