// tin.ad console, Robots (cloud/robots.ts): a real traced robot run (tin run, the in-memory tracer) sent as
// OTLP/HTTP JSON to POST /v1/traces with the owner's session, then read back as a runs list, a run (timeline, joints,
// policy latency histogram, events) in JSON and HTML. Isolation: another account sees nothing and gets 404.
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { handle, memoryStore, sha256, type Deps } from '../cloud/platform.ts'
import { memoryObs } from '../cloud/obs.ts'
import { memorySpans } from '../cloud/spans.ts'
import { otlpToWire } from '../cloud/robots.ts'
import { CONSOLE_CSP } from '../cloud/console.ts'
import { MemoryExporter, SimpleProcessor, Tracer, otlpJson } from '../src/otel.ts'
import { runTin } from './helpers.ts'

const KEY = 'test-platform-key-0123456789abcdef0123456789'
const T0 = Date.now()
function setup() {
  const spans = memorySpans()
  const deps: Deps = { store: memoryStore(), obs: memoryObs(), spans, sealKey: KEY, now: () => T0, runtime: { id: 'rt', modules: {} }, loader: () => ({ fetch: async () => new Response('') }) }
  return { deps, spans }
}
async function session(deps: Deps, id: number, login: string, extra: Record<string, unknown> = {}) {
  const token = `${extra.kind === 'ci' ? 'tin_ci_' : 'tin_st_'}${String(id).padEnd(43, 'x')}`
  await deps.store.putSession(await sha256(token), { owner: `gh:${id}`, login, createdAt: T0, expiresAt: T0 + 86400_000, ...extra } as any)
  return token
}
const call = (deps: Deps, path: string, init: RequestInit = {}) => handle(new Request(`https://api.tin.ad${path}`, init), deps)

// a run that clips every tick, then is refused at 1.5 s by a validator
const SRC = `robot Arm = so101
fn main() {
  var arm = Arm()
  arm.safe("elbow_flex", -0.5rad, 0.5rad)
  arm.validate((p, o) => if o.t > 1.5s { Some("too far") } else { None })
  let r = arm.run(policy(o => Some(Pose { elbow_flex: 1rad, shoulder_pan: 0.2rad })), 3s, 50Hz)
  print("{r.steps} {r.stoppedBy}")
}
`
async function tracedRun() {
  const mem = new MemoryExporter()
  const p = new SimpleProcessor(mem)
  const tracer = new Tracer(p, { attrs: { 'service.name': 'robot' } })
  p.tracer = tracer
  const r = await runTin(SRC, { telemetry: { tracer, captureContent: false, flush: () => p.flush(), shutdown: () => p.shutdown() } })
  assert.equal(r.out, '76 fault: too far\n')
  await p.flush()
  return otlpJson(mem.spans, tracer)
}

test('OTLP JSON from tin run → /v1/traces → the run in /v1/robots and the console, with timeline, joints and histogram', async () => {
  const { deps } = setup()
  const a = await session(deps, 201, 'ann')
  const body = await tracedRun()
  assert.equal(otlpToWire(body).length, 3)
  const r = await call(deps, '/v1/traces', { method: 'POST', headers: { authorization: `Bearer ${a}`, 'content-type': 'application/json' }, body: JSON.stringify(body) })
  assert.equal(r.status, 200, await r.clone().text())
  assert.deepEqual(await r.json(), {})
  const list = await (await call(deps, '/v1/robots', { headers: { authorization: `Bearer ${a}` } })).json() as any
  assert.equal(list.runs.length, 1)
  const run = list.runs[0]
  assert.deepEqual([run.source, run.kind, run.model, run.world, run.hz, run.ticks, run.planned, run.clips, run.stoppedBy, run.fault, run.error], ['local', 'Arm', 'so101', 'kin', 50, 76, 150, 76, 'fault', 'too far', true])
  const d = await (await call(deps, `/v1/robots/local/${run.traceId}/${run.spanId}`, { headers: { authorization: `Bearer ${a}` } })).json() as any
  assert.deepEqual(d.windows.map((w: any) => [w.first, w.ticks, w.clips]), [[0, 50, 50], [50, 26, 26]])
  assert.equal(d.joints.length, 6)
  assert.equal(d.windows[0].q.length, 10)
  assert.equal(d.latency.policy.n, 76)
  assert.match(d.policy, /^policy\(fn\)$/)
  assert.equal(d.events.filter((e: any) => e.name === 'robot.clip').length, 32)
  const ref = d.events.find((e: any) => e.name === 'robot.refusal')
  assert.equal(ref.attrs.reason, 'too far')
  assert.equal(ref.window, 1)
  // the HTML: runs list and run page, server-rendered SVG, the console CSP
  const page = await call(deps, '/console/robots', { headers: { cookie: `__Host-tin_session=${a}` } })
  assert.equal(page.headers.get('content-security-policy'), CONSOLE_CSP)
  const html = await page.text()
  assert.match(html, new RegExp(`href="/console/robots/local/${run.traceId}/${run.spanId}"`))
  assert.match(html, /aria-current="page">Robots/)
  const rp = await (await call(deps, `/console/robots/local/${run.traceId}/${run.spanId}`, { headers: { cookie: `__Host-tin_session=${a}` } })).text()
  for (const x of ['<svg class="tl"', '<ul class="jm"', 'did not move', '<svg class="hg"', 'too far', 'elbow_flex', 'refusal']) assert.ok(rp.includes(x), x)
  // the only script is the theme (site/theme.mjs), from this origin
  assert.deepEqual([...rp.matchAll(/<script\b[^>]*>[\s\S]*?<\/script>/g)].map((m) => m[0]), ['<script src="/console/theme.js"></script>'])
})

test('isolation and refusals: another account, no session, protobuf, a names-limited CI token, a resend', async () => {
  const { deps, spans } = setup()
  const a = await session(deps, 301, 'ann')
  const b = await session(deps, 302, 'bob')
  const ci = await session(deps, 303, 'ci', { kind: 'ci', scope: 'deploy', names: ['app-x'], label: 'one app' })
  const body = JSON.stringify(await tracedRun())
  const post = (h: Record<string, string>) => call(deps, '/v1/traces', { method: 'POST', headers: { 'content-type': 'application/json', ...h }, body })
  assert.equal((await post({})).status, 401)
  assert.equal((await post({ authorization: `Bearer ${a}`, 'content-type': 'application/x-protobuf' })).status, 415)
  assert.equal((await post({ authorization: `Bearer ${ci}` })).status, 403)
  assert.equal((await post({ authorization: `Bearer ${a}` })).status, 200)
  // a resend stores nothing twice
  await post({ authorization: `Bearer ${a}` })
  assert.equal(spans.rows.length, 3)
  assert.ok(spans.rows.every((r) => r.name === 'local:gh:301'))
  const run = (await (await call(deps, '/v1/robots', { headers: { authorization: `Bearer ${a}` } })).json() as any).runs[0]
  assert.deepEqual((await (await call(deps, '/v1/robots', { headers: { authorization: `Bearer ${b}` } })).json() as any).runs, [])
  assert.equal((await call(deps, `/v1/robots/local/${run.traceId}/${run.spanId}`, { headers: { authorization: `Bearer ${b}` } })).status, 404)
  assert.equal((await call(deps, `/console/robots/local/${run.traceId}/${run.spanId}`, { headers: { cookie: `__Host-tin_session=${b}` } })).status, 404)
  assert.equal((await call(deps, '/v1/robots')).status, 401)
})

test('tin robots: the runs, one run with its policy latency histogram and refusal, and --env for WASI/native', async () => {
  const { cloudRobots, consoleTelemetryEnv } = await import('../src/cloud-cli.ts')
  const { deps } = setup()
  const a = await session(deps, 401, 'ann')
  await call(deps, '/v1/traces', { method: 'POST', headers: { authorization: `Bearer ${a}`, 'content-type': 'application/json' }, body: JSON.stringify(await tracedRun()) })
  const out: string[] = [], err: string[] = []
  const io: any = { fetch: (u: string, i: RequestInit) => handle(new Request(u, i), deps), log: (s: string) => out.push(s), err: (s: string) => err.push(s), env: (n: string) => (n === 'TIN_SESSION' ? a : n === 'TIN_API' ? 'https://api.tin.ad' : undefined), home: '/nonexistent-tin-home' }
  assert.equal(await cloudRobots(undefined, io), 0, err.join('\n'))
  assert.match(out[0], /Arm \(so101\)\s+50 Hz\s+76 ticks\s+76 clipped\s+fault: too far\s+local\s+[0-9a-f]{32}$/)
  const trace = /([0-9a-f]{32})$/.exec(out[0])![1]
  out.length = 0
  assert.equal(await cloudRobots(trace.slice(0, 8), io), 0, err.join('\n'))
  assert.match(out[1], /76 of 150 ticks at 50 Hz · 0 missed · 76 clipped · ended by fault: too far/)
  assert.match(out.join('\n'), /policy time: p50 ≤ [\d.]+ ms .*\(76 calls\)/)
  assert.match(out.join('\n'), /1 s\s+refusal\s+tick=76 joint= reason=too far/)
  assert.match(out[out.length - 1], new RegExp(`/console/robots/local/${trace}/[0-9a-f]{16}\\)$`))
  out.length = 0
  assert.equal(await cloudRobots(undefined, io, { env: true }), 0)
  assert.deepEqual(out, ["export OTEL_TRACES_EXPORTER='otlp'", "export OTEL_EXPORTER_OTLP_TRACES_ENDPOINT='https://api.tin.ad/v1/traces'", "export OTEL_EXPORTER_OTLP_TRACES_PROTOCOL='http/json'", `export OTEL_EXPORTER_OTLP_TRACES_HEADERS='authorization=Bearer%20${a}'`])
  assert.deepEqual(consoleTelemetryEnv({ ...io, env: () => undefined }), { error: 'the console needs a tin.ad session: run `tin login` first' })
})

test('d1Spans.robotRuns (schema.sql on node:sqlite) answers as the memory store: robot.run spans only, by source, newest first', async () => {
  const { DatabaseSync } = await import('node:sqlite')
  const { readFileSync } = await import('node:fs')
  const { d1Spans, normalize } = await import('../cloud/spans.ts')
  const sql = new DatabaseSync(':memory:')
  sql.exec(readFileSync(new URL('../cloud/schema.sql', import.meta.url), 'utf8'))
  const prep = (q: string, args: unknown[] = []) => ({
    bind: (...a: unknown[]) => prep(q, a),
    first: async () => (sql.prepare(q).get(...(args as any[])) as any) ?? null,
    all: async () => ({ results: sql.prepare(q).all(...(args as any[])) }),
    run: async () => sql.prepare(q).run(...(args as any[])),
  })
  const db = { prepare: (q: string) => prep(q), batch: async (xs: any[]) => { const out = []; for (const x of xs) out.push(await x.all()); return out } }
  const d1 = d1Spans(db), mem = memorySpans()
  const rows = otlpToWire(await tracedRun())
  // (INDEXED BY: the planner would take name_start for the ORDER BY and scan every window of the week)
  // a second trace, a second source and a span named like a run but not one ('robot.runner')
  const other = rows.map((w) => ({ ...w, t: 'b'.repeat(32), st: w.st + 5_000_000 }))
  const fake = [{ ...rows[0], t: 'c'.repeat(32), s: 'c'.repeat(16), n: 'robot.runner x' }]
  for (const st of [d1, mem]) {
    await st.write('local:gh:1', normalize('local:gh:1', [...rows, ...fake]), T0)
    await st.write('app-a', normalize('app-a', other), T0)
  }
  const plan = sql.prepare("EXPLAIN QUERY PLAN SELECT * FROM tin_spans INDEXED BY tin_spans_name_sname WHERE name IN (?) AND sname >= 'robot.run ' AND sname < 'robot.run!' AND start_us >= ? ORDER BY start_us DESC LIMIT ?").all('a', 0, 10) as any[]
  assert.ok(plan.some((p) => /tin_spans_name_sname/.test(p.detail)), JSON.stringify(plan))
  const key = (xs: any[]) => xs.map((r) => [r.name, r.traceId, r.sname])
  const q = { since: 0, limit: 100 }
  assert.deepEqual(key(await d1.robotRuns(['local:gh:1', 'app-a'], q)), key(await mem.robotRuns(['local:gh:1', 'app-a'], q)))
  assert.deepEqual(key(await d1.robotRuns(['local:gh:1', 'app-a'], q)), [['app-a', 'b'.repeat(32), 'robot.run Arm'], ['local:gh:1', rows[0].t, 'robot.run Arm']])
  assert.deepEqual(await d1.robotRuns(['local:gh:2'], q), [])
})

test('tin run --console: the real exporter (OTLP/HTTP JSON, bearer from TIN_SESSION) lands the run under Robots', async () => {
  const { createServer } = await import('node:http')
  const { spawn } = await import('node:child_process')
  const { mkdtempSync, writeFileSync } = await import('node:fs')
  const { tmpdir } = await import('node:os')
  const { join, dirname } = await import('node:path')
  const { fileURLToPath } = await import('node:url')
  const { deps } = setup()
  const a = await session(deps, 501, 'ann')
  const srv = createServer(async (req, res) => {
    const chunks: Buffer[] = []
    for await (const c of req) chunks.push(c as Buffer)
    const r = await handle(new Request(`https://api.tin.ad${req.url}`, { method: req.method, headers: req.headers as any, body: req.method === 'POST' ? Buffer.concat(chunks) : undefined }), deps)
    res.writeHead(r.status, Object.fromEntries(r.headers))
    res.end(Buffer.from(await r.arrayBuffer()))
  })
  await new Promise<void>((r) => srv.listen(0, '127.0.0.1', r))
  const dir = mkdtempSync(join(tmpdir(), 'tin-run-console-'))
  const f = join(dir, 'arm.tin')
  writeFileSync(f, SRC)
  const tin = join(dirname(fileURLToPath(import.meta.url)), '..', 'bin/tin')
  try {
    const out = await new Promise<{ code: number | null; stdout: string; stderr: string }>((resolve) => {
      const p = spawn(tin, ['run', '--console', f], { env: { PATH: process.env.PATH!, HOME: dir, TIN_HOME: dir, TIN_API: `http://127.0.0.1:${(srv.address() as any).port}`, TIN_SESSION: a }, stdio: ['ignore', 'pipe', 'pipe'] })
      let stdout = '', stderr = ''
      p.stdout.on('data', (d) => (stdout += d))
      p.stderr.on('data', (d) => (stderr += d))
      p.on('close', (code) => resolve({ code, stdout, stderr }))
    })
    assert.equal(out.stdout, '76 fault: too far\n', out.stderr)
    assert.equal(out.stderr, '')
    const list = await (await call(deps, '/v1/robots', { headers: { authorization: `Bearer ${a}` } })).json() as any
    assert.equal(list.runs.length, 1)
    assert.equal(list.runs[0].ticks, 76)
    // without a session: refused before running, saying how to fix it
    const no = await new Promise<{ code: number | null; stderr: string }>((resolve) => {
      const p = spawn(tin, ['run', '--console', f], { env: { PATH: process.env.PATH!, HOME: dir, TIN_HOME: dir }, stdio: ['ignore', 'ignore', 'pipe'] })
      let stderr = ''
      p.stderr.on('data', (d) => (stderr += d))
      p.on('close', (code) => resolve({ code, stderr }))
    })
    assert.equal(no.code, 1)
    assert.match(no.stderr, /tin run --console: the console needs a tin.ad session: run `tin login` first/)
  } finally {
    srv.close()
  }
})
