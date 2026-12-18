-- Console: request records + rollups. Applied with:
--   wrangler d1 execute tin-cloud --remote --file cloud/migrations/0002-console.sql
CREATE TABLE IF NOT EXISTS tin_requests (name TEXT NOT NULL, at INTEGER NOT NULL, rid TEXT NOT NULL, method TEXT NOT NULL, path TEXT NOT NULL,
  route TEXT NOT NULL, agent TEXT NOT NULL, status INTEGER NOT NULL, dur_ms INTEGER NOT NULL, trace_id TEXT NOT NULL, err TEXT NOT NULL,
  cold INTEGER NOT NULL, bytes_out INTEGER NOT NULL);
CREATE INDEX IF NOT EXISTS tin_requests_name_at ON tin_requests (name, at);
CREATE INDEX IF NOT EXISTS tin_requests_name_trace ON tin_requests (name, trace_id);
CREATE INDEX IF NOT EXISTS tin_requests_err ON tin_requests (name, status, at);
CREATE TABLE IF NOT EXISTS tin_rollup (name TEXT NOT NULL, res TEXT NOT NULL, bucket INTEGER NOT NULL, n INTEGER NOT NULL, err INTEGER NOT NULL,
  dur_sum INTEGER NOT NULL, hist TEXT NOT NULL, tok_in INTEGER NOT NULL, tok_out INTEGER NOT NULL, cold INTEGER NOT NULL, PRIMARY KEY (name, res, bucket));
