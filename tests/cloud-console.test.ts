// tin.ad console (cloud/console.ts) + data plane (cloud/obs.ts): request records written after the response, exact
// numbers from a scripted load, tenant isolation, CSP, retention. In-memory store and a fake tenant isolate.
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { handle, memoryStore, sha256, type Deps } from '../cloud/platform.ts'
import { memoryObs, routeOf, percentilesOf, histPercentile, histIndex, HIST_BOUNDS, RETENTION_MS } from '../cloud/obs.ts'
import { sparkline, fmtMs, CONSOLE_CSP, consoleCss } from '../cloud/console.ts'
import { THEME_JS } from '../site/theme.mjs'
import { COLORS } from '../site/brand.mjs'
import { THEME_SWITCH } from '../site/chrome.mjs'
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
  server: { name: 'app', declared: true, port: 8080 },
  routes: [{ method: 'POST', path: '/agents/Hello', kind: 'agent', agent: 'Hello', stream: 'sse' }, { method: 'GET', path: '/hello/:who', kind: 'route' } as any, { method: 'GET', path: '/hello/world', kind: 'route' } as any],
  agents: [{ name: 'Hello', description: 'Says hello.', voice: false, model: 'mock', provider: 'mock', tools: [], guarded: [], endpoints: { http: '/agents/Hello' } }],
  capabilities: { granted: ['model', 'net.listen'], used: ['model'] }, secrets: [], env: [],
  needs: { listen: true, http: true, sse: true, ws: false, voice: false, mcp: false, jspi: true, fetch: false, codegen: false, node: false, tcp: false },
  limits: { maxBodyBytes: 1 << 20, requestTimeoutMs: 120000, maxConcurrent: 64, memoryPages: 1024 },
}

const T0 = Date.UTC(2026, 10, 16, 14, 0)
function setup() {
  const now = { t: T0 }
  const store = memoryStore()
  const obs = memoryObs()
  const pending: Promise<unknown>[] = []
  const seen: Request[] = []
  let first = true
  const deps: Deps = {
    store, obs, sealKey: KEY, now: () => now.t, runtime: { id: 'rt', modules: {} }, waitUntil: (p) => pending.push(p),
    // The fake tenant: x-dur = how long it "takes" (the clock moves), x-status = its answer; the first request is cold.
    loader: () => ({
      fetch: async (req) => {
        seen.push(req)
        now.t += Number(req.headers.get('x-dur') ?? 0)
        if (req.headers.get('x-crash')) throw new Error('model said no')
        const status = Number(req.headers.get('x-status') ?? 200)
        const h: Record<string, string> = status >= 500 ? { 'content-type': 'application/json' } : {}
        if (first) { first = false; h['x-tin-cold'] = '1' }
        return new Response(status >= 500 ? '{"error": "agent Hello: provider answered 529 overloaded"}' : 'data: hi\n\n', { status, headers: h })
      },
    }),
  }
  return { deps, store, obs, now, pending, seen }
}
const settle = async (p: Promise<unknown>[]) => { await Promise.all(p.splice(0)) }

async function signIn(deps: Deps, id: number, login: string) {
  const token = `tin_st_${String(id).padEnd(43, 'x')}`
  await deps.store.putSession(await sha256(token), { owner: `gh:${id}`, login, createdAt: T0, expiresAt: T0 + 86400_000 * 90 })
  return token
}
async function deployAs(deps: Deps, token: string, name: string) {
  const r = await handle(new Request('https://api.tin.ad/v1/deployments', { method: 'POST', headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json' }, body: JSON.stringify({ name, manifest: MANIFEST, wasm: WASM }) }), deps)
  assert.equal(r.status, 201, await r.clone().text())
}
const hit = async (deps: Deps, url: string, h: Record<string, string> = {}, method = 'POST') => {
  const r = await handle(new Request(url, { method, headers: h, body: method === 'POST' ? '{"prompt":"hi"}' : undefined }), deps)
  await r.text()
  return r
}
const page = (deps: Deps, path: string, token?: string) => handle(new Request(`https://api.tin.ad${path}`, { headers: token ? { cookie: `__Host-tin_session=${token}` } : {} }), deps)
const apiGet = (deps: Deps, path: string, token?: string, extra: Record<string, string> = {}) => handle(new Request(`https://api.tin.ad${path}`, { headers: { ...(token ? { authorization: `Bearer ${token}` } : {}), ...extra } }), deps)

test('data plane: one record per request, written via waitUntil after the last byte; trace continued; no query string', async () => {
  const { deps, obs, pending, seen } = setup()
  const a = await signIn(deps, 101, 'alice')
  await deployAs(deps, a, 'app-a')
  const r = await handle(new Request('https://app-a.tin.ad/agents/Hello?secret=1', { method: 'POST', headers: { 'x-dur': '120', traceparent: '00-0af7651916cd43dd8448eb211c80319c-b7ad6b7169203331-01' }, body: '{}' }), deps)
  assert.equal(obs.rows.length, 0, 'nothing is recorded before the body has been sent')
  assert.equal(r.headers.get('x-tin-trace'), '0af7651916cd43dd8448eb211c80319c')
  assert.equal(r.headers.get('x-tin-cold'), null, 'the platform strips the cold-start marker')
  await r.text()
  assert.ok(pending.length >= 2, 'record + log go to waitUntil')
  await settle(pending)
  assert.equal(obs.rows.length, 1)
  const rec = obs.rows[0]
  assert.equal(rec.path, '/agents/Hello')
  assert.equal(rec.route, '/agents/Hello')
  assert.equal(rec.agent, 'Hello')
  assert.equal(rec.status, 200)
  assert.equal(rec.durMs, 120)
  assert.equal(rec.cold, true)
  assert.equal(rec.bytesOut, 10)
  assert.equal(rec.traceId, '0af7651916cd43dd8448eb211c80319c')
  assert.ok(!JSON.stringify(rec).includes('secret'), 'no query strings, bodies or headers')
  // the tenant sees the same trace with the platform's request id as its parent
  assert.equal(seen[0].headers.get('traceparent'), `00-0af7651916cd43dd8448eb211c80319c-${rec.rid}-01`)
  // without an incoming traceparent a new trace starts
  await hit(deps, 'https://app-a.tin.ad/hello/bob', {}, 'GET')
  await settle(pending)
  assert.match(obs.rows[1].traceId, /^[0-9a-f]{32}$/)
  assert.equal(obs.rows[1].route, '/hello/:who')
  assert.equal(obs.rows[1].cold, false)
})

test('a scripted load: the overview numbers are exact (count, 5xx rate, p50/p95, last error text)', async () => {
  const { deps, now, pending } = setup()
  const a = await signIn(deps, 101, 'alice')
  await deployAs(deps, a, 'app-a')
  // 20 requests: durations 10, 20, …, 200 ms; #7 and #13 are 5xx; #19 crashes the isolate
  for (let i = 1; i <= 20; i++) {
    now.t += 60_000
    const h: Record<string, string> = { 'x-dur': String(i * 10) }
    if (i === 7 || i === 13) h['x-status'] = '502'
    if (i === 19) h['x-crash'] = '1'
    await hit(deps, 'https://app-a.tin.ad/agents/Hello', h)
  }
  await settle(pending)
  const j = await (await apiGet(deps, '/v1/overview', a)).json() as any
  const d = j.deployments[0]
  assert.equal(d.name, 'app-a')
  assert.equal(d.requests24h, 20)
  assert.equal(d.errors24h, 3)
  assert.equal(d.errorRate, 0.15)
  assert.equal(d.p50, 100)
  assert.equal(d.p95, 190)
  assert.equal(d.lastError.status, 500)
  assert.equal(d.lastError.error, 'model said no')
  assert.equal(d.hourly.reduce((s: number, h: number[]) => s + h[0], 0), 20)
  assert.equal(d.hourly.reduce((s: number, h: number[]) => s + h[1], 0), 3)
  // a 5xx keeps the first bytes of its answer as the error text
  const req = (deps.obs as any).rows.find((r: any) => r.status === 502)
  assert.match(req.err, /provider answered 529 overloaded/)
  // the page shows the same numbers
  const html = await (await page(deps, '/console', a)).text()
  assert.match(html, />20</)
  assert.match(html, />15\.0%</)
  assert.match(html, />100 ms</)
  assert.match(html, />190 ms</)
  assert.match(html, /model said no/)
})

test('isolation: another account sees none of it; a deployment you do not own is the same 404 as none', async () => {
  const { deps, pending } = setup()
  const a = await signIn(deps, 101, 'alice')
  const b = await signIn(deps, 202, 'bob')
  await deployAs(deps, a, 'app-a')
  await hit(deps, 'https://app-a.tin.ad/agents/Hello')
  await settle(pending)
  const jb = await (await apiGet(deps, '/v1/overview', b)).json() as any
  assert.deepEqual(jb.deployments, [])
  const theirs = await page(deps, '/console/d/app-a', b)
  const none = await page(deps, '/console/d/no-such-app', b)
  assert.equal(theirs.status, 404)
  assert.equal(none.status, 404)
  assert.equal((await theirs.text()).replace(/app-a/g, 'X'), (await none.text()).replace(/no-such-app/g, 'X'))
  assert.doesNotMatch(await (await page(deps, '/console', b)).text(), /app-a/)
  assert.equal((await page(deps, '/console/d/app-a', a)).status, 200)
  // an anonymous deployment never shows up in anyone's console
  const anon = await handle(new Request('https://api.tin.ad/v1/deployments', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ manifest: MANIFEST, wasm: WASM }) }), deps)
  const an = (await anon.json() as any).name
  assert.equal((await page(deps, `/console/d/${an}`, a)).status, 404)
})

test('auth: /v1/overview takes a bearer session only (never the cookie); pages take the cookie; signed out = sign-in page', async () => {
  const { deps } = setup()
  const a = await signIn(deps, 101, 'alice')
  assert.equal((await apiGet(deps, '/v1/overview')).status, 401)
  assert.equal((await apiGet(deps, '/v1/overview', undefined, { cookie: `__Host-tin_session=${a}` })).status, 401, 'a cross-site fetch cannot ride the cookie')
  assert.equal((await apiGet(deps, '/v1/overview', `tin_st_${'z'.repeat(43)}`)).status, 401)
  const out = await page(deps, '/console')
  assert.equal(out.status, 200)
  assert.match(await out.text(), /Sign in with GitHub/)
  assert.equal((await handle(new Request('https://api.tin.ad/console', { method: 'POST' }), deps)).status, 405)
})

test('console pages: strict CSP, no inline script or style, small', async () => {
  const { deps } = setup()
  const a = await signIn(deps, 101, 'alice')
  await deployAs(deps, a, 'app-a')
  for (const p of ['/console', '/console/d/app-a']) {
    const r = await page(deps, p, a)
    const csp = r.headers.get('content-security-policy')!
    assert.equal(csp, CONSOLE_CSP)
    assert.match(csp, /script-src 'self'/)
    assert.doesNotMatch(csp, /unsafe-inline/)
    assert.equal(r.headers.get('cache-control'), 'no-store, no-transform')
    assert.equal(r.headers.get('x-frame-options'), 'DENY')
    const html = await r.text()
    assert.doesNotMatch(html, /<script(?![^>]*\ssrc=)/i, 'no inline script')
    assert.doesNotMatch(html, /\sstyle=|<style/i, 'no inline style')
    assert.ok(html.length < 50 * 1024, `${p} is ${html.length} bytes`)
  }
  const css = await page(deps, '/console/c.css')
  assert.equal(css.status, 200)
  assert.match(css.headers.get('content-type')!, /text\/css/)
})

test('dark by default, light by choice: every console page and sign-in page runs the theme script in its head, from api.tin.ad', async () => {
  const { deps } = setup()
  const a = await signIn(deps, 101, 'alice')
  await deployAs(deps, a, 'app-a')
  const head = `<meta name="color-scheme" content="dark"><meta name="theme-color" content="${COLORS.dark.ground}"><script src="/console/theme.js"></script>`
  for (const [p, token] of [['/console', undefined], ['/console', a], ['/console/d/app-a', a], ['/console/account', a]] as const) {
    const html = await (await page(deps, p, token)).text()
    assert.ok(html.indexOf(head) > 0 && html.indexOf(head) < html.indexOf('<title>'), `${p}: the theme before the title, before first paint`)
    assert.deepEqual([...html.matchAll(/<script\b[^>]*>/g)].map((m) => m[0]).filter((t) => !t.includes('/console/app.js')), ['<script src="/console/theme.js">'], p)
    assert.ok(html.includes(THEME_SWITCH), `${p}: the footer's switch`)
  }
  const js = await page(deps, '/console/theme.js')
  assert.equal(js.status, 200)
  assert.match(js.headers.get('content-type')!, /^text\/javascript/)
  assert.equal(await js.text(), THEME_JS)
  // a sign-in page (here GitHub's refusal) shares the console's origin, script and choice
  const signin = await handle(new Request('https://api.tin.ad/auth/github/callback?error=access_denied'), { ...deps, github: {} as any })
  assert.match(signin.headers.get('content-security-policy')!, /script-src 'self';/)
  assert.ok((await signin.text()).includes(head), 'the sign-in page')
})

test('the console serves the design system\'s two faces itself: the stylesheet names them, the policy allows only this origin', async () => {
  const { deps } = setup()
  const { readFileSync } = await import('node:fs')
  const m = readFileSync(new URL('../docs/public/m.css', import.meta.url), 'utf8')
  const css = consoleCss(m)
  assert.ok(!css.includes('/docs/fonts/'), 'nothing reaches across origins')
  assert.match(CONSOLE_CSP, /font-src 'self';/)
  // what the sheet fetches: the faces (an inline data: image, the track, fetches nothing)
  const urls = [...css.matchAll(/url\(([^)]+)\)/g)].map((x) => x[1]).filter((u) => !/^"?data:/.test(u))
  assert.deepEqual(urls, ['/console/f/recursive.woff2', '/console/f/recursive-mono.woff2'])
  const bytes = readFileSync(new URL('../docs/public/fonts/recursive.woff2', import.meta.url))
  const with_: Deps = { ...deps, consoleFonts: { recursive: bytes.toString('base64') } }
  const r = await page(with_, urls[0])
  assert.equal(r.status, 200)
  assert.equal(r.headers.get('content-type'), 'font/woff2')
  assert.ok(Buffer.from(await r.arrayBuffer()).equals(bytes))
  assert.equal((await page(deps, urls[0])).status, 404, 'a server without the files says so')
  assert.doesNotMatch((await page(with_, '/console/f/other.woff2')).headers.get('content-type')!, /font/, 'only the two named faces')
})

test('the narrow menu holds the account, and its sign-in button is filled like the one in the top line', async () => {
  const { deps } = setup()
  const html = await (await page(deps, '/console')).text()
  assert.match(html, /<div class="own"><a class="go" href="\/auth\/github">Sign in<\/a><\/div><\/nav><\/details>/)
  const css = consoleCss('')
  // the fill must outrank the plain button rule, which also names .own: .site-nav :is(.who,.own) .go in both
  assert.ok(css.indexOf('.site-nav :is(.who,.own) .go{background:var(--fg)') > css.indexOf('.site-nav :is(.who,.own) :is(button,.go){'))
})

test('retention: records older than 7 days and rollups past their window are pruned', async () => {
  const obs = memoryObs()
  const base = { name: 'x', rid: 'r', method: 'GET', path: '/', route: '/', agent: '', status: 200, durMs: 1, traceId: 't', err: '', cold: false, bytesOut: 0 }
  await obs.record({ ...base, at: T0 - RETENTION_MS - 1 })
  await obs.record({ ...base, at: T0 - 3 * 86400_000 })
  await obs.record({ ...base, at: T0 })
  await obs.prune(T0)
  assert.equal(obs.rows.length, 2)
  assert.ok([...obs.ups.values()].every((u) => u.res === 'h' || u.bucket >= T0 - 2 * 86400_000))
})

test('helpers: route matching, percentiles, histogram, formatting, sparkline', () => {
  assert.deepEqual(routeOf(MANIFEST, 'GET', '/hello/world'), { route: '/hello/world', agent: '' })
  assert.deepEqual(routeOf(MANIFEST, 'GET', '/hello/x'), { route: '/hello/:who', agent: '' })
  assert.deepEqual(routeOf(MANIFEST, 'POST', '/agents/Hello'), { route: '/agents/Hello', agent: 'Hello' })
  assert.deepEqual(routeOf(MANIFEST, 'GET', '/agents/Hello/ws'), { route: '/agents/Hello/ws', agent: 'Hello' })
  assert.deepEqual(routeOf(MANIFEST, 'GET', '/nope'), { route: '', agent: '' })
  assert.deepEqual(percentilesOf([]), { n: 0, err: 0, p50: null, p95: null, p99: null })
  assert.equal(percentilesOf([5, 1, 3, 2, 4]).p50, 3)
  assert.equal(histIndex(5), 0)
  assert.equal(histIndex(6), 1)
  assert.equal(histIndex(1e9), HIST_BOUNDS.length - 1)
  const h = HIST_BOUNDS.map(() => 0); h[3] = 9; h[6] = 1
  assert.equal(histPercentile(h, 0.5), 50)
  assert.equal(histPercentile(h, 0.95), 500)
  assert.equal(fmtMs(null), '—')
  assert.equal(fmtMs(999), '999 ms')
  assert.equal(fmtMs(1500), '1.50 s')
  const svg = sparkline([[0, 0], [4, 1], [2, 0]], 'x')
  assert.match(svg, /<polyline points="0\.0,22\.0 48\.0,2\.0 96\.0,12\.0"\/>/)
  assert.equal((svg.match(/<rect/g) ?? []).length, 1)
})

test('d1Obs: the D1 SQL (schema.sql) gives the same answers as the memory store (run on node:sqlite)', async () => {
  const { DatabaseSync } = await import('node:sqlite')
  const { readFileSync } = await import('node:fs')
  const { d1Obs } = await import('../cloud/obs.ts')
  const sql = new DatabaseSync(':memory:')
  sql.exec(readFileSync(new URL('../cloud/schema.sql', import.meta.url), 'utf8'))
  // a D1-shaped wrapper: prepare().bind().first()/all()/run(), db.batch([...])
  const prep = (q: string, args: unknown[] = []) => ({
    bind: (...a: unknown[]) => prep(q, a),
    first: async () => (sql.prepare(q).get(...(args as any[])) as any) ?? null,
    all: async () => ({ results: sql.prepare(q).all(...(args as any[])) }),
    run: async () => sql.prepare(q).run(...(args as any[])),
  })
  const db = { prepare: (q: string) => prep(q), batch: async (xs: any[]) => { const out = []; for (const x of xs) out.push(await x.all()); return out } }
  const d1 = d1Obs(db)
  const mem = memoryObs()
  const base = { name: 'a', method: 'POST', path: '/agents/Hello', route: '/agents/Hello', agent: 'Hello', traceId: 't', err: '', cold: false, bytesOut: 3 }
  for (let i = 1; i <= 20; i++) {
    const r = { ...base, at: T0 + i * 60_000, rid: `r${String(i).padStart(2, '0')}`, status: i % 7 ? 200 : 503, durMs: i * 10, err: i % 7 ? '' : `e${i}` }
    await d1.record(r)
    await mem.record(r)
  }
  assert.deepEqual(await d1.percentiles('a', T0), await mem.percentiles('a', T0))
  assert.deepEqual((await d1.requests('a', { status: '5xx' })).map((r) => r.rid), (await mem.requests('a', { status: '5xx' })).map((r) => r.rid))
  assert.deepEqual((await d1.requests('a', { after: { at: T0 + 18 * 60_000, rid: 'r18' } })).map((r) => r.rid), ['r20', 'r19'])
  assert.equal((await d1.lastErrors(['a'])).a.err, 'e14')
  const norm = (us: any[]) => us.map((u) => ({ ...u })).sort((x, y) => x.res.localeCompare(y.res) || x.bucket - y.bucket)
  assert.deepEqual(norm(await d1.rollups(['a'], 'h', 0)), norm(await mem.rollups(['a'], 'h', 0)))
  assert.deepEqual(norm(await d1.rollups(['a'], 'm', 0)), norm(await mem.rollups(['a'], 'm', 0)))
  await d1.prune(T0 + RETENTION_MS + 5 * 60_000)
  assert.equal((await d1.requests('a', {})).length, 16, 'rows before the cutoff (minutes 1–4) are gone')
})

// ---- slice 2: spans + traces ---------------------------------------------------------------------------------
import { memorySpans, normalize, redactAttrs, MAX_SPANS_PER_DAY, type WireSpan } from '../cloud/spans.ts'
import { waterfall } from '../cloud/console.ts'

const hexId = (n: number, len: number) => n.toString(16).padStart(len, '0')
function wire(traceId: string, id: number, parent: number | null, name: string, st: number, d: number, a: Record<string, unknown> = {}, c = 0, m = ''): WireSpan {
  return { t: traceId, s: hexId(id, 16), p: parent === null ? '' : hexId(parent, 16), n: name, k: 1, st, d, c, m, a, e: c === 2 ? [{ n: 'exception', t: st + d, a: { 'exception.message': m } }] : [] }
}

test('spans: normalize drops malformed ones, redacts credentials and headers, keeps usage, caps size', () => {
  const t = 'a'.repeat(32)
  const rows = normalize('app', [
    wire(t, 1, null, 'chat m', 1, 2, { 'gen_ai.operation.name': 'chat', 'gen_ai.usage.input_tokens': 12, 'gen_ai.usage.output_tokens': 3, 'gen_ai.request.model': 'claude', authorization: 'Bearer sk-1', 'http.request.header.x-api-key': ['k'], 'tin.api_key': 'k2', big: 'x'.repeat(9000) }),
    { t: 'nothex', s: '1', p: '', n: 'x' } as any,
    null,
  ])
  assert.equal(rows.length, 1)
  const a = rows[0].attrs
  assert.equal(a.authorization, '[redacted]')
  assert.equal(a['http.request.header.x-api-key'], '[redacted]')
  assert.equal(a['tin.api_key'], '[redacted]')
  assert.equal(a['gen_ai.usage.input_tokens'], 12)
  assert.ok(JSON.stringify(a).length <= 4096)
  assert.equal(rows[0].tokIn, 12)
  assert.equal(rows[0].model, 'claude')
  assert.deepEqual(redactAttrs({ 'gen_ai.client.token.usage': 4 }), { 'gen_ai.client.token.usage': 4 })
  assert.equal(normalize('app', 'nope').length, 0)
})

async function tracedSetup() {
  const s = setup()
  const spans = memorySpans((name, at, i, o) => s.obs.addTokens(name, at, i, o))
  s.deps.spans = spans
  const a = await signIn(s.deps, 101, 'alice')
  const b = await signIn(s.deps, 202, 'bob')
  await deployAs(s.deps, a, 'app-a')
  const r = await handle(new Request('https://app-a.tin.ad/agents/Hello', { method: 'POST', headers: { 'x-dur': '900' }, body: '{}' }), s.deps)
  await r.text()
  await settle(s.pending)
  const rec = s.obs.rows[0]
  const t = rec.traceId
  const st = rec.at * 1000
  // what the runtime would ship: SERVER span under the platform request, invoke_agent → chat ×2 and a failing tool
  const batch = [
    wire(t, 0x10, parseInt(rec.rid.slice(8), 16) * 0, 'POST /agents/Hello', st + 1000, 880_000),
    wire(t, 0x11, 0x10, 'invoke_agent Hello', st + 2000, 870_000, { 'gen_ai.operation.name': 'invoke_agent', 'gen_ai.agent.name': 'Hello', 'gen_ai.usage.input_tokens': 300, 'gen_ai.usage.output_tokens': 40 }),
    wire(t, 0x12, 0x11, 'chat claude-haiku-5-5', st + 3000, 400_000, { 'gen_ai.operation.name': 'chat', 'gen_ai.agent.name': 'Hello', 'gen_ai.request.model': 'claude-haiku-5-5', 'gen_ai.usage.input_tokens': 100, 'gen_ai.usage.output_tokens': 10, 'gen_ai.usage.cache_read.input_tokens': 64 }),
    wire(t, 0x13, 0x11, 'execute_tool lookup', st + 410_000, 50_000, { 'gen_ai.operation.name': 'execute_tool', 'gen_ai.agent.name': 'Hello', 'gen_ai.tool.name': 'lookup', 'error.type': 'tool_error' }, 2, 'lookup: no such order 42'),
    wire(t, 0x14, 0x11, 'chat claude-haiku-5-5', st + 470_000, 400_000, { 'gen_ai.operation.name': 'chat', 'gen_ai.agent.name': 'Hello', 'gen_ai.request.model': 'claude-haiku-5-5', 'gen_ai.usage.input_tokens': 200, 'gen_ai.usage.output_tokens': 30, 'gen_ai.usage.reasoning.output_tokens': 7 }),
  ]
  batch[0].p = rec.rid // the SERVER span's parent is the platform's request id (the traceparent it was sent)
  await spans.write('app-a', normalize('app-a', batch), T0)
  return { ...s, spans, a, b, t, rec }
}

test('traces: waterfall in tree order under the platform request; tokens count once (chat spans); errors surface', async () => {
  const { deps, a, t } = await tracedSetup()
  const html = await (await page(deps, `/console/d/app-a/t/${t}`, a)).text()
  const order = ['POST /agents/Hello', 'invoke_agent Hello', 'chat claude-haiku-5-5', 'execute_tool lookup', 'chat claude-haiku-5-5']
  let at = 0
  for (const n of order) { const i = html.indexOf(`>${n}</summary>`, at); assert.ok(i > at, `${n} after position ${at}`); at = i }
  assert.match(html, /class="nm d3"><details><summary class="bad">execute_tool lookup/)
  assert.match(html, /300 in · 40 out · 64 cache read · 7 thinking over 2 model calls/, 'tokens from the 2 chat spans, not doubled by invoke_agent')
  assert.match(html, /execute_tool lookup: lookup: no such order 42/)
  assert.match(html, /not captured/)
  assert.doesNotMatch(html, /\sstyle=/)
  // the trace list
  const list = await (await page(deps, '/console/d/app-a?tab=traces', a)).text()
  assert.match(list, new RegExp(`/console/d/app-a/t/${t}`))
  assert.match(list, />300 \/ 40</)
  // the overview tokens come from the same chat spans
  const ov = await (await apiGet(deps, '/v1/overview', a)).json() as any
  assert.deepEqual(ov.deployments[0].tokens24h, { input: 300, output: 40 })
})

test('traces: isolation and auth for pages and /v1/deployments/:name/traces', async () => {
  const { deps, a, b, t } = await tracedSetup()
  assert.equal((await page(deps, `/console/d/app-a/t/${t}`, b)).status, 404)
  // signed in but not yours, or no such name: the same 404; no credential at all: 401
  assert.equal((await apiGet(deps, `/v1/deployments/app-a/traces/${t}`, b)).status, 404)
  assert.equal((await apiGet(deps, `/v1/deployments/app-a/traces`, b)).status, 404)
  assert.equal((await apiGet(deps, `/v1/deployments/app-a/traces`)).status, 401)
  assert.deepEqual(((await (await apiGet(deps, `/v1/deployments/app-a/traces`, b)).json()) as any).error.replace('app-a', 'X'), ((await (await apiGet(deps, `/v1/deployments/no-such-app/traces`, b)).json()) as any).error.replace('no-such-app', 'X'))
  const j = await (await apiGet(deps, `/v1/deployments/app-a/traces/${t}`, a)).json() as any
  assert.equal(j.spans.length, 5)
  assert.equal(j.request.status, 200)
  const l = await (await apiGet(deps, `/v1/deployments/app-a/traces?errors=1`, a)).json() as any
  assert.equal(l.traces.length, 1)
  assert.equal(l.traces[0].errors, 1)
  assert.equal((await page(deps, `/console/d/app-a/t/${'b'.repeat(32)}`, a)).status, 404)
})

test('spans: the daily cap per deployment holds; rows are pruned after 7 days', async () => {
  const s = memorySpans()
  const t = 'c'.repeat(32)
  const many = Array.from({ length: 256 }, (_, i) => wire(t, i + 1, null, 'x', T0 * 1000, 1))
  let kept = 0
  for (let i = 0; i < Math.ceil(MAX_SPANS_PER_DAY / 256) + 2; i++) kept += await s.write('app', normalize('app', many), T0)
  assert.equal(kept, MAX_SPANS_PER_DAY)
  await s.prune(T0 + RETENTION_MS + 1)
  assert.equal(s.rows.length, 0)
})

test('waterfall: a span whose parent never arrived hangs under the request; no request = spans are roots', () => {
  const t = 'd'.repeat(32)
  const req = { name: 'x', at: 1000, rid: 'f'.repeat(16), method: 'POST', path: '/agents/A', route: '/agents/A', agent: 'A', status: 200, durMs: 10, traceId: t, err: '', cold: false, bytesOut: 1 }
  const sp = normalize('x', [wire(t, 5, 99, 'orphan', 1_000_500, 100)])
  const w = waterfall({ traceId: t, request: req, spans: sp })
  assert.deepEqual(w.rows.map((r) => [r.name, r.depth]), [['POST /agents/A', 0], ['orphan', 1]])
  assert.deepEqual(waterfall({ traceId: t, request: null, spans: sp }).rows.map((r) => r.depth), [0])
})

test('d1Spans: the D1 SQL gives the same traces, tokens and rollup tokens as the memory store (node:sqlite)', async () => {
  const { DatabaseSync } = await import('node:sqlite')
  const { readFileSync } = await import('node:fs')
  const { d1Spans } = await import('../cloud/spans.ts')
  const { d1Obs } = await import('../cloud/obs.ts')
  const sql = new DatabaseSync(':memory:')
  sql.exec(readFileSync(new URL('../cloud/schema.sql', import.meta.url), 'utf8'))
  const prep = (q: string, args: unknown[] = []) => ({
    bind: (...a: unknown[]) => prep(q, a),
    first: async () => (sql.prepare(q).get(...(args as any[])) as any) ?? null,
    all: async () => ({ results: sql.prepare(q).all(...(args as any[])) }),
    run: async () => sql.prepare(q).run(...(args as any[])),
  })
  const db = { prepare: (q: string) => prep(q), batch: async (xs: any[]) => { const out = []; for (const x of xs) out.push(await x.all()); return out } }
  const d1 = d1Spans(db)
  const mobs = memoryObs()
  const mem = memorySpans((n, at, i, o) => mobs.addTokens(n, at, i, o))
  const t1 = '1'.repeat(32), t2 = '2'.repeat(32)
  const st = T0 * 1000
  const rows = normalize('a', [
    wire(t1, 1, null, 'invoke_agent A', st, 900, { 'gen_ai.operation.name': 'invoke_agent', 'gen_ai.agent.name': 'A', 'gen_ai.usage.input_tokens': 30 }),
    wire(t1, 2, 1, 'chat m', st + 10, 400, { 'gen_ai.operation.name': 'chat', 'gen_ai.usage.input_tokens': 30, 'gen_ai.usage.output_tokens': 5, 'gen_ai.request.model': 'm' }),
    wire(t2, 3, null, 'chat m', st + 120_000_000, 400, { 'gen_ai.operation.name': 'chat', 'gen_ai.usage.input_tokens': 7, 'gen_ai.usage.output_tokens': 1 }, 2, 'overloaded'),
  ])
  assert.equal(await d1.write('a', rows, T0), 3)
  await mem.write('a', rows, T0)
  assert.equal(await d1.write('a', rows, T0), 3, 'a resend is ignored by the unique key, still counted against the cap')
  assert.equal(sql.prepare('SELECT COUNT(*) c FROM tin_spans').get()!.c, 3)
  assert.deepEqual(await d1.traces('a', {}), await mem.traces('a', {}))
  assert.deepEqual(await d1.traces('a', { errors: true }), await mem.traces('a', { errors: true }))
  assert.deepEqual(await d1.trace('a', t1), await mem.trace('a', t1))
  assert.deepEqual(await d1.tokensByTrace('a', [t1, t2]), await mem.tokensByTrace('a', [t1, t2]))
  const norm = (us: any[]) => us.map((u) => [u.res, u.bucket, u.tokIn, u.tokOut]).sort()
  assert.deepEqual(norm(await d1Obs(db).rollups(['a'], 'h', 0)), norm(await mobs.rollups(['a'], 'h', 0)))
  assert.deepEqual(norm(await d1Obs(db).rollups(['a'], 'm', 0)), norm(await mobs.rollups(['a'], 'm', 0)))
  assert.deepEqual(await d1.traces('b', {}), [], 'another deployment sees nothing')
})

// ---- slice 3: requests, logs, live tail ----------------------------------------------------------------------
import { d1LogEntries } from '../cloud/obs.ts'
import { APP_JS } from '../cloud/console.ts'

async function readSse(r: Response): Promise<{ id: string; data: any }[]> {
  const text = await r.text()
  return text.split('\n\n').filter((b) => b.includes('data: ')).map((b) => ({ id: /^id: (.*)$/m.exec(b)?.[1] ?? '', data: JSON.parse(/^data: (.*)$/m.exec(b)![1]) }))
}

test('requests tab: filters by status/route/agent/time, tokens and model per row from the trace, trace links', async () => {
  const { deps, a, t, now, pending } = await tracedSetup()
  now.t += 60_000
  await hit(deps, 'https://app-a.tin.ad/agents/Hello', { 'x-status': '503', 'x-dur': '5' })
  await hit(deps, 'https://app-a.tin.ad/hello/bob', { 'x-dur': '3' }, 'GET')
  await settle(pending)
  const all = await (await page(deps, '/console/d/app-a?tab=requests', a)).text()
  assert.equal((all.match(/<tr><td class="n c-t"><time/g) ?? []).length, 3)
  assert.match(all, new RegExp(`href="/console/d/app-a/t/${t}"`))
  assert.match(all, /300 \/ 40<span class="m">64 cache read · 7 thinking<\/span>/)
  assert.match(all, /claude-haiku-5-5/)
  assert.match(all, /<script src="\/console\/app\.js" defer><\/script>/)
  const bad = await (await page(deps, '/console/d/app-a?tab=requests&status=5xx', a)).text()
  assert.equal((bad.match(/<tr><td class="n c-t"><time/g) ?? []).length, 1)
  assert.match(bad, /provider answered 529 overloaded/)
  const route = await (await apiGet(deps, '/v1/deployments/app-a/requests?route=%2Fhello%2F%3Awho', a)).json() as any
  assert.deepEqual(route.requests.map((r: any) => r.path), ['/hello/bob'])
  const agent = await (await apiGet(deps, '/v1/deployments/app-a/requests?agent=Hello', a)).json() as any
  assert.equal(agent.requests.length, 2)
  assert.equal(agent.requests[1].tokens.tokIn, 300)
  const until = await (await apiGet(deps, `/v1/deployments/app-a/requests?until=${new Date(T0 + 60_000).toISOString().slice(0, 16)}`, a)).json() as any
  assert.equal(until.requests.length, 1, 'datetime-local values are UTC')
})

test('logs tab: level, search, trace links; /v1 logs keeps `lines` for older CLIs', async () => {
  const { deps, a, t } = await tracedSetup()
  await deps.store.appendLog('app-a', `${new Date(T0).toISOString()} agent Hello: warning: slow tool`, 1000, { level: 'warn' })
  await deps.store.appendLog('app-a', `${new Date(T0).toISOString()} panic: index 9 out of bounds`, 1000, { level: 'error' })
  const html = await (await page(deps, '/console/d/app-a?tab=logs', a)).text()
  assert.match(html, new RegExp(`POST /agents/Hello 200 900ms trace=${t}</td><td><a href="/console/d/app-a/t/${t}">trace</a>`))
  assert.match(html, /<tr class="error">.*panic: index 9/)
  const errs = await (await page(deps, '/console/d/app-a?tab=logs&level=error', a)).text()
  assert.doesNotMatch(errs, /slow tool/)
  assert.match(errs, /panic/)
  const warn = await (await page(deps, '/console/d/app-a?tab=logs&level=warn', a)).text()
  assert.match(warn, /slow tool/)
  assert.match(warn, /panic/, 'warn = warn and error')
  const q = await (await apiGet(deps, '/v1/deployments/app-a/logs?q=BOUNDS', a)).json() as any
  assert.equal(q.entries.length, 1)
  assert.deepEqual(q.lines, [q.entries[0].line])
  const html2 = await (await page(deps, '/console/d/app-a?tab=logs&q=%3Cscript%3E', a)).text()
  assert.doesNotMatch(html2, /<script>/, 'the search box is escaped')
})

test('live tail: SSE sends only new rows, resumes from Last-Event-ID, page events carry server-rendered rows', async () => {
  const { deps, a, now, pending } = await tracedSetup()
  deps.tailWindowMs = 0 // one poll per connection in tests
  const first = await readSse(await apiGet(deps, '/v1/deployments/app-a/requests?follow=1', a))
  assert.equal(first.length, 0, 'a new connection starts at now')
  now.t += 1000
  const t0 = now.t
  await hit(deps, 'https://app-a.tin.ad/hello/one', {}, 'GET')
  await settle(pending)
  const after = await readSse(await apiGet(deps, '/v1/deployments/app-a/requests?follow=1', a, { 'last-event-id': `${t0}.` }))
  assert.deepEqual(after.map((e) => e.data.path), ['/hello/one'])
  const again = await readSse(await apiGet(deps, '/v1/deployments/app-a/requests?follow=1', a, { 'last-event-id': after[0].id }))
  assert.equal(again.length, 0, 'resuming from the last id repeats nothing')
  const pageTail = await readSse(await page(deps, '/console/d/app-a/tail?kind=requests', a).then(() => handle(new Request('https://api.tin.ad/console/d/app-a/tail?kind=requests', { headers: { cookie: `__Host-tin_session=${a}`, 'last-event-id': `${t0}.` } }), deps)))
  assert.match(pageTail[0].data.html, /^<tr><td class="n c-t"><time/)
  // logs
  const logs0 = await readSse(await apiGet(deps, '/v1/deployments/app-a/logs?follow=1', a))
  assert.equal(logs0.length, 0)
  const last = (await deps.store.logEntries('app-a', { limit: 1 }))[0].id
  await deps.store.appendLog('app-a', `${new Date(now.t).toISOString()} hello`, 1000)
  const logs1 = await readSse(await apiGet(deps, '/v1/deployments/app-a/logs?follow=1', a, { 'last-event-id': String(last) }))
  assert.deepEqual(logs1.map((e) => e.data.line.slice(25)), ['hello'])
  // another account's tail is a 404 page, not a stream
  const b = await signIn(deps, 303, 'carol')
  const theirs = await page(deps, '/console/d/app-a/tail?kind=logs', b)
  assert.equal(theirs.status, 404)
  assert.match(theirs.headers.get('content-type')!, /text\/html/)
})

test('app.js: served as a script from the console origin, adds nothing without a table to tail', async () => {
  const { deps } = setup()
  const r = await page(deps, '/console/app.js')
  assert.match(r.headers.get('content-type')!, /javascript/)
  assert.equal(await r.text(), APP_JS)
  assert.ok(APP_JS.length < 2048)
  assert.doesNotMatch(APP_JS, /innerHTML\s*=|eval\(|new Function/)
})

test('d1LogEntries: the D1 SQL for search (LIKE escaped), level, cursor, trace (node:sqlite)', async () => {
  const { DatabaseSync } = await import('node:sqlite')
  const { readFileSync } = await import('node:fs')
  const sql = new DatabaseSync(':memory:')
  sql.exec(readFileSync(new URL('../cloud/schema.sql', import.meta.url), 'utf8'))
  const prep = (q: string, args: unknown[] = []) => ({ bind: (...x: unknown[]) => prep(q, x), all: async () => ({ results: sql.prepare(q).all(...(args as any[])) }) })
  const db = { prepare: (q: string) => prep(q) }
  const ins = sql.prepare('INSERT INTO logs (name, at, line, level, trace_id) VALUES (?, ?, ?, ?, ?)')
  ins.run('a', 1, 'ok 100% done', 'info', '')
  ins.run('a', 2, 'ok 100 done', 'info', '')
  ins.run('a', 3, 'panic: x', 'error', 't1')
  ins.run('a', 4, 'careful', 'warn', '')
  ins.run('b', 5, 'panic: other tenant', 'error', '')
  assert.deepEqual((await d1LogEntries(db, 'a', { q: '100%' })).map((e) => e.line), ['ok 100% done'], '% is literal')
  assert.deepEqual((await d1LogEntries(db, 'a', { level: 'warn' })).map((e) => e.line), ['careful', 'panic: x'])
  assert.deepEqual((await d1LogEntries(db, 'a', { afterId: 2 })).map((e) => e.id), [4, 3])
  assert.deepEqual((await d1LogEntries(db, 'a', { traceId: 't1' })).map((e) => e.line), ['panic: x'])
  assert.equal((await d1LogEntries(db, 'a', {})).length, 4)
})

test('levelOf: request lines by status, program output by its words', async () => {
  const { levelOf } = await import('../cloud/platform.ts')
  assert.equal(levelOf('GET /nope 404 0ms'), 'warn')
  assert.equal(levelOf('2026-11-16T15:00:00.000Z POST /agents/A 503 2ms'), 'error')
  assert.equal(levelOf('GET / 200 1ms'), 'info')
  assert.equal(levelOf('panic: index 3 out of bounds'), 'error')
  assert.equal(levelOf('warning: slow'), 'warn')
  assert.equal(levelOf('hello world'), 'info')
})

// ---- slice 4: metrics, agents, cost estimate -----------------------------------------------------------------
import { priceOf, costNanoUsd, fmtUsd, PRICES_DATE } from '../cloud/prices.ts'
import { statsOf } from '../cloud/spans.ts'

test('prices: model ids map to the published table; cost counts cached input once; the >100k tier; unknown = null', () => {
  assert.equal(priceOf('claude-haiku-5-5')!.family, 'Claude Haiku 5.5')
  assert.equal(priceOf('bedrock:us.anthropic.claude-haiku-4-5-20251001-v1:0')!.family, 'Claude Haiku 4.5')
  assert.equal(priceOf('claude-sonnet-4-5-20250929')!.input, 3)
  assert.equal(priceOf('anthropic:claude-opus-5-5')!.output, 20)
  assert.equal(priceOf('claude-opus-4-1')!.input, 15)
  assert.equal(priceOf('gpt-5'), null)
  assert.equal(priceOf('mock'), null)
  // Haiku 4.5: 1000 input of which 400 cache read + 100 cache write, 50 output
  // = 500×$1 + 400×$0.10 + 100×$1.25 + 50×$5 per MTok = (500 + 40 + 125 + 250) / 1e6 USD = 915 µUSD
  assert.equal(costNanoUsd('claude-haiku-4-5', { input: 1000, output: 50, cacheRead: 400, cacheWrite: 100 }), 915_000)
  assert.equal(costNanoUsd('claude-haiku-5-5', { input: 100_001, output: 0, cacheRead: 0, cacheWrite: 0 }), Math.round(1000 * 100_001 * 0.5))
  assert.equal(costNanoUsd('claude-haiku-5-5', { input: 100_000, output: 0, cacheRead: 0, cacheWrite: 0 }), 1000 * 100_000 * 0.1)
  assert.equal(costNanoUsd('mock', { input: 1, output: 1, cacheRead: 0, cacheWrite: 0 }), null)
  assert.equal(fmtUsd(0), '$0')
  assert.equal(fmtUsd(44_240), '<$0.0001')
  assert.equal(fmtUsd(915_000), '$0.0009')
  assert.equal(fmtUsd(2_500_000_000), '$2.50')
})

test('metrics + agents: totals, tokens by model with the estimate, tool calls, top errors with trace links', async () => {
  const { deps, a, t } = await tracedSetup()
  const html = await (await page(deps, '/console/d/app-a?tab=metrics&range=1h', a)).text()
  assert.match(html, /<dt>Requests<\/dt><dd>1<\/dd>/)
  assert.match(html, /p50 900 ms · p95 900 ms · p99 900 ms/)
  assert.match(html, /<dt>Tokens<\/dt><dd>300 in · 40 out<\/dd>/)
  assert.match(html, /<code>claude-haiku-5-5<\/code><\/td><td class="n">2<\/td><td class="n">300<\/td><td class="n">40<\/td><td class="n hide-s">64<\/td><td class="n hide-s">0<\/td><td class="n hide-s">7<\/td><td class="n">&#60;\$0\.0001<\/td>/)
  assert.match(html, new RegExp(`Anthropic API list prices of ${PRICES_DATE}`))
  assert.match(html, /<code>lookup<\/code><\/td><td>Hello<\/td><td class="n">1<\/td><td class="n bad">1<\/td>/)
  assert.doesNotMatch(html, /CPU time|not measured/) // the page lists only what it measures (the JSON keeps cpuNote)
  assert.doesNotMatch(html, /\sstyle=/)
  const j = await (await apiGet(deps, '/v1/deployments/app-a/metrics?range=1h', a)).json() as any
  assert.equal(j.buckets.length, 60)
  assert.equal(j.buckets.reduce((s: number, b: any) => s + b.requests, 0), 1)
  assert.equal(j.tokens.input, 300)
  // chat 1: (100−64)×0.10 + 10×0.50 + 64×0.01 = 9.24 per MTok; chat 2: 200×0.10 + 30×0.50 = 35 → 44.24 µUSD
  assert.equal(j.costUsd, 44_240 / 1e9)
  const ag = await (await page(deps, '/console/d/app-a?tab=agents', a)).text()
  assert.match(ag, /<tr><td>Hello<\/td><td class="n">1<\/td><td class="n">—<\/td><td class="n hide-s">870 ms<\/td>/)
  assert.match(ag, /<code>lookup<\/code> 1× <span class="bad">\(1 failed\)<\/span>/)
  assert.match(ag, new RegExp(`<code>execute_tool lookup</code> <span class="bad">lookup: no such order 42</span></td><td class="n">1</td><td class="n"><a href="/console/d/app-a/t/${t}">`))
  const aj = await (await apiGet(deps, '/v1/deployments/app-a/agents', a)).json() as any
  assert.equal(aj.agents[0].agent, 'Hello')
  assert.equal(aj.agents[0].costUsd, 44_240 / 1e9)
  assert.equal(aj.prices.date, PRICES_DATE)
  // isolation as everywhere
  assert.equal((await apiGet(deps, '/v1/deployments/app-a/agents', await signIn(deps, 404, 'dave'))).status, 404)
  assert.equal((await page(deps, '/console/d/app-a?tab=agents', await signIn(deps, 405, 'erin'))).status, 404)
})

test('d1Spans.stats: GROUP BY in D1 equals statsOf over the same rows (node:sqlite)', async () => {
  const { DatabaseSync } = await import('node:sqlite')
  const { readFileSync } = await import('node:fs')
  const { d1Spans } = await import('../cloud/spans.ts')
  const sql = new DatabaseSync(':memory:')
  sql.exec(readFileSync(new URL('../cloud/schema.sql', import.meta.url), 'utf8'))
  const prep = (q: string, args: unknown[] = []) => ({
    bind: (...x: unknown[]) => prep(q, x),
    first: async () => (sql.prepare(q).get(...(args as any[])) as any) ?? null,
    all: async () => ({ results: sql.prepare(q).all(...(args as any[])) }),
    run: async () => sql.prepare(q).run(...(args as any[])),
  })
  const db = { prepare: (q: string) => prep(q), batch: async (xs: any[]) => { const out = []; for (const x of xs) out.push(await x.all()); return out } }
  const st = T0 * 1000
  const rows = normalize('a', [
    wire('1'.repeat(32), 1, null, 'invoke_agent A', st, 900, { 'gen_ai.operation.name': 'invoke_agent', 'gen_ai.agent.name': 'A' }),
    wire('1'.repeat(32), 2, 1, 'chat claude-haiku-5-5', st + 1, 400, { 'gen_ai.operation.name': 'chat', 'gen_ai.agent.name': 'A', 'gen_ai.request.model': 'claude-haiku-5-5', 'gen_ai.usage.input_tokens': 30, 'gen_ai.usage.output_tokens': 5 }),
    wire('1'.repeat(32), 3, 1, 'execute_tool t', st + 2, 40, { 'gen_ai.operation.name': 'execute_tool', 'gen_ai.agent.name': 'A', 'gen_ai.tool.name': 't' }, 2, 'boom'),
    wire('2'.repeat(32), 4, null, 'invoke_agent B', st + 9, 900, { 'gen_ai.operation.name': 'invoke_agent', 'gen_ai.agent.name': 'B' }, 2, 'model call failed: 529'),
    wire('2'.repeat(32), 5, 4, 'chat mock', st + 10, 400, { 'gen_ai.operation.name': 'chat', 'gen_ai.agent.name': 'B', 'gen_ai.request.model': 'mock', 'gen_ai.usage.input_tokens': 7 }),
    wire('3'.repeat(32), 6, null, 'execute_tool t', st + 20, 60, { 'gen_ai.operation.name': 'execute_tool', 'gen_ai.agent.name': 'A', 'gen_ai.tool.name': 't' }, 2, 'boom'),
  ])
  const d1 = d1Spans(db)
  await d1.write('a', rows, T0)
  assert.deepEqual(await d1.stats('a', T0), statsOf(rows))
  const s = statsOf(rows)
  assert.equal(s.errors[0].n, 2)
  assert.equal(s.errors[0].traceId, '3'.repeat(32), 'the newest occurrence links its trace')
  assert.equal(s.models.find((m) => m.model === 'mock')!.unpriced, 1)
  assert.deepEqual(await d1.stats('a', T0 + 1), { models: [], agents: [], tools: [], errors: [] })
})

// ---- slice 5: settings -------------------------------------------------------------------------------------
async function settingsForm(deps: Deps, token: string, name = 'app-a') {
  const html = await (await page(deps, `/console/d/${name}?tab=settings`, token)).text()
  const csrf = /name="csrf" value="([0-9a-f]+)"/.exec(html)?.[1]
  return { html, csrf: csrf! }
}
const postForm = (deps: Deps, token: string, fields: Record<string, string>, h: Record<string, string> = { origin: 'https://api.tin.ad' }, name = 'app-a') =>
  handle(new Request(`https://api.tin.ad/console/d/${name}/settings`, { method: 'POST', headers: { cookie: `__Host-tin_session=${token}`, 'content-type': 'application/x-www-form-urlencoded', ...h }, body: new URLSearchParams(fields).toString() }), deps)

test('settings: CSRF — wrong/missing token, another origin, a tenant origin, no cookie, JSON body: all refused', async () => {
  const { deps, a, b, store } = await tracedSetup()
  const { csrf } = await settingsForm(deps, a)
  assert.match(csrf, /^[0-9a-f]{48}$/)
  const ok = { csrf, action: 'secret-set', name: 'API_TOKEN', value: 's3cret' }
  assert.equal((await postForm(deps, a, { ...ok, csrf: 'f'.repeat(48) })).status, 403)
  assert.equal((await postForm(deps, a, { action: 'secret-set', name: 'X', value: 'y' })).status, 403)
  assert.equal((await postForm(deps, a, ok, { origin: 'https://evil.example' })).status, 403)
  assert.equal((await postForm(deps, a, ok, { origin: 'https://app-b.tin.ad' })).status, 403, 'a tenant page is the same site, not the same origin')
  assert.equal((await postForm(deps, a, ok, { 'sec-fetch-site': 'same-site' })).status, 403)
  // bob's own valid token does not work on alice's deployment, and alice's token is bound to her session
  const bobCsrf = (await settingsForm(deps, b, 'app-a')).csrf
  assert.equal(bobCsrf, undefined, 'bob gets no settings form for app-a (404)')
  assert.equal((await postForm(deps, b, ok)).status, 403, "alice's token is not bob's: refused before the deployment is even looked up")
  assert.equal((await postForm(deps, b, { ...ok, csrf: /name="csrf" value="([0-9a-f]+)"/.exec(await (await page(deps, '/console/account', b)).text())![1] })).status, 404)
  const json = await handle(new Request('https://api.tin.ad/console/d/app-a/settings', { method: 'POST', headers: { cookie: `__Host-tin_session=${a}`, origin: 'https://api.tin.ad', 'content-type': 'application/json' }, body: JSON.stringify(ok) }), deps)
  assert.equal(json.status, 415)
  assert.deepEqual(store.rows.get('app-a')!.secretNames, [], 'nothing changed')
  const r = await postForm(deps, a, ok)
  assert.equal(r.status, 303)
  assert.equal(r.headers.get('location'), '/console/d/app-a?tab=settings&ok=secret-set')
  assert.deepEqual(store.rows.get('app-a')!.secretNames, ['API_TOKEN'])
  const after = await (await page(deps, r.headers.get('location')!, a)).text()
  assert.match(after, /Secret saved/)
  assert.match(after, /<code>API_TOKEN<\/code>/)
  assert.doesNotMatch(after, /s3cret/, 'values are never shown')
})

test('settings: secrets, content capture, OTLP export reach the isolate as secrets; bad input is refused', async () => {
  const { deps, a, store, loaded } = await (async () => { const s = await tracedSetup(); const loaded: any[] = []; const orig = s.deps.loader; s.deps.loader = (id, code) => { loaded.push(code); return orig(id, code) }; return { ...s, loaded } })()
  const { csrf } = await settingsForm(deps, a)
  assert.equal((await postForm(deps, a, { csrf, action: 'secret-set', name: 'bad name', value: 'x' })).status, 400)
  assert.equal((await postForm(deps, a, { csrf, action: 'secret-set', name: 'OTEL_EXPORTER_OTLP_ENDPOINT', value: 'x' })).status, 400)
  assert.equal((await postForm(deps, a, { csrf, action: 'capture-on' })).status, 303)
  assert.match((await settingsForm(deps, a)).html, /Content capture is <strong>on<\/strong>/)
  assert.equal((await postForm(deps, a, { csrf, action: 'otlp-set', endpoint: 'http://otel.example.com' })).status, 400)
  assert.equal((await postForm(deps, a, { csrf, action: 'otlp-set', endpoint: 'https://x.tin.ad' })).status, 400)
  assert.equal((await postForm(deps, a, { csrf, action: 'otlp-set', endpoint: 'https://otel.example.com/', headers: 'authorization=Bearer abc', protocol: 'http/json' })).status, 303)
  const html = (await settingsForm(deps, a)).html
  assert.match(html, /OTLP export: <strong>otel\.example\.com<\/strong>/)
  assert.doesNotMatch(html, /Bearer abc/)
  await hit(deps, 'https://app-a.tin.ad/agents/Hello')
  const env = loaded[loaded.length - 1].secrets
  assert.equal(env.OTEL_INSTRUMENTATION_GENAI_CAPTURE_MESSAGE_CONTENT, 'true')
  assert.equal(env.OTEL_EXPORTER_OTLP_ENDPOINT, 'https://otel.example.com')
  assert.equal(env.OTEL_EXPORTER_OTLP_HEADERS, 'authorization=Bearer abc')
  assert.equal(env.OTEL_EXPORTER_OTLP_PROTOCOL, 'http/json')
  assert.equal((await postForm(deps, a, { csrf, action: 'otlp-unset' })).status, 303)
  assert.equal((await postForm(deps, a, { csrf, action: 'capture-off' })).status, 303)
  assert.deepEqual(store.rows.get('app-a')!.secretNames, [])
})

test('settings: versions + rollback serve the old wasm and manifest as a new version; delete purges console data', async () => {
  const { deps, a, store, obs, spans } = await tracedSetup()
  // v2: a redeploy with another manifest
  const m2 = { ...MANIFEST, source: 'app2.tin', capabilities: { granted: [...(MANIFEST.capabilities?.granted ?? []), 'net.fetch'], used: [] } }
  const re = await handle(new Request('https://api.tin.ad/v1/deployments/app-a', { method: 'PUT', headers: { authorization: `Bearer ${a}`, 'content-type': 'application/json' }, body: JSON.stringify({ manifest: m2, wasm: WASM }) }), deps)
  assert.equal(re.status, 200, await re.clone().text())
  const { csrf } = await settingsForm(deps, a)
  const html = await (await page(deps, '/console/d/app-a?tab=versions', a)).text()
  assert.match(html, /v2 <span class="truth" data-s="live">live<\/span>/)
  assert.match(html, /Roll back<span class="vh"> to v1/)
  assert.match(html, /adds <code>net\.fetch<\/code>/) // the caps diff between versions
  assert.equal((await postForm(deps, a, { csrf, action: 'rollback', version: '2' })).status, 400, 'not to the live version')
  assert.equal((await postForm(deps, a, { csrf, action: 'rollback', version: '1' })).status, 303)
  const d = store.rows.get('app-a')!
  assert.equal(d.version, 3)
  assert.equal(d.manifest.source, 'app.tin')
  assert.equal(d.history![0].note, 'rollback to v1')
  assert.ok(await store.getBundle('app-a', 3))
  // delete: wrong confirmation, then right
  assert.equal((await postForm(deps, a, { csrf, action: 'delete', confirm: 'app' })).status, 400)
  assert.ok(obs.rows.length > 0 && spans.rows.length > 0)
  const del = await postForm(deps, a, { csrf, action: 'delete', confirm: 'app-a' })
  assert.equal(del.status, 303)
  assert.equal(del.headers.get('location'), '/console?deleted=1')
  assert.equal(store.rows.has('app-a'), false)
  assert.equal(obs.rows.filter((r) => r.name === 'app-a').length, 0)
  assert.equal(spans.rows.filter((r) => r.name === 'app-a').length, 0)
  assert.equal([...obs.ups.values()].filter((u) => u.name === 'app-a').length, 0)
  // someone else who takes the name later starts with nothing
  const c = await signIn(deps, 909, 'carol')
  await deployAs(deps, c, 'app-a')
  const ov = await (await apiGet(deps, '/v1/overview', c)).json() as any
  assert.equal(ov.deployments[0].requests24h, 0)
  assert.equal((await (await apiGet(deps, '/v1/deployments/app-a/traces', c)).json() as any).traces.length, 0)
})

// ---- slice 6: account ------------------------------------------------------------------------------------
const csrfOf = async (deps: Deps, token: string) => /name="csrf" value="([0-9a-f]+)"/.exec(await (await page(deps, '/console/account', token)).text())![1]
const postAccount = (deps: Deps, token: string, fields: Record<string, string>) =>
  handle(new Request('https://api.tin.ad/console/account', { method: 'POST', headers: { cookie: `__Host-tin_session=${token}`, origin: 'https://api.tin.ad', 'content-type': 'application/x-www-form-urlencoded' }, body: new URLSearchParams(fields).toString() }), deps)

test('account: sessions with kind and last seen; revoke one, sign out everywhere else; never your own row', async () => {
  const { deps, a } = await tracedSetup()
  const other = `tin_st_${'o'.repeat(43)}`
  await deps.store.putSession(await sha256(other), { owner: 'gh:101', login: 'alice', createdAt: T0, expiresAt: T0 + 86400_000, kind: 'web' })
  const third = `tin_st_${'t'.repeat(43)}`
  await deps.store.putSession(await sha256(third), { owner: 'gh:101', login: 'alice', createdAt: T0, expiresAt: T0 + 86400_000, kind: 'cli' })
  await apiGet(deps, '/v1/overview', third) // touches last seen
  const html = await (await page(deps, '/console/account', a)).text()
  assert.match(html, /this browser/)
  assert.match(html, /<td>Browser<\/td>/)
  assert.equal((html.match(/>Revoke<\/button>/g) ?? []).length, 2, 'the two other sessions; not this one')
  assert.match(html, /1 of 20 kept/)
  const csrf = await csrfOf(deps, a)
  const id = (await sha256(other)).slice(0, 16)
  assert.equal((await postAccount(deps, a, { csrf, action: 'revoke', id })).status, 303)
  assert.equal((await apiGet(deps, '/v1/overview', other)).status, 401)
  assert.equal((await postAccount(deps, a, { csrf, action: 'revoke-all' })).status, 303)
  assert.equal((await apiGet(deps, '/v1/overview', third)).status, 401)
  assert.equal((await apiGet(deps, '/v1/overview', a)).status, 200, 'your own session stays')
  // JSON for the CLI
  const j = await (await apiGet(deps, '/v1/sessions', a)).json() as any
  assert.equal(j.sessions.length, 1)
  assert.equal(j.sessions[0].current, true)
  // another account cannot revoke alice's session by id
  const b = await signIn(deps, 202, 'bob')
  const aid = (await sha256(a)).slice(0, 16)
  assert.equal((await handle(new Request(`https://api.tin.ad/v1/sessions/${aid}`, { method: 'DELETE', headers: { authorization: `Bearer ${b}` } }), deps)).status, 404)
  assert.equal((await apiGet(deps, '/v1/overview', a)).status, 200)
})

test('CI tokens: shown once, scoped (read = GET only; deploy; one deployment), never a cookie, cannot make tokens, revocable', async () => {
  const { deps, a } = await tracedSetup()
  await deployAs(deps, a, 'app-b')
  const csrf = await csrfOf(deps, a)
  const made = await postAccount(deps, a, { csrf, action: 'token-create', label: 'gh actions', scope: 'read', names: 'app-a', days: '90' })
  assert.equal(made.status, 200)
  const html = await made.text()
  const tok = /<pre><code>(tin_ci_[A-Za-z0-9_-]{43})<\/code><\/pre>/.exec(html)![1]
  assert.doesNotMatch(await (await page(deps, '/console/account', a)).text(), new RegExp(tok), 'never shown again')
  // read: GETs on app-a only
  assert.equal((await apiGet(deps, '/v1/deployments/app-a/requests', tok)).status, 200)
  assert.equal((await apiGet(deps, '/v1/deployments/app-b/requests', tok)).status, 404, 'not its deployment')
  const ov = await (await apiGet(deps, '/v1/overview', tok)).json() as any
  assert.deepEqual(ov.deployments.map((d: any) => d.name), ['app-a'])
  const ls = await (await apiGet(deps, '/v1/deployments', tok)).json() as any
  assert.deepEqual(ls.deployments.map((d: any) => d.name), ['app-a'])
  const put = await handle(new Request('https://api.tin.ad/v1/deployments/app-a/secrets', { method: 'PUT', headers: { authorization: `Bearer ${tok}`, 'content-type': 'application/json' }, body: '{"set":{"X":"y"}}' }), deps)
  assert.equal(put.status, 403)
  assert.equal((await apiGet(deps, '/v1/tokens', tok)).status, 403)
  // a CI token is never a browser session
  assert.match(await (await page(deps, '/console', tok)).text(), /Sign in with GitHub/)
  // deploy scope: can redeploy its deployment, cannot create other names
  const csrf2 = await csrfOf(deps, a)
  const dep = /<pre><code>(tin_ci_[A-Za-z0-9_-]{43})<\/code><\/pre>/.exec(await (await postAccount(deps, a, { csrf: csrf2, action: 'token-create', label: 'deployer', scope: 'deploy', names: 'app-a', days: '30' })).text())![1]
  const re = await handle(new Request('https://api.tin.ad/v1/deployments/app-a', { method: 'PUT', headers: { authorization: `Bearer ${dep}`, 'content-type': 'application/json' }, body: JSON.stringify({ manifest: MANIFEST, wasm: WASM }) }), deps)
  assert.equal(re.status, 200)
  const nw = await handle(new Request('https://api.tin.ad/v1/deployments', { method: 'POST', headers: { authorization: `Bearer ${dep}`, 'content-type': 'application/json' }, body: JSON.stringify({ name: 'app-c', manifest: MANIFEST, wasm: WASM }) }), deps)
  assert.equal(nw.status, 403)
  // listed, then revoked
  const list = await (await apiGet(deps, '/v1/tokens', a)).json() as any
  assert.deepEqual(list.tokens.map((t: any) => [t.label, t.scope, t.deployments]).sort(), [['deployer', 'deploy', ['app-a']], ['gh actions', 'read', ['app-a']]])
  const id = list.tokens.find((t: any) => t.label === 'gh actions').id
  assert.equal((await handle(new Request(`https://api.tin.ad/v1/tokens/${id}`, { method: 'DELETE', headers: { authorization: `Bearer ${a}` } }), deps)).status, 200)
  assert.equal((await apiGet(deps, '/v1/deployments/app-a/requests', tok)).status, 401)
  // bad input
  const csrf3 = await csrfOf(deps, a)
  assert.equal((await postAccount(deps, a, { csrf: csrf3, action: 'token-create', label: '', scope: 'read', days: '90' })).status, 400)
  assert.equal((await postAccount(deps, a, { csrf: csrf3, action: 'token-create', label: 'x', scope: 'admin', days: '90' })).status, 400)
  assert.equal((await postAccount(deps, a, { csrf: csrf3, action: 'token-create', label: 'x', scope: 'read', names: 'not-mine', days: '90' })).status, 400)
  const viaApi = await handle(new Request('https://api.tin.ad/v1/tokens', { method: 'POST', headers: { authorization: `Bearer ${a}`, 'content-type': 'application/json' }, body: JSON.stringify({ label: 'cli-made', scope: 'read', days: 30 }) }), deps)
  assert.equal(viaApi.status, 201)
  assert.match((await viaApi.json() as any).token, /^tin_ci_/)
})

// ---- slice 7: operator -----------------------------------------------------------------------------------
import { memoryOps, OPERATOR } from '../cloud/ops.ts'

test('operator: only gh:9213230 (by id, not login) sees /console/ops; numbers; kill switch answers 451 and restore', async () => {
  const s = await tracedSetup()
  const { deps, store, obs, a, now, pending } = s
  deps.ops = memoryOps(store.rows, () => [...obs.ups.values()], () => [...store.usage.entries()].map(([k, n]) => ({ key: k.split('|')[0], day: k.split('|')[1], n })), store.reports)
  assert.equal(OPERATOR, 'gh:9213230')
  // someone named "cagataycali" with another id is not the operator
  const fake = await signIn(deps, 1, 'cagataycali')
  assert.equal((await page(deps, '/console/ops', fake)).status, 404)
  assert.doesNotMatch(await (await page(deps, '/console', fake)).text(), /Operator/)
  assert.equal((await page(deps, '/console/ops', a)).status, 404)
  const op = await signIn(deps, 9213230, 'cagataycali')
  const html = await (await page(deps, '/console/ops', op)).text()
  assert.match(html, /<h1>Operator<\/h1>/)
  assert.match(html, /<dt>Deployments<\/dt><dd>1 <span class="m">\(1 kept by 1 account, 0 anonymous live\)/)
  assert.match(html, /<td><a href="https:\/\/app-a\.tin\.ad\/">app-a<\/a><\/td><td>gh:101<\/td><td class="n">1<\/td>/)
  // a CI token of the operator is not the operator
  // kill: needs the CSRF token, from api.tin.ad
  const csrf = /name="csrf" value="([0-9a-f]+)"/.exec(html)![1]
  const post = (fields: Record<string, string>, who = op) => handle(new Request('https://api.tin.ad/console/ops', { method: 'POST', headers: { cookie: `__Host-tin_session=${who}`, origin: 'https://api.tin.ad', 'content-type': 'application/x-www-form-urlencoded' }, body: new URLSearchParams(fields).toString() }), deps)
  const aCsrf = /name="csrf" value="([0-9a-f]+)"/.exec(await (await page(deps, '/console/account', a)).text())![1]
  assert.equal((await post({ csrf: aCsrf, action: 'kill', name: 'app-a', reason: 'x' }, a)).status, 404, 'not the operator')
  assert.equal((await post({ csrf, action: 'kill', name: 'app-a', reason: '' })).status, 400)
  assert.equal((await post({ csrf, action: 'kill', name: 'app-a', reason: 'phishing page' })).status, 303)
  const r = await handle(new Request('https://app-a.tin.ad/agents/Hello', { method: 'POST', body: '{}' }), deps)
  assert.equal(r.status, 451)
  assert.match((await r.json() as any).error, /taken down by tin\.ad: phishing page/)
  assert.equal((await handle(new Request('https://app-a.tin.ad/.well-known/agent-registration.json'), deps)).status, 451, 'EIP-8004 files too')
  assert.equal((await handle(new Request('https://app-a.tin.ad/agents/Hello/image.svg'), deps)).status, 451)
  assert.match(await (await page(deps, '/console/d/app-a?tab=settings', a)).text(), /Taken down by tin\.ad .* phishing page/)
  assert.match(await (await page(deps, '/console', a)).text(), /taken down by tin\.ad/)
  assert.match(await (await page(deps, '/console/ops', op)).text(), /<td>app-a <span class="m">/)
  assert.equal((await post({ csrf, action: 'restore', name: 'app-a' })).status, 303)
  assert.equal((await hit(deps, 'https://app-a.tin.ad/agents/Hello')).status, 200)
  void now; void pending
})

test('operator: cap hits are counted per cap per day', async () => {
  const { deps, store, a } = await tracedSetup()
  deps.ipLimit = async (ip) => !ip.startsWith('9.')
  await handle(new Request('https://app-a.tin.ad/agents/Hello', { method: 'POST', body: '{}' }), deps, '9.9.9.9')
  await handle(new Request('https://app-a.tin.ad/agents/Hello', { method: 'POST', body: '{}' }), deps, '9.9.9.8')
  assert.equal(store.usage.get(`cap:ip|${new Date(T0).toISOString().slice(0, 10)}`), 2)
  void a
})

test('d1Ops: the operator SQL runs and counts (node:sqlite)', async () => {
  const { DatabaseSync } = await import('node:sqlite')
  const { readFileSync } = await import('node:fs')
  const { d1Ops } = await import('../cloud/ops.ts')
  const sql = new DatabaseSync(':memory:')
  sql.exec(readFileSync(new URL('../cloud/schema.sql', import.meta.url), 'utf8'))
  const prep = (q: string, args: unknown[] = []) => ({ bind: (...x: unknown[]) => prep(q, x), all: async () => ({ results: sql.prepare(q).all(...(args as any[])) }) })
  const db = { prepare: (q: string) => prep(q) }
  const ins = sql.prepare("INSERT INTO deployments (name, version, owner, key_hash, ip, created_at, updated_at, expires_at, manifest, secret_names, killed) VALUES (?, 1, ?, 'h', 'ip', ?, ?, ?, '{}', '[]', ?)")
  ins.run('a', 'gh:1', T0, T0, null, null)
  ins.run('b', 'gh:1', T0 - 86400_000, T0, null, JSON.stringify({ at: T0, reason: 'spam' }))
  ins.run('c', 'anon', T0, T0, T0 + 3600_000, null)
  sql.prepare("INSERT INTO tin_rollup (name, res, bucket, n, err, dur_sum, hist, tok_in, tok_out, cold) VALUES ('a', 'h', ?, 5, 1, 0, '[]', 0, 0, 0)").run(T0 - 3600_000)
  sql.prepare("INSERT INTO usage (key, day, n) VALUES ('cap:ip', ?, 3)").run(new Date(T0).toISOString().slice(0, 10))
  sql.prepare("INSERT INTO abuse_reports (url, reason, ip, at) VALUES ('https://c.tin.ad/', 'phish', 'ip', ?)").run(T0)
  const n = await d1Ops(db).numbers(T0 + 1000)
  assert.deepEqual([n.deployments, n.owned, n.anonLive, n.accounts], [3, 2, 1, 1])
  assert.equal(n.days[6].created, 2)
  assert.equal(n.days[5].created, 1)
  assert.equal(n.days[5].requests + n.days[6].requests, 5)
  assert.equal(n.caps[1].ip, 3)
  assert.deepEqual(n.top.map((t) => [t.name, t.requests, t.errors]), [['a', 5, 1]])
  assert.equal(n.reports[0].reason, 'phish')
  assert.deepEqual(n.killed.map((k) => [k.name, k.reason]), [['b', 'spam']])
})

// ---- slice 8: CLI ------------------------------------------------------------------------------------------
import { cloudLogs, cloudRequests, cloudTraces, cloudMetrics, type CloudIO } from '../src/cloud-cli.ts'

function cliIO(deps: Deps, token: string, rounds?: number) {
  const out: string[] = [], err: string[] = []
  const io: CloudIO = {
    fetch: (u, i) => handle(new Request(u, i), deps), log: (s) => out.push(s), err: (s) => err.push(s), env: (n) => (n === 'TIN_SESSION' ? token : undefined),
    askSecret: async () => undefined, confirm: async () => false, home: '/nonexistent-tin-home', followRounds: rounds, sleep: async () => {},
  }
  return { io, out, err }
}

test('tin requests / traces / metrics / logs: the console data in a terminal, with the same isolation', async () => {
  const { deps, a, b, t, pending } = await tracedSetup()
  await hit(deps, 'https://app-a.tin.ad/agents/Hello', { 'x-status': '503' })
  await settle(pending)
  let c = cliIO(deps, a)
  assert.equal(await cloudRequests('app-a', c.io, {}), 0)
  assert.match(c.out[0], /^\d\d:\d\d:\d\d  POST \/agents\/Hello\s+503 .*provider answered 529/)
  assert.match(c.out[1], new RegExp(`200 .*900 ms\\s+300/40 tok \\(64 cached\\)\\s+claude-haiku-5-5\\s+${t}`))
  c = cliIO(deps, a)
  assert.equal(await cloudRequests('app-a', c.io, { status: '5xx' }), 0)
  assert.equal(c.out.length, 2)
  c = cliIO(deps, a)
  assert.equal(await cloudTraces('app-a', undefined, c.io, {}), 0)
  assert.match(c.out[0], new RegExp(`POST /agents/Hello .*5 spans\\s+1 error\\s+300/40 tok\\s+${t}`))
  c = cliIO(deps, a)
  assert.equal(await cloudTraces('app-a', t, c.io, {}), 0)
  assert.match(c.out[0], new RegExp(`^trace ${t}`))
  assert.match(c.out[1], /^POST \/agents\/Hello → 200/)
  assert.match(c.out[2], /^  POST \/agents\/Hello/)
  assert.match(c.out[3], /^    invoke_agent Hello/)
  assert.match(c.out.find((l) => l.includes('execute_tool'))!, /^      execute_tool lookup .*ERROR lookup: no such order 42/)
  assert.match(c.out.at(-1)!, /console\/d\/app-a\/t\//)
  c = cliIO(deps, a)
  assert.equal(await cloudMetrics('app-a', c.io, { range: '1h' }), 0)
  assert.ok(c.out.includes('  requests     2'))
  assert.ok(c.out.some((l) => /^  errors       1 \(50\.0%\)$/.test(l)))
  assert.ok(c.out.some((l) => /^  model claude-haiku-5-5 .* 2 calls  300 in  40 out  64 cache read  7 thinking$/.test(l)))
  c = cliIO(deps, a)
  assert.equal(await cloudMetrics('app-a', c.io, { range: '2d' }), 2)
  // bob: refused like the API
  c = cliIO(deps, b)
  assert.equal(await cloudRequests('app-a', c.io, {}), 1)
  assert.match(c.err[0], /no deployment named app-a that bob can see/)
  assert.equal(await cloudTraces('app-a', t, c.io, {}), 1)
})

test('tin logs -f / tin requests -f: backlog, then live events, reconnecting with Last-Event-ID', async () => {
  const { deps, a, now, pending } = await tracedSetup()
  deps.tailWindowMs = 0
  const seenIds: (string | null)[] = []
  const handleOrig = deps
  const c = cliIO(handleOrig, a, 3)
  const f0 = c.io.fetch
  let n = 0
  c.io.fetch = async (u, i) => {
    if (String(u).includes('follow=1')) {
      seenIds.push(new Headers(i?.headers).get('last-event-id'))
      // a new request arrives between the first and second connection
      if (n++ === 1) { now.t += 1000; await hit(deps, 'https://app-a.tin.ad/hello/live', {}, 'GET'); await settle(pending) }
    }
    return f0(u, i)
  }
  assert.equal(await cloudRequests('app-a', c.io, { follow: true }), 0)
  assert.equal(seenIds[0], null)
  assert.ok(c.out.some((l) => l.includes('GET /hello/live')), c.out.join('\n'))
  assert.match(String(seenIds[2]), /^\d+\.[0-9a-f]{16}$/, 'resumes after the last event')
  assert.equal(c.out.filter((l) => l.includes('GET /hello/live')).length, 1, 'no duplicates across reconnects')
  const l = cliIO(deps, a, 1)
  await deps.store.appendLog('app-a', `${new Date(now.t).toISOString()} panic: boom`, 1000, { level: 'error' })
  assert.equal(await cloudLogs('app-a', l.io, { follow: true, level: 'error' }), 0)
  assert.ok(l.out.some((x) => /panic: boom/.test(x)))
  assert.ok(!l.out.some((x) => /POST \/agents\/Hello 200/.test(x)), 'level filter applies')
})

test('tin deploy --name <a name you own> from another machine or CI is a new version, not "taken"; others still get 409', async () => {
  const { deps, a, b, store } = await tracedSetup()
  const post = (tok: string) => handle(new Request('https://api.tin.ad/v1/deployments', { method: 'POST', headers: { authorization: `Bearer ${tok}`, 'content-type': 'application/json' }, body: JSON.stringify({ name: 'app-a', manifest: { ...MANIFEST, source: 'v2.tin' }, wasm: WASM }) }), deps)
  const r = await post(a)
  assert.equal(r.status, 200, await r.clone().text())
  assert.equal(store.rows.get('app-a')!.version, 2)
  assert.equal(store.rows.get('app-a')!.manifest.source, 'v2.tin')
  assert.equal((await post(b)).status, 409)
})

test('spans: error.type marks a span failed even with the status unset (a failed tool call the agent recovered from)', () => {
  const [r] = normalize('a', [wire('e'.repeat(32), 1, null, 'execute_tool order', 1, 1, { 'gen_ai.operation.name': 'execute_tool', 'error.type': 'tool_error' })])
  assert.equal(r.status, 2)
  assert.equal(r.err, 'tool_error')
  const [ok] = normalize('a', [wire('e'.repeat(32), 2, null, 'x', 1, 1, { 'error.type': 'tool_error' }, 1)])
  assert.equal(ok.status, 1, 'an explicit OK wins')
})

test('errorText: the error field of a JSON 5xx answer, else the text', async () => {
  const { errorText } = await import('../cloud/platform.ts')
  assert.equal(errorText('{\n  "error": "panic: Clerk used 457 tokens, its budget is \\"200\\""\n}'), 'panic: Clerk used 457 tokens, its budget is "200"')
  assert.equal(errorText('upstream   died\n'), 'upstream died')
  assert.equal(errorText('{"error": "cut off'), '{"error": "cut off')
})

test('trace page: the Error line names the agent when it failed, the tool when only the tool did', async () => {
  const { deps, a, t } = await tracedSetup()
  // tracedSetup: the agent recovered from a failing tool → the tool
  assert.match(await (await page(deps, `/console/d/app-a/t/${t}`, a)).text(), /<dt>Error<\/dt><dd class="bad">execute_tool lookup: lookup: no such order 42/)
  // now a trace where the agent itself failed after a tool error
  const t2 = 'a1'.repeat(16)
  const st = T0 * 1000
  await deps.spans!.write('app-a', normalize('app-a', [
    { ...wire(t2, 0x21, null, 'POST /agents/Hello', st, 9000), k: 2, c: 2, m: '500' },
    wire(t2, 0x22, 0x21, 'invoke_agent Hello', st + 1, 8000, { 'gen_ai.operation.name': 'invoke_agent', 'gen_ai.agent.name': 'Hello' }, 2, 'Hello used 457 tokens, its budget is 200'),
    wire(t2, 0x23, 0x22, 'execute_tool lookup', st + 2, 10, { 'gen_ai.operation.name': 'execute_tool', 'error.type': 'tool_error' }),
  ]), T0)
  assert.match(await (await page(deps, `/console/d/app-a/t/${t2}`, a)).text(), /<dt>Error<\/dt><dd class="bad">invoke_agent Hello: Hello used 457 tokens, its budget is 200/)
})

test('page weight: full pages stay under 50 KB (50 requests, 100 log lines, a 24-span trace with captured content, 7-day metrics)', async () => {
  const { deps, a, t, now, pending, spans } = await tracedSetup()
  for (let i = 0; i < 60; i++) { now.t += 1000; await hit(deps, 'https://app-a.tin.ad/agents/Hello', { 'x-status': i % 7 ? '200' : '503' }) }
  await settle(pending)
  for (let i = 0; i < 120; i++) await deps.store.appendLog('app-a', `${new Date(now.t).toISOString()} agent Hello: step ${i} looked up order ${i} and wrote a reply of moderate length`, 1000)
  const big = 'x'.repeat(4000)
  const st = T0 * 1000
  await spans.write('app-a', normalize('app-a', Array.from({ length: 20 }, (_, i) => wire(t, 0x100 + i, 0x11, `execute_tool t${i}`, st + i * 10, 5, { 'gen_ai.operation.name': 'execute_tool', 'gen_ai.agent.name': 'Hello', 'gen_ai.tool.name': `t${i}`, 'gen_ai.tool.call.arguments': big, 'gen_ai.tool.call.result': big }))), T0)
  for (const p of ['/console', '/console/d/app-a?tab=requests', '/console/d/app-a?tab=logs', `/console/d/app-a/t/${t}`, '/console/d/app-a?tab=metrics&range=7d', '/console/d/app-a?tab=agents', '/console/d/app-a?tab=settings', '/console/d/app-a', '/console/d/app-a?tab=versions', '/console/account', '/console/packages']) {
    const r = await page(deps, p, a)
    const n = (await r.arrayBuffer()).byteLength
    assert.ok(n < 50 * 1024, `${p}: ${n} bytes`)
  }
  // the served sheet is docs/public/m.css (shared, ~7 KB) + the console's own rules; the whole thing stays under 20 KB
  const css = (await (await page(deps, '/console/c.css')).arrayBuffer()).byteLength
  assert.ok(css < 10 * 1024, `console rules ${css} bytes`)
  const { readFileSync } = await import('node:fs')
  assert.ok(css + readFileSync(new URL('../docs/public/m.css', import.meta.url)).byteLength < 20 * 1024, 'c.css with m.css')
})

test('waterfall: the runtime SERVER span of the request folds into the platform row (one row per request)', () => {
  const t = 'f1'.repeat(16)
  const req = { name: 'x', at: 1000, rid: 'a'.repeat(16), method: 'POST', path: '/agents/A', route: '/agents/A', agent: 'A', status: 200, durMs: 10, traceId: t, err: '', cold: false, bytesOut: 1 }
  const sp = normalize('x', [{ ...wire(t, 1, null, 'POST /agents/A', 1_000_100, 9000, { 'url.scheme': 'https' }), p: 'a'.repeat(16), k: 2 }, wire(t, 2, 1, 'invoke_agent A', 1_000_200, 8000)])
  const w = waterfall({ traceId: t, request: req, spans: sp })
  assert.deepEqual(w.rows.map((r) => [r.name, r.depth]), [['POST /agents/A', 0], ['invoke_agent A', 1]])
  assert.equal(w.rows[0].attrs['url.scheme'], 'https')
})

test('critic r1 notes: HSTS on api.tin.ad; /v1 requests err is text; trace JSON has its estimated cost', async () => {
  const { deps, a, t, obs, pending } = await tracedSetup()
  const r = await apiGet(deps, '/v1/overview', a)
  assert.equal(r.headers.get('strict-transport-security'), 'max-age=31536000; includeSubDomains')
  obs.rows.push({ ...obs.rows[0], rid: 'f'.repeat(16), status: 500, err: '{ "error": "panic: old raw answer" }', at: obs.rows[0].at + 1 })
  const j = await (await apiGet(deps, '/v1/deployments/app-a/requests?status=5xx', a)).json() as any
  assert.equal(j.requests[0].err, 'panic: old raw answer')
  const tj = await (await apiGet(deps, `/v1/deployments/app-a/traces/${t}`, a)).json() as any
  assert.equal(tj.costUsd, 44_240 / 1e9)
  void pending
})

test('waterfall: tenant spans are lined up with the platform clock by the SERVER span (no bars before the request)', () => {
  const t = 'f2'.repeat(16)
  const req = { name: 'x', at: 1000, rid: 'a'.repeat(16), method: 'POST', path: '/agents/A', route: '/agents/A', agent: 'A', status: 200, durMs: 10, traceId: t, err: '', cold: false, bytesOut: 1 }
  // the isolate's clock is 5 ms behind the platform's
  const sp = normalize('x', [{ ...wire(t, 1, null, 'POST /agents/A', 995_000, 9000), p: 'a'.repeat(16), k: 2 }, wire(t, 2, 1, 'invoke_agent A', 995_500, 8000)])
  const w = waterfall({ traceId: t, request: req, spans: sp })
  assert.equal(w.t0, 1_000_000)
  assert.equal(w.rows[1].startUs, 1_000_500)
  assert.ok(w.rows.every((r) => r.startUs >= w.t0 && r.startUs + r.durUs <= w.t0 + w.total))
})

test('critic r3: requests paging (?n= and ?before= with next), a change without a browser session is 401, children drawn inside their parent', async () => {
  const { deps, a, now, pending } = await tracedSetup()
  for (let i = 0; i < 7; i++) { now.t += 1000; await hit(deps, 'https://app-a.tin.ad/hello/x', {}, 'GET') }
  await settle(pending)
  const p1 = await (await apiGet(deps, '/v1/deployments/app-a/requests?n=3', a)).json() as any
  assert.equal(p1.requests.length, 3)
  assert.match(p1.next, /^\d+\.[0-9a-f]{16}$/)
  const seen = new Set(p1.requests.map((r: any) => r.rid))
  let next = p1.next, pages = 1
  while (next) {
    const p = await (await apiGet(deps, `/v1/deployments/app-a/requests?n=3&before=${next}`, a)).json() as any
    for (const r of p.requests) { assert.ok(!seen.has(r.rid), 'no repeats'); seen.add(r.rid) }
    next = p.next; pages++
  }
  assert.equal(seen.size, 8)
  assert.equal(pages, 3)
  const r = await handle(new Request('https://api.tin.ad/console/d/app-a/settings', { method: 'POST', headers: { authorization: `Bearer ${a}`, origin: 'https://api.tin.ad', 'content-type': 'application/x-www-form-urlencoded' }, body: 'action=capture-on' }), deps)
  assert.equal(r.status, 401)
  const t = 'f3'.repeat(16)
  const w = waterfall({ traceId: t, request: { name: 'x', at: 1000, rid: 'a'.repeat(16), method: 'POST', path: '/a', route: '/a', agent: '', status: 200, durMs: 10, traceId: t, err: '', cold: false, bytesOut: 0 }, spans: normalize('x', [wire(t, 1, null, 'invoke_agent A', 1_000_500, 20_000)]) })
  assert.equal(w.rows[1].startUs + w.rows[1].durUs, 1_010_000, 'clamped to the request end')
})

test('critic C4: D1 binds at most 100 parameters — ?n=500 over 300 traced requests works (sqlite with D1\'s limit)', async () => {
  const { DatabaseSync } = await import('node:sqlite')
  const { readFileSync } = await import('node:fs')
  const { d1Spans } = await import('../cloud/spans.ts')
  const { d1Obs } = await import('../cloud/obs.ts')
  const sql = new DatabaseSync(':memory:')
  sql.exec(readFileSync(new URL('../cloud/schema.sql', import.meta.url), 'utf8'))
  const prep = (q: string, args: unknown[] = []) => ({
    bind: (...x: unknown[]) => { if (x.length > 100) throw new Error(`D1_ERROR: too many SQL variables (${x.length})`); return prep(q, x) },
    first: async () => (sql.prepare(q).get(...(args as any[])) as any) ?? null,
    all: async () => ({ results: sql.prepare(q).all(...(args as any[])) }),
    run: async () => sql.prepare(q).run(...(args as any[])),
  })
  const db = { prepare: (q: string) => prep(q), batch: async (xs: any[]) => { const out = []; for (const x of xs) out.push(await x.all()); return out } }
  const s = setup()
  s.deps.obs = d1Obs(db)
  s.deps.spans = d1Spans(db)
  const a = await signIn(s.deps, 101, 'alice')
  await deployAs(s.deps, a, 'app-a')
  for (let i = 0; i < 300; i++) {
    s.now.t += 1000
    const r = await handle(new Request('https://app-a.tin.ad/agents/Hello', { method: 'POST', body: '{}' }), s.deps)
    await r.text()
    await settle(s.pending)
  }
  const rows = sql.prepare('SELECT trace_id, at FROM tin_requests').all() as any[]
  for (const r of rows) await s.deps.spans!.write('app-a', normalize('app-a', [wire(r.trace_id, 7, null, 'chat m', r.at * 1000, 10, { 'gen_ai.operation.name': 'chat', 'gen_ai.usage.input_tokens': 3, 'gen_ai.usage.output_tokens': 1 })]), s.now.t)
  const j = await (await apiGet(s.deps, '/v1/deployments/app-a/requests?n=500', a)).json() as any
  assert.equal(j.requests.length, 300)
  assert.ok(j.requests.every((r: any) => r.tokens?.tokIn === 3))
  const page = await page_(s.deps, a)
  assert.equal(page, 200)
  const tr = await apiGet(s.deps, '/v1/deployments/app-a/traces?limit=200', a)
  assert.equal(tr.status, 200)
  assert.equal(((await tr.json()) as any).traces.length, 200)
})
const page_ = async (deps: Deps, a: string) => (await page(deps, '/console/d/app-a?tab=requests&limit=500', a)).status

test('console: Overview is the default tab — granted caps, secrets by name, 24 h / 7 d lines, last error with its trace; robots.txt; shell', async () => {
  const { deps, pending } = setup()
  const a = await signIn(deps, 1, 'alice')
  await deployAs(deps, a, 'app-a')
  await hit(deps, 'https://app-a.tin.ad/agents/Hello', { 'x-status': '503', 'x-dur': '5' })
  await settle(pending)
  const r = await page(deps, '/console/d/app-a', a)
  const html = await r.text()
  assert.match(html, /aria-current="page">Overview</)
  assert.match(html, /<dt>Granted<\/dt>/)
  assert.match(html, /<dt>Last 24 h<\/dt>/)
  assert.match(html, /<dt>Last 7 days<\/dt>/)
  assert.match(html, /class="logo"/) // the tin.ad top line, same logotype as /docs
  assert.match(html, /<footer class="site-foot">/)
  assert.match(html, /<dt>Last error<\/dt><dd>.*503 <code>POST \/agents\/Hello<\/code>.*href="\/console\/d\/app-a\/t\/[0-9a-f]+"/)
  const out = await (await handle(new Request('https://api.tin.ad/console'), deps)).text()
  assert.match(out, /href="\/auth\/github">Sign in with GitHub</)
  assert.doesNotMatch(out, /<table|<dl|data-s="/) // signed out shows no data at all, not even example data
  const rb = await handle(new Request('https://api.tin.ad/robots.txt'), deps)
  assert.equal(await rb.text(), 'User-agent: *\nDisallow: /\n')
})

test('console: Packages — names you own or publish in by scope, latest caps and what the latest added; another account sees none; /v1/packages', async () => {
  const { pkgFixture } = await import('../cloud/pkg-fixture.ts')
  const { deps } = setup()
  const pkg = pkgFixture('gh:1', T0)
  await pkg.seed()
  deps.pkg = pkg
  const a = await signIn(deps, 1, 'alice')
  const b = await signIn(deps, 2, 'bob')
  const html = await (await page(deps, '/console/packages', a)).text()
  assert.match(html, /href="https:\/\/tin\.ad\/pkg\/@tin\/web">@tin\/web</)
  assert.match(html, /adds <code>net\.fetch<\/code>/)
  assert.doesNotMatch(await (await page(deps, '/console/packages', b)).text(), /@tin\/web/)
  assert.match(await (await page(deps, '/console/packages', b)).text(), /Nothing published yet/)
  const j = await (await handle(new Request('https://api.tin.ad/v1/packages', { headers: { authorization: `Bearer ${a}` } }), deps)).json() as any
  assert.deepEqual(j.packages.map((p: any) => [p.name, p.latest, p.added]), [['@tin/text', '1.0.0', []], ['@tin/web', '0.2.0', ['net.fetch']]])
  assert.equal((await handle(new Request('https://api.tin.ad/v1/packages'), deps)).status, 401)
})

test('console: the trace page lists approvals (tin.approve events) and robot refusals; none = says so', async () => {
  const { tracePageHtml } = await import('../cloud/console.ts').then((m: any) => ({ tracePageHtml: m.tracePageForTest }))
  const d = { name: 'app-a' } as any
  const span = (events: any[]) => ({ spanId: '1', parentId: '', traceId: 't'.repeat(32), sname: 'execute_tool order', kind: 1, startUs: 1, durUs: 2, status: 0, err: '', op: 'execute_tool', agent: 'A', model: '', tokIn: 0, tokOut: 0, tokCacheRead: 0, tokCacheWrite: 0, tokReasoning: 0, attrs: {}, events, costNusd: null })
  const yes = tracePageHtml(d, { traceId: 't'.repeat(32), request: null, spans: [span([{ name: 'tin.approve', atUs: 1, attrs: { 'tin.approve.tool': 'order', 'tin.approve.decision': 'denied', 'tin.approve.via': 'host' } }, { name: 'robot.refusal', atUs: 2, attrs: { joint: 'elbow', reason: 'outside arm.safe' } }])] })
  assert.match(yes, /<dt>Approvals<\/dt><dd><code>order<\/code> <span class="bad">denied<\/span>/)
  assert.match(yes, /<dt>Refused<\/dt><dd><span class="bad">pose refused<\/span> <code>elbow<\/code>/)
  // who decided on a server (src/serve-approve.ts): TIN_APPROVE, or nobody
  const via = (v: string, decision: string) => tracePageHtml(d, { traceId: 't'.repeat(32), request: null, spans: [span([{ name: 'tin.approve', atUs: 1, attrs: { 'tin.approve.tool': 'order', 'tin.approve.decision': decision, 'tin.approve.via': v } }])] })
  assert.match(via('env', 'allowed'), /<code>order<\/code> allowed <span class="m">\(by TIN_APPROVE: no person was asked\)<\/span>/)
  assert.match(via('none', 'denied'), /denied<\/span> <span class="m">\(no person was asked\)<\/span>/)
  const no = tracePageHtml(d, { traceId: 't'.repeat(32), request: null, spans: [span([])] })
  assert.match(no, /<dt>Approvals<\/dt><dd><span class="m">none in this trace/)
  assert.doesNotMatch(no, /<dt>Refused/)
})
