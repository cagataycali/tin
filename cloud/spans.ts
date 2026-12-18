// tin.ad spans: the OpenTelemetry spans a tenant's Tin runtime makes (src/otel.ts:
// SERVER request span, invoke_agent, chat, execute_tool, tin.task …) arrive over the TIN_SPANS RPC binding from the
// platform's own tenant main (TENANT_MAIN in platform.ts), are checked, redacted and capped here, then stored in D1
// tin_spans (7 days). Token usage of `chat` spans is added to the deployment's rollups so the overview can show it.

import { RETENTION_MS, minuteOf, hourOf, HIST_BOUNDS } from './obs.ts'
import { costNanoUsd } from './prices.ts'
import { inChunks } from './d1util.ts'

/** One span as the tenant main ships it (compact keys, times in µs since the epoch). */
export interface WireSpan {
  t: string; s: string; p: string; n: string; k: number; st: number; d: number; c: number; m: string
  a: Record<string, unknown>; e: { n: string; t: number; a: Record<string, unknown> }[]
}

export interface SpanRow {
  name: string
  traceId: string
  spanId: string
  parentId: string
  sname: string
  kind: number
  startUs: number
  durUs: number
  /** OTel status code: 0 unset, 1 ok, 2 error */
  status: number
  err: string
  op: string
  agent: string
  model: string
  tokIn: number
  tokOut: number
  tokCacheRead: number
  tokCacheWrite: number
  tokReasoning: number
  attrs: Record<string, unknown>
  events: { name: string; atUs: number; attrs: Record<string, unknown> }[]
  /** estimated cost of a model call (chat span), nano-USD; null = not a model call or no known price (cloud/prices.ts) */
  costNusd: number | null
}

export const MAX_SPANS_PER_BATCH = 256
export const MAX_SPANS_PER_DAY = 20_000
const MAX_ATTRS_BYTES = 4096
/** events kept per span: a robot.window carries up to 16 of each kind (clips, misses) plus a refusal (src/robot-prelude.ts) */
const MAX_EVENTS = 40

/** Never stored, whatever the runtime sent: credentials by key name, and header values. */
const SECRET_KEY = /(authorization|cookie|password|secret|api[-_.]?key|token(?!s?$)|bearer|credential|x-api-key)/i
const ALLOWED = /^gen_ai\.usage\.|^gen_ai\.client\.token|_tokens$/

export function redactAttrs(a: Record<string, unknown>): Record<string, unknown> {
  const out: Record<string, unknown> = {}
  for (const [k, v] of Object.entries(a ?? {})) {
    if (typeof k !== 'string' || k.length > 200) continue
    if (SECRET_KEY.test(k) && !ALLOWED.test(k)) { out[k] = '[redacted]'; continue }
    if (k.startsWith('http.request.header.') || k.startsWith('http.response.header.')) { out[k] = '[redacted]'; continue }
    if (typeof v === 'string') out[k] = v.length > 2000 ? `${v.slice(0, 2000)}…` : v
    else if (typeof v === 'number' || typeof v === 'boolean') out[k] = v
    else if (Array.isArray(v)) out[k] = v.slice(0, 50).map((x) => (typeof x === 'string' ? x.slice(0, 200) : typeof x === 'number' || typeof x === 'boolean' ? x : String(x)))
  }
  // cap the total; drop the largest string values first
  let s = JSON.stringify(out)
  while (s.length > MAX_ATTRS_BYTES) {
    const big = Object.entries(out).filter(([, v]) => typeof v === 'string').sort((x, y) => (y[1] as string).length - (x[1] as string).length)[0]
    if (!big) break
    out[big[0]] = `${(big[1] as string).slice(0, Math.max(0, (big[1] as string).length - (s.length - MAX_ATTRS_BYTES) - 1))}…`
    if ((out[big[0]] as string).length <= 1) delete out[big[0]]
    s = JSON.stringify(out)
  }
  return out
}

const hex = (s: unknown, n: number) => typeof s === 'string' && new RegExp(`^[0-9a-f]{${n}}$`).test(s)
const num = (v: unknown) => (typeof v === 'number' && isFinite(v) && v >= 0 ? Math.round(v) : 0)
const str = (v: unknown, max = 200) => (typeof v === 'string' ? v.slice(0, max) : '')

/** Check and shape one shipped batch. Bad spans are dropped, not fixed. */
export function normalize(name: string, batch: unknown): SpanRow[] {
  if (!Array.isArray(batch)) return []
  const out: SpanRow[] = []
  for (const w of batch.slice(0, MAX_SPANS_PER_BATCH) as WireSpan[]) {
    if (!w || !hex(w.t, 32) || !hex(w.s, 16) || (w.p && !hex(w.p, 16))) continue
    const a = redactAttrs((w.a ?? {}) as Record<string, unknown>)
    const errEvent = (w.e ?? []).find((e) => e?.n === 'exception')
    out.push({
      name, traceId: w.t, spanId: w.s, parentId: w.p || '', sname: str(w.n, 200), kind: num(w.k), startUs: num(w.st), durUs: num(w.d),
      // a span with error.type failed (semconv), even when the runtime left the status unset: a failed tool call goes back
      // to the model as a result and the agent continues, but the call itself still failed
      status: w.c === 2 || (w.c !== 1 && typeof a['error.type'] === 'string' && a['error.type'] !== '') ? 2 : w.c === 1 ? 1 : 0,
      err: str(w.m, 300) || str(a['error.type'], 300) || (errEvent ? str(errEvent.a?.['exception.message'], 300) : ''),
      op: str(a['gen_ai.operation.name'], 40), agent: str(a['gen_ai.agent.name'], 80),
      model: str(a['gen_ai.response.model'], 120) || str(a['gen_ai.request.model'], 120),
      tokIn: num(a['gen_ai.usage.input_tokens']), tokOut: num(a['gen_ai.usage.output_tokens']),
      tokCacheRead: num(a['gen_ai.usage.cache_read.input_tokens'] ?? a['gen_ai.usage.cache_read_input_tokens']),
      tokCacheWrite: num(a['gen_ai.usage.cache_write.input_tokens'] ?? a['gen_ai.usage.cache_creation_input_tokens']),
      tokReasoning: num(a['gen_ai.usage.reasoning.output_tokens'] ?? a['gen_ai.usage.reasoning_tokens']),
      attrs: a,
      events: (w.e ?? []).slice(0, MAX_EVENTS).map((e) => ({ name: str(e?.n, 100), atUs: num(e?.t), attrs: redactAttrs((e?.a ?? {}) as Record<string, unknown>) })),
      costNusd: null,
    })
    const r = out[out.length - 1]
    if (counts(r)) r.costNusd = costNanoUsd(r.model, { input: r.tokIn, output: r.tokOut, cacheRead: r.tokCacheRead, cacheWrite: r.tokCacheWrite })
  }
  return out
}

export interface TraceSummary {
  traceId: string
  startUs: number
  endUs: number
  spans: number
  errors: number
  tokIn: number
  tokOut: number
  /** the root-most span's name */
  root: string
  agents: string[]
}

export interface ModelStat { model: string; calls: number; errors: number; tokIn: number; tokOut: number; tokCacheRead: number; tokCacheWrite: number; tokReasoning: number; costNusd: number; unpriced: number }
export interface AgentStat { agent: string; calls: number; errors: number; durUs: number; modelCalls: number; toolCalls: number; tokIn: number; tokOut: number; costNusd: number; unpriced: number }
export interface ToolStat { agent: string; tool: string; calls: number; errors: number; durUs: number }
export interface ErrorStat { agent: string; span: string; err: string; n: number; lastUs: number; traceId: string }
export interface SpanStats { models: ModelStat[]; agents: AgentStat[]; tools: ToolStat[]; errors: ErrorStat[] }

/** The same aggregation as d1Spans.stats, over rows in memory. */
export function statsOf(rows: SpanRow[]): SpanStats {
  const group = <T>(xs: SpanRow[], key: (r: SpanRow) => string, make: (k: string, g: SpanRow[]) => T) => {
    const m = new Map<string, SpanRow[]>()
    for (const r of xs) m.set(key(r), [...(m.get(key(r)) ?? []), r])
    return [...m.entries()].map(([k, g]) => make(k, g))
  }
  const sum = (g: SpanRow[], f: (r: SpanRow) => number) => g.reduce((a, r) => a + f(r), 0)
  const chats = rows.filter(counts)
  const models = group(chats, (r) => r.model, (model, g) => ({ model, calls: g.length, errors: g.filter((r) => r.status === 2).length, tokIn: sum(g, (r) => r.tokIn), tokOut: sum(g, (r) => r.tokOut),
    tokCacheRead: sum(g, (r) => r.tokCacheRead), tokCacheWrite: sum(g, (r) => r.tokCacheWrite), tokReasoning: sum(g, (r) => r.tokReasoning), costNusd: sum(g, (r) => r.costNusd ?? 0), unpriced: g.filter((r) => r.costNusd === null).length }))
  const inv = rows.filter((r) => r.op === 'invoke_agent')
  const tools = rows.filter((r) => r.op === 'execute_tool')
  const names = [...new Set([...inv, ...chats, ...tools].map((r) => r.agent))]
  const agents = names.map((agent) => {
    const a = inv.filter((r) => r.agent === agent), c = chats.filter((r) => r.agent === agent), t = tools.filter((r) => r.agent === agent)
    return { agent, calls: a.length, errors: a.filter((r) => r.status === 2).length, durUs: sum(a, (r) => r.durUs), modelCalls: c.length, toolCalls: t.length,
      tokIn: sum(c, (r) => r.tokIn), tokOut: sum(c, (r) => r.tokOut), costNusd: sum(c, (r) => r.costNusd ?? 0), unpriced: c.filter((r) => r.costNusd === null).length }
  })
  const toolStats = group(tools, (r) => `${r.agent}\u0000${r.sname}`, (_, g) => ({ agent: g[0].agent, tool: String(g[0].attrs['gen_ai.tool.name'] ?? g[0].sname.replace(/^execute_tool /, '')), calls: g.length, errors: g.filter((r) => r.status === 2).length, durUs: sum(g, (r) => r.durUs) }))
  // SERVER spans are the request (shown in Requests, with the answer's text): agents' errors only here
  const errs = group(rows.filter((r) => r.status === 2 && r.kind !== 2), (r) => `${r.agent}\u0000${r.sname}\u0000${r.err}`, (_, g) => {
    const last = g.reduce((a, r) => (r.startUs > a.startUs ? r : a))
    return { agent: last.agent, span: last.sname, err: last.err, n: g.length, lastUs: last.startUs, traceId: last.traceId }
  })
  const by = <T>(xs: T[], f: (x: T) => number, g: (x: T) => string) => xs.sort((a, b) => f(b) - f(a) || g(a).localeCompare(g(b)))
  return {
    models: by(models, (x) => x.calls, (x) => x.model), agents: by(agents, (x) => x.calls + x.modelCalls, (x) => x.agent),
    tools: by(toolStats, (x) => x.calls, (x) => `${x.agent} ${x.tool}`), errors: by(errs, (x) => x.n * 1e16 + x.lastUs, (x) => x.err).slice(0, 10),
  }
}

export interface SpanStore {
  /** drop every span of one deployment (it was removed) */
  purge(name: string): Promise<void>
  /** models, agents, tools and top errors of one deployment since `since` (ms) */
  stats(name: string, since: number): Promise<SpanStats>
  /** store a batch (already normalized); returns how many were kept under the daily cap */
  write(name: string, rows: SpanRow[], now: number): Promise<number>
  trace(name: string, traceId: string): Promise<SpanRow[]>
  traces(name: string, q: { since?: number; limit?: number; errors?: boolean }): Promise<TraceSummary[]>
  /** chat-span token sums per trace, for the request list */
  tokensByTrace(name: string, traceIds: string[]): Promise<Record<string, { tokIn: number; tokOut: number; tokCacheRead: number; tokCacheWrite: number; tokReasoning: number; model: string }>>
  prune(now: number): Promise<void>
  /** robot.run spans of these sources (deployment names, local:<owner>) since `since` (ms), newest first */
  robotRuns(names: string[], q: { since: number; limit: number }): Promise<SpanRow[]>
}

/** Tokens count once: on `chat` spans (the model calls). invoke_agent spans carry the same usage summed. */
const counts = (r: SpanRow) => r.op === 'chat' || (r.op === '' && /^chat /.test(r.sname))

function summarize(rows: SpanRow[]): TraceSummary[] {
  const by = new Map<string, SpanRow[]>()
  for (const r of rows) by.set(r.traceId, [...(by.get(r.traceId) ?? []), r])
  return [...by.entries()].map(([traceId, xs]) => {
    const ids = new Set(xs.map((x) => x.spanId))
    const roots = xs.filter((x) => !x.parentId || !ids.has(x.parentId)).sort((a, b) => a.startUs - b.startUs)
    return {
      traceId, startUs: Math.min(...xs.map((x) => x.startUs)), endUs: Math.max(...xs.map((x) => x.startUs + x.durUs)), spans: xs.length,
      errors: xs.filter((x) => x.status === 2).length,
      tokIn: xs.filter(counts).reduce((a, x) => a + x.tokIn, 0), tokOut: xs.filter(counts).reduce((a, x) => a + x.tokOut, 0),
      root: roots[0]?.sname ?? xs[0].sname, agents: [...new Set(xs.map((x) => x.agent).filter(Boolean))],
    }
  }).sort((a, b) => b.startUs - a.startUs)
}

function tokenSums(rows: SpanRow[]) {
  const out: Record<string, { tokIn: number; tokOut: number; tokCacheRead: number; tokCacheWrite: number; tokReasoning: number; model: string }> = {}
  for (const r of rows.filter(counts)) {
    const o = (out[r.traceId] ??= { tokIn: 0, tokOut: 0, tokCacheRead: 0, tokCacheWrite: 0, tokReasoning: 0, model: '' })
    o.tokIn += r.tokIn; o.tokOut += r.tokOut; o.tokCacheRead += r.tokCacheRead; o.tokCacheWrite += r.tokCacheWrite; o.tokReasoning += r.tokReasoning
    if (r.model && !o.model.split(', ').includes(r.model)) o.model = o.model ? `${o.model}, ${r.model}` : r.model
  }
  return out
}

/** In memory (tests). `tokens` receives the chat-span token sums the D1 store adds to tin_rollup. */
export function memorySpans(onTokens?: (name: string, atMs: number, tokIn: number, tokOut: number) => void): SpanStore & { rows: SpanRow[] } {
  const rows: SpanRow[] = []
  const perDay = new Map<string, number>()
  return {
    rows,
    async write(name, xs, now) {
      const k = `${name}|${new Date(now).toISOString().slice(0, 10)}`
      const room = Math.max(0, MAX_SPANS_PER_DAY - (perDay.get(k) ?? 0))
      const kept = xs.slice(0, room)
      perDay.set(k, (perDay.get(k) ?? 0) + kept.length)
      for (const r of kept) { if (rows.some((x) => x.name === name && x.traceId === r.traceId && x.spanId === r.spanId)) continue; rows.push(structuredClone(r)); if (counts(r) && onTokens) onTokens(name, Math.floor(r.startUs / 1000), r.tokIn, r.tokOut) }
      return kept.length
    },
    async trace(name, t) { return rows.filter((r) => r.name === name && r.traceId === t).sort((a, b) => a.startUs - b.startUs).map((r) => structuredClone(r)) },
    async traces(name, q) {
      const xs = rows.filter((r) => r.name === name && (q.since === undefined || r.startUs >= q.since * 1000))
      const s = summarize(xs).filter((t) => !q.errors || t.errors > 0)
      return s.slice(0, Math.min(q.limit ?? 50, 200))
    },
    async tokensByTrace(name, ids) { return tokenSums(rows.filter((r) => r.name === name && ids.includes(r.traceId))) },
    async stats(name, since) { return statsOf(rows.filter((r) => r.name === name && r.startUs >= since * 1000)) },
    async purge(name) { for (let i = rows.length - 1; i >= 0; i--) if (rows[i].name === name) rows.splice(i, 1) },
    async prune(now) { for (let i = rows.length - 1; i >= 0; i--) if (rows[i].startUs < (now - RETENTION_MS) * 1000) rows.splice(i, 1) },
    async robotRuns(names, q) {
      return rows.filter((r) => names.includes(r.name) && r.sname.startsWith('robot.run ') && r.startUs >= q.since * 1000).sort((a, b) => b.startUs - a.startUs).slice(0, Math.min(q.limit, 200)).map((r) => structuredClone(r))
    },
  }
}

export function d1Spans(db: any): SpanStore {
  const row = (r: any): SpanRow => ({
    name: r.name, traceId: r.trace_id, spanId: r.span_id, parentId: r.parent_id, sname: r.sname, kind: r.kind, startUs: r.start_us, durUs: r.dur_us,
    status: r.status, err: r.err, op: r.op, agent: r.agent, model: r.model, tokIn: r.tok_in, tokOut: r.tok_out, tokCacheRead: r.tok_cr,
    tokCacheWrite: r.tok_cw, tokReasoning: r.tok_rs, attrs: JSON.parse(r.attrs), events: JSON.parse(r.events), costNusd: r.cost_nusd ?? null,
  })
  const qs = (n: number) => Array.from({ length: n }, () => '?').join(', ')
  const zeroHist = JSON.stringify(HIST_BOUNDS.map(() => 0))
  return {
    async write(name, xs, now) {
      if (!xs.length) return 0
      const day = new Date(now).toISOString().slice(0, 10)
      const used = ((await db.prepare('INSERT INTO usage (key, day, n) VALUES (?1, ?2, ?3) ON CONFLICT(key, day) DO UPDATE SET n = n + ?3 RETURNING n').bind(`spans:${name}`, day, xs.length).first()) as any).n as number
      const room = Math.max(0, MAX_SPANS_PER_DAY - (used - xs.length))
      const kept = xs.slice(0, room)
      if (!kept.length) return 0
      const ins = kept.map((r) => db.prepare(`INSERT INTO tin_spans (name, trace_id, span_id, parent_id, sname, kind, start_us, dur_us, status, err, op, agent, model, tok_in, tok_out, tok_cr, tok_cw, tok_rs, attrs, events, cost_nusd)
        VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?) ON CONFLICT (name, trace_id, span_id) DO NOTHING RETURNING span_id`).bind(name, r.traceId, r.spanId, r.parentId, r.sname, r.kind, r.startUs, r.durUs, r.status, r.err, r.op, r.agent, r.model,
        r.tokIn, r.tokOut, r.tokCacheRead, r.tokCacheWrite, r.tokReasoning, JSON.stringify(r.attrs), JSON.stringify(r.events), r.costNusd))
      const res = (await db.batch(ins)) as { results?: unknown[] }[]
      // chat-span tokens into the rollups (the bucket the model call started in) — only for spans stored just now, so a resend never counts twice
      const fresh = kept.filter((_, i) => (res[i]?.results?.length ?? 0) > 0)
      const add = new Map<string, { res: 'm' | 'h'; bucket: number; i: number; o: number }>()
      for (const r of fresh.filter(counts)) {
        const at = Math.floor(r.startUs / 1000)
        for (const [rs, b] of [['m', minuteOf(at)], ['h', hourOf(at)]] as const) {
          const k = `${rs}|${b}`
          const e = add.get(k) ?? { res: rs, bucket: b, i: 0, o: 0 }
          e.i += r.tokIn; e.o += r.tokOut
          add.set(k, e)
        }
      }
      const ups = [...add.values()].filter((e) => e.i || e.o).map((e) => db.prepare(`INSERT INTO tin_rollup (name, res, bucket, n, err, dur_sum, hist, tok_in, tok_out, cold) VALUES (?1, ?2, ?3, 0, 0, 0, ?4, ?5, ?6, 0)
          ON CONFLICT(name, res, bucket) DO UPDATE SET tok_in = tok_in + ?5, tok_out = tok_out + ?6`).bind(name, e.res, e.bucket, zeroHist, e.i, e.o))
      if (ups.length) await db.batch(ups)
      return kept.length
    },
    async trace(name, t) { return ((await db.prepare('SELECT * FROM tin_spans WHERE name = ? AND trace_id = ? ORDER BY start_us LIMIT 500').bind(name, t).all()).results as any[]).map(row) },
    async traces(name, q) {
      // the newest traces by their first span, then their spans in one query
      const ids = ((await db.prepare(`SELECT trace_id, MIN(start_us) AS s, SUM(status = 2) AS e FROM tin_spans WHERE name = ? AND start_us >= ? GROUP BY trace_id ${q.errors ? 'HAVING e > 0' : ''} ORDER BY s DESC LIMIT ?`)
        .bind(name, (q.since ?? 0) * 1000, Math.min(q.limit ?? 50, 200)).all()).results as any[]).map((r) => r.trace_id)
      if (!ids.length) return []
      const rs = (await inChunks(ids, (c) => db.prepare(`SELECT * FROM tin_spans WHERE name = ? AND trace_id IN (${qs(c.length)})`).bind(name, ...c).all())).map(row)
      return summarize(rs)
    },
    async tokensByTrace(name, ids) {
      if (!ids.length) return {}
      const rs = (await inChunks(ids, (c) => db.prepare(`SELECT * FROM tin_spans WHERE name = ? AND trace_id IN (${qs(c.length)}) AND (op = 'chat' OR (op = '' AND sname LIKE 'chat %'))`).bind(name, ...c).all())).map(row)
      return tokenSums(rs)
    },
    async stats(name, since) {
      // GROUP BY in D1 (no row cap, no attrs read); same shapes and order as statsOf
      const all = async (q: string) => ((await db.prepare(q).bind(name, since * 1000).all()).results as any[])
      const CHAT = "(op = 'chat' OR (op = '' AND sname LIKE 'chat %'))"
      const W = 'name = ? AND start_us >= ?'
      const [mq, aq, tq, eq] = await Promise.all([all(`SELECT model, COUNT(*) AS calls, SUM(status = 2) AS errors, SUM(tok_in) AS i, SUM(tok_out) AS o, SUM(tok_cr) AS cr, SUM(tok_cw) AS cw, SUM(tok_rs) AS rs,
        SUM(COALESCE(cost_nusd, 0)) AS cost, SUM(cost_nusd IS NULL) AS unpriced FROM tin_spans WHERE ${W} AND ${CHAT} GROUP BY model`),
        all(`SELECT agent, SUM(op = 'invoke_agent') AS calls, SUM(op = 'invoke_agent' AND status = 2) AS errors, SUM(CASE WHEN op = 'invoke_agent' THEN dur_us ELSE 0 END) AS dur,
        SUM(${CHAT}) AS mc, SUM(op = 'execute_tool') AS tc, SUM(CASE WHEN ${CHAT} THEN tok_in ELSE 0 END) AS i, SUM(CASE WHEN ${CHAT} THEN tok_out ELSE 0 END) AS o,
        SUM(CASE WHEN ${CHAT} THEN COALESCE(cost_nusd, 0) ELSE 0 END) AS cost, SUM(${CHAT} AND cost_nusd IS NULL) AS unpriced
        FROM tin_spans WHERE ${W} AND (op IN ('invoke_agent', 'execute_tool') OR ${CHAT}) GROUP BY agent`),
        all(`SELECT agent, sname, COALESCE(json_extract(attrs, '$."gen_ai.tool.name"'), substr(sname, 14)) AS tool, COUNT(*) AS calls, SUM(status = 2) AS errors, SUM(dur_us) AS dur
        FROM tin_spans WHERE ${W} AND op = 'execute_tool' GROUP BY agent, sname`),
        all(`SELECT agent, sname, err, COUNT(*) AS n, MAX(start_us) AS last, trace_id FROM tin_spans WHERE ${W} AND status = 2 AND kind != 2 GROUP BY agent, sname, err`)])
      const models = mq
        .map((r) => ({ model: r.model, calls: r.calls, errors: r.errors, tokIn: r.i, tokOut: r.o, tokCacheRead: r.cr, tokCacheWrite: r.cw, tokReasoning: r.rs, costNusd: r.cost, unpriced: r.unpriced }))
      const agents = aq
        .map((r) => ({ agent: r.agent, calls: r.calls, errors: r.errors, durUs: r.dur, modelCalls: r.mc, toolCalls: r.tc, tokIn: r.i, tokOut: r.o, costNusd: r.cost, unpriced: r.unpriced }))
      const tools = tq.map((r) => ({ agent: r.agent, tool: r.tool, calls: r.calls, errors: r.errors, durUs: r.dur }))
      // SQLite: the bare columns come from the row with MAX(start_us)
      const errors = eq
        .map((r) => ({ agent: r.agent, span: r.sname, err: r.err, n: r.n, lastUs: r.last, traceId: r.trace_id }))
      const by = <T>(xs: T[], f: (x: T) => number, g: (x: T) => string) => xs.sort((a, b) => f(b) - f(a) || g(a).localeCompare(g(b)))
      return { models: by(models, (x) => x.calls, (x) => x.model), agents: by(agents, (x) => x.calls + x.modelCalls, (x) => x.agent),
        tools: by(tools, (x) => x.calls, (x) => `${x.agent} ${x.tool}`), errors: by(errors, (x) => x.n * 1e16 + x.lastUs, (x) => x.err).slice(0, 10) }
    },
    async purge(name) { await db.prepare('DELETE FROM tin_spans WHERE name = ?').bind(name).run() },
    async prune(now) { await db.prepare('DELETE FROM tin_spans WHERE start_us < ?').bind((now - RETENTION_MS) * 1000).run() },
    async robotRuns(names, q) {
      if (!names.length) return []
      const rs = await inChunks(names, (c) => db.prepare(`SELECT * FROM tin_spans INDEXED BY tin_spans_name_sname WHERE name IN (${qs(c.length)}) AND sname >= 'robot.run ' AND sname < 'robot.run!' AND start_us >= ? ORDER BY start_us DESC LIMIT ?`).bind(...c, q.since * 1000, Math.min(q.limit, 200)).all())
      return rs.map(row).sort((a, b) => b.startUs - a.startUs).slice(0, Math.min(q.limit, 200))
    },
  }
}
