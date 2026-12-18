# @tin/postgres

A PostgreSQL client speaking the v3 wire protocol over TCP. It logs in with SCRAM-SHA-256 (the default since
PostgreSQL 14; checked against the RFC 7677 test vector, including the server's signature) or a cleartext
password. Every query uses the extended protocol, so `$1, $2 …` values travel apart from the SQL and cannot change
it. Values come back as text; NULL is `None`.

```
import "@tin/postgres"

fn main() {
  match postgres.connect("127.0.0.1", 5432, "app", env("PGPASSWORD"), "appdb") {
    Ok(conn) => {
      var db = conn
      print(db.params.get("server_version"))
      print(db.q("INSERT INTO notes (body) VALUES ($1) RETURNING id", ["hello"]).map((r) => r.scalar()))
      match db.q("SELECT id, body FROM notes WHERE body LIKE $1", ["he%"]) {
        Ok(rows) => for r in rows.maps() { print("{r["id"]}: {r["body"]}") }
        Err(why) => print(why)             // ERROR 42P01: relation "notes" does not exist
      }
      db.close()
    }
    Err(why) => print(why)
  }
}
```

Reaches: net.connect, random. Limits: no TLS (use localhost, a private network or a tunnel), no MD5 auth, no
COPY, LISTEN/NOTIFY or binary formats yet. The protocol code is unit-tested on fixed bytes; it has not yet been run
against a live server (none on the machine that wrote it).
