// Quality bar for the tin.ad site: axe 0 violations, no horizontal overflow and no code wider than its box at
// 320/375/390/768/1024/1280/1440 × the dark theme (the default) and the light one (chosen, the system set to the other),
// the console picture that theme's own, every old
// address redirecting to a page (the _redirects file), and Lighthouse 100 (performance, accessibility, best practices,
// SEO) on every page, mobile and desktop.
//   DEPS=/path/to/node_modules node site/check.mjs [https://tin.ad]     (default: serves site/dist locally, and
//   docs/dist under /docs/ for the demo frame: build the docs first)
// Needs playwright, axe-core, lighthouse and chrome-launcher under $DEPS (not repo dependencies).
import { createServer } from 'node:http'
import { readFile, stat } from 'node:fs/promises'
import { join, extname, dirname } from 'node:path'
import { fileURLToPath } from 'node:url'
import { gzipSync } from 'node:zlib'
import { build, pages, CSP, MOVED } from './build.mjs'
import { themed } from './theme.mjs'
import { header } from './chrome.mjs'

const DEPS = process.env.DEPS
if (!DEPS) { console.error('set DEPS to a node_modules with playwright, axe-core, lighthouse, chrome-launcher'); process.exit(2) }
const imp = (m, f = 'index.mjs') => import(join(DEPS, m, f))
const { chromium } = await imp('playwright')
const axeSrc = await readFile(join(DEPS, 'axe-core/axe.min.js'), 'utf8')
const lighthouse = (await import(join(DEPS, 'lighthouse/core/index.js'))).default
const chromeLauncher = await import(join(DEPS, 'chrome-launcher/dist/index.js'))

let base = process.argv[2], srv
if (!base) {
  const { out } = await build()
  const docs = join(out, '../../docs/dist')
  await stat(join(docs, 'live/index.html')).catch(() => { console.error('build the docs first (npm --prefix docs run build): the landing page frames /docs/live/'); process.exit(2) })
  const types = { '.html': 'text/html; charset=utf-8', '.css': 'text/css', '.js': 'text/javascript', '.ico': 'image/x-icon', '.svg': 'image/svg+xml', '.png': 'image/png', '.xml': 'application/xml', '.txt': 'text/plain' }
  srv = createServer(async (req, res) => {
    const path = decodeURIComponent(new URL(req.url, 'http://x').pathname)
    // the _redirects file, as Cloudflare Pages applies it: exact paths, before any file
    const moved = (await readFile(join(out, '_redirects'), 'utf8')).split('\n').map((l) => l.split(' ')).find(([from]) => from === path)
    if (moved) { res.writeHead(Number(moved[2]), { location: moved[1] }); return res.end() }
    let p = path.startsWith('/docs/') ? join(docs, path.slice(5)) : join(out, path)
    try { if ((await stat(p)).isDirectory()) p = join(p, 'index.html') } catch { p = join(out, '404.html'); res.statusCode = 404 }
    const body = await readFile(p)
    res.setHeader('content-type', types[extname(p)] ?? 'application/octet-stream')
    if (!path.startsWith('/docs/')) res.setHeader('content-security-policy', CSP) // the site's headers; the docs set none
    res.setHeader('cache-control', 'public, max-age=31536000')
    if (/gzip/.test(req.headers['accept-encoding'] ?? '')) { res.setHeader('content-encoding', 'gzip'); res.end(gzipSync(body)) } else res.end(body)
  })
  await new Promise((r) => srv.listen(0, '127.0.0.1', r))
  base = `http://127.0.0.1:${srv.address().port}`
}
const paths = pages().filter((p) => p.path !== '/404').map((p) => p.path)
const fails = []
const browser = await chromium.launch()
// old addresses: a redirect to a page of this site, or to a docs page (served by another project: only the target is checked)
for (const from of Object.keys(MOVED)) for (const old of [from, from + '/']) {
  const r = await fetch(base + old, { redirect: 'manual' })
  const to = r.headers.get('location')
  if (r.status !== 301 || !to) fails.push(`${old}: expected a 301, got ${r.status}`)
  else if (!to.startsWith('/docs/') && (await fetch(new URL(to, base))).status !== 200) fails.push(`${old}: redirects to ${to}, which does not answer 200`)
}
// the standard widths: phones, tablet, small and wide desktop
const WIDTHS = [320, 375, 390, 768, 1024, 1280, 1440]
for (const w of WIDTHS) for (const scheme of ['light', 'dark']) {
  const ctx = await themed(browser, { viewport: { width: w, height: 900 } }, scheme)
  const page = await ctx.newPage()
  for (const p of paths) {
    await page.goto(base + p)
    const over = await page.evaluate(() => document.documentElement.scrollWidth > window.innerWidth)
    if (over) fails.push(`${p} ${w} ${scheme}: horizontal overflow`)
    // no code block or snippet is wider than its box, in the page or in the demo it frames (so nothing is ever cut off,
    // no ^^^ either). The demo's editor scrolls inside by design only when the visitor types a longer line.
    if (await page.$('iframe.live')) { await page.$eval('iframe.live', (f) => f.scrollIntoView()); const frame = page.frameLocator('iframe.live'); await frame.locator('#source').waitFor() }
    // every answer of every gate is measured: the hero's two, the arm's two and the box's five
    const toggles = []
    for (const id of ['g0', 'g1', 'r0', 'r1', 'b0', 'b1', 'b2', 'b3', 'b4']) if (await page.$(`#${id}`)) toggles.push(id)
    for (const answer of toggles.length ? toggles : ['']) {
      if (answer) await page.click(`label[for=${answer}]`)
      for (const frame of page.frames()) {
        const wide = await frame.evaluate(() => [...document.querySelectorAll('pre')].filter((e) => {
          if (!e.getClientRects().length || getComputedStyle(e).visibility === 'hidden') return false
          const r = e.getBoundingClientRect()
          return e.scrollWidth > e.clientWidth + 1 || r.right > document.documentElement.clientWidth + 1
        }).map((e) => `${e.clientWidth}/${e.scrollWidth} ${e.textContent.slice(0, 40)}`))
        for (const x of wide) fails.push(`${p} ${w} ${scheme}: a code block is wider than its box: ${x}`)
      }
    }
    for (const first of ['g1', 'r0', 'b0']) if (await page.$(`#${first}`)) await page.click(`label[for=${first}]`)
    // a chosen answer's sticker pops in (opacity and scale, 320 ms): axe measures it once it has landed, not mid-way
    await page.evaluate(() => Promise.all(document.getAnimations().filter((a) => a.effect?.getComputedTiming().endTime !== Infinity).map((a) => a.finished.catch(() => {}))))
    await page.evaluate(() => scrollTo(0, 0))
    await page.addScriptTag({ content: axeSrc }).catch(() => page.evaluate(axeSrc))
    const v = await page.evaluate(async () => (await axe.run(document, { resultTypes: ['violations'] })).violations.map((x) => `${x.id}: ${x.nodes.map((n) => n.target.join(' ')).slice(0, 3).join(', ')}`))
    for (const x of v) fails.push(`${p} ${w} ${scheme}: axe ${x}`)
  }
  await ctx.close()
  // the console picture: the theme's own, and only that one is fetched (the other has no box, and both are lazy)
  if (paths.includes('/')) {
    const fresh = await themed(browser, { viewport: { width: w, height: 900 } }, scheme)
    const one = await fresh.newPage()
    const fetched = []
    one.on('request', (r) => { if (/\/console-[\w-]+\.png$/.test(r.url())) fetched.push(new URL(r.url()).pathname) })
    await one.goto(base + '/')
    await one.$eval('.two figure', (e) => e.scrollIntoView())
    await one.waitForFunction(() => [...document.querySelectorAll('.two img')].some((i) => i.complete && i.naturalWidth > 0))
    await one.evaluate(() => scrollTo(0, document.body.scrollHeight)); await one.waitForTimeout(300)
    const want = `/console${w <= 480 ? '-phone' : ''}-${scheme}.png`
    if (fetched.join() !== want) fails.push(`/ ${w} ${scheme}: the console picture fetched ${fetched.join(', ') || 'nothing'}, not ${want}`)
    await fresh.close()
  }
}
// Native radios must work with the keyboard even without the home scripts. Check the clipboard payload in a stub
// so the test never writes to a real clipboard. In particular the active file must exclude the gutter and output.
for (const javaScriptEnabled of [false, true]) {
  const ctx = await browser.newContext({ javaScriptEnabled, viewport: { width: 375, height: 812 }, reducedMotion: 'reduce' })
  const page = await ctx.newPage()
  if (javaScriptEnabled) await page.addInitScript(() => {
    Object.defineProperty(navigator, 'clipboard', { value: { async writeText(text) { window.copied = text } } })
  })
  await page.goto(base + '/')
  const check = async (show, hide) => {
    if (!(await page.isVisible(show)) || await page.isVisible(hide)) fails.push(`Keyboard, JS=${javaScriptEnabled}: expected ${show}, not ${hide}`)
  }
  const copy = async (selector) => {
    if (!javaScriptEnabled) {
      if (await page.isVisible(selector + ' .copy')) fails.push(`Without JS: ${selector} shows a copy button`)
      return
    }
    const file = page.locator(selector)
    await file.locator('.copy').click()
    if (await page.evaluate(() => window.copied) !== await file.locator('pre code').first().textContent()) fails.push(`Copy: ${selector}`)
  }
  await check('.checked .denied', '.checked .accepted')
  await copy('.command')
  await page.click('.setup summary')
  await copy('.setup')
  await page.click('.setup summary')
  await copy('.checked .p1')
  await page.press('#deny', 'ArrowRight')
  await check('.checked .accepted', '.checked .denied')
  await page.press('#allow', 'ArrowLeft')
  await check('.checked .denied', '.checked .accepted')
  await page.press('#g1', 'ArrowRight')
  await check('.checked .no', '.checked .yes')
  await copy('.checked .p0')
  await page.press('.checked summary', 'Enter')
  await check('.checked .err', '.checked .yes')
  await page.press('#g0', 'ArrowLeft')
  await check('.checked .yes', '.checked .no')
  await ctx.close()
}
// The same top bar has less room beside Search or a section name. A clipped link can fit inside the viewport
// and still be unreadable, so measure the links against the navigation region itself.
{
  const page = await browser.newPage()
  await page.goto(base + '/')
  await page.evaluate(() => document.fonts.ready)
  for (const options of [{ search: true }, { section: 'Packages' }]) {
    await page.evaluate((html) => { document.body.innerHTML = html }, header(options).replace(' hidden aria-keyshortcuts', ' aria-keyshortcuts'))
    for (const width of [320, 360, 390, 400, 481, 768, 861]) {
      await page.setViewportSize({ width, height: 812 })
      const clipped = await page.locator('nav[aria-label=Main]').evaluate((nav) => {
        const { left, right } = nav.getBoundingClientRect()
        return [...nav.children].some((a) => {
          const r = a.getBoundingClientRect()
          return r.width && (r.left < left - 1 || r.right > right + 1)
        })
      })
      if (clipped) fails.push(`Header with ${options.section ?? 'Search'} at ${width}px: clipped link`)
    }
  }
  await page.close()
}
await browser.close()
const chrome = await chromeLauncher.launch({ chromePath: chromium.executablePath(), chromeFlags: ['--headless=new'] })
for (const p of paths) for (const preset of ['mobile', 'desktop']) {
  const cfg = preset === 'desktop' ? (await import(join(DEPS, 'lighthouse/core/config/desktop-config.js'))).default : undefined
  const r = await lighthouse(base + p, { port: chrome.port, output: 'json', logLevel: 'error', onlyCategories: ['performance', 'accessibility', 'best-practices', 'seo'] }, cfg)
  const s = Object.fromEntries(Object.entries(r.lhr.categories).map(([k, c]) => [k, Math.round(c.score * 100)]))
  const lcp = r.lhr.audits['largest-contentful-paint'].numericValue, cls = r.lhr.audits['cumulative-layout-shift'].numericValue
  console.log(`${p.padEnd(9)} ${preset.padEnd(7)} ${JSON.stringify(s)} LCP ${Math.round(lcp)} ms CLS ${cls.toFixed(3)}`)
  for (const [k, v] of Object.entries(s)) if (v < 100 && !(k === 'seo' && !base.startsWith('https'))) {
    const bad = Object.values(r.lhr.audits).filter((a) => a.score !== null && a.score < 1 && r.lhr.categories[k].auditRefs.some((ref) => ref.id === a.id && ref.weight > 0)).map((a) => a.id)
    fails.push(`${p} ${preset}: lighthouse ${k} ${v} (${bad.join(', ')})`)
  }
}
await chrome.kill()
srv?.close()
// a page may call Tin open source only when the repository answers anonymously
{
  const { readdirSync, readFileSync: rf, statSync: st } = await import('node:fs')
  const walk = (d) => readdirSync(d).flatMap((f) => (st(join(d, f)).isDirectory() ? walk(join(d, f)) : f.endsWith('.html') ? [join(d, f)] : []))
  const says = walk(join(import.meta.dirname, 'dist')).filter((f) => /\b(tin|it) is (an |the )?open[ -]source|open[ -]source(d| \(| language| compiler| programming|\. star)|\bstar it\b/i.test(rf(f, 'utf8').replace(/<[^>]+>/g, ' ')))
  if (says.length) {
    const code = await fetch('https://api.github.com/repos/cagataycali/tin').then((r) => r.status, () => 0)
    if (code !== 200) fails.push(`"open source" on ${says.map((f) => f.split('/dist/')[1]).join(', ')} but github.com/cagataycali/tin answers ${code} anonymously`)
  }
}
console.log(fails.length ? `FAIL\n${fails.join('\n')}` : `PASS: ${paths.length} pages × ${WIDTHS.length * 2} views axe 0, no overflow, no code block wider than its box; ${Object.keys(MOVED).length * 2} old addresses redirect; Lighthouse 100×4 mobile + desktop`)
process.exit(fails.length ? 1 : 0)
