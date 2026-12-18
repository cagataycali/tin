# @tin/sqlkit

Helpers on `std/sqlite`: numbered migrations (each in a transaction, recorded in `tin_migrations`), a transaction
wrapper, and a small key/value table. SQL stays `SqlText` written in the program, so outside input can only ever be a
`?` value.

```
import "std/sqlite"
import "@tin/sqlkit"

fn steps(): SqlText[] => [
  "CREATE TABLE notes (id INTEGER PRIMARY KEY, body TEXT NOT NULL)",
  "ALTER TABLE notes ADD COLUMN pinned INTEGER NOT NULL DEFAULT 0",
]

fn main() {
  let db = sqlite.open("app.db").unwrap()
  print(sqlkit.migrate(db, steps()))            // Ok(2); later runs apply only new steps
  print(sqlkit.tx(db, () => {
    db.run("INSERT INTO notes (body) VALUES (?)", [SqlStr("hi")])?
    Ok(true)
  }))
  sqlkit.kvOpen(db).unwrap()
  print(sqlkit.kvSet(db, "theme", "dark"))
  print(sqlkit.kvGet(db, "theme"))               // Ok(Some("dark"))
}
```

Reaches: db, fs.write. Named sqlkit, not sqlite: a package called sqlite could not import std/sqlite under its own
name, and std/sqlite's generic `query` only works when it is imported as `sqlite`.
