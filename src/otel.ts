// OpenTelemetry for Tin, with no dependencies: spans, a tracer, samplers, W3C trace context, a batching
// span processor and OTLP/HTTP exporters (JSON and protobuf) plus a console exporter, configured by the
// standard OTEL_* environment variables. Browser-safe: imports nothing from Node; it needs only fetch,
// crypto.getRandomValues and performance.now (all on Node >= 20, browsers, Workers).
//
// Decisions:
// - Zero cost when off. `telemetryFromEnv` returns undefined unless an exporter is configured (an OTLP
//   endpoint, or OTEL_TRACES_EXPORTER=otlp|console), and OTEL_SDK_DISABLED=true always wins. Runtime hooks
//   are `tel?.…`, so a program without telemetry creates no ids, reads no clocks and allocates nothing.
// - Names follow the OpenTelemetry GenAI semantic conventions (semantic-conventions-genai, main, fetched
//   2026-11-16; core semconv v1.45.0); attribute names are passed by the caller, this file knows none.
// - OTLP/HTTP per opentelemetry-proto: POST <endpoint>/v1/traces, `application/x-protobuf` (the spec's
//   default protocol, http/protobuf) or `application/json` (http/json: hex ids, enums as numbers, 64-bit
//   ints as decimal strings). The protobuf writer is hand-written (varints, length-delimited, fixed64).
// - Export never throws into the program: failures are counted and reported once through `onError`.
// - Unsampled spans are real objects with `recording = false` so context (traceparent) still propagates.

import { meterFromEnv } from './otel-metrics.ts'
import type { Meter } from './otel-metrics.ts'

import { Pb, pbAttrs, jsonAttrs, parseKeyValues } from './otel-wire.ts'
import type { AttrValue, Attrs } from './otel-wire.ts'
export { Pb, pbAttrs, jsonAttrs, parseKeyValues }
export type { AttrValue, Attrs }

/** SpanKind as in the OTLP enum. */
export const SpanKind = { INTERNAL: 1, SERVER: 2, CLIENT: 3, PRODUCER: 4, CONSUMER: 5 } as const
export type SpanKindValue = (typeof SpanKind)[keyof typeof SpanKind]

export interface SpanContext {
  traceId: string // 32 hex
  spanId: string // 16 hex
  sampled: boolean
  traceState?: string
  remote?: boolean
}

export interface SpanEvent {
  name: string
  time: bigint
  attrs: Attrs
}

export interface ReadableSpan {
  name: string
  kind: SpanKindValue
  ctx: SpanContext
  parentSpanId?: string
  start: bigint
  end: bigint
  attrs: Attrs
  events: SpanEvent[]
  status: { code: 0 | 1 | 2; message?: string }
}

export class Span {
  readonly ctx: SpanContext
  readonly recording: boolean
  name: string
  readonly kind: SpanKindValue
  readonly parentSpanId?: string
  readonly start: bigint
  end?: bigint
  attrs: Attrs
  events: SpanEvent[] = []
  status: ReadableSpan['status'] = { code: 0 }
  private readonly tracer: Tracer

  constructor(tracer: Tracer, name: string, kind: SpanKindValue, ctx: SpanContext, parentSpanId: string | undefined, attrs: Attrs) {
    this.tracer = tracer
    this.name = name
    this.kind = kind
    this.ctx = ctx
    this.recording = ctx.sampled
    this.parentSpanId = parentSpanId
    this.start = tracer.now()
    this.attrs = attrs
  }

  set(key: string, value: AttrValue | undefined): this {
    if (this.recording && value !== undefined && this.end === undefined) this.attrs[key] = value
    return this
  }

  setAll(attrs: Attrs | undefined): this {
    if (attrs) for (const k in attrs) this.set(k, attrs[k])
    return this
  }

  event(name: string, attrs: Attrs = {}): this {
    if (this.recording && this.end === undefined) this.events.push({ name, time: this.tracer.now(), attrs })
    return this
  }

  /** Marks the span failed: status ERROR, `error.type`, and an `exception` event (semconv exceptions). */
  fail(e: unknown, type?: string): this {
    if (!this.recording) return this
    const err = e as any
    const message = err?.message ?? String(e)
    this.status = { code: 2, message }
    this.set('error.type', type ?? err?.variant ?? err?.name ?? 'Error')
    this.event('exception', { 'exception.type': err?.variant ?? err?.name ?? 'Error', 'exception.message': message })
    return this
  }

  ok(): this {
    if (this.status.code === 0) this.status = { code: 1 }
    return this
  }

  /** The W3C traceparent header for this span (sent on outgoing requests). */
  traceparent(): string {
    return formatTraceparent(this.ctx)
  }

  finish(): void {
    if (this.end !== undefined) return
    this.end = this.tracer.now()
    if (!this.recording) return
    this.tracer.redactor.span(this)
    this.tracer.processor.onEnd(this as ReadableSpan)
  }
}

// ── ids, clock, samplers ────────────────────────────────────────────────

const hex = (n: number): string => {
  const b = new Uint8Array(n)
  crypto.getRandomValues(b)
  let s = ''
  for (const x of b) s += x.toString(16).padStart(2, '0')
  return /^0+$/.test(s) ? hex(n) : s
}
export const newTraceId = () => hex(16)
export const newSpanId = () => hex(8)

export type Sampler = (traceId: string, parent: SpanContext | undefined) => boolean

/** OTEL_TRACES_SAMPLER (+ _ARG) → a sampler; unknown names fall back to the default parentbased_always_on. */
export function samplerFrom(name = 'parentbased_always_on', arg?: string): Sampler {
  const ratio = Math.max(0, Math.min(1, arg !== undefined && arg !== '' && !isNaN(Number(arg)) ? Number(arg) : 1))
  // traceidratio: the decision depends only on the trace id (lower 56 bits vs ratio), so every service agrees
  const byRatio = (traceId: string) => ratio >= 1 || (ratio > 0 && parseInt(traceId.slice(18), 16) / 2 ** 56 < ratio)
  const root: Record<string, (t: string) => boolean> = {
    always_on: () => true,
    always_off: () => false,
    traceidratio: byRatio,
  }
  const base = name.replace(/^parentbased_/, '')
  const pick = root[base] ?? root.always_on
  if (!name.startsWith('parentbased_') && root[name]) return (t) => pick(t)
  return (t, parent) => (parent ? parent.sampled : pick(t))
}

// ── W3C trace context ───────────────────────────────────────────────────

const TP = /^([0-9a-f]{2})-([0-9a-f]{32})-([0-9a-f]{16})-([0-9a-f]{2})(-.*)?$/

/** Parses a `traceparent` header; undefined for anything malformed (version ff, all-zero ids…). */
export function parseTraceparent(header: string | null | undefined, traceState?: string | null): SpanContext | undefined {
  const m = header ? TP.exec(header.trim().toLowerCase()) : null
  if (!m || m[1] === 'ff' || (m[1] === '00' && m[5])) return undefined
  if (/^0+$/.test(m[2]) || /^0+$/.test(m[3])) return undefined
  return { traceId: m[2], spanId: m[3], sampled: (parseInt(m[4], 16) & 1) === 1, traceState: traceState?.trim() || undefined, remote: true }
}

export function formatTraceparent(ctx: SpanContext): string {
  return `00-${ctx.traceId}-${ctx.spanId}-${ctx.sampled ? '01' : '00'}`
}

// ── secrets never leave ─────────────────────────────────────────────────

/** Environment variable names whose values are secrets (keys, tokens, passwords, OTLP headers). */
export const SECRET_NAME = /(KEY|TOKEN|SECRET|PASSWORD|PASSWD|CREDENTIAL|AUTH|COOKIE|SESSION|PRIVATE|SIGNATURE)|^OTEL_EXPORTER_OTLP_(\w+_)?HEADERS$/i

/**
 * Replaces every known secret value in a span's strings (attributes, events, status) with "[redacted]"
 * before it is exported. Secrets are the host's (secret-named env values it passes) plus every
 * secret-named variable the program reads with env(). Values under 6 characters are not treated as
 * secrets (they would redact ordinary words).
 */
export class Redactor {
  private secrets: string[] = []
  add(value: string | undefined): void {
    if (!value || value.length < 6 || this.secrets.includes(value)) return
    this.secrets.push(value)
    // longest first, so a secret containing another is replaced whole
    this.secrets.sort((a, b) => b.length - a.length)
    // OTLP header values: "Bearer abc" — the token alone is a secret too
    for (const part of value.split(/[\s,=]+/)) if (part.length >= 12 && part !== value) this.add(part)
  }
  addFromEnv(entries: Iterable<[string, string | undefined]>): void {
    for (const [k, v] of entries) if (SECRET_NAME.test(k)) this.add(v)
  }
  text(s: string): string {
    for (const x of this.secrets) if (s.includes(x)) s = s.split(x).join('[redacted]')
    return s
  }
  private attrs(a: Attrs) {
    for (const k in a) {
      const v = a[k]
      if (typeof v === 'string') a[k] = this.text(v)
      else if (Array.isArray(v) && typeof v[0] === 'string') a[k] = (v as string[]).map((x) => this.text(x))
    }
  }
  span(s: Span): void {
    if (!this.secrets.length) return
    this.attrs(s.attrs)
    for (const e of s.events) this.attrs(e.attrs)
    if (s.status.message) s.status = { ...s.status, message: this.text(s.status.message) }
  }
}

// ── tracer ──────────────────────────────────────────────────────────────

export interface Resource {
  attrs: Attrs
}

export interface StartOptions {
  kind?: SpanKindValue
  /** The parent span, or a remote context (an incoming traceparent). None = a new trace. */
  parent?: Span | SpanContext
  attrs?: Attrs
  /** Overrides the sampler for this span (a root's own decision, e.g. an agent's telemetry.sample). */
  sampled?: boolean
}

export class Tracer {
  readonly processor: SpanProcessor
  readonly sampler: Sampler
  readonly resource: Resource
  readonly scope = { name: 'tin', version: '0.1.0' }
  readonly redactor = new Redactor()
  private readonly origin: bigint
  private readonly t0: number

  constructor(processor: SpanProcessor, resource: Resource, sampler: Sampler = samplerFrom()) {
    this.processor = processor
    this.resource = resource
    this.sampler = sampler
    const perf = (globalThis as any).performance
    this.t0 = perf?.now?.() ?? 0
    this.origin = BigInt(Math.round(((perf?.timeOrigin ?? Date.now() - this.t0) + this.t0) * 1e3)) * 1000n
  }

  /** Nanoseconds since the epoch, monotonic within this tracer (microsecond resolution). */
  now(): bigint {
    const perf = (globalThis as any).performance
    const dt = (perf?.now?.() ?? Date.now()) - this.t0
    return this.origin + BigInt(Math.round(dt * 1e3)) * 1000n
  }

  start(name: string, o: StartOptions = {}): Span {
    const p = o.parent ? (o.parent instanceof Span ? o.parent.ctx : o.parent) : undefined
    const traceId = p?.traceId ?? newTraceId()
    const sampled = o.sampled ?? this.sampler(traceId, p)
    const ctx: SpanContext = { traceId, spanId: newSpanId(), sampled, traceState: p?.traceState }
    return new Span(this, name, o.kind ?? SpanKind.INTERNAL, ctx, p?.spanId, sampled ? { ...o.attrs } : {})
  }

  flush(): Promise<void> {
    return this.processor.flush()
  }

  shutdown(): Promise<void> {
    return this.processor.shutdown()
  }
}

// ── processors and exporters ────────────────────────────────────────────

export interface SpanExporter {
  export(spans: ReadableSpan[], tracer: Tracer): Promise<void>
}

export interface SpanProcessor {
  onEnd(span: ReadableSpan): void
  flush(): Promise<void>
  shutdown(): Promise<void>
  /** Set by the tracer's owner: lets the processor hand the tracer to exporters. */
  tracer?: Tracer
}

export interface BatchOptions {
  scheduleDelayMs?: number
  maxBatch?: number
  maxQueue?: number
}

/** The SDK's BatchSpanProcessor: queue, export every scheduleDelay or at maxBatch, drop past maxQueue. */
export class BatchProcessor implements SpanProcessor {
  tracer?: Tracer
  dropped = 0
  private queue: ReadableSpan[] = []
  private timer: any
  private inflight = new Set<Promise<void>>()
  private readonly exporter: SpanExporter
  private readonly delay: number
  private readonly maxBatch: number
  private readonly maxQueue: number
  private closed = false

  constructor(exporter: SpanExporter, o: BatchOptions = {}) {
    this.exporter = exporter
    this.delay = o.scheduleDelayMs ?? 5000
    this.maxBatch = o.maxBatch ?? 512
    this.maxQueue = o.maxQueue ?? 2048
  }

  onEnd(span: ReadableSpan): void {
    if (this.closed) return
    if (this.queue.length >= this.maxQueue) {
      this.dropped++
      return
    }
    this.queue.push(span)
    if (this.queue.length >= this.maxBatch) this.send()
    else if (!this.timer) {
      this.timer = setTimeout(() => this.send(), this.delay)
      // a pending export must not keep `tin run` alive: exit flushes explicitly
      this.timer?.unref?.()
    }
  }

  private send(): void {
    if (this.timer) clearTimeout(this.timer)
    this.timer = undefined
    while (this.queue.length) {
      const batch = this.queue.splice(0, this.maxBatch)
      const p = this.exporter.export(batch, this.tracer!).catch(() => {})
      this.inflight.add(p)
      p.finally(() => this.inflight.delete(p))
    }
  }

  async flush(): Promise<void> {
    this.send()
    await Promise.all([...this.inflight])
  }

  async shutdown(): Promise<void> {
    await this.flush()
    this.closed = true
  }
}

/** Exports each span as it ends (tests, the console exporter, short-lived server requests). */
export class SimpleProcessor implements SpanProcessor {
  tracer?: Tracer
  private inflight = new Set<Promise<void>>()
  private readonly exporter: SpanExporter
  constructor(exporter: SpanExporter) {
    this.exporter = exporter
  }
  onEnd(span: ReadableSpan): void {
    const p = this.exporter.export([span], this.tracer!).catch(() => {})
    this.inflight.add(p)
    p.finally(() => this.inflight.delete(p))
  }
  async flush(): Promise<void> {
    await Promise.all([...this.inflight])
  }
  shutdown(): Promise<void> {
    return this.flush()
  }
}

// ── OTLP encodings ──────────────────────────────────────────────────────

/** ExportTraceServiceRequest in the OTLP/JSON mapping. */
export function otlpJson(spans: ReadableSpan[], tracer: Pick<Tracer, 'resource' | 'scope'>): any {
  return {
    resourceSpans: [
      {
        resource: { attributes: jsonAttrs(tracer.resource.attrs) },
        scopeSpans: [
          {
            scope: { name: tracer.scope.name, version: tracer.scope.version },
            spans: spans.map((s) => ({
              traceId: s.ctx.traceId,
              spanId: s.ctx.spanId,
              ...(s.ctx.traceState ? { traceState: s.ctx.traceState } : {}),
              ...(s.parentSpanId ? { parentSpanId: s.parentSpanId } : {}),
              flags: 256 | (s.ctx.sampled ? 1 : 0),
              name: s.name,
              kind: s.kind,
              startTimeUnixNano: String(s.start),
              endTimeUnixNano: String(s.end),
              attributes: jsonAttrs(s.attrs),
              events: s.events.map((e) => ({ timeUnixNano: String(e.time), name: e.name, attributes: jsonAttrs(e.attrs) })),
              status: s.status.message ? { code: s.status.code, message: s.status.message } : { code: s.status.code },
            })),
          },
        ],
      },
    ],
  }
}

/** ExportTraceServiceRequest as protobuf bytes (opentelemetry/proto/collector/trace/v1). */
export function otlpProto(spans: ReadableSpan[], tracer: Pick<Tracer, 'resource' | 'scope'>): Uint8Array {
  const w = new Pb()
  w.msg(1, (rs) => {
    rs.msg(1, (r) => pbAttrs(r, 1, tracer.resource.attrs))
    rs.msg(2, (ss) => {
      ss.msg(1, (sc) => {
        sc.str(1, tracer.scope.name)
        sc.str(2, tracer.scope.version)
      })
      for (const s of spans) {
        ss.msg(2, (sp) => {
          sp.hexBytes(1, s.ctx.traceId)
          sp.hexBytes(2, s.ctx.spanId)
          if (s.ctx.traceState) sp.str(3, s.ctx.traceState)
          if (s.parentSpanId) sp.hexBytes(4, s.parentSpanId)
          sp.str(5, s.name)
          sp.uint(6, s.kind)
          sp.fixed64(7, s.start)
          sp.fixed64(8, s.end)
          pbAttrs(sp, 9, s.attrs)
          for (const e of s.events) {
            sp.msg(11, (ev) => {
              ev.fixed64(1, e.time)
              ev.str(2, e.name)
              pbAttrs(ev, 3, e.attrs)
            })
          }
          sp.msg(15, (st) => {
            if (s.status.message) st.str(2, s.status.message)
            if (s.status.code) st.uint(3, s.status.code)
          })
          sp.fixed32(16, 256 | (s.ctx.sampled ? 1 : 0))
        })
      }
    })
  })
  return w.bytes()
}

export interface OtlpOptions {
  /** Full traces URL (…/v1/traces). */
  url: string
  headers?: Record<string, string>
  protocol?: 'http/protobuf' | 'http/json'
  timeoutMs?: number
  fetch?: typeof fetch
  onError?: (message: string) => void
}

/** OTLP/HTTP span exporter. Retries once on 429/502/503/504 (honouring Retry-After up to 2 s). */
export class OtlpHttpExporter implements SpanExporter {
  readonly o: OtlpOptions
  failures = 0
  constructor(o: OtlpOptions) {
    this.o = o
  }
  async export(spans: ReadableSpan[], tracer: Tracer): Promise<void> {
    if (!spans.length) return
    const proto = (this.o.protocol ?? 'http/protobuf') === 'http/protobuf'
    const body = proto ? otlpProto(spans, tracer) : JSON.stringify(otlpJson(spans, tracer))
    const f = this.o.fetch ?? globalThis.fetch
    for (let attempt = 0; attempt < 2; attempt++) {
      const ctl = typeof AbortController === 'function' ? new AbortController() : undefined
      const timer = ctl ? setTimeout(() => ctl.abort(), this.o.timeoutMs ?? 10000) : undefined
      try {
        const res = await f(this.o.url, {
          method: 'POST',
          headers: { 'content-type': proto ? 'application/x-protobuf' : 'application/json', ...this.o.headers },
          body: body as any,
          signal: ctl?.signal,
        })
        if (res.ok) {
          await res.arrayBuffer().catch(() => {})
          return
        }
        const retry = [429, 502, 503, 504].includes(res.status) && attempt === 0
        if (!retry) return this.fail(`OTLP export to ${this.o.url} failed: HTTP ${res.status}`)
        const ra = Number(res.headers.get('retry-after'))
        await new Promise((r) => setTimeout(r, Math.min(2000, isFinite(ra) && ra > 0 ? ra * 1000 : 200)))
      } catch (e: any) {
        if (attempt === 1) return this.fail(`OTLP export to ${this.o.url} failed: ${e?.name === 'AbortError' ? 'timed out' : e?.message ?? e}`)
      } finally {
        if (timer) clearTimeout(timer)
      }
    }
  }
  private fail(message: string) {
    // report the first failure only: telemetry must never flood the program's own output
    if (this.failures++ === 0) this.o.onError?.(message)
  }
}

/** OTEL_TRACES_EXPORTER=console: one compact line per span, indented under its parent when both are in the batch. */
export class ConsoleExporter implements SpanExporter {
  private readonly write: (line: string) => void
  constructor(write: (line: string) => void) {
    this.write = write
  }
  async export(spans: ReadableSpan[]): Promise<void> {
    for (const s of spans) {
      const ms = Number(s.end - s.start) / 1e6
      const attrs = Object.entries(s.attrs)
        .filter(([, v]) => v !== undefined)
        .map(([k, v]) => `${k}=${typeof v === 'string' ? JSON.stringify(v) : Array.isArray(v) ? JSON.stringify(v) : v}`)
        .join(' ')
      const status = s.status.code === 2 ? ` ERROR ${JSON.stringify(s.status.message ?? '')}` : ''
      this.write(`[otel] ${s.ctx.traceId.slice(0, 8)} ${s.ctx.spanId}${s.parentSpanId ? ` ← ${s.parentSpanId}` : ''} ${s.name} ${ms.toFixed(1)}ms${status}${attrs ? ' ' + attrs : ''}\n`)
    }
  }
}

/** Collects spans in memory (tests). */
export class MemoryExporter implements SpanExporter {
  spans: ReadableSpan[] = []
  async export(spans: ReadableSpan[]): Promise<void> {
    this.spans.push(...spans)
  }
}

// ── configuration from OTEL_* ───────────────────────────────────────────


export interface Telemetry {
  tracer: Tracer
  /** GenAI metrics (otel-metrics.ts); undefined when OTEL_METRICS_EXPORTER is none or no endpoint is set. */
  meter?: Meter
  /** OTEL_INSTRUMENTATION_GENAI_CAPTURE_MESSAGE_CONTENT=true: prompts, replies and tool arguments go on spans. */
  captureContent: boolean
  flush(): Promise<void>
  /** Flush and stop; bounded so a dead collector cannot hold the program's exit. */
  shutdown(timeoutMs?: number): Promise<void>
}

export interface TelemetryHost {
  fetch?: typeof fetch
  /** Where the console exporter writes (stderr on the CLI). */
  writeErr?: (s: string) => void
  /** Defaults for service.name etc. */
  service?: string
  sdk?: { language: string; version: string }
  /** Export each span as it ends instead of batching (servers that freeze between requests). */
  simple?: boolean
  /** Environment entries to scan for secret values (names matching SECRET_NAME); the CLI passes process.env. */
  secrets?: Iterable<[string, string | undefined]>
}

const truthy = (v: string | undefined) => /^(1|true|yes|on)$/i.test((v ?? '').trim())

/**
 * Telemetry configured by the standard OTEL_* variables, or undefined when nothing asks for it (zero cost).
 * Exporter on when OTEL_TRACES_EXPORTER is otlp|console, or when an OTLP endpoint is set and
 * OTEL_TRACES_EXPORTER is not `none`. OTEL_SDK_DISABLED=true turns everything off.
 */
export function telemetryFromEnv(env: (name: string) => string | undefined, host: TelemetryHost = {}): Telemetry | undefined {
  if (truthy(env('OTEL_SDK_DISABLED'))) return undefined
  const traceUrl = env('OTEL_EXPORTER_OTLP_TRACES_ENDPOINT')
  const base = env('OTEL_EXPORTER_OTLP_ENDPOINT')
  const names = (env('OTEL_TRACES_EXPORTER') ?? '').split(',').map((s) => s.trim().toLowerCase()).filter(Boolean)
  const wants = names.length ? names : traceUrl || base ? ['otlp'] : []
  const exporters: SpanExporter[] = []
  const errOut = host.writeErr ?? ((s: string) => console.error(s.trimEnd()))
  for (const n of wants) {
    if (n === 'none') continue
    if (n === 'console') exporters.push(new ConsoleExporter(errOut))
    else if (n === 'otlp') {
      const url = traceUrl || `${(base || 'http://localhost:4318').replace(/\/+$/, '')}/v1/traces`
      const proto = (env('OTEL_EXPORTER_OTLP_TRACES_PROTOCOL') || env('OTEL_EXPORTER_OTLP_PROTOCOL') || 'http/protobuf').trim()
      const headers = { ...parseKeyValues(env('OTEL_EXPORTER_OTLP_HEADERS')), ...parseKeyValues(env('OTEL_EXPORTER_OTLP_TRACES_HEADERS')) }
      const timeout = Number(env('OTEL_EXPORTER_OTLP_TRACES_TIMEOUT') || env('OTEL_EXPORTER_OTLP_TIMEOUT') || 10000)
      exporters.push(
        new OtlpHttpExporter({
          url,
          headers,
          protocol: proto === 'http/json' ? 'http/json' : 'http/protobuf',
          timeoutMs: isFinite(timeout) && timeout > 0 ? timeout : 10000,
          fetch: host.fetch,
          onError: (m) => errOut(`tin: telemetry: ${m}\n`),
        }),
      )
    } else errOut(`tin: telemetry: OTEL_TRACES_EXPORTER=${n} is not supported here (use otlp, console or none)\n`)
  }
  const exporter: SpanExporter = exporters.length === 0 ? { export: async () => {} } : exporters.length === 1 ? exporters[0] : { export: (s, t) => Promise.all(exporters.map((e) => e.export(s, t))).then(() => {}) }
  const num = (k: string, d: number) => {
    const v = Number(env(k))
    return env(k) && isFinite(v) && v >= 0 ? v : d
  }
  const processor: SpanProcessor = host.simple
    ? new SimpleProcessor(exporter)
    : new BatchProcessor(exporter, { scheduleDelayMs: num('OTEL_BSP_SCHEDULE_DELAY', 5000), maxBatch: num('OTEL_BSP_MAX_EXPORT_BATCH_SIZE', 512) || 512, maxQueue: num('OTEL_BSP_MAX_QUEUE_SIZE', 2048) || 2048 })
  const resAttrs: Attrs = {
    'service.name': 'unknown_service:tin',
    'telemetry.sdk.name': 'tin',
    'telemetry.sdk.language': host.sdk?.language ?? 'tin',
    'telemetry.sdk.version': host.sdk?.version ?? '0.1.0',
    ...(host.service ? { 'service.name': host.service } : {}),
    ...parseKeyValues(env('OTEL_RESOURCE_ATTRIBUTES')),
  }
  const svc = env('OTEL_SERVICE_NAME')
  if (svc) resAttrs['service.name'] = svc
  // no trace exporter: spans stay non-recording (context still propagates) and only metrics go out
  const sampler = exporters.length ? samplerFrom((env('OTEL_TRACES_SAMPLER') || 'parentbased_always_on').trim().toLowerCase(), env('OTEL_TRACES_SAMPLER_ARG')) : samplerFrom('always_off')
  const tracer = new Tracer(processor, { attrs: resAttrs }, sampler)
  processor.tracer = tracer
  tracer.redactor.addFromEnv(host.secrets ?? [])
  // OTLP header values (decoded): "Bearer <token>" and the token alone
  for (const k of ['OTEL_EXPORTER_OTLP_HEADERS', 'OTEL_EXPORTER_OTLP_TRACES_HEADERS', 'OTEL_EXPORTER_OTLP_METRICS_HEADERS']) for (const v of Object.values(parseKeyValues(env(k)))) tracer.redactor.add(v)
  const meter = meterFromEnv(env, { now: () => tracer.now(), resource: resAttrs, scope: tracer.scope, fetch: host.fetch, onError: (m) => errOut(`tin: telemetry: ${m}\n`), tracesOn: exporters.length > 0 })
  if (!exporters.length && !meter) return undefined
  return {
    tracer,
    meter,
    captureContent: truthy(env('OTEL_INSTRUMENTATION_GENAI_CAPTURE_MESSAGE_CONTENT')),
    flush: () => Promise.all([tracer.flush(), meter?.flush()]).then(() => {}),
    shutdown: (timeoutMs = 5000) =>
      Promise.race([Promise.all([tracer.shutdown(), meter?.shutdown()]).then(() => {}), new Promise<void>((r) => {
        const t: any = setTimeout(r, timeoutMs)
        t?.unref?.()
      })]),
  }
}
