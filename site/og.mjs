// Renders the share image for every page (site/public/og/<page>.png, 1200×630, from the page's own meta: og, ogLine), in
// the dark theme the pages open in, and
// site/public/favicon.ico (the tab icon as 16 and 32 px PNGs, for what asks for /favicon.ico) and
// site/public/apple-touch-icon.png (180 px, opaque, for a phone's home screen, from appIcon()).
// First it writes the vector files straight from site/brand.mjs: the tab icon (site/public/favicon.svg and its copy
// docs/public/favicon.svg) and the logo files in assets/logo/ (tests/brand.test.ts holds them to brand.mjs).
// Needs playwright (not a repo dependency): PLAYWRIGHT=/path/to/playwright/index.mjs node site/og.mjs. The PNGs are committed.
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { join, dirname } from 'node:path'
import { fileURLToPath } from 'node:url'
import { pages } from './build.mjs'
import { MARK_INK, MARK_ACCENT, MARK_EYES, COLORS, favicon, appIcon, logoFiles } from './brand.mjs'

const here = dirname(fileURLToPath(import.meta.url))
for (const dir of ['public', '../docs/public']) writeFileSync(join(here, dir, 'favicon.svg'), favicon())
mkdirSync(join(here, '../assets/logo'), { recursive: true })
for (const [name, svg] of Object.entries(logoFiles())) writeFileSync(join(here, '../assets/logo', name), svg)
const { chromium } = await import(process.env.PLAYWRIGHT ?? 'playwright')
const esc = (s) => String(s).replace(/&/g, '&amp;').replace(/</g, '&lt;')
const c = COLORS.dark
// the site's own two faces, inline, so the picture is the same on every machine
const face = (family, file) => `@font-face{font-family:'${family}';src:url(data:font/woff2;base64,${readFileSync(join(here, '../docs/public/fonts', file)).toString('base64')}) format('woff2');font-weight:400 800}`
const faces = face('Recursive', 'recursive.woff2') + face('Recursive Mono', 'recursive-mono.woff2')
mkdirSync(join(here, 'public/og'), { recursive: true })
const b = await chromium.launch()
const p = await b.newPage({ viewport: { width: 1200, height: 630 } })
// the card is the gate: the heavy line, the claim, and under a second line the question a guarded call asks
for (const pg of pages()) {
  const name = pg.file.replace(/\.html$/, '')
  await p.setContent(`<!doctype html><html><head><style>${faces}
body{margin:0;width:1200px;height:630px;box-sizing:border-box;background:${c.ground};color:${c.ink};font-family:Recursive;display:flex;flex-direction:column;border-top:20px solid ${c.line};padding:0 80px;position:relative}
.logo{display:flex;align-items:center;gap:14px;margin:56px 0 0;font:800 40px/1 Recursive;font-variation-settings:'CASL' 1}
h1{margin:40px 0 0;font:800 ${(pg.og ?? pg.title).length > 40 ? 68 : 96}px/1.04 Recursive;font-variation-settings:'CASL' 1;letter-spacing:-0.02em;max-width:1040px;text-wrap:balance}
p{margin:24px 0 0;font-size:30px;line-height:1.4;color:${c.mute};max-width:960px;text-wrap:balance}
.ask{margin:auto -80px 0;padding:22px 80px 26px;background:${c.panel};border-top:6px solid ${c.accent};display:flex;justify-content:space-between;font:400 26px 'Recursive Mono';font-variant-ligatures:none}
.ask b{font-weight:700}.ask span:last-child{font:800 26px Recursive;font-variation-settings:'CASL' 1}
</style></head><body>
<div class="logo"><svg viewBox="0 0 32 32" width="56" height="56"><path d="${MARK_ACCENT}" fill="${c.accent}"/><path d="${MARK_INK}${MARK_EYES}" fill="${c.ink}"/></svg>tin</div>
<h1>${esc(pg.og ?? pg.title)}</h1><p>${esc(pg.ogLine ?? '')}</p>
<div class="ask"><span>allow pay({"shop":"power co"})? [y/N] <b>y</b></span><span>tin.ad</span></div>
</body></html>`)
  await p.evaluate(() => document.fonts.ready)
  await p.screenshot({ path: join(here, 'public/og', `${name}.png`) })
}
// an .ico is a small directory followed by the images; PNG images are allowed in it
const icons = []
for (const size of [16, 32]) {
  await p.setViewportSize({ width: size, height: size })
  await p.setContent(`<body style="margin:0"><img width="${size}" height="${size}" style="display:block" src="data:image/svg+xml;base64,${Buffer.from(favicon()).toString('base64')}"></body>`)
  icons.push({ size, png: await p.screenshot({ omitBackground: true }) })
}
const head = Buffer.alloc(6 + 16 * icons.length)
head.writeUInt16LE(1, 2); head.writeUInt16LE(icons.length, 4)
let at = head.length
icons.forEach(({ size, png }, i) => {
  const e = 6 + 16 * i
  head.writeUInt8(size, e); head.writeUInt8(size, e + 1); head.writeUInt16LE(1, e + 4); head.writeUInt16LE(32, e + 6)
  head.writeUInt32LE(png.length, e + 8); head.writeUInt32LE(at, e + 12)
  at += png.length
})
writeFileSync(join(here, 'public/favicon.ico'), Buffer.concat([head, ...icons.map((x) => x.png)]))
await p.setViewportSize({ width: 180, height: 180 })
await p.setContent(`<body style="margin:0"><img width="180" height="180" style="display:block" src="data:image/svg+xml;base64,${Buffer.from(appIcon()).toString('base64')}"></body>`)
await p.screenshot({ path: join(here, 'public/apple-touch-icon.png') })
await b.close()
