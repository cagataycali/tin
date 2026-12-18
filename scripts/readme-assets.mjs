// Draws the README's pictures (assets/readme/*.svg) from the same sources as tin.ad: the mark from site/brand.mjs and the
// refusal from the compiler, on site/snippets/pay.tin. Light and dark files for <picture>; no script, no animation.
//   hero-<theme>.svg      the mark, the name and the one line
//   refusal-<theme>.svg   what the compiler says to an unsafe program
//   node scripts/readme-assets.mjs           rewrite assets/readme/
//   node scripts/readme-assets.mjs --check   exit 1 if they are out of date (tests/agents-md.test.ts)
import { readFileSync, writeFileSync, existsSync, mkdirSync } from 'node:fs'
import { join, dirname } from 'node:path'
import { fileURLToPath } from 'node:url'
import { MARK_INK, MARK_ACCENT, MARK_EYES, WORD, WORD_WIDTH, COLORS } from '../site/brand.mjs'
import { compile, CompileError } from '../src/compiler.ts'

const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..'), DIR = join(ROOT, 'assets/readme')
// GitHub picks the file by the reader's scheme (README.md's <picture>), so both are drawn: the palette of each theme
const THEMES = COLORS
const esc = (s) => s.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;')
const SANS = "-apple-system,BlinkMacSystemFont,'Segoe UI',Helvetica,Arial,sans-serif"
const LINE = 'A programming language for agents and the robots they move.'

// the lock-up as on tin.ad (site/brand.mjs): the mark, then "tin" in outlines (README pictures cannot load the web font)
const K = 2.25, WK = 28 / 32, WX = 32 + 8 * 32 / 24, WY = 26
const LOCK = (WX + WORD_WIDTH * WK) * K, X0 = Math.round((560 - LOCK) / 2 * 100) / 100
const hero = (c) => `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 560 168" width="560" height="168" role="img" aria-label="Tin. ${LINE}">
<g transform="translate(${X0} 12) scale(${K})"><path fill="${c.accent}" d="${MARK_ACCENT}"/><path fill="${c.ink}" d="${MARK_INK}${MARK_EYES}"/><path fill="${c.ink}" transform="translate(${Math.round(WX * 100) / 100} ${WY}) scale(${WK})" d="${WORD}"/></g>
<text x="280" y="138" fill="${c.mute}" font-family="${SANS}" font-size="18" text-anchor="middle">${LINE}</text>
</svg>
`

// the error as the compiler words it, long lines wrapped with a hanging indent
function refusalLines() {
  const src = readFileSync(join(ROOT, 'site/snippets/pay.tin'), 'utf8')
  try { compile(src, 'pay.tin') } catch (e) {
    if (!(e instanceof CompileError)) throw e
    return e.message.trimEnd().split('\n').flatMap((line) => {
      if (/^\s*(\d+\s*)?\|/.test(line)) return [line]
      const indent = ' '.repeat(line.search(/\S/) + 2)
      const out = []
      for (const word of line.split(/(?<=\S) /)) {
        if (out.length && (out.at(-1) + ' ' + word).length <= 84) out[out.length - 1] += ' ' + word
        else out.push(out.length ? indent + word : word)
      }
      return out
    })
  }
  throw new Error('readme-assets: site/snippets/pay.tin compiles; the picture shows it being refused')
}
function refusal(c, lines) {
  const LH = 21, H = 44 + lines.length * LH
  const body = lines.map((l, i) => {
    const t = esc(l).replace(/^error/, `<tspan fill="${c.warm}" font-weight="700">error</tspan>`).replace(/\^+/, `<tspan fill="${c.warm}" font-weight="700">$&</tspan>`)
    return `<text x="24" y="${38 + i * LH}">${t}</text>`
  }).join('')
  return `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 760 ${H}" width="760" height="${H}" role="img" aria-label="${esc(lines.join(' ').replace(/\s+/g, ' '))}">
<style>text{font:13px ui-monospace,SFMono-Regular,Menlo,Consolas,monospace;fill:${c.ink};white-space:pre}</style>
<clipPath id="p"><rect x="1" y="1" width="758" height="${H - 2}" rx="12"/></clipPath>
<g clip-path="url(#p)"><rect width="760" height="${H}" fill="${c.panel}"/><rect width="760" height="8" fill="${c.accent}"/></g><rect x="1" y="1" width="758" height="${H - 2}" rx="12" fill="none" stroke="${c.line}" stroke-width="2"/>
${body}
</svg>
`
}

const lines = refusalLines()
const want = {}
for (const [name, c] of Object.entries(THEMES)) { want[`hero-${name}.svg`] = hero(c); want[`refusal-${name}.svg`] = refusal(c, lines) }
const stale = []
mkdirSync(DIR, { recursive: true })
for (const [f, svg] of Object.entries(want)) {
  if (Buffer.byteLength(svg) > 40_000) throw new Error(`readme-assets: ${f} is ${Buffer.byteLength(svg)} B (budget 40 KB)`)
  const p = join(DIR, f)
  if (!existsSync(p) || readFileSync(p, 'utf8') !== svg) { stale.push(f); if (!process.argv.includes('--check')) writeFileSync(p, svg) }
}
if (process.argv.includes('--check') && stale.length) { console.error(`assets/readme out of date (${stale.join(', ')}): run node scripts/readme-assets.mjs`); process.exit(1) }
console.log(stale.length ? `assets/readme: wrote ${stale.join(', ')}` : 'assets/readme is up to date')
