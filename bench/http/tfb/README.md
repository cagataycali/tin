# TechEmpower-style HTTP tests

Three of the [TechEmpower Framework Benchmarks](https://www.techempower.com/benchmarks/) tests, each served
by Tin (native executable and `tin serve`), Node (`node:http`) and Python (`http.server`):

| test | request | answer |
|---|---|---|
| plaintext | `GET /plaintext` | `Hello, World!` as text/plain |
| json | `GET /json` | `{"message":"Hello, World!"}` |
| db | `GET /db` | one random row of the 10,000-row World table as `{"id":…,"randomNumber":…}` |

```sh
node bench/http/tfb/run.mjs                       # 20,000 requests × 3 rounds, 32 concurrent, load ≤ 8
node bench/http/tfb/run.mjs --only=tin-native,node --requests=50000
```

How this differs from TechEmpower, so the numbers are not comparable with theirs:

- The client is ApacheBench (`ab`, part of macOS), opening a new connection for every request; client and
  servers share one machine. TechEmpower uses wrk with keep-alive and pipelining on separate machines.
- The db test reads SQLite (`make-db.py` writes the table with a fixed seed), not a PostgreSQL server.
- Tin's handlers keep no state between requests, so `server.tin` opens `world.db` on each `/db` request;
  Node keeps one connection, Python one per server thread.
- Tin's `/json` returns the struct as is, which Tin encodes with two-space indentation (33 bytes instead of 27).
- `tin serve`'s SQLite needs Node 24 or newer (`StatementSync.setReturnArrays`); on older Node its db test is
  skipped, which the run reports.

Every lane must answer all three tests correctly before anything is timed; a lane that fails one test is not
measured on that test.
