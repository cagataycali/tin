// The tin.ad site (site/): static HTML + one CSS file and three small scripts (the theme, site/theme.mjs, on every page;
// the hear, watch, talk and draw replays and the mesh scene's steps on the home), small, accessible markup, dark unless
// the reader chose light, old addresses redirected,
// and every program, error and output on it produced by this compiler. The limits the page states are held here too: when
// the compiler starts catching one of them, this test fails and the page must change.
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { existsSync, mkdtempSync, readFileSync, readdirSync, statSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { gzipSync } from 'node:zlib'
import { spawn, spawnSync } from 'node:child_process'
import { copyFileSync, writeFileSync } from 'node:fs'
import { createHash } from 'node:crypto'
import { compile, CompileError } from '../src/compiler.ts'
import { instantiate } from '../src/runtime.ts'
import { scene } from '../site/mesh-run.mjs'
import { STEPS, COMMANDS } from '../site/mesh.mjs'
import { PANES, LONG, sec, msec, mb, rows } from '../site/media.mjs'
import { standIn } from '../site/media-run.mjs'
import { envModels } from '../src/env-models.ts'
import { MemFabric, memMesh } from '../src/mesh-host.ts'
import { webllmFetch } from '../src/webllm-local.ts'
const { build, pages, tokens, program, score, perf, served, bench, ASKED, CSP, MOVED, OPEN_SOURCE, REPO } = await import('../site/build.mjs')
const { THEME_JS, THEME_KEY } = await import('../site/theme.mjs')
const { COLORS } = await import('../site/brand.mjs')
const { footer, THEME_SWITCH } = await import('../site/chrome.mjs')

const root = join(import.meta.dirname, '..')
const BANNED = /\b(amazon|aws|xai|interviews?|immigration|visas?|employer|green card)\b/i
const HYPE = /\b(fastest|revolutionary|blazing(ly)?|lightning[- ]fast|game[- ]chang\w*|world[- ]class)\b/i

function files(dir: string): string[] {
  return readdirSync(dir).flatMap((f) => statSync(join(dir, f)).isDirectory() ? files(join(dir, f)) : [join(dir, f)])
}
const text = (html: string) => html.replace(/<[^>]+>/g, '').replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&quot;/g, '"').replace(/&amp;/g, '&')
const snippet = (name: string) => readFileSync(join(root, 'site/snippets', name + '.tin'), 'utf8')
const home = (out: string) => readFileSync(join(out, 'index.html'), 'utf8')
/** A path under /docs/ is a docs page of this repository. */
const docsPage = (path: string) => {
  const rel = path.replace(/^\/docs\/?|\/$/g, '') || 'index'
  return ['.astro', '/index.astro', '.ts'].some((end) => existsSync(join(root, 'docs/src/pages', rel + end)))
}
const refusal = (src: string) => {
  try { compile(src, 'x.tin') } catch (e) { if (e instanceof CompileError) return e.message; throw e }
  return ''
}

test('site builds: two small scripts of its own, strict CSP, meta + OG on every page, small, internal links resolve', async () => {
  const { out, pages: paths } = await build()
  const html = files(out).filter((f) => f.endsWith('.html'))
  assert.deepEqual([...paths].sort(), ['/', '/404'])
  const headers = readFileSync(join(out, '_headers'), 'utf8')
  assert.match(headers, /default-src 'none'/)
  assert.match(headers, /frame-src 'self';/, 'frames only from this origin')
  assert.match(headers, /script-src 'self';/, 'scripts only from this origin: no inline script, no eval')
  assert.match(headers, /font-src 'self';/, 'fonts only from this origin')
  assert.ok(!/unsafe-/.test(headers))
  for (const f of html) {
    const s = readFileSync(f, 'utf8')
    // every page loads the theme script in <head>, before first paint (no defer); the home also loads media.js and
    // mesh.js, deferred; nothing else is a script
    const scripts = [...s.matchAll(/<script\b[^>]*>([\s\S]*?)<\/script>/gi)]
    assert.equal(scripts.length, s.includes('class="mesh"') ? 3 : 1, `${f}: scripts`)
    assert.match(scripts[0][0], /^<script src="\/theme\.[0-9a-f]{10}\.js"><\/script>$/, `${f}: the theme first`)
    const head = s.slice(0, s.indexOf('</head>'))
    assert.ok(head.indexOf(scripts[0][0]) > head.indexOf('<meta name="theme-color"') && head.indexOf(scripts[0][0]) < head.indexOf('<link rel="stylesheet"'), `${f}: the theme script runs in <head>, after the metas it keeps in step`)
    assert.ok(head.includes(`<meta name="color-scheme" content="dark"><meta name="theme-color" content="${COLORS.dark.ground}">`), `${f}: dark by default, for the browser's own chrome too`)
    if (scripts[1]) assert.match(scripts[1][0], /^<script src="\/media\.[0-9a-f]{10}\.js" defer><\/script>$/, `${f}: ${scripts[1][0]}`)
    if (scripts[2]) assert.match(scripts[2][0], /^<script src="\/mesh\.[0-9a-f]{10}\.js" defer><\/script>$/, `${f}: ${scripts[2][0]}`)
    for (const [tag, body] of scripts) {
      assert.equal(body, '')
      assert.ok(gzipSync(readFileSync(join(out, /src="\/([^"]+)"/.exec(tag)![1]))).length < 1500, 'the script stays very small')
    }
    assert.equal(readFileSync(join(out, /src="\/([^"]+)"/.exec(scripts[0][0])![1]), 'utf8'), THEME_JS, 'the theme script is site/theme.mjs')
    assert.ok(!s.includes('prefers-color-scheme'), `${f}: the system setting picks nothing on the page (its pictures follow the theme)`)
    assert.ok(s.includes(THEME_SWITCH), `${f}: the footer has the theme switch`)
    assert.ok(!/\sstyle=/i.test(s), `${f}: no inline style (CSP style-src 'self')`)
    assert.match(s, /<title>[^<]{10,70}<\/title>/, `${f}: title 10–70 chars`)
    const d = /<meta name="description" content="([^"]*)"/.exec(s)?.[1] ?? ''
    assert.ok(d.length >= 50 && d.length <= 200, `${f}: description 50–200 chars (${d.length})`)
    assert.match(s, /property="og:image" content="https:\/\/tin\.ad\/og\/[a-z0-9-]+\.png"/, `${f}: og:image`)
    assert.equal((s.match(/<h1[ >]/g) ?? []).length, 1, `${f}: one h1`)
    const og = /og\/([a-z0-9-]+\.png)"/.exec(s)![1]
    const png = readFileSync(join(out, 'og', og))
    assert.equal(png.toString('latin1', 1, 4), 'PNG', `${og}: a PNG`)
    assert.deepEqual([png.readUInt32BE(16), png.readUInt32BE(20)], [1200, 630], `${og}: 1200×630 (node site/og.mjs after changing a title)`)
    assert.ok(gzipSync(s).length < 25_000, `${f}: < 25 KB gzipped`)
    assert.ok(!/\{\{|<!--if|<!--end/.test(s), `${f}: nothing left unfilled`)
    for (const [tag] of s.matchAll(/<iframe\b[^>]*>/g)) assert.ok(/src="\/docs\/live\/"/.test(tag) && /loading="lazy"/.test(tag) && /title="/.test(tag), `${f}: the only frame is the demo, lazy and named: ${tag}`)
    assert.ok(!/[\w.+-]+@[\w-]+\.[a-z]{2,}/i.test(text(s)) && !/mailto:/i.test(s), `${f}: no email address`)
    for (const [, href] of s.matchAll(/href="(\/[^"#]*)(?:#[^"]*)?"/g)) {
      // /pkg is the registry, served by the tin.ad worker (cloud/pkg-pages.ts) on the same origin
      if (href === '/pkg' || /^\/(site\.[0-9a-f]+\.css|favicon\.(svg|ico)|apple-touch-icon\.png)$/.test(href)) continue
      if (href.startsWith('/media/')) { assert.ok(existsSync(join(out, href)), `${f}: ${href}`); continue }
      // the two web faces the docs ship (preloaded; the home is on the same origin)
      if (/^\/docs\/fonts\/[a-z-]+\.woff2$/.test(href)) { assert.ok(existsSync(join(root, 'docs/public', href.slice(6))), `${f}: ${href}`); continue }
      if (href.startsWith('/docs/')) assert.ok(docsPage(href), `${f}: ${href} is not a docs page of this repository`)
      else assert.ok(paths.includes(href), `${f}: link ${href} is a page of the site`)
    }
  }
  // one design system: the tokens are docs/public/m.css's own blocks, and the site's stylesheet defines none of its own
  const css = readFileSync(join(out, readdirSync(out).find((f) => /^site\.[0-9a-f]+\.css$/.test(f))!), 'utf8')
  assert.ok(css.startsWith(tokens()), 'site CSS starts with the docs tokens')
  assert.ok(!css.includes('prefers-color-scheme'), 'the theme is the reader\'s choice, not the system\'s')
  assert.ok(!/--[a-z0-9-]+\s*:/.test(readFileSync(join(root, 'site/site.css'), 'utf8')), 'site/site.css defines no custom properties (tokens live in docs/public/m.css)')
  assert.equal(readFileSync(join(root, 'docs/public/favicon.svg'), 'utf8'), readFileSync(join(out, 'favicon.svg'), 'utf8'), 'the docs and the site share one favicon')
  for (const p of pages()) {
    const words = p.body.replace(/<[^>]+>/g, ' ') + ' ' + p.title + ' ' + p.description
    assert.ok(!BANNED.test(words), `site/pages/${p.file}: no employer/job/immigration words`)
    assert.ok(!HYPE.test(words), `site/pages/${p.file}: no hype words`)
  }
})

test('every old address redirects to a page that exists, with and without the slash', async () => {
  const { out } = await build()
  const rules = new Map(readFileSync(join(out, '_redirects'), 'utf8').trim().split('\n').map((l) => { const [from, to, code] = l.split(' '); return [from, { to, code }] }))
  for (const old of ['/why', '/memo', '/said', '/about', '/deploy']) {
    assert.ok(old in MOVED, `${old} had a page: it needs a redirect`)
    for (const from of [old, old + '/']) {
      const r = rules.get(from)
      assert.ok(r, `${from}: no redirect`)
      assert.equal(r.code, '301', from)
      assert.ok(r.to === '/' || docsPage(r.to), `${from} → ${r.to}: no such page`)
    }
  }
})

test('tin.ad/learn, /ref, /play and /start go into the docs; one sitemap address covers both; the tab icon is there', async () => {
  const { out } = await build()
  const rules = readFileSync(join(out, '_redirects'), 'utf8').split('\n')
  for (const door of ['/learn', '/ref', '/play', '/start']) {
    for (const rule of [`${door} /docs${door}/ 301`, `${door}/ /docs${door}/ 301`, `${door}/* /docs${door}/:splat 301`]) assert.ok(rules.includes(rule), rule)
    assert.ok(docsPage(`/docs${door}/`), `/docs${door}/ is a docs page`)
  }
  for (const rule of ['/console https://api.tin.ad/console 301', '/install /docs/start/ 301', '/bench /docs/bench/ 301']) assert.ok(rules.includes(rule), rule)
  assert.ok(docsPage('/docs/bench/') && docsPage('/docs/start/'))
  assert.equal(readFileSync(join(out, 'apple-touch-icon.png')).readUInt32BE(16), 180, 'apple-touch-icon.png is 180 px')
  assert.match(readFileSync(join(out, 'sitemap.xml'), 'utf8'), /<sitemapindex[\s\S]*sitemap-site\.xml[\s\S]*docs\/sitemap\.xml/)
  assert.match(readFileSync(join(out, 'sitemap-site.xml'), 'utf8'), /<loc>https:\/\/tin\.ad\/<\/loc>/)
  assert.equal(readFileSync(join(out, 'favicon.ico')).readUInt32LE(0), 0x00010000, 'favicon.ico is an icon file')
})

test('shipping: the command the page shows exists, and the console picture is there for light and dark', async () => {
  const { out } = await build()
  const page = home(out)
  assert.match(text(page), /\$ tin deploy app\.tin/)
  assert.match(readFileSync(join(root, 'src/cli.ts'), 'utf8'), /cmd === 'deploy'/)
  assert.match(page, /href="https:\/\/api\.tin\.ad\/console">Open the console</)
  assert.match(page, /<figcaption>Example data<\/figcaption>/, 'the picture says its data is an example')
  for (const scheme of ['light', 'dark']) assert.deepEqual([readFileSync(join(out, `console-${scheme}.png`)).readUInt32BE(16), readFileSync(join(out, `console-${scheme}.png`)).readUInt32BE(20)], [1104, 374], `node site/console-shot.mjs: console-${scheme}.png`)
  // a phone gets its own narrow picture, so the text stays readable
  for (const scheme of ['light', 'dark']) assert.deepEqual([readFileSync(join(out, `console-phone-${scheme}.png`)).readUInt32BE(16), readFileSync(join(out, `console-phone-${scheme}.png`)).readUInt32BE(20)], [716, 374], `node site/console-shot.mjs: console-phone-${scheme}.png`)
  assert.match(page, /\(max-width: 480px\)" srcset="\/console-phone-light\.png"/)
  // the picture follows the page's theme, not the system's: one <picture> per theme, both lazy, the dark one shown by
  // default and the light one only under data-theme="light" (site/site.css), so a visitor fetches the one they see
  const pics = [...page.matchAll(/<picture class="(dk|lt)">([\s\S]*?)<\/picture>/g)]
  assert.deepEqual(pics.map((m) => m[1]), ['dk', 'lt'])
  for (const [, theme, body] of pics) {
    const t = theme === 'dk' ? 'dark' : 'light'
    assert.match(body, new RegExp(`^<source media="\\(max-width: 480px\\)" srcset="/console-phone-${t}\\.png" width="358" height="187"><img class="shot" src="/console-${t}\\.png" width="552" height="187" loading="lazy" alt="[^"]+">$`), t)
  }
  const css = readFileSync(join(root, 'site/site.css'), 'utf8')
  assert.ok(css.includes('.two picture.lt, :root[data-theme="light"] .two picture.dk { display: none; }') && css.includes(':root[data-theme="light"] .two picture.lt { display: block; }'), 'one picture shown per theme')
  assert.match(page, /<section class="hero">(?:(?!<\/section>)[\s\S])*<\/section>\s*<section class="checked"[^>]*>(?:(?!<\/section>)[\s\S])*<\/section>\s*<\/div>\s*<section class="box"[^>]*>(?:(?!<\/section>)[\s\S])*<\/section>\s*<section class="senses"[^>]*>(?:(?!<\/section>)[\s\S])*<\/section>\s*<section class="split speed"[^>]*>(?:(?!<\/section>)[\s\S])*<\/section>\s*<section class="split robots"[^>]*>(?:(?!<\/section>)[\s\S])*<\/section>\s*<section class="try"[^>]*>(?:(?!<\/section>)[\s\S])*<iframe class="live"/, 'the claim, its proof beside it, what comes in the box, agents on real models and what their runs cost, the arm’s gate, then the agent that runs')
})

test('the theme script: dark unless this browser chose light; the switch flips it, remembers it and keeps the metas in step', () => {
  const run = (stored?: string, broken = false) => {
    const store = new Map(stored ? [[THEME_KEY, stored]] : [])
    const metas: Record<string, { content: string }> = { 'color-scheme': { content: 'dark' }, 'theme-color': { content: COLORS.dark.ground } }
    const on: Record<string, (e: unknown) => void> = {}
    const html = { dataset: {} as Record<string, string> }
    const storage = { getItem: (k: string) => { if (broken) throw new Error('denied'); return store.get(k) ?? null }, setItem: (k: string, v: string) => { if (broken) throw new Error('denied'); store.set(k, v) } }
    const document = { documentElement: html, querySelector: (q: string) => metas[/name=([\w-]+)/.exec(q)![1]] }
    new Function('document', 'localStorage', 'addEventListener', THEME_JS)(document, storage, (t: string, f: (e: unknown) => void) => (on[t] = f))
    const click = (cls: string) => on.click({ target: { closest: (sel: string) => (sel === '.' + cls ? {} : null) } })
    return { html, metas, store, on, click }
  }
  // no choice, a stored dark, something else, a browser that refuses storage: dark
  for (const [stored, broken] of [[undefined, false], ['dark', false], ['sepia', false], ['light', true]] as const) {
    const r = run(stored, broken)
    assert.equal(r.html.dataset.theme, 'dark', `${stored} ${broken}`)
    assert.deepEqual([r.metas['color-scheme'].content, r.metas['theme-color'].content], ['dark', COLORS.dark.ground])
  }
  const r = run('light')
  assert.equal(r.html.dataset.theme, 'light', 'a chosen light is applied before first paint')
  assert.deepEqual([r.metas['color-scheme'].content, r.metas['theme-color'].content], ['light', COLORS.light.ground])
  r.click('other')
  assert.equal(r.html.dataset.theme, 'light', 'only the switch switches')
  r.click('theme')
  assert.equal(r.html.dataset.theme, 'dark')
  assert.equal(r.store.get(THEME_KEY), 'dark', 'and remembers it')
  assert.equal(r.metas['theme-color'].content, COLORS.dark.ground)
  r.click('theme')
  assert.equal(r.store.get(THEME_KEY), 'light')
  // a choice made in another tab, or in the page around the demo frame, is followed
  r.store.set(THEME_KEY, 'dark'); r.on.storage({ key: THEME_KEY })
  assert.equal(r.html.dataset.theme, 'dark')
  // the switch: a quiet button last in the footer, named by what it switches to; without the script it stays hidden
  assert.ok(footer().endsWith(`${THEME_SWITCH}</div></footer>`))
  assert.equal(THEME_SWITCH, '<button class="theme" type="button"><span class="l">Light</span><span class="d">Dark</span><span class="vh"> theme</span></button>')
  const m = readFileSync(join(root, 'docs/public/m.css'), 'utf8')
  assert.match(m, /\.site-foot \.theme\{visibility:hidden;/, 'hidden without JavaScript (the space is kept: nothing moves)')
  assert.match(m, /:root\[data-theme\] \.site-foot \.theme,:root\[data-theme=light\] \.site-foot \.theme \.d\{visibility:visible\}/)
  assert.match(m, /\.site-foot \.theme \.d,:root\[data-theme=light\] \.site-foot \.theme \.l\{visibility:hidden\}/)
})

test('open source is claimed, and the repository linked, only in a build that says the repository is public', async () => {
  assert.equal(OPEN_SOURCE, false, 'flip OPEN_SOURCE in site/chrome.mjs only when the repository is public, and update this line')
  const closed = home((await build({ open: false })).out)
  assert.ok(!/open[ -]source/i.test(closed) && !closed.includes(REPO), 'a closed build says nothing about the source')
  const open = home((await build({ open: true })).out)
  assert.match(open, /Open source, <a href="https:\/\/github\.com\/cagataycali\/tin">on GitHub<\/a>/)
  assert.match(open, /compiles itself, byte for byte\. <a href="https:\/\/github\.com\/cagataycali\/tin\/tree\/main\/compiler">Source<\/a>/)
  assert.match(open, new RegExp(`<header[\\s\\S]*href="${REPO}"[\\s\\S]*</header>`))
  assert.match(open, new RegExp(`<footer[\\s\\S]*href="${REPO}"[\\s\\S]*href="${REPO}/blob/main/LICENSE">Apache-2\\.0 licence<`))
  const { header, footer } = await import('../site/chrome.mjs')
  assert.ok(!header({ open: false }).includes(REPO) && !footer({ open: false }).includes(REPO), 'nothing links the repository while it is private')
  await build()
})

test('what the page shows comes from the compiler: the refusal, and the one added word fixes it', async () => {
  const { out } = await build()
  const page = text(home(out))
  const [bad, good] = [snippet('pay'), snippet('pay-ok')]
  assert.equal(good, bad.replace('\ntool fn pay', '\nguarded tool fn pay'), 'pay-ok.tin is pay.tin with one word added')
  const error = refusal(bad)
  assert.match(error, /tool 'pay' can run 'send', which is guarded, without anyone approving it/)
  for (const line of error.split('\n').filter((l) => l.includes('= note') || l.startsWith('error'))) assert.ok(page.includes(line.trim()), `the page shows: ${line}`)
  assert.equal(refusal(good), '', 'the fixed program builds')
  // a guarded call needs a yes: the fixed program, run with no terminal, is denied
  const env: NodeJS.ProcessEnv = { ...process.env }
  delete env.TIN_APPROVE
  const alone = spawnSync(join(root, 'bin/tin'), ['run', join(root, 'site/snippets/pay-ok.tin')], { env, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] })
  assert.match(alone.stderr, /denied pay: nobody to ask/)
  assert.ok(!alone.stdout.includes('sent money'), alone.stdout)
  assert.match(page, new RegExp(`Version ${JSON.parse(readFileSync(join(root, 'package.json'), 'utf8')).version.replace(/\./g, '\\.')}`))
})

test('the gate: two radio buttons and no script pick the line, and what the page says the added word does, it does', async () => {
  const { out } = await build()
  const gate = /<section class="checked"[\s\S]*?<\/section>/.exec(home(out))![0]
  assert.deepEqual([...gate.matchAll(/<input type="radio" name="gate" id="(g\d)"( checked)?>/g)].map((m) => [m[1], !!m[2]]), [['g1', true], ['g0', false]], 'start with the complete, guarded program')
  for (const id of ['g0', 'g1']) assert.match(gate, new RegExp(`<label for="${id}">`))
  // the marked line is the one each button names
  const marked = [...gate.matchAll(/<span class="flag">([\s\S]*?)\n<\/span>/g)].map((m) => text(m[1]))
  assert.deepEqual(marked, [snippet('pay-ok').split('\n')[3], snippet('pay').split('\n')[4]])
  // Editing a refusal must open that exact refusal. Neither example can pre-approve the payment.
  const links = [...gate.matchAll(/href="\/docs\/play\/#code=([^"]+)"/g)].map((m) => m[1])
  assert.deepEqual(links, ['pay-ok', 'pay'].map((id) => Buffer.from(snippet(id)).toString('base64url')))
  assert.match(gate, /name="answer" id="deny" checked/)
  // the question, the yes and the output are the program's own
  let printed = '', asked = ''
  await (await instantiate(compile(snippet('pay-ok'), 'pay-ok.tin').wasm, { write: (t) => (printed += t), approve: async (tool, input) => { asked = `allow ${tool}(${JSON.stringify(input)})? [y/N]`; return true } })).run()
  assert.ok(text(gate).includes(`${asked} y\n${printed.trimEnd()}`), `${asked} / ${printed}`)
  let refused = ''
  await (await instantiate(compile(snippet('pay-ok'), 'pay-ok.tin').wasm, { write: (t) => (refused += t), approve: async () => false })).run()
  assert.ok(text(gate).includes(`${asked} n\n${refused.trimEnd()}`), `a no: ${refused}`)
  assert.match(readFileSync(join(root, 'src/approve-policy.ts'), 'utf8'), /allow tool\(input\)\? \[y\/N\]/, 'the question tin run asks has this shape')
})

test('the arm’s gate: a model’s reply that moves the arm does not build, the arm lent to the model does, and its fast move is refused', async () => {
  const { out } = await build()
  const section = /<section class="split robots"[\s\S]*?<\/section>/.exec(home(out))![0]
  assert.deepEqual([...section.matchAll(/<input type="radio" name="arm" id="(r\d)"( checked)?>/g)].map((m) => [m[1], !!m[2]]), [['r0', true], ['r1', false]], 'the refusal shows first')
  for (const id of ['r0', 'r1']) assert.match(section, new RegExp(`<label for="${id}">`))
  // the marked lines are the ones the two buttons name
  const marked = [...section.matchAll(/<span class="flag">([\s\S]*?)\n<\/span>/g)].map((m) => text(m[1]).trim())
  assert.deepEqual(marked, [snippet('arm-reply').split('\n')[6].trim(), snippet('arm-ask').split('\n')[5].trim()])
  assert.match(text(section), /let b: Bend = Pilot\(…\)[\s\S]*arm\.ask\(Pilot, …\)/)
  // the refusal is the compiler's, and its way out is the other button
  const error = refusal(snippet('arm-reply'))
  assert.match(error, /a value from a model's reply moves a robot outside arm\.ask and arm\.drive/)
  assert.match(error, /lend the agent the robot: `arm\.ask\(Agent, goal\)`/)
  for (const line of error.split('\n').filter((l) => l.includes('= note') || l.startsWith('error'))) assert.ok(text(section).includes(line.trim()), `the page shows: ${line}`)
  assert.equal(refusal(snippet('arm-ask')), '', 'the arm lent to the model builds')
  // the question, the yes and what the model is told are the program's own, and the gate refuses the move it asked for
  let printed = '', asked = ''
  await (await instantiate(compile(snippet('arm-ask'), 'arm-ask.tin').wasm, { write: (t) => (printed += t), approve: async (tool, input) => { asked = `allow ${tool}(${JSON.stringify(input)})? [y/N]`; return true } })).run()
  assert.ok(text(section).includes(`${asked} y\n${printed.trimEnd()}`), `${asked} / ${printed}`)
  assert.match(printed, /refused: elbow_flex would move 0\.2rad in one 20ms step/)
  assert.match(section, /<p>It builds, asks once, and refuses the fast move\.<\/p>/)
  // the flow: each source is a line of moves.tin (which compiles), each called what it is
  const flow = /<div class="flow">[\s\S]*?<\/div>\s*<\/div>/.exec(section)![0]
  const moves = snippet('moves').split('\n')
  const rows = [...flow.matchAll(/<li><code>([\s\S]*?)<\/code><span>([^<]*)<\/span><\/li>/g)].map((m) => [text(m[1]), m[2]])
  assert.deepEqual(rows.map(([code]) => moves.findIndex((l) => l.trim() === code) + 1), [10, 11, 12, 13, 18, 3], 'every source is a line of site/snippets/moves.tin, as it stands')
  assert.equal(refusal(snippet('moves')), '')
  const said = Object.fromEntries(rows.map(([code, what]) => [what, code]))
  assert.match(said['a VLA from the Hub'], /hub\("lerobot\/smolvla_base"\)/)
  assert.match(readFileSync(join(root, 'tests/robot-policy.test.ts'), 'utf8'), /hub\("lerobot\/smolvla_base"\) drives the SO-101 in \{ world: py \}/, 'a VLA from the Hub has run')
  assert.match(said['NVIDIA Cosmos'], /cosmos\("edge-policy/)
  assert.match(readFileSync(join(root, 'src/robot-cosmos.ts'), 'utf8'), /NVIDIA Cosmos/)
  assert.match(said['a LeRobot server'], /lerobot\("zenoh:\/\//)
  assert.match(said['an agent'], /arm\.ask\(Pilot/)
  assert.match(said['mesh peers'], /mesh: "lab\/arm1"/)
  // where the moves go: an SO-101 bus says how it was tested
  assert.match(flow, /an SO-101’s serial bus <span>tested on an emulator<\/span>/)
  const truth: { id: string; what: string; limit?: string }[] = JSON.parse(readFileSync(join(root, 'docs/src/data/truth.json'), 'utf8'))
  assert.match(truth.find((r) => r.id === 'robots-and-policies')!.what, /world: feetech drives an SO-101 [\s\S]*tested on an emulator/)
  // "a bad move from an agent, a remote policy or a peer is refused, not clipped": the gate's strict cases
  const prelude = readFileSync(join(root, 'src/robot-prelude.ts'), 'utf8')
  assert.match(prelude, /let strict = match ext \{\s*Some\(e\) => [^\n]*startsWith\("cosmos"\)[^\n]*startsWith\("lerobot"\)/)
  assert.match(text(section), /An agent’s, a remote policy’s or a peer’s bad move is refused, not clipped\./)
})

test('no code block is wider than a phone: every line a block keeps unwrapped is 44 characters at most', async () => {
  const { out } = await build()
  // .err.msg wraps; every other <pre> keeps its lines, and 44 characters of 12 px code fit 390 px (site/site.css;
  // site/check.mjs measures it in a browser, framed blocks included)
  const blocks = [...home(out).matchAll(/<pre([^>]*)><code>([\s\S]*?)<\/code><\/pre>/g)]
  assert.ok(blocks.length >= 4, 'the page’s code blocks')
  for (const [, attrs, body] of blocks) {
    if (/class="[^"]*\b(msg|wrapped)\b/.test(attrs)) continue // these wrap
    for (const line of text(body).split('\n')) assert.ok(line.length <= 44, `${line.length} characters, it would scroll: ${line}`)
  }
})

test('the demo without JavaScript says so and shows the recorded run', () => {
  const page = readFileSync(join(root, 'docs/src/pages/live.astro'), 'utf8')
  const block = /<noscript>[\s\S]*?<\/noscript>/.exec(page)?.[0] ?? ''
  assert.match(block, /Needs JavaScript\./)
  assert.match(block, /#form[^<]*display:none/, 'no button that cannot work')
  assert.match(block, /rows\.map/)
  assert.match(page, /const said = recording\.runs\.find\(\(r\) => r\.pressed === 'Yes'\)/)
})

/** The sections, in the order the page gives them: a docs page for the heading, and the program shown under it. */
const SECTIONS: [id: string, doc?: string, snippet?: string][] = [
  ['checked', '/docs/learn/tools/#guarded', 'pay'], ['box', '/docs/ref/stdlib/', 'box-http'], ['senses', '/docs/ref/agents/#parts', 'hear'], ['speed', '/docs/bench/'], ['robots', '/docs/ref/robot/#gate', 'arm-reply'], ['try'], ['anywhere', '/docs/learn/ships/'], ['mesh', '/docs/learn/talks/'], ['proof'], ['start'],
]

test('the page goes: the claim, the check, what comes in the box, agents that hear, watch, talk and draw, the runtime, the arm’s gate, the running agent, where it runs, the mesh, the proof', async () => {
  const { out } = await build()
  const page = home(out)
  assert.equal(text(/<h1>(.*?)<\/h1>/.exec(page)![1]), 'One language for agents and robots.')
  assert.ok(page.includes('I built Tin so an agent, its tools and the robot it moves could fit in one file. The compiler checks that guarded calls wait for your approval.'))
  assert.match(page, /<p>This one doesn’t build\.<\/p>/)
  assert.deepEqual([...page.matchAll(/<h2 id="(\w+)"/g)].map((m) => m[1]), SECTIONS.map(([id]) => id))
  for (const [id, doc, name] of SECTIONS) {
    if (!doc) continue
    assert.ok(page.includes(`<h2 id="${id}"><a href="${doc}">`), `${id}: links ${doc}`)
    const [path, anchor] = doc.split('#')
    assert.ok(docsPage(path), `${doc}: no such docs page`)
    const file = join(root, 'docs/src/pages', path.replace(/^\/docs\/|\/$/g, '') + '.astro')
    if (anchor) assert.ok(readFileSync(file, 'utf8').includes(`id="${anchor}"`), `${doc}: no such section`)
    if (name) assert.ok(text(page).includes(snippet(name).trimEnd().split('\n')[0]), `${id}: shows snippets/${name}.tin`)
  }
  // four panes, each a program the page shows whole, on the model its chip names
  const scene = JSON.parse(readFileSync(join(root, 'site/data/media-scene.json'), 'utf8'))
  for (const p of PANES) {
    const pane = new RegExp(`<div class="mp p\\d m-${p.id}"[\\s\\S]*?<p class="split">`).exec(page)![0]
    assert.equal(text(/<pre[^>]*class="code"[^>]*><code>([\s\S]*?)<\/code><\/pre>/.exec(pane)![1]), snippet(p.id).trimEnd(), `${p.id}: the program, whole`)
    assert.ok(text(pane).includes(scene[p.id].model), `${p.id}: its model`)
    assert.ok(snippet(p.id).includes(scene[p.id].model), `${p.id}: the program names that model`)
  }
})

// 220 until the robots section (2026-12-10): a second story, the arm's gate and where moves come from, costs ~80 words;
// 300 until agents on real models (2026-12-12): the cards went, their story and the runtime's four numbers cost ~40;
// 340 until what comes in the box and four benchmark numbers (2026-12-15) cost ~70
test('the page stays short: under 420 words outside code', async () => {
  const { out } = await build()
  const main = /<main[\s\S]*<\/main>/.exec(home(out))![0]
  const words = (html: string) => text(html.replace(/<details[\s\S]*?<\/details>/g, ' ').replace(/<pre[\s\S]*?<\/pre>/g, ' ').replace(/<code[\s\S]*?<\/code>/g, ' ').replace(/<svg[\s\S]*?<\/svg>/g, ' ').replace(/<span class="vh">[\s\S]*?<\/span>/g, ' ').replace(/></g, '> <')).split(/\s+/).filter((w) => /[A-Za-z0-9]/.test(w))
  // the mesh scene shows one step's words at a time, and the media scene one pane's run at a time: each has its own bound
  const scene = /<div class="mesh"[\s\S]*?<\/details>\s*<\/div>/.exec(main)![0]
  const media = /<div class="media"[\s\S]*?<\/div>\s*<\/section>/.exec(main)![0]
  const rest = main.replace(scene, '').replace(media, '')
  assert.ok(words(rest).length < 420, `${words(rest).length} words`)
  assert.ok(words(scene).length < 170, `${words(scene).length} words in the scene's steps`)
  for (const pane of media.split('<div class="mp ').slice(1)) assert.ok(words(pane).length < 120, `${words(pane).length} words in a pane's run: ${pane.slice(0, 40)}`)
})

test('every program on the page runs as copied, offline: no key, no model, no network', async () => {
  const expect: Record<string, RegExp> = {
    'arm-ask': /^mock: refused: elbow_flex would move 0\.2rad in one 20ms step; the most is 0\.08rad \(4\.0 rad\/s\) \(it holds where it is\)\n$/,
    'pay-ok': /^mock: sent money to power co\n$/, live: /mock: paid 9 euros to bakery/,
  }
  for (const [name, says] of Object.entries(expect)) {
    // the Tin model needs a GPU or a download: here the same program runs on the mock
    const src = snippet(name).replace(/model: "tin(:[\w.]+)?"/, 'model: "mock"')
    const wasm = compile(src, name + '.tin').wasm
    let out = ''
    const fabric = new MemFabric()
    fabric.serve('helper', async () => 'Bench 2 is free.', { tools: [], model: 'mock' })
    await (await instantiate(wasm, { write: (t) => (out += t), approve: async () => true, input: async () => "Pay 'bakery' 9 euros.", mesh: memMesh(fabric), compile })).run()
    assert.match(out, says, `${name}: ${out}`)
    // the output printed under a card is what the program really prints
    const shown = join(root, 'site/snippets', name + '.out')
    if (existsSync(shown)) assert.equal(out, readFileSync(shown, 'utf8'), `site/snippets/${name}.out`)
  }
  // an agent with no model: line runs on a model the reader may not have: every shown agent names one
  for (const f of readdirSync(join(root, 'site/snippets')).filter((f) => f.endsWith('.tin'))) for (const [, body] of snippet(f.replace('.tin', '')).matchAll(/agent \w+ \{([^}]*)\}/g)) assert.match(body, /model:/, `site/snippets/${f}: an agent with no model: line`)
})

test('what the page claims holds: the compiler, the status data, the tests', () => {
  // "code that could skip your yes doesn't build"
  assert.match(refusal(snippet('pay')), /which is guarded, without anyone approving it/)
  const page = pages().find((p) => p.path === '/')!.body
  // the model's two scores come from the status data, for the 2B model
  assert.match(page, /the 2B writes a correct program \{\{score:2b\}\}% of the time on|the 2B writes a correct program \{\{score:2b\}\}% of the time and fixes a broken one \{\{fixes:2b\}\}%/)
  for (const n of [score('2b'), score('2b', 'fixes a broken program')]) assert.ok(Number(n) > 0 && Number(n) < 100, n)
  const truth: { id: string; status: string; limit?: string; what: string }[] = JSON.parse(readFileSync(join(root, 'docs/src/data/truth.json'), 'utf8'))
  const row = (id: string) => truth.find((r) => r.id === id)!
  for (const id of ['agents-tools-and-guarded-tools', 'voice-agents', 'robots-and-policies', 'agents-on-a-mesh', 'native-executables', 'wasi-0-2-no-javascript', 'tin-deploy-to-tin-ad', 'build-targets-for-clouds', 'the-tin-model-on-your-machine', 'a-tin-compiler-written-in-tin-tinc']) assert.equal(row(id).status, 'works', id)
  // "The Tin compiler is written in Tin and compiles itself, byte for byte": bootstrap.sh and the test hold it
  assert.match(row('a-tin-compiler-written-in-tin-tinc').what, /same bytes[\s\S]*compiles itself to a fixpoint/)
  assert.match(readFileSync(join(root, 'tests/tinc.test.ts'), 'utf8'), /compiles itself to a fixpoint/)
  // "the built-in simulation", "tested on an emulator": no real arm has run it; when one has, say so
  assert.match(JSON.stringify(row('robots-and-policies')), /simulat|emulator/)
  assert.ok(page.includes('the built-in simulation') && page.includes('tested on an emulator'))
  // "A coding agent that asks before it edits a file or runs a command"
  const coder = readFileSync(join(root, 'packages/coder/lib.tin'), 'utf8')
  for (const tool of ['createFile', 'editFile', 'shell']) assert.match(coder, new RegExp(`guarded tool fn ${tool}\\(`), tool)
})

test('the mesh story is in plain words, true to what its programs say on the real mesh code, with the Tin under it', async () => {
  const said = await scene()
  assert.deepEqual(said, JSON.parse(readFileSync(join(root, 'site/data/mesh-scene.json'), 'utf8')), 'node site/mesh-run.mjs --write')
  // the laptop finds both, is answered, and the arm moved for the invited laptop only
  assert.deepEqual(said.laptop, ['found tin-arm.arm', 'found tin-sensor.sensor', '21 degrees.', 'Waved.'])
  assert.deepEqual(said.arm, ['waved for laptop'])
  assert.match(said.stranger[0], /Unverified: the envelope is not signed/)
  const { out } = await build()
  const section = /<section class="meshes"[\s\S]*?<\/section>/.exec(home(out))![0]
  // above "How it looks in Tin", a reader who has never heard of mesh meets no technical word
  const [plain, tin] = section.split('<details class="tin">')
  const words = text(plain.replace(/aria-label="[^"]*"/g, ''))
  assert.doesNotMatch(words, /\b(CA|certificate|publish\w*|subscri\w*|zenoh|tenant|peer\w*|envelope|signed by|std\/mesh)\b/i)
  assert.match(words, /Mesh: programs find each other and talk directly, with no server in between\./)
  // nothing wider than true: the same local network, a setup, signed and not secret, a simulated arm
  for (const must of [/same local network/, /one-time setup/, /signed, not secret/, /\(simulated\)/, /Ask a sensor\. Tell a robot\./]) assert.match(words, must)
  assert.doesNotMatch(words, /internet|anywhere|zero|no setup|private|encrypted/i)
  // what the drawing's answers say is what the programs printed; the code shown is the programs
  for (const line of [said.laptop[2], said.laptop[3]]) assert.ok(text(plain).includes(line), line)
  for (const name of ['laptop', 'sensor', 'arm']) {
    assert.ok(text(tin).includes(snippet('mesh-' + name).trimEnd().split('\n').at(-3)!.trim()), name)
    assert.ok(tin.includes(`>${name}.tin</figcaption>`), name)
    // each program has an identity of its own, and is run with it
    assert.ok(COMMANDS.includes(`tin mesh cert ${name} --out id/${name}\n`), name)
    assert.ok(COMMANDS.includes(`TIN_MESH_IDENTITY=id/${name} tin run ${name}.tin`), name)
  }
  assert.ok(text(tin).includes(COMMANDS.split('\n')[0]))
  assert.ok(text(tin).includes(said.stranger[0]))
  assert.doesNotMatch(words, /gadget/i)
  assert.match(words, /Requests and answers are signed, not secret/)
  assert.match(words, /This arm answers only programs you invited\./)
  assert.equal((section.match(/\(simulated\)/g) ?? []).length, 4, 'the sensor and the arm, in both drawings')
  // two drawings (wide, phone), at most four steps, and a still that needs neither script nor motion
  assert.equal((section.match(/<svg class="mesh-[wn]"/g) ?? []).length, 2)
  assert.equal((section.match(/data-go="\d"/g) ?? []).length, STEPS.length)
  assert.ok(STEPS.length <= 4)
  assert.match(section, /<div class="mesh" data-step="0"/)
  assert.match(readFileSync(join(root, 'site/mesh.js'), 'utf8'), /prefers-reduced-motion: reduce[\s\S]*IntersectionObserver/)
})

test('the Bluetooth inbox on the home page prints a tell and answers only the ask', async () => {
  const { out } = await build()
  const section = /<section class="meshes"[\s\S]*?<\/section>/.exec(home(out))![0]
  const ref = readFileSync(join(root, 'docs/src/pages/ref/mesh.astro'), 'utf8')
  assert.match(text(section), /On macOS.*over Bluetooth/)
  for (const id of ['bluetooth', 'inbox', 'programs']) {
    assert.ok(section.includes(`href="/docs/ref/mesh/#${id}"`))
    assert.ok(ref.includes(`id="${id}"`))
  }
  assert.ok(text(section).includes(snippet('mesh-inbox').trimEnd()))

  const mesh = memMesh()
  const id = 'btm:' + 'a'.repeat(32), from = 'btm:' + 'b'.repeat(32)
  const unused = async () => assert.fail('the inbox only needs open and serve')
  mesh.bluetooth = {
    open: async () => id, serve: async () => 7,
    peers: unused, ask: unused, send: unused, receive: unused, put: unused, subscribe: unused,
  }
  const messages = [{ turn: '', text: 'Parts arrived.' }, { turn: '0123456789abcdef', text: 'Is the lab open?' }]
  mesh.take = async (handle, ms) => {
    assert.deepEqual([handle, ms], [7, 60_000])
    return messages.length ? JSON.stringify({ from, by: '', hop: 1, ...messages.shift() }) : null
  }
  const answers: unknown[] = []
  mesh.answer = async (...args) => { answers.push(args) }
  let output = ''
  const { wasm } = program('mesh-inbox')
  await (await instantiate(wasm, { mesh, write: (s) => { output += s } })).run()
  assert.equal(output, id + '\nParts arrived.\n')
  assert.deepEqual(answers, [[7, '0123456789abcdef', 'Open.', true]])
})

test('the page lists nothing that is missing, and links to no status page', async () => {
  const { out } = await build()
  for (const f of files(out).filter((f) => f.endsWith('.html'))) {
    const s = readFileSync(f, 'utf8')
    assert.ok(!s.includes('/status'), `${f}: no status page link`)
    assert.ok(!/\b(not yet|coming soon|planned|not available|not supported)\b/i.test(text(s)), `${f}: lists something missing`)
  }
})

test('the commands the page lists build the agent program (--native needs a C toolchain: tests/native*.test.ts)', () => {
  const dir = mkdtempSync(join(tmpdir(), 'tin-site-test-'))
  const file = join(root, 'site/snippets/hear.tin')
  for (const [target, out] of [['wasi', join(dir, 'app.wasm')], ['vercel', join(dir, 'vercel')]]) {
    const r = spawnSync(join(root, 'bin/tin'), ['build', file, '--target', target, '-o', out], { encoding: 'utf8' })
    assert.equal(r.status, 0, `tin build --target ${target}: ${r.stderr}`)
  }
  assert.match(readFileSync(join(root, 'src/cli.ts'), 'utf8'), /--native/)
})

test('a limit the docs state is still a limit (when one stops compiling, change the words)', () => {
  const plain = (s: string) => s.replace(/<[^>]+>/g, '').replace(/\s+/g, ' ')
  const docs = readFileSync(join(root, 'docs/src/pages/ref/agents.astro'), 'utf8')
  assert.ok(docs.includes('<h2 id="taint">'), '/docs/ref/agents/#taint exists')
  const full = plain(docs)
  const unmarked = 'tool fn save(text: string): Result<int, string> => writeFile("notes.txt", text)\nagent H { model: "mock", tools: [save] }\nfn main() { print(H("save \'x\'")) }\n'
  const reads = 'tool fn read(path: string): Result<string, string> => readFile(path)\nagent H { model: "mock", tools: [read] }\nfn main() { print(H("hi")) }\n'
  const throughFile = 'agent H { model: "mock" }\nfn main() {\n  writeFile("cmd.txt", H("which program?")).unwrap()\n  print(exec(readFile("cmd.txt").unwrap(), []))\n}\n'
  const twoFunctions = 'agent H { model: "mock" }\nfn go(host: string): Result<string, string> => fetch("https://{host}/page")\nfn main() { print(go("/{encodeUri(H("which page?"))}")) }\n'
  // each limit the page states is there because the compiler still allows the program
  const limits: [says: string, program: string][] = [
    ['Mark a tool guarded to make it wait for a yes.', unmarked],
    ['A file read tool reads any path the model names: hold it to a folder with grants.', reads],
    ['Taint is not followed through a file: check text read from a file before you run it.', throughFile],
    ['A URL host built across two functions is not checked: write it in the same string as https://.', twoFunctions],
  ]
  for (const [says, program] of limits) {
    assert.ok(full.includes(says), `the page no longer says: ${says}`)
    assert.equal(refusal(program), '', `the compiler now refuses this, so drop the line: ${says}`)
  }
  // and what it says is refused, is: the path of a file write
  assert.match(refusal('agent H { model: "mock" }\nfn main() { print(writeFile(H("where?"), "x")) }\n'), /chooses the path of a file write/)
})

test('the agent on the page: the program compiles, takes the visitor’s message, and its guarded tool waits for a yes', async () => {
  const program = snippet('live')
  assert.equal(refusal(program), '')
  assert.match(program, /^guarded tool fn pay\(/m, 'the demo shows a guarded tool')
  assert.match(program, /model: "tin:0\.8b"/)
  assert.ok(program.includes('print(Helper(input("Message: ")))'), 'the message box answers this input()')
  for (const line of program.split('\n')) assert.ok(line.length <= 46, `the editor is narrow: ${line}`)
  // the in-browser path with a scripted engine in place of WebLLM: Qwen's template in, tool calls out, the approval between
  for (const answer of [true, false]) {
    const prompts: string[] = []
    const call = (f: string, args: Record<string, unknown>) => `<tool_call>\n<function=${f}>\n${Object.entries(args).map(([k, v]) => `<parameter=${k}>\n${v}\n</parameter>\n`).join('')}</function>\n</tool_call>`
    const replies = [call('price', { item: 'bread' }), call('pay', { shop: 'florist', euros: 25 }), 'scripted: done']
    const engine = { completions: { create: async (req: Record<string, unknown>) => {
      prompts.push(String(req.prompt))
      const text = replies[prompts.length - 1]
      return (async function* () { yield { choices: [{ text, finish_reason: 'stop' }] } })()
    } } }
    let out = '', asked: unknown[] = []
    const models = envModels(() => undefined, { fetch: webllmFetch(async () => engine) })
    await (await instantiate(compile(program, 'live.tin').wasm, { write: (t) => (out += t), models, input: async () => 'Flowers, please.', approve: async (tool, input) => { asked.push([tool, input]); return answer } })).run()
    assert.deepEqual(asked, [['pay', { shop: 'florist', euros: 25 }]], 'only the guarded tool asks')
    assert.ok(prompts[0].includes('Flowers, please.'))
    assert.equal(prompts[2].includes('paid 25 euros to florist'), answer, 'the tool runs only after a yes')
    assert.equal(out, 'scripted: done\n')
  }
  // the page never approves on its own, whatever answers; the mock is labelled; the download is stated on the button
  const page = readFileSync(join(root, 'docs/src/pages/live.astro'), 'utf8')
  assert.deepEqual([...page.matchAll(/approve: '(\w+)'/g)].map((m) => m[1]), ['ask'])
  assert.match(page, /mock \(not a model\)/)
  assert.match(page, /Download \$\{WEB_BUILDS\[s\]\.mb\.toLocaleString\('en-US'\)\} MB and run/)
  // one download size everywhere: it is what a real run fetched (node site/live-check.mjs --out site/data/live-demo.json)
  const measured = JSON.parse(readFileSync(join(root, 'site/data/live-demo.json'), 'utf8'))
  assert.ok(measured.runs.length >= 3 && measured.downloadedMB > 0, 'node site/live-check.mjs --out site/data/live-demo.json, in a browser with WebGPU')
  // the recording a browser without JSPI plays: the same message answered Yes and answered No, alike until the answer
  const yes = measured.runs.find((r: { pressed: string }) => r.pressed === 'Yes'), no = measured.runs.find((r: { pressed: string; message: string }) => r.pressed === 'No' && r.message === yes.message)
  assert.ok(no, 'node site/live-check.mjs records both answers to one message')
  const until = (r: { trace: string[]; pressed: string }) => r.trace.slice(0, r.trace.indexOf(`you: ${r.pressed}`)).filter((l) => !l.startsWith('compiled: '))
  assert.deepEqual(until(yes), until(no))
  // the mock's preset messages do what they say on the program as shown
  const presets = [...page.matchAll(/const PRESETS = \[(.*)\]/g)][0][1].match(/"[^"]*"/g)!.map((m) => m.slice(1, -1))
  for (const [n, says] of [/paid 4 euros to bakery/, /^mock: 4$/m, /paid 20 euros to florist/].entries()) {
    let out = ''
    await (await instantiate(compile(program.replace('model: "tin:0.8b"', 'model: "mock"'), 'live.tin').wasm, { write: (t) => (out += t), input: async () => presets[n], approve: async () => true })).run()
    assert.match(out, says, `${presets[n]}: ${out}`)
  }
  assert.match(readFileSync(join(root, 'docs/src/lib/tin-webgpu.ts'), 'utf8'), /'0\.8b': \{[^}]*mb: measured\.downloadedMB/)
})

/** A program run by tin run in a folder of its own, against a stand-in for OpenAI's API (site/media-run.mjs). */
function tinRun(file: string, cwd: string, env: Record<string, string>, args: string[] = []): Promise<{ code: number | null, out: string, err: string }> {
  return new Promise((resolve) => {
    const p = spawn(process.execPath, [join(root, 'bin/tin'), 'run', file, ...args], { cwd, env: { ...process.env, ...env } })
    let out = '', err = ''
    p.stdout.on('data', (d) => (out += d))
    p.stderr.on('data', (d) => (err += d))
    p.on('close', (code) => resolve({ code, out, err }))
  })
}

test('hear, watch, talk and draw: the programs shown are the ones that ran, and their recorded answers, replayed offline, print what the page shows', async () => {
  const scene = JSON.parse(readFileSync(join(root, 'site/data/media-scene.json'), 'utf8'))
  for (const p of PANES) {
    const hash = createHash('sha256').update(readFileSync(join(root, 'site/snippets', p.id + '.tin'))).digest('hex')
    assert.equal(hash, scene.sources[p.id], `site/snippets/${p.id}.tin changed after its run was recorded: OPENAI_API_KEY=… node site/media-run.mjs`)
  }
  // the model's answers as they came, from a server on 127.0.0.1: no key, no network
  for (const name of ['hear', 'watch', 'draw']) {
    const kept = JSON.parse(readFileSync(join(root, `site/data/media/${name}.json`), 'utf8'))
    const dir = mkdtempSync(join(tmpdir(), 'tin-site-media-'))
    copyFileSync(join(root, 'tests/fixtures/audio/weather-paris.wav'), join(dir, 'ask.wav'))
    copyFileSync(join(root, 'site/public/media/arm.mp4'), join(dir, 'arm.mp4'))
    const s = await standIn('replay', kept)
    const r = await tinRun(join(root, `site/snippets/${name}.tin`), dir, { OPENAI_BASE_URL: s.url, OPENAI_API: 'responses', OPENAI_API_KEY: 'sk-test' })
    await s.close()
    assert.equal(r.code, 0, `${name}: ${r.err}`)
    assert.equal(r.out, scene[name].printed + '\n', `${name}: prints what the page shows`)
    assert.deepEqual(s.log.map((e: { method: string, path: string }) => `${e.method} ${e.path}`), kept.map((k: { method: string, path: string }) => `${k.method} ${k.path}`), `${name}: asks what the recorded run asked`)
    if (name === 'draw') assert.ok(existsSync(join(dir, 'drawn.png')), 'the picture is written')
  }
  // the call: on the mock voice model the same program hears the same question and ends, offline
  const dir = mkdtempSync(join(tmpdir(), 'tin-site-talk-'))
  const offline = join(dir, 'talk.tin')
  writeFileSync(offline, snippet('talk').replace(/model: "openai-realtime:[^"]+"/, 'model: "mock"'))
  const r = await tinRun(offline, dir, {}, ['--mic', join(root, 'site/media/open-saturday.wav'), '--speaker', join(dir, 'reply.wav')])
  assert.equal(r.code, 0, r.err)
  assert.match(r.out, /^you: /m)
  // what the live call said: it heard the question, called the tool the program gave it, and answered with its words
  assert.match(scene.talk.printed, /^you: +Hi, is the workshop open on Saturday\?$/m)
  assert.match(scene.talk.printed, /^ +hours \{"day":"Saturday"\}$/m)
  assert.match(scene.talk.printed, /^desk: .*10 to 4/m)
})

test('hear, watch, talk and draw: every number on the page is the recording’s, every file it plays is the site’s own and small, and nothing moves for a reader who asked for less', async () => {
  const scene = JSON.parse(readFileSync(join(root, 'site/data/media-scene.json'), 'utf8'))
  const { out } = await build()
  const page = home(out)
  assert.match(CSP, /media-src 'self';/)
  // the measurements under "Speed, size and memory"
  const tiles = text(/<ul class="tiles">[\s\S]*?<\/ul>/.exec(page)![0])
  for (const [what, v] of [['hear.own', msec(scene.hear.own)], ['hear.wall', sec(scene.hear.wall)], ['hear.instant', msec(scene.hear.instant.wall)], ['talk.exe', mb(scene.talk.exe)], ['talk.cpu', msec(scene.talk.cpu)], ['talk.wall', sec(scene.talk.wall)]]) {
    assert.equal(perf(what), v, what)
    assert.ok(tiles.includes(v), `${what}: ${v} on the page`)
  }
  // a run's split adds up: waiting plus Tin's own is the whole run; Tin's own is a small part of it
  for (const name of ['hear', 'watch', 'draw']) {
    const d = scene[name]
    assert.ok(Math.abs(d.waiting + d.own - d.wall) < 1, name)
    assert.ok(d.own < d.wall / 20 && d.instant.wall < d.own * 5, `${name}: ${d.own} of ${d.wall}`)
    assert.ok(text(page).includes(`${sec(d.wall)} start to exit: ${sec(d.waiting)} waiting on OpenAI, ${msec(d.own)} Tin’s own.`), name)
  }
  // each row of a run is at a time the run had
  for (const p of PANES) for (const r of rows(scene[p.id], p.id)) assert.ok(r.t >= 0 && r.t <= scene[p.id].wall, `${p.id}: ${r.html}`)
  // the media: what the page links, all in site/public/media, small
  const linked = [...new Set([...page.matchAll(/(?:src|poster)="\/media\/([^"]+)"/g)].map((m) => m[1]))]
  assert.ok(linked.length >= 10, linked.join(' '))
  let total = 0
  for (const f of linked) {
    const n = statSync(join(root, 'site/public/media', f)).size
    total += n
    assert.ok(n < 160_000, `${f}: ${n} bytes`)
  }
  assert.ok(total < 600_000, `${total} bytes of media`)
  assert.deepEqual(readdirSync(join(root, 'site/public/media')).sort(), [...linked].sort(), 'site/public/media holds what the page uses, nothing more')
  // sound never starts by itself, a video plays muted; motion is only for readers who have not asked for less
  assert.doesNotMatch(page, /<(audio|video)[^>]*\bautoplay/)
  assert.match(page, /<video[^>]*\bmuted\b/)
  const css = readFileSync(join(out, readdirSync(out).find((f) => /^site\.[0-9a-f]+\.css$/.test(f))!), 'utf8')
  const replays = css.slice(css.indexOf('/* the hear, watch, talk and draw replays'))
  assert.match(replays, /^\/\* the hear[^\n]*\n@media \(prefers-reduced-motion: no-preference\)\{\n/)
  const js = readFileSync(join(root, 'site/media.js'), 'utf8')
  assert.match(js, /prefers-reduced-motion: reduce/)
  assert.ok(js.includes(`${LONG / 1000}e3`), 'site/media.js shortens a long wait as site/media.mjs does')
})

test('in the box: each block is a program that compiles, and what the page shows it answering is its own', async () => {
  const { out } = await build()
  const page = text(home(out))
  // the servers: their answers come from running them (site/build.mjs served), and say what the program says
  for (const name of Object.keys(ASKED)) assert.ok(page.includes(await served(name)), `${name}: its answer is on the page`)
  assert.match(await served('box-http'), /→ 200\n\{\n  "hello": "ada",\n  "lang": "tr"\n\}/)
  assert.match(await served('box-mcp'), /tools\/list\n→ toF\(c: number\), words\(text: string\)[\s\S]*tools\/call toF \{"c":21\}\n→ 69\.8$/)
  assert.match(await served('box-pay'), /→ 402 Payment Required\n[\s\S]*"amount": "1000 \(0\.001 USDC\)"/)
  // the database: the program run as `tin run` prints what the page shows under it
  const r = spawnSync(join(root, 'bin/tin'), ['run', join(root, 'site/snippets/box-sql.tin')], { encoding: 'utf8' })
  assert.equal(r.status, 0, r.stderr)
  assert.equal(r.stdout, readFileSync(join(root, 'site/snippets/box-sql.out'), 'utf8'))
  // the socket: the command shown serves it
  assert.ok(page.includes('$ tin serve echo.tin') && snippet('box-ws').includes('ws "/echo"'))
  for (const name of ['box-http', 'box-ws', 'box-mcp', 'box-sql', 'box-pay']) program(name)
})

test('the benchmark numbers on the page are the committed result files’ own', async () => {
  const { out } = await build()
  const page = text(home(out))
  const json = (p: string) => JSON.parse(readFileSync(join(root, p), 'utf8'))
  const lang = json('bench/results/latest.json')
  const geo = (k: string) => {
    const xs = lang.programs.filter((p: any) => !['sort', 'hello'].includes(p.name) && p.run.c?.median && p.run[k]?.median).map((p: any) => p.run[k].median / p.run.c.median)
    return Math.exp(xs.reduce((a: number, x: number) => a + Math.log(x), 0) / xs.length).toFixed(2) + '×'
  }
  assert.equal(bench('vsc'), geo('tin-native'))
  assert.equal(bench('vsgo'), geo('go'))
  // bench/README.md prints the same mean for the same programs
  assert.ok(readFileSync(join(root, 'bench/README.md'), 'utf8').includes(`**${geo('tin-native')}**`), 'bench/README.md states the same mean')
  const http = json('bench/results/' + readdirSync(join(root, 'bench/results')).filter((f) => /^http-.*\.json$/.test(f)).sort().at(-1))
  assert.equal(bench('hello'), http.lanes['tin-native'].rps.toLocaleString('en-US'))
  for (const k of ['vsc', 'vsgo', 'hello', 'hellomb', 'app', 'pkgs', 'machine', 'date']) assert.ok(page.includes(bench(k)), `${k}: ${bench(k)} is on the page`)
  const doors = readdirSync(join(root, 'bench/features/results')).filter(d => existsSync(join(root, 'bench/features/results', d, 'doors.json'))).sort().at(-1)
  const bytes = json(`bench/features/results/${doors}/doors.json`).sizes['app-tin (native executable)']
  assert.equal(bench('app'), (bytes / 1048576).toFixed(1) + ' MiB')
  assert.equal(bench('hellomb'), http.lanes['tin-native'].rssMB + ' MiB')
  assert.ok(Number(bench('pkgs')) > 0)
})

test('the setup prompt for a coding agent names commands and addresses that exist', async () => {
  const { out } = await build()
  const prompt = text(/<details class="setup">[\s\S]*?<\/details>/.exec(home(out))![0])
  const usage = spawnSync(join(root, 'bin/tin'), ['--help'], { encoding: 'utf8' }).stdout
  for (const cmd of ['tin check', 'tin fix', 'tin run', 'tin test', 'tin build', 'tin deploy']) {
    assert.ok(prompt.includes(cmd), `the prompt names ${cmd}`)
    assert.ok(usage.includes(cmd), `${cmd} is a command`)
  }
  assert.match(usage, /tin check <file\.tin> \[--json\]/)
  assert.ok(prompt.includes('curl -fsSL https://tin.ad/install.sh | bash') && home(out).includes('<code>curl -fsSL https://tin.ad/install.sh | bash</code>'), 'the same install line as the page')
  assert.match(readFileSync(join(out, '_redirects'), 'utf8'), /^\/llms\.txt \/docs\/llms\.txt 302$/m, 'tin.ad/llms.txt reaches the docs’ llms.txt')
  assert.ok(existsSync(join(root, 'docs/src/pages/llms.txt.ts')) && /llms-full\.txt/.test(readFileSync(join(root, 'docs/scripts/markdown.mjs'), 'utf8')), 'both files are made by the docs build')
  // the prompt keeps the yes with the person: it never tells an agent to approve its own guarded calls
  assert.match(prompt, /Leave that yes, and --yes, to the person\./)
})
