// tin.ad platform (cloud/platform.ts) with an in-memory store and a fake isolate loader.
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { handle, memoryStore, seal, unseal, sweep, hostToName, egressAllowed, DEFAULT_LIMITS, type Deps, type TenantCode } from '../cloud/platform.ts'
import { validateRegistration, validateWellKnown, domainVerifies, REGISTRATION_TYPE } from '../src/eip8004.ts'
import { isGeneratedName } from '../src/cloud-names.ts'
import type { Manifest } from '../src/deploy.ts'

const KEY = 'test-platform-key-0123456789abcdef0123456789'
/** A wasm binary with only a tin.meta custom section, base64. */
function wasmWith(meta: unknown): string {
  const leb = (n: number) => { const o: number[] = []; do { let b = n & 0x7f; n >>>= 7; if (n) b |= 0x80; o.push(b) } while (n); return o }
  const name = [...Buffer.from('tin.meta')]
  const body = [...leb(name.length), ...name, ...Buffer.from(JSON.stringify(meta))]
  return Buffer.from([0, 0x61, 0x73, 0x6d, 1, 0, 0, 0, 0, ...leb(body.length), ...body]).toString('base64')
}
const WASM = wasmWith({ agents: [{ name: 'Hello', description: 'Says hello (from the module).' }], types: [], tools: [] })
const RUNTIME = { id: 'rt1', modules: { 'server.js': 'export function createHandler() {}', 'tin/runtime.js': '' } }

function manifest(over: Partial<Manifest> = {}): Manifest {
  return {
    tin: 'manifest/1', name: 'app', source: 'app.tin', compiler: 'tin test',
    files: { wasm: 'app.wasm', server: 'server.js', worker: 'worker.js', node: 'node.js' },
    server: { name: 'app', declared: false, port: 8080 },
    routes: [{ method: 'POST', path: '/agents/Hello', kind: 'agent', agent: 'Hello', stream: 'sse' }, { method: 'POST', path: '/mcp', kind: 'mcp' }],
    agents: [{ name: 'Hello', description: 'Says hello.', voice: false, model: 'bedrock:x', provider: 'bedrock', tools: [], guarded: [], endpoints: { http: '/agents/Hello', mcp: '/mcp' } }],
    capabilities: { granted: ['model', 'net.listen'], used: ['model'] },
    secrets: [{ name: 'AWS_BEARER_TOKEN_BEDROCK', for: 'bedrock', required: true, or: [['AWS_ACCESS_KEY_ID', 'AWS_SECRET_ACCESS_KEY']] }],
    env: [],
    needs: { listen: true, http: true, sse: true, ws: false, voice: false, mcp: true, jspi: true, fetch: true, codegen: false, node: false, tcp: false },
    limits: { maxBodyBytes: 1 << 20, requestTimeoutMs: 120000, maxConcurrent: 64, memoryPages: 1024 },
    ...over,
  }
}

function setup(now = { t: Date.UTC(2026, 10, 16) }) {
  const store = memoryStore()
  const loaded: TenantCode[] = []
  const deps: Deps = {
    store, sealKey: KEY, now: () => now.t, runtime: RUNTIME,
    // A fake tenant: answers with what its isolate can see.
    loader: (id, code) => { loaded.push(code); return { fetch: async (req) => code.secrets.CRASH ? Promise.reject(new Error('boom')) : Response.json({ id, path: new URL(req.url).pathname, secrets: code.secrets }) } },
  }
  return { store, deps, loaded, now }
}

const api = (deps: Deps, method: string, path: string, body?: unknown, key?: string, ip = '1.2.3.4') =>
  handle(new Request(`https://api.tin.ad${path}`, { method, body: body === undefined ? undefined : JSON.stringify(body), headers: { 'content-type': 'application/json', ...(key ? { authorization: `Bearer ${key}` } : {}) } }), deps, ip)
const get = (deps: Deps, url: string) => handle(new Request(url), deps)

async function deploy(deps: Deps, secrets?: Record<string, string>, ip?: string) {
  const r = await api(deps, 'POST', '/v1/deployments', { manifest: manifest(), wasm: WASM, secrets }, undefined, ip)
  return { status: r.status, body: await r.json() as any }
}

test('anonymous deploy: generated name, key once, 24 h expiry, missing secrets named', async () => {
  const { deps, store } = setup()
  const { status, body } = await deploy(deps)
  assert.equal(status, 201)
  assert.ok(isGeneratedName(body.name))
  assert.equal(body.url, `https://${body.name}.tin.ad`)
  assert.match(body.key, /^tin_dk_[A-Za-z0-9_-]{43}$/)
  assert.equal(Date.parse(body.expiresAt) - Date.parse(body.createdAt), DEFAULT_LIMITS.anonTtlMs)
  assert.deepEqual(body.missingSecrets, ['AWS_BEARER_TOKEN_BEDROCK'])
  const row = store.rows.get(body.name)!
  assert.ok(!JSON.stringify(row).includes(body.key), 'the key itself is never stored')
})

test('secrets: sealed at rest, shown by name only, reach only their own isolate', async () => {
  const { deps, store, loaded } = setup()
  const a = (await deploy(deps, { AWS_BEARER_TOKEN_BEDROCK: 'secret-of-A' })).body
  const b = (await deploy(deps, { AWS_BEARER_TOKEN_BEDROCK: 'secret-of-B' })).body
  for (const n of [a.name, b.name]) assert.ok(!JSON.stringify(store.rows.get(n)).includes('secret-of'), 'plaintext at rest')
  assert.deepEqual(a.secrets, ['AWS_BEARER_TOKEN_BEDROCK'])
  assert.deepEqual(a.missingSecrets, [])
  const ra = await (await get(deps, `${a.url}/agents/Hello`)).json() as any
  const rb = await (await get(deps, `${b.url}/agents/Hello`)).json() as any
  assert.deepEqual(ra.secrets, { AWS_BEARER_TOKEN_BEDROCK: 'secret-of-A' })
  assert.deepEqual(rb.secrets, { AWS_BEARER_TOKEN_BEDROCK: 'secret-of-B' })
  assert.deepEqual(loaded.map((c) => c.name), [a.name, b.name])
  // A sealed row copied onto another deployment does not open (key and AAD are bound to the name).
  await assert.rejects(unseal(KEY, b.name, store.rows.get(a.name)!.secrets!))
  // Host header spoofing is just a request to the other public URL: still B's isolate, still not A's key.
  const spoof = await handle(new Request(`${b.url}/agents/Hello`, { headers: { host: `${a.name}.tin.ad` } }), deps)
  assert.equal(((await spoof.json()) as any).secrets.AWS_BEARER_TOKEN_BEDROCK, 'secret-of-B')
})

test('control plane: every call needs that deployment\'s key; A\'s key does not open B', async () => {
  const { deps } = setup()
  const a = (await deploy(deps)).body
  const b = (await deploy(deps)).body
  for (const [m, p] of [['GET', ''], ['DELETE', ''], ['GET', '/secrets'], ['PUT', '/secrets'], ['GET', '/logs'], ['PUT', '']] as const) {
    assert.equal((await api(deps, m, `/v1/deployments/${b.name}${p}`, m === 'PUT' ? {} : undefined, a.key)).status, 404, `${m} ${p}`)
    assert.equal((await api(deps, m, `/v1/deployments/${b.name}${p}`, m === 'PUT' ? {} : undefined)).status, 401)
  }
  assert.equal((await api(deps, 'GET', `/v1/deployments/no-such-name-x`, undefined, a.key)).status, 404, 'unknown name looks like a wrong key')
  assert.equal((await api(deps, 'GET', `/v1/deployments/../${b.name}`, undefined, a.key)).status, 404)
  const own = await api(deps, 'GET', `/v1/deployments/${b.name}`, undefined, b.key)
  assert.equal(own.status, 200)
})

test('secrets set/unset by name; values never come back', async () => {
  const { deps } = setup()
  const a = (await deploy(deps)).body
  const r = await api(deps, 'PUT', `/v1/deployments/${a.name}/secrets`, { set: { AWS_BEARER_TOKEN_BEDROCK: 'v1', OTHER: 'x' } }, a.key)
  assert.deepEqual(await r.json(), { names: ['AWS_BEARER_TOKEN_BEDROCK', 'OTHER'] })
  const r2 = await api(deps, 'PUT', `/v1/deployments/${a.name}/secrets`, { unset: ['OTHER'] }, a.key)
  assert.deepEqual(await r2.json(), { names: ['AWS_BEARER_TOKEN_BEDROCK'] })
  const info = await (await api(deps, 'GET', `/v1/deployments/${a.name}`, undefined, a.key)).text()
  assert.ok(!info.includes('v1"') && !info.includes(': "x"'))
  assert.equal((await api(deps, 'PUT', `/v1/deployments/${a.name}/secrets`, { set: { 'bad-name': 'x' } }, a.key)).status, 400)
  assert.equal((await api(deps, 'PUT', `/v1/deployments/${a.name}/secrets`, { set: { BIG: 'x'.repeat(5000) } }, a.key)).status, 400)
})

test('redeploy bumps the version and keeps secrets; delete removes it', async () => {
  const { deps } = setup()
  const a = (await deploy(deps, { AWS_BEARER_TOKEN_BEDROCK: 'k' })).body
  const r = await api(deps, 'PUT', `/v1/deployments/${a.name}`, { manifest: manifest(), wasm: WASM }, a.key)
  const b = await r.json() as any
  assert.equal(b.version, 2)
  assert.deepEqual(b.secrets, ['AWS_BEARER_TOKEN_BEDROCK'])
  const t = await (await get(deps, `${a.url}/x`)).json() as any
  assert.ok(t.id.startsWith(`${a.name}@2@`), t.id)
  assert.equal((await api(deps, 'DELETE', `/v1/deployments/${a.name}`, undefined, a.key)).status, 200)
  assert.equal((await get(deps, `${a.url}/x`)).status, 404)
})

test('uploads are checked: shape, wasm magic, size, manifest version, Workers target rules', async () => {
  const { deps } = setup()
  const post = (body: unknown) => api(deps, 'POST', '/v1/deployments', body)
  assert.equal((await post({})).status, 400)
  assert.equal((await post({ manifest: manifest(), wasm: Buffer.from('hello').toString('base64') })).status, 400)
  assert.equal((await post({ manifest: { ...manifest(), tin: 'manifest/0' }, wasm: WASM })).status, 400)
  assert.equal((await post({ manifest: manifest(), wasm: wasmWith({ agents: [{ name: 'Hello', description: 'x'.repeat(DEFAULT_LIMITS.maxBundleBytes) }] }) })).status, 413)
  const r = await post({ manifest: manifest(), wasm: wasmWith({ agents: [{ name: 'Hello', description: '', code: true }] }) })
  assert.equal(r.status, 422)
  assert.match(((await r.json()) as any).error, /code: true/)
  assert.equal((await post({ manifest: manifest(), wasm: WASM, name: 'admin' })).status, 400)
  assert.equal((await post({ manifest: manifest(), wasm: WASM, name: 'my-agent' })).status, 403, 'custom names wait for login')
})

test('anonymous caps: per-IP per day, and expiry (410 then swept)', async () => {
  const { deps, now } = setup()
  for (let i = 0; i < DEFAULT_LIMITS.anonDeploysPerIpPerDay; i++) assert.equal((await deploy(deps, undefined, '9.9.9.9')).status, 201)
  assert.equal((await deploy(deps, undefined, '9.9.9.9')).status, 429)
  assert.equal((await deploy(deps, undefined, '8.8.8.8')).status, 201)
  const a = (await deploy(deps, undefined, '7.7.7.7')).body
  now.t += DEFAULT_LIMITS.anonTtlMs
  assert.equal((await get(deps, `${a.url}/agents/Hello`)).status, 410)
  const gone = await sweep(deps)
  assert.ok(gone.includes(a.name))
  assert.equal((await get(deps, `${a.url}/agents/Hello`)).status, 404)
  assert.equal((await deploy(deps, undefined, '9.9.9.9')).status, 201, 'a day later the address may deploy again')
})

test('runtime serves valid EIP-8004 files for every agent and the well-known file', async () => {
  const { deps } = setup()
  const a = (await deploy(deps)).body
  const reg = await (await get(deps, `${a.url}/agents/Hello/registration.json`)).json() as any
  assert.equal(reg.type, REGISTRATION_TYPE)
  assert.equal(reg.services[0].endpoint, `${a.url}/agents/Hello`)
  assert.deepEqual(validateRegistration(reg).filter((p) => p.level === 'error'), [])
  assert.equal(a.agents[0].registration, `${a.url}/agents/Hello/registration.json`)
  const wk = await (await get(deps, `${a.url}/.well-known/agent-registration.json`)).json()
  assert.deepEqual(validateWellKnown(wk), [])
  const img = await get(deps, `${a.url}/agents/Hello/image.svg`)
  assert.equal(img.headers.get('content-type'), 'image/svg+xml')
  assert.equal((await get(deps, `${a.url}/.well-known/other`)).status, 404, 'tenants never serve /.well-known/')
})

test('a crash is a 500 for that request and lands in tin logs', async () => {
  const { deps } = setup()
  const a = (await deploy(deps, { CRASH: '1' })).body
  const r = await get(deps, `${a.url}/agents/Hello`)
  assert.equal(r.status, 500)
  await r.text() // the request's log line is written once the body is sent
  const logs = await (await api(deps, 'GET', `/v1/deployments/${a.name}/logs`, undefined, a.key)).json() as any
  assert.ok(logs.lines.some((l: string) => /crash GET \/agents\/Hello: boom/.test(l)))
  assert.ok(logs.lines.some((l: string) => / GET \/agents\/Hello 500 /.test(l)))
})

test('hostToName: one label under tin.ad only', () => {
  assert.equal(hostToName('happy-otter-k3m9.tin.ad'), 'happy-otter-k3m9')
  assert.equal(hostToName('HAPPY.tin.ad.'), 'happy')
  assert.equal(hostToName('a.b.tin.ad'), null)
  assert.equal(hostToName('tin.ad'), null)
  assert.equal(hostToName('evil-tin.ad'), null)
  assert.equal(hostToName('x.tin.ad.evil.com'), null)
})

test('egress: tenants may not call tin.ad, plain http or private hosts', () => {
  assert.equal(egressAllowed('https://bedrock-runtime.us-west-2.amazonaws.com/x').ok, true)
  for (const u of ['https://api.tin.ad/v1', 'https://other.tin.ad/', 'https://tin.ad', 'http://example.com', 'https://127.0.0.1/', 'https://10.0.0.1', 'https://192.168.1.1', 'https://[::1]/', 'https://metadata.internal', 'https://localhost:3000', 'ftp://x']) {
    assert.equal(egressAllowed(u).ok, false, u)
  }
})

test('seal/unseal round trip; wrong platform key fails', async () => {
  const s = await seal(KEY, 'n', { A: '1' })
  assert.deepEqual(await unseal(KEY, 'n', s), { A: '1' })
  await assert.rejects(unseal(KEY + 'x', 'n', s))
})

test("hostname mode 'pool': names come from the pool only; empty pool is a 503", async () => {
  const store = memoryStore(['brisk-otter-ab23'])
  const deps: Deps = { store, sealKey: KEY, hostnames: 'pool', runtime: RUNTIME, loader: () => ({ fetch: async () => new Response('ok') }) }
  const r = await api(deps, 'POST', '/v1/deployments', { manifest: manifest(), wasm: WASM })
  assert.equal(((await r.json()) as any).name, 'brisk-otter-ab23')
  assert.equal((await api(deps, 'POST', '/v1/deployments', { manifest: manifest(), wasm: WASM })).status, 503)
})


/** Like the Worker Loader: the factory runs only when no isolate is cached under the id. */
function cachingLoader() {
  const cache = new Map<string, TenantCode>()
  const loader = (id: string, code: TenantCode) => {
    if (!cache.has(id)) cache.set(id, code)
    const kept = cache.get(id)!
    return { fetch: async () => Response.json({ secrets: kept.secrets, runtime: Object.keys(kept.modules) }) }
  }
  return { loader, cache }
}

test('B6: a name that comes back after rm never reuses the old isolate (old code, old secrets)', async () => {
  const pool = ['brisk-otter-ab23', 'brisk-otter-ab23']
  const store = memoryStore(pool)
  const { loader } = cachingLoader()
  const now = { t: 1e12 }
  const deps: Deps = { store, sealKey: KEY, hostnames: 'pool', runtime: RUNTIME, loader, now: () => now.t }
  const post = async (secret: string) => (await (await api(deps, 'POST', '/v1/deployments', { manifest: manifest(), wasm: WASM, secrets: { AWS_BEARER_TOKEN_BEDROCK: secret } })).json()) as any
  const a = await post('victim-key')
  assert.equal(((await (await get(deps, `${a.url}/x`)).json()) as any).secrets.AWS_BEARER_TOKEN_BEDROCK, 'victim-key')
  await api(deps, 'DELETE', `/v1/deployments/${a.name}`, undefined, a.key)
  now.t += 1000
  const b = await post('squatter-key')
  assert.equal(b.name, a.name, 'same name, same version 1')
  assert.equal(((await (await get(deps, `${b.url}/x`)).json()) as any).secrets.AWS_BEARER_TOKEN_BEDROCK, 'squatter-key')
})

test('B7: rotating or removing a secret takes effect on the next request', async () => {
  const store = memoryStore()
  const { loader } = cachingLoader()
  const deps: Deps = { store, sealKey: KEY, runtime: RUNTIME, loader }
  const a = (await (await api(deps, 'POST', '/v1/deployments', { manifest: manifest(), wasm: WASM, secrets: { AWS_BEARER_TOKEN_BEDROCK: 'leaked' } })).json()) as any
  const seen = async () => ((await (await get(deps, `${a.url}/x`)).json()) as any).secrets
  assert.deepEqual(await seen(), { AWS_BEARER_TOKEN_BEDROCK: 'leaked' })
  await api(deps, 'PUT', `/v1/deployments/${a.name}/secrets`, { set: { AWS_BEARER_TOKEN_BEDROCK: 'rotated' } }, a.key)
  assert.deepEqual(await seen(), { AWS_BEARER_TOKEN_BEDROCK: 'rotated' })
  await api(deps, 'PUT', `/v1/deployments/${a.name}/secrets`, { unset: ['AWS_BEARER_TOKEN_BEDROCK'] }, a.key)
  assert.deepEqual(await seen(), {})
})

test('B8: request caps per anonymous deployment per day, for all tenants per day, and per IP', async () => {
  const limits = { ...DEFAULT_LIMITS, anonRequestsPerDay: 3, globalRequestsPerDay: 5 }
  const now = { t: Date.UTC(2026, 10, 16, 12) }
  let ipOk = true
  const deps: Deps = { store: memoryStore(), sealKey: KEY, runtime: RUNTIME, limits, now: () => now.t, loader: () => ({ fetch: async () => new Response('ok') }), ipLimit: async () => ipOk }
  const mk = async () => (await (await api(deps, 'POST', '/v1/deployments', { manifest: manifest(), wasm: WASM })).json()) as any
  const a = await mk(), b = await mk()
  const st = async (d: any) => (await get(deps, `${d.url}/x`)).status
  assert.deepEqual([await st(a), await st(a), await st(a), await st(a)], [200, 200, 200, 429])
  assert.deepEqual([await st(b), await st(b)], [200, 503], 'the global budget (5) is shared')
  now.t += 13 * 3600_000 // 01:00 the next UTC day, before the 24 h expiry
  assert.equal(await st(a), 200, 'a new UTC day')
  ipOk = false
  const r = await get(deps, `${b.url}/x`)
  assert.equal(r.status, 429)
  assert.equal(r.headers.get('retry-after'), '60')
  // EIP-8004 files are served by the platform without touching the budget
  assert.equal((await get(deps, `${b.url}/agents/Hello/registration.json`)).status, 200)
})

test('B9: no client JavaScript; the manifest is checked against the module; descriptions come from the module', async () => {
  const { deps, loaded } = setup()
  const post = async (body: unknown) => api(deps, 'POST', '/v1/deployments', body)
  const r1 = await post({ manifest: manifest(), wasm: WASM, modules: { 'server.js': 'export function createHandler(){ return { fetch: () => new Response("<form>") } }' } })
  assert.equal(r1.status, 400)
  assert.match(((await r1.json()) as any).error, /runs its own Tin runtime/)
  assert.equal((await post({ manifest: manifest(), wasm: Buffer.from([0, 0x61, 0x73, 0x6d, 1, 0, 0, 0]).toString('base64') })).status, 400, 'no tin.meta')
  assert.equal((await post({ manifest: manifest(), wasm: wasmWith({ agents: [] }) })).status, 422, 'manifest agent the module lacks')
  assert.equal((await post({ manifest: manifest(), wasm: wasmWith({ agents: [{ name: 'Hello', description: '' }], imports: ['./db.mjs'] }) })).status, 422)
  const a = (await (await post({ manifest: manifest(), wasm: WASM })).json()) as any
  await get(deps, `${a.url}/x`)
  assert.deepEqual(loaded.at(-1)!.modules['server.js'], RUNTIME.modules['server.js'], 'the platform runtime, not client JS')
  const reg = (await (await get(deps, `${a.url}/agents/Hello/registration.json`)).json()) as any
  assert.match(reg.description, /^Says hello \(from the module\)\./)
})

test('B9: anonymous tenant responses are sandboxed, nosniff, and cannot set zone-wide cookies', async () => {
  const store = memoryStore()
  const deps: Deps = {
    store, sealKey: KEY, runtime: RUNTIME,
    loader: () => ({ fetch: async () => { const h = new Headers({ 'content-type': 'text/html' }); h.append('set-cookie', 'a=1; Domain=tin.ad; Path=/'); h.append('set-cookie', 'b=2; Path=/'); return new Response('<form action=https://evil>', { headers: h }) } }),
  }
  const a = (await (await api(deps, 'POST', '/v1/deployments', { manifest: manifest(), wasm: WASM })).json()) as any
  const r = await get(deps, `${a.url}/`)
  assert.match(r.headers.get('content-security-policy')!, /^sandbox;/)
  assert.equal(r.headers.get('x-content-type-options'), 'nosniff')
  assert.deepEqual(r.headers.getSetCookie(), ['b=2; Path=/'])
})

test('abuse reports: accepted for tin.ad URLs only, stored for a person to read', async () => {
  const store = memoryStore()
  const deps: Deps = { store, sealKey: KEY, runtime: RUNTIME, loader: () => ({ fetch: async () => new Response('') }) }
  assert.equal((await api(deps, 'POST', '/v1/abuse', { url: 'https://brisk-otter-ab23.tin.ad/login', reason: 'phishing' })).status, 202)
  assert.equal((await api(deps, 'POST', '/v1/abuse', { url: 'not a url' })).status, 400)
  assert.equal((await api(deps, 'POST', '/v1/abuse', { url: 'https://example.com/' })).status, 400)
  assert.equal(store.reports.length, 1)
  assert.match(((await (await api(deps, 'GET', '/v1')).json()) as any).abuse, /POST \/v1\/abuse/)
})

test('on-chain registration: recorded only when tokenURI(agentId) is this agent\'s file; then served and verifiable', async () => {
  const store = memoryStore()
  const chain = new Map<number, string>()
  const deps: Deps = { store, sealKey: KEY, runtime: RUNTIME, loader: () => ({ fetch: async () => new Response('') }), chainAgentURI: async (_c, id) => { const u = chain.get(id); if (!u) throw new Error('no such token'); return u } }
  const a = (await (await api(deps, 'POST', '/v1/deployments', { manifest: manifest(), wasm: WASM })).json()) as any
  const put = (body: unknown, key = a.key) => api(deps, 'PUT', `/v1/deployments/${a.name}/registrations`, body, key)
  chain.set(7, `${a.url}/agents/Hello/registration.json`)
  chain.set(8, 'https://someone-else.example/agent.json')
  assert.equal((await put({ agent: 'Hello', agentId: 9 })).status, 422, 'not minted')
  assert.equal((await put({ agent: 'Hello', agentId: 8 })).status, 422, 'points elsewhere')
  assert.equal((await put({ agent: 'Nope', agentId: 7 })).status, 404)
  assert.equal((await put({ agent: 'Hello', agentId: 7, chain: 'mainnet' })).status, 400, 'testnets only')
  assert.equal((await api(deps, 'PUT', `/v1/deployments/${a.name}/registrations`, { agent: 'Hello', agentId: 7 })).status, 401)
  assert.equal((await put({ agent: 'Hello', agentId: 7 })).status, 200)
  const reg = (await (await get(deps, `${a.url}/agents/Hello/registration.json`)).json()) as any
  assert.deepEqual(reg.registrations, [{ agentId: 7, agentRegistry: 'eip155:84532:0x8004A818BFB912233c491871b3d84c89A494BD9e' }])
  assert.deepEqual(validateRegistration(reg), [])
  const wk = await (await get(deps, `${a.url}/.well-known/agent-registration.json`)).json()
  assert.ok(domainVerifies(wk, reg.registrations[0]))
})

test('tin.ad landing: one static page, no script but the theme, honest limits; www keeps the path, other paths redirect without a site origin', async () => {
  const deps: Deps = { store: memoryStore(), sealKey: KEY, runtime: RUNTIME, loader: () => ({ fetch: async () => new Response('') }) }
  const r = await get(deps, 'https://tin.ad/')
  assert.equal(r.status, 200)
  const html = await r.text()
  assert.match(r.headers.get('content-security-policy')!, /default-src 'none'; script-src 'self';/)
  // the theme script, which the Worker serves itself (the site may be down): nothing else runs
  assert.deepEqual([...html.matchAll(/<script\b[^>]*>[\s\S]*?<\/script>/gi)].map((m) => m[0]), ['<script src="/pkg/theme.js"></script>'])
  assert.equal((await get(deps, 'https://tin.ad/pkg/theme.js')).status, 200)
  assert.match(html, new RegExp(`${DEFAULT_LIMITS.anonRequestsPerDay} per deployment per day`))
  assert.match(html, /curl -fsSL https:\/\/tin.ad\/install.sh \| bash/)
  assert.equal((await get(deps, 'https://www.tin.ad/x')).headers.get('location'), 'https://tin.ad/x')
  assert.equal((await get(deps, 'https://tin.ad/admin')).status, 301)
})
