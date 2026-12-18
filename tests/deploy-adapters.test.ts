import { test } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, mkdirSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { pathToFileURL } from 'node:url'
import { execFileSync } from 'node:child_process'
import { adapterFiles, baseDir, resourceName } from '../src/deploy-adapters.ts'
import { TARGET_NAMES } from '../src/deploy.ts'
import type { Manifest, Target } from '../src/deploy.ts'

const SECRET = 'sk-test-THIS-VALUE-MUST-NOT-SHIP-7f3a'
const manifest = (): Manifest => ({
  tin: 'manifest/1', name: 'Hello App', source: 'hello.tin', compiler: 'tin test', files: { wasm: 'app.wasm', server: 'server.js', worker: 'worker.js', node: 'node.js' },
  server: { name: 'Api', declared: true, port: 8080 },
  routes: [{ method: 'POST', path: '/agents/Support', kind: 'agent', agent: 'Support', stream: 'sse' }, { method: 'GET', path: '/agents/Support/ws', kind: 'ws', agent: 'Support' }],
  agents: [{ name: 'Support', description: '', voice: false, model: 'openai:gpt-5.1', provider: 'openai', tools: [], guarded: [], endpoints: { http: '/agents/Support', ws: '/agents/Support/ws', mcp: '/mcp' } }],
  capabilities: { granted: ['net.listen', 'model'], used: ['model'] },
  secrets: [{ name: 'OPENAI_API_KEY', for: 'openai', required: true }], env: [],
  needs: { listen: true, http: true, sse: true, ws: true, voice: false, mcp: true, jspi: true, fetch: true, codegen: false, node: false, tcp: false },
  limits: { maxBodyBytes: 1 << 20, requestTimeoutMs: 120000, maxConcurrent: 64, memoryPages: 1024 },
})
const servers: Target[] = ['cloudflare', 'vercel', 'cloudrun', 'azure', 'lambda']

// a stand-in for SERVE's server.js: echoes what the adapter handed it
const STUB_SERVER = `export function createHandler({ wasm, manifest, env }) {
  return { async fetch(req) {
    const body = req.method === 'GET' ? '' : await req.text()
    return new Response(JSON.stringify({ method: req.method, path: new URL(req.url).pathname, body, wasm: wasm instanceof WebAssembly.Module, routes: manifest.routes.length, key: env('OPENAI_API_KEY') ?? null }), { headers: { 'content-type': 'application/json', 'x-tin': '1' } })
  } }
}
`
function build(target: Target): string {
  const dir = mkdtempSync(join(tmpdir(), `tin-adapter-${target}-`))
  const base = join(dir, baseDir(target))
  mkdirSync(base, { recursive: true })
  writeFileSync(join(base, 'app.wasm'), new Uint8Array([0, 97, 115, 109, 1, 0, 0, 0]))
  writeFileSync(join(base, 'server.js'), STUB_SERVER)
  writeFileSync(join(base, 'package.json'), '{"type":"module"}\n')
  for (const f of adapterFiles(manifest(), target)) {
    mkdirSync(dirname(join(dir, f.path)), { recursive: true })
    writeFileSync(join(dir, f.path), f.content)
  }
  return dir
}

test('resource names are tin- prefixed and platform-safe', () => {
  assert.equal(resourceName('Hello App'), 'tin-hello-app')
  assert.equal(resourceName('tin-api'), 'tin-api')
  assert.equal(resourceName('___'), 'tin-app')
  assert.ok(resourceName('x'.repeat(100)).length <= 63)
})

test('no target writes a secret value, even with it in the environment', () => {
  process.env.OPENAI_API_KEY = SECRET
  try {
    for (const t of TARGET_NAMES) for (const f of adapterFiles(manifest(), t)) assert.ok(!f.content.includes(SECRET), `${t} ${f.path}`)
  } finally {
    delete process.env.OPENAI_API_KEY
  }
})

test('every server target names its secrets so a person (or tin deploy) can set them', () => {
  for (const t of servers) assert.ok(adapterFiles(manifest(), t).some((f) => !f.path.endsWith('manifest.json') && f.content.includes('OPENAI_API_KEY')), t)
})

test('targets without WebSockets drop the automatic agent ws endpoint from their manifest', () => {
  for (const t of servers) {
    const m = JSON.parse(adapterFiles(manifest(), t).find((f) => f.path.endsWith('manifest.json'))!.content)
    assert.equal(m.routes.some((r: any) => r.kind === 'ws'), t === 'cloudflare' || t === 'cloudrun', t)
  }
})

test('the generated JavaScript parses', () => {
  for (const t of servers) {
    const dir = build(t)
    for (const f of adapterFiles(manifest(), t).filter((f) => /\.m?js$/.test(f.path))) execFileSync(process.execPath, ['--check', join(dir, f.path)])
  }
})

test('vercel: the function hands a web Request to createHandler and returns its Response', async () => {
  const dir = build('vercel')
  process.env.OPENAI_API_KEY = 'from-env'
  try {
    const mod = await import(pathToFileURL(join(dir, 'api/index.js')).href)
    const res: Response = await mod.POST(new Request('https://x.vercel.app/agents/Support', { method: 'POST', body: 'hi' }))
    assert.deepEqual(await res.json(), { method: 'POST', path: '/agents/Support', body: 'hi', wasm: true, routes: 1, key: 'from-env' })
  } finally {
    delete process.env.OPENAI_API_KEY
  }
})

test('lambda: a Function URL event becomes a Request, and the Response streams back with status and headers', async () => {
  const dir = build('lambda')
  const written: string[] = []
  let meta: any
  ;(globalThis as any).awslambda = {
    streamifyResponse: (f: any) => f,
    HttpResponseStream: { from: (out: any, m: any) => ((meta = m), out) },
  }
  try {
    const mod = await import(pathToFileURL(join(dir, 'index.mjs')).href)
    const out = { write: (c: Uint8Array) => written.push(Buffer.from(c).toString()), end: () => written.push('<end>') }
    await mod.handler({ rawPath: '/agents/Support', rawQueryString: 'a=1', headers: { host: 'abc.lambda-url.us-east-1.on.aws' }, body: Buffer.from('yo').toString('base64'), isBase64Encoded: true, requestContext: { http: { method: 'POST' } } }, out)
    assert.equal(meta.statusCode, 200)
    assert.equal(meta.headers['x-tin'], '1')
    assert.equal(written.at(-1), '<end>')
    assert.deepEqual(JSON.parse(written.slice(0, -1).join('')), { method: 'POST', path: '/agents/Support', body: 'yo', wasm: true, routes: 1, key: null })
  } finally {
    delete (globalThis as any).awslambda
  }
})

test('cloudrun: the container runs node.js on $PORT and installs python3 only when the program imports py', () => {
  const docker = (py: boolean) => adapterFiles({ ...manifest(), needs: { ...manifest().needs, py } }, 'cloudrun').find((f) => f.path === 'Dockerfile')!.content
  assert.match(docker(false), /CMD \["node", "node\.js"\]/)
  assert.doesNotMatch(docker(false), /python3/)
  assert.match(docker(true), /python3/)
  assert.match(adapterFiles(manifest(), 'cloudrun').find((f) => f.path === 'deploy.sh')!.content, /--set-secrets OPENAI_API_KEY=OPENAI_API_KEY:latest/)
})

test('cloudflare: wrangler.toml points at worker.js under a tin- name', () => {
  const toml = adapterFiles(manifest(), 'cloudflare').find((f) => f.path === 'wrangler.toml')!.content
  assert.match(toml, /^name = "tin-hello-app"$/m)
  assert.match(toml, /^main = "worker.js"$/m)
  assert.match(toml, /wrangler secret put OPENAI_API_KEY/)
})

test('azure and lambda templates take secrets as secure parameters', () => {
  assert.match(adapterFiles(manifest(), 'azure').find((f) => f.path === 'azuredeploy.bicep')!.content, /@secure\(\)\nparam openaiApiKey string/)
  assert.match(adapterFiles(manifest(), 'lambda').find((f) => f.path === 'template.yaml')!.content, /OpenaiApiKey:\n    Type: String\n    NoEcho: true/)
})

test('azure: the HTTP trigger catches every path, streams, and maps the Response back', async () => {
  const dir = build('azure')
  // a stand-in for @azure/functions that records the registration
  mkdirSync(join(dir, 'node_modules/@azure/functions'), { recursive: true })
  writeFileSync(join(dir, 'node_modules/@azure/functions/package.json'), '{"name":"@azure/functions","type":"module","main":"index.js"}')
  writeFileSync(join(dir, 'node_modules/@azure/functions/index.js'), 'export const seen = {}\nexport const app = { setup: (o) => (seen.setup = o), http: (n, o) => (seen[n] = o) }\n')
  const mod = await import(pathToFileURL(join(dir, 'src/functions/tin.js')).href)
  const { seen } = await import(pathToFileURL(join(dir, 'node_modules/@azure/functions/index.js')).href)
  assert.ok(mod)
  assert.deepEqual(seen.setup, { enableHttpStream: true })
  assert.equal(seen.tin.route, '{*path}')
  assert.equal(seen.tin.authLevel, 'anonymous')
  const res = await seen.tin.handler({ method: 'POST', url: 'https://x.azurewebsites.net/agents/Support', headers: new Headers({ 'content-type': 'text/plain' }), body: new Blob(['hey']).stream() })
  assert.equal(res.status, 200)
  assert.equal(res.headers['x-tin'], '1')
  assert.deepEqual(JSON.parse(await new Response(res.body).text()), { method: 'POST', path: '/agents/Support', body: 'hey', wasm: true, routes: 1, key: null })
})
