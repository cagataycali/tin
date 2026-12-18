// tin.ad: a deployment's telemetry, run with the exact tenant entry the platform deploys (cloud/platform.ts
// TENANT_MAIN) on a stand-in Workers env: every span goes to the console over TIN_SPANS, and — when the owner set
// OTEL_EXPORTER_OTLP_* with `tin secrets` — to their own collector too (an in-test OTLP receiver), continuing the
// platform's traceparent, with the secrets redacted from what leaves.
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, writeFileSync } from 'node:fs'
import { createServer } from 'node:http'
import type { AddressInfo } from 'node:net'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { pathToFileURL } from 'node:url'
import { TENANT_MAIN } from '../cloud/platform.ts'
import { compile } from '../src/compiler.ts'

const src = (f: string) => JSON.stringify(new URL(`../src/${f}`, import.meta.url).href)

test('a tin.ad deployment exports to the owner collector set with tin secrets, and to the console (TIN_SPANS)', async () => {
  const bodies: any[] = []
  const server = createServer((req, res) => {
    let b = ''
    req.on('data', (c) => (b += c))
    req.on('end', () => (bodies.push({ path: req.url, auth: req.headers.authorization, json: JSON.parse(b) }), res.end('{}')))
  })
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', r))
  const dir = mkdtempSync(join(tmpdir(), 'tin-otel-tinad-'))
  const app = compile(`/// Add two integers.\ntool fn add(a: int, b: int): int => a + b\nagent Helper {\n  model: "mock"\n  tools: [add]\n}\n`, 'app.tin', { serve: true }).wasm
  writeFileSync(join(dir, 'app.wasm'), app)
  writeFileSync(join(dir, 'server.js'), `export { createHandler } from ${src('serve.ts')}\nexport { useModelsModule } from ${src('tin-models.ts')}\nexport { Tracer, telemetryFromEnv } from ${src('otel.ts')}\n`)
  // Workers import .wasm as a compiled Module; Node reads it
  const main = TENANT_MAIN.replace(`import wasm from './app.wasm'`, `import { readFileSync } from 'node:fs'\nconst wasm = new WebAssembly.Module(readFileSync(new URL('./app.wasm', import.meta.url)))`)
    .replace(`import models from './std-models.wasm'`, 'const models = undefined')
    .replace('useModelsModule(models)', '')
  writeFileSync(join(dir, 'main.mjs'), main)
  const tenant = (await import(pathToFileURL(join(dir, 'main.mjs')).href)).default
  const shipped: any[] = []
  const waits: Promise<unknown>[] = []
  const env = {
    SECRETS: { OTEL_EXPORTER_OTLP_ENDPOINT: `http://127.0.0.1:${(server.address() as AddressInfo).port}`, OTEL_EXPORTER_OTLP_PROTOCOL: 'http/json', OTEL_EXPORTER_OTLP_HEADERS: 'authorization=Bearer%20owner-collector-token', OTEL_SERVICE_NAME: 'calc-on-tinad', MY_API_KEY: 'sk-owner-secret-42' },
    TIN_SPANS: { write: async (b: any[]) => void shipped.push(...b) },
    TIN_LOG: { write: async () => {} },
  }
  const platformTrace = '00-0af7651916cd43dd8448eb211c80319c-b7ad6b7169203331-01'
  const r = await tenant.fetch(new Request('https://calc.tin.ad/agents/Helper', { method: 'POST', body: JSON.stringify({ prompt: 'add 2 and 3 sk-owner-secret-42' }), headers: { 'content-type': 'application/json', traceparent: platformTrace } }), env, { waitUntil: (p: Promise<unknown>) => waits.push(p) })
  assert.equal(r.status, 200)
  assert.match(await r.text(), /mock: 5/)
  await Promise.all(waits)
  await new Promise((res) => setTimeout(res, 50))
  await Promise.all(waits)
  server.close()
  // the console got every span
  const names = shipped.map((s) => s.n)
  assert.ok(names.includes('POST /agents/Helper') && names.includes('invoke_agent Helper') && names.includes('execute_tool add'), names.join(', '))
  // the owner's collector got them too, as OTLP, with their header, in the platform's trace
  const spans = bodies.filter((b) => b.path === '/v1/traces').flatMap((b) => b.json.resourceSpans[0].scopeSpans[0].spans)
  assert.equal(bodies[0].auth, 'Bearer owner-collector-token')
  assert.deepEqual(spans.map((s: any) => s.name).sort(), [...names].sort())
  const root = spans.find((s: any) => s.name === 'POST /agents/Helper')
  assert.equal(root.traceId, '0af7651916cd43dd8448eb211c80319c')
  assert.equal(root.parentSpanId, 'b7ad6b7169203331')
  const svc = bodies[0].json.resourceSpans[0].resource.attributes.find((a: any) => a.key === 'service.name').value.stringValue
  assert.equal(svc, 'calc-on-tinad')
  assert.doesNotMatch(JSON.stringify(bodies.map((b) => b.json)) + JSON.stringify(shipped), /sk-owner-secret-42|owner-collector-token/)
})
