// The Wind-up identity (docs/DESIGN-LANGUAGE.md): the mark, the lock-up, the icons and Canny (site/brand.mjs,
// site/canny.mjs). Canny's pictures are well-formed SVG in every pose, take their colours only from the page's
// variables (with the palette's light values as fallbacks), carry a name or are hidden from assistive technology, and
// stay small; the icon and logo files on disk are what brand.mjs draws (node site/og.mjs writes them).
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { readdirSync, readFileSync } from 'node:fs'
import { join } from 'node:path'
import { MARK_INK, MARK_ACCENT, MARK_EYES, COLORS, mark, logo, favicon, logoFiles } from '../site/brand.mjs'
import { canny, POSES } from '../site/canny.mjs'

const root = join(import.meta.dirname, '..')
// a page variable → the COLORS key its fallback mirrors
const TOKEN: Record<string, string> = { fg: 'ink', heat: 'accent', bg: 'ground', panel: 'panel', mute: 'mute', sun: 'sun', mint: 'mint', sky: 'sky', bubble: 'bubble', tin: 'tin' }

/** Throws unless s is one well-formed XML element: tags nest and close, attributes are quoted, text has no bare < or &. */
function wellFormed(s: string) {
  const stack: string[] = []
  let at = 0, roots = 0
  for (const m of s.matchAll(/<(\/?)([a-zA-Z][\w:-]*)((?:\s+[a-zA-Z][\w:-]*="[^"<]*")*)\s*(\/?)>/g)) {
    const text = s.slice(at, m.index)
    assert.ok(!/[<>]|&(?!(?:amp|lt|gt|quot|#\d+);)/.test(text), `stray markup or bare & in text: ${JSON.stringify(text)}`)
    at = m.index! + m[0].length
    const [, close, name, , self] = m
    if (close) assert.equal(stack.pop(), name, `</${name}> closes the wrong element`)
    else if (!self) { if (!stack.length) roots++; stack.push(name) }
    else if (!stack.length) roots++
  }
  assert.equal(at, s.length, `unparsed markup after offset ${at}: ${s.slice(at, at + 40)}`)
  assert.deepEqual(stack, [], 'every element is closed')
  assert.equal(roots, 1, 'one root element')
}

test('canny: every pose is well-formed SVG, sized by its height, 96 units tall', () => {
  assert.deepEqual([...POSES], ['wait', 'yes', 'no', 'robot', 'phone', 'talk', 'shelf', 'empty', 'wind', 'sleep'])
  for (const pose of POSES) for (const size of [48, 96, 240]) {
    const svg = canny(pose, { size })
    wellFormed(svg)
    const [, w] = /^<svg [^>]*viewBox="0 0 (\d+) 96"/.exec(svg) ?? []
    assert.ok(w, `${pose}: a viewBox 96 units tall`)
    assert.match(svg, new RegExp(`^<svg xmlns="http://www.w3.org/2000/svg" class="canny canny-${pose}" `))
    assert.match(svg, new RegExp(` width="${Math.round(size * +w / 96)}" height="${size}"`), `${pose} at ${size}`)
  }
  assert.throws(() => canny('dance'), /no pose "dance"/)
})

test('canny: a title names the picture; without one it is hidden', () => {
  for (const pose of POSES) {
    const hidden = canny(pose)
    assert.match(hidden, /^<svg [^>]*aria-hidden="true" focusable="false">/)
    assert.ok(!/role=|<title>|aria-label/.test(hidden), `${pose}: hidden pictures have no name`)
    const named = canny(pose, { title: 'Canny & the "y/N?" <sign>' })
    wellFormed(named)
    assert.match(named, /^<svg [^>]*role="img" aria-label="Canny &amp; the &quot;y\/N\?&quot; &lt;sign&gt;"><title>Canny &amp; the &quot;y\/N\?&quot; &lt;sign&gt;<\/title>/)
    assert.ok(!/aria-hidden/.test(named))
  }
})

test('canny: colours come only from the palette variables, with the light values as fallbacks; flat, no font, small', () => {
  for (const pose of POSES) {
    const svg = canny(pose, { title: 'Canny' })
    for (const [, attr, value] of svg.matchAll(/\s(fill|stroke)="([^"]*)"/g)) {
      if (value === 'none') continue
      const m = /^var\(--([a-z]+), (#[0-9a-f]{6})\)$/.exec(value)
      assert.ok(m, `${pose}: ${attr}="${value}" is not a palette variable`)
      const key = TOKEN[m[1]]
      assert.ok(key, `${pose}: --${m[1]} is not in the palette`)
      assert.equal(m[2], (COLORS.light as Record<string, string>)[key], `${pose}: --${m[1]} falls back to COLORS.light.${key}`)
    }
    // every colour literal sits inside one of those fallbacks
    const bare = svg.replace(/var\(--[a-z]+, #[0-9a-f]{6}\)/g, '')
    assert.ok(!/#[0-9a-f]{3,8}\b|rgba?\(|hsla?\(/i.test(bare), `${pose}: a colour outside the palette fallbacks`)
    assert.ok(!/<(linearGradient|radialGradient|filter|style|text|image|script|foreignObject)\b|\sstyle=|\sid=|url\(/.test(svg), `${pose}: flat fills, no font, no inline style, no ids`)
    assert.ok(Buffer.byteLength(canny(pose)) < 3000, `${pose}: ${Buffer.byteLength(canny(pose))} B (budget 3 KB)`)
  }
})

test('the mark: three paths on a 32 grid, the can takes --heat, the lid and the eyes the text colour', () => {
  for (const d of [MARK_INK, MARK_ACCENT, MARK_EYES]) assert.match(d, /^M[\d.]+ [\d.]+[MLHVAaZz\d. -]+Z$/)
  assert.equal(MARK_EYES.match(/M/g)!.length, 2, 'two eyes')
  const m = mark(24)
  wellFormed(m)
  assert.match(m, /viewBox="0 0 32 32" width="24" height="24" aria-hidden="true" focusable="false"/)
  assert.ok(m.includes(`<path fill="var(--heat, ${COLORS.light.accent})" d="${MARK_ACCENT}"/><path fill="currentColor" d="${MARK_INK}${MARK_EYES}"/>`))
  const home = logo('/')
  wellFormed(home)
  assert.match(home, /^<a class="logo" href="\/" aria-label="Tin home"><svg class="mark" [^>]*>(?:<path [^>]*\/>){2}<\/svg><span>tin<\/span><\/a>$/, 'lowercase word, a named link')
  for (const scheme of ['light', 'dark'] as const) {
    assert.deepEqual(Object.keys(COLORS[scheme]).sort(), ['accent', 'bubble', 'ground', 'ink', 'line', 'mint', 'mute', 'panel', 'sky', 'sun', 'tin', 'warm'])
    for (const v of Object.values(COLORS[scheme])) assert.match(v, /^#[0-9a-f]{6}$/)
  }
})

test('COLORS is docs/public/m.css: each picture colour is its token, dark on :root and light under data-theme="light"', () => {
  const css = readFileSync(join(root, 'docs/public/m.css'), 'utf8').replace(/\/\*[\s\S]*?\*\//g, '')
  const vars = (re: RegExp) => Object.fromEntries([...re.exec(css)![1].matchAll(/--([\w-]+):([^;]+)/g)].map((m) => [m[1], m[2].trim()]))
  const dark = vars(/^:root\s*\{([^}]*)\}/m), light = { ...dark, ...vars(/^:root\[data-theme="light"\]\s*\{([^}]*)\}/m) }
  const token = { ...TOKEN, 'ink-line': 'line', acc: 'warm' }
  for (const [scheme, v] of [['dark', dark], ['light', light]] as const) for (const [name, key] of Object.entries(token)) {
    const value = /^var\(--([\w-]+)\)$/.exec(v[name])?.[1] ?? name
    assert.equal((COLORS[scheme] as Record<string, string>)[key], v[value], `COLORS.${scheme}.${key} is --${name}`)
  }
})

test('the icon and logo files on disk are what site/brand.mjs draws (node site/og.mjs)', () => {
  for (const f of ['site/public/favicon.svg', 'docs/public/favicon.svg']) assert.equal(readFileSync(join(root, f), 'utf8'), favicon(), f)
  wellFormed(favicon().trim())
  const files = logoFiles()
  assert.deepEqual(readdirSync(join(root, 'assets/logo')).sort(), Object.keys(files).sort(), 'assets/logo holds exactly the current set')
  for (const [name, svg] of Object.entries(files)) {
    wellFormed(svg.trim())
    assert.equal(readFileSync(join(root, 'assets/logo', name), 'utf8'), svg, `assets/logo/${name}`)
  }
})
