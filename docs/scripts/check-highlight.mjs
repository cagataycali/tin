// Every block of Tin code in the built docs (and tin.ad, when site/dist exists) is highlighted at build time.
// A <pre> is Tin when it has a Tin declaration or binding line and is not a terminal transcript; it must then carry
// highlight spans. Run by `npm run build` after astro (docs/package.json).
import { readFileSync, readdirSync, statSync, existsSync } from 'node:fs'
import { join, relative } from 'node:path'

const here = import.meta.dirname
const roots = [join(here, '../dist'), join(here, '../../site/dist')].filter(existsSync)
const html = (d, out = []) => {
  for (const n of readdirSync(d)) {
    const p = join(d, n)
    if (statSync(p).isDirectory()) html(p, out)
    else if (n.endsWith('.html')) out.push(p)
  }
  return out
}
const text = (h) => h.replace(/<[^>]+>/g, '').replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&quot;/g, '"').replace(/&amp;/g, '&')
const TIN = /^\s*(?:\/\/\/ |(?:guarded\s+)?(?:tool\s+)?fn\s+[A-Za-z_][\w.]*\s*[<(]|type\s+[A-Z]\w*\s*(?:<[^>]*>)?\s*=|agent\s+[A-Z]\w*\s*\{|let\s+\w+\s*(?::[^=]+)?=|server\s+[A-Z]\w*)/m
let blocks = 0
const bad = []
for (const root of roots) for (const f of html(root)) {
  const src = readFileSync(f, 'utf8')
  for (const m of src.matchAll(/<pre\b([^>]*)>([\s\S]*?)<\/pre>/g)) {
    const t = text(m[2])
    // another language (data-lang="ts", <code class="lang-js">) or compiler output is not Tin
    const lang = /data-lang="([^"]*)"/.exec(m[1])?.[1] ?? /^\s*<code class="lang-([\w-]+)"/.exec(m[2])?.[1]
    if ((lang && lang !== 'tin') || /class="[^"]*\berr\b/.test(m[1]) || /^\s*\$ /m.test(t) || !TIN.test(t)) continue
    blocks++
    if (!/<span class="[kgtsf]"/.test(m[2])) bad.push(`${relative(join(here, '../..'), f)}: ${t.trim().split('\n')[0].slice(0, 70)}`)
  }
}
if (bad.length) {
  console.error(`check-highlight: ${bad.length} Tin code blocks are not highlighted:\n  ` + bad.slice(0, 30).join('\n  '))
  process.exit(1)
}
console.log(`check-highlight: all ${blocks} Tin code blocks are highlighted`)
