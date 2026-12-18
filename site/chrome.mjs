// The one header and footer of every Tin surface: tin.ad (site/build.mjs), tin.ad/docs (docs Base.astro), tin.ad/pkg and
// api.tin.ad/console (cloud/). Same doors, same order, same lock-up (mark + Tin, then the section after a hairline). The top
// line holds start, learn, reference, playground and the console (a phone keeps learn, play and console); packages is in
// the footer and in the menu. The look is the "chrome" block of docs/public/m.css, shipped next to each surface's CSS.
import { logo } from './brand.mjs'

const ORIGIN = 'https://tin.ad'
export const REPO = 'https://github.com/cagataycali/tin'
export const LICENSE = 'Apache-2.0'
/** Tin may be called open source, and the repository linked, only when it is public. Flip this one line when it is: the
 *  header, the footer (repository and licence), the home page and the package pages follow. site/check.mjs asks GitHub
 *  anonymously and fails if built pages say "open source" while the repository answers 404. */
export const OPEN_SOURCE = false

/** [id, label, phone label, path]. Paths under /docs/ follow the docs base; the rest are tin.ad or api.tin.ad. */
export const DOORS = [
  ['start', 'Get started', 'Get started', '/docs/start/'],
  ['learn', 'Learn', 'Learn', '/docs/learn/'],
  ['ref', 'Reference', 'Ref', '/docs/ref/'],
  ['play', 'Playground', 'Play', '/docs/play/'],
  ['console', 'Console', 'Console', 'https://api.tin.ad/console'],
]
// reached from the menu and the footer, not the top line
export const MORE = [
  ['pkg', 'Packages', 'Packages', '/pkg'],
]
// what a phone keeps in the top line; everything is in the menu
const PHONE = new Set(['learn', 'play', 'console'])   // m.css keeps what fits beside the mark, section and Search

const esc = (s) => String(s).replace(/[&<>"]/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' })[c])

/**
 * @param {{ current?: string, section?: string, docsBase?: string, origin?: string, search?: boolean }} o
 *   current: the door id of this page · section: shown after the mark ("Packages") · docsBase: the docs base path
 *   (default /docs) · origin: '' for links on tin.ad itself, https://tin.ad from api.tin.ad · docsOrigin: the same for docs
 *   pages (the docs pass '' so a preview build links its own pages) · search: the docs search button
 */
export function header({ current, section, docsBase = '/docs', origin = '', docsOrigin = origin, search = false, open = OPEN_SOURCE } = {}) {
  const doors = open ? [...DOORS, ['github', 'GitHub', 'GitHub', REPO]] : DOORS
  const href = (p) => /^https?:/.test(p) ? p : p.startsWith('/docs/') ? docsOrigin + docsBase + p.slice(5) : origin + p
  // the top line gives phones the short label (Start, Ref, Play); the menu always has the long one
  const link = ([id, label, small, p], cls = '', both = false) => `<a${cls ? ` class="${cls}"` : ''} href="${esc(href(p))}"${id === current ? ' aria-current="page"' : ''}>${both && small !== label ? `<span class="w">${esc(label)}</span><span class="n">${esc(small)}</span>` : esc(label)}</a>`
  const home = logo((origin || '') + '/')
  const sect = section ? `<span class="sect" aria-hidden="true">${esc(section)}</span>` : ''
  return `<header class="site site-nav"><div class="in">${home}${sect}` +
    `<nav aria-label="Main">${doors.map((d) => link(d, PHONE.has(d[0]) ? '' : 'wide', true)).join('')}</nav>` +
    (search ? `<button class="find" type="button" hidden aria-keyshortcuts="/ Meta+K Control+K" title="Search (/ or ⌘K)">Search</button>` : '') +
    `<details class="menu"><summary aria-label="Menu">Menu</summary><nav aria-label="All pages">${[...doors, ...MORE].map((d) => link(d)).join('')}</nav></details>` +
    `</div></header>`
}

/** The theme switch, last on the footer line: a quiet button that reads what it switches to ("Light", or "Dark" once
 *  light is chosen; docs/public/m.css shows the right word from <html data-theme>, so it is right at first paint and its
 *  width never changes). Its name is that word and " theme"; a button whose words change with its state carries no
 *  aria-pressed (the name says what pressing does). Hidden until site/theme.mjs has run: without JavaScript it cannot
 *  work, and the page stays dark. */
export const THEME_SWITCH = '<button class="theme" type="button"><span class="l">Light</span><span class="d">Dark</span><span class="vh"> theme</span></button>'

/** The one muted footer line. extra: [label, href][] for this surface (version, Markdown twin…), shown first; the
 *  theme switch comes last. */
export function footer({ extra = [], docsBase = '/docs', origin = '', docsOrigin = origin, note = '', open = OPEN_SOURCE } = {}) {
  const source = open ? [['GitHub', REPO], [`${LICENSE} licence`, `${REPO}/blob/main/LICENSE`]] : []
  const o = origin, d = docsOrigin + docsBase
  const links = [...extra, ['Docs', `${d}/`], ['Benchmarks', `${d}/bench/`], ['Compare', `${d}/compare/`], ['Packages', `${o}/pkg`], ['Console', 'https://api.tin.ad/console'], ['llms.txt', `${d}/llms.txt`], ...source]
  return `<footer class="site-foot"><div class="in">${note ? `<span>${note}</span>` : ''}${links.map(([t, h]) => h ? `<span><a href="${esc(h)}">${esc(t)}</a></span>` : `<span>${t}</span>`).join('')}${THEME_SWITCH}</div></footer>`
}

export { ORIGIN }
