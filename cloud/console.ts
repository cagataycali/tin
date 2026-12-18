// tin.ad console: the signed-in side at https://api.tin.ad/console, plus the JSON it is built from
// under /v1 (bearer session, for the CLI). Server-rendered HTML, no inline script or style (CSP below), the tin.ad/docs
// design tokens (docs/public/m.css via cloud/build.mjs), dark unless the reader chose light: /console/theme.js
// (site/theme.mjs) runs in every page's head, the sign-in pages' too, and keeps api.tin.ad's own choice. Every deployment route checks owner == session owner; a
// deployment you do not own is the same 404 as one that does not exist.

import { COOKIE, errorText, fail, json, sessionOf, agentsOf, urlOf, authorize, ownedBy, DEFAULT_LIMITS, changeSecrets, rollback, removeDeployment, unseal, sha256, API_HOST, ZONE, type Deps, type Deployment, type LogEntry, type LogQuery } from './platform.ts'
import { registrationPath, WELL_KNOWN_PATH } from '../src/eip8004.ts'
import type { SpanRow, TraceSummary, SpanStats } from './spans.ts'
import { OPERATOR } from './ops.ts'
import { header as siteHeader, footer as siteFooter } from '../site/chrome.mjs'
import { mark } from '../site/brand.mjs'
import { canny } from '../site/canny.mjs'
import { THEME_JS, themeHead } from '../site/theme.mjs'
import { ingestRows, localName, runDetail, runPage, robotsPage, runSummary, LOCAL, MAX_OTLP_BYTES, ROBOTS_CSS } from './robots.ts'
import { latestOf } from './pkg.ts'
import { capNames } from '../src/caps.ts'
import { PRICES_DATE, PRICES_SOURCE, fmtUsd as fmtUsdRaw, priceOf } from './prices.ts'
/** for HTML: "<$0.0001" must be escaped */
const fmtUsd = (n: number) => esc(fmtUsdRaw(n))
import { bearerSession, cookie, newCiToken, SESSION_RE, SESSION_TTL_MS, type Session } from './auth.ts'
import { hourOf, minuteOf, histPercentile, type Rollup, type RequestRecord, type RequestQuery } from './obs.ts'

export const CONSOLE_CSP = "default-src 'none'; script-src 'self'; style-src 'self'; font-src 'self'; img-src 'self' data:; connect-src 'self'; form-action 'self'; base-uri 'none'; frame-ancestors 'none'"
const DAY = 86400_000

const esc = (s: string) => String(s).replace(/[&<>"']/g, (c) => `&#${c.charCodeAt(0)};`)

/** The console's own stylesheet, after the shared tokens (docs/public/m.css :root blocks). */
export const CONSOLE_CSS = `/* console rules after docs/public/m.css; docs/DESIGN-LANGUAGE.md, "Components: console and packages" */
.cw{max-width:var(--wide);margin:0 auto;padding:0 32px}
main{padding:0 0 64px}
main h1{font-size:var(--s4);margin:32px 0 16px;overflow-wrap:anywhere}
main h2{position:relative;font-size:var(--s3);margin:48px 0 16px;padding-top:24px}main h2::before,main h2::after{content:"";position:absolute;top:-4px;left:12px;right:0;height:8px;background:var(--ink-line);mask:var(--track)}main h2::after{top:-8px;left:0;width:16px;height:16px;border:var(--edge);border-radius:50%;background:var(--dot,var(--ink-line));mask:none}.cw:has([href$=robots][aria-current]) h2{--dot:var(--sun)}.cw:has([href$=agents][aria-current]) h2{--dot:var(--sky)}
.site-nav .who{margin-left:auto;display:flex;gap:12px;align-items:center}.site-nav form{margin:0}.site-nav .me{color:var(--mute)}.own{display:none}
nav.cn{display:flex;flex-wrap:wrap;gap:4px;padding:12px 0 8px;font-size:var(--s1)}
nav.cn a{display:inline-flex;align-items:center;min-height:40px;padding:0 12px;border:2px solid transparent;border-radius:999px;color:var(--mute);text-decoration:none}nav.cn a[aria-current=page]{color:var(--fg);font-weight:800;border-color:var(--ink-line)}
:where(form.f,form.s) button:not(.go),form.i .ob,.live,.site-nav :is(.who,.own) :is(button,.go){font-size:var(--s1);font-weight:700;display:inline-flex;align-items:center;justify-content:center;min-height:40px;padding:0 16px;border:var(--edge);border-radius:999px;background:var(--panel);color:var(--fg);text-decoration:none;box-shadow:none}
:where(form.f,form.s) button:not(.go):hover,form.i .ob:hover{box-shadow:var(--lift-s)}.site-nav :is(.who,.own) button[type]{border-color:var(--rule)}.site-nav :is(.who,.own) button[type]:hover{border-color:var(--ink-line)}
.site-nav :is(.who,.own) .go{background:var(--fg);border-color:var(--fg);color:var(--bg)}
.hero,.empty,dl.kv{background:var(--panel);border:var(--edge);border-radius:var(--r);box-shadow:var(--lift)}
.hero{position:relative;max-width:32rem;margin:64px auto;padding:32px}.hero::before,.hero::after{content:"";position:absolute;top:12px;left:12px;width:12px;height:12px;border:var(--edge);border-radius:50%;background:var(--tin)}.hero::after{left:auto;right:12px}.hero h1{margin:16px 0}.hero>:last-child{margin:0}.tile{display:inline-flex;padding:8px;border:var(--edge);border-radius:var(--r);background:var(--sun);color:var(--on-fill)}
.empty{display:flex;flex-wrap:wrap;align-items:center;gap:16px 32px;padding:24px}.empty>div{flex:1 1 16rem;min-width:0}.empty :last-child{margin-bottom:0}
main :not(pre)>code.cmd{white-space:nowrap;overflow-wrap:normal}
th,td{padding:12px;overflow-wrap:normal}th{color:var(--mute)}td.n,th.n{text-align:right;font-variant-numeric:tabular-nums;white-space:nowrap}
td .m{display:block}td.e{max-width:20em;overflow-wrap:anywhere}td a{font-weight:600}
dl.kv{display:grid;grid-template-columns:max-content 1fr;align-items:baseline;gap:8px 24px;font-size:var(--s1);margin:0 0 24px;padding:16px 20px}dl.kv dt{color:var(--mute)}dl.kv dd{margin:0;overflow-wrap:anywhere}
dl.ov{grid-template-columns:9em 1fr;gap:12px 24px}dl.ov .d,table.vr .d,table.pk .d{display:block;margin-top:4px}table.pk code,table.vr code{overflow-wrap:normal;white-space:nowrap}
td dl.kv{margin:8px 0 0;padding:0;border:0;box-shadow:none;background:none}
td .truth{line-height:1.2}.truth[data-s=live]{color:var(--ok)}.truth[data-s=taken-down]{color:var(--acc)}
svg.sp{display:block;width:96px;height:24px}svg.sp polyline{fill:none;stroke:var(--flux);stroke-width:1.5}svg.sp rect{fill:var(--fg)}
.bad{color:var(--acc)}.nw{white-space:nowrap}
p.sub{display:flex;flex-wrap:wrap;gap:4px 12px;align-items:center;color:var(--mute);font-size:var(--s1);margin:-8px 0 0}
.tabs{display:flex;flex-wrap:wrap;gap:4px 24px;margin:24px 0;font-size:var(--s1);border-bottom:1px solid var(--rule)}
.tabs a{position:relative;padding:4px 0 12px;color:var(--mute);text-decoration:none}.tabs [aria-current]{color:var(--fg);font-weight:800}:is(.tabs,nav.cn) a:hover{color:var(--flux)}.tabs [aria-current]::after{content:"";position:absolute;inset:auto 0 0;height:8px;background:var(--ink-line);mask:var(--track)}
table.wf td{padding-top:8px;padding-bottom:8px}table.wf td.nm{white-space:nowrap}
.d1{padding-left:24px}.d2{padding-left:40px}.d3{padding-left:56px}.d4{padding-left:72px}.d5{padding-left:88px}.d6{padding-left:104px}.d7{padding-left:120px}.d8{padding-left:136px}
table.wf td.d1{padding-left:28px}table.wf td.d2{padding-left:44px}table.wf td.d3{padding-left:60px}
.chart{margin:0 0 16px;padding:12px 16px;background:var(--panel);border:var(--edge);border-radius:var(--r)}.ticks{display:flex;justify-content:space-between}.k::before{content:"";display:inline-block;width:10px;height:10px;margin-right:4px;background:var(--fg)}.k.c::before{background:var(--flux)}.k.r::before{opacity:.2}
svg.ch{display:block;width:100%;height:64px;margin:4px 0}svg.ch rect{fill:var(--mute)}svg.ch rect.x{fill:var(--fg)}svg.ch rect.pt{fill:var(--flux)}svg.ch polyline{fill:none;stroke:var(--flux);stroke-width:1.5;vector-effect:non-scaling-stroke}svg.ch line.ax{stroke:var(--rule);stroke-width:1;vector-effect:non-scaling-stroke}
svg.bar{display:block;width:100%;min-width:160px;height:8px}svg.bar rect{fill:var(--mute)}svg.bar rect.x{fill:var(--fg)}
details{font-size:var(--s1)}summary{cursor:pointer}
form.f,form.s{display:flex;flex-wrap:wrap;gap:12px 16px;align-items:end;font-size:var(--s1);margin:0 0 16px}form:is(.f,.s) label{display:flex;flex-direction:column;gap:4px;color:var(--mute)}
input,select{font-size:var(--s1);color:var(--fg);background:var(--panel);border:2px solid var(--mute);border-radius:var(--r);padding:0 12px;height:40px;max-width:100%}form.s input.wide{min-width:min(20em,100%)}
.live[aria-pressed=true]{border-color:var(--flux);color:var(--flux)}
td.lg{font-family:var(--mono);white-space:pre-wrap;overflow-wrap:anywhere}tr.error td.lv{color:var(--acc)}
form.i{display:inline;margin:0}form.i button{white-space:nowrap;font-size:var(--s1);text-decoration:underline;text-decoration-color:var(--mute);text-underline-offset:.2em}
/* tomato: what takes something away; a typed confirmation is the yes it waits for */
form button.x{color:var(--acc)}form.s .x{border-color:currentColor}form.s .p{color:var(--on-heat);background:var(--heat);border-color:var(--ink-line)}
p.ok,p.err{padding:16px;border:var(--edge);border-radius:var(--r);background:var(--panel)}p.ok{color:var(--ok);border-color:currentColor}p.err{box-shadow:inset 0 var(--line) 0 var(--heat)}
@media (max-width:48rem){dl.ov{grid-template-columns:1fr;gap:2px}dl.ov dd{margin-bottom:12px}
table.rq thead{display:none}table.rq,table.rq tbody{display:block}table.rq tr{display:grid;grid-template-columns:auto auto auto 1fr;grid-template-areas:"t s d tr" "r r r r";column-gap:16px;row-gap:4px;border-bottom:1px solid var(--rule);padding:12px}table.rq tr:last-child{border-bottom:0}table.rq td{border:0;padding:0}table.rq .c-t{grid-area:t}table.rq .c-s{grid-area:s}table.rq .c-d{grid-area:d}table.rq .c-d .m{display:inline;margin-left:4px}table.rq .c-tr{grid-area:tr;justify-self:end}table.rq .c-r{grid-area:r;min-width:0}table.rq .c-r code{overflow-wrap:normal;word-break:normal}table.rq .c-r .m{white-space:nowrap;overflow:hidden;text-overflow:ellipsis}.hide-s{display:none}th,td{padding-left:6px;padding-right:6px;font-size:.8125rem}th:first-child,td:first-child{padding-left:12px}code{overflow-wrap:anywhere}table.vr .nw,table.vr td{white-space:normal}svg.bar{min-width:48px}}
@media (max-width:860px){.site-nav .who{display:none}.site-nav .own{display:grid;gap:8px;padding:8px 12px 4px;border-top:1px solid var(--rule)}.site-nav .menu nav .go{color:var(--bg)}}
@media (max-width:480px){.cw{padding:0 16px}.site-nav>.in>nav a:not([aria-current]){display:none}dl.kv{padding:12px 16px}.truth{white-space:normal}}
@media (max-width:360px){.cw{padding:0 8px}th,td,th.n,td.n,.nw{padding-left:4px;padding-right:4px;white-space:normal;font-size:.75rem}td{overflow-wrap:anywhere}td.n{overflow-wrap:normal;white-space:nowrap}table.vr code,td form.i button{white-space:normal}svg.bar,svg.sp{min-width:0;width:100%}dl.ov,dl.kv{grid-template-columns:1fr}form.s input.wide{min-width:0}}
`

export function consoleCss(tokens: string): string {
  // the console is on api.tin.ad: it serves the two faces itself (FONT_PATH) instead of reaching across origins
  return `${tokens.replaceAll('/docs/fonts/', '/console/f/')}\n${CONSOLE_CSS}${ROBOTS_CSS}`
}
/** The theme script (site/theme.mjs) as this origin serves it: the console and the sign-in pages load it from here. */
export const THEME_PATH = '/console/theme.js'
/** The theme script as a response, for every path the Worker serves it at (/console/theme.js, /pkg/theme.js). */
export const themeScript = (): Response => new Response(THEME_JS, { headers: { 'content-type': 'text/javascript; charset=utf-8', 'cache-control': 'public, max-age=300', 'x-content-type-options': 'nosniff' } })
/** The design system's web fonts as the console serves them: Deps.consoleFonts holds them as base64 (cloud/build.mjs). */
const FONT_PATH = /^\/console\/f\/(recursive|recursive-mono)\.woff2$/

/** The signed-in owner of this request: the session cookie (pages) or a bearer session (JSON). */
async function who(req: Request, deps: Deps, now: number, mode: 'cookie' | 'bearer'): Promise<Session | null> {
  // the cookie only ever carries a browser session (tin_st_), never a CI token
  const t = mode === 'cookie' ? cookie(req, COOKIE) : bearerSession(req)
  if (mode === 'cookie' && !(t && SESSION_RE.test(t))) return null
  return sessionOf(t, deps, now)
}

const HEADERS = { 'content-type': 'text/html; charset=utf-8', 'content-security-policy': CONSOLE_CSP, 'x-content-type-options': 'nosniff', 'cache-control': 'no-store, no-transform', 'referrer-policy': 'same-origin', 'x-frame-options': 'DENY' }
/** The tin.ad top line (same logotype, links and order as /docs and /pkg — one product), the page, the one muted footer line. */
export function shell(title: string, body: string, o: { me?: string; section?: string } = {}): string {
  const site = `https://${ZONE}`
  const me = o.me === undefined
    ? '<a class="go" href="/auth/github">Sign in</a>'
    : `<span class="me">@${esc(o.me)}</span><form method="post" action="/auth/logout"><button type="submit">Sign out</button></form>`
  // the shared chrome (site/chrome.mjs, same doors and footer as tin.ad, /docs and /pkg); the console adds who is signed in
  // wide: at the right of the top line. Narrow: inside the menu, which sits at the far right (CONSOLE_CSS)
  const top = siteHeader({ current: 'console', origin: site })
    .replace(/<\/nav><\/details>/, () => `<div class="own">${me}</div></nav></details>`)
    .replace(/<\/div><\/header>$/, () => `<div class="who">${me}</div></div></header>`)
  return `<!doctype html><html lang="en"><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1">${themeHead(THEME_PATH)}
<title>${esc(title)} · tin.ad console</title><meta name="description" content="The tin.ad console: requests, traces, logs, costs and robot runs of the Tin apps you deployed."><meta name="robots" content="noindex"><link rel="preload" href="/console/f/recursive.woff2" as="font" type="font/woff2" crossorigin><link rel="preload" href="/console/f/recursive-mono.woff2" as="font" type="font/woff2" crossorigin><link rel="stylesheet" href="/console/c.css">
<a class="skip" href="#main">Skip to content</a>
${top}
<div class="cw">${o.section ?? ''}<main id="main">${body.replace(/<code>tin (?=[^<]{0,40}<\/code>)/g, '<code class="cmd">tin ')}</main></div>
${siteFooter({ origin: site })}</html>`
}

function html(title: string, s: Session, body: string, cur = '', status = 200): Response {
  const a = (href: string, label: string, key: string) => `<a href="${href}"${cur === key ? ' aria-current="page"' : ''}>${label}</a>`
  const section = `<nav class="cn" aria-label="Console">${a('/console', 'Deployments', 'overview')}${a('/console/robots', 'Robots', 'robots')}${a('/console/packages', 'Packages', 'packages')}${a('/console/account', 'Account', 'account')}${s.owner === OPERATOR ? a('/console/ops', 'Operator', 'ops') : ''}</nav>`
  return new Response(shell(title, body, { me: s.login, section }), { status, headers: HEADERS })
}

/** A truth label next to a claim: how the number was made. The shared names: .truth[data-s=works|partial|planned|
 *  sampled|estimate], plus console-only example / not-recorded / measured. Always text, never colour alone (TASTE r2). */
export function truth(s: 'kept' | 'measured' | 'estimate' | 'sampled' | 'example' | 'not-recorded' | 'works' | 'partial' | 'planned' | 'live' | 'expired' | 'taken-down', text: string): string {
  return `<span class="truth" data-s="${s}">${esc(text)}</span>`
}
/** A deployment's state as a status sticker: live (green), expired (muted), taken down (tomato: tin.ad refused it). */
const stateOf = (st: string) => truth(st.replace(' ', '-') as 'live', st)

function signedOut(status = 200): Response {
  // a friendly plate with the mark on its sun tile; signing in is not an approval, so nothing here is tomato but the can
  const body = `<div class="hero"><span class="tile">${mark(40)}</span><h1>Console</h1>
<p>Requests, traces, logs and costs of what you deployed.</p>
<p><a class="go" href="/auth/github">Sign in with GitHub</a></p>
<p class="m">or <code>tin login</code></p></div>`
  return new Response(shell('Sign in', body), { status, headers: HEADERS })
}

// ---- data ---------------------------------------------------------------------------------------------------

export interface DeploymentSummary {
  name: string
  url: string
  status: 'live' | 'expired' | 'taken down'
  version: number
  createdAt: string
  expiresAt: string | null
  agents: string[]
  requests24h: number
  errors24h: number
  errorRate: number | null
  p50: number | null
  p95: number | null
  tokens24h: { input: number; output: number }
  lastError: { at: string; status: number; path: string; error: string; traceId: string } | null
  /** 24 hourly buckets, oldest first: [requests, errors] */
  hourly: [number, number][]
}

export async function overview(deps: Deps, s: Session, now: number): Promise<DeploymentSummary[]> {
  const ds = await ownedBy(deps, s)
  const names = ds.map((d) => d.name)
  const since = now - DAY
  const first = hourOf(now) - 23 * 3600_000
  // in parallel: D1 answers each query in its own round trip
  const [ups, lastErr, pct] = await Promise.all([
    deps.obs ? deps.obs.rollups(names, 'h', first) : Promise.resolve([] as Rollup[]),
    deps.obs ? deps.obs.lastErrors(names) : Promise.resolve({} as Record<string, RequestRecord>),
    deps.obs ? Promise.all(ds.map((d) => deps.obs!.percentiles(d.name, since))) : Promise.resolve(ds.map(() => ({ n: 0, err: 0, p50: null, p95: null, p99: null }))),
  ])
  return ds.map((d, i) => {
    const mine = ups.filter((u) => u.name === d.name)
    const hourly: [number, number][] = Array.from({ length: 24 }, (_, k) => {
      const u = mine.find((x) => x.bucket === first + k * 3600_000)
      return [u?.n ?? 0, u?.err ?? 0]
    })
    // the last 24 h exactly, from the request rows (the sparkline uses the hourly rollups)
    const req = pct[i].n
    const err = pct[i].err
    const le = lastErr[d.name]
    return {
      name: d.name, url: urlOf(d.name), status: d.killed ? 'taken down' : d.expiresAt !== null && d.expiresAt <= now ? 'expired' : 'live', version: d.version,
      createdAt: new Date(d.createdAt).toISOString(), expiresAt: d.expiresAt === null ? null : new Date(d.expiresAt).toISOString(),
      agents: agentsOf(d.manifest).map((a) => a.name),
      requests24h: req, errors24h: err, errorRate: req ? err / req : null, p50: pct[i].p50, p95: pct[i].p95,
      tokens24h: { input: mine.reduce((a, u) => a + u.tokIn, 0), output: mine.reduce((a, u) => a + u.tokOut, 0) },
      lastError: le ? { at: new Date(le.at).toISOString(), status: le.status, path: le.path, error: le.err, traceId: le.traceId } : null,
      hourly,
    }
  })
}

// ---- formatting ---------------------------------------------------------------------------------------------

export const fmtInt = (n: number) => n.toLocaleString('en-US')
export function fmtMs(ms: number | null): string {
  if (ms === null) return '—'
  return ms < 1000 ? `${Math.round(ms)} ms` : `${(ms / 1000).toFixed(ms < 10_000 ? 2 : 1)} s`
}
export function fmtAgo(iso: string, now: number): string {
  const s = Math.round((now - Date.parse(iso)) / 1000)
  if (s < 60) return `${Math.max(s, 0)} s ago`
  if (s < 3600) return `${Math.round(s / 60)} min ago`
  if (s < DAY / 1000) return `${Math.round(s / 3600)} h ago`
  return `${Math.round(s / 86400)} d ago`
}
const utc = (iso: string) => `<time datetime="${iso}">${iso.slice(11, 19)}<span class="hide-s"> UTC</span></time>`
const fmtTok = (n: number) => (n >= 1e6 ? `${(n / 1e6).toFixed(1)}M` : n >= 1e4 ? `${Math.round(n / 1e3)}k` : fmtInt(n))

/** 24 hourly buckets as a 96×24 SVG: requests as a line, errors as marks along the bottom. */
export function sparkline(hourly: [number, number][], label: string): string {
  const max = Math.max(1, ...hourly.map((h) => h[0]))
  const step = 96 / Math.max(1, hourly.length - 1)
  const pts = hourly.map((h, i) => `${(i * step).toFixed(1)},${(22 - (h[0] / max) * 20).toFixed(1)}`).join(' ')
  const errs = hourly.map((h, i) => (h[1] ? `<rect x="${Math.max(0, i * step - 1).toFixed(1)}" y="22" width="2" height="2"/>` : '')).join('')
  return `<svg class="sp" viewBox="0 0 96 24" role="img" aria-label="${esc(label)}"><polyline points="${pts}"/>${errs}</svg>`
}

function overviewPage(s: Session, rows: DeploymentSummary[], now: number): string {
  // nothing deployed: Canny asleep (the empty state may wink; the commands are the real ones)
  if (!rows.length) return `<h1>Deployments</h1>
<div class="empty">${canny('sleep')}<div><p><strong>Nothing running yet.</strong> Wind one up:</p>
<pre tabindex="0"><code>tin login
tin deploy app.tin</code></pre>
<p><a href="https://${ZONE}/docs/ref/cloud/">How to deploy</a></p></div></div>`
  const tr = rows.map((r) => {
    // narrow screens drop the host (the name plus .tin.ad; the deployment page links it), so a row stays two lines
    const sub = [`v${r.version}`, r.status === 'taken down' ? 'taken down by tin.ad' : r.status === 'live' && r.expiresAt ? `expires ${fmtAgo(r.expiresAt, now).replace(' ago', '')}` : ''].filter(Boolean).join(' · ')
    const total = r.tokens24h.input + r.tokens24h.output
    const label = `${r.name}: ${fmtInt(r.requests24h)} requests and ${fmtInt(r.errors24h)} errors in the last 24 hours`
    return `<tr><td><a href="/console/d/${esc(r.name)}">${esc(r.name)}</a> ${stateOf(r.status)}<span class="m"><span class="hide-s">${esc(r.name)}.${ZONE} · </span>${esc(sub)}</span></td>
<td class="n">${fmtInt(r.requests24h)}</td><td class="n${r.errors24h ? ' bad' : ''}">${r.errorRate === null ? '—' : `${(r.errorRate * 100).toFixed(r.errorRate && r.errorRate < 0.01 ? 2 : 1)}%`}</td>
<td class="n hide-s">${fmtMs(r.p50)}</td><td class="n">${fmtMs(r.p95)}</td><td class="n hide-s">${total ? fmtTok(total) : '—'}</td>
<td class="e hide-s">${r.lastError ? `<a href="/console/d/${esc(r.name)}?tab=requests&amp;status=5xx">${utc(r.lastError.at)}</a> <span class="m">${r.lastError.status} ${esc(r.lastError.path)}${r.lastError.error ? ` · ${esc(r.lastError.error.slice(0, 120))}` : ''}</span>` : '<span class="m">none</span>'}</td>
<td class="hide-s">${sparkline(r.hourly, label)}</td></tr>`
  }).join('\n')
  return `<h1>Deployments</h1>
<table><thead><tr><th scope="col">Name</th><th scope="col" class="n">Requests 24h</th><th scope="col" class="n">Errors</th><th scope="col" class="n hide-s">p50</th><th scope="col" class="n">p95</th><th scope="col" class="n hide-s">Tokens</th><th scope="col" class="hide-s">Last error</th><th scope="col" class="hide-s"><span class="m">24 h</span></th></tr></thead>
<tbody>${tr}</tbody></table>`
}

// ---- packages (the registry's rows for names this account owns or publishes in by scope) ---------------------

export interface PackageSummary {
  name: string; latest: string; description: string; versions: number; yanked: number; downloads: number; publishedAt: string
  /** caps of the latest version, and what it added / dropped vs the version before it */
  caps: string[]; added: string[]; dropped: string[]; targets: Record<string, true | string>
}

export async function packages(deps: Deps, s: Session): Promise<PackageSummary[]> {
  const st = deps.pkg?.store
  if (!st) return []
  const out: PackageSummary[] = []
  for (const n of await st.namesOf(s.owner)) {
    const rows = (await st.versions(n.name)).sort((a, b) => b.publishedAt - a.publishedAt)
    const live = rows.filter((r) => r.yankedAt === null)
    const latest = latestOf(rows)
    if (!latest) continue
    const prev = live.find((r) => r.publishedAt < latest.publishedAt)
    // versions published before the rename list net.fetch as `net`: one name, so the diff shows only real changes
    const caps = capNames(latest.caps), had = prev && capNames(prev.caps)
    out.push({
      name: n.name, latest: latest.version, description: latest.description, versions: rows.length, yanked: rows.length - live.length, downloads: n.downloads,
      publishedAt: new Date(latest.publishedAt).toISOString(), caps, targets: latest.targets,
      added: had ? caps.filter((c) => !had.includes(c)) : [], dropped: had ? had.filter((c) => !caps.includes(c)) : [],
    })
  }
  return out
}

function packagesPage(ps: PackageSummary[], registry: boolean): string {
  if (!registry) return '<h1>Packages</h1><div class="empty"><p>No package registry on this server.</p></div>'
  if (!ps.length) return `<h1>Packages</h1><div class="empty">${canny('empty')}<div><p><strong>Nothing published yet.</strong></p><pre tabindex="0"><code>tin publish</code></pre><p><a href="https://${ZONE}/pkg">Browse packages</a></p></div></div>`
  const code = (cs: string[]) => cs.map((c) => `<code>${esc(c)}</code>`).join(' ')
  const tg = (t: Record<string, true | string>) => Object.entries(t).filter(([, v]) => v === true).map(([k]) => esc(k)).join(' · ') || '<span class="m">—</span>'
  const rows = ps.map((p) => `<tr><td><a href="https://${ZONE}/pkg/${esc(p.name)}">${esc(p.name)}</a><span class="m">${esc(p.description)}</span></td>
<td class="nw">${esc(p.latest)}<span class="m">${fmtInt(p.versions)} version${p.versions === 1 ? '' : 's'}${p.yanked ? ` · ${p.yanked} yanked` : ''}</span></td>
<td>${p.caps.length ? code(p.caps) : '<span class="m">none</span>'}${p.added.length || p.dropped.length ? `<span class="m d">${[p.added.length ? `<span class="bad">adds ${code(p.added)}</span>` : '', p.dropped.length ? `drops ${code(p.dropped)}` : ''].filter(Boolean).join(' · ')} since the version before</span>` : ''}</td>
<td class="hide-s">${tg(p.targets)}</td><td class="n hide-s">${fmtInt(p.downloads)}</td><td class="hide-s nw">${p.publishedAt.slice(0, 10)}</td></tr>`).join('\n')
  return `<h1>Packages</h1>
<table class="pk"><thead><tr><th scope="col">Package</th><th scope="col">Latest</th><th scope="col">Can reach</th><th scope="col" class="hide-s">Builds on</th><th scope="col" class="n hide-s">Downloads</th><th scope="col" class="hide-s">Published</th></tr></thead>
<tbody>${rows}</tbody></table>`
}

// ---- routes -------------------------------------------------------------------------------------------------

/** Console pages and the console's JSON. Returns null for any other path. */
export async function consoleRoutes(req: Request, url: URL, path: string, deps: Deps, ip: string, now: number): Promise<Response | null> {
  const page = path === '/console' || path.startsWith('/console/')
  const dm = /^\/v1\/deployments\/([a-z0-9-]{1,63})\/(traces|requests|logs|metrics|agents)(?:\/([0-9a-f]{32}))?$/.exec(path)
  const acct = /^\/v1\/(sessions|tokens)(?:\/([A-Za-z0-9_-]{16}))?$/.exec(path)
  const rb = /^\/v1\/robots(?:\/([a-z0-9-]{1,63})\/([0-9a-f]{32})\/([0-9a-f]{16}))?$/.exec(path)
  const data = path === '/v1/overview' || path === '/v1/packages' || !!dm || !!acct || !!rb || path === '/v1/traces'
  if (!page && !data) return null
  if (path === '/v1/traces') return otlpIngest(req, deps, now)
  if (path === '/console/app.js' && req.method === 'GET') {
    return new Response(APP_JS, { headers: { 'content-type': 'text/javascript; charset=utf-8', 'cache-control': 'public, max-age=300', 'x-content-type-options': 'nosniff' } })
  }
  if (path === THEME_PATH && req.method === 'GET') return themeScript()
  const face = FONT_PATH.exec(path)
  if (face && req.method === 'GET') {
    const data = deps.consoleFonts?.[face[1]]
    if (!data) return fail(404, `no font ${face[1]} on this server`)
    return new Response(Uint8Array.from(atob(data), (c) => c.charCodeAt(0)), { headers: { 'content-type': 'font/woff2', 'cache-control': 'public, max-age=86400', 'x-content-type-options': 'nosniff' } })
  }
  if (path === '/console/c.css' && req.method === 'GET') {
    return new Response(deps.consoleCss ?? consoleCss(''), { headers: { 'content-type': 'text/css; charset=utf-8', 'cache-control': 'public, max-age=300', 'x-content-type-options': 'nosniff' } })
  }
  const post = /^\/console\/d\/([a-z0-9-]{1,63})\/settings$/.exec(path)
  if (post && req.method === 'POST') return settingsPost(req, url, post[1], deps, now)
  if (path === '/console/account' && req.method === 'POST') return accountPost(req, deps, now)
  if (path === '/console/ops' && req.method === 'POST') return opsPost(req, deps, now)
  if (acct) return accountApi(req, url, acct[1] as 'sessions' | 'tokens', acct[2], deps, now)
  if (req.method !== 'GET' && req.method !== 'HEAD') return fail(405, `${req.method} not allowed on ${path}`)
  if (dm) {
    // a session that owns it, or the deployment's own key (anonymous deployments): same rule as the rest of /v1
    const s = await who(req, deps, now, 'bearer')
    const d = await deps.store.get(dm[1])
    // no credential at all: 401. A session or key that does not open it, or no such name: the same 404
    // (one answer for both, so a name's existence is not revealed)
    const sent = !!s || /tin_dk_/.test(req.headers.get('x-tin-deploy-key') ?? req.headers.get('authorization') ?? '')
    if (!d || !(await authorize(req, d, s))) {
      return sent ? fail(404, `no deployment named ${dm[1]} that ${s ? s.login : 'this deploy key'} can see`, s ? 'tin ls shows the deployments you own' : 'use the key `tin deploy` saved in ~/.tin/cloud.json')
        : fail(401, 'this needs a tin.ad session or the deployment\'s deploy key', 'run `tin login`, or use the key `tin deploy` saved in ~/.tin/cloud.json')
    }
    if (deps.ipLimit && !(await deps.ipLimit(`console:${s?.owner ?? d.name}`))) return fail(429, 'too many console requests; slow down', 'wait a minute', { 'retry-after': '60' })
    if (dm[2] === 'requests') {
      const q = requestQuery(url, now)
      if (url.searchParams.get('follow') === '1') return tailRequests(req, deps, d, q, false)
      const rows = await requestsWithTokens(deps, d.name, q)
      // paging: pass `next` back as ?before= for the next (older) page
      const last = rows[rows.length - 1]
      return json({ requests: rows, next: rows.length >= (q.limit ?? 50) && last ? `${last.at}.${last.rid}` : null }, 200, { 'cache-control': 'no-store' })
    }
    if (dm[2] === 'metrics' || dm[2] === 'agents') {
      const range = rangeOf(url)
      const since = now - range.ms
      const stats = await (deps.spans?.stats(d.name, since) ?? emptyStats())
      if (dm[2] === 'agents') return json({ range: range.key, since: new Date(since).toISOString(), prices: { date: PRICES_DATE, source: PRICES_SOURCE, note: 'estimate at Anthropic API list prices' }, agents: stats.agents.map((a) => ({ ...a, costUsd: a.costNusd / 1e9 })), tools: stats.tools, errors: stats.errors }, 200, { 'cache-control': 'no-store' })
      const ups = await (deps.obs?.rollups([d.name], range.res, range.first(now)) ?? [])
      const pct = await (deps.obs?.percentiles(d.name, since) ?? { n: 0, err: 0, p50: null, p95: null, p99: null })
      return json({ range: range.key, since: new Date(since).toISOString(), ...metricsData(range, now, ups, pct, stats) }, 200, { 'cache-control': 'no-store' })
    }
    if (dm[2] === 'logs') {
      const q = logQuery(url)
      if (url.searchParams.get('follow') === '1') return tailLogs(req, deps, d, q, false)
      const entries = await deps.store.logEntries(d.name, q)
      // `lines` (oldest first) is what older CLIs read
      return json({ lines: entries.map((e) => e.line).reverse(), entries }, 200, { 'cache-control': 'no-store' })
    }
    if (dm[3]) {
      const t = await traceData(deps, d.name, dm[3])
      if (!t.spans.length && !t.request) return fail(404, `no trace ${dm[3]} in ${d.name}`)
      const chats = t.spans.filter((x) => x.op === 'chat' || /^chat /.test(x.sname))
      const cost = chats.some((x) => x.costNusd !== null) ? chats.reduce((a, x) => a + (x.costNusd ?? 0), 0) / 1e9 : null
      return json({ ...t, request: t.request ? { ...t.request, err: errorText(t.request.err) } : null, costUsd: cost, prices: { date: PRICES_DATE, source: PRICES_SOURCE, note: 'estimate' } }, 200, { 'cache-control': 'no-store' })
    }
    const since = Number(url.searchParams.get('since')) || now - 7 * DAY
    return json({ traces: await (deps.spans?.traces(d.name, { since, limit: Number(url.searchParams.get('limit')) || 50, errors: url.searchParams.get('errors') === '1' }) ?? []) }, 200, { 'cache-control': 'no-store' })
  }
  if (data) {
    const s = await who(req, deps, now, 'bearer')
    if (!s) return fail(401, 'the console needs a tin.ad session', 'run `tin login`')
    if (deps.ipLimit && !(await deps.ipLimit(`console:${s.owner}`))) return fail(429, 'too many console requests; slow down', 'wait a minute', { 'retry-after': '60' })
    if (path === '/v1/packages') return json({ login: s.login, packages: await packages(deps, s) }, 200, { 'cache-control': 'no-store' })
    if (rb && !rb[1]) return json({ runs: (await robotRuns(deps, s, now)).map(runSummary) }, 200, { 'cache-control': 'no-store' })
    if (rb) {
      const d = await robotRun(deps, s, rb[1], rb[2], rb[3])
      return d ? json(d, 200, { 'cache-control': 'no-store' }) : fail(404, `no robot run ${rb[2]}/${rb[3]} in ${rb[1]} that ${s.login} can see`, '`tin robots` lists them')
    }
    return json({ login: s.login, at: new Date(now).toISOString(), deployments: await overview(deps, s, now) }, 200, { 'cache-control': 'no-store' })
  }
  const s = await who(req, deps, now, 'cookie')
  if (!s) return signedOut()
  if (deps.ipLimit && !(await deps.ipLimit(`console:${s.owner}`))) return fail(429, 'too many console requests; slow down', 'wait a minute', { 'retry-after': '60' })
  if (path === '/console/ops') {
    // the operator only (by GitHub user id, server-side); anyone else gets the same 404 as any unknown page
    if (s.owner !== OPERATOR || s.kind === 'ci' || !deps.ops) return html('Not found', s, '<h1>Not found</h1><p><a href="/console">All deployments</a></p>', '', 404)
    return html('Operator', s, opsPage(await deps.ops.numbers(now), await csrfFor(deps, req), url.searchParams.get('ok'), null, now), 'ops')
  }
  if (path === '/console/account') return html('Account', s, await accountPage(deps, s, req, await csrfFor(deps, req), url.searchParams.get('ok'), null, null, now), 'account')
  if (path === '/console') return html('Deployments', s, (url.searchParams.get('deleted') === '1' ? '<p class="ok" role="status">Deployment deleted.</p>' : '') + overviewPage(s, await overview(deps, s, now), now), 'overview')
  if (path === '/console/packages') return html('Packages', s, packagesPage(await packages(deps, s), !!deps.pkg), 'packages')
  if (path === '/console/robots') return html('Robots', s, robotsPage((await robotRuns(deps, s, now)).map(runSummary)), 'robots')
  const rp = /^\/console\/robots\/([a-z0-9-]{1,63})\/([0-9a-f]{32})\/([0-9a-f]{16})$/.exec(path)
  if (rp) {
    const d = await robotRun(deps, s, rp[1], rp[2], rp[3])
    if (!d) return html('Not found', s, '<h1>Not found</h1><p>No such robot run (runs are kept 7 days). <a href="/console/robots">Robots</a></p>', 'robots', 404)
    return html(`${d.kind} run`, s, runPage(d, rp[1] === LOCAL ? null : `/console/d/${esc(rp[1])}/t/${rp[2]}`), 'robots')
  }
  const m = /^\/console\/d\/([a-z0-9-]{1,63})(?:\/t\/([0-9a-f]{32})|\/(tail))?$/.exec(path)
  if (m) {
    const d = await mine(deps, s, m[1])
    if (d && m[3]) return url.searchParams.get('kind') === 'logs' ? tailLogs(req, deps, d, logQuery(url), true) : tailRequests(req, deps, d, requestQuery(url, now), true)
    if (!d) return html('Not found', s, `<h1>Not found</h1><p>You have no deployment named ${esc(m[1])}. <a href="/console">All deployments</a></p>`, '', 404)
    if (m[2]) {
      const t = await traceData(deps, d.name, m[2])
      if (!t.spans.length && !t.request) return html('Not found', s, `<h1>Not found</h1><p>No trace ${esc(m[2])} in ${esc(d.name)} (traces are kept 7 days). <a href="/console/d/${esc(d.name)}?tab=traces">Traces</a></p>`, '', 404)
      return html(`Trace · ${d.name}`, s, header(d, 'traces', now) + tracePage(d, t))
    }
    const tab = TABS.find((x) => x[0] === url.searchParams.get('tab'))?.[0] ?? 'overview'
    let body = ''
    if (tab === 'overview') body = await overviewTab(deps, d, now)
    else if (tab === 'traces') body = tracesPage(d, await (deps.spans?.traces(d.name, { since: now - 7 * DAY, limit: 50, errors: url.searchParams.get('errors') === '1' }) ?? Promise.resolve([])), url.searchParams.get('errors') === '1', now)
    else if (tab === 'requests') { const q = requestQuery(url, now); body = requestsPage(d, q, url, await requestsWithTokens(deps, d.name, q)) }
    else if (tab === 'metrics' || tab === 'agents') {
      const range = rangeOf(url)
      const since = now - range.ms
      const [stats, ups, pct] = await Promise.all([deps.spans?.stats(d.name, since) ?? emptyStats(), deps.obs?.rollups([d.name], range.res, range.first(now)) ?? [], deps.obs?.percentiles(d.name, since) ?? { n: 0, err: 0, p50: null, p95: null, p99: null }])
      body = tab === 'metrics' ? metricsPage(d, range, now, stats, ups, pct) : agentsPage(d, range, stats)
    }
    else if (tab === 'logs') { const q = logQuery(url); body = logsPage(d, q, url, await deps.store.logEntries(d.name, q)) }
    else if (tab === 'versions') body = versionsPage(d, await csrfFor(deps, req), url.searchParams.get('ok'))
    else if (tab === 'settings') body = await settingsPage(deps, d, await csrfFor(deps, req), url.searchParams.get('ok'), null)
    else body = `<p class="m">This tab comes in the next slice.</p>`
    return html(d.name, s, header(d, tab, now) + body)
  }
  return html('Not found', s, '<h1>Not found</h1><p><a href="/console">All deployments</a></p>', '', 404)
}

// ---- robots (cloud/robots.ts) ---------------------------------------------------------------------------------

/** the span sources this session may read: its deployments, and its own machines unless a CI token is limited to names */
async function robotSources(deps: Deps, s: Session): Promise<string[]> {
  const names = (await ownedBy(deps, s)).map((d) => d.name)
  return s.kind === 'ci' && s.names ? names : [...names, localName(s.owner)]
}
async function robotRuns(deps: Deps, s: Session, now: number) {
  return deps.spans ? deps.spans.robotRuns(await robotSources(deps, s), { since: now - 7 * DAY, limit: 100 }) : []
}
async function robotRun(deps: Deps, s: Session, source: string, traceId: string, spanId: string) {
  const name = source === LOCAL ? localName(s.owner) : source
  if (!deps.spans || !(await robotSources(deps, s)).includes(name)) return null
  const spans = await deps.spans.trace(name, traceId)
  const run = spans.find((x) => x.spanId === spanId && x.sname.startsWith('robot.run '))
  return run ? runDetail(run, spans) : null
}

/** OTLP/HTTP JSON traces from the owner's own machines (tin run --console): stored as local:<owner>. */
async function otlpIngest(req: Request, deps: Deps, now: number): Promise<Response> {
  if (req.method !== 'POST') return fail(405, `${req.method} not allowed on /v1/traces`, 'POST an OTLP/HTTP JSON ExportTraceServiceRequest')
  const s = await who(req, deps, now, 'bearer')
  if (!s) return fail(401, 'sending traces needs a tin.ad session', 'run `tin login`, then `tin run --console`')
  if (s.kind === 'ci' && (s.scope !== 'deploy' || s.names)) return fail(403, `the CI token "${s.label}" cannot send traces`, 'use a read + deploy token for all deployments, or `tin login`')
  if (!/^application\/json\b/i.test(req.headers.get('content-type') ?? '')) return fail(415, 'tin.ad takes OTLP/HTTP JSON traces', 'set OTEL_EXPORTER_OTLP_PROTOCOL=http/json (`tin run --console` does)')
  if (Number(req.headers.get('content-length') ?? 0) > MAX_OTLP_BYTES) return fail(413, `a trace batch is at most ${MAX_OTLP_BYTES} bytes`, 'lower OTEL_BSP_MAX_EXPORT_BATCH_SIZE')
  if (deps.ipLimit && !(await deps.ipLimit(`otlp:${s.owner}`))) return fail(429, 'too many trace batches; slow down', 'wait a minute', { 'retry-after': '60' })
  const text = await req.text()
  if (text.length > MAX_OTLP_BYTES) return fail(413, `a trace batch is at most ${MAX_OTLP_BYTES} bytes`, 'lower OTEL_BSP_MAX_EXPORT_BATCH_SIZE')
  let body: unknown
  try { body = JSON.parse(text) } catch { return fail(400, 'the body is not JSON', 'send an OTLP/HTTP JSON ExportTraceServiceRequest') }
  const { rows, got } = ingestRows(localName(s.owner), body)
  const kept = rows.length && deps.spans ? await deps.spans.write(localName(s.owner), rows, now) : 0
  const rejected = got - kept
  // OTLP's own answer: partialSuccess says how many were not kept and why
  return json(rejected > 0 ? { partialSuccess: { rejectedSpans: String(rejected), errorMessage: kept < rows.length ? 'over the daily span cap or already stored' : 'malformed spans or more than 256 in one batch' } } : {}, 200, { 'cache-control': 'no-store' })
}

/** The deployment, only if this session owns it (else null: the caller answers 404 either way). */
export async function mine(deps: Deps, s: Session, name: string): Promise<Deployment | null> {
  const d = await deps.store.get(name)
  return d && d.owner !== 'anon' && d.owner === s.owner ? d : null
}


// ---- deployment page ----------------------------------------------------------------------------------------

const TABS: [string, string][] = [['overview', 'Overview'], ['requests', 'Requests'], ['traces', 'Traces'], ['metrics', 'Metrics'], ['logs', 'Logs'], ['agents', 'Agents'], ['versions', 'Versions'], ['settings', 'Settings']]

const statusOf = (d: Deployment, now: number) => d.killed ? 'taken down' : d.expiresAt !== null && d.expiresAt <= now ? 'expired' : 'live'

function header(d: Deployment, tab: string, now = Date.now()): string {
  const u = urlOf(d.name)
  const st = statusOf(d, now)
  return `<h1>${esc(d.name)}</h1>
<p class="sub">${stateOf(st)} v${d.version} <a href="${u}/">${esc(u.replace('https://', ''))}</a></p>
<nav class="tabs" aria-label="Deployment">${TABS.map(([k, l]) => `<a href="/console/d/${esc(d.name)}?tab=${k}"${k === tab ? ' aria-current="page"' : ''}>${l}</a>`).join('')}</nav><script src="/console/app.js" defer></script>`
}

/** What the compiler let it use, in words (the `grants [...]` of its server). */
const CAP_WORDS: Record<string, string> = { model: 'call models', code: 'run code at the model API', 'net.listen': 'answer HTTP', 'net.fetch': 'fetch URLs', 'net.connect': 'open TCP connections', output: 'print' }
const capText = (c: string) => CAP_WORDS[c.replace(/\(.*\)$/, '')] ?? ''

/** Overview: is it up, what can it do, what did it cost, what broke last — every value from this deployment's rows. */
async function overviewTab(deps: Deps, d: Deployment, now: number): Promise<string> {
  const u = urlOf(d.name)
  const none = { n: 0, err: 0, p50: null, p95: null, p99: null }
  const [p24, p7, stats, le] = await Promise.all([
    deps.obs?.percentiles(d.name, now - DAY) ?? none, deps.obs?.percentiles(d.name, now - 7 * DAY) ?? none,
    deps.spans?.stats(d.name, now - 7 * DAY) ?? emptyStats(), deps.obs ? deps.obs.lastErrors([d.name]).then((r) => r[d.name] ?? null) : null,
  ])
  const line = (p: typeof none) => p.n ? `${fmtInt(p.n)} requests · ${fmtInt(p.err)} errors (${(p.err / p.n * 100).toFixed(1)}%) · p50 ${fmtMs(p.p50)} · p95 ${fmtMs(p.p95)}` : 'no requests'
  const tokIn = stats.models.reduce((a, m) => a + m.tokIn, 0), tokOut = stats.models.reduce((a, m) => a + m.tokOut, 0)
  const cost = stats.models.reduce((a, m) => a + m.costNusd, 0) / 1e9, unpriced = stats.models.reduce((a, m) => a + m.unpriced, 0)
  const spend = tokIn + tokOut ? `${fmtTok(tokIn)} in / ${fmtTok(tokOut)} out tokens · ${fmtUsd(cost)} ${truth('estimate', `estimate, prices of ${PRICES_DATE}`)}${unpriced ? ` · ${fmtInt(unpriced)} calls on unpriced models` : ''}` : 'no model calls'
  const eps = (d.manifest.agents ?? []).map((a) => {
    const e = [a.endpoints.http ? `HTTP/SSE <code>POST ${esc(a.endpoints.http)}</code>` : '', a.endpoints.ws ? `WS <code>${esc(a.endpoints.ws)}</code>` : '', a.endpoints.mcp ? `MCP <code>${esc(a.endpoints.mcp)}</code>` : ''].filter(Boolean).join(' · ')
    const reg = agentsOf(d.manifest, d.registrations).some((x) => x.name === a.name) ? ` · <a href="${u}${registrationPath(a.name)}">EIP-8004</a>` : ''
    return `<dt>Agent ${esc(a.name)}</dt><dd>${e || 'no endpoint'}${reg}</dd>`
  }).join('')
  const routes = (d.manifest.routes ?? []).filter((r: any) => r.kind !== 'agent' && r.kind !== 'mcp').map((r: any) => `<code>${esc(r.method ?? '')} ${esc(r.path)}</code>`).join(' ')
  const granted = d.manifest.capabilities?.granted ?? []
  const caps = granted.length
    ? granted.map((c) => `<code>${esc(c)}</code>${capText(c) ? ` <span class="m">${capText(c)}</span>` : ''}`).join(' · ')
    : '<span class="m">—</span>'
  const hist = (d.history ?? []).filter((v) => v.version !== d.version).slice(0, 3).map((v) => `v${v.version} · ${new Date(v.at).toISOString().slice(0, 16).replace('T', ' ')} UTC · ${esc(v.source)}`).join('<br>')
  const last = le
    ? `${now - le.at < DAY ? utc(new Date(le.at).toISOString()) : `<time datetime="${new Date(le.at).toISOString()}">${new Date(le.at).toISOString().slice(0, 16).replace('T', ' ')} UTC</time>`} · ${le.status} <code>${esc(le.method)} ${esc(le.path)}</code>${le.err ? ` · <span class="bad">${esc(le.err.slice(0, 160))}</span>` : ''} · <a href="/console/d/${esc(d.name)}/t/${esc(le.traceId)}">trace</a>`
    : '<span class="m">none in 7 days</span>'
  return `<dl class="kv ov">
<dt>Last 24 h</dt><dd>${line(p24)}</dd>
<dt>Last 7 days</dt><dd>${line(p7)}<br>${spend}</dd>
<dt>Last error</dt><dd>${last}</dd>
<dt>Granted</dt><dd>${caps}</dd>
${eps}${routes ? `<dt>Routes</dt><dd>${routes}</dd>` : ''}
<dt>Secrets</dt><dd>${d.secretNames.length ? d.secretNames.map((n) => `<code>${esc(n)}</code>`).join(' ') + '' : '<span class="m">none · <code>tin secrets set NAME</code></span>'}</dd>
<dt>Version</dt><dd>v${d.version} · ${esc(d.manifest.source ?? '')} with ${esc(d.manifest.compiler ?? '')} · ${new Date(d.updatedAt).toISOString().slice(0, 16).replace('T', ' ')} UTC${hist ? `<span class="m d">before: ${hist}</span>` : ''}</dd>
<dt>Runs on</dt><dd>tin.ad (Cloudflare Workers) · <a href="${u}${WELL_KNOWN_PATH}">agent registrations</a> · ${d.expiresAt === null ? 'kept' : `expires ${new Date(d.expiresAt).toISOString().slice(0, 16).replace('T', ' ')} UTC`}</dd>
</dl>`
}

export interface TraceData { traceId: string; request: RequestRecord | null; spans: SpanRow[] }

async function traceData(deps: Deps, name: string, traceId: string): Promise<TraceData> {
  const [reqs, spans] = await Promise.all([deps.obs?.requests(name, { traceId, limit: 1 }) ?? [], deps.spans?.trace(name, traceId) ?? []])
  return { traceId, request: reqs[0] ?? null, spans }
}

function tracesPage(d: Deployment, ts: TraceSummary[], errorsOnly: boolean, now: number): string {
  const filter = `<p class="m">${errorsOnly ? `<a href="/console/d/${esc(d.name)}?tab=traces">All traces</a> · Only with errors` : `All traces · <a href="/console/d/${esc(d.name)}?tab=traces&amp;errors=1">Only with errors</a>`}</p>`
  if (!ts.length) return `${filter}<div class="empty"><p>No traces in 7 days.</p></div>`
  const rows = ts.map((t) => `<tr><td>${utc(new Date(t.startUs / 1000).toISOString())}</td><td><a href="/console/d/${esc(d.name)}/t/${t.traceId}">${esc(t.root)}</a>${t.agents.length ? `<span class="m">${esc(t.agents.join(', '))}</span>` : ''}</td>
<td class="n">${fmtMs((t.endUs - t.startUs) / 1000)}</td><td class="n hide-s">${t.spans}</td><td class="n${t.errors ? ' bad' : ''}">${t.errors || '—'}</td><td class="n hide-s">${t.tokIn + t.tokOut ? `${fmtTok(t.tokIn)} / ${fmtTok(t.tokOut)}` : '—'}</td></tr>`).join('\n')
  return `${filter}<table><thead><tr><th scope="col">Time</th><th scope="col">Trace</th><th scope="col" class="n">Duration</th><th scope="col" class="n hide-s">Spans</th><th scope="col" class="n">Errors</th><th scope="col" class="n hide-s">Tokens in / out</th></tr></thead><tbody>${rows}</tbody></table>`
}

interface WfRow { id: string; parent: string; name: string; startUs: number; durUs: number; error: string; status: number; attrs: Record<string, unknown>; events: SpanRow['events']; tokens: string; depth: number }

/** The trace as rows in tree order: the platform's request first (from tin_requests), then the runtime's spans under it. */
export function waterfall(t: TraceData): { rows: WfRow[]; t0: number; total: number } {
  const nodes: WfRow[] = []
  if (t.request) {
    const r = t.request
    nodes.push({ id: r.rid, parent: '', name: `${r.method} ${r.route || r.path}`, startUs: r.at * 1000, durUs: r.durMs * 1000, error: r.err, status: r.status >= 500 ? 2 : 0, depth: 0, tokens: '',
      attrs: { 'http.request.method': r.method, 'url.path': r.path, 'http.route': r.route, 'http.response.status_code': r.status, 'tin.cold_start': r.cold, 'tin.bytes_out': r.bytesOut }, events: [] })
  }
  // the runtime's SERVER span for this request is the same request seen from inside the isolate: fold it into the
  // platform's row (its attributes join it) and hang its children there, so a request is one row, not two
  const folded = new Map<string, string>()
  // the tenant isolate has its own clock: line its spans up with the platform's by the SERVER span, which starts when the
  // platform hands the request over (else bars from two clocks overhang the request row)
  let shift = 0
  if (t.request) for (const x of t.spans) if (x.kind === 2 && x.parentId === t.request.rid) {
    folded.set(x.spanId, t.request.rid); Object.assign(nodes[0].attrs, x.attrs)
    shift = t.request.at * 1000 - x.startUs
    if (x.durUs > t.request.durMs * 1000) nodes[0].durUs = x.durUs
  }
  for (const x of t.spans) {
    if (folded.has(x.spanId)) continue
    const tok = x.tokIn || x.tokOut ? `${fmtTok(x.tokIn)} in · ${fmtTok(x.tokOut)} out${x.tokCacheRead ? ` · ${fmtTok(x.tokCacheRead)} cache read` : ''}${x.tokCacheWrite ? ` · ${fmtTok(x.tokCacheWrite)} cache write` : ''}${x.tokReasoning ? ` · ${fmtTok(x.tokReasoning)} thinking` : ''}` : ''
    nodes.push({ id: x.spanId, parent: folded.get(x.parentId) ?? x.parentId, name: x.sname, startUs: x.startUs + shift, durUs: x.durUs, error: x.err, status: x.status, attrs: x.attrs, events: x.events.map((e) => ({ ...e, atUs: e.atUs + shift })), tokens: tok, depth: 0 })
  }
  const ids = new Set(nodes.map((n) => n.id))
  const kids = new Map<string, WfRow[]>()
  const roots: WfRow[] = []
  for (const n of nodes) {
    // a span whose parent we never saw hangs under the request (it is the same trace), else it is a root
    const p = n.parent && ids.has(n.parent) ? n.parent : (t.request && n.id !== t.request.rid ? t.request.rid : '')
    if (p) kids.set(p, [...(kids.get(p) ?? []), n])
    else roots.push(n)
  }
  const out: WfRow[] = []
  const seen = new Set<string>()
  // a child is drawn inside its parent (clocks of two machines can disagree by a few ms); the attributes keep the raw times
  const walk = (n: WfRow, depth: number, lo: number, hi: number) => {
    if (seen.has(n.id) || out.length >= 500) return
    seen.add(n.id)
    const start = Math.min(Math.max(n.startUs, lo), hi)
    const end = Math.max(start, Math.min(n.startUs + n.durUs, hi))
    const row = { ...n, depth, startUs: start, durUs: depth ? end - start : n.durUs }
    out.push(row)
    for (const k of (kids.get(n.id) ?? []).sort((a, b) => a.startUs - b.startUs)) walk(k, depth + 1, row.startUs, row.startUs + row.durUs)
  }
  for (const r of roots.sort((a, b) => a.startUs - b.startUs)) walk(r, 0, -Infinity, Infinity)
  const t0 = Math.min(...out.map((n) => n.startUs))
  const total = Math.max(1, Math.max(...out.map((n) => n.startUs + n.durUs)) - t0)
  return { rows: out, t0, total }
}

const CONTENT_KEYS = /^gen_ai\.(input|output)\.messages$|^gen_ai\.system_instructions$|^gen_ai\.tool\.call\.(arguments|result)$|^gen_ai\.tool\.definitions$/

function tracePage(d: Deployment, t: TraceData): string {
  const { rows, t0, total } = waterfall(t)
  const tok = t.spans.filter((x) => x.op === 'chat' || /^chat /.test(x.sname))
  const sum = (k: keyof SpanRow) => tok.reduce((a, x) => a + (x[k] as number), 0)
  // what failed: the outermost failed span below the request that is not the server span itself (the agent when it
  // failed, else the tool it recovered from), then the request's own answer
  const kindOf = new Map(t.spans.map((x) => [x.spanId, x.kind]))
  const failed = rows.filter((r) => r.status === 2 || r.error)
  const errs = [...failed.filter((r) => r.depth > 0 && kindOf.get(r.id) !== 2).sort((a, b) => a.depth - b.depth), ...failed.filter((r) => r.depth === 0 || kindOf.get(r.id) === 2)]
  const cost = tok.reduce((a, x) => a + (x.costNusd ?? 0), 0)
  const unpriced = tok.filter((x) => x.costNusd === null).length
  const content = t.spans.some((x) => Object.keys(x.attrs).some((k) => CONTENT_KEYS.test(k)))
  // what the runtime records as span events: tin.approve (src/runtime.ts, every guarded tool call) and the robot safety gate's refusals
  const evs = t.spans.flatMap((x) => x.events)
  const approvals = evs.filter((e) => e.name === 'tin.approve')
  const refusals = evs.filter((e) => e.name === 'robot.refusal' || e.name === 'robot.estop').slice(0, 8)
  const head = `<p><a href="/console/d/${esc(d.name)}?tab=traces">Traces</a> / <code>${t.traceId}</code></p>
<dl class="kv"><dt>Started</dt><dd>${utc(new Date(t0 / 1000).toISOString())} · ${fmtMs(total / 1000)}</dd>
<dt>Tokens</dt><dd>${tok.length ? `${fmtInt(sum('tokIn'))} in · ${fmtInt(sum('tokOut'))} out${sum('tokCacheRead') ? ` · ${fmtInt(sum('tokCacheRead'))} cache read` : ''}${sum('tokCacheWrite') ? ` · ${fmtInt(sum('tokCacheWrite'))} cache write` : ''}${sum('tokReasoning') ? ` · ${fmtInt(sum('tokReasoning'))} thinking` : ''} over ${tok.length} model call${tok.length === 1 ? '' : 's'}` : 'no model calls'}</dd>
${errs.length ? `<dt>Error</dt><dd class="bad">${esc(errs[0].name)}: ${esc(errs[0].error || 'failed')}</dd>` : ''}
${tok.length ? `<dt>Est. cost</dt><dd>${unpriced === tok.length ? 'no price for this model' : fmtUsd(cost)} ${truth('estimate', `estimate · list prices of ${PRICES_DATE}`)}</dd>` : ''}
<dt>Approvals</dt><dd>${approvals.length ? approvals.map((e) => `<code>${esc(String(e.attrs['tin.approve.tool'] ?? '?'))}</code> ${e.attrs['tin.approve.decision'] === 'allowed' ? 'allowed' : '<span class="bad">denied</span>'}${e.attrs['tin.approve.via'] === 'none' ? ' <span class="m">(no person was asked)</span>' : e.attrs['tin.approve.via'] === 'env' ? ' <span class="m">(by TIN_APPROVE: no person was asked)</span>' : ''}`).join(' · ') : '<span class="m">none in this trace</span>'}</dd>
${refusals.length ? `<dt>Refused</dt><dd>${refusals.map((e) => `<span class="bad">${e.name === 'robot.estop' ? 'e-stop' : 'pose refused'}</span>${e.attrs.joint ? ` <code>${esc(String(e.attrs.joint))}</code>` : ''}${e.attrs.reason ? ` <span class="m">${esc(String(e.attrs.reason).slice(0, 160))}</span>` : ''}`).join('<br>')}</dd>` : ''}
<dt>Content</dt><dd>${content ? 'prompts and replies were captured for this trace' : 'not captured (Settings → content capture)'}</dd></dl>`
  const tr = rows.map((r) => {
    const x = ((r.startUs - t0) / total) * 1000
    const w = Math.max(2, (r.durUs / total) * 1000)
    const bad = r.status === 2 || !!r.error
    // long values (captured messages, tool results) are cut here; the full span is in /v1/deployments/:name/traces/:id
    const cut = (v: string) => (v.length > 240 ? `${v.slice(0, 240)}…` : v)
    const kv = Object.entries(r.attrs).filter(([, v]) => v !== '' && v !== undefined).map(([k, v]) => `<dt>${esc(k)}</dt><dd>${esc(cut(typeof v === 'string' ? v : JSON.stringify(v)))}</dd>`).join('')
    const ev = r.events.map((e) => `<dt>event ${esc(e.name)}</dt><dd>+${fmtMs((e.atUs - r.startUs) / 1000)} ${esc(Object.entries(e.attrs).map(([k, v]) => `${k}=${typeof v === 'string' ? v : JSON.stringify(v)}`).join(' '))}</dd>`).join('')
    return `<tr><td class="nm d${Math.min(r.depth, 8)}"><details><summary${bad ? ' class="bad"' : ''}>${esc(r.name)}</summary><dl class="kv">${kv}${ev}</dl></details></td>
<td class="n">${fmtMs(r.durUs / 1000)}</td><td class="hide-s m">${esc(r.tokens || (bad ? r.error.slice(0, 80) : ''))}</td>
<td><svg class="bar" viewBox="0 0 1000 8" preserveAspectRatio="none" aria-hidden="true"><rect${bad ? ' class="x"' : ''} x="${x.toFixed(1)}" y="0" width="${w.toFixed(1)}" height="8"/></svg></td></tr>`
  }).join('\n')
  return `${head}<table class="wf"><thead><tr><th scope="col">Span</th><th scope="col" class="n">Duration</th><th scope="col" class="hide-s">Tokens / error</th><th scope="col"><span class="m">0 – ${fmtMs(total / 1000)}</span></th></tr></thead><tbody>${tr}</tbody></table>`
}

// ---- requests + logs ----------------------------------------------------------------------------------------

/** "2026-11-16T14:02" (UTC, from a datetime-local input) or ms → ms. */
function timeParam(v: string | null): number | undefined {
  if (!v) return undefined
  if (/^\d{10,14}$/.test(v)) return Number(v)
  const t = Date.parse(/[zZ]|[+-]\d\d:\d\d$/.test(v) ? v : `${v}Z`)
  return isNaN(t) ? undefined : t
}

export function requestQuery(url: URL, now: number): RequestQuery {
  const p = url.searchParams
  const status = p.get('status') ?? ''
  return {
    status: /^([1-5]xx|\d{3})$/.test(status) ? status : undefined,
    route: p.get('route') || undefined, agent: p.get('agent') || undefined,
    since: timeParam(p.get('since')) ?? now - 7 * DAY, until: timeParam(p.get('until')),
    limit: Math.min(Number(p.get('limit') ?? p.get('n')) || 50, 500),
    before: /^(\d{1,15})\.([0-9a-f]{16})$/.test(p.get('before') ?? '') ? { at: Number(p.get('before')!.split('.')[0]), rid: p.get('before')!.split('.')[1] } : undefined,
  }
}

export function logQuery(url: URL): LogQuery {
  const p = url.searchParams
  const level = p.get('level')
  return { q: (p.get('q') ?? '').slice(0, 200) || undefined, level: level === 'error' || level === 'warn' || level === 'info' ? level : undefined,
    since: timeParam(p.get('since')), until: timeParam(p.get('until')), traceId: /^[0-9a-f]{32}$/.test(p.get('trace') ?? '') ? p.get('trace')! : undefined,
    limit: Math.min(Number(p.get('limit') ?? p.get('n')) || 100, 1000) }
}

type Tok = { tokIn: number; tokOut: number; tokCacheRead: number; tokCacheWrite: number; tokReasoning: number; model: string }
export type RequestRow = RequestRecord & { tokens: Tok | null }

async function requestsWithTokens(deps: Deps, name: string, q: RequestQuery): Promise<RequestRow[]> {
  const rs = deps.obs ? await deps.obs.requests(name, q) : []
  const tok = deps.spans && rs.length ? await deps.spans.tokensByTrace(name, rs.map((r) => r.traceId)) : {}
  // err: the error text (records from before 2026-11-16 17:24Z kept the raw JSON answer)
  return rs.map((r) => ({ ...r, err: r.err ? errorText(r.err) : '', tokens: tok[r.traceId] ?? null }))
}

function tokCell(t: Tok | null): string {
  if (!t) return '—'
  const extra = [t.tokCacheRead ? `${fmtTok(t.tokCacheRead)} cache read` : '', t.tokCacheWrite ? `${fmtTok(t.tokCacheWrite)} cache write` : '', t.tokReasoning ? `${fmtTok(t.tokReasoning)} thinking` : ''].filter(Boolean).join(' · ')
  return `${fmtTok(t.tokIn)} / ${fmtTok(t.tokOut)}${extra ? `<span class="m">${extra}</span>` : ''}`
}

export function requestRow(name: string, r: RequestRow): string {
  const bad = r.status >= 500
  return `<tr><td class="n c-t">${utc(new Date(r.at).toISOString())}</td><td class="c-r"><code>${esc(r.method)} ${esc(r.path)}</code>${r.err ? `<span class="m bad">${esc(r.err.slice(0, 160))}</span>` : ''}</td><td class="hide-s">${esc(r.agent) || '—'}</td>
<td class="n c-s${bad ? ' bad' : ''}">${r.status}</td><td class="n c-d">${fmtMs(r.durMs)}${r.cold ? '<span class="m">cold</span>' : ''}</td><td class="n hide-s">${tokCell(r.tokens)}</td><td class="hide-s m nw">${esc(r.tokens?.model ?? '')}</td>
<td class="c-tr"><a href="/console/d/${esc(name)}/t/${r.traceId}" aria-label="trace of the ${esc(r.method)} ${esc(r.path)} request at ${new Date(r.at).toISOString().slice(11, 19)} UTC">trace</a></td></tr>`
}

const sel = (name: string, label: string, cur: string, opts: [string, string][]) =>
  `<label>${label}<select name="${name}">${opts.map(([v, l]) => `<option value="${esc(v)}"${v === cur ? ' selected' : ''}>${esc(l)}</option>`).join('')}</select></label>`
const dt = (ms: number | undefined) => (ms === undefined ? '' : new Date(ms).toISOString().slice(0, 16))

function requestsPage(d: Deployment, q: RequestQuery, url: URL, rows: RequestRow[]): string {
  const p = url.searchParams
  const routes = [...new Set((d.manifest.routes ?? []).map((r: any) => r.path as string))]
  const agents = (d.manifest.agents ?? []).map((a) => a.name)
  const form = `<form class="f" method="get" action="/console/d/${esc(d.name)}"><input type="hidden" name="tab" value="requests">
${sel('status', 'Status', p.get('status') ?? '', [['', 'any'], ['2xx', '2xx'], ['4xx', '4xx'], ['5xx', '5xx']])}
${sel('route', 'Route', p.get('route') ?? '', [['', 'any'], ...routes.map((r) => [r, r] as [string, string])])}
${agents.length ? sel('agent', 'Agent', p.get('agent') ?? '', [['', 'any'], ...agents.map((a) => [a, a] as [string, string])]) : ''}
<label>From (UTC)<input type="datetime-local" name="since" value="${esc(p.get('since') ? dt(q.since) : '')}"></label><label>To (UTC)<input type="datetime-local" name="until" value="${esc(dt(q.until))}"></label>
<button class="go" type="submit">Filter</button><button type="button" class="live" aria-pressed="false" data-for="reqs" hidden>Live</button></form>`
  const tail = `/console/d/${encodeURIComponent(d.name)}/tail?${new URLSearchParams(Object.entries({ kind: 'requests', status: q.status ?? '', route: q.route ?? '', agent: q.agent ?? '' }).filter(([, v]) => v)).toString()}`
  const body = rows.map((r) => requestRow(d.name, r)).join('\n')
  return `${form}<table id="reqs" class="rq" data-tail="${esc(tail)}"><thead><tr><th scope="col" class="n">Time</th><th scope="col">Request</th><th scope="col" class="hide-s">Agent</th><th scope="col" class="n">Status</th><th scope="col" class="n">Duration</th><th scope="col" class="n hide-s">Tokens in / out</th><th scope="col" class="hide-s">Model</th><th scope="col"><span class="m">Trace</span></th></tr></thead>
<tbody>${body}</tbody></table>${rows.length ? (rows.length >= (q.limit ?? 100) ? `<p class="m">Newest ${rows.length}.</p>` : '') : '<p>No requests match.</p>'}`
}

export function logRow(name: string, e: LogEntry): string {
  return `<tr class="${e.level}"><td class="n">${utc(new Date(e.at).toISOString())}</td><td class="lv">${e.level}</td><td class="lg">${esc(e.line.replace(/^\S+Z /, ''))}</td><td>${e.traceId ? `<a href="/console/d/${esc(name)}/t/${e.traceId}">trace</a>` : ''}</td></tr>`
}

function logsPage(d: Deployment, q: LogQuery, url: URL, rows: LogEntry[]): string {
  const p = url.searchParams
  const form = `<form class="f" method="get" action="/console/d/${esc(d.name)}"><input type="hidden" name="tab" value="logs">
<label>Search<input type="search" name="q" value="${esc(q.q ?? '')}" maxlength="200"></label>
${sel('level', 'Level', p.get('level') ?? '', [['', 'any'], ['error', 'error'], ['warn', 'warn and error'], ['info', 'info']])}
<label>From (UTC)<input type="datetime-local" name="since" value="${esc(dt(q.since))}"></label><label>To (UTC)<input type="datetime-local" name="until" value="${esc(dt(q.until))}"></label>
<button class="go" type="submit">Filter</button><button type="button" class="live" aria-pressed="false" data-for="logs" hidden>Live</button></form>`
  const tail = `/console/d/${encodeURIComponent(d.name)}/tail?${new URLSearchParams(Object.entries({ kind: 'logs', q: q.q ?? '', level: q.level ?? '' }).filter(([, v]) => v)).toString()}`
  return `${form}<table id="logs" data-tail="${esc(tail)}"><thead><tr><th scope="col" class="n">Time</th><th scope="col">Level</th><th scope="col">Line</th><th scope="col"><span class="m">Trace</span></th></tr></thead>
<tbody>${rows.map((e) => logRow(d.name, e)).join('\n')}</tbody></table>${rows.length ? '' : '<p>No log lines match.</p>'}`
}

// ---- live tail (SSE) ----------------------------------------------------------------------------------------

/** One SSE connection: poll every `every` ms for at most `window` ms, then close (EventSource reconnects with Last-Event-ID). */
function sse(poll: (cursor: string) => Promise<{ events: { id: string; data: unknown }[]; cursor: string }>, cursor: string, deps: Deps): Response {
  const window = deps.tailWindowMs ?? 25_000
  const every = deps.tailEveryMs ?? 1000
  const enc = new TextEncoder()
  const started = Date.now()
  let closed = false
  const body = new ReadableStream<Uint8Array>({
    async start(c) {
      c.enqueue(enc.encode(`retry: 1000\n: tin.ad live tail\n\n`))
      try {
        do {
          const r = await poll(cursor)
          cursor = r.cursor
          for (const e of r.events) c.enqueue(enc.encode(`id: ${e.id}\ndata: ${JSON.stringify(e.data)}\n\n`))
          if (Date.now() - started >= window || closed) break
          await new Promise((res) => setTimeout(res, every))
        } while (!closed)
      } catch { /* the store failed: close, the client reconnects */ }
      c.close()
    },
    cancel() { closed = true },
  })
  return new Response(body, { headers: { 'content-type': 'text/event-stream; charset=utf-8', 'cache-control': 'no-store', 'x-content-type-options': 'nosniff', 'content-security-policy': CONSOLE_CSP } })
}

function tailRequests(req: Request, deps: Deps, d: Deployment, q: RequestQuery, withHtml: boolean): Response {
  const last = /^(\d{1,15})\.([0-9a-f]{16})?$/.exec(req.headers.get('last-event-id') ?? '')
  const now = (deps.now ?? Date.now)()
  const start = last ? `${last[1]}.${last[2] ?? ''}` : `${now}.`
  return sse(async (cur) => {
    const [at, rid] = cur.split('.')
    const rs = (await requestsWithTokens(deps, d.name, { ...q, since: undefined, until: undefined, after: { at: Number(at), rid }, limit: 100 })).reverse()
    const events = rs.map((r) => ({ id: `${r.at}.${r.rid}`, data: withHtml ? { html: requestRow(d.name, r) } : r }))
    return { events, cursor: events.length ? events[events.length - 1].id : cur }
  }, start, deps)
}

function tailLogs(req: Request, deps: Deps, d: Deployment, q: LogQuery, withHtml: boolean): Response {
  const last = /^\d{1,15}$/.exec(req.headers.get('last-event-id') ?? '')
  return sse(async (cur) => {
    let after = Number(cur)
    if (cur === '') after = (await deps.store.logEntries(d.name, { limit: 1 }))[0]?.id ?? 0
    const es = (await deps.store.logEntries(d.name, { ...q, since: undefined, until: undefined, afterId: after, limit: 200 })).reverse()
    const events = es.map((e) => ({ id: String(e.id), data: withHtml ? { html: logRow(d.name, e) } : e }))
    return { events, cursor: events.length ? events[events.length - 1].id : String(after) }
  }, last ? last[0] : '', deps)
}

/** /console/app.js: the only script. Live tail for tables with data-tail; without it the pages work as plain HTML. */
export const APP_JS = `// tin.ad console: live tail (EventSource) for the Requests and Logs tables. Everything else is server-rendered HTML.
// phones: the deployment tabs are one row that scrolls sideways; keep the current one in view
document.querySelector('.tabs [aria-current]')?.scrollIntoView({ block: 'nearest', inline: 'nearest' })
for (const b of document.querySelectorAll('button.live')) {
  const table = document.getElementById(b.dataset.for)
  if (!table || !window.EventSource) continue
  b.hidden = false
  let es = null
  b.addEventListener('click', () => {
    const on = b.getAttribute('aria-pressed') !== 'true'
    b.setAttribute('aria-pressed', String(on))
    b.textContent = on ? 'Live · on' : 'Live'
    if (!on) { es && es.close(); es = null; return }
    es = new EventSource(table.dataset.tail)
    es.onmessage = (m) => {
      const tb = table.tBodies[0]
      tb.insertAdjacentHTML('afterbegin', JSON.parse(m.data).html)
      while (tb.rows.length > 300) tb.deleteRow(tb.rows.length - 1)
    }
  })
}
`

// ---- metrics + agents ---------------------------------------------------------------------------------------

export interface Range { key: '1h' | '24h' | '7d'; ms: number; res: 'm' | 'h'; step: number; n: number; first(now: number): number }
const RANGES: Record<string, Range> = {
  '1h': { key: '1h', ms: 3600_000, res: 'm', step: 60_000, n: 60, first: (now) => minuteOf(now) - 59 * 60_000 },
  '24h': { key: '24h', ms: DAY, res: 'h', step: 3600_000, n: 24, first: (now) => hourOf(now) - 23 * 3600_000 },
  '7d': { key: '7d', ms: 7 * DAY, res: 'h', step: 3600_000, n: 168, first: (now) => hourOf(now) - 167 * 3600_000 },
}
export function rangeOf(url: URL): Range { return RANGES[url.searchParams.get('range') ?? ''] ?? RANGES['24h'] }
const emptyStats = (): SpanStats => ({ models: [], agents: [], tools: [], errors: [] })

export function metricsData(range: Range, now: number, ups: Rollup[], pct: { n: number; err: number; p50: number | null; p95: number | null; p99: number | null }, stats: SpanStats) {
  const first = range.first(now)
  const buckets = Array.from({ length: range.n }, (_, i) => {
    const u = ups.find((x) => x.bucket === first + i * range.step)
    return { at: new Date(first + i * range.step).toISOString(), requests: u?.n ?? 0, errors: u?.err ?? 0, p95: u ? histPercentile(u.hist, 0.95) : null, tokensIn: u?.tokIn ?? 0, tokensOut: u?.tokOut ?? 0, cold: u?.cold ?? 0 }
  })
  return {
    requests: pct.n, errors: pct.err, errorRate: pct.n ? pct.err / pct.n : null, p50: pct.p50, p95: pct.p95, p99: pct.p99,
    coldStarts: ups.reduce((a, u) => a + u.cold, 0),
    tokens: { input: stats.models.reduce((a, m) => a + m.tokIn, 0), output: stats.models.reduce((a, m) => a + m.tokOut, 0) },
    costUsd: stats.models.reduce((a, m) => a + m.costNusd, 0) / 1e9,
    models: stats.models, tools: stats.tools,
    cpuMs: null as null, cpuNote: 'not measured: a Worker cannot read its own CPU time; the platform caps it at 1000 ms per request',
    buckets,
  }
}

/** Bars (and an optional accent overlay) over n buckets, 1000×64. */
/** A bar (or line) chart over every bucket of the range: a baseline, the bars or points, a max label, and time ticks, so
 *  sparse data reads as "most of the range was quiet", not as a squeezed sliver. SVG only (CSP: no inline style). */
function chart(title: string, at: string[], values: (number | null)[], o: { overlay?: number[]; line?: boolean; fmt: (n: number) => string; res: 'm' | 'h'; overlayName?: string }): string {
  const nums = values.map((v) => v ?? 0)
  const max = Math.max(1, ...nums)
  const n = values.length
  const w = 1000 / n
  const y = (v: number) => (62 - (v / max) * 58).toFixed(1)
  let body = ''
  if (!o.line) {
    body += values.map((v, i) => (v ? `<rect x="${(i * w + w * 0.1).toFixed(1)}" y="${y(v)}" width="${Math.max(1, w * 0.8).toFixed(1)}" height="${(62 - Number(y(v))).toFixed(1)}"/>` : '')).join('')
    body += (o.overlay ?? []).map((v, i) => (v ? `<rect class="x" x="${(i * w + w * 0.1).toFixed(1)}" y="${y(v)}" width="${Math.max(1, w * 0.8).toFixed(1)}" height="${(62 - Number(y(v))).toFixed(1)}"/>` : '')).join('')
  } else {
    // segments between buckets that have a value; a marker on every point (one point alone is still visible)
    let seg: string[] = []
    const lines: string[] = []
    values.forEach((v, i) => {
      if (v === null) { if (seg.length > 1) lines.push(seg.join(' ')); seg = []; return }
      seg.push(`${(i * w + w / 2).toFixed(1)},${y(v)}`)
    })
    if (seg.length > 1) lines.push(seg.join(' '))
    body += lines.map((pts) => `<polyline points="${pts}"/>`).join('')
    body += values.map((v, i) => (v === null ? '' : `<rect class="pt" x="${(i * w + w / 2 - 4).toFixed(1)}" y="${(Number(y(v)) - 2).toFixed(1)}" width="8" height="4"/>`)).join('')
  }
  const peak = nums.indexOf(Math.max(...nums))
  const quiet = nums.every((v) => !v)
  const step = Math.max(1, Math.round(n / 4))
  const ticks = Array.from({ length: 5 }, (_, k) => (k === 4 ? 'now' : at[Math.min(n - 1, k * step)].slice(o.res === 'h' && n > 24 ? 5 : 11, 16).replace('T', ' ')))
  const label = `${title}: ${quiet ? 'none' : `peak ${o.fmt(nums[peak])} at ${at[peak].slice(11, 16)} UTC`}`
  return `<figure class="chart"><figcaption class="m">${esc(title)}${o.overlayName ? ` · <b class="k">${esc(o.overlayName)}</b>` : ''} · max ${quiet ? '—' : esc(o.fmt(Math.max(...nums)))}</figcaption>
<svg class="ch" viewBox="0 0 1000 64" preserveAspectRatio="none" role="img" aria-label="${esc(label)}"><line class="ax" x1="0" y1="63.5" x2="1000" y2="63.5"/>${body}</svg>
<div class="ticks m" aria-hidden="true">${ticks.map((t) => `<span>${esc(t)}</span>`).join('')}</div></figure>`
}

function rangeNav(d: Deployment, tab: string, r: Range): string {
  return `<p class="m">${(['1h', '24h', '7d'] as const).map((k) => (k === r.key ? `<strong>${k}</strong>` : `<a href="/console/d/${esc(d.name)}?tab=${tab}&amp;range=${k}">${k}</a>`)).join(' · ')}</p>`
}

const priceNote = () => `<p class="m">Estimates at <a href="${PRICES_SOURCE}">Anthropic API list prices of ${PRICES_DATE}</a>.</p>`

function metricsPage(d: Deployment, r: Range, now: number, stats: SpanStats, ups: Rollup[], pct: { n: number; err: number; p50: number | null; p95: number | null; p99: number | null }): string {
  const m = metricsData(r, now, ups, pct, stats)
  const b = m.buckets
  const models = stats.models.length ? `<h2>Tokens by model</h2><table><thead><tr><th scope="col">Model</th><th scope="col" class="n">Calls</th><th scope="col" class="n">Input</th><th scope="col" class="n">Output</th><th scope="col" class="n hide-s">Cache read</th><th scope="col" class="n hide-s">Cache write</th><th scope="col" class="n hide-s">Thinking</th><th scope="col" class="n">Est. cost</th></tr></thead><tbody>
${stats.models.map((x) => `<tr><td><code>${esc(x.model || '—')}</code>${priceOf(x.model) ? '' : '<span class="m">no price</span>'}</td><td class="n">${fmtInt(x.calls)}${x.errors ? `<span class="m bad">${x.errors} failed</span>` : ''}</td><td class="n">${fmtInt(x.tokIn)}</td><td class="n">${fmtInt(x.tokOut)}</td><td class="n hide-s">${fmtInt(x.tokCacheRead)}</td><td class="n hide-s">${fmtInt(x.tokCacheWrite)}</td><td class="n hide-s">${fmtInt(x.tokReasoning)}</td><td class="n">${x.unpriced === x.calls ? '—' : fmtUsd(x.costNusd)}</td></tr>`).join('\n')}</tbody></table>${priceNote()}` : ''
  const tools = stats.tools.length ? `<h2>Tool calls</h2><table><thead><tr><th scope="col">Tool</th><th scope="col">Agent</th><th scope="col" class="n">Calls</th><th scope="col" class="n">Errors</th><th scope="col" class="n">Avg</th></tr></thead><tbody>
${stats.tools.map((t) => `<tr><td><code>${esc(t.tool)}</code></td><td>${esc(t.agent)}</td><td class="n">${fmtInt(t.calls)}</td><td class="n${t.errors ? ' bad' : ''}">${t.errors || '—'}</td><td class="n">${fmtMs(t.durUs / t.calls / 1000)}</td></tr>`).join('\n')}</tbody></table>` : ''
  return `${rangeNav(d, 'metrics', r)}
<dl class="kv"><dt>Requests</dt><dd>${fmtInt(m.requests)}</dd><dt>Errors</dt><dd${m.errors ? ' class="bad"' : ''}>${fmtInt(m.errors)}${m.errorRate !== null ? ` (${(m.errorRate * 100).toFixed(1)}%)` : ''}</dd>
<dt>Latency</dt><dd>p50 ${fmtMs(m.p50)} · p95 ${fmtMs(m.p95)} · p99 ${fmtMs(m.p99)}</dd><dt>Cold starts</dt><dd>${fmtInt(m.coldStarts)}</dd>
<dt>Tokens</dt><dd>${fmtInt(m.tokens.input)} in · ${fmtInt(m.tokens.output)} out</dd><dt>Cost</dt><dd>${stats.models.length ? `${fmtUsd(stats.models.reduce((a, x) => a + x.costNusd, 0))} ${truth('estimate', `estimate · list prices of ${PRICES_DATE}`)}` : '—'}</dd></dl>
${chart(`Requests per ${r.res === 'm' ? 'minute' : 'hour'}`, b.map((x) => x.at), b.map((x) => x.requests), { overlay: b.map((x) => x.errors), overlayName: 'errors', fmt: fmtInt, res: r.res })}
${chart(`p95 latency per ${r.res === 'm' ? 'minute' : 'hour'} (bucket upper bound)`, b.map((x) => x.at), b.map((x) => x.p95), { line: true, fmt: fmtMs, res: r.res })}
${chart(`Tokens per ${r.res === 'm' ? 'minute' : 'hour'}`, b.map((x) => x.at), b.map((x) => x.tokensIn + x.tokensOut), { fmt: fmtTok, res: r.res })}
${models}${tools}`
}

function agentsPage(d: Deployment, r: Range, stats: SpanStats): string {
  if (!stats.agents.length) return `${rangeNav(d, 'agents', r)}<div class="empty"><p>No agent calls in this range.</p></div>`
  const rows = stats.agents.map((a) => `<tr><td>${esc(a.agent || '—')}</td><td class="n">${fmtInt(a.calls)}</td><td class="n${a.errors ? ' bad' : ''}">${a.errors || '—'}</td><td class="n hide-s">${a.calls ? fmtMs(a.durUs / a.calls / 1000) : '—'}</td>
<td class="n hide-s">${fmtInt(a.modelCalls)}</td><td class="n hide-s">${fmtInt(a.toolCalls)}</td><td class="n">${fmtTok(a.tokIn)} / ${fmtTok(a.tokOut)}</td><td class="n">${a.unpriced === a.modelCalls && a.modelCalls ? '—' : fmtUsd(a.costNusd)}${a.unpriced && a.unpriced < a.modelCalls ? `<span class="m">${a.unpriced} unpriced</span>` : ''}</td></tr>`).join('\n')
  const per = stats.agents.map((a) => {
    const tools = stats.tools.filter((t) => t.agent === a.agent)
    const errs = stats.errors.filter((e) => e.agent === a.agent)
    if (!tools.length && !errs.length) return ''
    return `<h2>${esc(a.agent || 'Other spans')}</h2>${tools.length ? `<p>Tools: ${tools.map((t) => `<code>${esc(t.tool)}</code> ${fmtInt(t.calls)}×${t.errors ? ` <span class="bad">(${t.errors} failed)</span>` : ''}`).join(' · ')}</p>` : ''}
${errs.length ? `<table><thead><tr><th scope="col">Top errors</th><th scope="col" class="n">Count</th><th scope="col" class="n">Last</th></tr></thead><tbody>${errs.map((e) => `<tr><td><code>${esc(e.span)}</code> <span class="bad">${esc(e.err || 'failed')}</span></td><td class="n">${fmtInt(e.n)}</td><td class="n"><a href="/console/d/${esc(d.name)}/t/${e.traceId}">${utc(new Date(e.lastUs / 1000).toISOString())}</a></td></tr>`).join('')}</tbody></table>` : ''}`
  }).join('\n')
  return `${rangeNav(d, 'agents', r)}<table><thead><tr><th scope="col">Agent</th><th scope="col" class="n">Calls</th><th scope="col" class="n">Errors</th><th scope="col" class="n hide-s">Avg</th><th scope="col" class="n hide-s">Model calls</th><th scope="col" class="n hide-s">Tool calls</th><th scope="col" class="n">Tokens in / out</th><th scope="col" class="n">Est. cost</th></tr></thead><tbody>${rows}</tbody></table>${priceNote()}${per}`
}

// ---- settings (state changes: POST + CSRF token + same-origin) ----------------------------------------------

/** The CSRF token of a signed-in browser: HMAC(platform key, SHA-256 of the session token). Never stored; the same for the session's life. */
async function csrfFor(deps: Deps, req: Request): Promise<string> {
  const t = cookie(req, COOKIE) ?? ''
  const key = await crypto.subtle.importKey('raw', new TextEncoder().encode(deps.sealKey), { name: 'HMAC', hash: 'SHA-256' }, false, ['sign'])
  const mac = new Uint8Array(await crypto.subtle.sign('HMAC', key, new TextEncoder().encode(`csrf|${await sha256(t)}`)))
  return [...mac.slice(0, 24)].map((b) => b.toString(16).padStart(2, '0')).join('')
}

const CAPTURE = 'OTEL_INSTRUMENTATION_GENAI_CAPTURE_MESSAGE_CONTENT'
const OTLP = ['OTEL_EXPORTER_OTLP_ENDPOINT', 'OTEL_EXPORTER_OTLP_HEADERS', 'OTEL_EXPORTER_OTLP_PROTOCOL']
const OK: Record<string, string> = {
  'secret-set': 'Secret saved. The next request runs with it.', 'secret-unset': 'Secret removed.', 'capture-on': 'Content capture is on for new requests.',
  'capture-off': 'Content capture is off for new requests.', 'otlp-set': 'Export saved. New spans also go to your collector.', 'otlp-unset': 'Export removed.', rollback: 'Rolled back. The new version is live.',
}

/** Versions: every kept version, the caps its build was granted, what changed in caps since the one before, rollback. */
function versionsPage(d: Deployment, csrf: string, ok: string | null): string {
  const hist = d.history ?? []
  if (!hist.length) return `<div class="empty"><p>v${d.version} is live.</p></div>`
  const hid = (action: string) => `<input type="hidden" name="csrf" value="${csrf}"><input type="hidden" name="action" value="${action}">`
  const act = `/console/d/${esc(d.name)}/settings`
  const rows = hist.map((h, i) => {
    const prev = hist[i + 1]
    const caps = h.caps ? (h.caps.length ? h.caps.map((c) => `<code>${esc(c)}</code>`).join(' ') : '<span class="m">none</span>') : '<span class="m">—</span>'
    const added = h.caps && prev?.caps ? h.caps.filter((c) => !prev.caps!.includes(c)) : []
    const removed = h.caps && prev?.caps ? prev.caps.filter((c) => !h.caps!.includes(c)) : []
    const diff = [added.length ? `<span class="bad">adds ${added.map((c) => `<code>${esc(c)}</code>`).join(' ')}</span>` : '', removed.length ? `<span class="m">drops ${removed.map((c) => `<code>${esc(c)}</code>`).join(' ')}</span>` : ''].filter(Boolean).join(' · ')
    return `<tr><td class="nw">v${h.version}${h.version === d.version ? ` ${truth('live', 'live')}` : ''}</td><td>${new Date(h.at).toISOString().slice(0, 16).replace('T', ' ')} UTC</td>
<td class="hide-s">${esc(h.source)} <span class="m">${esc(h.compiler)}${h.note ? ` · ${esc(h.note)}` : ''}</span></td><td>${caps}${diff ? `<span class="m d">${diff}</span>` : ''}</td>
<td>${h.version < d.version ? `<form class="i" method="post" action="${act}">${hid('rollback')}<input type="hidden" name="version" value="${h.version}"><button class="ob" type="submit">Roll back<span class="vh"> to v${h.version}</span></button></form>` : ''}</td></tr>`
  }).join('\n')
  return `${ok === 'rollback' ? '<p class="ok" role="status">Rolled back. The new version is live.</p>' : ''}<table class="vr"><thead><tr><th scope="col">Version</th><th scope="col">Deployed</th><th scope="col" class="hide-s">From</th><th scope="col">Granted</th><th scope="col"><span class="vh">Roll back</span></th></tr></thead><tbody>
${rows}</tbody></table>`
}

async function settingsPage(deps: Deps, d: Deployment, csrf: string, ok: string | null, err: string | null): Promise<string> {
  const secrets = d.secrets ? await unseal(deps.sealKey, d.name, d.secrets) : {}
  const hid = (action: string) => `<input type="hidden" name="csrf" value="${csrf}"><input type="hidden" name="action" value="${action}">`
  const act = `/console/d/${esc(d.name)}/settings`
  const own = d.secretNames.filter((n) => n !== CAPTURE && !OTLP.includes(n))
  const capture = /^(1|true|yes|on)$/i.test(secrets[CAPTURE] ?? '')
  let endpoint = ''
  try { endpoint = secrets.OTEL_EXPORTER_OTLP_ENDPOINT ? new URL(secrets.OTEL_EXPORTER_OTLP_ENDPOINT).host : '' } catch { endpoint = 'set' }
  const need = (d.manifest.secrets ?? []).filter((x) => x.required && !d.secretNames.includes(x.name)).map((x) => x.name)
  return `${d.killed ? `<p class="err" role="alert">Taken down by tin.ad on ${new Date(d.killed.at).toISOString().slice(0, 16).replace('T', ' ')} UTC: ${esc(d.killed.reason)}. A mistake? abuse@tin.ad</p>` : ''}${ok && OK[ok] ? `<p class="ok" role="status">${OK[ok]}</p>` : ''}${err ? `<p class="err" role="alert">${esc(err)}</p>` : ''}
<h2>Secrets</h2>
${need.length ? `<p class="bad">Missing: ${need.map((n) => `<code>${esc(n)}</code>`).join(', ')}</p>` : ''}
${own.length ? `<table><tbody>${own.map((n) => `<tr><td><code>${esc(n)}</code></td><td><form class="i" method="post" action="${act}">${hid('secret-unset')}<input type="hidden" name="name" value="${esc(n)}"><button class="x" type="submit" aria-label="Remove ${esc(n)}">Remove</button></form></td></tr>`).join('')}</tbody></table>` : '<p>No secrets.</p>'}
<form class="s" method="post" action="${act}" autocomplete="off">${hid('secret-set')}<label>Name<input name="name" pattern="[A-Z_][A-Z0-9_]{0,63}" required spellcheck="false"></label><label>Value<input class="wide" name="value" type="password" required></label><button type="submit">Set</button></form>
<h2>Telemetry</h2>
<p>Content capture is <strong>${capture ? 'on' : 'off'}</strong>.${capture ? ' Prompts and replies are stored for 7 days.' : ''}</p>
<form class="s" method="post" action="${act}">${hid(capture ? 'capture-off' : 'capture-on')}<button type="submit">${capture ? 'Turn off content capture' : 'Turn on content capture'}</button></form>
<p>OTLP export: ${endpoint ? `<strong>${esc(endpoint)}</strong>` : 'off'}.</p>
<form class="s" method="post" action="${act}" autocomplete="off">${hid('otlp-set')}<label>Endpoint<input class="wide" name="endpoint" type="url" placeholder="https://otel.example.com" required></label><label>Headers<input name="headers" type="password" placeholder="authorization=Bearer …"></label>
<label>Protocol<select name="protocol"><option value="http/protobuf">http/protobuf</option><option value="http/json">http/json</option></select></label><button type="submit">Save export</button></form>
${endpoint ? `<form class="s" method="post" action="${act}">${hid('otlp-unset')}<button class="x" type="submit">Remove export</button></form>` : ''}
<h2>Delete</h2>
<p>Removes ${esc(d.name)}.${ZONE} and everything it recorded.</p>
<form class="s" method="post" action="${act}">${hid('delete')}<label><span>Type <code>${esc(d.name)}</code> to confirm</span><input name="confirm" required spellcheck="false" autocomplete="off"></label><button class="p" type="submit">Delete deployment</button></form>`
}

/** Every state change from a browser: signed in, from https://api.tin.ad itself, a form, with this session's CSRF token.
 *  Every tenant <name>.tin.ad is the same SITE until tin.ad is on the PSL, so SameSite=Lax alone is not enough. */
async function guard(req: Request, deps: Deps, now: number): Promise<Response | { s: Session; f: URLSearchParams; csrf: string }> {
  const sameOrigin = req.headers.get('origin') === `https://${API_HOST}` || (!req.headers.get('origin') && req.headers.get('sec-fetch-site') === 'same-origin')
  const s = await who(req, deps, now, 'cookie')
  // a change without a browser session (a script with a bearer or CI token, a cookie that is not a session): 401
  if (!s) return signedOut(401)
  if (!sameOrigin) return html('Not changed', s, '<h1>Not changed</h1><p>Changes must come from the console page itself.</p>', '', 403)
  if (deps.ipLimit && !(await deps.ipLimit(`console:${s.owner}`))) return fail(429, 'too many console requests; slow down', 'wait a minute', { 'retry-after': '60' })
  if (!/^application\/x-www-form-urlencoded\b/.test(req.headers.get('content-type') ?? '')) return html('Not changed', s, '<h1>Not changed</h1><p>Expected a form.</p>', '', 415)
  const raw = await req.text()
  if (raw.length > 32 * 1024) return html('Not changed', s, '<h1>Not changed</h1><p>The form is too large.</p>', '', 413)
  const f = new URLSearchParams(raw)
  const csrf = await csrfFor(deps, req)
  if (f.get('csrf') !== csrf) return html('Not changed', s, '<h1>Not changed</h1><p>This form is stale. Reload the page and try again.</p>', '', 403)
  return { s, f, csrf }
}

async function settingsPost(req: Request, url: URL, name: string, deps: Deps, now: number): Promise<Response> {
  const g = await guard(req, deps, now)
  if (g instanceof Response) return g
  const { s, f, csrf } = g
  const d = await mine(deps, s, name)
  if (!d) return html('Not found', s, `<h1>Not found</h1><p>You have no deployment named ${esc(name)}. <a href="/console">All deployments</a></p>`, '', 404)
  const done = (ok: string) => new Response(null, { status: 303, headers: { location: `/console/d/${name}?tab=${ok === 'rollback' ? 'versions' : 'settings'}&ok=${ok}`, 'cache-control': 'no-store' } })
  const again = async (err: string) => html(d.name, s, header(d, 'settings', now) + await settingsPage(deps, d, csrf, null, err), 'settings', 400)
  const action = f.get('action')
  if (action === 'secret-set') {
    const k = f.get('name') ?? ''
    if (k === CAPTURE || OTLP.includes(k)) return again(`${k} is set in Telemetry below`)
    const r = await changeSecrets(deps, d, { [k]: f.get('value') ?? '' }, [], now)
    return 'error' in r ? again(r.error) : done('secret-set')
  }
  if (action === 'secret-unset') {
    const r = await changeSecrets(deps, d, {}, [f.get('name') ?? ''], now)
    return 'error' in r ? again(r.error) : done('secret-unset')
  }
  if (action === 'capture-on' || action === 'capture-off') {
    const r = await changeSecrets(deps, d, action === 'capture-on' ? { [CAPTURE]: 'true' } : {}, action === 'capture-off' ? [CAPTURE] : [], now)
    return 'error' in r ? again(r.error) : done(action)
  }
  if (action === 'otlp-set') {
    let u: URL
    try { u = new URL(f.get('endpoint') ?? '') } catch { return again('the endpoint must be a full https:// URL') }
    if (u.protocol !== 'https:') return again('the endpoint must use https (tin.ad sends nothing over plain http)')
    if (u.hostname === ZONE || u.hostname.endsWith(`.${ZONE}`)) return again('the endpoint cannot be on tin.ad')
    const headers = (f.get('headers') ?? '').trim()
    if (headers && !/^[^=,\s]+=[^,]*(,\s*[^=,\s]+=[^,]*)*$/.test(headers)) return again('headers look like name=value,name2=value2')
    const protocol = f.get('protocol') === 'http/json' ? 'http/json' : 'http/protobuf'
    const set: Record<string, string> = { OTEL_EXPORTER_OTLP_ENDPOINT: u.toString().replace(/\/$/, ''), OTEL_EXPORTER_OTLP_PROTOCOL: protocol }
    if (headers) set.OTEL_EXPORTER_OTLP_HEADERS = headers
    const r = await changeSecrets(deps, d, set, headers ? [] : ['OTEL_EXPORTER_OTLP_HEADERS'], now)
    return 'error' in r ? again(r.error) : done('otlp-set')
  }
  if (action === 'otlp-unset') {
    const r = await changeSecrets(deps, d, {}, OTLP, now)
    return 'error' in r ? again(r.error) : done('otlp-unset')
  }
  if (action === 'rollback') {
    const r = await rollback(deps, d, Number(f.get('version')), now)
    return 'error' in r ? again(r.error) : done('rollback')
  }
  if (action === 'delete') {
    if (f.get('confirm') !== d.name) return again(`type ${d.name} exactly to delete it`)
    await removeDeployment(deps, d.name)
    return new Response(null, { status: 303, headers: { location: '/console?deleted=1', 'cache-control': 'no-store' } })
  }
  return again('unknown action')
}

// ---- account: sessions, CI tokens, usage ---------------------------------------------------------------------

const sid = (hash: string) => hash.slice(0, 16)
const ago = (ms: number | undefined, now: number) => (ms ? fmtAgo(new Date(ms).toISOString(), now) : '—')
const day = (ms: number) => new Date(ms).toISOString().slice(0, 10)

async function accountPage(deps: Deps, s: Session, req: Request, csrf: string, ok: string | null, err: string | null, newToken: string | null, now: number): Promise<string> {
  const mineHash = await sha256(cookie(req, COOKIE) ?? '')
  const all = (await deps.store.sessionsOf(s.owner)).filter((x) => x.expiresAt > now)
  const people = all.filter((x) => x.kind !== 'ci')
  const tokens = all.filter((x) => x.kind === 'ci')
  const ds = await deps.store.byOwner(s.owner)
  const L = deps.limits ?? DEFAULT_LIMITS
  const hid = (action: string) => `<input type="hidden" name="csrf" value="${csrf}"><input type="hidden" name="action" value="${action}">`
  const today = deps.obs ? await Promise.all(ds.map((d) => deps.obs!.percentiles(d.name, Date.parse(`${day(now)}T00:00:00Z`)))) : []
  const reqToday = today.reduce((a, p) => a + p.n, 0)
  const msgs: Record<string, string> = { revoked: 'Revoked.', 'revoked-all': 'Signed out everywhere else.', 'token-revoked': 'Token revoked.' }
  return `<h1>Account</h1>${ok && msgs[ok] ? `<p class="ok" role="status">${msgs[ok]}</p>` : ''}${err ? `<p class="err" role="alert">${esc(err)}</p>` : ''}
${newToken ? `<p class="ok" role="status">Your new CI token, shown once:</p><pre><code>${esc(newToken)}</code></pre>` : ''}
<dl class="kv"><dt>Signed in as</dt><dd>@${esc(s.login)} <span class="m">(${esc(s.owner)})</span></dd>
<dt>Deployments</dt><dd>${ds.length} of ${L.maxOwnedPerOwner} kept</dd><dt>Requests today</dt><dd>${fmtInt(reqToday)}</dd></dl>
<h2>Sessions</h2>
<table><thead><tr><th scope="col">Where</th><th scope="col" class="hide-s">Signed in</th><th scope="col">Last seen</th><th scope="col">Expires</th><th scope="col"><span class="vh">Revoke</span></th></tr></thead><tbody>
${people.map((x) => `<tr><td>${x.kind === 'web' ? 'Browser' : 'tin login'}${x.hash === mineHash ? ' <span class="m">this browser</span>' : ''}</td><td class="hide-s">${day(x.createdAt)}</td><td>${ago(x.lastSeen, now)}</td><td>${day(x.expiresAt)}</td>
<td>${x.hash === mineHash ? '' : `<form class="i" method="post" action="/console/account">${hid('revoke')}<input type="hidden" name="id" value="${sid(x.hash)}"><button class="x" type="submit">Revoke</button></form>`}</td></tr>`).join('\n')}</tbody></table>
${people.length > 1 ? `<form class="s" method="post" action="/console/account">${hid('revoke-all')}<button class="x" type="submit">Sign out everywhere else</button></form>` : ''}
<h2>CI tokens</h2>
<p><code>TIN_SESSION=&lt;token&gt; tin deploy app.tin</code></p>
${tokens.length ? `<table><thead><tr><th scope="col">Name</th><th scope="col">Can</th><th scope="col">Deployments</th><th scope="col" class="hide-s">Last used</th><th scope="col">Expires</th><th scope="col"><span class="vh">Revoke</span></th></tr></thead><tbody>
${tokens.map((x) => `<tr><td>${esc(x.label ?? '')}</td><td>${x.scope === 'deploy' ? 'read + deploy' : 'read'}</td><td>${x.names ? x.names.map((n) => `<code>${esc(n)}</code>`).join(' ') : 'all'}</td><td class="hide-s">${ago(x.lastSeen, now)}</td><td>${day(x.expiresAt)}</td>
<td><form class="i" method="post" action="/console/account">${hid('token-revoke')}<input type="hidden" name="id" value="${sid(x.hash)}"><button class="x" type="submit" aria-label="Revoke ${esc(x.label ?? '')}">Revoke</button></form></td></tr>`).join('\n')}</tbody></table>` : '<p>No CI tokens.</p>'}
<form class="s" method="post" action="/console/account" autocomplete="off">${hid('token-create')}<label>Name<input name="label" required maxlength="60" placeholder="github-actions"></label>
<label>Can<select name="scope"><option value="read">read</option><option value="deploy">read + deploy</option></select></label>
<label>Deployment<select name="names"><option value="">all</option>${ds.map((d) => `<option value="${esc(d.name)}">${esc(d.name)}</option>`).join('')}</select></label>
<label>Expires in<select name="days"><option value="30">30 days</option><option value="90" selected>90 days</option><option value="365">1 year</option></select></label><button class="go" type="submit">Create token</button></form>`
}

const MAX_TOKENS = 20

async function makeToken(deps: Deps, s: Session, label: string, scope: string, names: string[] | null, days: number, now: number): Promise<{ token: string } | { error: string }> {
  label = label.trim()
  if (!label || label.length > 60 || !/^[\w .:/@-]+$/.test(label)) return { error: 'give the token a short name (letters, digits, spaces, . : / @ - _)' }
  if (scope !== 'read' && scope !== 'deploy') return { error: 'scope is read or deploy' }
  if (![30, 90, 365].includes(days)) return { error: 'expiry is 30, 90 or 365 days' }
  const owned = new Set((await deps.store.byOwner(s.owner)).map((d) => d.name))
  if (names && !names.every((n) => owned.has(n))) return { error: 'you can only scope a token to deployments you own' }
  const live = (await deps.store.sessionsOf(s.owner)).filter((x) => x.kind === 'ci' && x.expiresAt > now)
  if (live.length >= MAX_TOKENS) return { error: `at most ${MAX_TOKENS} CI tokens; revoke one first` }
  const token = newCiToken()
  await deps.store.putSession(await sha256(token), { owner: s.owner, login: s.login, createdAt: now, expiresAt: now + days * DAY, kind: 'ci', label, scope, names })
  return { token }
}

async function revoke(deps: Deps, s: Session, id: string, kind: 'person' | 'ci'): Promise<boolean> {
  const x = (await deps.store.sessionsOf(s.owner)).find((y) => sid(y.hash) === id && (kind === 'ci' ? y.kind === 'ci' : y.kind !== 'ci'))
  if (!x) return false
  await deps.store.deleteSession(x.hash)
  return true
}

async function accountPost(req: Request, deps: Deps, now: number): Promise<Response> {
  const g = await guard(req, deps, now)
  if (g instanceof Response) return g
  const { s, f, csrf } = g
  const done = (ok: string) => new Response(null, { status: 303, headers: { location: `/console/account?ok=${ok}`, 'cache-control': 'no-store' } })
  const again = async (err: string | null, tok: string | null = null) => html('Account', s, await accountPage(deps, s, req, csrf, null, err, tok, now), 'account', err ? 400 : 200)
  const action = f.get('action')
  const mineHash = await sha256(cookie(req, COOKIE) ?? '')
  if (action === 'revoke') return (await revoke(deps, s, f.get('id') ?? '', 'person')) ? done('revoked') : again('no such session')
  if (action === 'token-revoke') return (await revoke(deps, s, f.get('id') ?? '', 'ci')) ? done('token-revoked') : again('no such token')
  if (action === 'revoke-all') {
    for (const x of await deps.store.sessionsOf(s.owner)) if (x.kind !== 'ci' && x.hash !== mineHash) await deps.store.deleteSession(x.hash)
    return done('revoked-all')
  }
  if (action === 'token-create') {
    const r = await makeToken(deps, s, f.get('label') ?? '', f.get('scope') ?? '', f.get('names') ? [f.get('names')!] : null, Number(f.get('days')), now)
    // shown once, in this response (no redirect: the token must not land in a URL or history)
    return 'error' in r ? again(r.error) : again(null, r.token)
  }
  return again('unknown action')
}

/** JSON for the CLI: GET /v1/sessions, DELETE /v1/sessions/:id, GET/POST /v1/tokens, DELETE /v1/tokens/:id (a person's session only). */
async function accountApi(req: Request, url: URL, what: 'sessions' | 'tokens', id: string | undefined, deps: Deps, now: number): Promise<Response> {
  const s = await who(req, deps, now, 'bearer')
  if (!s) return fail(401, 'needs a tin.ad session', 'run `tin login`')
  if (s.kind === 'ci') return fail(403, 'CI tokens cannot manage sessions or tokens', 'sign in with `tin login`')
  const t = bearerSession(req)!
  const me = await sha256(t)
  const view = (x: Session & { hash: string }) => ({ id: sid(x.hash), kind: x.kind ?? 'cli', current: x.hash === me, createdAt: new Date(x.createdAt).toISOString(), expiresAt: new Date(x.expiresAt).toISOString(), lastSeen: x.lastSeen ? new Date(x.lastSeen).toISOString() : null, ...(x.kind === 'ci' ? { label: x.label, scope: x.scope, deployments: x.names ?? 'all' } : {}) })
  const list = (await deps.store.sessionsOf(s.owner)).filter((x) => x.expiresAt > now && (what === 'tokens' ? x.kind === 'ci' : x.kind !== 'ci'))
  if (req.method === 'GET' && !id) return json({ [what]: list.map(view) }, 200, { 'cache-control': 'no-store' })
  if (req.method === 'DELETE' && id) return (await revoke(deps, s, id, what === 'tokens' ? 'ci' : 'person')) ? json({ revoked: id }) : fail(404, `no ${what === 'tokens' ? 'token' : 'session'} ${id}`)
  if (req.method === 'POST' && what === 'tokens' && !id) {
    let b: any = null
    try { b = await req.json() } catch {}
    if (!b || typeof b !== 'object') return fail(400, 'body must be JSON {"label": "ci", "scope": "read"|"deploy", "deployments": ["name"] | "all", "days": 30|90|365}')
    const names = b.deployments === undefined || b.deployments === 'all' ? null : Array.isArray(b.deployments) ? b.deployments.map(String) : null
    const r = await makeToken(deps, s, String(b.label ?? ''), String(b.scope ?? 'read'), names, Number(b.days ?? 90), now)
    return 'error' in r ? fail(400, r.error) : json({ token: r.token, note: 'shown once' }, 201, { 'cache-control': 'no-store' })
  }
  return fail(405, `${req.method} not allowed on ${url.pathname}`)
}

// ---- operator ----------------------------------------------------------------------------------------------

import type { OpsNumbers } from './ops.ts'

function opsPage(n: OpsNumbers, csrf: string, ok: string | null, err: string | null, now: number): string {
  const hid = (action: string) => `<input type="hidden" name="csrf" value="${csrf}"><input type="hidden" name="action" value="${action}">`
  const today = n.caps[n.caps.length - 1]
  return `<h1>Operator</h1>${ok === 'killed' ? '<p class="ok" role="status">Taken down.</p>' : ok === 'restored' ? '<p class="ok" role="status">Restored.</p>' : ''}${err ? `<p class="err" role="alert">${esc(err)}</p>` : ''}
<dl class="kv"><dt>Deployments</dt><dd>${fmtInt(n.deployments)} <span class="m">(${fmtInt(n.owned)} kept by ${fmtInt(n.accounts)} account${n.accounts === 1 ? "" : "s"}, ${fmtInt(n.anonLive)} anonymous live)</span></dd>
<dt>Caps hit today</dt><dd>${fmtInt(today.ip)} per-address · ${fmtInt(today.anon)} anonymous daily · ${fmtInt(today.global)} platform daily</dd></dl>
<h2>Last 7 days</h2><table><thead><tr><th scope="col">Day (UTC)</th><th scope="col" class="n">New deployments</th><th scope="col" class="n">Requests</th><th scope="col" class="n">Errors</th></tr></thead><tbody>
${n.days.map((d) => `<tr><td>${d.day}</td><td class="n">${fmtInt(d.created)}</td><td class="n">${fmtInt(d.requests)}</td><td class="n${d.errors ? ' bad' : ''}">${fmtInt(d.errors)}</td></tr>`).join('')}</tbody></table>
<h2>Top deployments, 24 h</h2>${n.top.length ? `<table><thead><tr><th scope="col">Name</th><th scope="col">Owner</th><th scope="col" class="n">Requests</th><th scope="col" class="n">Errors</th><th scope="col"><span class="vh">State</span></th></tr></thead><tbody>
${n.top.map((t) => `<tr><td><a href="https://${esc(t.name)}.${ZONE}/">${esc(t.name)}</a></td><td>${esc(t.owner)}</td><td class="n">${fmtInt(t.requests)}</td><td class="n${t.errors ? ' bad' : ''}">${fmtInt(t.errors)}</td><td>${t.killed ? '<span class="bad">taken down</span>' : ''}</td></tr>`).join('')}</tbody></table>` : '<p>No requests.</p>'}
<h2>Abuse reports</h2>${n.reports.length ? `<table><tbody>${n.reports.map((r) => `<tr><td class="n">${new Date(r.at).toISOString().slice(0, 16).replace('T', ' ')}</td><td><code>${esc(r.url)}</code><span class="m">${esc(r.reason.slice(0, 300))}</span></td></tr>`).join('')}</tbody></table>` : '<p>None.</p>'}
<h2>Take down</h2>
<form class="s" method="post" action="/console/ops" autocomplete="off">${hid('kill')}<label>Deployment<input name="name" required pattern="[a-z0-9-]{1,63}" spellcheck="false"></label><label>Reason (shown publicly)<input class="wide" name="reason" required maxlength="200"></label><button class="p" type="submit">Take down</button></form>
${n.killed.length ? `<table><thead><tr><th scope="col">Taken down</th><th scope="col">Owner</th><th scope="col">Reason</th><th scope="col"><span class="vh">Restore</span></th></tr></thead><tbody>${n.killed.map((k) => `<tr><td>${esc(k.name)} <span class="m">${fmtAgo(new Date(k.at).toISOString(), now)}</span></td><td>${esc(k.owner)}</td><td>${esc(k.reason)}</td><td><form class="i" method="post" action="/console/ops">${hid('restore')}<input type="hidden" name="name" value="${esc(k.name)}"><button type="submit">Restore</button></form></td></tr>`).join('')}</tbody></table>` : ''}`
}

async function opsPost(req: Request, deps: Deps, now: number): Promise<Response> {
  const g = await guard(req, deps, now)
  if (g instanceof Response) return g
  const { s, f, csrf } = g
  if (s.owner !== OPERATOR || s.kind === 'ci' || !deps.ops) return html('Not found', s, '<h1>Not found</h1><p><a href="/console">All deployments</a></p>', '', 404)
  const again = async (err: string) => html('Operator', s, opsPage(await deps.ops!.numbers(now), csrf, null, err, now), 'ops', 400)
  const d = await deps.store.get(f.get('name') ?? '')
  if (!d) return again(`no deployment ${f.get('name') ?? ''}`)
  const action = f.get('action')
  if (action === 'kill') {
    const reason = (f.get('reason') ?? '').trim().slice(0, 200)
    if (!reason) return again('give a reason; it is shown to everyone who opens the deployment')
    await deps.store.put({ ...d, killed: { at: now, reason } })
  } else if (action === 'restore') await deps.store.put({ ...d, killed: null })
  else return again('unknown action')
  return new Response(null, { status: 303, headers: { location: `/console/ops?ok=${action === 'kill' ? 'killed' : 'restored'}`, 'cache-control': 'no-store' } })
}
export const tracePageForTest = tracePage
