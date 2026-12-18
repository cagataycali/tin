// tin.ad from the command line: `tin deploy app.tin` (no --target), `tin ls`, `tin logs`, `tin undeploy` (`rm`), `tin secrets`,
// `tin login`, `tin logout`, `tin whoami`.
// Node only. Talks to the control plane at https://api.tin.ad (TIN_API overrides it; tests pass a fetch that
// calls cloud/platform.ts in-process).
//
// Decisions:
// - The build compiles the file as a server (`compile(..., { serve: true })`) and checks it against the
//   cloudflare target: tin.ad runs on Workers, so the same target rules apply with the same errors. Only
//   app.wasm and manifest.json are uploaded; the platform runs its own src/serve.ts + runtime around them.
// - Deploy keys live in ~/.tin/cloud.json (0600), one per deployment. Redeploying the same file reuses its
//   deployment and name until it expires; `--new` makes a new one.
// - Secrets: names and destination are shown, and the user says yes before any value leaves the machine
//   (`--yes` for scripts). Long-lived cloud access keys (AWS_ACCESS_KEY_ID + AWS_SECRET_ACCESS_KEY) are
//   refused unless `--allow-access-keys`: a scoped key (a Bedrock API key) is the right thing to hand a host.
//   Values go in the HTTPS body only, never in argv, never on disk.
// - Sign-in: `tin login` runs the GitHub device flow THROUGH api.tin.ad (the server talks to GitHub, checks the
//   token belongs to the tin.ad app, stores none), so this machine only ever stores a tin.ad session token, in
//   ~/.tin/session.json (0600). Signed in, deploys are owned and kept, `--name` works, and ls/logs/rm/secrets
//   reach every deployment the account owns from any machine. TIN_SESSION overrides the file (CI).

import { chmodSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { homedir } from 'node:os'
import { basename, join, relative, resolve } from 'node:path'
import { CompileError } from './compiler.ts'
import { localSecrets } from './local-secrets.ts'
import { checkTarget, forTarget, formatTargetErrors, secretsForModel } from './deploy.ts'
import { noEndpointsNote } from './server-check.ts'
import { noEndpoints } from './deploy-build.ts'
import type { Manifest } from './deploy.ts'
import { compile } from './compiler.ts'
import { bundle } from './modules.ts'
import { tokenize } from './lexer.ts'
import { providerInfo } from './provider-info.ts'
import type { Meta } from './ir.ts'
import { checkName } from './cloud-names.ts'
import { TESTNETS, registerCalldata } from './eip8004.ts'

export const DEFAULT_API = 'https://api.tin.ad'
const LONG_LIVED = ['AWS_ACCESS_KEY_ID', 'AWS_SECRET_ACCESS_KEY', 'AWS_SESSION_TOKEN']

export interface CloudIO {
  fetch: (url: string, init?: RequestInit) => Promise<Response>
  log: (s: string) => void
  err: (s: string) => void
  env: (name: string) => string | undefined
  askSecret: (name: string, why: string) => Promise<string | undefined>
  /** y/N question; resolves false when there is no terminal. */
  confirm: (q: string) => Promise<boolean>
  /** Where cloud.json lives (default ~/.tin). */
  home: string
  now?: () => number
  /** Wait between device-flow polls (tests pass a no-op). */
  sleep?: (ms: number) => Promise<void>
  /** tests: stop following after this many SSE connections */
  followRounds?: number
}

interface Saved { key: string; url: string; source: string; createdAt: string; expiresAt: string | null }
interface State { deployments: Record<string, Saved> }

function statePath(io: CloudIO) { return join(io.home, 'cloud.json') }
function load(io: CloudIO): State {
  try { return JSON.parse(readFileSync(statePath(io), 'utf8')) } catch { return { deployments: {} } }
}
function save(io: CloudIO, s: State) {
  mkdirSync(io.home, { recursive: true })
  writeFileSync(statePath(io), JSON.stringify(s, null, 2) + '\n', { mode: 0o600 })
  chmodSync(statePath(io), 0o600)
}
type SessionIO = Pick<CloudIO, 'home' | 'env'>
const api = (io: SessionIO) => (io.env('TIN_API') ?? DEFAULT_API).replace(/\/+$/, '')

/** Why a URL must not be used: plain http to anywhere but this machine ('' = fine). Session tokens, deploy keys and
 *  secret values go in these requests (compiler/cloud.tin refuses the same). */
export function insecureApi(url: string): string {
  if (!/^http:\/\//i.test(url)) return ''
  let u: URL | undefined
  try { u = new URL(url) } catch {}
  if (u && !u.username && !u.password && (u.hostname === 'localhost' || u.hostname === '[::1]' || /^127\.\d+\.\d+\.\d+$/.test(u.hostname))) return ''
  return `refusing to talk to ${url} over plain http: keys and secrets would cross the network unencrypted; use https (http is only for 127.0.0.1 and localhost)`
}

interface SavedSession { session: string; login: string; owner: string; api: string; expiresAt: string }
const sessionPath = (io: SessionIO) => join(io.home, 'session.json')
/** The tin.ad session token, if signed in (for this API). */
export function sessionToken(io: SessionIO): string | undefined {
  const env = io.env('TIN_SESSION')
  if (env) return env
  try {
    const s: SavedSession = JSON.parse(readFileSync(sessionPath(io), 'utf8'))
    return s.api === api(io) ? s.session : undefined
  } catch { return undefined }
}
function savedSession(io: CloudIO): SavedSession | undefined {
  try { return JSON.parse(readFileSync(sessionPath(io), 'utf8')) } catch { return undefined }
}

/** Headers for a call: the session (when signed in) as the bearer, and the deployment's key alongside it. */
function authHeaders(io: CloudIO, key?: string): Record<string, string> {
  const s = sessionToken(io)
  if (s) return { authorization: `Bearer ${s}`, ...(key ? { 'x-tin-deploy-key': key } : {}) }
  return key ? { authorization: `Bearer ${key}` } : {}
}

async function call(io: CloudIO, method: string, path: string, body?: unknown, key?: string, headers?: Record<string, string>): Promise<{ status: number; body: any }> {
  let r: Response
  const bad = insecureApi(api(io))
  if (bad) return { status: 0, body: { error: bad } }
  try {
    r = await io.fetch(api(io) + path, { method, headers: { 'content-type': 'application/json', ...(headers ?? authHeaders(io, key)) }, body: body === undefined ? undefined : JSON.stringify(body) })
  } catch (e) {
    return { status: 0, body: { error: `cannot reach ${api(io)}: ${(e as Error).message}` } }
  }
  const text = await r.text()
  try { return { status: r.status, body: JSON.parse(text) } } catch { return { status: r.status, body: { error: text.slice(0, 300) } } }
}
const failMsg = (b: any) => `${b?.error ?? 'failed'}${b?.fix ? `\n  fix: ${b.fix}` : ''}`


/** Build for tin.ad: compile as a server (a file of agents needs no main; each agent is an endpoint) and write
 *  the manifest the platform reads. Only wasm + manifest are uploaded; tin.ad runs its own src/serve.ts around it. */
export function buildForCloud(file: string, src: string): { ok: true; manifest: Manifest; wasm: Uint8Array; note?: string } | { ok: false; message: string } {
  let joined: ReturnType<typeof bundle>
  let compiled: ReturnType<typeof compile>
  try {
    joined = bundle(file, src)
    compiled = compile(joined.src, file, { serve: true, deployed: true, segments: joined.segments })
  } catch (e) {
    return { ok: false, message: e instanceof CompileError ? e.message : `tin: ${(e as Error).message}` }
  }
  const manifest = cloudManifest(file, joined.src, compiled.meta)
  const errs = checkTarget(manifest, 'cloudflare')
  // a deployment nobody could ask anything is refused, in the words of tin deploy --target (src/deploy-build.ts)
  const silent = errs.length ? undefined : silentBuild(manifest, compiled.meta)
  if (silent) errs.push(silent)
  if (errs.length) return { ok: false, message: formatTargetErrors(file, 'cloudflare', errs).replaceAll('--target cloudflare', 'tin.ad, which runs on Cloudflare Workers') }
  return { ok: true, manifest: forTarget(manifest, 'cloudflare'), wasm: compiled.wasm, note: noEndpointsNote(compiled.meta) }
}

/** noEndpoints for a tin.ad build: its manifest lists no ws handler route, no /mcp for served tools and no unlisted
 *  agent, so those come from the module's meta, counted as a platform build's manifest counts them. */
function silentBuild(manifest: Manifest, meta: Meta) {
  const server = meta.server
  if (!server || server.wsh?.length || server.tools.length) return undefined
  const unlisted = meta.agents.map((a) => a.name).filter((n) => n && !server.agents.includes(n))
  return noEndpoints({ ...manifest, unlisted })
}

/** manifest/1 from the compiled module's meta (routes, agents) and the source's model strings (secret names). */
export function cloudManifest(file: string, src: string, meta: Meta): Manifest {
  const server = meta.server ?? { name: 'App', grants: ['net.listen'], agents: meta.agents.map((a) => a.name), tools: [], routes: [], ws: [], port: 8080 }
  // model strings from the tokens (as deploy-build does), so a model named in a comment is not a secret the program needs
  const toks = tokenize(src)
  const models = toks.flatMap((t, i) => t.kind === 'ident' && t.text === 'model' && toks[i + 1]?.text === ':' && toks[i + 2]?.kind === 'str' && toks[i + 2].parts?.length === 1 && typeof toks[i + 2].parts![0] === 'string' ? [toks[i + 2].parts![0] as string] : [])
  const secrets: Manifest['secrets'] = []
  for (const model of models) {
    for (const name of secretsForModel(model)) {
      if (secrets.some((x) => x.name === name)) continue
      const p = providerInfo.find((x) => x.env[0] === name)
      secrets.push({ name, for: p?.prefix || 'model', required: true, ...(name === 'AWS_BEARER_TOKEN_BEDROCK' ? { or: [['AWS_ACCESS_KEY_ID', 'AWS_SECRET_ACCESS_KEY']] } : {}) })
    }
  }
  const exposed = meta.agents.filter((a) => server.agents.includes(a.name))
  const routes: Manifest['routes'] = [
    ...server.routes.map((r) => ({ method: r.method, path: r.path, kind: 'http' as const, handler: r.export })),
    ...exposed.filter((a) => !a.voice).map((a) => ({ method: 'POST', path: `/agents/${a.name}`, kind: 'agent' as const, agent: a.name, stream: 'sse' as const })),
    ...server.ws.map((w) => ({ method: 'GET', path: w.path, kind: 'ws' as const, agent: w.agent, voice: meta.agents.find((a) => a.name === w.agent)?.voice })),
    ...(exposed.some((a) => !a.voice) ? [{ method: 'POST', path: '/mcp', kind: 'mcp' as const }] : []),
  ]
  const agentModel = (name: string) => new RegExp(`agent\\s+${name}\\s*\\{[^}]*?model:\\s*"([^"]*)"`).exec(src)?.[1] ?? ''
  return {
    tin: 'manifest/1', name: basename(file).replace(/\.tin$/, ''), source: basename(file), compiler: 'tin (tin.ad build)',
    files: { wasm: 'app.wasm', server: 'server.js', worker: 'worker.js', node: 'node.js' },
    server: { name: server.name, declared: !!meta.server && !meta.server.implicit, port: server.port ?? 8080 },
    routes,
    agents: exposed.map((a) => {
      const model = agentModel(a.name)
      return { name: a.name, description: a.description, voice: !!a.voice, model, provider: model.includes(':') ? model.split(':')[0] : model, tools: [], guarded: [], endpoints: a.voice ? {} : { http: `/agents/${a.name}`, mcp: '/mcp' } }
    }),
    capabilities: { granted: server.grants, used: [] },
    secrets, env: [],
    needs: {
      listen: true, http: true, sse: exposed.length > 0, ws: server.ws.length > 0, voice: server.ws.some((w) => meta.agents.find((a) => a.name === w.agent)?.voice),
      mcp: exposed.length > 0, jspi: true, fetch: models.some((m) => m !== 'mock'), codegen: meta.agents.some((a) => a.code),
      node: !!meta.imports?.length || models.some((m) => m.startsWith('bedrock-sonic:')), tcp: false, py: /\bimport\s+py\b/.test(src),
    },
    limits: { maxBodyBytes: 1 << 20, requestTimeoutMs: 120000, maxConcurrent: 64, memoryPages: 1024 },
  }
}

/** Pick secret values for the manifest. Returns null when the user said no or a refusal applies. */
async function secretsFor(m: Manifest, io: CloudIO, o: { yes: boolean; allowAccessKeys: boolean }, host: string): Promise<{ values: Record<string, string>; missing: string[] } | null> {
  const values: Record<string, string> = {}
  const fromEnv: string[] = []
  const missing: string[] = []
  for (const s of m.secrets) {
    const sets = [[s.name], ...(s.or ?? [])]
    const found = sets.find((set) => set.every((n) => io.env(n)))
    if (found && found.some((n) => LONG_LIVED.includes(n)) && !o.allowAccessKeys) {
      io.err(`tin deploy: ${s.name} is not set, and your environment has ${found.join(' + ')}, long-lived cloud access keys.\n  tin will not send those to ${host} unless you pass --allow-access-keys.\n  fix: use a scoped key instead (for bedrock: export AWS_BEARER_TOKEN_BEDROCK=<a Bedrock API key>)`)
      return null
    }
    if (found) {
      for (const n of found) { values[n] = io.env(n)!; fromEnv.push(n) }
      continue
    }
    if (!s.required) continue
    const v = await io.askSecret(s.name, `${s.for} key`)
    if (v) values[s.name] = v
    else missing.push(s.name)
  }
  if (fromEnv.length && !o.yes) {
    const ok = await io.confirm(`send ${fromEnv.join(', ')} from your environment to ${host}'s secret store?`)
    if (!ok) {
      io.err(`tin deploy: not sent. Pass --yes to send ${fromEnv.join(', ')}, or unset ${fromEnv.length === 1 ? 'it' : 'them'} and run tin deploy in a terminal to type a value.`)
      return null
    }
  }
  return { values, missing }
}

export interface DeployOptions { yes?: boolean; allowAccessKeys?: boolean; name?: string; fresh?: boolean }

export async function cloudDeploy(file: string, o: DeployOptions, io: CloudIO): Promise<number> {
  let src: string
  try { src = readFileSync(file, 'utf8') } catch { io.err(`tin: cannot read ${file}`); return 2 }
  if (o.name) {
    const c = checkName(o.name)
    if (!c.ok) { io.err(`tin deploy --name: ${c.reason}\n  fix: ${c.fix}`); return 2 }
  }
  const b = buildForCloud(file, src)
  if (!b.ok) { io.err(b.message); return 1 }
  if (b.note) io.err(b.note)
  const bad = insecureApi(api(io))
  if (bad) { io.err(`tin deploy: ${bad}`); return 1 }
  const state = load(io)
  const source = resolve(file)
  const now = (io.now ?? Date.now)()
  const existing = o.fresh || o.name ? undefined : Object.entries(state.deployments).find(([, d]) => d.source === source && (!d.expiresAt || Date.parse(d.expiresAt) > now))
  if (o.name && !sessionToken(io)) { io.err(`tin deploy --name: custom names need an account\n  fix: tin login   (or drop --name for a generated name that lasts 24 h)`); return 2 }
  const host = existing ? existing[1].url.replace(/^https:\/\//, '') : 'tin.ad'
  const sec = await secretsFor(b.manifest, io, { yes: !!o.yes, allowAccessKeys: !!o.allowAccessKeys }, host)
  if (!sec) return 1
  // Only the compiled module and its manifest: tin.ad runs its own copy of the Tin runtime around it.
  const body = { manifest: b.manifest, wasm: Buffer.from(b.wasm).toString('base64'), secrets: sec.values, ...(o.name ? { name: o.name } : {}) }
  const kb = Math.round(JSON.stringify(body).length / 1024)
  io.log(`uploading ${basename(file)} (${kb} KB) to ${existing ? existing[1].url : api(io)}`)
  const r = existing
    ? await call(io, 'PUT', `/v1/deployments/${existing[0]}`, body, existing[1].key)
    : await call(io, 'POST', '/v1/deployments', body)
  if (r.status !== 200 && r.status !== 201) { io.err(`tin deploy: ${failMsg(r.body)}`); return 1 }
  const d = r.body
  state.deployments[d.name] = { key: existing ? existing[1].key : d.key, url: d.url, source, createdAt: d.createdAt, expiresAt: d.expiresAt }
  save(io, state)
  const left = d.expiresAt ? Math.round((Date.parse(d.expiresAt) - now) / 3600_000) : null
  const who = savedSession(io)?.login
  io.log(`\nlive: ${d.url}${existing ? ` (version ${d.version})` : ''}${left !== null ? `   anonymous, expires in ${left} h (tin login keeps it)` : `   kept${who ? `, owned by @${who}` : ''}`}`)
  for (const a of d.agents ?? []) {
    io.log(`  agent ${a.name}: curl -N ${a.endpoint} -H 'accept: text/event-stream' -d '{"prompt":"hello"}'`)
    io.log(`    EIP-8004: ${a.registration}`)
  }
  if (!(d.agents ?? []).length) io.log(`  curl ${d.url}/`)
  const missing = [...new Set([...(d.missingSecrets ?? []), ...sec.missing])]
  if (missing.length) io.log(`  missing secret${missing.length === 1 ? '' : 's'}: ${missing.join(', ')}; its agents fail until you run: tin secrets set ${missing[0]} --app ${d.name}`)
  const granted = b.manifest.capabilities?.granted ?? []
  if (granted.length) io.log(`  granted: ${granted.join(', ')}   (what the compiler let it use)`)
  io.log(`  manage: tin ls · tin logs ${d.name} · tin undeploy ${d.name}`)
  // the console is for owned deployments (anonymous ones have none): same words as the console's Overview
  if (left === null) io.log(`  watch: ${api(io).replace(/\/+$/, '')}/console/d/${d.name}   (requests, traces, logs, cost)`)
  return 0
}

function pick(io: CloudIO, name: string | undefined): [string, Saved] | string {
  const all = Object.entries(load(io).deployments)
  if (name) {
    const hit = all.find(([n]) => n === name)
    // Signed in: tin.ad decides whether this account owns it (deployed from another machine, or with --name).
    if (!hit && sessionToken(io)) return [name, { key: '', url: `https://${name}.tin.ad`, source: '', createdAt: '', expiresAt: null }]
    return hit ?? `no deploy key for '${name}' in ${statePath(io)} (tin ls shows yours; tin login reaches deployments you own from any machine)`
  }
  if (all.length === 1) return all[0]
  return all.length ? `which deployment? ${all.map(([n]) => n).join(', ')}` : 'nothing deployed from this machine yet (tin deploy app.tin)'
}

export async function cloudLs(io: CloudIO): Promise<number> {
  const s = load(io)
  const names = Object.keys(s.deployments)
  const shown = new Set<string>()
  if (sessionToken(io)) {
    const r = await call(io, 'GET', '/v1/deployments')
    if (r.status !== 200) { io.err(`tin ls: ${failMsg(r.body)}`); return 1 }
    io.log(`@${r.body.login} owns ${r.body.deployments.length} deployment${r.body.deployments.length === 1 ? '' : 's'}${r.body.deployments.length ? ':' : ''}`)
    for (const v of r.body.deployments) {
      shown.add(v.name)
      const src = s.deployments[v.name]?.source
      io.log(`${v.name}  ${v.url}  v${v.version}  kept${src ? `  ${relative(process.cwd(), src) || src}` : ''}${v.agents?.length ? `  agents: ${v.agents.map((a: any) => a.name).join(', ')}` : ''}`)
    }
  }
  const rest = names.filter((n) => !shown.has(n))
  if (!rest.length && !shown.size) { io.log('nothing deployed from this machine yet (tin deploy app.tin)'); return 0 }
  if (rest.length && shown.size) io.log('from this machine (deploy keys in ~/.tin/cloud.json):')
  for (const n of rest) {
    const d = s.deployments[n]
    const r = await call(io, 'GET', `/v1/deployments/${n}`, undefined, d.key)
    // 404 (since the console: a key that opens nothing) or 401 (older tin.ad): the deployment is gone
    if (r.status === 404 || r.status === 401) { io.log(`${n}  gone (expired or removed)`); delete s.deployments[n]; continue }
    const v = r.body
    io.log(`${n}  ${d.url}  v${v.version ?? '?'}  ${v.expired ? 'expired' : v.expiresAt ? `expires ${v.expiresAt}` : 'kept'}  ${relative(process.cwd(), d.source) || d.source}${v.agents?.length ? `  agents: ${v.agents.map((a: any) => a.name).join(', ')}` : ''}`)
  }
  save(io, s)
  return 0
}

export interface FollowOptions {
  follow?: boolean
  /** logs */
  level?: string
  grep?: string
  /** requests */
  status?: string
  agent?: string
  route?: string
  errors?: boolean
  range?: string
}

/** Follow an SSE endpoint, reconnecting with Last-Event-ID when the server ends a connection (tin.ad closes each after ~25 s).
 *  Stops on SIGINT, on a non-200, or after io.followRounds connections (tests). */
async function follow(io: CloudIO, path: string, key: string | undefined, onEvent: (data: any) => void): Promise<number> {
  let last = ''
  let rounds = 0
  for (;;) {
    if (io.followRounds !== undefined && rounds++ >= io.followRounds) return 0
    let r: Response
    try {
      r = await io.fetch(api(io) + path, { headers: { accept: 'text/event-stream', ...authHeaders(io, key), ...(last ? { 'last-event-id': last } : {}) } })
    } catch (e) {
      io.err(`cannot reach ${api(io)}: ${(e as Error).message}; retrying`)
      await (io.sleep ?? ((ms) => new Promise((d) => setTimeout(d, ms))))(2000)
      continue
    }
    if (r.status !== 200 || !r.body) {
      let b: any = {}
      try { b = JSON.parse(await r.text()) } catch {}
      io.err(failMsg(b))
      return 1
    }
    const reader = r.body.pipeThrough(new TextDecoderStream()).getReader()
    let buf = ''
    for (;;) {
      const { done, value } = await reader.read()
      if (done) break
      buf += value
      let i: number
      while ((i = buf.indexOf('\n\n')) >= 0) {
        const block = buf.slice(0, i)
        buf = buf.slice(i + 2)
        const id = /^id: (.*)$/m.exec(block)?.[1]
        const data = /^data: (.*)$/m.exec(block)?.[1]
        if (id) last = id
        if (data) { try { onEvent(JSON.parse(data)) } catch { /* not JSON: skip */ } }
      }
    }
  }
}

const hhmmss = (t: number | string) => new Date(t).toISOString().slice(11, 19)
const ms = (n: number | null | undefined) => (n === null || n === undefined ? '—' : n < 1000 ? `${Math.round(n)} ms` : `${(n / 1000).toFixed(2)} s`)
const pad = (s: string, n: number) => (s.length >= n ? s : s + ' '.repeat(n - s.length))
const qs = (o: Record<string, string | undefined>) => { const p = new URLSearchParams(Object.entries(o).filter(([, v]) => v) as [string, string][]).toString(); return p ? `&${p}` : '' }

export async function cloudLogs(name: string | undefined, io: CloudIO, o: FollowOptions = {}): Promise<number> {
  const p = pick(io, name)
  if (typeof p === 'string') { io.err(`tin logs: ${p}`); return 2 }
  const filters = qs({ level: o.level, q: o.grep })
  if (o.follow) {
    // the newest lines first, then live ones as they come
    const r = await call(io, 'GET', `/v1/deployments/${p[0]}/logs?limit=50${filters}`, undefined, p[1].key)
    if (r.status !== 200) { io.err(`tin logs: ${failMsg(r.body)}`); return 1 }
    for (const l of r.body.lines) io.log(l)
    const rc = await follow(io, `/v1/deployments/${p[0]}/logs?follow=1${filters}`, p[1].key, (e) => io.log(e.line))
    return rc
  }
  const r = await call(io, 'GET', `/v1/deployments/${p[0]}/logs?limit=200${filters}`, undefined, p[1].key)
  if (r.status !== 200) { io.err(`tin logs: ${failMsg(r.body)}`); return 1 }
  for (const l of r.body.lines) io.log(l)
  if (!r.body.lines.length) io.log(filters ? '(no lines match)' : `(no requests yet: curl ${p[1].url}/)`)
  return 0
}

function requestLine(r: any): string {
  const t = r.tokens
  const tok = t ? `${t.tokIn}/${t.tokOut} tok${t.tokCacheRead ? ` (${t.tokCacheRead} cached)` : ''}` : ''
  return [hhmmss(r.at), pad(`${r.method} ${r.path}`, 28), String(r.status), pad(ms(r.durMs), 8), pad(tok, 18), pad(t?.model ?? '', 18), r.traceId, r.err ? `  ${r.err}` : ''].join('  ').trimEnd()
}

/** tin requests [name] [-f] [--status 5xx|404] [--agent A] [--route /x]: newest first (oldest first while following). */
export async function cloudRequests(name: string | undefined, io: CloudIO, o: FollowOptions = {}): Promise<number> {
  const p = pick(io, name)
  if (typeof p === 'string') { io.err(`tin requests: ${p}`); return 2 }
  const filters = qs({ status: o.status, agent: o.agent, route: o.route })
  const r = await call(io, 'GET', `/v1/deployments/${p[0]}/requests?limit=${o.follow ? 20 : 50}${filters}`, undefined, p[1].key)
  if (r.status !== 200) { io.err(`tin requests: ${failMsg(r.body)}`); return 1 }
  const rows = r.body.requests as any[]
  if (o.follow) {
    for (const x of [...rows].reverse()) io.log(requestLine(x))
    return follow(io, `/v1/deployments/${p[0]}/requests?follow=1${filters}`, p[1].key, (e) => io.log(requestLine(e)))
  }
  for (const x of rows) io.log(requestLine(x))
  if (!rows.length) io.log('(no requests match in the last 7 days)')
  else io.log(`(newest ${rows.length}; tin traces ${p[0]} <trace id> shows one)`)
  return 0
}

/** a robot span's numbers in a trace tree (src/robot-prelude.ts __rt_*): ticks, missed, clipped, why it ended */
function robotNote(a: Record<string, unknown>): string {
  const x = [a['tin.robot.ticks'] !== undefined ? `${a['tin.robot.ticks']} ticks` : '', a['tin.robot.hz'] ? `${a['tin.robot.hz']} Hz` : '', Number(a['tin.robot.misses'] ?? 0) ? `${a['tin.robot.misses']} missed` : '',
    Number(a['tin.robot.clips'] ?? 0) ? `${a['tin.robot.clips']} clipped` : '', a['tin.robot.policy.max_ms'] ? `policy ≤ ${a['tin.robot.policy.max_ms']} ms` : '', a['tin.robot.stopped_by'] ? `ended by ${a['tin.robot.stopped_by']}` : '']
  return x.filter(Boolean).join(' · ')
}

/** The OTEL_* variables that send a program's traces to the tin.ad console (tin run --console; `tin robots --env` prints them). */
export function consoleTelemetryEnv(io: SessionIO): Record<string, string> | { error: string } {
  const t = sessionToken(io)
  if (!t) return { error: 'the console needs a tin.ad session: run `tin login` first' }
  return { OTEL_TRACES_EXPORTER: 'otlp', OTEL_EXPORTER_OTLP_TRACES_ENDPOINT: `${api(io)}/v1/traces`, OTEL_EXPORTER_OTLP_TRACES_PROTOCOL: 'http/json', OTEL_EXPORTER_OTLP_TRACES_HEADERS: `authorization=Bearer%20${t}` }
}

/** tin robots | tin robots <trace id> | tin robots --env: robot runs (yours, from your deployments and machines), one run, or the env for WASI/native. */
export async function cloudRobots(id: string | undefined, io: CloudIO, o: { env?: boolean } = {}): Promise<number> {
  if (o.env) {
    const e = consoleTelemetryEnv(io)
    if ('error' in e) { io.err(`tin robots: ${e.error}`); return 1 }
    // for a WASI or native build: `eval "$(tin robots --env)"`, then run it (the session token is in these lines: keep them out of logs)
    for (const [k, v] of Object.entries(e)) io.log(`export ${k}='${v}'`)
    return 0
  }
  if (!sessionToken(io)) { io.err('tin robots: needs a tin.ad session: run `tin login` (then `tin run --console robot.tin`)'); return 1 }
  const r = await call(io, 'GET', '/v1/robots')
  if (r.status !== 200) { io.err(`tin robots: ${failMsg(r.body)}`); return 1 }
  const runs = r.body.runs as any[]
  const host = api(io).replace(/^https?:\/\//, '')
  if (!id) {
    for (const x of runs) io.log([new Date(x.startUs / 1000).toISOString().slice(5, 19).replace('T', ' '), pad(`${x.kind} (${x.model})`, 22), pad(`${x.hz} Hz`, 7), pad(`${x.ticks} ticks`, 11), pad(x.misses ? `${x.misses} missed` : '', 10), pad(x.clips ? `${x.clips} clipped` : '', 12), pad(x.stoppedBy + (x.fault ? `: ${x.fault}` : ''), 24), pad(x.source, 10), x.traceId].join('  ').trimEnd())
    io.log(runs.length ? `(newest ${runs.length}; tin robots <trace id> shows one)` : '(no robot runs in the last 7 days: `tin run --console robot.tin` sends one)')
    return 0
  }
  const run = runs.find((x) => x.traceId === id || x.traceId.startsWith(id))
  if (!run) { io.err(`tin robots: no run with trace ${id} in the last 7 days (tin robots lists them)`); return 1 }
  const d = (await call(io, 'GET', `/v1/robots/${run.source}/${run.traceId}/${run.spanId}`)).body
  io.log(`${d.kind} (${d.model} in ${d.world})  ${new Date(d.startUs / 1000).toISOString().replace('T', ' ').slice(0, 19)} UTC  ${d.policy}`)
  io.log(`  ${d.ticks} of ${d.planned} ticks at ${d.hz} Hz${d.paced ? ' (paced)' : ''} · ${d.misses} missed · ${d.clips} clipped · ended by ${d.stoppedBy}${d.fault ? `: ${d.fault}` : ''}`)
  for (const [label, h] of [['policy', d.latency?.policy], ['tick', d.latency?.tick]] as const) {
    if (!h) continue
    io.log(`  ${label} time: p50 ≤ ${h.p50} ms · p95 ≤ ${h.p95} ms · max ${h.max} ms (${h.n} calls)`)
    const top = Math.max(1, ...h.counts)
    h.counts.forEach((c: number, i: number) => { if (c) io.log(`    ${pad(i < h.bounds.length ? `≤ ${h.bounds[i]} ms` : `> ${h.bounds[h.bounds.length - 1]} ms`, 12)} ${'█'.repeat(Math.max(1, Math.round((c / top) * 30)))} ${c}`) })
  }
  for (const e of (d.events as any[]).filter((x) => x.name !== 'robot.clip').slice(0, 20)) io.log(`  ${pad(`${e.window} s`, 6)} ${e.name.replace(/^robot\./, '')}  ${Object.entries(e.attrs).map(([k, v]) => `${k}=${v}`).join(' ')}`)
  io.log(`(in the console: https://${host}/console/robots/${run.source}/${run.traceId}/${run.spanId})`)
  return 0
}

/** tin traces [name] [--errors] | tin traces <name> <trace id>: the list, or one trace as a tree. */
export async function cloudTraces(name: string | undefined, traceId: string | undefined, io: CloudIO, o: FollowOptions = {}): Promise<number> {
  // `tin traces <trace id>` with one deployment on this machine
  if (name && /^[0-9a-f]{32}$/.test(name) && !traceId) { traceId = name; name = undefined }
  const p = pick(io, name)
  if (typeof p === 'string') { io.err(`tin traces: ${p}`); return 2 }
  if (!traceId) {
    const r = await call(io, 'GET', `/v1/deployments/${p[0]}/traces?limit=30${o.errors ? '&errors=1' : ''}`, undefined, p[1].key)
    if (r.status !== 200) { io.err(`tin traces: ${failMsg(r.body)}`); return 1 }
    for (const t of r.body.traces as any[]) io.log([hhmmss(t.startUs / 1000), pad(t.root, 28), pad(ms((t.endUs - t.startUs) / 1000), 8), pad(`${t.spans} spans`, 9), pad(t.errors ? `${t.errors} error${t.errors > 1 ? 's' : ''}` : '', 8), pad(t.tokIn + t.tokOut ? `${t.tokIn}/${t.tokOut} tok` : '', 14), t.traceId].join('  ').trimEnd())
    if (!r.body.traces.length) io.log(o.errors ? '(no traces with errors in the last 7 days)' : '(no traces yet)')
    return 0
  }
  if (!/^[0-9a-f]{32}$/.test(traceId)) { io.err('tin traces: a trace id is 32 hex characters (the x-tin-trace header of a response)'); return 2 }
  const r = await call(io, 'GET', `/v1/deployments/${p[0]}/traces/${traceId}`, undefined, p[1].key)
  if (r.status !== 200) { io.err(`tin traces: ${failMsg(r.body)}`); return 1 }
  const { request, spans } = r.body as { request: any; spans: any[] }
  const nodes = [
    ...(request ? [{ id: request.rid, parent: '', name: `${request.method} ${request.route || request.path} → ${request.status}`, start: request.at * 1000, dur: request.durMs * 1000, err: request.err, tok: '' }] : []),
    ...spans.map((x) => ({ id: x.spanId, parent: x.parentId, name: x.sname, start: x.startUs, dur: x.durUs, err: x.status === 2 ? x.err || 'error' : '', tok: x.sname.startsWith('robot.') ? robotNote(x.attrs ?? {}) : x.tokIn || x.tokOut ? `${x.tokIn} in · ${x.tokOut} out${x.tokCacheRead ? ` · ${x.tokCacheRead} cache read` : ''}${x.tokReasoning ? ` · ${x.tokReasoning} thinking` : ''}${x.model ? ` · ${x.model}` : ''}` : '' })),
  ]
  const ids = new Set(nodes.map((n) => n.id))
  const kids = new Map<string, typeof nodes>()
  const roots: typeof nodes = []
  for (const n of nodes) {
    const par = n.parent && ids.has(n.parent) ? n.parent : request && n.id !== request.rid ? request.rid : ''
    if (par) kids.set(par, [...(kids.get(par) ?? []), n]); else roots.push(n)
  }
  const t0 = Math.min(...nodes.map((n) => n.start))
  io.log(`trace ${traceId}  ${new Date(t0 / 1000).toISOString().replace('T', ' ').slice(0, 19)} UTC`)
  const walk = (n: (typeof nodes)[0], depth: number) => {
    io.log(`${'  '.repeat(depth)}${pad(n.name, Math.max(1, 40 - depth * 2))}  +${pad(ms((n.start - t0) / 1000), 8)} ${pad(ms(n.dur / 1000), 8)}${n.tok ? `  ${n.tok}` : ''}${n.err ? `  ERROR ${n.err}` : ''}`)
    for (const k of (kids.get(n.id) ?? []).sort((a, b) => a.start - b.start)) walk(k, depth + 1)
  }
  for (const n of roots.sort((a, b) => a.start - b.start)) walk(n, 0)
  io.log(`(in the console: https://${api(io).replace(/^https?:\/\//, '')}/console/d/${p[0]}/t/${traceId})`)
  return 0
}

/** tin metrics [name] [--range 1h|24h|7d] */
export async function cloudMetrics(name: string | undefined, io: CloudIO, o: FollowOptions = {}): Promise<number> {
  const p = pick(io, name)
  if (typeof p === 'string') { io.err(`tin metrics: ${p}`); return 2 }
  const range = o.range ?? '24h'
  if (!['1h', '24h', '7d'].includes(range)) { io.err('tin metrics: --range is 1h, 24h or 7d'); return 2 }
  const r = await call(io, 'GET', `/v1/deployments/${p[0]}/metrics?range=${range}`, undefined, p[1].key)
  if (r.status !== 200) { io.err(`tin metrics: ${failMsg(r.body)}`); return 1 }
  const m = r.body
  io.log(`${p[0]}, last ${range} (since ${m.since.slice(0, 16).replace('T', ' ')} UTC)`)
  io.log(`  requests     ${m.requests}`)
  io.log(`  errors       ${m.errors}${m.errorRate !== null ? ` (${(m.errorRate * 100).toFixed(1)}%)` : ''}`)
  io.log(`  latency      p50 ${ms(m.p50)}  p95 ${ms(m.p95)}  p99 ${ms(m.p99)}`)
  io.log(`  cold starts  ${m.coldStarts}`)
  io.log(`  tokens       ${m.tokens.input} in, ${m.tokens.output} out`)
  io.log(`  est. cost    $${m.costUsd.toFixed(m.costUsd < 1 ? 4 : 2)} (Anthropic list prices; an estimate)`)
  for (const x of m.models as any[]) io.log(`  model ${pad(x.model || '—', 24)} ${x.calls} calls  ${x.tokIn} in  ${x.tokOut} out${x.tokCacheRead ? `  ${x.tokCacheRead} cache read` : ''}${x.tokReasoning ? `  ${x.tokReasoning} thinking` : ''}${x.unpriced ? '  (no price)' : ''}`)
  for (const t of m.tools as any[]) io.log(`  tool  ${pad(`${t.agent}.${t.tool}`, 24)} ${t.calls} calls${t.errors ? `  ${t.errors} failed` : ''}`)
  return 0
}

/** `tin undeploy <name>` (`tin rm` is its older name). A live deployment is deleted for good, so a person says yes
 *  first: asked at a terminal, refused without one, unless --yes. */
export async function cloudRm(name: string | undefined, io: CloudIO, yes = false): Promise<number> {
  if (!name) { io.err('tin undeploy: which deployment? tin undeploy <name> (tin ls shows yours)'); return 2 }
  const p = pick(io, name)
  if (typeof p === 'string') { io.err(`tin undeploy: ${p}`); return 2 }
  if (!yes && !(await io.confirm(`delete the live deployment ${p[0]} (${p[1].url}) with its secrets and logs? This cannot be undone.`))) {
    io.err(`tin undeploy: ${p[0]} was not removed. Answer y at a terminal, or run tin undeploy ${p[0]} --yes`)
    return 1
  }
  const r = await call(io, 'DELETE', `/v1/deployments/${p[0]}`, undefined, p[1].key)
  const gone = r.status === 404 || r.status === 401
  if (gone && !p[1].key) { io.err(`tin undeploy: ${failMsg(r.body)}`); return 1 }
  if (r.status !== 200 && !gone) { io.err(`tin undeploy: ${failMsg(r.body)}`); return 1 }
  const s = load(io)
  delete s.deployments[p[0]]
  save(io, s)
  io.log(`removed ${p[0]}`)
  return 0
}

/** tin secrets ls|set NAME|unset NAME [--app name]; set reads the value from a hidden prompt or stdin, never argv. */
export async function cloudSecrets(args: string[], io: CloudIO, readStdin?: () => Promise<string>): Promise<number> {
  const appAt = args.indexOf('--app')
  const app = appAt >= 0 ? args[appAt + 1] : undefined
  const words = args.filter((a, i) => !a.startsWith('--') && args[i - 1] !== '--app')
  const [sub, secret] = words
  const p = pick(io, app)
  if (typeof p === 'string') { io.err(`tin secrets: ${p}`); return 2 }
  const [name, d] = p
  if (!sub || sub === 'ls') {
    const r = await call(io, 'GET', `/v1/deployments/${name}/secrets`, undefined, d.key)
    if (r.status !== 200) { io.err(`tin secrets: ${failMsg(r.body)}`); return 1 }
    io.log(r.body.names.length ? r.body.names.join('\n') : '(no secrets)')
    return 0
  }
  if ((sub === 'set' || sub === 'unset') && !secret) { io.err(`tin secrets ${sub}: which name? tin secrets ${sub} NAME`); return 2 }
  if (sub === 'set' && words[2]) { io.err('tin secrets set: the value is asked for (or read from stdin), never given as an argument: it would land in shell history and ps'); return 2 }
  let body: unknown
  if (sub === 'set') {
    const bad = insecureApi(api(io))
    if (bad) { io.err(`tin secrets: ${bad}`); return 1 }
    const v = (await io.askSecret(secret, `for ${name}`)) ?? (readStdin ? (await readStdin()).replace(/\r?\n$/, '') : undefined)
    if (!v) { io.err('tin secrets set: no value (type it at the prompt, or pipe it: printf %s "$KEY" | tin secrets set NAME)'); return 2 }
    body = { set: { [secret]: v } }
  } else if (sub === 'unset') body = { unset: [secret] }
  else { io.err(`tin secrets: unknown '${sub}' (ls, set, unset)`); return 2 }
  const r = await call(io, 'PUT', `/v1/deployments/${name}/secrets`, body, d.key)
  if (r.status !== 200) { io.err(`tin secrets: ${failMsg(r.body)}`); return 1 }
  io.log(`${name} secrets: ${r.body.names.join(', ') || '(none)'}`)
  return 0
}

/** tin register [name] [--agent A] [--chain base-sepolia] [--agent-id N]: opt-in EIP-8004 on a testnet.
 *  Without --agent-id: print the register() call to make with your own wallet (tin holds no keys, spends nothing).
 *  With --agent-id: tin.ad checks tokenURI(agentId) on the chain and then lists it in the agent's files. */
export async function cloudRegister(args: string[], io: CloudIO): Promise<number> {
  const val = (f: string) => (args.includes(f) ? args[args.indexOf(f) + 1] : undefined)
  const words = args.filter((a, i) => !a.startsWith('--') && !['--agent', '--chain', '--agent-id'].includes(args[i - 1]))
  const chain = val('--chain') ?? 'base-sepolia'
  const c = TESTNETS[chain]
  if (!c) { io.err(`tin register: '${chain}' is not a supported testnet (${Object.keys(TESTNETS).join(', ')}); tin.ad never registers on a mainnet`); return 2 }
  const p = pick(io, words[0])
  if (typeof p === 'string') { io.err(`tin register: ${p}`); return 2 }
  const [name, d] = p
  const info = await call(io, 'GET', `/v1/deployments/${name}`, undefined, d.key)
  if (info.status !== 200) { io.err(`tin register: ${failMsg(info.body)}`); return 1 }
  const agents: { name: string; registration: string }[] = info.body.agents ?? []
  const agent = val('--agent') ?? (agents.length === 1 ? agents[0].name : undefined)
  const a = agents.find((x) => x.name === agent)
  if (!a) { io.err(`tin register: which agent? --agent ${agents.map((x) => x.name).join('|') || '(this deployment has none)'}`); return 2 }
  const id = val('--agent-id')
  if (id === undefined) {
    io.log(`Register ${a.name} on ${chain} (testnet, chain id ${c.chainId}). tin does not hold keys or send transactions; use your own wallet.`)
    io.log(`  Identity Registry: ${c.registry}   (${c.explorer}/address/${c.registry})`)
    io.log(`  agentURI:          ${a.registration}`)
    io.log(`  call:              register(string agentURI)`)
    io.log(`  calldata:          ${registerCalldata(a.registration)}`)
    io.log(`  with Foundry:      cast send ${c.registry} "register(string)" "${a.registration}" --rpc-url ${c.rpc} --account <your testnet account>`)
    io.log(`Then read the agentId from the Registered event (or the Transfer tokenId) and run:`)
    io.log(`  tin register ${name} --agent ${a.name} --chain ${chain} --agent-id <id>`)
    return 0
  }
  if (!/^\d+$/.test(id)) { io.err('tin register: --agent-id must be a number'); return 2 }
  const r = await call(io, 'PUT', `/v1/deployments/${name}/registrations`, { agent: a.name, chain, agentId: Number(id) }, d.key)
  if (r.status !== 200) { io.err(`tin register: ${failMsg(r.body)}`); return 1 }
  io.log(`${a.name} is agent ${id} on ${chain}; checked on-chain. Listed in ${r.body.registrationFile} and ${r.body.wellKnown}`)
  return 0
}

/** tin login: GitHub device flow through api.tin.ad; stores only the tin.ad session token (0600). */
export async function cloudLogin(io: CloudIO, openUrl?: (url: string) => void): Promise<number> {
  const start = await call(io, 'POST', '/v1/auth/device', {}, undefined, {})
  if (start.status !== 200) { io.err(`tin login: ${failMsg(start.body)}`); return 1 }
  const d = start.body
  io.log(`To sign in to tin.ad with GitHub, open ${d.verification_uri} and enter the code:\n\n    ${d.user_code}\n`)
  openUrl?.(d.verification_uri)
  io.log('waiting for GitHub (Ctrl-C to stop)…')
  const sleep = io.sleep ?? ((ms: number) => new Promise((r) => setTimeout(r, ms)))
  let interval = Math.max(Number(d.interval) || 5, 1)
  const deadline = (io.now ?? Date.now)() + (Number(d.expires_in) || 900) * 1000
  while ((io.now ?? Date.now)() < deadline) {
    await sleep(interval * 1000)
    const r = await call(io, 'POST', '/v1/auth/device/token', { device_code: d.device_code }, undefined, {})
    if (r.status === 202) {
      if (r.body.error === 'slow_down') interval = Math.max(interval + 5, Number(r.body.interval) || 0)
      continue
    }
    if (r.status !== 201) { io.err(`tin login: ${failMsg(r.body)}`); return 1 }
    const saved: SavedSession = { session: r.body.session, login: r.body.login, owner: r.body.owner, api: api(io), expiresAt: r.body.expiresAt }
    mkdirSync(io.home, { recursive: true })
    writeFileSync(sessionPath(io), JSON.stringify(saved, null, 2) + '\n', { mode: 0o600 })
    chmodSync(sessionPath(io), 0o600)
    io.log(`signed in to tin.ad as @${saved.login}. Deploys are now kept and owned; tin deploy app.tin --name <name> picks the name.`)
    const anon = Object.keys(load(io).deployments)
    if (anon.length) io.log(`  anonymous deployments from this machine become yours the next time you tin deploy them`)
    return 0
  }
  io.err('tin login: the code expired before GitHub said yes\n  fix: run tin login again')
  return 1
}

export async function cloudLogout(io: CloudIO): Promise<number> {
  const s = savedSession(io)
  if (!s) { io.log('not signed in'); return 0 }
  // say what really happened: a session the server still honours must not be called revoked
  let kept = ''
  if (s.api === api(io)) {
    const r = await call(io, 'DELETE', '/v1/session', undefined, undefined, { authorization: `Bearer ${s.session}` })
    // 401 / 404: there is no such session any more
    if (!((r.status >= 200 && r.status < 300) || r.status === 401 || r.status === 404)) kept = `the server did NOT revoke the session: ${r.body?.error ?? ''}`
  } else kept = `the session was NOT revoked: it belongs to ${s.api}, and TIN_API points elsewhere`
  rmSync(sessionPath(io), { force: true })
  if (kept) {
    io.err(`removed the session from this machine (@${s.login}), but ${kept}\n  fix: revoke it in the console (${s.api}/console, Account), or sign in and out again when the server answers`)
    return 1
  }
  io.log(`signed out of tin.ad (@${s.login}); the session is revoked on the server`)
  return 0
}

export async function cloudWhoami(io: CloudIO): Promise<number> {
  if (!sessionToken(io)) { io.log('not signed in: deploys are anonymous (24 h, generated names). tin login to keep them.'); return 1 }
  const r = await call(io, 'GET', '/v1/me')
  if (r.status !== 200) { io.err(`tin whoami: ${failMsg(r.body)}`); return 1 }
  io.log(`@${r.body.login} (${r.body.owner}) on ${api(io)}, ${r.body.deployments.length} deployment${r.body.deployments.length === 1 ? '' : 's'}, session until ${r.body.expiresAt.slice(0, 10)}`)
  return 0
}

// ---- terminal IO -------------------------------------------------------------------------------------------

function askHidden(name: string, why: string): Promise<string | undefined> {
  if (!process.stdin.isTTY) return Promise.resolve(undefined)
  process.stdout.write(`  ${name} (${why}, not shown, not saved on this machine): `)
  const stdin = process.stdin
  stdin.setRawMode(true)
  stdin.resume()
  let value = ''
  return new Promise((done) => {
    const onData = (buf: Buffer) => {
      for (const ch of buf.toString('utf8')) {
        if (ch === '\r' || ch === '\n' || ch === '\u0004') {
          stdin.setRawMode(false); stdin.pause(); stdin.off('data', onData); process.stdout.write('\n')
          return done(value || undefined)
        }
        if (ch === '\u0003') { stdin.setRawMode(false); process.exit(130) }
        if (ch === '\u007f') value = value.slice(0, -1)
        else value += ch
      }
    }
    stdin.on('data', onData)
  })
}

function confirmTty(q: string): Promise<boolean> {
  if (!process.stdin.isTTY) return Promise.resolve(false)
  process.stdout.write(`${q} [y/N] `)
  return new Promise((done) => {
    // the end of input (Ctrl-D) is a no: the question never stays open
    const end = () => done(false)
    process.stdin.once('end', end)
    process.stdin.resume()
    process.stdin.once('data', (b) => { process.stdin.off('end', end); process.stdin.pause(); done(/^y(es)?$/i.test(b.toString().trim())) })
  })
}

function openBrowser(url: string) {
  const cmd = process.platform === 'darwin' ? 'open' : process.platform === 'win32' ? 'explorer' : 'xdg-open'
  import('node:child_process').then(({ spawn }) => { try { spawn(cmd, [url], { stdio: 'ignore', detached: true }).on('error', () => {}).unref() } catch {} })
}

async function readAllStdin(): Promise<string> {
  if (process.stdin.isTTY) return ''
  let s = ''
  for await (const c of process.stdin) s += c
  return s
}

export const CLOUD_COMMANDS = ['deploy', 'ls', 'logs', 'undeploy', 'rm', 'secrets', 'login', 'logout', 'whoami', 'register', 'requests', 'traces', 'metrics', 'robots']

/** Entry from cli.ts for tin.ad commands. `tin deploy --target X` never comes here. */
export async function cloudCli(cmd: string, args: string[]): Promise<number> {
  const io: CloudIO = {
    fetch: (u, i) => fetch(u, i), log: (s) => console.log(s), err: (s) => console.error(s), env: (n) => process.env[n],
    askSecret: askHidden, confirm: confirmTty, home: process.env.TIN_HOME ?? join(homedir(), '.tin'),
  }
  args = args.map((a) => (a === '-f' ? '--follow' : a))
  const flags = new Set(args.filter((a) => a.startsWith('--')))
  const known: Record<string, string[]> = { deploy: ['--yes', '--allow-access-keys', '--name', '--new'], ls: [], logs: ['--follow', '--level', '--grep'], undeploy: ['--yes'], rm: ['--yes'], secrets: ['--app', '--local'], login: ['--no-browser'], logout: [], whoami: [], register: ['--agent', '--chain', '--agent-id'],
    requests: ['--follow', '--status', '--agent', '--route'], traces: ['--errors'], metrics: ['--range'], robots: ['--env'] }
  for (const f of flags) if (!known[cmd].includes(f)) { io.err(`tin ${cmd}: unknown flag ${f} (flags: ${known[cmd].join(' ') || 'none'})`); return 2 }
  const valueOf = (f: string) => (args.includes(f) ? args[args.indexOf(f) + 1] : undefined)
  const valued = ['--name', '--app', '--agent', '--chain', '--agent-id', '--level', '--grep', '--status', '--route', '--range']
  const words = args.filter((a, i) => !a.startsWith('--') && !valued.includes(args[i - 1]))
  const fo: FollowOptions = { follow: flags.has('--follow'), level: valueOf('--level'), grep: valueOf('--grep'), status: valueOf('--status'), agent: valueOf('--agent'), route: valueOf('--route'), errors: flags.has('--errors'), range: valueOf('--range') }
  if (cmd === 'deploy') {
    if (!words[0]) { io.err('tin deploy: which file?  tin deploy app.tin   (to <name>.tin.ad; --target cloudflare|vercel|… for your own account)'); return 2 }
    return cloudDeploy(words[0], { yes: flags.has('--yes'), allowAccessKeys: flags.has('--allow-access-keys'), name: valueOf('--name'), fresh: flags.has('--new') }, io)
  }
  if (cmd === 'ls') return cloudLs(io)
  if (cmd === 'logs') return cloudLogs(words[0], io, fo)
  if (cmd === 'requests') return cloudRequests(words[0], io, fo)
  if (cmd === 'traces') return cloudTraces(words[0], words[1], io, fo)
  if (cmd === 'metrics') return cloudMetrics(words[0], io, fo)
  if (cmd === 'robots') return cloudRobots(words[0], io, { env: flags.has('--env') })
  if (cmd === 'rm') io.err('tin rm is now tin undeploy (tin remove drops a package)')
  if (cmd === 'undeploy' || cmd === 'rm') return cloudRm(words[0], io, flags.has('--yes'))
  if (cmd === 'secrets') return flags.has('--local') ? localSecrets(args, io, readAllStdin) : cloudSecrets(args, io, readAllStdin)
  if (cmd === 'register') return cloudRegister(args, io)
  if (cmd === 'login') return cloudLogin(io, flags.has('--no-browser') || !process.stdout.isTTY ? undefined : openBrowser)
  if (cmd === 'logout') return cloudLogout(io)
  if (cmd === 'whoami') return cloudWhoami(io)
  return 2
}

