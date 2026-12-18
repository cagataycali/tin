// What the playground's worker gives a program (docs/src/lib/play-host.ts): imports, the in-tab mesh, a server answering
// the request box. Offline, mock models only. The same pages in a browser: docs/scripts/check-ui.mjs.

import { test } from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { bundlePlay, endpoints, isServer, serveInTab, tabMesh, usesMesh, type ServeEvent } from '../docs/src/lib/play-host.ts'
import { bundle } from '../src/modules.ts'
import { compile } from '../src/compiler.ts'
import { routing } from '../src/routing.ts'
import { standInModels } from '../src/stand-in.ts'
import { instantiate, type RuntimeOptions } from '../src/runtime.ts'
import { runTin } from './helpers.ts'

const text = (name: string) => readFileSync(new URL(`../examples/${name}.tin`, import.meta.url), 'utf8')
const run = async (src: string, files: Record<string, string> = {}, dir = '', opts: RuntimeOptions = {}) => {
  const joined = bundlePlay('playground.tin', src, dir, files)
  let out = ''
  const { wasm } = compile(joined.src, 'playground.tin', { segments: joined.segments })
  await (await instantiate(wasm, { ...opts, write: (t) => (out += t) })).run()
  return out
}

test('a std module and the files beside an example are joined as the command line joins them', async () => {
  const src = text('gallery/39-money-module')
  const here = bundlePlay('playground.tin', src, 'gallery', { 'gallery/lib/money.tin': text('gallery/lib/money') })
  const cli = bundle(new URL('../examples/gallery/39-money-module.tin', import.meta.url).pathname, src)
  assert.equal(here.src, cli.src)
  assert.match(await run(text('gallery/11-log-analyzer')), /5xx: 2/)
  assert.match(await run(text('namespaces/main'), { 'namespaces/arm.tin': text('namespaces/arm'), 'namespaces/base.tin': text('namespaces/base') }, 'namespaces'), /reach is 0.55 m/)
})

test('a file or package the page does not have says why', () => {
  assert.throws(() => bundlePlay('playground.tin', 'import "./gone.tin"\nfn main() {}'), /cannot import ".\/gone.tin": no such file/)
  assert.throws(() => bundlePlay('playground.tin', 'import "geometry"\nfn main() {}'), /a package needs tin add and the tin command line/)
})

test('the tab mesh: two tasks of one program, and one peer that says it is a mock', async () => {
  const mesh = tabMesh()
  assert.deepEqual((await mesh.peers()).map((p) => [p.id, p.model]), [['mock-peer', 'mock']])
  assert.match(await mesh.ask('mock-peer', 'hi', 1000), /^mock: /)
  const src = text('gallery/31-mesh-helpers.mesh')
  assert.equal(usesMesh(src), true)
  assert.match(await run(src, {}, '', { mesh: tabMesh() }), /the translator answered 4 requests/)
})

test('fallback and routing answer with the mock when no provider is set up', async () => {
  const models = routing(standInModels(undefined, () => { throw new Error('no key') }))
  const r = await run(text('models/fallback'), {}, '', { models })
  assert.equal(r, 'mock: 450\nmock: Say hello.\n')
})

async function serve(name: string) {
  const src = text(name)
  assert.equal(isServer(src), true)
  const { wasm, meta } = compile(src, 'playground.tin', { serve: true })
  const got: ServeEvent[] = []
  const log: string[] = []
  const tab = serveInTab({ wasm: new WebAssembly.Module(wasm as BufferSource), wasmBytes: wasm, models: () => standInModels(), log: (l) => log.push(l), telemetry: null }, (e) => got.push(e))
  return { tab, got, log, list: endpoints(meta) }
}

test('a server in the tab answers its routes and agents; a voice socket is not offered', async () => {
  const { tab, got, log, list } = await serve('server/shop')
  assert.deepEqual(list.map((e) => `${e.method} ${e.path}`), ['GET /items', 'GET /items/1', 'POST /ask', 'POST /agents/Support'])
  for (const e of list) await tab.request(e.method, e.path, e.body)
  assert.deepEqual(got.map((e) => e.type === 'response' && e.status), [200, 200, 200, 200])
  await tab.request('GET', '/items/9', '')
  assert.match(JSON.stringify(got.at(-1)), /no item 9/)
  assert.deepEqual(log.filter((l) => / \d+ms$/.test(l)), [])
})

test('a WebSocket route in the tab: open, send, receive; an HTTP route publishes into it', async () => {
  const { tab, got, list } = await serve('gallery/05-websocket-chat.ws')
  const ws = list.find((e) => e.method === 'WS')!
  assert.equal(ws.path, '/room/1')
  tab.message('/room/1?nick=ada', '/me waves')
  await new Promise((r) => setTimeout(r, 100))
  await tab.request('POST', '/announce/1', 'tea')
  await new Promise((r) => setTimeout(r, 100))
  const said = got.flatMap((e) => (e.type === 'ws-message' ? [e.text] : []))
  assert.deepEqual(said, ['welcome to 1, ada', '* ada waves', '[announcement] tea'])
})

test('tool fns of a server are listed over MCP', async () => {
  const src = `
/// Add two integers.
tool fn add(a: int, b: int): int => a + b
server Calc grants [net.listen(8080)] {
  tools: [add]
}
`
  const { wasm, meta } = compile(src, 'playground.tin', { serve: true })
  const got: ServeEvent[] = []
  const tab = serveInTab({ wasm: new WebAssembly.Module(wasm as BufferSource), log: () => {}, telemetry: null }, (e) => got.push(e))
  const mcp = endpoints(meta).find((e) => e.path === '/mcp')!
  await tab.request(mcp.method, mcp.path, mcp.body)
  assert.match(JSON.stringify(got[0]), /Add two integers/)
})
