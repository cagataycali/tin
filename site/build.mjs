// Builds tin.ad (the landing page, 404 and the redirects of old addresses) into site/dist: plain HTML + one CSS file,
// and three small scripts: the theme (site/theme.mjs, on every page, in <head>), and on the home the replays of the
// hear, watch, talk and draw runs (site/media.js) and the mesh scene's steps (site/mesh.js, bundled with site/copy.js).
//   node site/build.mjs            → site/dist (deployed to the Cloudflare Pages project tin-site by `npm run site:deploy`)
// The page's one live thing is a frame of /docs/live/ (docs/src/pages/live.astro, same origin): deploy the docs first.
// Each page in site/pages/<name>.html starts with <!--meta {"title","description","path"}--> and holds only its <main> content.
// Nothing a page shows is typed by hand: code, compiler errors and outputs come from site/snippets/*.tin, compiled and
// run here with the compiler in this repo, and the version comes from package.json.
//   {{code:name}} the highlighted source · {{err:name}} the compiler's refusal (it must not compile)
//   {{play:name}} a Playground link carrying this exact program · {{copy:label}} its copy control
//   {{line:name:n}} line n of a program that compiles, highlighted, its indentation dropped
//   {{score:2b}} the Tin model's first-try score on writing Tin, from its row in docs/src/data/truth.json
//   {{version}} the version in package.json
//   {{canny:pose:size}} Canny (site/canny.mjs) in that pose, size px tall, hidden from assistive technology: the words
//   beside it say the same
//   {{media:scene}} the hear, watch, talk and draw scene (site/media.mjs) · {{perf:hear.own}} a number its runs recorded
//   {{serve:name}} what a server snippet answers the requests ASKED lists, run as tin serve runs it
//   {{bench:vsc}} a number from the newest benchmark results committed in bench/ (bench() lists them)
// <!--if open-->…<!--end--> is kept only when the repository is public, <!--if closed-->…<!--end--> only while it is not.
import { readFileSync, writeFileSync, mkdirSync, readdirSync, rmSync, existsSync, cpSync } from 'node:fs'
import { join, dirname } from 'node:path'
import { fileURLToPath } from 'node:url'
import { createHash } from 'node:crypto'
import { header, footer, OPEN_SOURCE, REPO } from './chrome.mjs'
import { THEME_JS, themeHead } from './theme.mjs'
import { canny } from './canny.mjs'
import { compile, CompileError } from '../web/node.js'
import { highlight } from '../docs/src/lib/highlight.ts'
import { meshCss, meshHtml } from './mesh.mjs'
import { mediaCss, mediaHtml, PANES, sec, msec, mb } from './media.mjs'

const here = dirname(fileURLToPath(import.meta.url))
const out = join(here, 'dist')
export const ORIGIN = 'https://tin.ad'
export { OPEN_SOURCE, REPO }
// Three small scripts of our own (theme.js applies the reader's theme, mesh.js steps the mesh scene, media.js replays the
// hear, watch, talk and draw runs); frame-src 'self' is for the demo, which is a page of its own with its own policy;
// media-src 'self' is the sound and the clip those runs heard and made (site/public/media). img-src data: is the track, an inline SVG the stylesheet masks with (docs/public/m.css --track).
export const CSP = "default-src 'none'; script-src 'self'; style-src 'self'; font-src 'self'; img-src 'self' data:; media-src 'self'; frame-src 'self'; connect-src 'self'; base-uri 'none'; form-action 'none'; frame-ancestors 'none'"
const VERSION = JSON.parse(readFileSync(join(here, '../package.json'), 'utf8')).version

/** Addresses that had a page of their own, and the page that does its job now. Both spellings of each redirect. */
export const MOVED = { '/why': '/', '/memo': '/', '/said': '/', '/about': '/', '/deploy': '/docs/ref/cloud/' }
/** Short doors to the docs: tin.ad/learn and the like, with whatever follows. */
export const DOORS_TO_DOCS = ['/start', '/learn', '/ref', '/play', '/bench']
/** Other addresses people type. */
export const SHORT = { '/console': 'https://api.tin.ad/console', '/install': '/docs/start/' }

/** A docs page that may not be written yet: its own address once it exists, until then the section that covers it. */
const PAGES_OR = { model: ['model', '/docs/model/', '/docs/ref/cli/#model'] }
export function docsHref(id) {
  const [page, own, until] = PAGES_OR[id] ?? []
  if (!page) throw new Error(`site: no docs address called ${id}`)
  const dir = join(here, '../docs/src/pages')
  return [`${page}.astro`, `${page}/index.astro`].some((f) => existsSync(join(dir, f))) ? own : until
}

const esc = (s) => String(s).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;')
const source = (name) => readFileSync(join(here, 'snippets', name + '.tin'), 'utf8')
/** A snippet compiled as `tin run` would: its imports (std/mesh) read the way the command line reads them. */
export function program(name) {
  // the std modules a snippet imports are part of the compiler
  return compile(source(name), name + '.tin')
}
/** The programs the page shows being refused: they must not compile (every other one must). */
export const REFUSED = new Set(['pay', 'arm-reply'])
const refusal = (name) => {
  try { compile(source(name), name + '.tin') } catch (e) { if (e instanceof CompileError) return e.message.trimEnd(); throw e }
  throw new Error(`site: snippets/${name}.tin compiles; the page shows it being refused`)
}

// A compiler error as three blocks: the message (wraps), the source with its carets (scrolls), the notes (wrap).
function errPanel(m) {
  const lines = m.split('\n'), quoted = (l) => /^\s*(\d+\s*)?\|/.test(l)
  const a = lines.findIndex(quoted), b = lines.length - [...lines].reverse().findIndex(quoted)
  const tone = (t) => esc(t).replace(/^error/m, '<span class="e">error</span>').replace(/\^+/g, '<span class="e">$&</span>')
  if (a < 0) return `<pre class="err msg" aria-label="compiler error"><code>${tone(m)}</code></pre>`
  const block = (ls, cls, label, f = tone) => ls.length ? `<pre class="err${cls}" aria-label="${label}"><code>${f(ls.join('\n'))}</code></pre>` : ''
  // the quoted source is highlighted like any code block; the gutter is muted, the carets are the one warm thing
  const quote = (t) => t.split('\n').map((l) => {
    const g = /^(\s*\d*\s*\|)( ?)(.*)$/.exec(l)
    if (!g) return tone(l)
    const gutter = `<span class="p">${esc(g[1])}</span>${g[2]}`
    return /^\s*\d/.test(l) ? gutter + highlight(g[3]) : gutter + tone(g[3])
  }).join('\n')
  return block(lines.slice(0, a), ' msg', 'compiler error') + block(lines.slice(a, b), '', 'the line it points at', quote) + block(lines.slice(b), ' msg', 'what to do')
}

/** The share of the held-out "writes a program that runs right" tasks a Tin model passes: the status table's own words. */
export function score(size, what = 'writes a program that compiles and prints the right output') {
  const row = JSON.parse(readFileSync(join(here, '../docs/src/data/truth.json'), 'utf8')).find((r) => r.id === 'the-tin-model-on-your-machine')
  const m = new RegExp(`Scores of tin:${size} .*?${what} (\\d+(?:\\.\\d+)?)%`).exec(row?.what ?? '')
  if (!m) throw new Error(`site: docs/src/data/truth.json no longer states the score of tin:${size}`)
  return m[1]
}

const KINDS = {
  gutter: (name) => source(name).trimEnd().split('\n').map((_, i) => i + 1).join('&#10;'),
  copy: (label) => `<button type="button" class="copy" hidden aria-label="Copy ${esc(label)}" title="Copy ${esc(label)}"><svg width="18" height="18" viewBox="0 0 18 18" fill="none" stroke="currentColor" stroke-width="1.5" aria-hidden="true"><rect x="6" y="6" width="10" height="10" rx="2"/><path d="M4 12a2 2 0 0 1-2-2V4a2 2 0 0 1 2-2h6a2 2 0 0 1 2 2"/></svg><span role="status"></span></button>`,
  code: (name) => {
    // every program shown compiles but the ones shown being refused
    if (!REFUSED.has(name)) program(name)
    return highlight(source(name).trimEnd())
  },
  err: (name) => errPanel(refusal(name)),
  // the source with one line marked: the line the gate is about ("flag:pay:5")
  flag: (name, n) => {
    if (!REFUSED.has(name)) program(name)
    return highlight(source(name).trimEnd()).split('\n').map((l, i, all) => i + 1 === Number(n) ? `<span class="flag">${l}\n</span>` : l + (i + 1 < all.length ? '\n' : '')).join('')
  },
  // one line of a program that compiles, as it stands, without its indentation ("line:moves:11")
  line: (name, n) => {
    program(name)
    const l = source(name).split('\n')[Number(n) - 1]
    if (!l?.trim()) throw new Error(`site: snippets/${name}.tin has no line ${n}`)
    return highlight(l.trim())
  },
  // what a program prints, as text inside a block the page writes
  text: (name) => esc(readFileSync(join(here, 'snippets', name + '.out'), 'utf8').trimEnd()),
  // what the program prints (site/snippets/<name>.out; tests/site.test.ts runs the program and compares)
  out: (name) => `<pre class="out" aria-label="output"><code>${esc(readFileSync(join(here, 'snippets', name + '.out'), 'utf8').trimEnd())}</code></pre>`,
  score: (size) => esc(score(size)),
  fixes: (size) => esc(score(size, 'fixes a broken program')),
  href: (id) => esc(docsHref(id)),
  // some lines of a snippet, as they stand ("voice:5-8,11-12"), a mark where lines are left out, indentation evened
  lines: (name, ranges) => {
    program(name)
    const all = source(name).split('\n')
    const parts = ranges.split(',').map((r) => { const [a, z] = r.split('-').map(Number); const some = all.slice(a - 1, z); const cut = Math.min(...some.filter((l) => l.trim()).map((l) => l.length - l.trimStart().length)); return some.map((l) => l.slice(cut)).join('\n') })
    return highlight(parts.join('\n// …\n'))
  },
  // the playground with the snippet in its editor (docs/src/pages/play.astro reads #code=)
  play: (name) => { if (!REFUSED.has(name)) program(name); return `/docs/play/#code=${Buffer.from(source(name)).toString('base64url')}` },
  // a picture of Canny beside words that say the same ("canny:no:72"): one source, site/canny.mjs
  canny: (pose, size) => canny(pose, { size: Number(size) || 96 }),
  // the hear, watch, talk and draw scene: four programs on real models and the replay of their live runs (site/media-run.mjs)
  media: () => {
    for (const p of PANES) program(p.id)
    return mediaHtml(SCENE(), (s) => highlight(s), source)
  },
  // a number from those runs, as the page writes it ("perf:hear.own"; "perf:recorded", "perf:machine")
  perf: (what) => esc(perf(what)),
  // what a server snippet answers: the requests in ASKED, sent to its handler as tin serve runs it ("serve:box-http")
  serve: async (name) => `<pre class="out wrapped" aria-label="what it answers"><code>${esc(await served(name))}</code></pre>`,
  // a number from the benchmarks committed in bench/ ("bench:vsc"); see bench() below
  bench: (what) => esc(bench(what)),
  // the animated mesh scene; what it says is what its programs said (site/mesh-run.mjs)
  mesh: () => {
    for (const f of readdirSync(join(here, 'snippets')).filter((f) => /^mesh-.*\.tin$/.test(f))) program(f.slice(0, -4))
    return meshHtml(JSON.parse(readFileSync(join(here, 'data/mesh-scene.json'), 'utf8')), (line) => highlight(line), source)
  },
}

/** The requests each server snippet on the page is shown answering, and how each answer is printed. The program runs
 *  as tin serve runs it (src/serve.ts's handler, without a socket), on the stand-in model, so the answer is its own. */
export const ASKED = {
  'box-http': { env: {}, ask: [{ path: '/hi/ada?lang=tr' }] },
  'box-mcp': { env: {}, ask: [{ path: '/mcp', rpc: { method: 'tools/list' } }, { path: '/mcp', rpc: { method: 'tools/call', params: { name: 'toF', arguments: { c: 21 } } } }] },
  // the 402's terms: who is paid, how much, on which network (a test address that holds nothing)
  'box-pay': { env: { X402_PAY_TO: '0x3C44CdDdB6a900fa2b585dd299e03d12FA4293BC' }, ask: [{ path: '/joke' }] },
}
export async function served(name) {
  const plan = ASKED[name]
  if (!plan) throw new Error(`site: no requests for snippets/${name}.tin in ASKED`)
  const { createHandler } = await import('../src/serve.ts')
  const { standInModels } = await import('../src/stand-in.ts')
  const handler = createHandler({ wasm: new WebAssembly.Module(compile(source(name), name + '.tin', { serve: true }).wasm), models: () => standInModels(), log: () => {}, env: plan.env })
  const shown = []
  for (const q of plan.ask) {
    const init = q.rpc ? { method: 'POST', headers: { 'content-type': 'application/json', accept: 'application/json' }, body: JSON.stringify({ jsonrpc: '2.0', id: 1, ...q.rpc }) } : {}
    const res = await handler.fetch(new Request('http://localhost:8080' + q.path, init))
    const body = await res.text()
    if (q.rpc) {
      const r = JSON.parse(body).result
      if (q.rpc.method === 'tools/list') shown.push(`POST /mcp  tools/list\n→ ${r.tools.map((t) => `${t.name}(${Object.entries(t.inputSchema.properties).map(([k, v]) => `${k}: ${v.type}`).join(', ')})`).join(', ')}`)
      else shown.push(`POST /mcp  tools/call ${q.rpc.params.name} ${JSON.stringify(q.rpc.params.arguments)}\n→ ${r.content.map((c) => c.text).join('')}`)
    } else if (res.status === 402) {
      const t = JSON.parse(body).accepts[0]
      shown.push(`GET ${q.path}\n→ 402 Payment Required\n${JSON.stringify({ network: t.network, amount: `${t.maxAmountRequired} (${Number(t.maxAmountRequired) / 1e6} ${t.extra.name})`, payTo: t.payTo }, null, 2)}`)
    } else shown.push(`GET ${q.path}\n→ ${res.status}\n${body.trimEnd()}`)
  }
  return shown.join('\n\n')
}

/** Numbers from the benchmarks in bench/ (the newest result files; bench/README.md tells how each ran):
 *  vsc, vsgo (the language suite's geometric mean against C, as bench/report.mjs computes it), hello, hellomb (the hello
 *  server), app (the doors app as one native file), pkgs (npm packages for every block), machine, date. */
export function bench(what) {
  const root = join(here, '..')
  const json = (p) => JSON.parse(readFileSync(join(root, p), 'utf8'))
  const newest = (dir, re) => readdirSync(join(root, dir)).filter((f) => re.test(f)).sort().at(-1)
  const featureFile = (file) => {
    const dirs = readdirSync(join(root, 'bench/features/results')).filter((d) => existsSync(join(root, 'bench/features/results', d, file))).sort()
    return `bench/features/results/${dirs.at(-1)}/${file}`
  }
  const lang = json('bench/results/latest.json')
  const geo = (key) => {
    const xs = lang.programs.filter((p) => p.name !== 'sort' && p.name !== 'hello' && p.run.c?.median && p.run[key]?.median).map((p) => p.run[key].median / p.run.c.median)
    return `${Math.exp(xs.reduce((a, x) => a + Math.log(x), 0) / xs.length).toFixed(2)}×`
  }
  const http = json(`bench/results/${newest('bench/results', /^http-.*\.json$/)}`)
  const mib = (bytes) => `${(bytes / 1048576).toFixed(1)} MiB`
  switch (what) {
    case 'vsc': return geo('tin-native')
    case 'vsgo': return geo('go')
    case 'hello': return http.lanes['tin-native'].rps.toLocaleString('en-US')
    case 'hellomb': return `${http.lanes['tin-native'].rssMB} MiB`
    case 'app': return mib(json(featureFile('doors.json')).sizes['app-tin (native executable)'])
    case 'pkgs': return String(json(featureFile('footprint.json')).install.npm.all.packages)
    case 'machine': return `${lang.machine.cpu}, ${lang.machine.os}`
    case 'date': return lang.date.slice(0, 10)
  }
  throw new Error(`site: no benchmark number called ${what}`)
}

/** What the live runs recorded (site/media-run.mjs). */
const SCENE = () => JSON.parse(readFileSync(join(here, 'data/media-scene.json'), 'utf8'))
/** One of their numbers, in the page's words: <pane>.<wall|waiting|own|cpu|rss|exe|instant>, recorded, machine. */
export function perf(what) {
  const s = SCENE()
  if (what === 'recorded') return s.recorded
  if (what === 'machine') return s.machine.replace(/, darwin$/, ', macOS')
  const [pane, key] = what.split('.')
  const d = s[pane]
  const v = key === 'instant' ? d?.instant?.wall : d?.[key]
  if (typeof v !== 'number') throw new Error(`site: site/data/media-scene.json has no ${what}`)
  return key === 'rss' || key === 'exe' ? mb(v) : key === 'wall' || key === 'waiting' ? sec(v) : msec(v)
}

const TOKEN = /\{\{(\w+)(?::([\w.-]+)(?::([\d,-]+))?)?\}\}/g
async function fill(body, file) {
  const got = new Map()
  for (const [all, kind, name, more] of body.matchAll(TOKEN)) {
    if (got.has(all)) continue
    if (kind === 'version' && !name) got.set(all, esc(VERSION))
    else if (KINDS[kind] && name) got.set(all, await KINDS[kind](name, more))
    else throw new Error(`site/pages/${file}: unknown ${all}`)
  }
  return body.replace(TOKEN, (all) => got.get(all))
}

const conditional = (s, open) => s.replace(/<!--if (open|closed)-->([\s\S]*?)<!--end-->/g, (_, when, text) => ((when === 'open') === open ? text : ''))

export function pages({ open = OPEN_SOURCE } = {}) {
  return readdirSync(join(here, 'pages')).filter((f) => f.endsWith('.html')).sort().map((f) => {
    const src = readFileSync(join(here, 'pages', f), 'utf8')
    const m = /^<!--meta (\{[\s\S]*?\})-->\n/.exec(src)
    if (!m) throw new Error(`site/pages/${f}: first line must be <!--meta {...}-->`)
    const meta = JSON.parse(m[1])
    for (const k of ['title', 'description', 'path']) if (!meta[k]) throw new Error(`site/pages/${f}: meta.${k} missing`)
    return { file: f, ...meta, body: conditional(src.slice(m[0].length), open) }
  })
}

// Every <pre> can scroll sideways, so every one is keyboard-focusable and named (axe scrollable-region-focusable).
const focusablePre = (html) => html.replace(/<pre(?![^>]*\btabindex=)([^>]*)>/g, (_, a) => `<pre tabindex="0"${/aria-label=/.test(a) ? '' : ' aria-label="code"'}${a}>`)

function layout(p, cssHref, open, jsHref, themeHref, mediaHref) {
  const url = ORIGIN + p.path
  const og = `${ORIGIN}/og/${p.file.replace(/\.html$/, '')}.png`
  return `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
${themeHead(themeHref)}
<title>${esc(p.title)}</title>
<meta name="description" content="${esc(p.description)}">
<link rel="canonical" href="${url}">
<link rel="preload" href="/docs/fonts/recursive.woff2" as="font" type="font/woff2" crossorigin>
<link rel="preload" href="/docs/fonts/recursive-mono.woff2" as="font" type="font/woff2" crossorigin>
<link rel="stylesheet" href="${cssHref}">${p.body.includes('class="media"') ? `\n<script src="${mediaHref}" defer></script>` : ''}${p.body.includes('class="mesh"') ? `\n<script src="${jsHref}" defer></script>` : ''}
<link rel="icon" href="/favicon.ico" sizes="32x32">
<link rel="icon" href="/favicon.svg" type="image/svg+xml">
<link rel="apple-touch-icon" href="/apple-touch-icon.png">
<meta property="og:type" content="website">
<meta property="og:site_name" content="Tin">
<meta property="og:title" content="${esc(p.title)}">
<meta property="og:description" content="${esc(p.description)}">
<meta property="og:url" content="${url}">
<meta property="og:image" content="${og}">
<meta property="og:image:width" content="1200">
<meta property="og:image:height" content="630">
<meta property="og:image:alt" content="${esc(p.og ?? p.title)}">
<meta name="twitter:card" content="summary_large_image">
</head>
<body>
<a class="skip" href="#main">Skip to content</a>
${header({ open })}
<main id="main" class="wrap">
${focusablePre(p.body.trim())}
</main>
${footer({ open })}
</body>
</html>
`
}

const shared = () => {
  const m = readFileSync(join(here, '../docs/public/m.css'), 'utf8')
  const dark = /^:root\s*\{[^}]*\}/m.exec(m)
  const light = /^:root\[data-theme="light"\]\s*\{[^}]*\}/m.exec(m)
  const fonts = /\/\* fonts:[\s\S]*?\/\* :fonts \*\//.exec(m)
  if (!fonts) throw new Error('docs/public/m.css: expected the fonts block (/* fonts: … */ … /* :fonts */)')
  const chrome = /\/\* chrome:[\s\S]*?\/\* :chrome \*\//.exec(m)
  if (!light || !dark) throw new Error('docs/public/m.css: expected a :root block (dark) and a :root[data-theme="light"] block (the shared tokens)')
  if (!chrome) throw new Error('docs/public/m.css: expected the chrome block (/* chrome: … */ … /* :chrome */)')
  return { light: light[0], dark: dark[0], chrome: chrome[0], fonts: fonts[0] }
}
/** The design tokens of tin.ad/docs (docs/public/m.css): its :root block (dark) and its light block, verbatim. */
export function tokens() {
  const { light, dark } = shared()
  return `/* tokens: docs/public/m.css */\n${dark}\n${light}\n`
}
/** The shared header + footer look (docs/public/m.css, from "chrome:" to ":chrome"), verbatim. */
export const chromeCss = () => shared().chrome + '\n'
/** The two web faces (docs/public/fonts, served at /docs/fonts/ for the docs and tin.ad alike), verbatim. */
export const fontCss = () => shared().fonts + '\n'

export async function build({ open = OPEN_SOURCE } = {}) {
  if (existsSync(out)) rmSync(out, { recursive: true })
  mkdirSync(out, { recursive: true })
  const all = pages({ open })
  const css = tokens() + '\n' + fontCss() + chromeCss() + readFileSync(join(here, 'site.css'), 'utf8') + meshCss() + mediaCss(SCENE())
  const js = ['copy.js', 'mesh.js'].map((f) => readFileSync(join(here, f), 'utf8')).join('\n')
  const jsName = `mesh.${createHash('sha256').update(js).digest('hex').slice(0, 10)}.js`
  const mediaJs = readFileSync(join(here, 'media.js'), 'utf8')
  const mediaName = `media.${createHash('sha256').update(mediaJs).digest('hex').slice(0, 10)}.js`
  const themeName = `theme.${createHash('sha256').update(THEME_JS).digest('hex').slice(0, 10)}.js`
  const cssName = `site.${createHash('sha256').update(css).digest('hex').slice(0, 10)}.css`
  writeFileSync(join(out, cssName), css)
  writeFileSync(join(out, jsName), js)
  writeFileSync(join(out, mediaName), mediaJs)
  writeFileSync(join(out, themeName), THEME_JS)
  for (const p of all) {
    const dest = p.path === '/404' ? join(out, '404.html') : join(out, p.path, 'index.html')
    mkdirSync(dirname(dest), { recursive: true })
    writeFileSync(dest, layout({ ...p, body: await fill(p.body, p.file) }, '/' + cssName, open, '/' + jsName, '/' + themeName, '/' + mediaName))
  }
  if (existsSync(join(here, 'public'))) cpSync(join(here, 'public'), out, { recursive: true })
  // no-transform: keeps the edge from injecting its analytics beacon, which this CSP would block anyway.
  writeFileSync(join(out, '_headers'), `/*
  Content-Security-Policy: ${CSP}
  X-Content-Type-Options: nosniff
  Strict-Transport-Security: max-age=31536000
  Referrer-Policy: strict-origin-when-cross-origin
  Cache-Control: public, max-age=300, no-transform
/site.*.css
  Cache-Control: public, max-age=31536000, immutable
/mesh.*.js
  Cache-Control: public, max-age=31536000, immutable
/media.*.js
  Cache-Control: public, max-age=31536000, immutable
/theme.*.js
  Cache-Control: public, max-age=31536000, immutable
`)
  const listed = all.filter((p) => p.path !== '/404')
  // one sitemap address for the whole of tin.ad: this site's pages, and the docs' own list (docs/scripts/markdown.mjs)
  const xml = (root, tag, urls) => `<?xml version="1.0" encoding="UTF-8"?>\n<${root} xmlns="http://www.sitemaps.org/schemas/sitemap/0.9">\n${urls.map((u) => `  <${tag}><loc>${u}</loc></${tag}>`).join('\n')}\n</${root}>\n`
  writeFileSync(join(out, 'sitemap-site.xml'), xml('urlset', 'url', listed.map((p) => ORIGIN + p.path)))
  writeFileSync(join(out, 'sitemap.xml'), xml('sitemapindex', 'sitemap', [`${ORIGIN}/sitemap-site.xml`, `${ORIGIN}/docs/sitemap.xml`]))
  // old addresses, then short doors into the docs
  const moved = Object.entries(MOVED).flatMap(([from, to]) => [`${from} ${to} 301`, `${from}/ ${to} 301`])
  const doors = DOORS_TO_DOCS.flatMap((d) => [`${d} /docs${d}/ 301`, `${d}/ /docs${d}/ 301`, `${d}/* /docs${d}/:splat 301`])
   const short = Object.entries(SHORT).flatMap(([from, to]) => [`${from} ${to} 301`, `${from}/ ${to} 301`])
  writeFileSync(join(out, '_redirects'), [...moved, ...short, ...doors, '/llms.txt /docs/llms.txt 302'].join('\n') + '\n')
  writeFileSync(join(out, 'robots.txt'), `User-agent: *\nAllow: /\nSitemap: ${ORIGIN}/sitemap.xml\n`)
  return { out, pages: all.map((p) => p.path), css: cssName }
}

if (import.meta.url === `file://${process.argv[1]}`) console.log(JSON.stringify(await build()))
