// Base-path link checker: every internal href/src in dist/ must start with BASE and resolve to a built file.
// Run after `astro build`. Fails the build on any broken or base-less internal link.
import { readFileSync, readdirSync, statSync, existsSync } from 'node:fs'
import { join, relative } from 'node:path'

const BASE = '/docs/'
const dist = new URL('../dist/', import.meta.url).pathname
const files = []
const walk = (d) => { for (const f of readdirSync(d)) { const p = join(d, f); statSync(p).isDirectory() ? walk(p) : files.push(p) } }
walk(dist)

const resolve = (url) => {
  const path = decodeURIComponent(url.split(/[?#]/)[0]).slice(BASE.length)
  const cands = [path, join(path, 'index.html'), path + '.html']
  return cands.some((c) => existsSync(join(dist, c)) && statSync(join(dist, c)).isFile()) || path === ''
}

const bad = []
let checked = 0
for (const f of files.filter((f) => /\.(html|css)$/.test(f))) {
  const text = readFileSync(f, 'utf8')
  const re = f.endsWith('.css') ? /url\(\s*['"]?([^'")]+)/g : /\s(?:href|src|action)=["']([^"']+)["']/g
  for (const m of text.matchAll(re)) {
    const u = m[1]
    if (/^(https?:|mailto:|data:|#|javascript:|blob:)/.test(u) || u.startsWith('//')) continue
    checked++
    const where = relative(dist, f)
    if (!u.startsWith('/')) { // relative link: resolve against the file's URL
      const abs = new URL(u, 'http://x' + BASE + relative(dist, f)).pathname
      if (!resolve(abs)) bad.push(`${where}: ${u} (relative → ${abs}) not found`)
      continue
    }
    if (!u.startsWith(BASE)) { bad.push(`${where}: ${u} is missing the ${BASE} base`); continue }
    if (!resolve(u)) bad.push(`${where}: ${u} not found in dist`)
  }
}
if (bad.length) { console.error(`check-links: ${bad.length} broken of ${checked}\n` + bad.join('\n')); process.exit(1) }
console.log(`check-links: ${checked} internal links in ${files.length} files, all under ${BASE} and resolved`)
