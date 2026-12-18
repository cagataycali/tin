// The built artefacts for the clouds tin.ad has no account on, run as their platform runs them (no credentials, no
// network): Cloud Run's container command (node node.js on $PORT), and Lambda through a local Runtime API with the
// streaming contract of the AWS Node runtime. Azure's HTTP trigger is covered in tests/deploy-adapters.test.ts; the
// real runtimes (aws-lambda-ric, Azure Functions Core Tools) are run by scripts/emulate-targets.sh (numbers in REPORT).
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
import { mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { createServer } from 'node:net'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { buildTarget } from '../src/deploy-build.ts'

const ROOT = fileURLToPath(new URL('..', import.meta.url))
const APP = join(ROOT, 'bench/load/app.tin')
const build = (target: 'cloudrun' | 'lambda') => {
  const dir = mkdtempSync(join(tmpdir(), `tin-${target}-`))
  const r = buildTarget(APP, readFileSync(APP, 'utf8'), target, join(dir, 'out'))
  assert.ok(r.ok)
  return join(dir, 'out')
}
const freePort = () => new Promise<number>((ok) => { const s = createServer().listen(0, () => { const p = (s.address() as any).port; s.close(() => ok(p)) }) })
const sse = (body: string) => body.includes('event: done') && /"text":"mock: hi"/.test(body)

test('cloudrun: the container command (node node.js) serves routes, a panic as 500 and SSE on $PORT', async () => {
  const dir = build('cloudrun')
  assert.match(readFileSync(join(dir, 'Dockerfile'), 'utf8'), /CMD \["node", "node.js"\]/)
  const port = await freePort()
  const child = spawn(process.execPath, ['node.js'], { cwd: dir, env: { ...process.env, PORT: String(port) }, stdio: ['ignore', 'pipe', 'pipe'] })
  try {
    await new Promise<void>((ok, no) => { child.stdout!.on('data', (d) => /listening/.test(String(d)) && ok()); child.on('exit', () => no(new Error('node.js exited'))) })
    const ok = await fetch(`http://127.0.0.1:${port}/ok`)
    assert.equal(ok.status, 200); assert.equal(await ok.text(), 'ok 2997')
    const boom = await fetch(`http://127.0.0.1:${port}/boom`)
    assert.equal(boom.status, 500); assert.match(await boom.text(), /out of bounds/)
    const s = await fetch(`http://127.0.0.1:${port}/agents/Echo`, { method: 'POST', headers: { 'content-type': 'application/json', accept: 'text/event-stream' }, body: '{"prompt":"hi"}' })
    assert.equal(s.headers.get('content-type'), 'text/event-stream; charset=utf-8'); assert.ok(sse(await s.text()))
  } finally {
    child.kill()
    rmSync(join(dir, '..'), { recursive: true, force: true })
  }
})

test('lambda: index.handler through a local Runtime API streams status, headers and body (route, panic, SSE)', async () => {
  const dir = build('lambda')
  const ev = (rawPath: string, method = 'GET', body?: string) => ({ rawPath, headers: { host: 'x.lambda-url.us-east-1.on.aws', ...(body ? { 'content-type': 'application/json', accept: 'text/event-stream' } : {}) }, ...(body ? { body, isBase64Encoded: false } : {}), requestContext: { http: { method } } })
  const events = [ev('/ok'), ev('/boom'), ev('/agents/Echo', 'POST', '{"prompt":"hi"}')]
  const api = spawn(process.execPath, [join(ROOT, 'tests/fixtures/lambda-runtime-api.mjs'), JSON.stringify(events)], { stdio: ['ignore', 'pipe', 'pipe'] })
  try {
    const port = await new Promise<string>((ok) => api.stderr!.on('data', (d) => { const m = /RIE (\d+)/.exec(String(d)); if (m) ok(m[1]) }))
    let out = ''
    api.stdout!.on('data', (d) => (out += d))
    const rt = spawn(process.execPath, [join(ROOT, 'tests/fixtures/lambda-bootstrap.mjs'), 'index.handler'], { env: { ...process.env, AWS_LAMBDA_RUNTIME_API: `127.0.0.1:${port}`, LAMBDA_TASK_ROOT: dir }, stdio: 'ignore' })
    await new Promise((ok) => api.on('exit', ok))
    rt.kill()
    const [a, b, c] = JSON.parse(out)
    for (const r of [a, b, c]) { assert.equal(r.mode, 'streaming'); assert.equal(r.contentType, 'application/vnd.awslambda.http-integration-response') }
    assert.deepEqual([a.prelude.statusCode, a.body], [200, 'ok 2997'])
    assert.equal(b.prelude.statusCode, 500); assert.match(b.body, /out of bounds/)
    assert.equal(c.prelude.headers['content-type'], 'text/event-stream; charset=utf-8'); assert.ok(sse(c.body), c.body)
  } finally {
    api.kill()
    rmSync(join(dir, '..'), { recursive: true, force: true })
  }
})
