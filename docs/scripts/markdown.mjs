// After `astro build` (and search-index.mjs, which adds heading ids): every page's <main> as Markdown, for agents
// and for "Copy as Markdown". Writes <page>/index.md, llms-full.txt (Learn then Reference, in reading order, then the
// language specification) and sitemap.xml.
// The page Markdown comes from the built HTML, so code and outputs are exactly what the page shows.
import { readFileSync, writeFileSync, readdirSync, statSync } from 'node:fs'
import { join, relative, dirname } from 'node:path'

const dist = new URL('../dist/', import.meta.url).pathname
const site = 'https://tin.ad/docs/'
const files = []
const walk = (d) => { for (const f of readdirSync(d)) { const p = join(d, f); statSync(p).isDirectory() ? walk(p) : f === 'index.html' && files.push(p) } }
walk(dist)

const ent = { amp: '&', lt: '<', gt: '>', quot: '"', '#39': "'", apos: "'", nbsp: ' ' }
const decode = (s) => s.replace(/&(#x?[0-9a-f]+|\w+);/gi, (m, e) => ent[e] ?? (e[0] === '#' ? String.fromCodePoint(e[1] === 'x' ? parseInt(e.slice(2), 16) : Number(e.slice(1))) : m))
const strip = (s) => decode(s.replace(/<[^>]+>/g, ''))

// what the Markdown leaves out on purpose: scripts, styles, drawings, buttons, page tools and pagers
export const prune = (html) => html
    // a diagram (components/diagrams) is its title and description in words
    .replace(/<svg class="dg-w"[^>]*>\s*<title[^>]*>([\s\S]*?)<\/title>\s*<desc[^>]*>([\s\S]*?)<\/desc>[\s\S]*?<\/svg>/g, '<p>Diagram: $1. $2</p>')
    .replace(/<label class="(?:dg-stop|build-stop)">[\s\S]*?<\/label>/g, '')
    .replace(/<script\b[\s\S]*?<\/script>/g, '').replace(/<style\b[\s\S]*?<\/style>/g, '').replace(/<svg\b[\s\S]*?<\/svg>/g, '')
    .replace(/<button\b[\s\S]*?<\/button>/g, '').replace(/<aside class="page-tools"[\s\S]*?<\/aside>/g, '').replace(/<nav class="(pager|jump|index)"[\s\S]*?<\/nav>/g, '')
    .replace(/<details class="index-m"[\s\S]*?<\/details>/g, '')
    .replace(/<p class="progress"[^>]*>[\s\S]*?<\/p>/g, '')
export function toMarkdown(html, pageUrl) {
  let h = prune(html)
  const blocks = []
  const keep = (md) => `\u0000${blocks.push(md) - 1}\u0000`
  const restore = (t) => { while (/\u0000\d+\u0000/.test(t)) t = t.replace(/\u0000(\d+)\u0000/g, (_, i) => blocks[i]); return t }
  // code first, so nothing inside it is touched
  h = h.replace(/<pre\b([^>]*)>([\s\S]*?)<\/pre>/g, (_, attrs, body) => {
    const cls = /class="([^"]*)"/.exec(attrs)?.[1] ?? ''
    // highlighted code is Tin; a block of commands is sh; anything else that is not output is text
    const plain = strip(body).trim()
    const lang = /\bout\b/.test(cls) ? 'text' : /<span class="[a-z]"/.test(body) ? 'tin'
      : /\binstall\b/.test(cls) || /^(\$ |tin |tinc |curl |mkdir |cd |npm |export |echo |source |nano |python3 |pip |git |docker |eval |wasmtime |[A-Z][A-Z0-9_]+=)/.test(plain) ? 'sh' : 'text'
    const label = /\bout\b/.test(cls) ? (/\berr\b/.test(cls) ? '<!-- compiler output -->\n' : '<!-- output -->\n') : ''
    return keep(`\n\n${label}\`\`\`${lang}\n${strip(body).replace(/\n+$/, '')}\n\`\`\`\n\n`)
  })
  h = h.replace(/<figcaption\b[^>]*>([\s\S]*?)<\/figcaption>/g, (_, c) => {
    const parts = [...c.matchAll(/<(span|code|strong)\b[^>]*>([\s\S]*?)<\/\1>/g)].map((m) => strip(m[2]).replace(/\s+/g, ' ').trim()).filter(Boolean)
    const t = parts.length ? parts.join(' · ') : strip(c).replace(/\s+/g, ' ').trim()
    return t ? keep(`\n\n*${t}*\n`) : ''
  })
  h = h.replace(/<table\b[\s\S]*?<\/table>/g, (t) => {
    const rows = [...t.matchAll(/<tr\b[\s\S]*?<\/tr>/g)].map((r) => [...r[0].matchAll(/<t[hd]\b[^>]*>([\s\S]*?)<\/t[hd]>/g)].map((c) => restore(strip(inline(c[1]))).replace(/\|/g, '\\|').replace(/\s+/g, ' ').trim()))
    if (!rows.length) return ''
    const w = Math.max(...rows.map((r) => r.length))
    const line = (r) => `| ${Array.from({ length: w }, (_, i) => r[i] ?? '').join(' | ')} |`
    return keep(`\n\n${line(rows[0])}\n|${' --- |'.repeat(w)}\n${rows.slice(1).map(line).join('\n')}\n\n`)
  })
  // a code span whose text holds backticks needs a longer fence (CommonMark)
  function tick(t) { const run = Math.max(0, ...[...t.matchAll(/`+/g)].map((m) => m[0].length)); const f = '`'.repeat(run + 1); return run ? `${f} ${t} ${f}` : f + t + f }
  function inline(s) {
    return s
      // inline code: strip tags, THEN decode, and park it so no later tag-strip can eat a decoded `<T>`
      .replace(/<code\b[^>]*>([\s\S]*?)<\/code>/g, (_, c) => keep(tick(strip(c))))
      // Astro minifies the gaps between separate terms, controls and labels. Restore them outside code.
      .replace(/<\/(?:dt|label|option)>/g, ' ').replace(/<\/span>\s*(?=<span\b)/g, ' ')
      .replace(/<\/a>\s*(?=<a\b)/g, '</a> ')
      .replace(/<a\b[^>]*href="([^"]*)"[^>]*>([\s\S]*?)<\/a>/g, (_, href, t) => { const text = strip(t).trim(); if (!text) return ''; const u = href.startsWith('#') ? href : new URL(href, pageUrl).href; return keep(`[${text}](${u})`) })
      .replace(/<(strong|b)\b[^>]*>([\s\S]*?)<\/\1>/g, '**$2**').replace(/<(em|i)\b[^>]*>([\s\S]*?)<\/\1>/g, '*$2*')
      .replace(/<br\s*\/?>/g, '\n')
  }
  h = inline(h)
  h = h.replace(/<h([1-4])\b[^>]*>([\s\S]*?)<\/h\1>/g, (_, n, t) => `\n\n${'#'.repeat(Number(n))} ${keep(strip(t).replace(/\s+/g, ' ').trim())}\n\n`)
  h = h.replace(/<li\b[^>]*>/g, '\n- ').replace(/<\/(p|div|section|article|ul|ol|li|details|figure|aside|header|fieldset)>/g, '\n\n').replace(/<summary\b[^>]*>/g, '\n\n**').replace(/<\/summary>/g, '**\n\n')
  h = strip(h).replace(/(?<=\S)[ \t]{2,}/g, ' ')
  // tidy prose whitespace first, then put the code and tables back untouched
  h = h.split('\n').map((l) => l.replace(/[ \t]+$/, '').replace(/^[ \t]+(?=[^-\s])/, '')).join('\n').replace(/\n{3,}/g, '\n\n')
  // blocks may hold other blocks (a code span in a table cell or a link), so restore until none are left
  h = restore(h)
  h = h.replace(/^[ \t]+$/gm, '').replace(/\n{3,}/g, '\n\n')
  // tight lists: no blank line between two items
  h = h.replace(/^(- .*)\n\n(?=- )/gm, '$1\n').replace(/^(- .*)\n\n(?=- )/gm, '$1\n')
  return h.trim() + '\n'
}

const pages = []
for (const file of files) {
  const rel = relative(dist, dirname(file))
  const url = new URL(rel ? rel + '/' : '', site).href
  const html = readFileSync(file, 'utf8')
  const main = /<main id="main"[^>]*>([\s\S]*)<\/main>/.exec(html)?.[1]
  if (!main) continue
  const title = strip(/<title>([^<]*)/.exec(html)?.[1] ?? '').trim()
  const md = `<!-- ${title} · ${url} · generated from the built page -->\n\n` + toMarkdown(main, url)
  writeFileSync(join(dirname(file), 'index.md'), md)
  // an old address (lib/moved.ts) is not a page: it stays out of llms-full.txt and the sitemap
  // (nor is a page that asks not to be indexed, like the demo tin.ad frames)
  pages.push({ rel, url, md, moved: html.includes('http-equiv="refresh"') || html.includes('content="noindex"') })
}

const order = (rel) => {
  const learn = readFileSync(new URL('../src/lib/learn.ts', import.meta.url), 'utf8')
  const ref = readFileSync(new URL('../src/lib/ref.ts', import.meta.url), 'utf8')
  const ls = [...learn.matchAll(/c\('([^']+)'/g)].map((m) => m[1]), rs = [...ref.matchAll(/slug: '([^']+)'/g)].map((m) => m[1])
  const [sec, slug] = rel.split('/')
  if (sec === 'learn') return slug ? 100 + ls.indexOf(slug) : 99
  if (sec === 'ref') return slug ? 300 + rs.indexOf(slug) : 299
  return -1
}
const full = pages.filter((p) => !p.moved && order(p.rel) >= 0).sort((a, b) => order(a.rel) - order(b.rel))
// the pages are short; what models need in depth follows them, from the same files the tests check
const repo = new URL('../../', import.meta.url)
const text = (p) => readFileSync(new URL(p, repo), 'utf8')
const spec = readdirSync(new URL('docs/spec/', repo)).filter((f) => f.endsWith('.md')).sort().map((f) => text(`docs/spec/${f}`).trim())
writeFileSync(join(dist, 'llms-full.txt'), `# Tin: every page and the specification\n\n> Generated from the built site (${site}) and the repository. Every program and output on a page was compiled and run by the real compiler when the site was built.\n\n` + [...full.map((p) => p.md), ...spec].join('\n\n---\n\n') + '\n')
const urls = pages.filter((p) => !p.moved && !p.rel.startsWith('race')).map((p) => p.url).sort()
writeFileSync(join(dist, 'sitemap.xml'), `<?xml version="1.0" encoding="UTF-8"?>\n<urlset xmlns="http://www.sitemaps.org/schemas/sitemap/0.9">\n${urls.map((u) => `  <url><loc>${u}</loc></url>`).join('\n')}\n</urlset>\n`)
const kb = (s) => (Buffer.byteLength(s) / 1024).toFixed(0)
console.log(`markdown: ${pages.length} pages as index.md, llms-full.txt ${kb(readFileSync(join(dist, 'llms-full.txt'), 'utf8'))} KB (${full.length} learn + reference pages and the spec), sitemap.xml ${urls.length} URLs`)

// Gate: every <code> on a page must reach its index.md verbatim — a type like Option<Item> or a URL like
// https://tin-hello.<account>.workers.dev used to lose its <…> here, so agents read wrong signatures.
const norm = (t) => t.replace(/\s+/g, ' ').trim()
let bad = 0, checked = 0
for (const p of pages) {
  const main = /<main id="main"[^>]*>([\s\S]*)<\/main>/.exec(readFileSync(join(dist, p.rel, 'index.html'), 'utf8'))[1]
  const md = norm(p.md), mdTable = md.replace(/\\\|/g, '|')
  for (const m of prune(main).matchAll(/<code\b[^>]*>([\s\S]*?)<\/code>/g)) {
    const t = norm(strip(m[1]))
    if (!t) continue
    checked++
    if (!md.includes(t) && !mdTable.includes(t)) { if (bad++ < 20) console.error(`markdown: ${p.rel || '/'}/index.md lost code ${JSON.stringify(t.slice(0, 120))}`) }
  }
}
if (bad) { console.error(`markdown: ${bad} of ${checked} code spans differ between the HTML and its Markdown export`); process.exit(1) }
console.log(`markdown: all ${checked} code spans match their HTML verbatim`)

// Gate (claim only what is proven): no uniqueness claim on the home page without a written comparison.
const home = pages.find((p) => p.rel === '')?.md ?? ''
const proof = [[/only in tin|first language|the only language/i.test(home), 'the home page makes a uniqueness claim ("Only in Tin")'],
  [/live speech-to-speech/i.test(pages.find((p) => p.rel === 'ref/bidi')?.md ?? ''), '/ref/bidi says "live speech-to-speech" before any real spoken reply']]
for (const [bad, why] of proof) if (bad) { console.error(`markdown: proof-only rule: ${why}`); process.exit(1) }
console.log('markdown: proof-only checks pass (home, /ref/bidi)')
