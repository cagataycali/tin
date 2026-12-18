#!/usr/bin/env node
// Quality bar for the tin.ad console (design, accessibility, weight): serves the console locally from
// cloud/platform.ts with an in-memory store seeded like a real deployment (agent + tool + failures + tokens), then for
// every page at 375/768/1440 × the dark theme (the default) and the light one (chosen in the browser, the system set to
// the other; site/theme.mjs): axe 0 violations, no horizontal overflow, HTML weight; screenshots to
// $SCREENS (default: a temp directory). The Worker's other pages (/pkg, a package, a search with no results, a 404, a
// sign-in error, the fallback landing) get the same checks at 320/390/768/1440. Needs playwright + axe-core under $DEPS
// (default docs/node_modules).
//   node cloud/console-check.mjs            (SERVE=8790 node cloud/console-check.mjs keeps it running to look at)
import { createServer } from 'node:http'
import { mkdirSync, readFileSync } from 'node:fs'
import { join, dirname } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { tmpdir } from 'node:os'
import { handle, memoryStore, sha256 } from './platform.ts'
import { memoryObs } from './obs.ts'
import { memorySpans, normalize } from './spans.ts'
import { memoryOps } from './ops.ts'
import { consoleCss } from './console.ts'
import { pkgFixture } from './pkg-fixture.ts'
import { themed } from '../site/theme.mjs'
import { COLORS } from '../site/brand.mjs'

const here = dirname(fileURLToPath(import.meta.url))
const DEPS = process.env.DEPS ?? join(here, '../docs/node_modules')
const SCREENS = process.env.SCREENS ?? join(tmpdir(), 'tin-console-screens')
const imp = (m) => import(pathToFileURL(join(DEPS, m, JSON.parse(readFileSync(join(DEPS, m, 'package.json'), 'utf8')).main ?? 'index.js')).href)
const { chromium } = await import(pathToFileURL(join(DEPS, 'playwright/index.mjs')).href).catch(() => imp('playwright'))
const axeSrc = readFileSync(join(DEPS, 'axe-core/axe.min.js'), 'utf8')

// ---- a seeded platform --------------------------------------------------------------------------------------
const m = readFileSync(join(here, '../docs/public/m.css'), 'utf8')
const now = { t: Date.now() }
const store = memoryStore()
const obs = memoryObs()
const spans = memorySpans((n, at, i, o) => obs.addTokens(n, at, i, o))
const pending = []
let n = 0
const pkg = pkgFixture('gh:9213230', Date.now())
await pkg.seed()
const deps = {
  pkg, github: {}, // github: sign-in is configured, so its error pages render (nothing here calls GitHub)
  store, obs, spans, sealKey: 'check-platform-key-0123456789abcdef0123456789', now: () => now.t, runtime: { id: 'rt', modules: {} },
  waitUntil: (p) => pending.push(p), consoleCss: consoleCss(m),
  consoleFonts: Object.fromEntries(['recursive', 'recursive-mono'].map((f) => [f, readFileSync(join(here, `../docs/public/fonts/${f}.woff2`)).toString('base64')])),
  loader: () => ({ fetch: async (req) => {
    n++
    now.t += 40 + (n % 9) * 130
    const p = new URL(req.url).pathname
    // HEALTHY=1: every request succeeds (the home page's picture, site/console-shot.mjs)
    if (p === '/boom' && !process.env.HEALTHY) return Response.json({ error: 'boom on purpose' }, { status: 400 })
    if (n % 6 === 0 && !process.env.HEALTHY) return Response.json({ error: 'panic: Clerk used 457 tokens, its budget is 200 (set tokenBudget to allow more)' }, { status: 500 })
    return new Response('data: ok\n\n', { headers: { 'content-type': 'text/event-stream' } })
  } }),
}
deps.ops = memoryOps(store.rows, () => [...obs.ups.values()], () => [...store.usage.entries()].map(([k, v]) => ({ key: k.split('|')[0], day: k.split('|')[1], n: v })), store.reports)
const OWNER = 'tin_st_' + 'c'.repeat(43)
// a second account with nothing yet: the empty states (?as=new)
const NEWBIE = 'tin_st_' + 'e'.repeat(43)
await store.putSession(await sha256(OWNER), { owner: 'gh:9213230', login: 'cagataycali', createdAt: now.t, expiresAt: now.t + 86400_000, kind: 'web', lastSeen: now.t })
await store.putSession(await sha256(NEWBIE), { owner: 'gh:4242', login: 'newcomer', createdAt: now.t, expiresAt: now.t + 86400_000, kind: 'web', lastSeen: now.t })
await store.putSession(await sha256('tin_st_' + 'd'.repeat(43)), { owner: 'gh:9213230', login: 'cagataycali', createdAt: now.t - 3 * 86400_000, expiresAt: now.t + 86400_000, kind: 'cli' })
await store.putSession(await sha256('tin_ci_' + 'e'.repeat(43)), { owner: 'gh:9213230', login: 'cagataycali', createdAt: now.t, expiresAt: now.t + 90 * 86400_000, kind: 'ci', label: 'github-actions', scope: 'deploy', names: ['shop-agent'] })
const leb = (x) => { const o = []; do { let b = x & 0x7f; x >>>= 7; if (x) b |= 0x80; o.push(b) } while (x); return o }
const meta = { agents: [{ name: 'Clerk', description: 'Answers questions about orders.' }], types: [], tools: [] }
const body = [...leb(8), ...Buffer.from('tin.meta'), ...Buffer.from(JSON.stringify(meta))]
const WASM = Buffer.from([0, 0x61, 0x73, 0x6d, 1, 0, 0, 0, 0, ...leb(body.length), ...body]).toString('base64')
const manifest = {
  tin: 'manifest/1', name: 'shop', source: 'shop.tin', compiler: 'tin 0.1.0', files: { wasm: 'app.wasm', server: 'server.js', worker: 'worker.js', node: 'node.js' },
  server: { name: 'Shop', declared: true, port: 8080 },
  routes: [{ method: 'POST', path: '/agents/Clerk', kind: 'agent', agent: 'Clerk', stream: 'sse' }, { method: 'POST', path: '/mcp', kind: 'mcp' }, { method: 'GET', path: '/items/:id', kind: 'route' }, { method: 'GET', path: '/boom', kind: 'route' }],
  agents: [{ name: 'Clerk', description: 'Answers questions about orders.', voice: false, model: 'anthropic:claude-haiku-5-5', provider: 'anthropic', tools: ['order'], guarded: [], endpoints: { http: '/agents/Clerk', mcp: '/mcp' } }],
  capabilities: { granted: ['model', 'net.listen'], used: ['model'] }, secrets: [{ name: 'ANTHROPIC_API_KEY', for: 'anthropic', required: true }], env: [],
  needs: { listen: true, http: true, sse: true, ws: false, voice: false, mcp: true, jspi: true, fetch: true, codegen: false, node: false, tcp: false },
  limits: { maxBodyBytes: 1 << 20, requestTimeoutMs: 120000, maxConcurrent: 64, memoryPages: 1024 },
}
const api = (method, path, b) => handle(new Request(`https://api.tin.ad${path}`, { method, headers: { authorization: `Bearer ${OWNER}`, 'content-type': 'application/json' }, body: b ? JSON.stringify(b) : undefined }), deps)
await api('POST', '/v1/deployments', { name: 'shop-agent', manifest, wasm: WASM, secrets: { ANTHROPIC_API_KEY: 'x' } })
// v2 gains net.fetch, so Versions shows a caps diff (TASTE C7)
await api('PUT', '/v1/deployments/shop-agent', { manifest: { ...manifest, source: 'shop.tin', capabilities: { granted: [...manifest.capabilities.granted, 'net.fetch'], used: ['model'] } }, wasm: WASM })
await api('POST', '/v1/deployments', { name: 'docs-helper', manifest, wasm: WASM })
const traces = []
for (let i = 0; i < 70; i++) {
  now.t += 30_000
  const p = i % 5 === 4 ? '/boom' : i % 3 ? '/agents/Clerk' : '/items/7'
  const r = await handle(new Request(`https://${i % 4 ? 'shop-agent' : 'docs-helper'}.tin.ad${p}`, { method: p.startsWith('/agents') ? 'POST' : 'GET', body: p.startsWith('/agents') ? '{}' : undefined }), deps)
  await r.text()
  if (p.startsWith('/agents') && i % 4) traces.push({ t: r.headers.get('x-tin-trace'), at: now.t, failed: r.status >= 500 })
}
await Promise.all(pending.splice(0))
// one real robot run (tin run with the in-memory tracer: so101, clipped every tick, refused at 1.5 s) sent as OTLP JSON,
// so Robots and the run page are in the matrix
{
  const { MemoryExporter, SimpleProcessor, Tracer, otlpJson } = await import('../src/otel.ts')
  const { runTin } = await import('../tests/helpers.ts')
  const mem = new MemoryExporter(); const proc = new SimpleProcessor(mem); const tracer = new Tracer(proc, { attrs: { 'service.name': 'robot' } }); proc.tracer = tracer
  await runTin('robot Arm = so101\nfn main() {\n  var arm = Arm()\n  arm.safe("elbow_flex", -0.5rad, 0.5rad)\n  arm.validate((p, o) => if o.t > 1.5s { Some("too far") } else { None })\n  let r = arm.run(policy(o => Some(Pose { elbow_flex: 1rad, shoulder_pan: 0.2rad })), 3s, 50Hz)\n  print("{r.steps} {r.stoppedBy}")\n}\n',
    { telemetry: { tracer, captureContent: false, flush: () => proc.flush(), shutdown: () => proc.shutdown() } })
  await proc.flush()
  const r = await api('POST', '/v1/traces', otlpJson(mem.spans, tracer))
  if (r.status !== 200) throw new Error(`robot fixture: /v1/traces ${r.status} ${await r.text()}`)
}
const robotRun = (await (await api('GET', '/v1/robots')).json()).runs[0]
const hx = (x, l) => x.toString(16).padStart(l, '0')
let sid = 1
for (const tr of traces) {
  const st = (tr.at - 900) * 1000
  const rec = obs.rows.find((r) => r.traceId === tr.t)
  const w = (id, parent, name, s, d, a, c = 0, msg = '') => ({ t: tr.t, s: hx(id, 16), p: parent, n: name, k: name.startsWith('POST') ? 2 : 1, st: s, d, c, m: msg, a, e: c === 2 ? [{ n: 'exception', t: s + d, a: { 'exception.message': msg } }] : [] })
  const a = sid++, b = sid++, c = sid++, d = sid++, e = sid++
  const chat = (id, s, i2, o) => w(id, hx(b, 16), 'chat claude-haiku-5-5', s, 280_000, { 'gen_ai.operation.name': 'chat', 'gen_ai.agent.name': 'Clerk', 'gen_ai.request.model': 'claude-haiku-5-5', 'gen_ai.usage.input_tokens': i2, 'gen_ai.usage.output_tokens': o, 'gen_ai.usage.cache_read.input_tokens': 256, 'gen_ai.response.finish_reasons': ['end_turn'] })
  const batch = [
    w(a, rec.rid, 'POST /agents/Clerk', st, 880_000, { 'http.request.method': 'POST', 'http.route': '/agents/Clerk', 'http.response.status_code': tr.failed ? 500 : 200 }, tr.failed ? 2 : 0, tr.failed ? '500' : ''),
    w(b, hx(a, 16), 'invoke_agent Clerk', st + 2000, 870_000, { 'gen_ai.operation.name': 'invoke_agent', 'gen_ai.agent.name': 'Clerk', 'gen_ai.request.model': 'claude-haiku-5-5' }, tr.failed ? 2 : 0, tr.failed ? 'Clerk used 457 tokens, its budget is 200 (set tokenBudget to allow more)' : ''),
    chat(c, st + 3000, 412, 45),
    w(d, hx(b, 16), 'execute_tool order', st + 290_000, 12_000, { 'gen_ai.operation.name': 'execute_tool', 'gen_ai.agent.name': 'Clerk', 'gen_ai.tool.name': 'order', ...(sid % 3 ? {} : { 'error.type': 'tool_error' }) }),
    chat(e, st + 310_000, 520, 38),
  ]
  // order is a guarded tool: the runtime records the person's answer as a tin.approve event (src/runtime.ts)
  batch[3].e = [{ n: 'tin.approve', t: st + 291_000, a: { 'tin.approve.tool': 'order', 'tin.approve.decision': sid % 5 ? 'allowed' : 'denied', 'tin.approve.via': 'host' } }]
  await spans.write(rec.name, normalize(rec.name, batch), now.t)
}
for (let i = 0; i < 40; i++) await store.appendLog('shop-agent', `${new Date(now.t - i * 60_000).toISOString()} agent Clerk: looked up order ${i}`, 1000, { level: i % 9 ? 'info' : 'error' })
store.reports.push({ url: 'https://docs-helper.tin.ad/', reason: 'looks like a login page', ip: '1.2.3.4', at: now.t })
const someTrace = traces.find((t) => t.failed)?.t ?? traces[0].t

// ---- serve it on localhost --------------------------------------------------------------------------------
const server = createServer(async (req, res) => {
  const chunks = []
  for await (const c of req) chunks.push(c)
  // tin.ad's own pages (/pkg, the landing at /) and the faces they preload from /docs/fonts; the rest is api.tin.ad
  const face = /^\/docs\/fonts\/(recursive|recursive-mono)\.woff2$/.exec(req.url)
  if (face) { res.writeHead(200, { 'content-type': 'font/woff2' }); return res.end(readFileSync(join(here, `../docs/public/fonts/${face[1]}.woff2`))) }
  const host = req.url === '/' || /^\/pkg(\/|\?|$)/.test(req.url) ? 'tin.ad' : 'api.tin.ad'
  const r = await handle(new Request(`https://${host}${req.url}`, { method: req.method, headers: { ...req.headers, ...(req.url.includes('signedout=1') ? {} : { cookie: `__Host-tin_session=${req.url.includes('as=new') ? NEWBIE : OWNER}` }) }, body: chunks.length ? Buffer.concat(chunks) : undefined }), deps)
  res.writeHead(r.status, Object.fromEntries(r.headers))
  res.end(Buffer.from(await r.arrayBuffer()))
}).listen(process.env.SERVE ? Number(process.env.SERVE) : 0)
const base = `http://localhost:${server.address().port}`
// SERVE=<port>: keep the seeded console running for a person to look at (signed in as the fixture owner; ?signedout=1 = no cookie)
if (process.env.SERVE) { console.log(`console fixture on ${base}/console (signed in) and ${base}/console?signedout=1 — Ctrl-C to stop`); await new Promise(() => {}) }

const pages = ['/console?signedout=1', '/console?as=new', '/console/packages?as=new', '/console', '/console/d/shop-agent', '/console/d/shop-agent?tab=requests&status=5xx', '/console/d/shop-agent?tab=traces', `/console/d/shop-agent/t/${someTrace}`,
  '/console/d/shop-agent?tab=metrics', '/console/d/shop-agent?tab=metrics&range=1h', '/console/d/shop-agent?tab=logs', '/console/d/shop-agent?tab=agents', '/console/d/shop-agent?tab=versions', '/console/d/shop-agent?tab=settings', '/console/account', '/console/packages', '/console/robots', '/console/robots?as=new', `/console/robots/local/${robotRun.traceId}/${robotRun.spanId}`, '/console/ops'] // ?signedout=1 = no session cookie
// the Worker's other pages: a 404 and a sign-in error answer 404 and 400 on purpose
const site = ['/pkg', '/pkg/@tin/web', '/pkg?q=zebra', '/pkg/@tin/nope', '/auth/github/callback?error=access_denied&error_description=The+user+has+denied+your+application+access.', '/']
mkdirSync(SCREENS, { recursive: true })
const browser = await chromium.launch()
const fails = []
const weights = []
for (const p of [...pages, ...site]) {
  const got = await fetch(base + p)
  const html = await got.text()
  weights.push(`${p} ${(html.length / 1024).toFixed(1)} KB`)
  if (html.length > 50 * 1024) fails.push(`${p}: ${html.length} bytes > 50 KB`)
  for (const width of site.includes(p) ? [320, 390, 768, 1440] : [375, 768, 1440]) for (const scheme of ['light', 'dark']) {
    const ctx = await themed(browser, { viewport: { width, height: 900 } }, scheme)
    const page = await ctx.newPage()
    const errs = []
    page.on('console', (msg) => { if (msg.type() === 'error' && !(got.status >= 400 && msg.text().startsWith(`Failed to load resource: the server responded with a status of ${got.status}`))) errs.push(msg.text()) })
    await page.goto(base + p)
    // CSP forbids injected scripts on the page itself; run axe from an isolated world
    const v = await page.evaluate(`(async () => { ${axeSrc}; return (await axe.run(document, { resultTypes: ['violations'] })).violations.map((x) => x.id + ': ' + x.nodes.map((n) => n.target.join(' ')).slice(0, 3).join(', ')) })()`).catch((e) => [`axe did not run: ${e.message.split('\n')[0]}`])
    for (const x of v) fails.push(`${p} ${width} ${scheme}: axe ${x}`)
    const over = await page.evaluate(() => document.documentElement.scrollWidth - document.documentElement.clientWidth)
    if (over > 0) {
      const who = await page.evaluate(() => { const W = document.documentElement.clientWidth; return [...document.querySelectorAll('body *')].filter((e) => e.getBoundingClientRect().right > W + 1 && ![...e.children].some((c) => c.getBoundingClientRect().right > W + 1)).slice(0, 3).map((e) => `${e.tagName.toLowerCase()}.${e.className}:${(e.textContent ?? '').slice(0, 30)}`) })
      fails.push(`${p} ${width} ${scheme}: ${over}px horizontal overflow (${who.join(' | ')})`)
    }
    // the narrow menu is checked open: it holds the account and the sign-in button
    if (await page.$('.site-nav .menu summary') && await page.isVisible('.site-nav .menu summary')) {
      await page.click('.site-nav .menu summary')
      const m = await page.evaluate(`(async () => { ${axeSrc}; return (await axe.run(document.querySelector('.site-nav .menu'), { resultTypes: ['violations'] })).violations.map((x) => x.id + ': ' + x.nodes.map((n) => n.target.join(' ')).slice(0, 3).join(', ')) })()`).catch((e) => [`axe did not run: ${e.message.split('\n')[0]}`])
      for (const x of m) fails.push(`${p} ${width} ${scheme}: open menu: axe ${x}`)
      const faint = await page.$$eval('.site-nav .own :is(.go, button)', (es) => es.filter((e) => e.offsetParent && getComputedStyle(e).color === getComputedStyle(e).backgroundColor).map((e) => e.textContent))
      for (const x of faint) fails.push(`${p} ${width} ${scheme}: open menu: ${x} has the colour of its background`)
      await page.click('.site-nav .menu summary')
    }
    for (const e of errs) fails.push(`${p} ${width} ${scheme}: console error ${e}`)
    const shot = site.includes(p) ? (p === '/' ? 'landing' : p.startsWith('/auth/') ? 'signin' : p.replace(/[^a-z0-9]+/gi, '-').replace(/^-|-$/g, '')) : p.replace(/\/t\/[0-9a-f]{32}/, '/trace').replace(/\/robots\/local\/.*/, '/robots/run').replace(/^\/console\/?/, '').replace(/[^a-z0-9]+/gi, '-').replace(/^-|-$/g, '') || 'overview'
    if (width !== 768 && width !== 320) await page.screenshot({ path: join(SCREENS, `${shot}-${width}-${scheme}.png`), fullPage: true })
    await ctx.close()
  }
}
// the theme: dark on a light system until the reader picks light; the footer's switch by keyboard, remembered
{
  const rgb = (hex) => `rgb(${[1, 3, 5].map((i) => parseInt(hex.slice(i, i + 2), 16)).join(', ')})`
  const ctx = await browser.newContext({ viewport: { width: 1440, height: 900 }, colorScheme: 'light' })
  const page = await ctx.newPage()
  const ground = () => page.evaluate(() => getComputedStyle(document.body).backgroundColor)
  for (const p of ['/console', '/pkg', '/auth/github/callback?error=access_denied']) {
    await page.goto(base + p)
    if (await ground() !== rgb(COLORS.dark.ground)) fails.push(`${p}: a light system got ${await ground()}, not the dark default`)
    await page.focus('.site-foot .theme'); await page.keyboard.press('Enter')
    await page.reload()
    if (await ground() !== rgb(COLORS.light.ground)) fails.push(`${p}: the switch's light was not kept`)
    await page.focus('.site-foot .theme'); await page.keyboard.press('Space')
    if (await ground() !== rgb(COLORS.dark.ground)) fails.push(`${p}: the switch did not go back to dark`)
  }
  await ctx.close()
}
await browser.close()
server.close()
console.log(weights.join('\n'))
console.log(fails.length ? `FAIL\n${fails.join('\n')}` : `PASS: ${pages.length} console pages × 6 views and ${site.length} other pages × 8 views: axe 0, no overflow, no console errors, all < 50 KB; screenshots in ${SCREENS}`)
process.exit(fails.length ? 1 : 0)
