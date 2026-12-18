// tin.ad/docs/* is the docs site (Cloudflare Pages project tin-docs), fetched by the platform Worker.
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { createServer } from 'node:http'
import { gunzipSync } from 'node:zlib'
import { handle, memoryStore, type Deps } from '../cloud/platform.ts'

test('tin.ad/docs/* is served from the docs origin; /docs redirects; other hosts and methods are untouched', async () => {
  const seen: string[] = []
  const srv = createServer((req, res) => { seen.push(req.url ?? ''); res.writeHead(200, { 'content-type': 'text/html' }); res.end('<h1>docs</h1>') })
  await new Promise<void>((r) => srv.listen(0, '127.0.0.1', r))
  const port = (srv.address() as { port: number }).port
  try {
    const deps: Deps = { store: memoryStore(), sealKey: 'k'.repeat(40), runtime: { id: 'r', modules: {} }, docsOrigin: `http://127.0.0.1:${port}`, loader: () => ({ fetch: async () => new Response('') }) } as Deps
    const r = await handle(new Request('https://tin.ad/docs/learn/hello/?x=1'), deps)
    assert.equal(r.status, 200)
    assert.equal(await r.text(), '<h1>docs</h1>')
    assert.deepEqual(seen, ['/docs/learn/hello/?x=1'])
    assert.match(r.headers.get('cache-control') ?? '', /no-transform/, 'the docs proxy must send no-transform (no injected analytics)')
    const red = await handle(new Request('https://tin.ad/docs'), deps)
    assert.equal(red.status, 301)
    assert.equal(red.headers.get('location'), 'https://tin.ad/docs/')
    const post = await handle(new Request('https://tin.ad/docs/', { method: 'POST', body: 'x' }), deps)
    assert.notEqual(await post.text(), '<h1>docs</h1>')
    assert.equal(seen.length, 1)
    // no-transform stops the edge from compressing, so the Worker gzips text itself (a 127 KB page went out uncompressed)
    const gz = await handle(new Request('https://tin.ad/docs/learn/hello/', { headers: { 'accept-encoding': 'br, gzip' } }), deps)
    assert.equal(gz.headers.get('content-encoding'), 'gzip')
    assert.equal(gz.headers.get('content-length'), null)
    assert.match(gz.headers.get('vary') ?? '', /accept-encoding/)
    assert.equal(gunzipSync(Buffer.from(await gz.arrayBuffer())).toString(), '<h1>docs</h1>')
    const plain = await handle(new Request('https://tin.ad/docs/learn/hello/', { headers: { 'accept-encoding': 'identity' } }), deps)
    assert.equal(plain.headers.get('content-encoding'), null)
    assert.equal(await plain.text(), '<h1>docs</h1>')
  } finally { srv.close() }
})
