// tin.ad sign-in (cloud/auth.ts + cloud/platform.ts): device flow, web callback, owned deployments, cross-user denial.
// GitHub is a fake here (the CI path); the live flow is cloud/login-smoke.sh.
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync, statSync, existsSync } from 'node:fs'
import { join } from 'node:path'
import { execFileSync } from 'node:child_process'
import { handle, memoryStore, type Deps } from '../cloud/platform.ts'
import { githubClient, type GitHub, type GitHubUser } from '../cloud/auth.ts'
import type { Manifest } from '../src/deploy.ts'

const KEY = 'test-platform-key-0123456789abcdef0123456789'
function wasmWith(meta: unknown): string {
  const leb = (n: number) => { const o: number[] = []; do { let b = n & 0x7f; n >>>= 7; if (n) b |= 0x80; o.push(b) } while (n); return o }
  const name = [...Buffer.from('tin.meta')]
  const body = [...leb(name.length), ...name, ...Buffer.from(JSON.stringify(meta))]
  return Buffer.from([0, 0x61, 0x73, 0x6d, 1, 0, 0, 0, 0, ...leb(body.length), ...body]).toString('base64')
}
const WASM = wasmWith({ agents: [{ name: 'Hello', description: 'Says hello.' }], types: [], tools: [] })
const MANIFEST: Manifest = {
  tin: 'manifest/1', name: 'app', source: 'app.tin', compiler: 'tin test',
  files: { wasm: 'app.wasm', server: 'server.js', worker: 'worker.js', node: 'node.js' },
  server: { name: 'app', declared: false, port: 8080 },
  routes: [{ method: 'POST', path: '/agents/Hello', kind: 'agent', agent: 'Hello', stream: 'sse' }],
  agents: [{ name: 'Hello', description: 'Says hello.', voice: false, model: 'mock', provider: 'mock', tools: [], guarded: [], endpoints: { http: '/agents/Hello' } }],
  capabilities: { granted: ['model', 'net.listen'], used: ['model'] }, secrets: [], env: [],
  needs: { listen: true, http: true, sse: true, ws: false, voice: false, mcp: false, jspi: true, fetch: false, codegen: false, node: false, tcp: false },
  limits: { maxBodyBytes: 1 << 20, requestTimeoutMs: 120000, maxConcurrent: 64, memoryPages: 1024 },
}

/** A fake GitHub: device codes approve after `pendingPolls` polls; tokens map to users; revocations are recorded. */
function fakeGitHub(users: Record<string, GitHubUser>, pendingPolls = 1) {
  const polls = new Map<string, number>()
  const revoked: string[] = []
  const gh: GitHub = {
    async deviceStart() { const dc = `dc-${polls.size}`; polls.set(dc, 0); return { device_code: dc, user_code: 'ABCD-1234', verification_uri: 'https://github.com/login/device', expires_in: 900, interval: 5 } },
    async devicePoll(dc) {
      if (!polls.has(dc)) return { error: 'incorrect_device_code' }
      const n = polls.get(dc)! + 1
      polls.set(dc, n)
      return n <= pendingPolls ? { error: 'authorization_pending' } : { access_token: `gho_${dc}` }
    },
    async exchangeCode(code) { return code === 'bad' ? { error: 'bad_verification_code' } : { access_token: `gho_web_${code}` } },
    async check(token) { if (revoked.includes(token)) return null; const k = Object.keys(users).find((u) => token.endsWith(u)); return k ? users[k] : null },
    async revoke(token) { revoked.push(token) },
  }
  return { gh, revoked }
}

function setup(users: Record<string, GitHubUser> = { 'dc-0': { id: 101, login: 'alice' }, 'dc-1': { id: 202, login: 'bob' }, 'web_ok': { id: 101, login: 'alice' } }, reserved: string[] = []) {
  const now = { t: Date.UTC(2026, 10, 16) }
  const store = memoryStore([], reserved)
  const { gh, revoked } = fakeGitHub(users)
  const deps: Deps = {
    store, sealKey: KEY, now: () => now.t, runtime: { id: 'rt', modules: {} }, github: gh,
    loader: (id, code) => ({ fetch: async () => Response.json({ name: code.name }) }),
  }
  return { store, deps, revoked, now }
}
const call = (deps: Deps, method: string, path: string, body?: unknown, headers: Record<string, string> = {}) =>
  handle(new Request(`https://api.tin.ad${path}`, { method, redirect: 'manual', body: body === undefined ? undefined : JSON.stringify(body), headers: { 'content-type': 'application/json', ...headers } }), deps, '9.9.9.9')
const bearer = (t: string) => ({ authorization: `Bearer ${t}` })

async function login(deps: Deps): Promise<{ session: string; login: string; owner: string }> {
  const start = await (await call(deps, 'POST', '/v1/auth/device')).json() as any
  assert.equal(start.user_code, 'ABCD-1234')
  const first = await call(deps, 'POST', '/v1/auth/device/token', { device_code: start.device_code })
  assert.equal(first.status, 202)
  assert.equal(((await first.json()) as any).pending, true)
  const done = await call(deps, 'POST', '/v1/auth/device/token', { device_code: start.device_code })
  assert.equal(done.status, 201)
  return done.json() as any
}
const deploy = async (deps: Deps, headers: Record<string, string> = {}, name?: string) => {
  const r = await call(deps, 'POST', '/v1/deployments', { manifest: MANIFEST, wasm: WASM, ...(name ? { name } : {}) }, headers)
  return { status: r.status, body: await r.json() as any }
}

test('device flow: pending, then a tin.ad session; the GitHub token is never returned or stored', async () => {
  const { deps, revoked, store } = setup()
  const s = await login(deps)
  assert.match(s.session, /^tin_st_[A-Za-z0-9_-]{43}$/)
  assert.equal(s.login, 'alice')
  assert.equal(s.owner, 'gh:101')
  assert.deepEqual(revoked, [], 'kept alive at GitHub so the next sign-in is not a new authorization')
  assert.ok(!JSON.stringify(s).includes('gho_'))
  // Only the hash is stored.
  assert.equal(store.sessions.size, 1)
  assert.ok(![...store.sessions.keys()].includes(s.session))
  const me = await (await call(deps, 'GET', '/v1/me', undefined, bearer(s.session))).json() as any
  assert.equal(me.login, 'alice')
})

test('device flow errors: unknown code, missing body, app not configured', async () => {
  const { deps } = setup()
  const bad = await call(deps, 'POST', '/v1/auth/device/token', { device_code: 'nope' })
  assert.equal(bad.status, 400)
  assert.match(((await bad.json()) as any).error, /does not know this code/)
  assert.equal((await call(deps, 'POST', '/v1/auth/device/token', {})).status, 400)
  const off = await call({ ...deps, github: undefined }, 'POST', '/v1/auth/device')
  assert.equal(off.status, 503)
})

test('a token GitHub does not confirm for this app gets no session (and is revoked)', async () => {
  const { deps, revoked } = setup({})
  const start = await (await call(deps, 'POST', '/v1/auth/device')).json() as any
  await call(deps, 'POST', '/v1/auth/device/token', { device_code: start.device_code })
  const r = await call(deps, 'POST', '/v1/auth/device/token', { device_code: start.device_code })
  assert.equal(r.status, 401)
  assert.deepEqual(revoked, ['gho_dc-0'])
})

test('signed-in deploy is owned and kept; --name works; anonymous --name is refused', async () => {
  const { deps } = setup()
  const a = await login(deps)
  const anon = await deploy(deps, {}, 'my-app')
  assert.equal(anon.status, 403)
  const owned = await deploy(deps, bearer(a.session), 'my-app')
  assert.equal(owned.status, 201)
  assert.equal(owned.body.name, 'my-app')
  assert.equal(owned.body.owner, 'gh:101')
  assert.equal(owned.body.expiresAt, null)
  // the same owner deploying to its own name again (another machine, CI) gets a new version (console: rollback undoes it)
  const again = await deploy(deps, bearer(a.session), 'my-app')
  assert.equal(again.status, 200)
  assert.equal(again.body.version, 2)
  const gen = await deploy(deps, bearer(a.session))
  assert.equal(gen.body.expiresAt, null)
  const list = await (await call(deps, 'GET', '/v1/deployments', undefined, bearer(a.session))).json() as any
  assert.deepEqual(list.deployments.map((d: any) => d.name).sort(), [gen.body.name, 'my-app'].sort())
  assert.equal((await call(deps, 'GET', '/v1/deployments')).status, 401)
})

test('cross-user: bob cannot read, update, log, set secrets on or remove alice\'s deployment', async () => {
  const { deps } = setup()
  const a = await login(deps)
  const b = await login(deps)
  assert.equal(b.login, 'bob')
  const d = await deploy(deps, bearer(a.session), 'alice-app')
  for (const [m, p, body] of [['GET', ''], ['PUT', '', { manifest: MANIFEST, wasm: WASM }], ['DELETE', ''], ['GET', '/logs'], ['GET', '/secrets'], ['PUT', '/secrets', { set: { X: 'y' } }]] as [string, string, unknown?][]) {
    const r = await call(deps, m, `/v1/deployments/alice-app${p}`, body, bearer(b.session))
    assert.equal(r.status, 404, `${m} ${p}`)
    assert.match(((await r.json()) as any).error, /no deployment named alice-app that bob can see/)
  }
  const bl = await (await call(deps, 'GET', '/v1/deployments', undefined, bearer(b.session))).json() as any
  assert.deepEqual(bl.deployments, [])
  // Alice can, with only her session (no deploy key), from any machine.
  assert.equal((await call(deps, 'GET', '/v1/deployments/alice-app/logs', undefined, bearer(a.session))).status, 200)
  assert.equal((await call(deps, 'PUT', '/v1/deployments/alice-app/secrets', { set: { X: 'y' } }, bearer(a.session))).status, 200)
  // The deploy key still opens it (scripts, CI).
  assert.equal((await call(deps, 'GET', '/v1/deployments/alice-app', undefined, bearer(d.body.key))).status, 200)
  assert.equal((await call(deps, 'DELETE', '/v1/deployments/alice-app', undefined, bearer(a.session))).status, 200)
})

test('a session never opens an anonymous deployment, but adopting it needs its key too', async () => {
  const { deps } = setup()
  const a = await login(deps)
  const anon = await deploy(deps)
  assert.ok(anon.body.expiresAt)
  assert.equal((await call(deps, 'GET', `/v1/deployments/${anon.body.name}`, undefined, bearer(a.session))).status, 404)
  const adopt = await call(deps, 'PUT', `/v1/deployments/${anon.body.name}`, { manifest: MANIFEST, wasm: WASM }, { ...bearer(a.session), 'x-tin-deploy-key': anon.body.key })
  assert.equal(adopt.status, 200)
  const v = await adopt.json() as any
  assert.equal(v.owner, 'gh:101')
  assert.equal(v.expiresAt, null)
})

test('logout, expiry and a forged token', async () => {
  const { deps, now } = setup()
  const a = await login(deps)
  assert.equal((await call(deps, 'GET', '/v1/me', undefined, bearer('tin_st_' + 'A'.repeat(43)))).status, 401)
  now.t += 91 * 86400_000
  assert.equal((await call(deps, 'GET', '/v1/me', undefined, bearer(a.session))).status, 401)
  now.t -= 91 * 86400_000
  assert.equal((await call(deps, 'DELETE', '/v1/session', undefined, bearer(a.session))).status, 200)
  assert.equal((await call(deps, 'GET', '/v1/me', undefined, bearer(a.session))).status, 401)
})

test('pool mode: a custom name must be reserved (has DNS); reserved names are not handed out at random', async () => {
  const { deps } = setup(undefined, ['kept-name'])
  deps.hostnames = 'pool'
  const a = await login(deps)
  const r = await deploy(deps, bearer(a.session), 'free-name')
  assert.equal(r.status, 503)
  assert.match(r.body.error, /no DNS record/)
  assert.equal((await deploy(deps, bearer(a.session), 'kept-name')).status, 201)
})

test('owner cap', async () => {
  const { deps } = setup()
  deps.limits = { ...(await import('../cloud/platform.ts')).DEFAULT_LIMITS, maxOwnedPerOwner: 1 }
  const a = await login(deps)
  assert.equal((await deploy(deps, bearer(a.session))).status, 201)
  assert.equal((await deploy(deps, bearer(a.session))).status, 429)
})

test('web sign-in: state cookie, callback sets a host-only session cookie, /me → /console lists, logout clears', async () => {
  const { deps } = setup()
  const go = await call(deps, 'GET', '/auth/github')
  assert.equal(go.status, 302)
  const to = new URL(go.headers.get('location')!)
  assert.equal(to.origin + to.pathname, 'https://github.com/login/oauth/authorize')
  assert.equal(to.searchParams.get('client_id'), 'Ov23lie0AfuXo65F8hyA')
  assert.equal(to.searchParams.get('redirect_uri'), 'https://api.tin.ad/auth/github/callback')
  const state = to.searchParams.get('state')!
  assert.match(go.headers.get('set-cookie')!, /^__Host-tin_oauth_state=.+HttpOnly; Secure; SameSite=Lax/)
  // A callback without the matching cookie is refused (login CSRF).
  assert.equal((await call(deps, 'GET', `/auth/github/callback?code=ok&state=${state}`)).status, 400)
  const cb = await call(deps, 'GET', `/auth/github/callback?code=ok&state=${state}`, undefined, { cookie: `__Host-tin_oauth_state=${state}` })
  assert.equal(cb.status, 303)
  const sc = cb.headers.getSetCookie().find((c) => c.startsWith('__Host-tin_session='))!
  assert.match(sc, /HttpOnly; Secure; SameSite=Lax/)
  assert.ok(!/domain=/i.test(sc))
  const token = /=([^;]+)/.exec(sc)![1]
  await deploy(deps, bearer(token), 'web-app')
  assert.equal(cb.headers.get('location'), '/console')
  const old = await call(deps, 'GET', '/me')
  assert.equal(old.status, 302)
  assert.equal(old.headers.get('location'), '/console')
  const me = await call(deps, 'GET', '/console', undefined, { cookie: `__Host-tin_session=${token}` })
  const html = await me.text()
  assert.match(html, /@alice/)
  assert.match(html, /web-app\.tin\.ad/)
  assert.match(me.headers.get('content-security-policy')!, /default-src 'none'/)
  // A form on a tenant (same site until the PSL entry) can't sign you out.
  assert.equal((await call(deps, 'POST', '/auth/logout', undefined, { cookie: `__Host-tin_session=${token}`, origin: 'https://evil-app.tin.ad' })).status, 403)
  assert.equal((await call(deps, 'GET', '/v1/me', undefined, bearer(token))).status, 200)
  assert.equal((await call(deps, 'POST', '/auth/logout', undefined, { cookie: `__Host-tin_session=${token}`, origin: 'null', 'sec-fetch-site': 'same-site' })).status, 403)
  const out = await call(deps, 'POST', '/auth/logout', undefined, { cookie: `__Host-tin_session=${token}`, 'sec-fetch-site': 'same-origin' })
  assert.equal(out.status, 303)
  assert.equal(out.headers.get('location'), '/console', 'same origin: CSP form-action self also covers the redirect')
  assert.equal((await call(deps, 'GET', '/v1/me', undefined, bearer(token))).status, 401)
  assert.equal((await call(deps, 'GET', `/auth/github/callback?code=bad&state=${state}`, undefined, { cookie: `__Host-tin_oauth_state=${state}` })).status, 401)
})

test('githubClient sends the secret only to GitHub, as basic auth on the applications API', async () => {
  const seen: { url: string; auth: string | null; body: string }[] = []
  const f = (async (url: string, init: RequestInit) => {
    seen.push({ url, auth: new Headers(init.headers).get('authorization'), body: String(init.body ?? '') })
    if (url.includes('/applications/')) return init.method === 'POST' ? Response.json({ user: { id: 7, login: 'x' } }) : new Response(null, { status: 204 })
    return Response.json({ device_code: 'd', user_code: 'U', verification_uri: 'v', expires_in: 1, interval: 5 })
  }) as typeof fetch
  const gh = githubClient('s3cr3t-test', 'cid', f)
  await gh.deviceStart()
  assert.deepEqual(await gh.check('tok'), { id: 7, login: 'x' })
  await gh.revoke('tok')
  for (const s of seen) assert.ok(new URL(s.url).hostname.endsWith('github.com'))
  assert.ok(!seen[0].body.includes('s3cr3t'), 'device flow needs no secret')
  assert.equal(seen[1].auth, `Basic ${btoa('cid:s3cr3t-test')}`)
})

test('the tin.ad OAuth client secret is not in the repo (guard)', () => {
  const file = join(process.env.HOME ?? '', '.tiny/secrets/tin-ad-github.env')
  // On machines without the secret file this guard checks the shape instead: no 40-hex value next to the client id.
  const secret = existsSync(file) ? /GITHUB_CLIENT_SECRET\s*=\s*"?([0-9a-f]{40})/.exec(readFileSync(file, 'utf8'))?.[1] : undefined
  const files = execFileSync('git', ['ls-files'], { encoding: 'utf8' }).split('\n').filter(Boolean)
  for (const f of files) {
    if (!existsSync(f) || statSync(f).size > 4_000_000) continue
    const text = readFileSync(f, 'latin1')
    if (secret) assert.ok(!text.includes(secret), `the OAuth client secret is in ${f}`)
    assert.ok(!/GITHUB_CLIENT_SECRET\s*=\s*"?[0-9a-f]{40}/.test(text), `a GITHUB_CLIENT_SECRET value is in ${f}`)
  }
})

// ---- CLI: tin login / whoami / logout / deploy --name / ls / rm, against the platform in-process -----------
import { mkdtempSync, writeFileSync as wf } from 'node:fs'
import { tmpdir } from 'node:os'
import { cloudLogin, cloudLogout, cloudWhoami, cloudDeploy, cloudLs, cloudRm, cloudLogs, type CloudIO } from '../src/cloud-cli.ts'

function cliRig(deps: Deps) {
  const dir = mkdtempSync(join(tmpdir(), 'tin-login-'))
  const out: string[] = [], errs: string[] = []
  const io = (home: string): CloudIO => ({
    fetch: async (url, init) => handle(new Request(url, init), deps, '5.6.7.8'),
    log: (s) => out.push(s), err: (s) => errs.push(s), env: () => undefined,
    askSecret: async () => undefined, confirm: async () => false, home: join(dir, home), sleep: async () => {},
    // the CLI reads the same clock as the fake tin.ad (it fixes the date): with the real clock, a saved
    // anonymous deployment looked expired from the day after that date on, and redeploy made a new one
    now: deps.now,
  })
  wf(join(dir, 'hello.tin'), 'fn main() {\n  print("hi")\n}\n')
  return { io, out, errs, file: join(dir, 'hello.tin'), dir }
}

test('tin login → session.json 0600 (no GitHub token), whoami, deploy --name kept, ls from another machine, logout', async () => {
  const { deps } = setup()
  const { io, out, errs, file } = cliRig(deps)
  const laptop = io('laptop')
  assert.equal(await cloudWhoami(laptop), 1)
  assert.equal(await cloudDeploy(file, { name: 'mine' }, laptop), 2)
  assert.match(errs.pop()!, /custom names need an account/)
  assert.equal(await cloudLogin(laptop), 0, errs.join('\n'))
  assert.ok(out.some((l) => l.includes('ABCD-1234')))
  const p = join(laptop.home, 'session.json')
  assert.equal(statSync(p).mode & 0o777, 0o600)
  const saved = readFileSync(p, 'utf8')
  assert.match(saved, /tin_st_/)
  assert.ok(!saved.includes('gho_'))
  out.length = 0
  assert.equal(await cloudWhoami(laptop), 0)
  assert.match(out[0], /@alice \(gh:101\)/)
  assert.equal(await cloudDeploy(file, { name: 'mine' }, laptop), 0, errs.join('\n'))
  assert.ok(out.some((l) => l.includes('live: https://mine.tin.ad') && l.includes('kept, owned by @alice')))
  assert.ok(out.some((l) => /^  watch: https:\/\/api\.tin\.ad\/console\/d\/mine /.test(l)), out.join('\n')) // signed in: the console link 
  // A second machine of the same account sees and manages it with only its session (no deploy key there).
  const desk = io('desk')
  const { mkdirSync, copyFileSync } = await import('node:fs')
  mkdirSync(desk.home, { recursive: true })
  copyFileSync(p, join(desk.home, 'session.json'))
  out.length = 0
  assert.equal(await cloudLs(desk), 0)
  assert.ok(out.some((l) => l.startsWith('mine  https://mine.tin.ad')), out.join('\n'))
  assert.equal(await cloudLogs('mine', desk), 0)
  assert.equal(await cloudLogout(laptop), 0)
  assert.equal(await cloudWhoami(laptop), 1)
  // desk's copy of the same session is revoked server-side too.
  assert.equal(await cloudWhoami(desk), 1)
})

test('tin login adopts an anonymous deployment on the next deploy; another account cannot rm it', async () => {
  const { deps, store } = setup()
  const { io, errs, file } = cliRig(deps)
  const me = io('me')
  assert.equal(await cloudDeploy(file, {}, me), 0)
  const [name] = [...store.rows.keys()]
  assert.ok(store.rows.get(name)!.expiresAt)
  assert.equal(await cloudLogin(me), 0)
  assert.equal(await cloudDeploy(file, {}, me), 0, errs.join('\n'))
  assert.equal(store.rows.get(name)!.owner, 'gh:101')
  assert.equal(store.rows.get(name)!.expiresAt, null)
  const bob = io('bob')
  assert.equal(await cloudLogin(bob), 0)
  assert.equal(await cloudRm(name, bob, true), 1)
  assert.match(errs.pop()!, /that bob can see/)
  assert.ok(store.rows.has(name))
  assert.equal(await cloudRm(name, me, true), 0)
  assert.ok(!store.rows.has(name))
})

test('device poll: a GitHub answer with neither a token nor an error code (GitHub throttling) keeps the sign-in pending and slows polling', async () => {
  const { deps } = setup()
  deps.github = { ...deps.github!, devicePoll: async () => ({ message: 'API rate limit exceeded for 104.28.0.1' }) as any }
  const r = await handle(new Request('https://api.tin.ad/v1/auth/device/token', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ device_code: 'dc-0' }) }), deps)
  assert.equal(r.status, 202)
  const b = await r.json() as any
  assert.equal(b.error, 'slow_down')
  assert.ok(b.interval >= 30)
  assert.match(b.detail, /rate limit exceeded/)
})
