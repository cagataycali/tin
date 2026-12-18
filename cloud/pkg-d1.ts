// The registry's storage in the Worker: D1 rows (cloud/migrations/0010-pkg.sql) + R2 archives (bucket tin-pkgs).
import type { PkgStore, PkgVersionRow } from './pkg.ts'
import { latestOf } from './pkg.ts'

const row = (r: any): PkgVersionRow => ({
  name: r.name, version: r.version, sha256: r.sha256, size: r.size, publisher: r.publisher, publisherLogin: r.publisher_login,
  publishedAt: r.published_at, yankedAt: r.yanked_at ?? null, yankReason: r.yank_reason ?? null, description: r.description,
  manifest: JSON.parse(r.manifest), caps: JSON.parse(r.caps), api: JSON.parse(r.api), targets: JSON.parse(r.targets),
  readme: r.readme, docs: r.docs ? JSON.parse(r.docs) : [], provenance: JSON.parse(r.provenance || '{}'), signature: r.signature,
})

export function d1PkgStore(db: D1Database, bucket: R2Bucket): PkgStore {
  return {
    async nameOwner(n) { return ((await db.prepare('SELECT owner FROM pkg_names WHERE name = ?').bind(n).first()) as any)?.owner ?? null },
    async claimName(n, owner, at) {
      await db.prepare('INSERT OR IGNORE INTO pkg_names (name, owner, created_at) VALUES (?, ?, ?)').bind(n, owner, at).run()
      return (await this.nameOwner(n)) === owner
    },
    async scopeOwners(scope) { return ((await db.prepare('SELECT owner FROM pkg_scopes WHERE scope = ?').bind(scope).all()).results as any[]).map((r) => r.owner) },
    async addScopeOwner(scope, owner) { await db.prepare('INSERT OR IGNORE INTO pkg_scopes (scope, owner) VALUES (?, ?)').bind(scope, owner).run() },
    async topScopes(limit) {
      const rs = (await db.prepare(`SELECT s.scope AS scope, GROUP_CONCAT(s.owner) AS owners, COALESCE((SELECT SUM(d.n) FROM pkg_downloads d WHERE d.name LIKE '@' || s.scope || '/%'), 0) AS dl
        FROM pkg_scopes s GROUP BY s.scope ORDER BY dl DESC LIMIT ?`).bind(limit).all()).results as any[]
      return rs.map((r) => ({ scope: r.scope, owners: String(r.owners).split(',') }))
    },
    async versions(n) { return ((await db.prepare('SELECT * FROM pkg_versions WHERE name = ?').bind(n).all()).results as any[]).map(row) },
    async version(n, v) { const r = await db.prepare('SELECT * FROM pkg_versions WHERE name = ? AND version = ?').bind(n, v).first(); return r ? row(r) : null },
    async insertVersion(r) {
      const [maj, min, pat] = r.version.split(/[.-]/).map(Number)
      const res = await db.prepare(`INSERT OR IGNORE INTO pkg_versions (name, version, major, minor, patch, pre, sha256, size, publisher, publisher_login, published_at,
        description, manifest, caps, api, targets, readme, docs, provenance, signature) VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9, ?10, ?11, ?12, ?13, ?14, ?15, ?16, ?17, ?18, ?19, ?20)`)
        .bind(r.name, r.version, maj, min, pat, r.version.includes('-') ? r.version.slice(r.version.indexOf('-') + 1) : '', r.sha256, r.size, r.publisher, r.publisherLogin, r.publishedAt,
          r.description, JSON.stringify(r.manifest), JSON.stringify(r.caps), JSON.stringify(r.api), JSON.stringify(r.targets), r.readme, JSON.stringify(r.docs), JSON.stringify(r.provenance), r.signature).run()
      return (res.meta?.changes ?? 0) > 0
    },
    async setYank(n, v, at, reason) { await db.prepare('UPDATE pkg_versions SET yanked_at = ?, yank_reason = ? WHERE name = ? AND version = ?').bind(at, reason, n, v).run() },
    async publishedSince(owner, since) { return ((await db.prepare('SELECT COUNT(*) AS c FROM pkg_versions WHERE publisher = ? AND published_at > ?').bind(owner, since).first()) as any).c },
    async search(q, limit, offset) {
      const like = `%${q.replace(/[%_\\]/g, (c) => '\\' + c)}%`
      const names = ((await db.prepare(`SELECT n.name AS name, COALESCE((SELECT SUM(d.n) FROM pkg_downloads d WHERE d.name = n.name), 0) AS dl FROM pkg_names n
        WHERE ?1 = '' OR n.name LIKE ?2 ESCAPE '\\' OR EXISTS (SELECT 1 FROM pkg_versions v WHERE v.name = n.name AND v.description LIKE ?2 ESCAPE '\\')
        ORDER BY dl DESC, n.name LIMIT ?3 OFFSET ?4`).bind(q, like, limit, offset).all()).results as any[])
      const out = []
      for (const n of names) {
        const latest = latestOf(await this.versions(n.name))
        if (latest) out.push({ name: n.name, description: latest.description, latest: latest.version, downloads: n.dl })
      }
      return out
    },
    async topNames(limit) {
      return ((await db.prepare('SELECT n.name AS name, n.owner AS owner, COALESCE((SELECT SUM(d.n) FROM pkg_downloads d WHERE d.name = n.name), 0) AS dl FROM pkg_names n ORDER BY dl DESC LIMIT ?').bind(limit).all()).results as any[]).map((r) => ({ name: r.name, owner: r.owner }))
    },
    async namesOf(owner) {
      return ((await db.prepare(`SELECT n.name AS name, COALESCE((SELECT SUM(d.n) FROM pkg_downloads d WHERE d.name = n.name), 0) AS dl FROM pkg_names n
        WHERE n.owner = ?1 OR EXISTS (SELECT 1 FROM pkg_scopes s WHERE s.owner = ?1 AND n.name LIKE '@' || s.scope || '/%') ORDER BY n.name LIMIT 200`).bind(owner).all()).results as any[])
        .map((r) => ({ name: r.name, downloads: r.dl }))
    },
    async countDownload(n, day) { await db.prepare('INSERT INTO pkg_downloads (name, day, n) VALUES (?, ?, 1) ON CONFLICT(name, day) DO UPDATE SET n = n + 1').bind(n, day).run() },
    async putBlob(sha, bytes) {
      if (await bucket.head(`sha256/${sha}.tar`)) return
      await bucket.put(`sha256/${sha}.tar`, bytes, { sha256: sha, httpMetadata: { contentType: 'application/x-tar' } })
    },
    async getBlob(sha) {
      const o = await bucket.get(`sha256/${sha}.tar`)
      return o ? new Uint8Array(await o.arrayBuffer()) : null
    },
  }
}
