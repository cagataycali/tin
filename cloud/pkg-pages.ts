// tin.ad/pkg: the registry's pages, rendered by the Worker from the same store as the API (cloud/pkg.ts). One script, the
// theme (site/theme.mjs, served by the Worker at PKG_THEME_PATH); one inline stylesheet (the site's design,
// cloud/design.ts); every value escaped. README markdown is rendered with raw HTML off and links limited to http(s), so
// a package can't put script or a javascript: link on tin.ad.

import { moduleHtml, type DocModule } from '../src/doc.ts'
import { capNames } from '../src/caps.ts'
import { compare, mustVersion } from '../src/pkg-semver.ts'
import { latestOf, validName, type PkgDeps, type PkgVersionRow } from './pkg.ts'
import { OPEN_SOURCE, REPO, header, footer } from '../site/chrome.mjs'
import { DESIGN_CSS } from './design.ts'
import { canny } from '../site/canny.mjs'
import { themeHead } from '../site/theme.mjs'

/** Where the Worker serves the theme script on tin.ad (cloud/platform.ts): the registry's pages and the fallback landing. */
export const PKG_THEME_PATH = '/pkg/theme.js'

/** Tin's own repository until it is public (OPEN_SOURCE, site/chrome.mjs): named, not linked (the link would answer 404). */
const unlisted = (repo: string) => !OPEN_SOURCE && (repo + '/').toLowerCase().startsWith(REPO.toLowerCase() + '/')

const esc = (s: string) => String(s).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;').replace(/'/g, '&#39;')
const href = (name: string) => `/pkg/${name.split('/').map(encodeURIComponent).join('/')}`

// after the shared design (cloud/design.ts): what only the registry's pages need
const CSS = `${DESIGN_CSS}
.wrap{max-width:var(--wide);margin:0 auto;padding:0 32px 64px}
main h1{font-size:var(--s4);margin:32px 0 16px;overflow-wrap:anywhere}h1+.lede{margin-top:-8px}
.lede{color:var(--mute);margin:0 0 24px}
.top{display:flex;flex-wrap:wrap;align-items:center;gap:16px 32px;margin:0 0 24px}.top>div{flex:1 1 20rem;min-width:0}.top :is(p,div):last-child{margin-bottom:0}
.plate{margin:0 0 24px;padding:24px;background:var(--panel);border:var(--edge);border-radius:var(--r);box-shadow:var(--lift)}
form.search{display:flex;gap:8px;margin:0 0 32px}form.search input{flex:1;min-width:0;min-height:44px;padding:0 20px;border:2px solid var(--mute);border-radius:999px;background:var(--panel)}
.add{display:flex;margin:16px 0}.add pre{margin:0;flex:1;min-width:0}
:is(.wrap,.grid>div)>h2{position:relative;font-size:var(--s3);margin:48px 0 16px;padding-top:24px}
:is(.wrap,.grid>div)>h2::before,:is(.wrap,.grid>div)>h2::after{content:"";position:absolute;top:-4px;left:12px;right:0;height:8px;background:var(--ink-line);mask:var(--track)}
:is(.wrap,.grid>div)>h2::after{top:-8px;left:0;width:16px;height:16px;border:var(--edge);border-radius:50%;background:var(--bubble);mask:none}
.chips{display:flex;flex-wrap:wrap;gap:8px 12px;margin:8px 0 0;padding:0;list-style:none}.chips li{margin:0}
.chip{display:inline-block;padding:0 8px;border:var(--edge);border-radius:var(--r-s);font:700 var(--s1)/1.6 var(--mono);transform:rotate(-2deg)}.chip:nth-child(even){transform:rotate(1.5deg)}
.chip.cap{background:var(--sun);color:var(--on-fill)}.chip.wait{background:var(--heat);color:var(--on-heat)}.chip.pure,.chip.ok{border-color:currentColor;background:var(--panel);color:var(--ok)}
.grid{display:grid;grid-template-columns:minmax(0,1fr) 17rem;gap:40px}@media (max-width:52rem){.grid{grid-template-columns:minmax(0,1fr)}}
aside dl{margin:40px 0 0;padding:16px 20px;background:var(--panel);border:var(--edge);border-radius:var(--r);box-shadow:var(--lift);font-size:var(--s1)}aside dt{color:var(--mute);margin-top:12px}aside dt:first-child{margin-top:0}aside dd{margin:4px 0 0;overflow-wrap:anywhere}
aside table{margin:0;border:0;background:none}aside td{padding:4px 16px 4px 0}
.list{list-style:none;padding:0;margin:0;background:var(--panel);border:var(--edge);border-radius:var(--r)}.list li{margin:0;padding:16px 20px;border-bottom:1px solid var(--rule)}.list li:last-child{border:0}.list a.name{font-weight:800;text-decoration:none}.list .meta{color:var(--mute);font-size:var(--s1)}
.yanked{color:var(--mute)}.readme h1,.readme h2,.readme h3{margin:24px 0 8px;font-size:var(--s2)}
.tin-doc h2,.tin-doc h3{font-size:var(--s2)}.tin-doc h3{margin:24px 0 4px}.tin-doc .kind{font:600 .6875rem var(--mono);text-transform:uppercase;color:var(--mute);margin-right:8px}
.tin-doc .members{margin-left:16px;border-left:2px solid var(--rule);padding-left:16px}.tin-doc .toc{columns:2;padding-left:20px}.tin-doc a.anchor{color:inherit;text-decoration:none}
.note{color:var(--mute);font-size:var(--s1)}
@media (max-width:480px){.wrap{padding:0 16px 48px}.plate{padding:16px}}`

/** `path` is the page's own address on tin.ad: it gets a canonical link and a share card (the home page's image). */
function page(title: string, body: string, description = 'Tin packages: source you can read, capabilities the compiler checked, versions that never change.', path?: string): Response {
  // every code block can scroll sideways, so every one is keyboard-reachable
  const main = body.replace(/<pre(?![^>]*\btabindex=)/g, '<pre tabindex="0"')
  const url = path ? `https://tin.ad${path}` : ''
  const share = path ? `\n<link rel="canonical" href="${esc(url)}">${[['og:type', 'website'], ['og:site_name', 'Tin'], ['og:title', title], ['og:description', description], ['og:url', url], ['og:image', 'https://tin.ad/og/index.png'], ['og:image:width', '1200'], ['og:image:height', '630']].map(([k, v]) => `<meta property="${k}" content="${esc(v)}">`).join('')}<meta name="twitter:card" content="summary_large_image">` : ''
  const html = `<!doctype html>
<html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">${themeHead(PKG_THEME_PATH)}
<title>${esc(title)}</title><meta name="description" content="${esc(description)}">${share}<link rel="preload" href="/docs/fonts/recursive.woff2" as="font" type="font/woff2" crossorigin><link rel="preload" href="/docs/fonts/recursive-mono.woff2" as="font" type="font/woff2" crossorigin><style>${CSS}</style></head>
<body><a class="skip" href="#main">Skip to content</a>
${header({ section: 'Packages' })}
<main id="main" class="wrap">${main}</main>
${footer({ extra: [['API', '/pkg/v1']] })}
</body></html>`
  return new Response(html, { headers: { 'content-type': 'text/html; charset=utf-8', 'content-security-policy': "default-src 'none'; script-src 'self'; style-src 'unsafe-inline'; font-src 'self'; img-src 'self' data:; form-action 'self'; base-uri 'none'; frame-ancestors 'none'", 'x-content-type-options': 'nosniff', 'cache-control': 'public, max-age=60, no-transform' } }) // no-transform: the zone must not inject its analytics beacon (our CSP refuses it, a console error)
}

const notFound = (what: string) => {
  const r = page('Not found · tin packages', `<h1>Not found</h1><div class="top plate">${canny('empty')}<div><p>${esc(what)}</p><p><a href="/pkg">Search packages</a></p></div></div>`)
  return new Response(r.body, { status: 404, headers: r.headers })
}

/** README markdown: headings, paragraphs, lists, fenced code, inline code/bold/links. Everything escaped first. */
export function readmeHtml(md: string): string {
  const inline = (s: string) =>
    esc(s)
      .replace(/!\[([^\]]*)\]\([^)]*\)/g, '$1')
      .replace(/`([^`]+)`/g, '<code>$1</code>')
      .replace(/\*\*([^*]+)\*\*/g, '<strong>$1</strong>')
      .replace(/\[([^\]]+)\]\((https?:\/\/[^)\s"]+)\)/g, '<a href="$2" rel="nofollow ugc">$1</a>')
  const out: string[] = []
  const lines = md.replace(/\r/g, '').split('\n')
  let para: string[] = []
  let list: string[] = []
  const flush = () => {
    if (para.length) out.push(`<p>${inline(para.join(' '))}</p>`)
    if (list.length) out.push(`<ul>${list.map((l) => `<li>${inline(l)}</li>`).join('')}</ul>`)
    para = []
    list = []
  }
  for (let i = 0; i < lines.length; i++) {
    const l = lines[i]
    if (/^```/.test(l)) {
      flush()
      const code: string[] = []
      for (i++; i < lines.length && !/^```/.test(lines[i]); i++) code.push(lines[i])
      out.push(`<pre><code>${esc(code.join('\n'))}</code></pre>`)
    } else if (/^#{1,6}\s/.test(l)) {
      flush()
      const level = Math.min(3, l.match(/^#+/)![0].length + 1)
      out.push(`<h${level}>${inline(l.replace(/^#+\s*/, ''))}</h${level}>`)
    } else if (/^\s*[-*]\s+/.test(l)) {
      if (para.length) flush()
      list.push(l.replace(/^\s*[-*]\s+/, ''))
    } else if (!l.trim()) flush()
    else {
      if (list.length) flush()
      para.push(l.trim())
    }
  }
  flush()
  return out.join('\n')
}

/** github.com/<owner>/… where owner is the publisher's login: shown as a fact, the rest of the link is the publisher's claim. */
const ownsRepo = (repo: string, login: string) => (/^https:\/\/github\.com\/([^/]+)\//i.exec(repo + '/')?.[1] ?? '').toLowerCase() === login.toLowerCase()

// approve: the package asks a person before a guarded call, the one capability that wears tomato (it waits for a yes)
const capChips = (caps: string[]) => caps.length ? caps.map((c) => `<li class="chip cap${c === 'approve' ? ' wait' : ''}">${esc(c)}</li>`).join('') : '<li class="chip pure">pure: no capabilities</li>'
/** Only what the version builds for: the page lists no target it cannot run (the signed record keeps the reasons). */
const targetChips = (t: Record<string, true | string>) =>
  Object.entries(t).filter(([, v]) => v === true).map(([k]) => `<li class="chip ok">${esc(k)} ✓</li>`).join('')

function searchForm(q = '') {
  return `<form class="search" action="/pkg" method="get" role="search"><label class="skip" for="q">Search packages</label><input id="q" name="q" value="${esc(q)}" placeholder="Search packages" autocomplete="off"><button class="go">Search</button></form>`
}

export async function pkgPage(url: URL, p: PkgDeps | undefined): Promise<Response> {
  if (!p) return notFound('The package registry is not configured on this server.')
  let path: string
  try { path = decodeURIComponent(url.pathname).replace(/\/+$/, '') } catch { return notFound('That address is not valid.') }
  if (path === '/pkg') {
    const q = (url.searchParams.get('q') ?? '').trim().toLowerCase().slice(0, 100)
    const results = await p.store.search(q, 50, 0)
    const list = results.length
      ? `<ul class="list">${results.map((r) => `<li><a class="name" href="${href(r.name)}">${esc(r.name)}</a> <span class="meta">${esc(r.latest)}</span><div>${esc(r.description)}</div></li>`).join('')}</ul>`
      : `<div class="top plate">${canny('empty')}<p>${q ? `No packages match “${esc(q)}”.` : 'No packages yet.'}</p></div>`
    // the index: cans on a pantry shelf beside the title; a search keeps its query as the title
    const intro = q ? `<h1>“${esc(q)}”</h1>` : `<div class="top"><div><h1>Tin packages</h1><p class="lede">Source you can read, capabilities the compiler checked, versions that never change.</p></div>${canny('shelf')}</div>`
    return page(q ? `${q} · tin packages` : 'tin packages', `${intro}${searchForm(q)}${list}<h2>Publish</h2><pre><code>tin publish</code></pre>`, undefined, '/pkg')
  }
  const scope = /^\/pkg\/@([a-z0-9][a-z0-9-]{0,38})$/.exec(path)
  if (scope) {
    const results = (await p.store.search(`@${scope[1]}/`, 50, 0)).filter((r) => r.name.startsWith(`@${scope[1]}/`))
    if (!results.length) return notFound(`@${scope[1]} has not published anything yet.`)
    return page(`@${scope[1]} · tin packages`, `<h1>@${esc(scope[1])}</h1><p class="lede">${results.length} package${results.length === 1 ? '' : 's'}</p><ul class="list">${results.map((r) => `<li><a class="name" href="${href(r.name)}">${esc(r.name)}</a> <span class="meta">${esc(r.latest)}</span><div>${esc(r.description)}</div></li>`).join('')}</ul>`, `Tin packages published by @${scope[1]}.`, `/pkg/@${scope[1]}`)
  }
  const name = path.slice('/pkg/'.length)
  if (!validName(name)) return notFound(`No package is called ${name}.`)
  const rows = await p.store.versions(name)
  if (!rows.length) return notFound(`No package is called ${name}.`)
  const want = url.searchParams.get('v')
  const v: PkgVersionRow | undefined = want ? rows.find((r) => r.version === want) : latestOf(rows) ?? undefined
  if (!v) return notFound(`${name} has no version ${want}.`)
  const sorted = [...rows].sort((a, b) => compare(mustVersion(b.version), mustVersion(a.version)))
  const login = v.publisherLogin.toLowerCase()
  const repo = /^https:\/\//.test(v.manifest.repository) ? v.manifest.repository : v.provenance.repository ?? ''
  const deps = Object.entries(v.manifest.deps)
  const docs = (Array.isArray(v.docs) ? (v.docs as DocModule[]) : []).filter((m) => m.items.length)
  const body = `<h1>${esc(name)}</h1>
<p class="lede">${esc(v.description || 'No description.')}</p>
<div class="add"><pre aria-label="Add it to your project"><code>tin add ${esc(name)}</code></pre></div>
${v.yankedAt !== null ? `<p class="note">${esc(v.version)} is yanked${v.yankReason ? `: ${esc(v.yankReason)}` : ''}. New installs do not pick it; projects that locked it keep working.</p>` : ''}
<div class="grid"><div>
<h2 id="reach">Can reach</h2><ul class="chips" aria-labelledby="reach">${capChips(capNames(v.caps))}</ul>
<h2 id="targets">Works on</h2><ul class="chips" aria-labelledby="targets">${targetChips(v.targets)}</ul>
${v.readme ? `<h2>README</h2><div class="readme">${readmeHtml(v.readme)}</div>` : ''}
${docs.length ? `<h2>API</h2>${docs.map((m) => moduleHtml(m)).join('\n')}` : ''}
</div><aside aria-label="About this package"><dl>
<dt>Version</dt><dd>${esc(v.version)}${v === latestOf(rows) ? ' (latest)' : ''}</dd>
<dt>Published</dt><dd>${esc(new Date(v.publishedAt).toISOString().slice(0, 10))} by @${esc(login)}</dd>
${v.manifest.license ? `<dt>License</dt><dd>${esc(v.manifest.license)}</dd>` : ''}
${repo ? `<dt>Source <span class="note">(stated by the publisher)</span></dt><dd>${unlisted(repo) ? esc(repo.replace(/^https:\/\//, '')) : `<a href="${esc(repo)}" rel="nofollow ugc">${esc(repo.replace(/^https:\/\//, ''))}</a>`}${v.provenance.commit ? `<br><code>${esc(v.provenance.commit.slice(0, 12))}</code>` : ''}${ownsRepo(repo, login) ? `<br><span class="note">the repository's owner is @${esc(login)}</span>` : `<br><span class="note">not a repository of @${esc(login)}</span>`}</dd>` : ''}
<dt>Archive</dt><dd><code title="${esc(v.sha256)}">sha256 ${esc(v.sha256.slice(0, 12))}…</code><br>${(v.size / 1024).toFixed(1)} KB, signed by tin.ad</dd>
${deps.length ? `<dt>Needs</dt><dd>${deps.map(([d, r]) => `<a href="${href(d)}">${esc(d)}</a> ${esc(r)}`).join('<br>')}</dd>` : ''}
<dt>Versions</dt><dd><table><tbody>${sorted.map((r) => `<tr${r.yankedAt !== null ? ' class="yanked"' : ''}><td><a href="${href(name)}?v=${encodeURIComponent(r.version)}">${esc(r.version)}</a></td><td>${r.yankedAt !== null ? 'yanked' : esc(new Date(r.publishedAt).toISOString().slice(0, 10))}</td></tr>`).join('')}</tbody></table></dd>
</dl></aside></div>`
  return page(`${name} · tin packages`, body, v.description || `${name}, a Tin package`, href(name))
}
