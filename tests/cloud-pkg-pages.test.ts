// tin.ad/pkg pages (cloud/pkg-pages.ts): search, package page, publisher page; escaped, no script but the theme, small.

import { test } from 'node:test'
import assert from 'node:assert/strict'
import { handle, memoryStore, sha256, type Deps } from '../cloud/platform.ts'
import { memoryPkgStore } from '../cloud/pkg.ts'
import { readmeHtml } from '../cloud/pkg-pages.ts'
import { THEME_JS } from '../site/theme.mjs'
import { bytes, pack } from '../src/pkg-archive.ts'

const TOKEN = 'tin_st_' + 'p'.repeat(43)
async function setup() {
  const store = memoryStore([], [])
  await store.putSession(await sha256(TOKEN), { owner: 'gh:101', login: 'alice', createdAt: Date.now(), expiresAt: Date.now() + 86400_000 })
  const kp = (await crypto.subtle.generateKey({ name: 'Ed25519' }, true, ['sign', 'verify'])) as CryptoKeyPair
  const deps: Deps = { store, sealKey: 'k'.repeat(40), runtime: { id: 'rt', modules: {} }, loader: () => ({ fetch: async () => new Response('') }), pkg: { store: memoryPkgStore(), signKey: await crypto.subtle.exportKey('jwk', kp.privateKey) } }
  return deps
}
async function publish(deps: Deps, name: string, version: string, files: Record<string, string>, toml = '') {
  const all = { 'tin.toml': `[package]\nname = "${name}"\nversion = "${version}"\ndescription = "Kit <b>for</b> you"\nlicense = "MIT"\n${toml}`, ...files }
  const r = await handle(new Request('https://api.tin.ad/pkg/v1/publish', { method: 'POST', body: pack(Object.entries(all).map(([path, t]) => ({ path, data: bytes(t) }))), headers: { authorization: `Bearer ${TOKEN}` } }), deps)
  assert.equal(r.status, 201, await r.text())
}
const get = (deps: Deps, path: string) => handle(new Request(`https://tin.ad${path}`), deps)

test('package pages have a canonical address, a share card and keyboard-reachable code', async () => {
  const deps = await setup()
  await publish(deps, '@alice/kit', '1.0.0', { 'lib.tin': 'fn one(): int => 1\n', 'README.md': '```\nlet x = 1\n```\n' })
  for (const [path, canonical] of [['/pkg', '/pkg'], ['/pkg/@alice', '/pkg/@alice'], ['/pkg/@alice/kit?v=1.0.0', '/pkg/%40alice/kit']]) {
    const html = await (await get(deps, path)).text()
    assert.ok(html.includes(`<link rel="canonical" href="https://tin.ad${canonical}">`), path)
    assert.match(html, /<meta property="og:image" content="https:\/\/tin\.ad\/og\/index\.png">[\s\S]*<meta name="twitter:card"/, path)
    assert.doesNotMatch(html, /<pre(?![^>]*tabindex="0")/, path)
  }
})

test('Tin’s own repository is linked only once it is public (OPEN_SOURCE), named before that; any other repository is linked', async () => {
  const { OPEN_SOURCE } = await import('../site/chrome.mjs')
  const deps = await setup()
  await publish(deps, '@alice/own', '1.0.0', { 'lib.tin': 'fn one(): int => 1\n' }, 'repository = "https://github.com/cagataycali/tin"\n')
  await publish(deps, '@alice/other', '1.0.0', { 'lib.tin': 'fn one(): int => 1\n' }, 'repository = "https://github.com/alice/other"\n')
  const own = await (await get(deps, '/pkg/@alice/own')).text()
  assert.ok(own.includes('github.com/cagataycali/tin'), own.slice(0, 200))
  assert.equal(own.includes('href="https://github.com/cagataycali/tin'), OPEN_SOURCE, own.slice(0, 200))
  assert.match(await (await get(deps, '/pkg/@alice/other')).text(), /href="https:\/\/github\.com\/alice\/other"/)
  // no publisher link that could answer 404
  assert.ok(!own.includes('href="/pkg/@cagataycali"'))
})

test('the Worker pages wear the shared design: cloud/design.ts is current with docs/public/m.css', async () => {
  const { execFileSync } = await import('node:child_process')
  execFileSync(process.execPath, [new URL('../cloud/design.mjs', import.meta.url).pathname, '--check'], { stdio: 'pipe' })
  const { DESIGN_CSS } = await import('../cloud/design.ts')
  const html = await (await get(await setup(), '/pkg')).text()
  assert.ok(html.includes(DESIGN_CSS) && html.includes('<header class="site site-nav">'), '/pkg has the tokens and the one header')
})

test('the package page: add line, caps, targets, README, API, versions; everything escaped and no script but the theme', async () => {
  const deps = await setup()
  const readme = '# Kit\n\nUse it.\n\n<script>alert(1)</script>\n\n[click](javascript:alert(1)) [docs](https://example.com/x)\n\n```\nlet x = "<tag>"\n```\n'
  await publish(deps, '@alice/kit', '1.0.0', { 'lib.tin': '/// Fetch a page.\nfn grab(u: string): Result<string, string> => fetch(u)\n', 'README.md': readme }, 'repository = "https://github.com/alice/kit"\n')
  await publish(deps, '@alice/kit', '1.1.0', { 'lib.tin': '/// Fetch a page.\nfn grab(u: string): Result<string, string> => fetch(u)\nfn two(): int => 2\n', 'README.md': readme }, 'repository = "https://github.com/alice/kit"\n')
  await handle(new Request('https://api.tin.ad/pkg/v1/p/@alice/kit/1.0.0/yank', { method: 'POST', body: '{"reason":"bug"}', headers: { authorization: `Bearer ${TOKEN}` } }), deps)
  const r = await get(deps, '/pkg/@alice/kit')
  assert.equal(r.status, 200)
  assert.match(r.headers.get('content-security-policy')!, /default-src 'none'/)
  const html = await r.text()
  assert.ok(html.length < 60 * 1024, `${html.length} bytes`)
  assert.match(html, /<code>tin add @alice\/kit<\/code>/)
  assert.match(html, /<li class="chip cap">net\.fetch<\/li>/)
  assert.match(html, /wasi ✓/)
  assert.doesNotMatch(html, /chip no/, 'no list of targets it cannot run')
  assert.match(html, /Kit &lt;b&gt;for&lt;\/b&gt; you/)
  assert.match(html, /<h2>Kit<\/h2>/)
  assert.match(html, /&lt;script&gt;alert\(1\)&lt;\/script&gt;/)
  // the one script is the theme (site/theme.mjs), a file the Worker serves on tin.ad; nothing from a package runs
  assert.deepEqual([...html.matchAll(/<script\b[^>]*>[\s\S]*?<\/script>/gi)].map((m) => m[0]), ['<script src="/pkg/theme.js"></script>'])
  assert.match(r.headers.get('content-security-policy')!, /script-src 'self';/)
  const js = await get(deps, '/pkg/theme.js')
  assert.equal(js.status, 200)
  assert.match(js.headers.get('content-type')!, /^text\/javascript/)
  assert.equal(await js.text(), THEME_JS)
  assert.doesNotMatch(html, /href="javascript:/i)
  assert.match(html, /<a href="https:\/\/example\.com\/x" rel="nofollow ugc">docs<\/a>/)
  assert.match(html, /let x = &quot;&lt;tag&gt;&quot;/)
  assert.match(html, /fn grab\(u: string\): Result&lt;string, string&gt;/)
  assert.match(html, /1\.1\.0 \(latest\)/)
  assert.match(html, /<tr class="yanked"><td><a href="\/pkg\/%40alice\/kit\?v=1\.0\.0">1\.0\.0<\/a><\/td><td>yanked<\/td>/)
  assert.match(html, /Source <span class="note">\(stated by the publisher\)<\/span>/)
  assert.match(html, /the repository's owner is @alice/)
  const old = await (await get(deps, '/pkg/@alice/kit?v=1.0.0')).text()
  assert.match(old, /1\.0\.0 is yanked: bug/)
})

test('package pages, found or not, forbid transforms: the zone must not inject a script the CSP refuses', async () => {
  const deps = await setup()
  for (const path of ['/pkg', '/pkg/@alice/missing']) assert.match((await get(deps, path)).headers.get('cache-control') ?? '', /no-transform/, path)
})

test('search, publisher page, the read-only API on tin.ad, and 404s', async () => {
  const deps = await setup()
  await publish(deps, '@alice/kit', '1.0.0', { 'lib.tin': 'fn one(): int => 1\n' })
  await publish(deps, '@alice/other', '0.1.0', { 'lib.tin': 'fn two(): int => 2\n' })
  const home = await (await get(deps, '/pkg')).text()
  assert.match(home, /<h1>Tin packages<\/h1>/)
  assert.match(home, /href="\/pkg\/%40alice\/kit"/)
  assert.match(home, /pure|tin publish/)
  const q = await (await get(deps, '/pkg?q=other')).text()
  assert.match(q, /@alice\/other/)
  assert.doesNotMatch(q, /@alice\/kit</)
  assert.match(await (await get(deps, '/pkg?q=%3Cimg%20src%3Dx%3E')).text(), /&lt;img src=x&gt;/)
  const pub = await (await get(deps, '/pkg/@alice')).text()
  assert.match(pub, /2 packages/)
  assert.equal((await get(deps, '/pkg/@nobody')).status, 404)
  assert.equal((await get(deps, '/pkg/@alice/nope')).status, 404)
  assert.equal((await get(deps, '/pkg/%E0%A4%A')).status, 404)
  const api = await get(deps, '/pkg/v1/p/@alice/kit')
  assert.equal(api.status, 200)
  assert.equal(((await api.json()) as any).latest, '1.0.0')
  assert.equal((await handle(new Request('https://tin.ad/pkg/v1/publish', { method: 'POST', body: 'x' }), deps)).status !== 201, true)
})

test('readme: raw HTML stays text; only http(s) links', () => {
  assert.equal(readmeHtml('<img src=x onerror=alert(1)>'), '<p>&lt;img src=x onerror=alert(1)&gt;</p>')
  assert.equal(readmeHtml('[a](data:text/html,x)'), '<p>[a](data:text/html,x)</p>')
  assert.equal(readmeHtml('- one\n- `two`'), '<ul><li>one</li><li><code>two</code></li></ul>')
})

test('critic W1: a repository of someone else is labelled as the publisher\'s claim, not as the source', async () => {
  const deps = await setup()
  await publish(deps, '@alice/tools', '1.0.0', { 'lib.tin': 'fn one(): int => 1\n' }, 'repository = "https://github.com/cagataycali/tin"\n')
  const html = await (await get(deps, '/pkg/@alice/tools')).text()
  assert.match(html, /\(stated by the publisher\)/)
  assert.match(html, /not a repository of @alice/)
})
