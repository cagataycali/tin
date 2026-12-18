// The template gallery: the first screen of each page template at 375 / 768 / 1440 px, light and dark, side by side
// in one index.html, so one visual system can be checked by eye.
// `npm run gallery [out-dir]` (default: tin-web-screens in the temp folder) after `npm run build`. Also checks that every
// shot is the right width (no sideways scroll) and that each template's page answered 200.
import { chromium } from 'playwright'
import { createServer } from 'node:http'
import { readFile, stat } from 'node:fs/promises'
import { mkdirSync, writeFileSync } from 'node:fs'
import { join, extname } from 'node:path'
import { tmpdir } from 'node:os'
import { themed } from '../../site/theme.mjs'

const dist = new URL('../dist/', import.meta.url).pathname
const out = process.argv[2] ?? join(tmpdir(), 'tin-web-screens')
mkdirSync(out, { recursive: true })
const types = { '.html': 'text/html', '.css': 'text/css', '.js': 'text/javascript', '.svg': 'image/svg+xml', '.wasm': 'application/wasm', '.json': 'application/json' }
const server = createServer(async (q, r) => {
  let f = join(dist, decodeURIComponent(q.url.split('?')[0]).replace(/^\/docs/, ''))
  try { if ((await stat(f)).isDirectory()) f = join(f, 'index.html'); r.writeHead(200, { 'content-type': types[extname(f)] ?? 'application/octet-stream' }); r.end(await readFile(f)) }
  catch { r.writeHead(404, { 'content-type': 'text/html' }); r.end(await readFile(join(dist, '404.html'))) }
}).listen(0)
const root = `http://localhost:${server.address().port}/docs/`

// template → the page that shows it best (and where to scroll, for templates that live inside a page)
const templates = [
  ['Home', ''], ['Chapter', 'learn/tools/'], ['Exercise', 'learn/thinks/', '#task-1'], ['Reference symbol', 'ref/std/strings/'],
  ['Reference topic', 'ref/language/'], ['Playground', 'play/'], ['Start', 'start/'], ['404', 'no-such-page/'],
]
const widths = [[375, 812], [768, 1024], [1440, 900]]
const browser = await chromium.launch()
const rows = [], bad = []
for (const [name, path, hash] of templates) {
  const cells = []
  for (const scheme of ['light', 'dark']) for (const [w, h] of widths) {
    const ctx = await themed(browser, { viewport: { width: w, height: h }, deviceScaleFactor: 1 }, scheme)
    const p = await ctx.newPage()
    const res = await p.goto(root + path, { waitUntil: 'networkidle' })
    if (name !== '404' && res.status() !== 200) bad.push(`${name}: /${path} answered ${res.status()}`)
    if (hash) await p.evaluate((h) => document.querySelector(h)?.scrollIntoView({ block: 'start' }), hash)
    await p.waitForTimeout(150)
    const sw = await p.evaluate(() => document.documentElement.scrollWidth)
    if (sw > w) bad.push(`${name} @${w} ${scheme}: ${sw}px wide`)
    const file = `${name.toLowerCase().replace(/[^a-z0-9]+/g, '-')}-${w}-${scheme}.png`
    await p.screenshot({ path: join(out, file) })
    cells.push({ file, w, scheme })
    await ctx.close()
  }
  rows.push({ name, path, cells })
}
await browser.close(); server.close()
const esc = (s) => s.replace(/&/g, '&amp;').replace(/</g, '&lt;')
writeFileSync(join(out, 'index.html'), `<!doctype html><meta charset="utf-8"><title>Tin: template gallery</title>
<style>body{font:14px/1.5 system-ui,sans-serif;margin:24px;background:#888}h1{margin:0 0 16px}section{background:#fff;border-radius:8px;padding:16px;margin:0 0 24px}
h2{margin:0 0 8px;font-size:16px}.row{display:flex;gap:16px;align-items:flex-start;overflow-x:auto}figure{margin:0}figcaption{font-size:12px;color:#555}
img{display:block;border:1px solid #ccc;height:360px;width:auto}</style>
<h1>Tin: the page templates, first screen, 375 · 768 · 1440 px, light and dark</h1>
<p>Built ${new Date().toISOString()} by docs/scripts/gallery.mjs from the local dist/. ${bad.length ? 'Problems: ' + esc(bad.join('; ')) : 'Every page answered and fits its width.'}</p>
${rows.map((r) => `<section><h2>${esc(r.name)} <small>/${esc(r.path)}</small></h2><div class="row">${r.cells.map((c) => `<figure><img src="${c.file}" alt="${esc(r.name)} at ${c.w}px, ${c.scheme}" loading="lazy"><figcaption>${c.w}px · ${c.scheme}</figcaption></figure>`).join('')}</div></section>`).join('\n')}
`)
console.log(`gallery: ${rows.length} templates × ${widths.length * 2} shots → ${out}/index.html`)
if (bad.length) { console.error('gallery: ' + bad.join('\n  ')); process.exit(1) }
