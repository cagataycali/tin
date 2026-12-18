// tin.ad observability data plane: one record per tenant request, per-minute and per-hour rollups,
// 7-day retention. Written with ctx.waitUntil after the response is on its way, never before it. D1 in the Worker
// (cloud/worker.ts d1Obs), in memory in tests. Stored: method, path WITHOUT the query string, matched route, agent,
// status, duration, bytes out, trace id, a short error text. Never bodies, headers or secrets.

import type { Manifest } from '../src/deploy.ts'
import type { LogEntry, LogQuery } from './platform.ts'
import { inChunks } from './d1util.ts'

export interface RequestRecord {
  name: string
  /** ms since the epoch, when the request arrived */
  at: number
  /** request id (16 hex), also the platform span id */
  rid: string
  method: string
  path: string
  /** the manifest route pattern it matched ("/agents/Hello", "/hello/:name"), or "" */
  route: string
  agent: string
  status: number
  /** until the last byte of the body (SSE included) */
  durMs: number
  traceId: string
  err: string
  /** first request of a fresh isolate */
  cold: boolean
  bytesOut: number
}

export interface Rollup {
  name: string
  /** 'm' = minute buckets, 'h' = hour buckets */
  res: 'm' | 'h'
  /** bucket start, ms */
  bucket: number
  n: number
  err: number
  durSum: number
  /** HIST_BOUNDS counts */
  hist: number[]
  tokIn: number
  tokOut: number
  cold: number
}

export interface RequestQuery {
  since?: number
  until?: number
  /** '2xx' | '4xx' | '5xx' | an exact code */
  status?: string
  route?: string
  agent?: string
  limit?: number
  traceId?: string
  /** rows strictly before this (at, rid) — paging older */
  before?: { at: number; rid: string }
  /** rows strictly after this (at, rid) — for the live tail */
  after?: { at: number; rid: string }
}

export interface Percentiles { n: number; err: number; p50: number | null; p95: number | null; p99: number | null }

export interface ObsStore {
  record(r: RequestRecord): Promise<void>
  requests(name: string, q: RequestQuery): Promise<RequestRecord[]>
  rollups(names: string[], res: 'm' | 'h', since: number): Promise<Rollup[]>
  /** count, 5xx count and exact latency percentiles of one deployment's requests since `since` */
  percentiles(name: string, since: number): Promise<Percentiles>
  /** the newest 5xx (or crash) per deployment */
  lastErrors(names: string[]): Promise<Record<string, RequestRecord>>
  /** drop everything older than the retention (cron) */
  prune(now: number): Promise<void>
  /** drop everything of one deployment (it was removed) */
  purge(name: string): Promise<void>
}

export const RETENTION_MS = 7 * 86400_000
export const MINUTE_RETENTION_MS = 2 * 86400_000
export const HOUR_RETENTION_MS = 8 * 86400_000
/** latency histogram upper bounds (ms); the last bucket is everything above */
export const HIST_BOUNDS = [5, 10, 25, 50, 100, 250, 500, 1000, 2500, 5000, 10000, 30000, 60000, 120000, Infinity]

export function histIndex(ms: number): number {
  for (let i = 0; i < HIST_BOUNDS.length; i++) if (ms <= HIST_BOUNDS[i]) return i
  return HIST_BOUNDS.length - 1
}

export const isError = (status: number) => status >= 500

const pad = (n: number) => Math.floor(n)
export const minuteOf = (t: number) => pad(t / 60_000) * 60_000
export const hourOf = (t: number) => pad(t / 3600_000) * 3600_000

/** The manifest route a path matches (static segments beat parameters), and the agent behind it. */
export function routeOf(m: Pick<Manifest, 'routes'>, method: string, path: string): { route: string; agent: string } {
  const xs = path.split('/').slice(1)
  let best: { route: string; agent: string; statics: number } | null = null
  for (const r of m.routes ?? []) {
    if (r.method && r.method !== method && !(r.method === 'GET' && method === 'HEAD')) continue
    const ps = r.path.split('/').slice(1)
    if (ps.length !== xs.length) continue
    let ok = true
    let statics = 0
    for (let i = 0; i < ps.length && ok; i++) {
      if (ps[i].startsWith(':')) ok = !!xs[i]
      else if (ps[i] === xs[i]) statics++
      else ok = false
    }
    if (ok && (!best || statics > best.statics)) best = { route: r.path, agent: (r as any).agent ?? '', statics }
  }
  if (best) return { route: best.route, agent: best.agent }
  const ws = /^\/agents\/([A-Za-z_][A-Za-z0-9_]*)\/ws$/.exec(path)
  if (ws) return { route: `/agents/${ws[1]}/ws`, agent: ws[1] }
  return { route: '', agent: '' }
}

function statusMatch(q: string | undefined, s: number): boolean {
  if (!q) return true
  if (/^[1-5]xx$/.test(q)) return Math.floor(s / 100) === Number(q[0])
  return String(s) === q
}

export function percentilesOf(durs: number[], err = 0): Percentiles {
  const s = [...durs].sort((a, b) => a - b)
  const at = (p: number) => (s.length ? s[Math.min(s.length - 1, Math.ceil(p * s.length) - 1)] : null)
  return { n: s.length, err, p50: at(0.5), p95: at(0.95), p99: at(0.99) }
}

/** Percentile from a histogram (7-day metrics): the upper bound of the bucket it falls in. */
export function histPercentile(hist: number[], p: number): number | null {
  const n = hist.reduce((a, b) => a + b, 0)
  if (!n) return null
  let c = 0
  for (let i = 0; i < hist.length; i++) {
    c += hist[i]
    if (c >= Math.ceil(p * n)) return HIST_BOUNDS[i]
  }
  return HIST_BOUNDS[HIST_BOUNDS.length - 2]
}

export function emptyRollup(name: string, res: 'm' | 'h', bucket: number): Rollup {
  return { name, res, bucket, n: 0, err: 0, durSum: 0, hist: HIST_BOUNDS.map(() => 0), tokIn: 0, tokOut: 0, cold: 0 }
}

export function memoryObs(): ObsStore & { rows: RequestRecord[]; ups: Map<string, Rollup>; addTokens(name: string, atMs: number, tokIn: number, tokOut: number): void } {
  const rows: RequestRecord[] = []
  const ups = new Map<string, Rollup>()
  const bump = (r: RequestRecord, res: 'm' | 'h') => {
    const b = res === 'm' ? minuteOf(r.at) : hourOf(r.at)
    const k = `${r.name}|${res}|${b}`
    const u = ups.get(k) ?? emptyRollup(r.name, res, b)
    u.n++
    if (isError(r.status)) u.err++
    u.durSum += r.durMs
    u.hist[histIndex(r.durMs)]++
    if (r.cold) u.cold++
    ups.set(k, u)
  }
  const sel = (name: string, q: RequestQuery) => rows.filter((r) => r.name === name
    && (q.since === undefined || r.at >= q.since) && (q.until === undefined || r.at < q.until)
    && statusMatch(q.status, r.status) && (!q.traceId || r.traceId === q.traceId) && (!q.route || r.route === q.route) && (!q.agent || r.agent === q.agent)
    && (!q.after || r.at > q.after.at || (r.at === q.after.at && r.rid > q.after.rid))
    && (!q.before || r.at < q.before.at || (r.at === q.before.at && r.rid < q.before.rid)))
  return {
    rows, ups,
    addTokens(name, at, i, o) {
      for (const [res, b] of [['m', minuteOf(at)], ['h', hourOf(at)]] as const) {
        const k = `${name}|${res}|${b}`
        const u = ups.get(k) ?? emptyRollup(name, res, b)
        u.tokIn += i
        u.tokOut += o
        ups.set(k, u)
      }
    },
    async record(r) { rows.push({ ...r }); bump(r, 'm'); bump(r, 'h') },
    async requests(name, q) {
      const out = sel(name, q).sort((a, b) => b.at - a.at || (b.rid < a.rid ? -1 : 1))
      return out.slice(0, Math.min(q.limit ?? 100, 500)).map((r) => ({ ...r }))
    },
    async rollups(names, res, since) { return [...ups.values()].filter((u) => names.includes(u.name) && u.res === res && u.bucket >= since).map((u) => structuredClone(u)) },
    async percentiles(name, since) { const xs = sel(name, { since }); return percentilesOf(xs.map((r) => r.durMs), xs.filter((r) => isError(r.status)).length) },
    async lastErrors(names) {
      const out: Record<string, RequestRecord> = {}
      for (const r of rows) if (names.includes(r.name) && isError(r.status) && (!out[r.name] || r.at >= out[r.name].at)) out[r.name] = { ...r }
      return out
    },
    async purge(name) {
      for (let i = rows.length - 1; i >= 0; i--) if (rows[i].name === name) rows.splice(i, 1)
      for (const [k, u] of ups) if (u.name === name) ups.delete(k)
    },
    async prune(now) {
      for (let i = rows.length - 1; i >= 0; i--) if (rows[i].at < now - RETENTION_MS) rows.splice(i, 1)
      for (const [k, u] of ups) if (u.bucket < now - (u.res === 'm' ? MINUTE_RETENTION_MS : HOUR_RETENTION_MS)) ups.delete(k)
    },
  }
}

/** D1 (cloud/worker.ts). Tables in cloud/schema.sql (tin_requests, tin_rollup). */
export function d1Obs(db: any): ObsStore {
  const row = (r: any): RequestRecord => ({
    name: r.name, at: r.at, rid: r.rid, method: r.method, path: r.path, route: r.route, agent: r.agent, status: r.status,
    durMs: r.dur_ms, traceId: r.trace_id, err: r.err, cold: !!r.cold, bytesOut: r.bytes_out,
  })
  const up = (r: RequestRecord, res: 'm' | 'h') => {
    const b = res === 'm' ? minuteOf(r.at) : hourOf(r.at)
    const hist = HIST_BOUNDS.map((_, i) => (i === histIndex(r.durMs) ? 1 : 0))
    const hi = histIndex(r.durMs)
    return db.prepare(`INSERT INTO tin_rollup (name, res, bucket, n, err, dur_sum, hist, tok_in, tok_out, cold) VALUES (?1, ?2, ?3, 1, ?4, ?5, ?6, 0, 0, ?7)
      ON CONFLICT(name, res, bucket) DO UPDATE SET n = n + 1, err = err + ?4, dur_sum = dur_sum + ?5, cold = cold + ?7,
      hist = json_set(hist, '$[${hi}]', json_extract(hist, '$[${hi}]') + 1)`)
      .bind(r.name, res, b, isError(r.status) ? 1 : 0, r.durMs, JSON.stringify(hist), r.cold ? 1 : 0)
  }
  const where = (name: string, q: RequestQuery) => {
    const w = ['name = ?']
    const a: unknown[] = [name]
    if (q.since !== undefined) { w.push('at >= ?'); a.push(q.since) }
    if (q.until !== undefined) { w.push('at < ?'); a.push(q.until) }
    if (q.status && /^[1-5]xx$/.test(q.status)) { w.push('status >= ? AND status < ?'); a.push(Number(q.status[0]) * 100, Number(q.status[0]) * 100 + 100) }
    else if (q.status && /^\d{3}$/.test(q.status)) { w.push('status = ?'); a.push(Number(q.status)) }
    if (q.route) { w.push('route = ?'); a.push(q.route) }
    if (q.traceId) { w.push('trace_id = ?'); a.push(q.traceId) }
    if (q.agent) { w.push('agent = ?'); a.push(q.agent) }
    if (q.after) { w.push('(at > ? OR (at = ? AND rid > ?))'); a.push(q.after.at, q.after.at, q.after.rid) }
    if (q.before) { w.push('(at < ? OR (at = ? AND rid < ?))'); a.push(q.before.at, q.before.at, q.before.rid) }
    return { sql: w.join(' AND '), args: a }
  }
  const qs = (n: number) => Array.from({ length: n }, () => '?').join(', ')
  return {
    async record(r) {
      await db.batch([
        db.prepare('INSERT INTO tin_requests (name, at, rid, method, path, route, agent, status, dur_ms, trace_id, err, cold, bytes_out) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)')
          .bind(r.name, r.at, r.rid, r.method, r.path.slice(0, 300), r.route, r.agent, r.status, r.durMs, r.traceId, r.err.slice(0, 300), r.cold ? 1 : 0, r.bytesOut),
        up(r, 'm'), up(r, 'h'),
      ])
    },
    async requests(name, q) {
      const { sql, args } = where(name, q)
      const lim = Math.min(q.limit ?? 100, 500)
      return ((await db.prepare(`SELECT * FROM tin_requests WHERE ${sql} ORDER BY at DESC, rid DESC LIMIT ${lim}`).bind(...args).all()).results as any[]).map(row)
    },
    async rollups(names, res, since) {
      if (!names.length) return []
      const rs = await inChunks(names, (c) => db.prepare(`SELECT * FROM tin_rollup WHERE res = ? AND bucket >= ? AND name IN (${qs(c.length)})`).bind(res, since, ...c).all())
      return rs.map((u) => ({ name: u.name, res: u.res, bucket: u.bucket, n: u.n, err: u.err, durSum: u.dur_sum, hist: JSON.parse(u.hist), tokIn: u.tok_in, tokOut: u.tok_out, cold: u.cold }))
    },
    async percentiles(name, since) {
      // one round trip: rank by duration, then pick the nearest-rank percentiles (rank = ceil(p × n))
      const r = (await db.prepare(`WITH x AS (SELECT dur_ms, status, ROW_NUMBER() OVER (ORDER BY dur_ms) AS rn, COUNT(*) OVER () AS n FROM tin_requests WHERE name = ? AND at >= ?)
        SELECT MAX(n) AS n, SUM(status >= 500) AS e,
          MAX(CASE WHEN rn = MAX(1, CAST(n * 0.5 + 0.999999 AS INTEGER)) THEN dur_ms END) AS p50,
          MAX(CASE WHEN rn = MAX(1, CAST(n * 0.95 + 0.999999 AS INTEGER)) THEN dur_ms END) AS p95,
          MAX(CASE WHEN rn = MAX(1, CAST(n * 0.99 + 0.999999 AS INTEGER)) THEN dur_ms END) AS p99 FROM x`).bind(name, since).first()) as any
      if (!r?.n) return { n: 0, err: 0, p50: null, p95: null, p99: null }
      return { n: r.n, err: r.e ?? 0, p50: r.p50, p95: r.p95, p99: r.p99 }
    },
    async lastErrors(names) {
      if (!names.length) return {}
      const rs = await inChunks(names, (c) => db.prepare(`SELECT r.* FROM tin_requests r JOIN (SELECT name, MAX(at) AS m FROM tin_requests WHERE status >= 500 AND name IN (${qs(c.length)}) GROUP BY name) x ON r.name = x.name AND r.at = x.m WHERE r.status >= 500`).bind(...c).all())
      return Object.fromEntries(rs.map((r) => [r.name, row(r)]))
    },
    async purge(name) {
      await db.batch([db.prepare('DELETE FROM tin_requests WHERE name = ?').bind(name), db.prepare('DELETE FROM tin_rollup WHERE name = ?').bind(name)])
    },
    async prune(now) {
      await db.batch([
        db.prepare('DELETE FROM tin_requests WHERE at < ?').bind(now - RETENTION_MS),
        db.prepare("DELETE FROM tin_rollup WHERE res = 'm' AND bucket < ?").bind(now - MINUTE_RETENTION_MS),
        db.prepare("DELETE FROM tin_rollup WHERE res = 'h' AND bucket < ?").bind(now - HOUR_RETENTION_MS),
      ])
    },
  }
}

/** The console's log query on D1 (logs table: name, at, line, level, trace_id; rowid is the tail cursor). */
export async function d1LogEntries(db: any, n: string, q: LogQuery): Promise<LogEntry[]> {
  const w = ['name = ?']
  const a: unknown[] = [n]
  if (q.q) { w.push("line LIKE ? ESCAPE '\\'"); a.push(`%${q.q.replace(/[\\%_]/g, (c) => `\\${c}`)}%`) }
  if (q.level === 'error') w.push("level = 'error'")
  else if (q.level === 'warn') w.push("level IN ('warn', 'error')")
  else if (q.level === 'info') w.push("level = 'info'")
  if (q.since !== undefined) { w.push('at >= ?'); a.push(q.since) }
  if (q.until !== undefined) { w.push('at < ?'); a.push(q.until) }
  if (q.afterId !== undefined) { w.push('rowid > ?'); a.push(q.afterId) }
  if (q.traceId) { w.push('trace_id = ?'); a.push(q.traceId) }
  const rs = (await db.prepare(`SELECT rowid AS id, at, line, level, trace_id FROM logs WHERE ${w.join(' AND ')} ORDER BY rowid DESC LIMIT ${Math.min(q.limit ?? 200, 1000)}`).bind(...a).all()).results as any[]
  return rs.map((r) => ({ id: r.id, at: r.at, line: r.line, level: r.level ?? 'info', traceId: r.trace_id ?? '' }))
}
