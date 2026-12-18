// OpenTelemetry metrics for Tin: counters and explicit-bucket histograms, aggregated in memory and sent as
// OTLP/HTTP (protobuf or JSON) to <endpoint>/v1/metrics every OTEL_METRIC_EXPORT_INTERVAL and at shutdown.
// Browser-safe, no dependencies (shares the protobuf writer and attribute encoders with otel.ts).
//
// Decisions:
// - Instruments are the GenAI conventions' (semantic-conventions-genai main, 2026-11-16) with their bucket
//   boundaries: GENAI below. Both the older pair most backends chart (gen_ai.client.operation.duration,
//   gen_ai.client.token.usage with gen_ai.token.type) and the newer split instruments are reported.
// - Cumulative temporality by default (the OTLP exporter default); OTEL_EXPORTER_OTLP_METRICS_TEMPORALITY_PREFERENCE
//   =delta switches counters and histograms to delta (each export resets the points).
// - A metric point is keyed by its attribute set (sorted JSON); values never include content.

import { Pb, pbAttrs, jsonAttrs, parseKeyValues } from './otel-wire.ts'
import type { Attrs } from './otel-wire.ts'

const SECONDS = [0.01, 0.02, 0.04, 0.08, 0.16, 0.32, 0.64, 1.28, 2.56, 5.12, 10.24, 20.48, 40.96, 81.92]
const AGENT_SECONDS = [0.1, 0.2, 0.4, 0.8, 1.6, 3.2, 6.4, 12.8, 25.6, 51.2, 102.4, 204.8, 409.6, 900, 1800, 3600, 7200, 14400, 43200, 86400]
const TOKENS = [1, 4, 16, 64, 256, 1024, 4096, 16384, 65536, 262144, 1048576, 4194304, 16777216, 67108864]
const CALLS = [1, 2, 4, 8, 16, 32, 64, 128]

// robot runs (src/robot-prelude.ts __rt_*): the run loop counts ticks into these bounds (ms there, s here)
export const ROBOT_SECONDS = [0.00005, 0.0001, 0.00025, 0.0005, 0.001, 0.0025, 0.005, 0.01, 0.025, 0.05, 0.1, 0.25, 1]

/** The instruments Tin reports: name → kind, unit, description, buckets. */
export const GENAI = {
  'gen_ai.client.operation.duration': { kind: 'histogram', unit: 's', description: 'GenAI operation duration.', bounds: SECONDS },
  'gen_ai.client.token.usage': { kind: 'histogram', unit: '{token}', description: 'Number of input and output tokens used.', bounds: TOKENS },
  'gen_ai.client.inference.usage.input_tokens': { kind: 'counter', unit: '{token}', description: 'Input tokens used, including cached tokens.' },
  'gen_ai.client.inference.usage.output_tokens': { kind: 'counter', unit: '{token}', description: 'Output tokens used, including reasoning tokens.' },
  'gen_ai.client.inference.usage.cache_read.input_tokens': { kind: 'counter', unit: '{token}', description: 'Input tokens read from the prompt cache.' },
  'gen_ai.client.inference.usage.cache_write.input_tokens': { kind: 'counter', unit: '{token}', description: 'Input tokens written to the prompt cache.' },
  'gen_ai.client.inference.usage.reasoning.output_tokens': { kind: 'counter', unit: '{token}', description: 'Output tokens spent on reasoning.' },
  'gen_ai.invoke_agent.duration': { kind: 'histogram', unit: 's', description: 'End-to-end duration of one agent invocation.', bounds: AGENT_SECONDS },
  'gen_ai.invoke_agent.inference_calls': { kind: 'histogram', unit: '{inference_call}', description: 'Model calls made during one agent invocation.', bounds: CALLS },
  'gen_ai.invoke_agent.tool_calls': { kind: 'histogram', unit: '{tool_call}', description: 'Tool calls made during one agent invocation.', bounds: CALLS },
  'gen_ai.execute_tool.duration': { kind: 'histogram', unit: 's', description: 'The duration of a single tool execution.', bounds: SECONDS },
  'tin.robot.tick.duration': { kind: 'histogram', unit: 's', description: 'Work in one robot tick: observe, policy, safety gate, world step (pacing waits excluded).', bounds: ROBOT_SECONDS },
  'tin.robot.policy.duration': { kind: 'histogram', unit: 's', description: 'One policy inference (the policy function, onnx graph or remote call).', bounds: ROBOT_SECONDS },
  'tin.robot.ticks': { kind: 'counter', unit: '{tick}', description: 'Robot ticks run.' },
  'tin.robot.misses': { kind: 'counter', unit: '{tick}', description: 'Paced ticks whose write landed past its deadline.' },
  'tin.robot.clips': { kind: 'counter', unit: '{target}', description: 'Joint targets the safety gate clipped to a range or safe bound.' },
  'tin.robot.faults': { kind: 'counter', unit: '{run}', description: 'Runs ended by the safety gate, a validator, the watchdog or a late tick (error.type).' },
  'tin.robot.runs': { kind: 'counter', unit: '{run}', description: 'Robot runs, by what ended them (tin.robot.stopped_by).' },
} as const
export type MetricName = keyof typeof GENAI

interface Point {
  attrs: Attrs
  start: bigint
  sum: number
  count: number
  min: number
  max: number
  buckets: number[]
}

interface Instrument {
  name: string
  kind: 'counter' | 'histogram'
  unit: string
  description: string
  bounds: readonly number[]
  points: Map<string, Point>
}

const keyOf = (a: Attrs) =>
  JSON.stringify(
    Object.keys(a)
      .filter((k) => a[k] !== undefined)
      .sort()
      .map((k) => [k, a[k]]),
  )

export interface MetricsOptions {
  url: string
  headers?: Record<string, string>
  protocol?: 'http/protobuf' | 'http/json'
  timeoutMs?: number
  intervalMs?: number
  delta?: boolean
  fetch?: typeof fetch
  now: () => bigint
  resource: Attrs
  scope: { name: string; version: string }
  onError?: (m: string) => void
}

export class Meter {
  readonly instruments = new Map<string, Instrument>()
  private readonly o: MetricsOptions
  private timer: any
  private start: bigint
  private failures = 0
  private inflight = new Set<Promise<void>>()

  constructor(o: MetricsOptions) {
    this.o = o
    this.start = o.now()
    if (o.intervalMs && o.intervalMs > 0) {
      this.timer = setInterval(() => void this.flush(), o.intervalMs)
      this.timer?.unref?.()
    }
  }

  private inst(name: MetricName): Instrument {
    let i = this.instruments.get(name)
    if (!i) {
      const d = GENAI[name] as { kind: 'counter' | 'histogram'; unit: string; description: string; bounds?: readonly number[] }
      i = { name, kind: d.kind, unit: d.unit, description: d.description, bounds: d.bounds ?? [], points: new Map() }
      this.instruments.set(name, i)
    }
    return i
  }

  /** Adds to a counter or records into a histogram (by the instrument's kind). */
  record(name: MetricName, value: number, attrs: Attrs): void {
    if (!(value >= 0) || !isFinite(value)) return
    const i = this.inst(name)
    const k = keyOf(attrs)
    let p = i.points.get(k)
    if (!p) {
      p = { attrs: { ...attrs }, start: this.start, sum: 0, count: 0, min: Infinity, max: -Infinity, buckets: new Array(i.bounds.length + 1).fill(0) }
      i.points.set(k, p)
    }
    p.sum += value
    p.count++
    if (value < p.min) p.min = value
    if (value > p.max) p.max = value
    if (i.kind === 'histogram') {
      let b = 0
      while (b < i.bounds.length && value > i.bounds[b]) b++
      p.buckets[b]++
    }
  }

  /** Adds a histogram aggregated elsewhere (the robot run loop): bucket counts over the instrument's own bounds. */
  merge(name: MetricName, attrs: Attrs, buckets: number[], sum: number, min: number, max: number): void {
    const i = this.inst(name)
    const count = buckets.reduce((a, b) => a + b, 0)
    if (i.kind !== 'histogram' || buckets.length !== i.bounds.length + 1 || !count) return
    const k = keyOf(attrs)
    let p = i.points.get(k)
    if (!p) {
      p = { attrs: { ...attrs }, start: this.start, sum: 0, count: 0, min: Infinity, max: -Infinity, buckets: new Array(i.bounds.length + 1).fill(0) }
      i.points.set(k, p)
    }
    p.sum += sum
    p.count += count
    if (min < p.min) p.min = min
    if (max > p.max) p.max = max
    buckets.forEach((b, j) => (p!.buckets[j] += b))
  }

  /** ExportMetricsServiceRequest in the OTLP/JSON mapping. */
  json(time = this.o.now()): any {
    const temporality = this.o.delta ? 1 : 2
    return {
      resourceMetrics: [
        {
          resource: { attributes: jsonAttrs(this.o.resource) },
          scopeMetrics: [
            {
              scope: this.o.scope,
              metrics: [...this.instruments.values()]
                .filter((i) => i.points.size)
                .map((i) => {
                  const base = { name: i.name, description: i.description, unit: i.unit }
                  const pts = [...i.points.values()]
                  if (i.kind === 'counter')
                    return {
                      ...base,
                      sum: {
                        aggregationTemporality: temporality,
                        isMonotonic: true,
                        dataPoints: pts.map((p) => ({ attributes: jsonAttrs(p.attrs), startTimeUnixNano: String(p.start), timeUnixNano: String(time), asInt: String(Math.round(p.sum)) })),
                      },
                    }
                  return {
                    ...base,
                    histogram: {
                      aggregationTemporality: temporality,
                      dataPoints: pts.map((p) => ({
                        attributes: jsonAttrs(p.attrs),
                        startTimeUnixNano: String(p.start),
                        timeUnixNano: String(time),
                        count: String(p.count),
                        sum: p.sum,
                        bucketCounts: p.buckets.map(String),
                        explicitBounds: [...i.bounds],
                        min: p.min,
                        max: p.max,
                      })),
                    },
                  }
                }),
            },
          ],
        },
      ],
    }
  }

  /** ExportMetricsServiceRequest as protobuf (opentelemetry/proto/collector/metrics/v1). */
  proto(time = this.o.now()): Uint8Array {
    const temporality = this.o.delta ? 1 : 2
    const w = new Pb()
    w.msg(1, (rm) => {
      rm.msg(1, (r) => pbAttrs(r, 1, this.o.resource))
      rm.msg(2, (sm) => {
        sm.msg(1, (sc) => {
          sc.str(1, this.o.scope.name)
          sc.str(2, this.o.scope.version)
        })
        for (const i of this.instruments.values()) {
          if (!i.points.size) continue
          sm.msg(2, (m) => {
            m.str(1, i.name)
            m.str(2, i.description)
            m.str(3, i.unit)
            if (i.kind === 'counter')
              m.msg(7, (sum) => {
                for (const p of i.points.values())
                  sum.msg(1, (dp) => {
                    dp.fixed64(2, p.start)
                    dp.fixed64(3, time)
                    dp.sfixed64(6, BigInt(Math.round(p.sum)))
                    pbAttrs(dp, 7, p.attrs)
                  })
                sum.uint(2, temporality)
                sum.uint(3, 1)
              })
            else
              m.msg(9, (h) => {
                for (const p of i.points.values())
                  h.msg(1, (dp) => {
                    dp.fixed64(2, p.start)
                    dp.fixed64(3, time)
                    dp.fixed64(4, BigInt(p.count))
                    dp.double(5, p.sum)
                    dp.packedFixed64(6, p.buckets)
                    dp.packedDouble(7, [...i.bounds])
                    pbAttrs(dp, 9, p.attrs)
                    dp.double(11, p.min)
                    dp.double(12, p.max)
                  })
                h.uint(2, temporality)
              })
          })
        }
      })
    })
    return w.bytes()
  }

  /** Sends the current points (if any); with delta temporality, starts new ones. Never throws. */
  flush(): Promise<void> {
    if (![...this.instruments.values()].some((i) => i.points.size)) return Promise.all([...this.inflight]).then(() => {})
    const now = this.o.now()
    const proto = (this.o.protocol ?? 'http/protobuf') === 'http/protobuf'
    const body = proto ? this.proto(now) : JSON.stringify(this.json(now))
    if (this.o.delta) {
      for (const i of this.instruments.values()) i.points.clear()
      this.start = now
    }
    const f = this.o.fetch ?? globalThis.fetch
    const ctl = typeof AbortController === 'function' ? new AbortController() : undefined
    const timer: any = ctl ? setTimeout(() => ctl.abort(), this.o.timeoutMs ?? 10000) : undefined
    const p = f(this.o.url, { method: 'POST', headers: { 'content-type': proto ? 'application/x-protobuf' : 'application/json', ...this.o.headers }, body: body as any, signal: ctl?.signal })
      .then(async (res) => {
        await res.arrayBuffer().catch(() => {})
        if (!res.ok) this.fail(`OTLP metrics export to ${this.o.url} failed: HTTP ${res.status}`)
      })
      .catch((e) => this.fail(`OTLP metrics export to ${this.o.url} failed: ${e?.name === 'AbortError' ? 'timed out' : e?.message ?? e}`))
      .finally(() => clearTimeout(timer))
    this.inflight.add(p)
    p.finally(() => this.inflight.delete(p))
    return Promise.all([...this.inflight]).then(() => {})
  }

  async shutdown(): Promise<void> {
    if (this.timer) clearInterval(this.timer)
    this.timer = undefined
    await this.flush()
  }

  private fail(m: string) {
    if (this.failures++ === 0) this.o.onError?.(m)
  }
}

/** A Meter from OTEL_* (OTEL_METRICS_EXPORTER, the OTLP endpoint vars), or undefined when metrics are off. */
export function meterFromEnv(
  env: (name: string) => string | undefined,
  base: { now: () => bigint; resource: Attrs; scope: { name: string; version: string }; fetch?: typeof fetch; onError?: (m: string) => void; tracesOn: boolean },
): Meter | undefined {
  const names = (env('OTEL_METRICS_EXPORTER') ?? '').split(',').map((s) => s.trim().toLowerCase()).filter(Boolean)
  const url0 = env('OTEL_EXPORTER_OTLP_METRICS_ENDPOINT')
  const endpoint = env('OTEL_EXPORTER_OTLP_ENDPOINT')
  // default: metrics go wherever an OTLP endpoint is configured (the SDK default exporter is otlp)
  const on = names.length ? names.includes('otlp') : !!(url0 || endpoint)
  if (!on) return undefined
  const url = url0 || `${(endpoint || 'http://localhost:4318').replace(/\/+$/, '')}/v1/metrics`
  const proto = (env('OTEL_EXPORTER_OTLP_METRICS_PROTOCOL') || env('OTEL_EXPORTER_OTLP_PROTOCOL') || 'http/protobuf').trim()
  const timeout = Number(env('OTEL_EXPORTER_OTLP_METRICS_TIMEOUT') || env('OTEL_EXPORTER_OTLP_TIMEOUT') || 10000)
  const interval = Number(env('OTEL_METRIC_EXPORT_INTERVAL') || 60000)
  return new Meter({
    url,
    headers: { ...parseKeyValues(env('OTEL_EXPORTER_OTLP_HEADERS')), ...parseKeyValues(env('OTEL_EXPORTER_OTLP_METRICS_HEADERS')) },
    protocol: proto === 'http/json' ? 'http/json' : 'http/protobuf',
    timeoutMs: isFinite(timeout) && timeout > 0 ? timeout : 10000,
    intervalMs: isFinite(interval) && interval > 0 ? interval : 60000,
    delta: /^delta$/i.test((env('OTEL_EXPORTER_OTLP_METRICS_TEMPORALITY_PREFERENCE') ?? '').trim()),
    fetch: base.fetch,
    now: base.now,
    resource: base.resource,
    scope: base.scope,
    onError: base.onError,
  })
}
