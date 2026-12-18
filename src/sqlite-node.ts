// SQLite under tin run and tin serve: node:sqlite (Node's own SQLite, 3.54.1 in Node 26), synchronous, so a Tin call
// does not pause. The contract (values in, answer text out) is src/sqlite-host.ts. Node only.

import type { SqlValue, SqliteHost } from './sqlite-host.ts'

const open = new Map<number, any>()
let next = 1
let mod: any

export const nodeSqlite: SqliteHost = {
  open(path) {
    try {
      mod ??= (process as any).getBuiltinModule('node:sqlite')
      // another process holding the file's lock is waited for, up to 5 s, as natively (src/native/tinsql.c)
      const db = new mod.DatabaseSync(path, { timeout: 5000 })
      const h = next++
      open.set(h, db)
      return h
    } catch (e: any) {
      return e?.message ?? String(e)
    }
  },
  run(h, sql, values: SqlValue[], mode) {
    const db = open.get(h)
    if (!db) return 'the database is closed'
    try {
      if (mode === 2) {
        db.exec(sql)
        return {}
      }
      const st = db.prepare(sql)
      st.setReadBigInts(true)
      if (mode === 1) {
        const r = st.run(...values)
        return { changes: Number(r.changes), lastId: r.lastInsertRowid }
      }
      st.setReturnArrays(true)
      const rows = st.all(...values)
      return { rows, columns: st.columns().map((c: any) => c.name) }
    } catch (e: any) {
      return e?.message ?? String(e)
    }
  },
  close(h) {
    open.get(h)?.close()
    open.delete(h)
  },
}
