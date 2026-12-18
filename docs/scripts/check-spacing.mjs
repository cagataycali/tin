// The 8-pt grid: every margin, padding and gap in the site's CSS is 0, auto, a token, or a multiple of
// 4 px (0.25rem: the half-step of the 8-pt grid). Below 4 px only 2 px steps are allowed (hairline optical nudges).
// `node scripts/check-spacing.mjs --fix` snaps every off-grid value to the nearest allowed one.
import { readFileSync, writeFileSync, readdirSync, statSync } from 'node:fs'
import { join } from 'node:path'
const root = new URL('..', import.meta.url).pathname
const files = []
const walk = (d) => { for (const f of readdirSync(d)) { const p = join(d, f); if (statSync(p).isDirectory()) walk(p); else if (/\.(css|astro)$/.test(f)) files.push(p) } }
walk(join(root, 'public')); walk(join(root, 'src'))
const fix = process.argv.includes('--fix')
const decl = /(?<![-\w])((?:margin|padding)(?:-[a-z-]+)?|gap|row-gap|column-gap)(\s*:\s*)([^;}"\n]+)/g
const snap = (px) => { const a = Math.abs(px); const s = a < 3 ? Math.round(a / 2) * 2 : Math.round(a / 4) * 4; return Math.sign(px) * s }
const ok = (px) => { const a = Math.abs(px); return a % 4 === 0 || a === 2 }
const bad = []
for (const f of files) {
  const src = readFileSync(f, 'utf8')
  const out = src.replace(decl, (all, prop, sep, val) => {
    const nv = val.replace(/(-?\d*\.?\d+)(rem|px)\b/g, (m, n, u) => {
      const px = u === 'rem' ? +n * 16 : +n
      if (ok(px)) return m
      const line = src.slice(0, src.indexOf(all)).split('\n').length
      bad.push(`${f.slice(root.length)}:${line} ${prop}: ${m}`)
      const s = snap(px)
      return s === 0 ? '0' : u === 'px' ? `${s}px` : `${+(s / 16).toFixed(4)}rem`
    })
    return prop + sep + nv
  })
  if (fix && out !== src) writeFileSync(f, out)
}
if (bad.length && !fix) {
  console.error(`check-spacing: ${bad.length} margin/padding/gap values are off the 8-pt grid (multiples of 0.25rem / 4 px):\n  ` + bad.slice(0, 20).join('\n  ') + '\n  fix: node scripts/check-spacing.mjs --fix')
  process.exit(1)
}
console.log(fix ? `check-spacing: snapped ${bad.length} values to the grid` : 'check-spacing: every margin, padding and gap is on the 8-pt grid')
