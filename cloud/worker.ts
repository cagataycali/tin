// The `tin-cloud` Worker: api.tin.ad (control plane) + <name>.tin.ad (runtime). Logic lives in platform.ts;
// this file only wires Cloudflare: D1 (rows, logs), KV (bundles), the Worker Loader (one isolate per deployment),
// Outbound (every tenant fetch) and Logger (tenant output → tin logs).
import { WorkerEntrypoint } from 'cloudflare:workers'
import { handle, sweep, egressFetch, levelOf, DEFAULT_LIMITS, SITE_ORIGIN, type Deps, type Store, type Deployment } from './platform.ts'
// Written by `node cloud/build.mjs` (run before every wrangler deploy): the platform's own server.js + Tin runtime.
import runtime from './.gen/runtime.json'
import { githubClient } from './auth.ts'
import install from './.gen/install.json'
import consoleGen from './.gen/console.json'
import { d1Obs, d1LogEntries } from './obs.ts'
import { d1Spans, normalize } from './spans.ts'
import { d1Ops } from './ops.ts'
import { d1PkgStore } from './pkg-d1.ts'

interface Env {
  DB: D1Database
  BUNDLES: KVNamespace
  LOADER: any
  TIN_SEAL_KEY: string
  /** The tin.ad GitHub OAuth App secret (wrangler secret put GITHUB_CLIENT_SECRET). Absent = sign-in answers 503. */
  GITHUB_CLIENT_SECRET?: string
  /** Workers Rate Limiting binding: requests per IP per minute on tenant hosts. */
  IP_LIMIT?: { limit(o: { key: string }): Promise<{ success: boolean }> }
  /** 'pool' until a proxied *.tin.ad DNS record exists, then 'wildcard'. */
  TIN_HOSTNAMES?: 'wildcard' | 'pool'
  /** The package registry's archives (R2 bucket tin-pkgs) and the Ed25519 JWK that signs versions (wrangler secret put TIN_PKG_SIGN_KEY). */
  PKGS?: R2Bucket
  TIN_PKG_SIGN_KEY?: string
}

function sessionRow(r: any) {
  return { owner: r.owner, login: r.login, createdAt: r.created_at, expiresAt: r.expires_at, kind: r.kind || 'cli', label: r.label || undefined,
    scope: r.scope || undefined, names: r.names ? JSON.parse(r.names) : null, lastSeen: r.last_seen || undefined }
}

function d1Store(env: Env): Store {
  const row = (r: any): Deployment => ({
    name: r.name, version: r.version, owner: r.owner, keyHash: r.key_hash, ip: r.ip, createdAt: r.created_at, updatedAt: r.updated_at,
    expiresAt: r.expires_at, manifest: JSON.parse(r.manifest), secrets: r.secrets, secretNames: JSON.parse(r.secret_names),
    registrations: r.registrations ? JSON.parse(r.registrations) : {},
    history: r.history ? JSON.parse(r.history) : [],
    killed: r.killed ? JSON.parse(r.killed) : null,
  })
  return {
    async get(n) { const r = await env.DB.prepare('SELECT * FROM deployments WHERE name = ?').bind(n).first(); return r ? row(r) : null },
    async put(d) {
      const fresh = !(await env.DB.prepare('SELECT 1 FROM deployments WHERE name = ?').bind(d.name).first())
      const stmts = [env.DB.prepare(`INSERT INTO deployments (name, version, owner, key_hash, ip, created_at, updated_at, expires_at, manifest, secrets, secret_names, registrations, history, killed)
        VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9, ?10, ?11, ?12, ?13, ?14) ON CONFLICT(name) DO UPDATE SET version = ?2, owner = ?3, key_hash = ?4, updated_at = ?7,
        expires_at = ?8, manifest = ?9, secrets = ?10, secret_names = ?11, registrations = ?12, history = ?13, killed = ?14`)
        .bind(d.name, d.version, d.owner, d.keyHash, d.ip, d.createdAt, d.updatedAt, d.expiresAt, JSON.stringify(d.manifest), d.secrets, JSON.stringify(d.secretNames), JSON.stringify(d.registrations ?? {}), JSON.stringify(d.history ?? []), d.killed ? JSON.stringify(d.killed) : null)]
      if (fresh) stmts.push(env.DB.prepare('INSERT INTO deploy_ips (ip, at) VALUES (?, ?)').bind(d.ip, d.createdAt))
      await env.DB.batch(stmts)
    },
    async delete(n) { await env.DB.batch([env.DB.prepare('DELETE FROM deployments WHERE name = ?').bind(n), env.DB.prepare('DELETE FROM logs WHERE name = ?').bind(n)]) },
    async putBundle(n, v, b) {
      // no KV expiry: a kept deployment must not start answering 503 after 400 days; bundles go with their
      // deployment (removeDeployment → deleteBundles, which sweep() runs for expired anonymous ones)
      await env.BUNDLES.put(`${n}@${v}.wasm`, b.wasm)
      if (b.manifest) await env.BUNDLES.put(`${n}@${v}.manifest.json`, JSON.stringify(b.manifest))
    },
    async getBundle(n, v, o) {
      const wasm = await env.BUNDLES.get(`${n}@${v}.wasm`, 'arrayBuffer')
      if (!wasm) return null
      // the runtime path needs only the wasm (one KV read per request); rollback asks for the manifest too
      const manifest = o?.manifest ? await env.BUNDLES.get(`${n}@${v}.manifest.json`, 'json') : null
      return manifest ? { wasm: new Uint8Array(wasm), manifest: manifest as any } : { wasm: new Uint8Array(wasm) }
    },
    async deleteBundles(n) {
      const { keys } = await env.BUNDLES.list({ prefix: `${n}@` })
      await Promise.all(keys.map((k) => env.BUNDLES.delete(k.name)))
    },
    async countByIp(ip, since) { return ((await env.DB.prepare('SELECT COUNT(*) AS c FROM deploy_ips WHERE ip = ? AND at > ?').bind(ip, since).first()) as any).c },
    async countLiveAnon(now) { return ((await env.DB.prepare("SELECT COUNT(*) AS c FROM deployments WHERE owner = 'anon' AND expires_at > ?").bind(now).first()) as any).c },
    async expired(now) { return ((await env.DB.prepare('SELECT name FROM deployments WHERE expires_at IS NOT NULL AND expires_at <= ? LIMIT 200').bind(now).all()).results as any[]).map((r) => r.name) },
    async appendLog(n, line, keep, meta) {
      // One write per line; the trim runs on about 1 in 25 writes (and in the cron), not on every request.
      const stmts = [env.DB.prepare('INSERT INTO logs (name, at, line, level, trace_id) VALUES (?, ?, ?, ?, ?)').bind(n, Date.now(), line.slice(0, 1000), meta?.level ?? 'info', meta?.traceId ?? '')]
      if (Math.random() < 0.04) stmts.push(env.DB.prepare('DELETE FROM logs WHERE name = ?1 AND rowid < (SELECT rowid FROM logs WHERE name = ?1 ORDER BY rowid DESC LIMIT 1 OFFSET ?2)').bind(n, keep))
      await env.DB.batch(stmts)
    },
    async bump(key, day) {
      const r = await env.DB.prepare('INSERT INTO usage (key, day, n) VALUES (?1, ?2, 1) ON CONFLICT(key, day) DO UPDATE SET n = n + 1 RETURNING n').bind(key, day).first()
      return (r as any).n
    },
    async report(r) { await env.DB.prepare('INSERT INTO abuse_reports (url, reason, ip, at) VALUES (?, ?, ?, ?)').bind(r.url, r.reason, r.ip, r.at).run() },
    async takePooled() {
      const r = await env.DB.prepare("UPDATE name_pool SET taken_at = ?1 WHERE name = (SELECT name FROM name_pool WHERE taken_at IS NULL AND reserved = 0 ORDER BY added_at LIMIT 1) AND taken_at IS NULL RETURNING name").bind(Date.now()).first()
      return r ? (r as any).name : null
    },
    async takeNamed(n) {
      return !!(await env.DB.prepare('UPDATE name_pool SET taken_at = ?2 WHERE name = ?1 AND reserved = 1 AND taken_at IS NULL RETURNING name').bind(n, Date.now()).first())
    },
    async putSession(h, s) {
      await env.DB.prepare('INSERT INTO sessions (hash, owner, login, created_at, expires_at, kind, label, scope, names, last_seen) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)')
        .bind(h, s.owner, s.login, s.createdAt, s.expiresAt, s.kind ?? 'cli', s.label ?? '', s.scope ?? '', s.names ? JSON.stringify(s.names) : '', s.lastSeen ?? 0).run()
    },
    async touchSession(h, now) { await env.DB.prepare('UPDATE sessions SET last_seen = ? WHERE hash = ?').bind(now, h).run() },
    async sessionsOf(o) { return ((await env.DB.prepare('SELECT * FROM sessions WHERE owner = ? ORDER BY created_at DESC LIMIT 200').bind(o).all()).results as any[]).map((r) => ({ ...sessionRow(r), hash: r.hash })) },
    async getSession(h) {
      const r: any = await env.DB.prepare('SELECT * FROM sessions WHERE hash = ?').bind(h).first()
      return r ? sessionRow(r) : null
    },
    async deleteSession(h) { await env.DB.prepare('DELETE FROM sessions WHERE hash = ?').bind(h).run() },
    async byOwner(o) { return ((await env.DB.prepare('SELECT * FROM deployments WHERE owner = ? ORDER BY created_at DESC LIMIT 100').bind(o).all()).results as any[]).map(row) },
    async getCli(key) {
      const v = await env.BUNDLES.get(`cli/${key}`, 'arrayBuffer')
      return v ? new Uint8Array(v) : null
    },
    async logEntries(n, q) { return d1LogEntries(env.DB, n, q) },
    async logs(n, k) { return ((await env.DB.prepare('SELECT line FROM (SELECT at, line FROM logs WHERE name = ? ORDER BY at DESC LIMIT ?) ORDER BY at').bind(n, k).all()).results as any[]).map((r) => r.line) },
  }
}

/** Every fetch a tenant makes goes through here. */
export class Outbound extends WorkerEntrypoint<Env> {
  async fetch(req: Request) {
    // every redirect hop is checked too (a redirect must not reach tin.ad itself or a private address)
    return egressFetch(req)
  }
}

/** Tenant output → that deployment's logs (the name comes from props, set by the platform, not by the tenant). */
export class Logger extends WorkerEntrypoint<Env> {
  async write(line: string) {
    const name = (this.ctx as any).props.name as string
    await d1Store(this.env).appendLog(name, `${new Date().toISOString()} ${String(line).slice(0, 1000)}`, DEFAULT_LIMITS.maxLogLines, { level: levelOf(String(line)) })
  }
}

/** Tenant spans (TENANT_MAIN's processor) → tin_spans. The deployment comes from props, set by the platform, never from the tenant. */
export class Spans extends WorkerEntrypoint<Env> {
  async write(batch: unknown) {
    const name = (this.ctx as any).props.name as string
    await d1Spans(this.env.DB).write(name, normalize(name, batch), Date.now())
  }
}

function deps(env: Env, ctx: ExecutionContext): Deps {
  const exportsOf = (ctx as any).exports
  return {
    store: d1Store(env),
    sealKey: env.TIN_SEAL_KEY,
    hostnames: env.TIN_HOSTNAMES ?? 'pool',
    runtime: runtime as { modules: Record<string, string>; wasm?: Record<string, string>; id: string },
    installSh: install.sh,
    obs: d1Obs(env.DB),
    spans: d1Spans(env.DB),
    ops: d1Ops(env.DB),
    waitUntil: (p) => ctx.waitUntil(p),
    consoleCss: consoleGen.css,
    consoleFonts: consoleGen.fonts,
    pkg: env.PKGS && env.TIN_PKG_SIGN_KEY ? { store: d1PkgStore(env.DB, env.PKGS), signKey: JSON.parse(env.TIN_PKG_SIGN_KEY) } : undefined,
    siteOrigin: SITE_ORIGIN,
    github: env.GITHUB_CLIENT_SECRET ? githubClient(env.GITHUB_CLIENT_SECRET) : undefined,
    ipLimit: env.IP_LIMIT ? async (ip) => (await env.IP_LIMIT!.limit({ key: ip })).success : undefined,
    loader: (id, code) => {
      const w = env.LOADER.get(id, () => ({
        compatibilityDate: '2026-11-01',
        mainModule: code.mainModule,
        modules: code.modules,
        env: { SECRETS: code.secrets, TIN_LOG: exportsOf.Logger({ props: { name: code.name } }), TIN_SPANS: exportsOf.Spans({ props: { name: code.name } }) },
        globalOutbound: exportsOf.Outbound({ props: { name: code.name } }),
      }))
      return w.getEntrypoint()
    },
  }
}

export default {
  async fetch(req: Request, env: Env, ctx: ExecutionContext) {
    if (!env.TIN_SEAL_KEY || env.TIN_SEAL_KEY.length < 32) return new Response('tin.ad is not configured\n', { status: 503 })
    return handle(req, deps(env, ctx), req.headers.get('cf-connecting-ip') ?? '0.0.0.0')
  },
  async scheduled(_: ScheduledController, env: Env, ctx: ExecutionContext) {
    const day = new Date(Date.now() - 2 * 86400_000).toISOString().slice(0, 10)
    ctx.waitUntil(sweep(deps(env, ctx)).then(() => env.DB.batch([
      env.DB.prepare('DELETE FROM deploy_ips WHERE at < ?').bind(Date.now() - 2 * 86400_000),
      env.DB.prepare('DELETE FROM usage WHERE day < ?').bind(day),
      env.DB.prepare('DELETE FROM sessions WHERE expires_at < ?').bind(Date.now()),
    ])).then(() => d1Obs(env.DB).prune(Date.now())).then(() => d1Spans(env.DB).prune(Date.now())))
  },
}
