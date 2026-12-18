// The web highlighter (docs/src/lib/highlight.ts, used at build time on tin.ad and the docs, and in the playground)
// against the compiler's own lexer, on every .tin file in the repo.

import { test } from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync, readdirSync, statSync, existsSync, writeFileSync } from 'node:fs'
import { join, relative } from 'node:path'
import { tokenize, type Token } from '../src/lexer.ts'
import { highlight } from '../docs/src/lib/highlight.ts'

const root = join(import.meta.dirname, '..')

function tinFiles(dir: string, out: string[] = []): string[] {
  for (const name of readdirSync(dir)) {
    if (name === 'node_modules' || name.startsWith('.') || name === 'dist') continue
    const p = join(dir, name)
    if (statSync(p).isDirectory()) tinFiles(p, out)
    else if (name.endsWith('.tin')) out.push(p)
  }
  return out
}
const files = ['examples', 'std', 'site/snippets', 'docs/syntax', 'compiler'].filter((d) => existsSync(join(root, d))).flatMap((d) => tinFiles(join(root, d)))

/** The class of every source character, read back from the HTML ('' = plain). */
function classesOf(html: string): { text: string; cls: string[] } {
  let text = ''
  const cls: string[] = []
  const stack: string[] = []
  for (const m of html.matchAll(/<span class="(\w+)">|<\/span>|&lt;|&gt;|&amp;|[^<&]/g)) {
    if (m[1]) stack.push(m[1])
    else if (m[0] === '</span>') stack.pop()
    else {
      const ch = m[0] === '&lt;' ? '<' : m[0] === '&gt;' ? '>' : m[0] === '&amp;' ? '&' : m[0]
      text += ch
      for (let k = 0; k < ch.length; k++) cls.push(stack.at(-1) ?? '')
    }
  }
  return { text, cls }
}

function flat(toks: Token[], out: Token[] = []): Token[] {
  for (const t of toks) {
    out.push(t)
    for (const p of t.parts ?? []) if (typeof p !== 'string') flat(p, out)
  }
  return out
}

test(`highlight: lossless and agrees with the lexer on ${files.length} .tin files`, () => {
  assert.ok(files.length > 300, `only ${files.length} .tin files found`)
  let checked = 0
  const wrong: string[] = []
  for (const f of files) {
    const src = readFileSync(f, 'utf8')
    const { text, cls } = classesOf(highlight(src))
    assert.equal(text, src, `${relative(root, f)}: highlighting changed the text`)
    let toks: Token[]
    try { toks = flat(tokenize(src)) } catch { continue } // files that are meant not to lex (error fixtures)
    for (const t of toks) {
      const want = t.kind === 'kw' ? (['true', 'false'].includes(t.text) ? 'l' : 'k')
        : t.kind === 'int' || t.kind === 'float' ? 'n'
        : t.kind === 'duration' || t.kind === 'frequency' || t.kind === 'angle' ? 'n'
        : t.kind === 'char' ? 's' : undefined
      if (!want) continue
      checked++
      // a keyword used as a field name (`tool: bool`) is coloured as the field it is
      if (t.kind === 'kw' && cls[t.s] === 'm' && /^\s*:/.test(src.slice(t.e))) continue
      if (cls[t.s] !== want) wrong.push(`${relative(root, f)}:${src.slice(0, t.s).split('\n').length} '${t.text}' is '${cls[t.s]}', want '${want}'`)
    }
    // every string literal starts in string colour (or its f prefix)
    for (const t of toks) if (t.kind === 'str' && !['s'].includes(cls[t.s])) wrong.push(`${relative(root, f)}:${src.slice(0, t.s).split('\n').length} string '${t.text.slice(0, 20)}' is '${cls[t.s]}'`)
  }
  assert.ok(checked > 10000, `only ${checked} tokens checked`)
  assert.deepEqual(wrong.slice(0, 20), [])
})

test('highlight: contextual keywords, units, holes, guarded (snapshot)', () => {
  const src = readFileSync(join(root, 'tests/fixtures/highlight/tour.tin'), 'utf8')
  const snap = join(root, 'tests/fixtures/highlight/tour.html')
  const html = highlight(src)
  if (process.env.UPDATE_SNAPSHOTS) writeFileSync(snap, html)
  assert.equal(html, readFileSync(snap, 'utf8'), 'run UPDATE_SNAPSHOTS=1 node --test tests/highlight.test.ts and review the diff')
})

test('highlight: a word that is a keyword only in context stays a name elsewhere', () => {
  const c = (s: string) => classesOf(highlight(s)).cls
  assert.equal(c('let test = 1')[4], '') // test as a name
  assert.equal(c('test "adds" { }')[0], 'k')
  assert.equal(c('let server = 1')[4], '')
  assert.equal(c('approve send(1)')[0], 'g')
  assert.equal(c('let approve = 1')[4], '')
  assert.equal(c('guarded tool fn f() {}')[0], 'g')
  assert.equal(c('let loop = 2')[4], '')
  assert.equal(c('x2s')[2], '') // not a duration inside a name
})

// the colour tokens of docs/public/m.css (Wind-up, docs/DESIGN-LANGUAGE.md): dark on :root (the default), light under
// :root[data-theme="light"] (the reader's choice), and WCAG contrast in both. A token that names another (--ink-line:
// var(--fg)) is read as the colour it names.
const tokens = () => {
  const css = readFileSync(join(root, 'docs/public/m.css'), 'utf8').replace(/\/\*[\s\S]*?\*\//g, '')
  const block = (re: RegExp, what: string) => { const m = re.exec(css); assert.ok(m, `docs/public/m.css: no ${what} block`); return m[1] }
  const hex = (h: string) => (h.length === 4 ? '#' + [...h.slice(1)].map((c) => c + c).join('') : h).toLowerCase()
  const vars = (b: string) => Object.fromEntries([...b.matchAll(/--([\w-]+):\s*([^;]+?)\s*(?=;|$)/g)].map((m) => [m[1], m[2]]))
  const colours = (v: Record<string, string>) => {
    const out: Record<string, string> = {}
    const read = (k: string, seen = 0): string | undefined => {
      const x = v[k]
      if (!x || seen > 4) return undefined
      if (/^#[0-9a-f]{3}$|^#[0-9a-f]{6}$/i.test(x)) return hex(x)
      const ref = /^var\(--([\w-]+)\)$/.exec(x)
      return ref ? read(ref[1], seen + 1) : undefined
    }
    for (const k of Object.keys(v)) { const c = read(k); if (c) out[k] = c }
    return out
  }
  const dark = vars(block(/^:root\s*\{([^}]*)\}/m, ':root'))
  const light = { ...dark, ...vars(block(/^:root\[data-theme="light"\]\s*\{([^}]*)\}/m, ':root[data-theme="light"]')) }
  return [['dark', colours(dark)], ['light', colours(light)]] as const
}
const lum = (h: string) => {
  const c = [1, 3, 5].map((i) => parseInt(h.slice(i, i + 2), 16) / 255).map((v) => (v <= 0.03928 ? v / 12.92 : ((v + 0.055) / 1.055) ** 2.4))
  return 0.2126 * c[0] + 0.7152 * c[1] + 0.0722 * c[2]
}
const ratio = (a: string, b: string) => { const [x, y] = [lum(a), lum(b)].sort((p, q) => q - p); return (x + 0.05) / (y + 0.05) }
const below = (pairs: [string, string[]][], min: number) => {
  const low: string[] = []
  for (const [mode, v] of tokens()) for (const [f, grounds] of pairs) for (const b of grounds) {
    assert.ok(v[f] && v[b], `--${f} or --${b} missing (${mode})`)
    const r = ratio(v[f], v[b])
    if (r < min) low.push(`${mode} --${f} on --${b}: ${r.toFixed(2)}`)
  }
  return low
}

test('the theme is the page\'s, not the system\'s: dark on :root, light only under data-theme="light"', () => {
  const css = readFileSync(join(root, 'docs/public/m.css'), 'utf8')
  assert.doesNotMatch(css, /prefers-color-scheme/, 'a visitor\'s system setting does not pick the colours (site/theme.mjs does)')
  assert.match(css, /^:root\s*\{[^}]*color-scheme:dark\}/m)
  assert.match(css, /^:root\[data-theme="light"\]\s*\{[^}]*color-scheme:light\}/m)
  // the colours both themes set are the same set of tokens
  const [[, dark], [, light]] = tokens()
  assert.deepEqual(Object.keys(light).sort(), Object.keys(dark).sort())
})

test('highlight colours: every code token and text colour is AA (>= 4.5:1) on the panel, page and wash, light and dark', () => {
  const fgs = ['c-t', 'c-s', 'c-n', 'c-i', 'c-m', 'acc', 'ok', 'flux', 'mute', 'fg']
  assert.deepEqual(below(fgs.map((f) => [f, ['panel', 'bg', 'wash']]), 4.5), [])
})

test('toy fills: the ink printed on sun, mint, sky and bubble is 7:1 or more; on tomato and --acc AA, light and dark', () => {
  // 7:1, not the 8:1 of the bright palette: the aged fills are muted, so ink on them sits between 7.1 and 8.9 (AAA)
  assert.deepEqual(below([['on-fill', ['sun', 'mint', 'sky', 'bubble']]], 7), [])
  // tomato's own ink: deep ink at night, cream by day (no ink reaches 4.5:1 on a tomato that keeps 3:1 on the light ground)
  assert.deepEqual(below([['on-heat', ['heat']], ['on-acc', ['acc']]], 4.5), [])
})

test('shapes and outlines: tomato and the outline of every control are 3:1 or more against what is around them', () => {
  // tomato as a shape (a refusal's band, the mark's can, a status dot) on the page
  assert.deepEqual(below([['heat', ['bg']]], 3), [])
  // --edge, --lift and the toggles' rings are --ink-line, on the page, a plate and the wash; fields are ringed in --mute
  assert.deepEqual(below([['ink-line', ['bg', 'panel', 'wash']], ['mute', ['bg', 'panel', 'wash']]], 3), [])
  const css = readFileSync(join(root, 'docs/public/m.css'), 'utf8')
  for (const t of ['--edge:2px solid var(--ink-line)', '--lift:4px 4px 0 var(--ink-line)', '--lift-s:2px 2px 0 var(--ink-line)']) assert.ok(css.includes(t), t)
})
