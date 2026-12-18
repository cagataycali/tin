#!/usr/bin/env node
// Live smoke test of the deployed tin.ad platform with real Tin programs (no model calls, no money):
// two tenants each read their own secret through env(), the platform runtime runs their wasm, a client-JS
// upload is refused, caps/headers are present, EIP-8004 + well-known validate, cross-tenant keys fail, logs, rm.
// Usage: node cloud/smoke.mjs [api origin]
import { validateRegistration, validateWellKnown } from '../src/eip8004.ts'
import { buildForCloud } from '../src/cloud-cli.ts'

const API = process.argv[2] ?? 'https://api.tin.ad'
// only a listed agent gets an endpoint and EIP-8004 files in a deployment
const SRC = 'agent Hello {\n  model: "mock"\n}\n\nserver Smoke grants [net.listen, model, env] {\n  agents: [Hello]\n  get "/" => "tin says {env("TOKEN")}"\n}\n'
const b = buildForCloud('smoke.tin', SRC)
if (!b.ok) throw new Error(b.message)
const manifest = b.manifest
const wasm = Buffer.from(b.wasm).toString('base64')

let fails = 0
const check = (ok, what) => { console.log(`${ok ? 'ok  ' : 'FAIL'} ${what}`); if (!ok) fails++ }
const call = (method, path, body, key) => fetch(API + path, { method, headers: { 'content-type': 'application/json', ...(key ? { authorization: 'Bearer ' + key } : {}) }, body: body && JSON.stringify(body) })

const js = await call('POST', '/v1/deployments', { manifest, wasm, modules: { 'server.js': 'export function createHandler(){}' } })
check(js.status === 400, `client JavaScript refused (${js.status})`)
const deployed = []
for (const token of ['tenant-A-value', 'tenant-B-value']) {
  const r = await call('POST', '/v1/deployments', { manifest, wasm, secrets: { TOKEN: token } })
  const body = await r.json()
  check(r.status === 201, `deploy → ${r.status} ${body.name ?? body.error}`)
  if (r.status !== 201) process.exit(1)
  deployed.push({ ...body, token })
}
const [A, B] = deployed
for (const d of deployed) {
  const r = await fetch(d.url + '/')
  const text = await r.text()
  check(text.trim() === `tin says ${d.token}`, `${d.name}: runs on the platform runtime and sees only its own secret (${JSON.stringify(text.trim())})`)
  check(/^sandbox;/.test(r.headers.get('content-security-policy') ?? '') && r.headers.get('x-content-type-options') === 'nosniff', `${d.name}: sandbox + nosniff headers`)
}
const rot = await call('PUT', `/v1/deployments/${A.name}/secrets`, { set: { TOKEN: 'rotated' } }, A.key)
check(rot.status === 200 && (await (await fetch(A.url + '/')).text()).trim() === 'tin says rotated', 'rotated secret takes effect on the next request')
const reg = await (await fetch(A.url + '/agents/Hello/registration.json')).json()
check(validateRegistration(reg).every((p) => p.level !== 'error'), 'EIP-8004 registration file validates')
check(validateWellKnown(await (await fetch(A.url + '/.well-known/agent-registration.json')).json()).length === 0, 'well-known file validates')
check((await call('GET', `/v1/deployments/${B.name}`, undefined, A.key)).status === 404, "A's key does not open B (404: it looks like no such name)")
const onchain = await call('PUT', `/v1/deployments/${A.name}/registrations`, { agent: 'Hello', chain: 'base-sepolia', agentId: 1 }, A.key)
const oc = await onchain.json()
check(onchain.status === 422 && /points at/.test(oc.error), `EIP-8004 --agent-id checked on base-sepolia (agent 1 is someone else's): ${onchain.status}`)
const logs = await (await call('GET', `/v1/deployments/${A.name}/logs`, undefined, A.key)).json()
check(logs.lines.some((l) => / GET \/ 200 /.test(l)), `logs: ${logs.lines.length} lines`)
for (const d of deployed) check((await call('DELETE', `/v1/deployments/${d.name}`, undefined, d.key)).status === 200, `rm ${d.name}`)
check((await fetch(A.url + '/')).status === 404, 'removed deployment is gone')
console.log(fails ? `${fails} failed` : 'all passed')
process.exit(fails ? 1 : 0)
