// After `astro build`: give every h2/h3 in <main> an id (so search results and shared links can point at a
// section), then write dist/search.json, the index the ⌘K dialog loads on first use. Static, offline, no service.
import { readFileSync, writeFileSync, readdirSync, statSync } from 'node:fs'
import { join, relative } from 'node:path'
import { gzipSync } from 'node:zlib'

const dist = new URL('../dist/', import.meta.url).pathname
const skip = new Set(['404.html'])
const files = []
const walk = (d) => { for (const f of readdirSync(d)) { const p = join(d, f); statSync(p).isDirectory() ? walk(p) : f.endsWith('.html') && !/http-equiv="refresh"|content="noindex"/.test(readFileSync(p, 'utf8')) && files.push(p) } }   // moved pages (lib/moved.ts) and unlinked ones (noindex) are not results
walk(dist)

const ent = { amp: '&', lt: '<', gt: '>', quot: '"', '#39': "'", apos: "'", nbsp: ' ' }
// a diagram is found by its title and description, not by the words drawn in it (twice: wide and narrow)
const text = (h) => h.replace(/<svg class="dg-w"[^>]*>\s*<title[^>]*>([\s\S]*?)<\/title>\s*<desc[^>]*>([\s\S]*?)<\/desc>[\s\S]*?<\/svg>/g, ' $1. $2 ').replace(/<svg class="dg-n"[\s\S]*?<\/svg>|<label class="dg-stop">[\s\S]*?<\/label>/g, ' ').replace(/<script\b[\s\S]*?<\/script>/g, ' ').replace(/<style\b[\s\S]*?<\/style>/g, ' ')
  .replace(/<[^>]+>/g, ' ').replace(/&(#?\w+);/g, (m, e) => ent[e] ?? (e[0] === '#' ? String.fromCodePoint(Number(e.slice(1))) : m))
  .replace(/\s+/g, ' ').trim()
const slug = (s) => s.toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '').slice(0, 60) || 'section'
const kindOf = (u) => ({ learn: 'Learn', ref: 'Reference', tour: 'Tour', examples: 'Examples', bench: 'Benchmarks', play: 'Playground', install: 'Install', from: 'Guide' })[u.split('/')[0]] ?? 'Tin'

// navigation is not content: the reference index (sidebar and its phone twin), pagers and the pages' own doors
const content = (h) => h.replace(/<nav\b[\s\S]*?<\/nav>/g, ' ').replace(/<details class="index-m"[\s\S]*?<\/details>/g, ' ')

const pages = []
let added = 0
for (const file of files) {
  const rel = relative(dist, file)
  if (skip.has(rel)) continue
  let html = readFileSync(file, 'utf8')
  const m = /<main id="main"[^>]*>([\s\S]*)<\/main>/.exec(html)
  if (!m) continue
  let main = m[1]
  const used = new Set([...main.matchAll(/\sid="([^"]+)"/g)].map((x) => x[1]))
  main = main.replace(/<(h[23])((?:\s[^>]*)?)>([\s\S]*?)<\/\1>/g, (all, tag, attrs, inner) => {
    if (/\sid=/.test(attrs)) return all
    let id = slug(text(inner)), n = 2
    while (used.has(id)) id = `${slug(text(inner))}-${n++}`
    used.add(id); added++
    return `<${tag}${attrs} id="${id}">${inner}</${tag}>`
  })
  html = html.replace(m[1], () => main)
  writeFileSync(file, html)

  const url = rel.replace(/index\.html$/, '').replace(/\.html$/, '/')
  const title = text(/<h1[^>]*>([\s\S]*?)<\/h1>/.exec(main)?.[1] ?? /<title>([^<]*)/.exec(html)?.[1] ?? url)
  const secs = []
  const parts = content(main).split(/(?=<h[23][\s>])/)
  for (const part of parts) {
    const h = /^<h[23][^>]*id="([^"]+)"[^>]*>([\s\S]*?)<\/h[23]>/.exec(part)
    const body = text(h ? part.slice(h[0].length) : part.replace(/<h1[\s\S]*?<\/h1>/, ''))
    if (!h && !body) continue
    secs.push({ h: h ? text(h[2]) : '', a: h ? h[1] : '', x: body.slice(0, 700) })
  }
  pages.push({ u: url, t: title, k: kindOf(url), s: secs })
}
const order = ['Learn', 'Reference', 'Tour', 'Guide', 'Install', 'Examples', 'Benchmarks', 'Playground', 'Tin']
pages.sort((a, b) => order.indexOf(a.k) - order.indexOf(b.k) || a.u.localeCompare(b.u, 'en', { numeric: true }))
const json = JSON.stringify({ v: 1, pages })
writeFileSync(join(dist, 'search.json'), json)
console.log(`search-index: ${pages.length} pages, ${pages.reduce((n, p) => n + p.s.length, 0)} sections, ${(json.length / 1024).toFixed(0)} KB (gzip ≈ ${(gzipSync(json).length / 1024).toFixed(0)} KB); ${added} heading ids added`)

