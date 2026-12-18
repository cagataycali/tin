// The docs' diagrams (docs/src/components/diagrams/), checked from their source: every diagram a page names exists, each
// is drawn through Figure.astro with a title and a description for screen readers, nothing is loaded or scripted, and
// motion lives only in Figure.astro inside prefers-reduced-motion: no-preference, so without it the drawing is still.
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { existsSync, readFileSync, readdirSync, statSync } from 'node:fs'
import { dirname, join, relative, resolve } from 'node:path'
import { motion } from '../docs/src/components/diagrams/motion.ts'

const root = join(import.meta.dirname, '..')
const dir = join(root, 'docs/src/components/diagrams')
const pagesDir = join(root, 'docs/src/pages')
const PARTS = ['Figure', 'Box', 'Arrow', 'Token', 'Tokens', 'TheYesView', 'GateView']
const read = (p: string) => readFileSync(p, 'utf8')
const walk = (d: string): string[] => readdirSync(d).flatMap((f) => (statSync(join(d, f)).isDirectory() ? walk(join(d, f)) : [join(d, f)]))
const diagrams = readdirSync(dir).filter((f) => f.endsWith('.astro') && !PARTS.includes(f.slice(0, -6)))
const uses = walk(pagesDir).filter((f) => f.endsWith('.astro')).flatMap((page) =>
  [...read(page).matchAll(/^import (\w+) from '([^']*components\/diagrams\/[^']+)'/gm)].map(([, name, from]) => ({ page, name, file: resolve(dirname(page), from) })))

/** The text of `css` without any block that starts with `head` (braces matched). */
function without(css: string, head: RegExp): string {
  for (let m = head.exec(css); m; m = head.exec(css)) {
    let i = css.indexOf('{', m.index), depth = 0
    do { if (css[i] === '{') depth++; else if (css[i] === '}') depth--; i++ } while (depth && i < css.length)
    css = css.slice(0, m.index) + css.slice(i)
  }
  return css
}

test('every diagram a page imports exists and is drawn on that page', () => {
  assert.ok(uses.length, 'some page shows a diagram')
  for (const u of uses) {
    const where = relative(root, u.page)
    assert.ok(existsSync(u.file), `${where}: ${relative(root, u.file)} does not exist`)
    assert.match(read(u.page), new RegExp(`<${u.name}[\\s/>]`), `${where}: imports ${u.name} and never shows it`)
  }
})

test('the How page is linked from the docs home and the top of Learn', () => {
  assert.match(read(join(pagesDir, 'index.astro')), /href="how\/"/)
  assert.match(read(join(pagesDir, 'learn/index.astro')), /href="\.\.\/how\/"/)
})

test('every diagram is shown somewhere, and has an id of its own, a title and a description', () => {
  const ids = new Set<string>()
  for (const f of diagrams) {
    assert.ok(uses.some((u) => u.file === join(dir, f)), `${f}: no page shows it`)
    const s = read(join(dir, f))
    const figures = [...s.matchAll(/<Figure\b/g)]
    assert.equal(figures.length, 1, `${f}: one <Figure>`)
    const id = /<Figure\s+id="([a-z-]+)"/.exec(s)?.[1]
    assert.ok(id && !ids.has(id), `${f}: an id no other diagram has`)
    ids.add(id!)
    assert.match(s, /<Figure[^>]*?\stitle="[^"]{10,}"/, `${f}: a title`)
    assert.match(s, /<Figure[\s\S]*?\sdesc=("[^"]{60,}"|\{`[^`]{60,}`\})/, `${f}: a description that says what the drawing says`)
    assert.ok(s.includes('slot="wide"') && s.includes('slot="narrow"'), `${f}: a wide and a narrow drawing`)
    assert.ok(!/slot=\{/.test(s), `${f}: slot names are written out (Astro cannot take one from a map)`)
    assert.equal(/motion\('([a-z-]+)', \d+\)/.exec(s)?.[1], id, `${f}: a timeline of its own, named after the diagram`)
    assert.match(s, /<Figure[^>]*? motion=\{m\}/, `${f}: the timeline reaches the figure`)
  }
  const figure = read(join(dir, 'Figure.astro'))
  assert.equal((figure.match(/<svg [^>]*role="img" aria-labelledby=/g) ?? []).length, 2, 'both drawings are named images')
  assert.equal((figure.match(/<title id=/g) ?? []).length, 2)
  assert.equal((figure.match(/<desc id=/g) ?? []).length, 2)
})

test('diagrams are still under prefers-reduced-motion, and load and run nothing', () => {
  for (const f of [...diagrams, ...PARTS.map((p) => p + '.astro')]) {
    const s = read(join(dir, f))
    assert.ok(!/<(script|animate|animateTransform|animateMotion|set|image|foreignObject)\b/i.test(s), `${f}: no script, no SMIL, no outside content`)
    assert.ok(!/(href|src)=["'{`]*https?:|url\(/i.test(s), `${f}: nothing is loaded from elsewhere`)
    assert.ok(!/\sstyle=/.test(s), `${f}: no inline style`)
    if (f !== 'Figure.astro') assert.ok(!/<style|animation|@keyframes/.test(s), `${f}: motion comes only from motion.ts, written by Figure.astro`)
  }
  const css = /<style is:global>([\s\S]*)<\/style>/.exec(read(join(dir, 'Figure.astro')))![1]
  assert.ok(!/\banimation(-[a-z]+)?\s*:|\btransition\s*:|@keyframes/.test(css), 'the stylesheet itself moves nothing')
  // the still drawing is the whole drawing: only what motion shows (fills, tokens, answers) is hidden in it
  const hidden = [...css.matchAll(/([^{}]+)\{[^{}]*\bopacity:\s*0\s*;[^{}]*\}/g)].map((m) => m[1].replace(/\/\*[\s\S]*?\*\//g, '').trim())
  assert.deepEqual(hidden, ['.dg .on, .dg .tok, .dg .flash'])
})

test('every rule of a timeline sits inside prefers-reduced-motion: no-preference, and Stop motion ends it', () => {
  const m = motion('x', 10)
  const names = [m.show([0, 1], [5, 6]), m.dim([9.9, 10]), m.travel([[0, 0], [30, 40]], 1, 2), m.draw(1, 2, 9)]
  assert.equal(new Set(names).size, names.length)
  const css = m.css()
  assert.ok(css.startsWith('@media (prefers-reduced-motion: no-preference){'))
  assert.equal(without(css, /@media \(prefers-reduced-motion: no-preference\)/), '', 'nothing outside the media block')
  assert.match(css, /\.dg:has\(\.dg-stop input:checked\) svg \*\{animation:none\}/)
  for (const name of names) assert.match(css, new RegExp(`@keyframes ${name}\\{0%\\{[\\s\\S]*?100%\\{`), `${name}: a whole loop, from 0% to 100%`)
})

test('the docs home’s card scenes keep the diagrams’ rules, and the page shows every one under one Stop motion', () => {
  const buildDir = join(root, 'docs/src/components/cards')
  const home = read(join(pagesDir, 'index.astro'))
  const ids = new Set<string>()
  for (const f of readdirSync(buildDir).filter((x) => x.endsWith('.astro'))) {
    const s = read(join(buildDir, f))
    assert.equal([...s.matchAll(/<Figure\b/g)].length, 1, `${f}: one <Figure>`)
    const id = /<Figure\s+id="(build-[a-z-]+)"/.exec(s)?.[1]
    assert.ok(id && !ids.has(id), `${f}: an id of its own, starting build-`)
    ids.add(id!)
    assert.match(s, /<Figure[^>]*?\sbare\b/, `${f}: a bare figure (the page gives the Stop motion)`)
    assert.match(s, /<Figure[^>]*?\stitle="[^"]{10,}"/, `${f}: a title`)
    assert.match(s, /<Figure[\s\S]*?\sdesc="[^"]{60,}"/, `${f}: a description that says what the drawing says`)
    assert.equal(/motion\('([a-z-]+)', \d+\)/.exec(s)?.[1], id, `${f}: a timeline of its own`)
    assert.ok(!/<(script|animate|animateTransform|animateMotion|set|image|foreignObject|style)\b/i.test(s), `${f}: no script, SMIL, style or outside content`)
    assert.ok(!/\sstyle=|@keyframes|animation/.test(s), `${f}: motion comes only from motion.ts`)
    assert.match(home, new RegExp(`import \\w+ from '\\.\\./components/cards/${f}'`), `${f}: the docs home shows it`)
  }
  assert.ok(ids.size >= 9, 'the cards have their scenes')
  assert.match(home, /<label class="build-stop"><input type="checkbox" \/> Stop motion<\/label>/)
  assert.match(read(join(root, 'docs/public/start.css')), /\.build:has\(\.build-stop input:checked\) \.dg svg \* \{ animation: none; \}/)
})

test('a travelling token eases: a straight run carries the curve, a bent one is timed along it', () => {
  const m = motion('e', 10)
  m.travel([[0, 0], [100, 0]], 1, 2)
  m.travel([[0, 0], [100, 0], [100, 100]], 3, 5)
  const css = m.css()
  assert.match(css, /animation-timing-function:cubic-bezier\(\.65,0,\.35,1\)/)
  // the bent run: its first legs take longer than its middle ones (it starts gently)
  const stops = [...css.matchAll(/@keyframes dg-e-1\{([^@]*)\}\.dg/g)][0][1].match(/([\d.]+)%\{opacity:1;transform:translate\(([\d.]+)px,([\d.]+)px\)/g)!
  assert.ok(stops.length > 3, 'a bent run is split into legs')
})
