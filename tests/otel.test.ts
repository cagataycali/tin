// The OpenTelemetry core (src/otel.ts): env configuration, samplers, W3C traceparent, and both OTLP/HTTP
// encodings checked end to end against an in-test OTLP receiver (node:http). The protobuf body is decoded
// here by a minimal reader written from opentelemetry-proto's field numbers, independent of the writer.

import { test } from 'node:test'
import assert from 'node:assert/strict'
import { createServer } from 'node:http'
import type { AddressInfo } from 'node:net'
import { telemetryFromEnv, parseTraceparent, formatTraceparent, samplerFrom, parseKeyValues, SpanKind, Tracer, SimpleProcessor, MemoryExporter, otlpJson } from '../src/otel.ts'

interface Received {
  path: string
  type: string
  headers: Record<string, any>
  body: Buffer
}

async function receiver(status = 200) {
  const got: Received[] = []
  const server = createServer((req, res) => {
    const chunks: Buffer[] = []
    req.on('data', (c) => chunks.push(c))
    req.on('end', () => {
      got.push({ path: req.url!, type: String(req.headers['content-type']), headers: req.headers, body: Buffer.concat(chunks) })
      res.statusCode = status
      res.end('{}')
    })
  })
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', r))
  const url = `http://127.0.0.1:${(server.address() as AddressInfo).port}`
  return { url, got, close: () => new Promise<void>((r) => server.close(() => r())) }
}

const envOf = (vars: Record<string, string>) => (k: string) => vars[k]

// ── a protobuf reader (wire format only) ───────────────────────────────
type Field = { n: number; wire: number; v: bigint | Buffer }
function fields(b: Buffer): Field[] {
  const out: Field[] = []
  let i = 0
  const varint = () => {
    let r = 0n
    let s = 0n
    for (;;) {
      const x = b[i++]
      r |= BigInt(x & 0x7f) << s
      s += 7n
      if (!(x & 0x80)) return r
    }
  }
  while (i < b.length) {
    const key = Number(varint())
    const n = key >> 3
    const wire = key & 7
    if (wire === 0) out.push({ n, wire, v: varint() })
    else if (wire === 1) (out.push({ n, wire, v: b.readBigUInt64LE(i) }), (i += 8))
    else if (wire === 5) (out.push({ n, wire, v: BigInt(b.readUInt32LE(i)) }), (i += 4))
    else if (wire === 2) {
      const len = Number(varint())
      out.push({ n, wire, v: b.subarray(i, i + len) })
      i += len
    } else throw new Error('wire ' + wire)
  }
  return out
}
const sub = (f: Field[], n: number) => f.filter((x) => x.n === n).map((x) => fields(x.v as Buffer))
const str = (f: Field[], n: number) => (f.find((x) => x.n === n)?.v as Buffer | undefined)?.toString('utf8')
const hexOf = (f: Field[], n: number) => (f.find((x) => x.n === n)?.v as Buffer | undefined)?.toString('hex')
const num = (f: Field[], n: number) => f.find((x) => x.n === n)?.v as bigint | undefined
function attrs(list: Field[][]): Record<string, unknown> {
  const o: Record<string, unknown> = {}
  for (const kv of list) {
    const v = sub(kv, 2)[0]
    const s = v.find((x) => x.n === 1)
    const bool = v.find((x) => x.n === 2)
    const int = v.find((x) => x.n === 3)
    const dbl = v.find((x) => x.n === 4)
    o[str(kv, 1)!] = s ? (s.v as Buffer).toString() : bool ? bool.v === 1n : int ? Number(int.v) : dbl ? Buffer.from(new BigUint64Array([dbl.v as bigint]).buffer).readDoubleLE(0) : undefined
  }
  return o
}

test('telemetry is off (undefined) unless an exporter or endpoint is configured, and OTEL_SDK_DISABLED wins', () => {
  assert.equal(telemetryFromEnv(envOf({})), undefined)
  assert.equal(telemetryFromEnv(envOf({ OTEL_TRACES_EXPORTER: 'none', OTEL_METRICS_EXPORTER: 'none', OTEL_EXPORTER_OTLP_ENDPOINT: 'http://x' })), undefined)
  // traces off, metrics on: spans are non-recording, the meter is there
  const m = telemetryFromEnv(envOf({ OTEL_TRACES_EXPORTER: 'none', OTEL_EXPORTER_OTLP_ENDPOINT: 'http://x' }))!
  assert.ok(m.meter)
  assert.equal(m.tracer.start('x').recording, false)
  assert.equal(telemetryFromEnv(envOf({ OTEL_TRACES_EXPORTER: 'console' }), { writeErr: () => {} })!.meter, undefined)
  assert.equal(telemetryFromEnv(envOf({ OTEL_SDK_DISABLED: 'true', OTEL_EXPORTER_OTLP_ENDPOINT: 'http://x' })), undefined)
  assert.ok(telemetryFromEnv(envOf({ OTEL_EXPORTER_OTLP_ENDPOINT: 'http://x' })))
  assert.ok(telemetryFromEnv(envOf({ OTEL_TRACES_EXPORTER: 'console' }), { writeErr: () => {} }))
})

test('OTLP/HTTP JSON export reaches a receiver with resource, scope, parent ids, events and status', async () => {
  const r = await receiver()
  const tel = telemetryFromEnv(
    envOf({
      OTEL_EXPORTER_OTLP_ENDPOINT: r.url + '/',
      OTEL_EXPORTER_OTLP_PROTOCOL: 'http/json',
      OTEL_EXPORTER_OTLP_HEADERS: 'authorization=Bearer%20abc,x-team=tin',
      OTEL_SERVICE_NAME: 'svc',
      OTEL_RESOURCE_ATTRIBUTES: 'deployment.environment.name=test,service.name=ignored',
    }),
  )!
  const root = tel.tracer.start('invoke_agent Helper', { attrs: { 'gen_ai.agent.name': 'Helper', 'gen_ai.operation.name': 'invoke_agent' } })
  const chat = tel.tracer.start('chat claude', { kind: SpanKind.CLIENT, parent: root, attrs: { 'gen_ai.usage.input_tokens': 12, 'gen_ai.request.temperature': 1 } })
  chat.event('gen_ai.retry', { attempt: 1 })
  chat.fail(Object.assign(new Error('overloaded'), { variant: 'Overloaded' }))
  chat.finish()
  root.ok().finish()
  await tel.shutdown()
  await r.close()
  assert.equal(r.got.length, 1)
  const g = r.got[0]
  assert.equal(g.path, '/v1/traces')
  assert.equal(g.type, 'application/json')
  assert.equal(g.headers.authorization, 'Bearer abc')
  assert.equal(g.headers['x-team'], 'tin')
  const body = JSON.parse(g.body.toString())
  const rs = body.resourceSpans[0]
  const res = Object.fromEntries(rs.resource.attributes.map((a: any) => [a.key, a.value.stringValue]))
  assert.equal(res['service.name'], 'svc')
  assert.equal(res['deployment.environment.name'], 'test')
  assert.equal(res['telemetry.sdk.name'], 'tin')
  assert.equal(rs.scopeSpans[0].scope.name, 'tin')
  const spans = rs.scopeSpans[0].spans
  const [c, a] = spans
  assert.equal(c.name, 'chat claude')
  assert.equal(c.kind, 3)
  assert.equal(c.parentSpanId, a.spanId)
  assert.equal(c.traceId, a.traceId)
  assert.match(c.traceId, /^[0-9a-f]{32}$/)
  assert.match(c.spanId, /^[0-9a-f]{16}$/)
  assert.deepEqual(c.status, { code: 2, message: 'overloaded' })
  assert.deepEqual(a.status, { code: 1 })
  const ca = Object.fromEntries(c.attributes.map((x: any) => [x.key, x.value]))
  assert.deepEqual(ca['gen_ai.usage.input_tokens'], { intValue: '12' })
  assert.deepEqual(ca['gen_ai.request.temperature'], { doubleValue: 1 })
  assert.deepEqual(ca['error.type'], { stringValue: 'Overloaded' })
  assert.deepEqual(c.events.map((e: any) => e.name), ['gen_ai.retry', 'exception'])
  assert.ok(BigInt(c.endTimeUnixNano) >= BigInt(c.startTimeUnixNano))
  assert.ok(BigInt(c.startTimeUnixNano) > 1_700_000_000_000_000_000n)
  assert.equal(a.parentSpanId, undefined)
})

test('OTLP/HTTP protobuf (the default protocol) decodes to the same spans by opentelemetry-proto field numbers', async () => {
  const r = await receiver()
  const tel = telemetryFromEnv(envOf({ OTEL_EXPORTER_OTLP_TRACES_ENDPOINT: r.url + '/custom/path', OTEL_SERVICE_NAME: 'pb' }))!
  const root = tel.tracer.start('invoke_agent A', { attrs: { 'gen_ai.agent.name': 'A', ok: true, 'gen_ai.request.top_p': 0.5, 'gen_ai.response.finish_reasons': ['end_turn'] } })
  const child = tel.tracer.start('execute_tool add', { parent: root, attrs: { 'gen_ai.tool.name': 'add' } })
  child.event('tin.approve', { 'tin.approve.decision': 'denied' })
  child.finish()
  root.ok().finish()
  await tel.shutdown()
  await r.close()
  const g = r.got[0]
  assert.equal(g.path, '/custom/path') // a per-signal endpoint is used as-is
  assert.equal(g.type, 'application/x-protobuf')
  const req = fields(g.body)
  const rs = sub(req, 1)[0]
  const resource = attrs(sub(sub(rs, 1)[0], 1))
  assert.equal(resource['service.name'], 'pb')
  const ss = sub(rs, 2)[0]
  assert.equal(str(sub(ss, 1)[0], 1), 'tin')
  const [c, a] = sub(ss, 2)
  assert.equal(str(c, 5), 'execute_tool add')
  assert.equal(str(a, 5), 'invoke_agent A')
  assert.equal(hexOf(c, 1), hexOf(a, 1))
  assert.equal(hexOf(c, 4), hexOf(a, 2))
  assert.equal(hexOf(a, 1)!.length, 32)
  assert.equal(num(a, 6), 1n) // INTERNAL
  assert.ok(num(a, 8)! >= num(a, 7)!)
  const aa = attrs(sub(a, 9))
  assert.equal(aa['gen_ai.agent.name'], 'A')
  assert.equal(aa.ok, true)
  assert.equal(aa['gen_ai.request.top_p'], 0.5)
  const fr = sub(sub(a, 9).find((kv) => str(kv, 1) === 'gen_ai.response.finish_reasons')!, 2)[0]
  assert.equal(str(sub(sub(fr, 5)[0], 1)[0], 1), 'end_turn')
  assert.equal(num(sub(a, 15)[0], 3), 1n) // status OK
  const ev = sub(c, 11)[0]
  assert.equal(str(ev, 2), 'tin.approve')
  assert.equal(attrs(sub(ev, 3))['tin.approve.decision'], 'denied')
  assert.equal(num(a, 16), 257n) // flags: has-is-remote bit + sampled
})

test('a failing collector is reported once and never throws into the program', async () => {
  const r = await receiver(400)
  const errs: string[] = []
  const tel = telemetryFromEnv(envOf({ OTEL_EXPORTER_OTLP_ENDPOINT: r.url, OTEL_BSP_SCHEDULE_DELAY: '1' }), { writeErr: (s) => errs.push(s) })!
  for (let i = 0; i < 3; i++) {
    tel.tracer.start('x' + i).finish()
    await tel.flush()
  }
  await tel.shutdown()
  await r.close()
  assert.equal(r.got.length, 3)
  assert.equal(errs.length, 1)
  assert.match(errs[0], /^tin: telemetry: OTLP export to .* failed: HTTP 400/)
  // an unreachable endpoint (connection refused) also stays quiet after one line
  const errs2: string[] = []
  const t2 = telemetryFromEnv(envOf({ OTEL_EXPORTER_OTLP_ENDPOINT: r.url }), { writeErr: (s) => errs2.push(s) })!
  t2.tracer.start('y').finish()
  await t2.shutdown()
  assert.equal(errs2.length, 1)
})

test('batching: spans export at maxBatch, the rest on flush', async (t) => {
  const r = await receiver()
  // closed even when an assertion fails: an open receiver kept a failed run alive (at 0% CPU) until it was killed
  let closed = false
  t.after(() => (closed ? undefined : r.close()))
  const tel = telemetryFromEnv(envOf({ OTEL_EXPORTER_OTLP_ENDPOINT: r.url, OTEL_EXPORTER_OTLP_PROTOCOL: 'http/json', OTEL_BSP_MAX_EXPORT_BATCH_SIZE: '2', OTEL_BSP_SCHEDULE_DELAY: '60000' }))!
  for (let i = 0; i < 5; i++) tel.tracer.start('s' + i).finish()
  // the two full batches go right away, without waiting for the 60 s schedule: wait until they arrive, not a fixed 50 ms
  // (on a loaded machine they had not arrived yet)
  for (let n = 0; n < 500 && r.got.length < 2; n++) await new Promise((res) => setTimeout(res, 10))
  assert.equal(r.got.length, 2)
  await tel.shutdown()
  await r.close()
  closed = true
  const counts = r.got.map((g) => JSON.parse(g.body.toString()).resourceSpans[0].scopeSpans[0].spans.length)
  assert.deepEqual(counts, [2, 2, 1])
})

test('console exporter writes one line per span with its parent', async () => {
  const lines: string[] = []
  const tel = telemetryFromEnv(envOf({ OTEL_TRACES_EXPORTER: 'console' }), { writeErr: (s) => lines.push(s) })!
  const a = tel.tracer.start('invoke_agent A', { attrs: { 'gen_ai.agent.name': 'A' } })
  tel.tracer.start('chat m', { parent: a }).finish()
  a.finish()
  await tel.shutdown()
  assert.equal(lines.length, 2)
  assert.match(lines[0], new RegExp(`^\\[otel\\] [0-9a-f]{8} [0-9a-f]{16} ← ${a.ctx.spanId} chat m \\d+\\.\\dms\\n$`))
  assert.match(lines[1], /invoke_agent A .*gen_ai\.agent\.name="A"/)
})

test('W3C traceparent parses, formats, and rejects malformed or all-zero values', () => {
  const tp = '00-4bf92f3577b34da6a3ce929d0e0e4736-00f067aa0ba902b7-01'
  const c = parseTraceparent(tp, ' congo=t61rcWkgMzE ')!
  assert.deepEqual(c, { traceId: '4bf92f3577b34da6a3ce929d0e0e4736', spanId: '00f067aa0ba902b7', sampled: true, traceState: 'congo=t61rcWkgMzE', remote: true })
  assert.equal(formatTraceparent(c), tp)
  assert.equal(parseTraceparent(tp.replace(/01$/, '00'))!.sampled, false)
  assert.equal(parseTraceparent('01-4bf92f3577b34da6a3ce929d0e0e4736-00f067aa0ba902b7-01-future')!.traceId, c.traceId) // future versions: read the known prefix
  for (const bad of ['', 'junk', 'ff-4bf92f3577b34da6a3ce929d0e0e4736-00f067aa0ba902b7-01', '00-00000000000000000000000000000000-00f067aa0ba902b7-01', '00-4bf92f3577b34da6a3ce929d0e0e4736-0000000000000000-01', '00-4bf92f3577b34da6a3ce929d0e0e4736-00f067aa0ba902b7-01-extra'])
    assert.equal(parseTraceparent(bad), undefined, bad)
  // a remote parent: the child continues its trace and keeps tracestate
  const mem = new MemoryExporter()
  const p = new SimpleProcessor(mem)
  const t = new Tracer(p, { attrs: {} })
  p.tracer = t
  const s = t.start('GET /x', { kind: SpanKind.SERVER, parent: c })
  assert.equal(s.ctx.traceId, c.traceId)
  assert.equal(s.parentSpanId, c.spanId)
  assert.equal(s.ctx.traceState, 'congo=t61rcWkgMzE')
  assert.match(s.traceparent(), new RegExp(`^00-${c.traceId}-[0-9a-f]{16}-01$`))
})

test('samplers: always_off/ratio drop at the root, parentbased follows the caller, unsampled spans still carry context', async () => {
  const unsampledParent = { traceId: 'a'.repeat(32), spanId: 'b'.repeat(16), sampled: false }
  const sampledParent = { ...unsampledParent, sampled: true }
  assert.equal(samplerFrom('always_off')('f'.repeat(32), sampledParent), false)
  assert.equal(samplerFrom('always_on')('f'.repeat(32), unsampledParent), true)
  assert.equal(samplerFrom('parentbased_always_off')('f'.repeat(32), sampledParent), true)
  assert.equal(samplerFrom('parentbased_always_on')('f'.repeat(32), unsampledParent), false)
  const ratio = samplerFrom('traceidratio', '0.25')
  assert.equal(ratio('0'.repeat(18) + '20000000000000', undefined), true) // 0.125 < 0.25
  assert.equal(ratio('0'.repeat(18) + 'f0000000000000', undefined), false)
  assert.equal(samplerFrom('traceidratio', '0')('0'.repeat(31) + '1', undefined), false)
  const mem = new MemoryExporter()
  const r = await receiver()
  const tel = telemetryFromEnv(envOf({ OTEL_EXPORTER_OTLP_ENDPOINT: r.url, OTEL_TRACES_SAMPLER: 'always_off' }))!
  const s = tel.tracer.start('dropped', { attrs: { a: 1 } })
  s.set('b', 2).event('e')
  s.finish()
  await tel.shutdown()
  await r.close()
  assert.equal(r.got.length, 0)
  assert.equal(s.recording, false)
  assert.deepEqual(s.attrs, {})
  assert.match(s.traceparent(), /-00$/)
  assert.equal(mem.spans.length, 0)
})

test('header and resource lists decode percent-escapes and skip junk', () => {
  assert.deepEqual(parseKeyValues('a=1, b = x%2Cy ,junk,=v,c=%E0'), { a: '1', b: 'x,y', c: '%E0' })
  assert.deepEqual(parseKeyValues(undefined), {})
})

test('the JSON mapping uses hex ids, numeric enums and decimal-string nanos (OTLP/JSON rules)', () => {
  const mem = new MemoryExporter()
  const p = new SimpleProcessor(mem)
  const t = new Tracer(p, { attrs: { 'service.name': 's' } })
  p.tracer = t
  t.start('x', { kind: SpanKind.SERVER, attrs: { n: 3, f: 1.5, arr: ['a', 'b'] } }).finish()
  return p.flush().then(() => {
    const j = otlpJson(mem.spans, t)
    const s = j.resourceSpans[0].scopeSpans[0].spans[0]
    assert.equal(s.kind, 2)
    assert.equal(typeof s.startTimeUnixNano, 'string')
    assert.deepEqual(s.attributes, [
      { key: 'n', value: { intValue: '3' } },
      { key: 'f', value: { doubleValue: 1.5 } },
      { key: 'arr', value: { arrayValue: { values: [{ stringValue: 'a' }, { stringValue: 'b' }] } } },
    ])
  })
})

test('metrics: histogram buckets, counters, cumulative vs delta, and the protobuf form by field number', async () => {
  const { Meter } = await import('../src/otel-metrics.ts')
  const r = await receiver()
  let t = 1_000n
  const mk = (delta: boolean, protocol: 'http/json' | 'http/protobuf') => new Meter({ url: r.url + '/v1/metrics', protocol, delta, now: () => t, resource: { 'service.name': 'm' }, scope: { name: 'tin', version: '0' } })
  const m = mk(false, 'http/json')
  const a = { 'gen_ai.operation.name': 'chat', 'gen_ai.provider.name': 'anthropic' }
  m.record('gen_ai.client.operation.duration', 0.015, a) // bucket 1 (0.01, 0.02]
  m.record('gen_ai.client.operation.duration', 100, a) // overflow bucket
  m.record('gen_ai.client.operation.duration', 0.01, { ...a, 'error.type': 'x' }) // bucket 0 (<= 0.01): its own point
  m.record('gen_ai.client.inference.usage.input_tokens', 120, a)
  m.record('gen_ai.client.inference.usage.input_tokens', 30, a)
  m.record('gen_ai.client.inference.usage.input_tokens', NaN, a) // ignored
  t = 2_000n
  await m.flush()
  t = 3_000n
  await m.flush() // cumulative: the same totals again
  const [j1, j2] = r.got.map((g) => JSON.parse(g.body.toString()).resourceMetrics[0].scopeMetrics[0].metrics)
  const h = j1.find((x: any) => x.name === 'gen_ai.client.operation.duration').histogram
  assert.equal(h.aggregationTemporality, 2)
  assert.equal(h.dataPoints.length, 2)
  const p = h.dataPoints[0]
  assert.equal(p.count, '2')
  assert.equal(p.sum, 100.015)
  assert.equal(p.min, 0.015)
  assert.equal(p.max, 100)
  assert.equal(p.bucketCounts.length, 15)
  assert.equal(p.bucketCounts[1], '1')
  assert.equal(p.bucketCounts[14], '1')
  assert.equal(h.dataPoints[1].bucketCounts[0], '1')
  assert.equal(p.startTimeUnixNano, '1000')
  assert.equal(p.timeUnixNano, '2000')
  const c = j1.find((x: any) => x.name === 'gen_ai.client.inference.usage.input_tokens').sum
  assert.deepEqual([c.isMonotonic, c.aggregationTemporality, c.dataPoints[0].asInt], [true, 2, '150'])
  assert.equal(j2.find((x: any) => x.name === 'gen_ai.client.inference.usage.input_tokens').sum.dataPoints[0].asInt, '150')
  // delta: points reset after each export, start time moves
  r.got.length = 0
  const d = mk(true, 'http/protobuf')
  d.record('gen_ai.invoke_agent.tool_calls', 3, { 'gen_ai.agent.name': 'A' })
  t = 4_000n
  await d.flush()
  await d.flush() // nothing new: no request
  d.record('gen_ai.invoke_agent.tool_calls', 1, { 'gen_ai.agent.name': 'A' })
  t = 5_000n
  await d.shutdown()
  await r.close()
  assert.equal(r.got.length, 2)
  assert.equal(r.got[0].type, 'application/x-protobuf')
  const decode = (b: Buffer) => {
    const metric = sub(sub(sub(fields(b), 1)[0], 2)[0], 2)[0]
    const hist = sub(metric, 9)[0]
    const dp = sub(hist, 1)[0]
    const packed = dp.find((x) => x.n === 6)!.v as Buffer
    const buckets = Array.from({ length: packed.length / 8 }, (_, i) => Number(packed.readBigUInt64LE(8 * i)))
    const bounds = dp.find((x) => x.n === 7)!.v as Buffer
    return { name: str(metric, 1), unit: str(metric, 3), temporality: num(hist, 2), start: num(dp, 2), time: num(dp, 3), count: num(dp, 4), buckets, firstBound: bounds.readDoubleLE(0), attrs: attrs(sub(dp, 9)) }
  }
  const p1 = decode(r.got[0].body)
  const p2 = decode(r.got[1].body)
  assert.deepEqual(p1, { name: 'gen_ai.invoke_agent.tool_calls', unit: '{tool_call}', temporality: 1n, start: 3000n, time: 4000n, count: 1n, buckets: [0, 0, 1, 0, 0, 0, 0, 0, 0], firstBound: 1, attrs: { 'gen_ai.agent.name': 'A' } })
  assert.deepEqual([p2.start, p2.time, p2.count, p2.buckets[0]], [4000n, 5000n, 1n, 1])
})
