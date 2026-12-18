// Lighthouse against the bar: perf >= 98 and a11y / best practices / SEO = 100 on Home, a Chapter, a
// Reference page, the Playground and Status, mobile and desktop, with mobile LCP < 1.5 s and CLS < 0.02.
// Not part of `build` (it takes a few minutes). `npm run check:lighthouse` serves the local dist/ (run the build
// first); `npm run check:lighthouse -- https://tin.ad/docs/` checks a deployed site. Prints the failing audits for each miss.
import { readFileSync, mkdtempSync } from 'node:fs'
import { readFile, stat } from 'node:fs/promises'
import { createServer } from 'node:http'
import { tmpdir } from 'node:os'
import { join, extname } from 'node:path'
import { gzipSync } from 'node:zlib'
import { chromium } from 'playwright'

const dist = new URL('../dist/', import.meta.url).pathname
let base = process.argv[2]
let server
if (!base) {
  const types = { '.html': 'text/html; charset=utf-8', '.css': 'text/css', '.js': 'text/javascript', '.mjs': 'text/javascript', '.svg': 'image/svg+xml', '.wasm': 'application/wasm', '.json': 'application/json', '.txt': 'text/plain', '.xml': 'application/xml' }
  server = createServer(async (q, r) => {
    let f = join(dist, decodeURIComponent(q.url.split('?')[0]).replace(/^\/docs/, ''))
    try { if ((await stat(f)).isDirectory()) f = join(f, 'index.html'); // gzip text like GitHub Pages does, or Lighthouse's throttled link sees 4× the bytes the real site sends
      const body = await readFile(f), type = types[extname(f)] ?? 'application/octet-stream', zip = /text|javascript|json|svg|xml/.test(type)
      r.writeHead(200, { 'content-type': type, 'cache-control': 'max-age=600', ...(zip ? { 'content-encoding': 'gzip' } : {}) }); r.end(zip ? gzipSync(body) : body) }
    catch { r.writeHead(404, { 'content-type': 'text/html' }); r.end('not found') }
  }).listen(0)
  base = `http://localhost:${server.address().port}/docs/`
}
const env = { ...process.env, CHROME_PATH: process.env.CHROME_PATH ?? chromium.executablePath() }
const dir = mkdtempSync(join(tmpdir(), 'tin-lh-'))
const pages = (process.env.LH_PAGES ?? ',learn/thinks/,ref/language/,play/,bench/').split(',')
const bar = { performance: 98, accessibility: 100, 'best-practices': 100, seo: 100 }
const run = (args) => new Promise((ok) => { import('node:child_process').then(({ execFile }) => execFile('npx', args, { env }, () => ok())) })
let bad = 0
for (const path of pages) for (const preset of ['mobile', 'desktop']) {
  const out = join(dir, `${path.replace(/\//g, '_') || 'home'}-${preset}.json`)
  await run(['-y', 'lighthouse@12', base + path, '--quiet', '--chrome-flags=--headless=new', '--output=json', `--output-path=${out}`, ...(preset === 'desktop' ? ['--preset=desktop'] : [])])
  const r = JSON.parse(readFileSync(out, 'utf8'))
  const scores = Object.fromEntries(Object.entries(r.categories).map(([k, v]) => [k, Math.round(v.score * 100)]))
  const lcp = r.audits['largest-contentful-paint'].numericValue, cls = r.audits['cumulative-layout-shift'].numericValue
  const misses = Object.entries(bar).filter(([k, min]) => scores[k] < min).map(([k]) => k)
  if (preset === 'mobile' && lcp >= 1500) misses.push('LCP')
  if (cls >= 0.02) misses.push('CLS')
  bad += misses.length ? 1 : 0
  console.log(`${misses.length ? '✗' : '✓'} /${path} ${preset}: ${Object.entries(scores).map(([k, v]) => `${k} ${v}`).join(' · ')} · LCP ${Math.round(lcp)} ms · CLS ${cls.toFixed(3)}`)
  if (misses.length) {
    const lcpEl = r.audits['largest-contentful-paint-element']?.details?.items?.[0]?.items?.[0]?.node?.snippet
    if (lcpEl) console.log(`    LCP element: ${lcpEl.slice(0, 160)}`)
    for (const cat of misses.filter((m) => r.categories[m])) for (const ref of r.categories[cat].auditRefs) {
      const a = r.audits[ref.id]; if (ref.weight > 0 && a.score !== null && a.score < 1) console.log(`    ${cat}: ${a.id} — ${a.title}${a.displayValue ? ` (${a.displayValue})` : ''}`)
    }
  }
}
server?.close()
process.exit(bad ? 1 : 0)
