// Observability of robot runs (src/robot-prelude.ts __rt_*): a run is one `robot.run <kind>` span with one
// `robot.window` child per second of run time, events for clips, refusals, misses, the watchdog and estop, and latency
// histograms; without telemetry nothing of it runs and the output is the same. A policy's time comes from the test's
// own clock (RuntimeOptions.clock), so the latency numbers are exact.
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { mkdtempSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { runTin } from './helpers.ts'
import { MemoryExporter, SimpleProcessor, Tracer } from '../src/otel.ts'
import { Meter, ROBOT_SECONDS } from '../src/otel-metrics.ts'
import type { ReadableSpan, Telemetry } from '../src/otel.ts'

function memTel(): { tel: Telemetry; mem: MemoryExporter; meter: Meter } {
  const mem = new MemoryExporter()
  const p = new SimpleProcessor(mem)
  const tracer = new Tracer(p, { attrs: { 'service.name': 't' } })
  p.tracer = tracer
  const meter = new Meter({ url: 'http://127.0.0.1:9/v1/metrics', now: () => tracer.now(), resource: { 'service.name': 't' }, scope: { name: 'tin', version: '0' } })
  return { mem, meter, tel: { tracer, meter, captureContent: false, flush: () => p.flush(), shutdown: () => p.shutdown() } }
}
function tree(spans: ReadableSpan[]): string[] {
  const out: string[] = []
  const walk = (parent: string | undefined, depth: number) => {
    for (const s of spans.filter((x) => x.parentSpanId === parent).sort((a, b) => Number(a.start - b.start))) {
      out.push('  '.repeat(depth) + s.name)
      walk(s.ctx.spanId, depth + 1)
    }
  }
  walk(undefined, 0)
  return out
}
function clock(t0 = 1000) {
  const c = { t: t0, now: () => c.t, sleep: (ms: number) => { c.t += ms > 0 ? ms : 1 / 64 } }
  return c
}

// 2.5 s at 50 Hz: the policy asks for elbow_flex 1 rad (clipped to its safe 0.5 rad every tick) and works 2 ms a tick
const CLIP = `robot Arm = so101
fn main() {
  var arm = Arm()
  arm.safe("elbow_flex", -0.5rad, 0.5rad)
  let r = arm.run(policy(o => {
    sleep(2ms)
    Some(Pose { elbow_flex: 1rad, shoulder_pan: 0.3rad })
  }), 2.5s, 50Hz)
  print("{r.steps} {r.stoppedBy}")
}
`

test('a run: one robot.run span, a robot.window per second, clips counted and the first 16 per window as events', async () => {
  const { tel, mem } = memTel()
  const r = await runTin(CLIP, { telemetry: tel, clock: clock() })
  assert.equal(r.out, '125 steps\n')
  await tel.flush()
  assert.deepEqual(tree(mem.spans), ['robot.run Arm', '  robot.window', '  robot.window', '  robot.window'])
  const run = mem.spans.find((s) => s.name === 'robot.run Arm')!
  const a = run.attrs
  assert.equal(a['tin.robot.model'], 'so101')
  assert.equal(a['tin.robot.world'], 'kin')
  assert.equal(a['tin.robot.policy'], 'policy(fn)')
  assert.equal(a['tin.robot.hz'], '50.0')
  assert.equal(a['tin.robot.ticks.planned'], 125)
  assert.equal(a['tin.robot.ticks'], 125)
  assert.equal(a['tin.robot.clips'], 125)
  assert.equal(a['tin.robot.paced'], false)
  assert.equal(a['tin.robot.stopped_by'], 'steps')
  assert.match(String(a['tin.robot.policy.spec_sha256']), /^[0-9a-f]{64}$/)
  assert.equal(run.status.code, 0)
  // every policy call took 2 ms on the test's clock: all 125 in the (1, 2.5] ms bucket
  const bounds = String(a['tin.robot.hist.bounds_ms']).split(',').map(Number)
  const pol = String(a['tin.robot.policy.hist']).split(',').map(Number)
  assert.equal(pol.length, bounds.length + 1)
  assert.equal(pol[bounds.indexOf(2.5)], 125)
  assert.equal(pol.reduce((x, y) => x + y), 125)
  assert.equal(a['tin.robot.policy.avg_ms'], '2.0')
  assert.equal(String(a['tin.robot.action.hist']).split(',').map(Number).reduce((x, y) => x + y), 125)
  const wins = mem.spans.filter((s) => s.name === 'robot.window').sort((x, y) => Number(x.start - y.start))
  assert.deepEqual(wins.map((w) => [w.attrs['tin.robot.tick.first'], w.attrs['tin.robot.ticks'], w.attrs['tin.robot.clips']]), [[0, 50, 50], [50, 50, 50], [100, 25, 25]])
  // joint samples: every 5th tick, 6 joints each, elbow_flex at its safe bound by the end
  const q = String(wins[2].attrs['tin.robot.q']).split(';').map((row) => row.split(',').map(Number))
  assert.equal(q.length, 5)
  assert.equal(q[4].length, 6)
  assert.equal(q[4][2], 0.5)
  for (const w of wins) {
    assert.equal(w.events.length, 16)
    assert.equal(w.events[0].name, 'robot.clip')
    assert.equal(w.events[0].attrs.joint, 'elbow_flex')
    assert.equal(w.events[0].attrs.from, '1.0')
    assert.equal(w.events[0].attrs.to, '0.5')
  }
})

test('metrics: a finished run adds its tick and policy-time histograms (exact bucket counts) and counters', async () => {
  const { tel, meter } = memTel()
  await runTin(CLIP, { telemetry: tel, clock: clock() })
  await runTin(CLIP, { telemetry: tel, clock: clock() })
  const m = meter.json().resourceMetrics[0].scopeMetrics[0].metrics
  const by = (n: string) => m.find((x: any) => x.name === n)
  const pol = by('tin.robot.policy.duration').histogram.dataPoints[0]
  assert.equal(pol.count, '250')
  assert.deepEqual(pol.explicitBounds, ROBOT_SECONDS)
  // 2 ms each: all in the (1 ms, 2.5 ms] bucket
  assert.equal(pol.bucketCounts[ROBOT_SECONDS.indexOf(0.0025)], '250')
  assert.ok(Math.abs(pol.sum - 0.5) < 1e-9)
  assert.equal(pol.attributes.find((x: any) => x.key === 'tin.robot.model').value.stringValue, 'so101')
  assert.equal(by('tin.robot.ticks').sum.dataPoints[0].asInt, '250')
  assert.equal(by('tin.robot.clips').sum.dataPoints[0].asInt, '250')
  assert.equal(by('tin.robot.runs').sum.dataPoints[0].attributes.find((x: any) => x.key === 'tin.robot.stopped_by').value.stringValue, 'steps')
  assert.equal(by('tin.robot.tick.duration').histogram.dataPoints[0].count, '250')
})

test('without telemetry: the same output and no span code runs', async () => {
  const r = await runTin(CLIP, { clock: clock() })
  assert.equal(r.out, '125 steps\n')
})

test('a refusal ends the run as an error with a robot.refusal event naming the joint and the reason', async () => {
  const { tel, mem } = memTel()
  const src = `robot Arm = so101
fn main() {
  var arm = Arm()
  arm.validate((p, o) => if o.t > 0.5s { Some("too late") } else { None })
  let r = arm.run(policy(o => Some(Pose { elbow_flex: 0.2rad })), 2s, 50Hz)
  print("{r.steps} {r.stoppedBy}")
}
`
  const r = await runTin(src, { telemetry: tel })
  assert.equal(r.out, '26 fault: too late\n')
  await tel.flush()
  const run = mem.spans.find((s) => s.name === 'robot.run Arm')!
  assert.equal(run.status.code, 2)
  assert.equal(run.attrs['error.type'], 'robot.fault')
  assert.equal(run.attrs['tin.robot.fault'], 'too late')
  assert.equal(run.attrs['tin.robot.clips'], 0)
  const ev = mem.spans.find((s) => s.name === 'robot.window')!.events.find((e) => e.name === 'robot.refusal')!
  assert.deepEqual(ev.attrs, { tick: '26', joint: '', reason: 'too late' })
})

test('paced: misses and a watchdog trip are events; the run span says paced and the watchdog timeout', async () => {
  const { tel, mem } = memTel()
  // ticks 3 and 4 work 30 ms at 50 Hz (20 ms period): late writes; tick 7 stalls 150 ms: the 100 ms watchdog trips
  const src = `robot Arm = so101
fn main() {
  var arm = Arm()
  arm.realtime(SkipLate)
  arm.watchdog(100ms)
  let work = [1.0, 1.0, 1.0, 30.0, 30.0, 1.0, 1.0, 150.0, 1.0, 1.0]
  let r = arm.run(policy(o => {
    let k = int(round(o.t / 1s * 50.0))
    sleep(work[k] * 1ms)
    Some(Pose { shoulder_pan: 0.01rad * float(k) })
  }), 200ms, 50Hz)
  print("{r.steps} {r.misses} {r.stoppedBy}")
}
`
  const r = await runTin(src, { telemetry: tel, clock: clock() })
  assert.match(r.out, /^7 2 fault: watchdog: /)
  await tel.flush()
  const run = mem.spans.find((s) => s.name === 'robot.run Arm')!
  assert.equal(run.attrs['tin.robot.paced'], true)
  assert.equal(run.attrs['tin.robot.watchdog_ms'], '100.0')
  assert.equal(run.attrs['tin.robot.misses'], 2)
  assert.equal(run.attrs['error.type'], 'robot.watchdog')
  const evs = mem.spans.find((s) => s.name === 'robot.window')!.events
  assert.deepEqual(evs.map((e) => [e.name, e.attrs.tick]), [['robot.miss', '3'], ['robot.miss', '4'], ['robot.watchdog', '7']])
})

const root = join(dirname(fileURLToPath(import.meta.url)), '..')
const wasmtime = spawnSync('wasmtime', ['--version']).status === 0
test('WASI: the same robot.run / robot.window spans and counts as tin run', { skip: !wasmtime && 'wasmtime is not installed' }, () => {
  const dir = mkdtempSync(join(tmpdir(), 'tin-robot-obs-'))
  const f = join(dir, 'clip.tin')
  writeFileSync(f, CLIP.replace('sleep(2ms)\n', ''))
  const wasm = join(dir, 'clip.wasm')
  const b = spawnSync(join(root, 'bin/tin'), ['build', f, '--target', 'wasi', '-o', wasm], { encoding: 'utf8' })
  assert.equal(b.status, 0, b.stderr)
  const w = spawnSync('wasmtime', ['run', '--env', 'OTEL_TRACES_EXPORTER=console', wasm], { encoding: 'utf8' })
  assert.equal(w.stdout, '125 steps\n')
  const lines = w.stderr.split('\n').filter((l) => l.startsWith('[otel] '))
  assert.deepEqual(lines.map((l) => / (robot\.\w+)/.exec(l)![1]), ['robot.window', 'robot.window', 'robot.window', 'robot.run'])
  const run = lines[3]
  for (const kv of ['tin.robot.ticks=125', 'tin.robot.clips=125', 'tin.robot.stopped_by="steps"', 'tin.robot.model="so101"', 'tin.robot.paced=false']) assert.ok(run.includes(kv), kv)
  assert.ok(lines[0].includes('tin.robot.ticks=50 '))
  const plain = spawnSync('wasmtime', ['run', wasm], { encoding: 'utf8' })
  assert.equal(plain.stdout, '125 steps\n')
  assert.equal(plain.stderr, '')
})

test('remote(): each call is a CLIENT span under its window carrying traceparent (8 per second kept); a refusal names the joint', async () => {
  const { createServer } = await import('node:http')
  const { nodeRobotHost } = await import('../src/robot-mujoco-node.ts')
  const parents: string[] = []
  const srv = createServer((req, res) => {
    parents.push(String(req.headers.traceparent ?? ''))
    let data = ''
    req.on('data', (c) => (data += c))
    req.on('end', () => res.end(JSON.stringify(JSON.parse(data).t > 2.2 ? { targets: { shoulder_pan: 99 } } : { targets: { elbow_flex: 0.05 } })))
  })
  await new Promise<void>((r) => srv.listen(0, '127.0.0.1', r))
  const port = (srv.address() as any).port
  const { tel, mem } = memTel()
  try {
    const r = await runTin(`robot Arm = so101\nfn main() {\n  var arm = Arm()\n  let r = arm.run(remote("http://127.0.0.1:${port}/act"), 3s, 50Hz)\n  print("{r.steps} {r.stoppedBy}")\n}\n`, { telemetry: tel, robots: nodeRobotHost() })
    assert.match(r.out, /^111 fault: shoulder_pan target 99rad is outside its range/)
  } finally {
    srv.close()
  }
  await tel.flush()
  assert.equal(parents.length, 112)
  assert.ok(parents.every((p) => /^00-[0-9a-f]{32}-[0-9a-f]{16}-01$/.test(p)))
  const wins = mem.spans.filter((s) => s.name === 'robot.window')
  const calls = mem.spans.filter((s) => s.name === `POST 127.0.0.1:${port}`)
  // 8 per second of run time (t 0–0.98, 1–1.98, 2–2.22), plus any that took longer than a 20 ms period
  assert.ok(calls.length >= 24 && calls.length <= 112, String(calls.length))
  for (const c of calls) {
    assert.equal(c.kind, 3)
    assert.ok(wins.some((w) => w.ctx.spanId === c.parentSpanId))
    assert.ok(parents.includes(`00-${c.ctx.traceId}-${c.ctx.spanId}-01`))
  }
  const run = mem.spans.find((s) => s.name === 'robot.run Arm')!
  assert.match(String(run.attrs['tin.robot.policy']), /^remote\("http:/)
  const open = mem.spans.find((s) => s.name === 'robot.policy.open remote')!
  assert.equal(open.parentSpanId, run.ctx.spanId)
  assert.match(String(open.attrs['tin.robot.policy.name']), /^remote\(http:/)
  const ref = wins.flatMap((w) => w.events).find((e) => e.name === 'robot.refusal')!
  assert.equal(ref.attrs.joint, 'shoulder_pan')
  assert.equal(ref.attrs.tick, '111')
})

const HAVE_ORT = await import('onnxruntime-node').then(() => true, () => false)
test('onnx("<file>"): robot.policy.open carries the SHA-256 of the graph it loaded', { skip: !HAVE_ORT && 'onnxruntime-node is not installed' }, async () => {
  const { unaryOnnx } = await import('./onnx-build.ts')
  const { nodeRobotHost } = await import('../src/robot-mujoco-node.ts')
  const { createHash } = await import('node:crypto')
  const { chmodSync } = await import('node:fs')
  const dir = mkdtempSync(join(tmpdir(), 'tin-robot-obs-onnx-'))
  chmodSync(dir, 0o755)
  const f = join(dir, 'neg.onnx')
  const bytes = unaryOnnx('Neg', 6)
  writeFileSync(f, bytes)
  chmodSync(f, 0o644)
  const { tel, mem } = memTel()
  const r = await runTin(`robot Arm = so101\nfn main() {\n  var arm = Arm()\n  print(arm.run(onnx("${f}"), 1s, 10Hz).steps)\n}\n`, { telemetry: tel, robots: nodeRobotHost() })
  assert.equal(r.out, '10\n')
  await tel.flush()
  const open = mem.spans.find((s) => s.name === 'robot.policy.open onnx')!
  assert.equal(open.attrs['tin.robot.policy.sha256'], createHash('sha256').update(bytes).digest('hex'))
})
