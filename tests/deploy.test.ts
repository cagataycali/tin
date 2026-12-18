import { test } from 'node:test'
import assert from 'node:assert/strict'
import { checkTarget, forTarget, formatTargetErrors, secretsForModel, TARGET_NAMES, TARGETS } from '../src/deploy.ts'
import type { Manifest, ManifestAgent, ManifestRoute, Needs, Target } from '../src/deploy.ts'

const none: Needs = { listen: true, http: true, sse: true, ws: false, voice: false, mcp: true, jspi: true, fetch: true, codegen: false, node: false, tcp: false }
const agent = (name: string, voice = false): ManifestAgent => ({ name, description: '', voice, model: 'mock', provider: 'mock', tools: [], guarded: [], endpoints: voice ? {} : { http: `/agents/${name}`, ws: `/agents/${name}/ws`, mcp: '/mcp' } })
const manifest = (needs: Partial<Needs> = {}, extra: Partial<Manifest> = {}): Manifest => ({
  tin: 'manifest/1', name: 'app', source: 'app.tin', compiler: 'tin test', files: { wasm: 'app.wasm', server: 'server.js', worker: 'worker.js', node: 'node.js' },
  server: { name: 'Api', declared: true, port: 8080 },
  routes: [{ method: 'POST', path: '/ask', kind: 'http', handler: 'route$1' }], agents: [], capabilities: { granted: ['net.listen'], used: [] }, secrets: [], env: [],
  needs: { ...none, ...needs }, limits: { maxBodyBytes: 1 << 20, requestTimeoutMs: 120000, maxConcurrent: 64, memoryPages: 1024 }, ...extra,
})
const wsRoute = (path = '/live'): ManifestRoute => ({ method: 'GET', path, kind: 'ws', handler: 'ws$1' })
const withWs = () => manifest({ ws: true }, { routes: [wsRoute()] })
const codes = (m: Manifest, t: Target) => checkTarget(m, t).map((e) => e.code)

test('an HTTP-only server deploys to every server target and not to pages', () => {
  for (const t of TARGET_NAMES) assert.deepEqual(codes(manifest(), t), t === 'pages' ? ['target-http'] : [], t)
})

test('the checker agrees with the target matrix on WebSockets', () => {
  for (const t of TARGET_NAMES.filter((t) => t !== 'pages')) {
    assert.equal(codes(withWs(), t).includes('target-ws'), TARGETS[t].ws !== 'yes', t)
  }
})

test('ws on vercel says why and names the targets that work', () => {
  const [e] = checkTarget(withWs(), 'vercel')
  assert.match(e.message, /Vercel functions do not hold WebSockets/)
  assert.match(e.fix, /--target cloudflare or cloudrun/)
})

test('a voice agent endpoint is its own error, with the same fix', () => {
  const m = manifest({ ws: true, voice: true }, { agents: [agent('Concierge', true)], routes: [{ method: 'GET', path: '/voice', kind: 'ws', agent: 'Concierge', voice: true }] })
  const [e] = checkTarget(m, 'lambda')
  assert.equal(e.code, 'target-voice')
  assert.match(e.message, /ws "\/voice"/)
  assert.match(e.fix, /cloudflare or cloudrun/)
})

test("an agent's automatic ws endpoint is dropped where there are no WebSockets, not an error", () => {
  const m = manifest({ ws: true }, { agents: [agent('Support')], routes: [{ method: 'POST', path: '/agents/Support', kind: 'agent', agent: 'Support', stream: 'sse' }, { method: 'GET', path: '/agents/Support/ws', kind: 'ws', agent: 'Support' }] })
  assert.deepEqual(codes(m, 'vercel'), [])
  const v = forTarget(m, 'vercel')
  assert.deepEqual(v.routes.map((r) => r.path), ['/agents/Support'])
  assert.equal(v.agents[0].endpoints.ws, undefined)
  assert.equal(v.needs.ws, false)
  assert.equal(forTarget(m, 'cloudflare'), m)
})

test('tcp is refused everywhere a function runs', () => {
  for (const t of ['cloudflare', 'vercel', 'cloudrun', 'azure', 'lambda'] as Target[]) assert.ok(codes(manifest({ tcp: true }), t).includes('target-tcp'), t)
})

test('import py only deploys to cloudrun', () => {
  for (const t of TARGET_NAMES.filter((t) => t !== 'pages')) assert.equal(codes(manifest({ py: true, node: true }), t).includes('target-py'), t !== 'cloudrun', t)
})

test('Node-only programs and code agents fail on cloudflare with a fix', () => {
  assert.deepEqual(codes(manifest({ node: true }), 'cloudflare'), ['target-node'])
  assert.deepEqual(codes(manifest({ node: true }), 'vercel'), [])
  assert.match(checkTarget(manifest({ node: true }), 'cloudflare')[0].fix, /openai-realtime: or gemini-live:/)
  assert.deepEqual(codes(manifest({ codegen: true }), 'cloudflare'), ['target-codegen'])
  assert.deepEqual(codes(manifest({ codegen: true }), 'cloudrun'), [])
})

test('pages takes a plain main() program, keys and all, and refuses servers, Node-only and code agents', () => {
  const plain = manifest({}, { server: { name: 'main', declared: false, port: 8080 }, routes: [{ method: 'GET', path: '/', kind: 'http', handler: 'main' }], secrets: [{ name: 'OPENAI_API_KEY', for: 'openai', required: true }] })
  assert.deepEqual(codes(plain, 'pages'), [])
  assert.deepEqual(codes({ ...plain, routes: [...plain.routes, { method: 'POST', path: '/agents/A', kind: 'agent', agent: 'A' }] }, 'pages'), ['target-http'])
  assert.deepEqual(codes(manifest({ node: true, codegen: true }, { server: plain.server, routes: plain.routes }), 'pages'), ['target-node', 'target-codegen'])
})

test('errors print like compile errors: code, place, fix', () => {
  const m = withWs()
  assert.equal(formatTargetErrors('app.tin', 'vercel', checkTarget(m, 'vercel')).split('\n')[1], '  --> app.tin (--target vercel)')
})

test('secrets come from model names, key first, local providers need none', () => {
  assert.deepEqual(secretsForModel('openai:gpt-5.1'), ['OPENAI_API_KEY'])
  assert.deepEqual(secretsForModel('claude-opus-5-5 | gemini:gemini-3-pro'), ['ANTHROPIC_API_KEY', 'GEMINI_API_KEY'])
  assert.deepEqual(secretsForModel('bedrock:us.anthropic.claude-haiku-4-5-20251001-v1:0'), ['AWS_BEARER_TOKEN_BEDROCK'])
  assert.deepEqual(secretsForModel('ollama:llama3.2'), [])
  assert.deepEqual(secretsForModel('mock'), [])
  assert.deepEqual(secretsForModel('openai-realtime:gpt-realtime-mini'), ['OPENAI_API_KEY'])
})
