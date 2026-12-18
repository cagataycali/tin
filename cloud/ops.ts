// tin.ad operator view (console → Operator, only for the platform owner): platform health from the tables the
// platform already keeps. D1 in the Worker; in memory for tests (built from memoryStore + memoryObs).

import type { Deployment } from './platform.ts'
import type { Rollup } from './obs.ts'

/** The platform owner: GitHub user id 9213230 (@cagataycali). Checked on the session's owner id, never on a login string. */
export const OPERATOR = 'gh:9213230'

export interface OpsNumbers {
  deployments: number
  owned: number
  anonLive: number
  accounts: number
  /** last 7 UTC days, oldest first */
  days: { day: string; created: number; requests: number; errors: number }[]
  caps: { day: string; ip: number; anon: number; global: number }[]
  top: { name: string; owner: string; requests: number; errors: number; killed: boolean }[]
  reports: { url: string; reason: string; at: number }[]
  killed: { name: string; owner: string; at: number; reason: string }[]
}

export interface OpsStore { numbers(now: number): Promise<OpsNumbers> }

const DAY = 86400_000
const dayOf = (t: number) => new Date(t).toISOString().slice(0, 10)
const lastDays = (now: number) => Array.from({ length: 7 }, (_, i) => dayOf(now - (6 - i) * DAY))

export function d1Ops(db: any): OpsStore {
  const all = async (q: string, ...a: unknown[]) => ((await db.prepare(q).bind(...a).all()).results as any[])
  return {
    async numbers(now) {
      const since = Date.parse(`${dayOf(now - 6 * DAY)}T00:00:00Z`)
      const [c] = await all("SELECT COUNT(*) AS n, SUM(owner != 'anon') AS owned, SUM(owner = 'anon' AND expires_at > ?) AS anon, COUNT(DISTINCT CASE WHEN owner != 'anon' THEN owner END) AS accounts FROM deployments", now)
      const created = await all('SELECT created_at / 86400000 AS d, COUNT(*) AS n FROM deployments WHERE created_at >= ? GROUP BY d', since)
      const reqs = await all("SELECT bucket / 86400000 AS d, SUM(n) AS n, SUM(err) AS e FROM tin_rollup WHERE res = 'h' AND bucket >= ? GROUP BY d", since)
      const caps = await all("SELECT key, day, n FROM usage WHERE key LIKE 'cap:%'")
      const top = await all("SELECT r.name, d.owner, SUM(r.n) AS n, SUM(r.err) AS e, d.killed FROM tin_rollup r JOIN deployments d ON d.name = r.name WHERE r.res = 'h' AND r.bucket >= ? GROUP BY r.name ORDER BY n DESC LIMIT 20", now - DAY)
      const reports = await all('SELECT url, reason, at FROM abuse_reports ORDER BY at DESC LIMIT 50')
      const killed = await all('SELECT name, owner, killed FROM deployments WHERE killed IS NOT NULL')
      const dn = (d: string) => Math.floor(Date.parse(`${d}T00:00:00Z`) / DAY)
      return {
        deployments: c.n ?? 0, owned: c.owned ?? 0, anonLive: c.anon ?? 0, accounts: c.accounts ?? 0,
        days: lastDays(now).map((day) => ({ day, created: created.find((x) => x.d === dn(day))?.n ?? 0, requests: reqs.find((x) => x.d === dn(day))?.n ?? 0, errors: reqs.find((x) => x.d === dn(day))?.e ?? 0 })),
        caps: lastDays(now).slice(-2).map((day) => ({ day, ip: caps.find((x) => x.day === day && x.key === 'cap:ip')?.n ?? 0, anon: caps.find((x) => x.day === day && x.key === 'cap:anon')?.n ?? 0, global: caps.find((x) => x.day === day && x.key === 'cap:global')?.n ?? 0 })),
        top: top.map((x) => ({ name: x.name, owner: x.owner, requests: x.n, errors: x.e, killed: !!x.killed })),
        reports: reports.map((x) => ({ url: x.url, reason: x.reason, at: x.at })),
        killed: killed.map((x) => ({ name: x.name, owner: x.owner, ...JSON.parse(x.killed) })),
      }
    },
  }
}

/** The same numbers from in-memory parts (tests). */
export function memoryOps(rows: Map<string, Deployment>, ups: () => Rollup[], usage: () => { key: string; day: string; n: number }[], reports: { url: string; reason: string; at: number }[]): OpsStore {
  return {
    async numbers(now) {
      const ds = [...rows.values()]
      const since = Date.parse(`${dayOf(now - 6 * DAY)}T00:00:00Z`)
      const hs = ups().filter((u) => u.res === 'h')
      const us = usage()
      const byName = new Map<string, { n: number; e: number }>()
      for (const u of hs.filter((u) => u.bucket >= now - DAY && rows.has(u.name))) { const x = byName.get(u.name) ?? { n: 0, e: 0 }; x.n += u.n; x.e += u.err; byName.set(u.name, x) }
      return {
        deployments: ds.length, owned: ds.filter((d) => d.owner !== 'anon').length, anonLive: ds.filter((d) => d.owner === 'anon' && (d.expiresAt ?? 0) > now).length,
        accounts: new Set(ds.filter((d) => d.owner !== 'anon').map((d) => d.owner)).size,
        days: lastDays(now).map((day) => {
          const inDay = (t: number) => dayOf(t) === day && t >= since
          return { day, created: ds.filter((d) => inDay(d.createdAt)).length, requests: hs.filter((u) => inDay(u.bucket)).reduce((a, u) => a + u.n, 0), errors: hs.filter((u) => inDay(u.bucket)).reduce((a, u) => a + u.err, 0) }
        }),
        caps: lastDays(now).slice(-2).map((day) => ({ day, ip: us.find((x) => x.day === day && x.key === 'cap:ip')?.n ?? 0, anon: us.find((x) => x.day === day && x.key === 'cap:anon')?.n ?? 0, global: us.find((x) => x.day === day && x.key === 'cap:global')?.n ?? 0 })),
        top: [...byName.entries()].sort((a, b) => b[1].n - a[1].n).slice(0, 20).map(([name, x]) => ({ name, owner: rows.get(name)!.owner, requests: x.n, errors: x.e, killed: !!rows.get(name)!.killed })),
        reports: [...reports].sort((a, b) => b.at - a.at).slice(0, 50).map((r) => ({ url: r.url, reason: r.reason, at: r.at })),
        killed: ds.filter((d) => d.killed).map((d) => ({ name: d.name, owner: d.owner, at: d.killed!.at, reason: d.killed!.reason })),
      }
    },
  }
}
