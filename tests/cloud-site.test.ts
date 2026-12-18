// tin.ad apex pages (/, /why, /memo, …) come from the site origin (Cloudflare Pages project tin-site, built from site/).
// The platform keeps what it owns: /install.sh, /cli/*, /docs/*, api.tin.ad (sign-in), and <name>.tin.ad deployments.
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { createServer } from 'node:http'
import { handle, memoryStore, type Deps } from '../cloud/platform.ts'

function origin(body: string, status = 200) {
  const seen: string[] = []
  const srv = createServer((req, res) => { seen.push(`${req.method} ${req.url}`); res.writeHead(status, { 'content-type': 'text/html' }); res.end(body) })
  return { seen, srv, listen: () => new Promise<number>((r) => srv.listen(0, '127.0.0.1', () => r((srv.address() as { port: number }).port))) }
}

test('tin.ad site pages come from the site origin; platform paths stay the platform', async () => {
  const site = origin('<h1>site</h1>'), docs = origin('<h1>docs</h1>')
  const sp = await site.listen(), dp = await docs.listen()
  try {
    const store = memoryStore()
    const deps: Deps = { store, sealKey: 'k'.repeat(40), runtime: { id: 'r', modules: {} }, installSh: '#!/bin/sh\necho tin\n', siteOrigin: `http://127.0.0.1:${sp}`, docsOrigin: `http://127.0.0.1:${dp}`, loader: () => ({ fetch: async () => new Response('') }) } as Deps
    for (const p of ['/', '/why/', '/memo/', '/about/', '/deploy/', '/og/home.png?v=1']) {
      const r = await handle(new Request(`https://tin.ad${p}`), deps)
      assert.equal(r.status, 200, p)
      assert.equal(await r.text(), '<h1>site</h1>', p)
    }
    assert.deepEqual(site.seen, ['GET /', 'GET /why/', 'GET /memo/', 'GET /about/', 'GET /deploy/', 'GET /og/home.png?v=1'])
    // HEAD goes through too; POST does not reach the static site
    assert.equal((await handle(new Request('https://tin.ad/why/', { method: 'HEAD' }), deps)).status, 200)
    assert.notEqual(await (await handle(new Request('https://tin.ad/', { method: 'POST', body: 'x' }), deps)).text(), '<h1>site</h1>')
    // the platform's own apex paths
    const sh = await handle(new Request('https://tin.ad/install.sh'), deps)
    assert.equal(await sh.text(), '#!/bin/sh\necho tin\n')
    assert.match(sh.headers.get('content-type')!, /shellscript/)
    assert.equal((await handle(new Request('https://tin.ad/cli/latest.txt'), deps)).status, 404, 'cli/* answered by the platform (nothing published in this store)')
    assert.equal(await (await handle(new Request('https://tin.ad/docs/learn/'), deps)).text(), '<h1>docs</h1>')
    // sign-in and the API are on api.tin.ad, never the site
    assert.notEqual(await (await handle(new Request('https://api.tin.ad/v1'), deps)).text(), '<h1>site</h1>')
    assert.notEqual(await (await handle(new Request('https://api.tin.ad/auth/github'), deps)).text(), '<h1>site</h1>')
    // www keeps the path
    const w = await handle(new Request('https://www.tin.ad/why/?a=1'), deps)
    assert.equal(w.status, 301)
    assert.equal(w.headers.get('location'), 'https://tin.ad/why/?a=1')
    assert.equal(site.seen.length, 7, 'install.sh, cli, docs, api and www never hit the site origin')
  } finally { site.srv.close(); docs.srv.close() }
})

test('an old address: the site origin’s redirect reaches the visitor as it is', async () => {
  const site = createServer((_req, res) => { res.writeHead(301, { location: '/' }); res.end() })
  const port = await new Promise<number>((r) => site.listen(0, '127.0.0.1', () => r((site.address() as { port: number }).port)))
  try {
    const deps: Deps = { store: memoryStore(), sealKey: 'k'.repeat(40), runtime: { id: 'r', modules: {} }, siteOrigin: `http://127.0.0.1:${port}`, loader: () => ({ fetch: async () => new Response('') }) }
    const r = await handle(new Request('https://tin.ad/why/'), deps)
    assert.equal(r.status, 301)
    assert.equal(r.headers.get('location'), '/')
  } finally { site.close() }
})

test('tin.ad, www and api are https only; HEAD answers as GET does, so a link checker sees the installer', async () => {
  const store = { ...memoryStore(), getCli: async (n: string) => (n === 'latest.txt' ? new TextEncoder().encode('version=1\n') : null) }
  const deps = { store, sealKey: 'k'.repeat(40), runtime: { id: 'r', modules: {} }, installSh: '#!/bin/sh\necho tin\n', loader: () => ({ fetch: async () => new Response('') }) } as unknown as Deps
  for (const [from, to] of [['http://tin.ad/', 'https://tin.ad/'], ['http://tin.ad/install.sh', 'https://tin.ad/install.sh'], ['http://www.tin.ad/why/?a=1', 'https://www.tin.ad/why/?a=1'], ['http://api.tin.ad/console', 'https://api.tin.ad/console']]) {
    for (const method of ['GET', 'HEAD']) {
      const r = await handle(new Request(from, { method }), deps)
      assert.deepEqual([r.status, r.headers.get('location')], [301, to], `${method} ${from}`)
    }
  }
  const post = await handle(new Request('http://api.tin.ad/v1/abuse', { method: 'POST', body: '{}' }), deps)
  assert.deepEqual([post.status, post.headers.get('location')], [308, 'https://api.tin.ad/v1/abuse'])
  for (const path of ['/install.sh', '/cli/latest.txt', '/cli/none.txt']) {
    const [get, head] = [await handle(new Request(`https://tin.ad${path}`), deps), await handle(new Request(`https://tin.ad${path}`, { method: 'HEAD' }), deps)]
    assert.deepEqual([head.status, head.headers.get('content-type'), await head.text()], [get.status, get.headers.get('content-type'), ''], `HEAD ${path}`)
  }
  assert.equal(await (await handle(new Request('https://tin.ad/install.sh'), deps)).text(), '#!/bin/sh\necho tin\n')
})

test('tin.ad site origin down: / falls back to the built-in landing, other pages say 503', async () => {
  const site = origin('oops', 502)
  const sp = await site.listen()
  try {
    const deps: Deps = { store: memoryStore(), sealKey: 'k'.repeat(40), runtime: { id: 'r', modules: {} }, siteOrigin: `http://127.0.0.1:${sp}`, loader: () => ({ fetch: async () => new Response('') }) } as Deps
    const r = await handle(new Request('https://tin.ad/'), deps)
    assert.equal(r.status, 200)
    assert.match(await r.text(), /curl -fsSL https:\/\/tin.ad\/install.sh \| bash/)
    assert.equal((await handle(new Request('https://tin.ad/why/'), deps)).status, 503)
    // a 404 from the site is the site's own 404 page, passed through
    const s404 = origin('<h1>not found</h1>', 404); const p4 = await s404.listen()
    try {
      const r4 = await handle(new Request('https://tin.ad/nope'), { ...deps, siteOrigin: `http://127.0.0.1:${p4}` })
      assert.equal(r4.status, 404)
      assert.equal(await r4.text(), '<h1>not found</h1>')
    } finally { s404.srv.close() }
  } finally { site.srv.close() }
})
