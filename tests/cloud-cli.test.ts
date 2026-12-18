// tin deploy / ls / logs / rm / secrets against the tin.ad platform running in-process (no network).
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, writeFileSync, readFileSync, statSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { spawnSync } from 'node:child_process'
import { handle, memoryStore, unseal, type Deps } from '../cloud/platform.ts'
import { cloudDeploy, cloudLs, cloudLogs, cloudRm, cloudSecrets, buildForCloud, type CloudIO } from '../src/cloud-cli.ts'

const KEY = 'cli-test-platform-key-0123456789abcdef0123'

function rig(env: Record<string, string> = {}, answers: { confirm?: boolean; secret?: string } = {}) {
  const dir = mkdtempSync(join(tmpdir(), 'tin-cloud-cli-'))
  const store = memoryStore()
  const sent: { url: string; body: string }[] = []
  const deps: Deps = {
    store, sealKey: KEY, runtime: { id: 'rt', modules: { 'server.js': '', 'tin/runtime.js': '' } },
    loader: (_id, code) => ({ fetch: async () => new Response(`ran ${Object.keys(code.modules).filter((m) => m.startsWith('tin/')).length > 0 ? 'with runtime' : 'bare'}`) }),
  }
  const out: string[] = []
  const errs: string[] = []
  const asked: string[] = []
  const io: CloudIO = {
    fetch: async (url, init) => { sent.push({ url, body: String(init?.body ?? '') }); return handle(new Request(url, init), deps, '5.6.7.8') },
    log: (s) => out.push(s), err: (s) => errs.push(s), env: (n) => env[n],
    askSecret: async (n) => { asked.push(n); return answers.secret },
    confirm: async (q) => { asked.push(q); return answers.confirm ?? false },
    home: join(dir, 'home'),
  }
  const file = (name: string, src: string) => { const p = join(dir, name); writeFileSync(p, src); return p }
  return { io, out, errs, asked, sent, store, file, deps }
}

const HELLO = 'fn main() {\n  print("hi")\n}\n'
const AGENT = 'agent Hello {\n  model: "bedrock:us.anthropic.claude-haiku-4-5-20251001-v1:0"\n}\n\nserver App grants [net.listen, model] {\n  agents: [Hello]\n}\n\nfn main() {\n  print(Hello("hi"))\n}\n'

test('buildForCloud: a file of agents needs no main; the manifest lists each agent endpoint and its key', () => {
  const r = buildForCloud('hello.tin', '/// Says hello.\nagent Hello {\n  model: "bedrock:us.anthropic.claude-haiku-4-5-20251001-v1:0"\n}\n\nserver App grants [net.listen, model] {\n  agents: [Hello]\n}\n')
  assert.ok(r.ok, !r.ok ? r.message : '')
  if (!r.ok) return
  assert.deepEqual([...r.wasm.subarray(0, 4)], [0, 0x61, 0x73, 0x6d])
  assert.deepEqual(r.manifest.routes.map((x) => `${x.method} ${x.path} ${x.kind}`), ['POST /agents/Hello agent', 'POST /mcp mcp'])
  assert.equal(r.manifest.agents[0].description, 'Says hello.')
  assert.deepEqual(r.manifest.secrets.map((x) => x.name), ['AWS_BEARER_TOKEN_BEDROCK'])
  assert.equal(r.manifest.agents[0].provider, 'bedrock')
})

test('buildForCloud: without a server that lists it, an agent has no endpoint, and a build that would answer nothing is refused', () => {
  const r = buildForCloud('hello.tin', 'agent Hello {\n  model: "mock"\n}\n')
  assert.equal(r.ok, false)
  assert.match(!r.ok ? r.message : '', /^error\[target-agents\]: this build answers nothing: [^\n]*\n  --> hello\.tin \(tin\.ad[^\n]*\n  = fix: add a server that lists them: .*agents: \[Hello\]/)
  // with a route there is something to answer: built, and the note says no agent has an endpoint
  const routed = buildForCloud('hello.tin', 'agent Hello {\n  model: "mock"\n}\nserver App grants [net.listen, model] {\n  get "/x" => "x"\n}\n')
  assert.ok(routed.ok, !routed.ok ? routed.message : '')
  if (!routed.ok) return
  assert.deepEqual([routed.manifest.agents, routed.manifest.server.declared], [[], true])
  assert.match(routed.note!, /^note: no agent has an endpoint in this build: .*agents: \[Hello\]/)
})

test('buildForCloud: a model named in a comment is not a secret (tin new hello deploys with model "mock" and no key)', () => {
  const r = buildForCloud('main.tin', '// to talk to Claude, change model: "mock" to model: "claude-opus-5-5"\nagent Helper {\n  model: "mock"\n}\nserver App grants [net.listen, model] { agents: [Helper] }\n')
  assert.ok(r.ok, !r.ok ? r.message : '')
  if (r.ok) assert.deepEqual(r.manifest.secrets, [])
})

test('tin deploy: anonymous deploy, key saved 0600, redeploy reuses the name, ls/logs/rm', async () => {
  const { io, out, file, store } = rig()
  const f = file('hello.tin', HELLO)
  assert.equal(await cloudDeploy(f, {}, io), 0)
  const state = JSON.parse(readFileSync(join(io.home, 'cloud.json'), 'utf8'))
  const [name] = Object.keys(state.deployments)
  assert.equal(statSync(join(io.home, 'cloud.json')).mode & 0o777, 0o600)
  assert.ok(out.some((l) => l.includes(`live: https://${name}.tin.ad`) && l.includes('expires in 24 h')))
  assert.equal(await cloudDeploy(f, {}, io), 0)
  assert.equal(store.rows.get(name)!.version, 2, 'same file, same deployment')
  assert.equal(store.rows.size, 1)
  out.length = 0
  assert.equal(await cloudLs(io), 0)
  assert.match(out[0], new RegExp(`^${name}  https://${name}.tin.ad  v2  expires `))
  const r = await handle(new Request(`https://${name}.tin.ad/`), { store, sealKey: KEY, runtime: { id: 'rt', modules: {} }, loader: () => ({ fetch: async () => new Response('x') }) })
  assert.equal(r.status, 200)
  await r.text() // the log line is written when the body has been sent (its duration is to the last byte)
  out.length = 0
  assert.equal(await cloudLogs(undefined, io), 0)
  assert.ok(out.some((l) => / GET \/ 200 /.test(l)))
  assert.equal(await cloudRm(name, io, true), 0)
  assert.equal(store.rows.size, 0)
  assert.deepEqual(JSON.parse(readFileSync(join(io.home, 'cloud.json'), 'utf8')).deployments, {})
  assert.equal(await cloudDeploy(f, { fresh: true }, io), 0)
})

test('tin undeploy asks, naming the deployment; no yes (or no terminal) removes nothing', async () => {
  const { io, errs, asked, sent, file, store } = rig()
  assert.equal(await cloudDeploy(file('hello.tin', HELLO), {}, io), 0)
  const [name] = Object.keys(JSON.parse(readFileSync(join(io.home, 'cloud.json'), 'utf8')).deployments)
  const before = sent.length
  // confirm resolves false for a "no" and when there is no terminal
  assert.equal(await cloudRm(name, io), 1)
  assert.equal(asked.at(-1), `delete the live deployment ${name} (https://${name}.tin.ad) with its secrets and logs? This cannot be undone.`)
  assert.equal(errs.at(-1), `tin undeploy: ${name} was not removed. Answer y at a terminal, or run tin undeploy ${name} --yes`)
  assert.equal(sent.length, before, 'nothing was sent')
  assert.ok(store.rows.get(name))
  io.confirm = async () => true
  assert.equal(await cloudRm(name, io), 0)
  assert.equal(store.rows.size, 0)
})

test('tin rm still works and points to tin undeploy; without a terminal both refuse unless --yes', () => {
  const home = mkdtempSync(join(tmpdir(), 'tin-undeploy-'))
  writeFileSync(join(home, 'cloud.json'), JSON.stringify({ deployments: { 'a-b-cd12': { key: 'k', url: 'https://a-b-cd12.tin.ad', source: '', createdAt: '', expiresAt: null } } }))
  const tin = (...args: string[]) => spawnSync(process.execPath, [join(import.meta.dirname, '..', 'bin/tin'), ...args], { encoding: 'utf8', input: 'y\n', env: { ...process.env, TIN_HOME: home, TIN_API: 'http://127.0.0.1:9' } })
  for (const cmd of ['undeploy', 'rm']) {
    const r = tin(cmd, 'a-b-cd12')
    assert.equal(r.status, 1, r.stderr)
    assert.match(r.stderr, /a-b-cd12 was not removed.*tin undeploy a-b-cd12 --yes/)
    assert.equal(/tin rm is now tin undeploy/.test(r.stderr), cmd === 'rm')
  }
  assert.ok(JSON.parse(readFileSync(join(home, 'cloud.json'), 'utf8')).deployments['a-b-cd12'])
})

test('secrets from the environment: asked first; no answer = nothing sent', async () => {
  const { io, errs, asked, sent, file } = rig({ AWS_BEARER_TOKEN_BEDROCK: 'env-key-123' }, { confirm: false })
  assert.equal(await cloudDeploy(file('a.tin', AGENT), {}, io), 1)
  assert.match(asked[0], /send AWS_BEARER_TOKEN_BEDROCK from your environment to tin.ad/)
  assert.match(errs[0], /not sent/)
  assert.equal(sent.length, 0, 'nothing left the machine')
})

test('secrets with --yes: sealed on the platform, never in the uploaded wasm or manifest or the saved state', async () => {
  const { io, sent, file, store } = rig({ AWS_BEARER_TOKEN_BEDROCK: 'env-key-123' })
  assert.equal(await cloudDeploy(file('a.tin', AGENT), { yes: true }, io), 0)
  const body = JSON.parse(sent[0].body)
  assert.deepEqual(body.secrets, { AWS_BEARER_TOKEN_BEDROCK: 'env-key-123' })
  assert.equal(body.modules, undefined, 'no JavaScript is uploaded')
  assert.ok(!JSON.stringify(body.manifest).includes('env-key-123') && !body.wasm.includes(Buffer.from('env-key-123').toString('base64')))
  const [name] = [...store.rows.keys()]
  assert.ok(!JSON.stringify(store.rows.get(name)).includes('env-key-123'))
  assert.deepEqual(await unseal(KEY, name, store.rows.get(name)!.secrets!), { AWS_BEARER_TOKEN_BEDROCK: 'env-key-123' })
  assert.ok(!readFileSync(join(io.home, 'cloud.json'), 'utf8').includes('env-key-123'))
})

test('long-lived access keys are refused without --allow-access-keys', async () => {
  const env = { AWS_ACCESS_KEY_ID: 'AKIAEXAMPLE', AWS_SECRET_ACCESS_KEY: 'shhh' }
  const a = rig(env)
  assert.equal(await cloudDeploy(a.file('a.tin', AGENT), { yes: true }, a.io), 1)
  assert.match(a.errs[0], /long-lived cloud access keys[\s\S]*--allow-access-keys[\s\S]*AWS_BEARER_TOKEN_BEDROCK/)
  assert.equal(a.sent.length, 0)
  const b = rig(env)
  assert.equal(await cloudDeploy(b.file('a.tin', AGENT), { yes: true, allowAccessKeys: true }, b.io), 0)
  assert.deepEqual(Object.keys(JSON.parse(b.sent[0].body).secrets), ['AWS_ACCESS_KEY_ID', 'AWS_SECRET_ACCESS_KEY'])
})

test('a missing key is asked for (hidden); none given → deployed, and the fix is printed', async () => {
  const { io, out, asked, file } = rig({}, { secret: undefined })
  assert.equal(await cloudDeploy(file('a.tin', AGENT), {}, io), 0)
  assert.deepEqual(asked, ['AWS_BEARER_TOKEN_BEDROCK'])
  assert.ok(out.some((l) => /missing secret: AWS_BEARER_TOKEN_BEDROCK; .*tin secrets set AWS_BEARER_TOKEN_BEDROCK --app /.test(l)))
})

test('tin secrets: set reads the value from the prompt or stdin, never argv; ls shows names', async () => {
  const { io, out, errs, file } = rig({}, { secret: undefined })
  await cloudDeploy(file('h.tin', HELLO), {}, io)
  assert.equal(await cloudSecrets(['set', 'OPENAI_API_KEY', 'sk-in-argv'], io), 2)
  assert.match(errs.at(-1)!, /never given as an argument/)
  assert.equal(await cloudSecrets(['set', 'OPENAI_API_KEY'], io, async () => 'sk-from-stdin\n'), 0)
  out.length = 0
  assert.equal(await cloudSecrets(['ls'], io), 0)
  assert.deepEqual(out, ['OPENAI_API_KEY'])
  assert.equal(await cloudSecrets(['unset', 'OPENAI_API_KEY'], io), 0)
})

test('tin deploy refuses what Workers cannot run, with the target error', async () => {
  const { io, errs, file, sent } = rig()
  const code = 'agent Coder {\n  model: "mock"\n  code: true\n}\n\nfn main() {\n  print(Coder("x"))\n}\n'
  assert.equal(await cloudDeploy(file('c.tin', code), {}, io), 1)
  assert.match(errs[0], /code: true[\s\S]*tin.ad, which runs on Cloudflare Workers/)
  assert.equal(sent.length, 0)
})

test('tin deploy --name is checked locally first', async () => {
  const { io, errs, file } = rig()
  assert.equal(await cloudDeploy(file('h.tin', HELLO), { name: 'admin' }, io), 2)
  assert.match(errs[0], /reserved/)
})
