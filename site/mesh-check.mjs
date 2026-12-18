// The mesh story on tin.ad, driven in a browser: it waits until it is on screen, steps by itself, pauses, steps by
// buttons and keyboard, holds still with reduced motion and without JavaScript, moves nothing on the page, draws no text
// outside its drawing or on top of other text, and does nothing while it is off screen.
// Needs the built site (npm run site:build) and playwright from docs/node_modules.
//   node site/mesh-check.mjs [--shots DIR]     with --shots: a still of every step and a video, desktop and phone
import { createServer } from 'node:http'
import { readFile, stat } from 'node:fs/promises'
import { mkdirSync, renameSync } from 'node:fs'
import { join, extname } from 'node:path'
import assert from 'node:assert/strict'

const root = join(import.meta.dirname, '..')
const i = process.argv.indexOf('--shots'), shots = i < 0 ? undefined : process.argv[i + 1]
if (shots) mkdirSync(shots, { recursive: true })
const { chromium } = await import(process.env.PLAYWRIGHT ?? join(root, 'docs/node_modules/playwright/index.mjs'))
const { CSP } = await import('./build.mjs')
const { themed } = await import('./theme.mjs')
const types = { '.html': 'text/html; charset=utf-8', '.css': 'text/css', '.js': 'text/javascript', '.svg': 'image/svg+xml', '.png': 'image/png', '.ico': 'image/x-icon', '.woff2': 'font/woff2' }
const server = createServer(async (req, res) => {
  const path = decodeURIComponent(new URL(req.url, 'http://x').pathname)
  // the framed demo is the docs' page and has its own check (site/demo-check.mjs): here the frame is empty. The two
  // faces are the docs' files (/docs/fonts/): without them the scene is measured in a fallback face and words overflow
  const font = path.startsWith('/docs/fonts/')
  if (path.startsWith('/docs/') && !font) return res.writeHead(200, { 'content-type': 'text/html' }).end('<!doctype html><title>demo</title>')
  let file = font ? join(root, 'docs/public', path.slice(5)) : join(root, 'site/dist', path)
  try {
    if ((await stat(file)).isDirectory()) file = join(file, 'index.html')
    // (read first: a folder without an index.html answers 404, not a second set of headers)
    const body = await readFile(file)
    res.writeHead(200, { 'content-type': types[extname(file)] ?? 'application/octet-stream', 'content-security-policy': CSP }).end(body)
  } catch { res.writeHead(404).end('not found') }
})
await new Promise((r) => server.listen(0, '127.0.0.1', r))
const base = `http://localhost:${server.address().port}`
const browser = await chromium.launch()
const step = (p) => p.$eval('.mesh', (m) => Number(m.dataset.step))
const N = 4 // the story's steps
const wait = (ms) => new Promise((r) => setTimeout(r, ms))
/** Text in the visible drawing that leaves it, leaves its box, or lies on other text. */
const crowded = (p) => p.evaluate(() => {
  const svg = [...document.querySelectorAll('.mesh svg')].find((s) => s.getBoundingClientRect().width > 0)
  const all = [...svg.querySelectorAll('text')].filter((t) => getComputedStyle(t).visibility === 'visible')
  const frame = svg.getBoundingClientRect(), bad = []
  const boxes = all.map((t) => ({ t, r: t.getBoundingClientRect(), msg: !!t.closest('.msg') }))
  for (const { t, r } of boxes) if (r.left < frame.left - 0.5 || r.right > frame.right + 0.5) bad.push(`outside the drawing: ${t.textContent}`)
  for (let a = 0; a < boxes.length; a++) for (let b = a + 1; b < boxes.length; b++) {
    const x = boxes[a], y = boxes[b]
    const w = Math.min(x.r.right, y.r.right) - Math.max(x.r.left, y.r.left), h = Math.min(x.r.bottom, y.r.bottom) - Math.max(x.r.top, y.r.top)
    if (w > 2 && h > 4) bad.push(`overlap: "${x.t.textContent}" / "${y.t.textContent}"`)
  }
  // a message at rest covers no other words
  for (const m of svg.querySelectorAll('.msg')) {
    if (getComputedStyle(m).visibility !== 'visible') continue
    const q = m.querySelector('rect').getBoundingClientRect()
    for (const { t, r, msg } of boxes) if (!msg && Math.min(q.right, r.right) - Math.max(q.left, r.left) > 2 && Math.min(q.bottom, r.bottom) - Math.max(q.top, r.top) > 4) bad.push(`a message covers "${t.textContent}"`)
  }
  // words that begin in a box end in it
  for (const g of svg.querySelectorAll('g')) {
    const box = g.querySelector(':scope > rect.b')
    if (!box) continue
    const q = box.getBoundingClientRect()
    for (const t of g.querySelectorAll('text')) { const r = t.getBoundingClientRect(); if (r.width && r.right > q.right - 2) bad.push(`past its box: ${t.textContent}`) }
  }
  return bad
})
const problems = []
const watch = (page) => { page.on('pageerror', (e) => problems.push(e.message)); page.on('console', (m) => { if (m.type() === 'error') problems.push(m.text()) }) }
const checkInbox = async (page, tag) => {
  const summary = page.getByText('Bluetooth inbox on macOS', { exact: true })
  await summary.press('Enter')
  const code = page.locator('.mesh pre[aria-label="inbox.tin"]')
  assert.ok(await code.isVisible(), `${tag}: open the Bluetooth example by keyboard`)
  assert.ok(await code.evaluate((p) => p.scrollWidth <= p.clientWidth && document.documentElement.scrollWidth <= innerWidth), `${tag}: the inbox fits`)
  assert.ok(await page.locator('.mesh a[href="/docs/ref/mesh/#inbox"]').isVisible(), `${tag}: inbox setup link`)
  await summary.press('Enter')
  assert.ok(await code.isHidden())
}

for (const [name, width, height] of [['desktop', 1280, 900], ['phone', 390, 844], ['small', 320, 700], ['tablet', 768, 900]]) for (const scheme of ['light', 'dark']) {
  const tag = `${name}-${scheme}`
  const ctx = await themed(browser, { viewport: { width, height } }, scheme)
  const page = await ctx.newPage(); watch(page)
  await page.goto(base + '/')
  assert.equal(await step(page), 0, `${tag}: still until it is on screen`)
  assert.equal(await page.$eval('.mesh', (m) => m.classList.contains('paused')), true, `${tag}: paused off screen`)
  const place = () => page.$eval('#proof', (e) => Math.round(e.getBoundingClientRect().top + scrollY))
  const below = await place()
  await page.$eval('.mesh .stage', (e) => e.scrollIntoView({ block: 'center' }))
  await page.waitForFunction(() => document.querySelector('.mesh').dataset.step === '1')
  if (name === 'desktop' && scheme === 'light') { await page.waitForFunction(() => document.querySelector('.mesh').dataset.step === '2', null, { timeout: 8000 }); console.log('ok it moves on by itself') }
  // every step by its button: nothing moves on the page, and at rest no words collide
  for (let k = 1; k <= N; k++) {
    await page.click(`.mesh [data-go="${k}"]`)
    assert.equal(await step(page), k)
    await page.waitForTimeout(3300)
    assert.deepEqual(await crowded(page), [], `${tag} step ${k}`)
    assert.equal(await place(), below, `${tag} step ${k}: the page below does not move`)
    if (shots && name !== 'tablet') await (await page.$('.mesh')).screenshot({ path: join(shots, `${tag}-step${k}.png`) })
  }
  assert.equal(await page.$eval('.mesh [data-act="play"]', (b) => b.textContent), 'Play', 'picking a step stops the tour')
  await page.click('.mesh [data-act="next"]'); assert.equal(await step(page), 1, 'after the last comes the first')
  await page.click('.mesh [data-act="prev"]'); assert.equal(await step(page), N)
  await page.focus('.mesh [data-go="3"]'); await page.keyboard.press('Enter'); assert.equal(await step(page), 3, 'by keyboard')
  await page.click('.mesh [data-act="play"]'); await page.click('.mesh [data-act="play"]')
  assert.equal(await page.$eval('.mesh', (m) => m.classList.contains('paused')), true, 'Pause freezes the drawing')
  await page.evaluate(() => scrollTo(0, 0)); await page.waitForTimeout(300)
  await page.click('.mesh [data-go="2"]', { force: true }).catch(() => {})
  await page.evaluate(() => scrollTo(0, 0)); await page.waitForTimeout(300)
  assert.equal(await page.$eval('.mesh', (m) => m.classList.contains('paused')), true, `${tag}: paused off screen again`)
  assert.equal(await page.evaluate(() => document.documentElement.scrollWidth - innerWidth), 0, `${tag}: no sideways scroll`)
  await checkInbox(page, tag)
  console.log(`ok ${tag}`)
  await ctx.close()
}
// still: reduced motion, and no JavaScript at all
for (const [tag, options] of [['reduced', { reducedMotion: 'reduce' }], ['nojs', { javaScriptEnabled: false }]]) for (const [name, width] of [['desktop', 1280], ['phone', 390]]) {
  const ctx = await browser.newContext({ viewport: { width, height: 900 }, ...options })
  const page = await ctx.newPage(); watch(page)
  await page.goto(base + '/')
  await page.$eval('.mesh .stage', (e) => e.scrollIntoView({ block: 'center' }))
  await page.waitForTimeout(6000)
  assert.equal(await step(page), 0, `${tag}: it does not move by itself`)
  assert.equal(await page.evaluate(() => document.getAnimations().filter((a) => a.playState === 'running' && a.effect?.target?.closest?.('.mesh')).length), 0, `${tag}: nothing animates`)
  assert.deepEqual(await crowded(page), [], `${tag} ${name} still`)
  assert.equal(await page.isVisible('.mesh [data-go="3"]'), tag === 'reduced')
  assert.equal(await page.isVisible('.mesh .step.p0'), true)
  if (shots) await (await page.$('.mesh')).screenshot({ path: join(shots, `${name}-${tag}.png`) })
  if (tag === 'reduced') { await page.click('.mesh [data-go="4"]'); await page.waitForTimeout(700); assert.deepEqual(await crowded(page), [], 'reduced step 4') }
  await checkInbox(page, `${tag} ${name}`)
  console.log(`ok ${tag} ${name}`)
  await ctx.close()
}
// the video: one tour, as a visitor sees it
if (shots) for (const [name, width, height] of [['desktop', 1100, 900], ['phone', 390, 844]]) {
  const ctx = await browser.newContext({ viewport: { width, height }, recordVideo: { dir: shots, size: { width, height } } })
  const page = await ctx.newPage()
  await page.goto(base + '/')
  await page.$eval('#mesh', (e) => e.scrollIntoView())
  await wait(N * 5200 + 800)
  const video = page.video()
  await ctx.close()
  renameSync(await video.path(), join(shots, `tour-${name}.webm`))
  console.log(`ok video ${name}`)
}
assert.deepEqual(problems, [])
await browser.close()
server.close()
console.log('PASS: the mesh scene')
