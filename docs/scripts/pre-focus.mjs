// Code keeps its lines (no soft wrap: a wrapped line reads as different code), so a long one scrolls sideways.
// A box that scrolls must be reachable by keyboard (WCAG 2.1.1, axe scrollable-region-focusable): every <pre> in dist/
// gets tabindex="0" at build time, so pages need no script for it.
import { readFileSync, writeFileSync, readdirSync, statSync } from 'node:fs'
import { join } from 'node:path'
const dist = new URL('../dist', import.meta.url).pathname
let files = 0, n = 0
const walk = (d) => { for (const f of readdirSync(d)) { const p = join(d, f); if (statSync(p).isDirectory()) walk(p); else if (f.endsWith('.html')) fix(p) } }
const fix = (p) => {
  const html = readFileSync(p, 'utf8')
  const out = html.replace(/<pre\b(?![^>]*\b(?:tabindex=|aria-hidden=))([^>]*)>/g, (m, attrs) => { n++; return `<pre${attrs} tabindex="0">` })
  if (out !== html) { writeFileSync(p, out); files++ }
}
walk(dist)
console.log(`pre-focus: ${n} code boxes in ${files} pages made keyboard-reachable`)
