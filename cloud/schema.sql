-- tin.ad control plane (D1 database tin-cloud). Applied with: wrangler d1 execute tin-cloud --remote --file cloud/schema.sql
CREATE TABLE IF NOT EXISTS deployments (
  name TEXT PRIMARY KEY,
  version INTEGER NOT NULL,
  owner TEXT NOT NULL,
  key_hash TEXT NOT NULL,
  ip TEXT NOT NULL,
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL,
  expires_at INTEGER,
  manifest TEXT NOT NULL,
  secrets TEXT,
  secret_names TEXT NOT NULL,
  registrations TEXT,
  history TEXT,
  killed TEXT
);
CREATE INDEX IF NOT EXISTS deployments_expires ON deployments (expires_at);
CREATE TABLE IF NOT EXISTS deploy_ips (ip TEXT NOT NULL, at INTEGER NOT NULL);
CREATE INDEX IF NOT EXISTS deploy_ips_ip ON deploy_ips (ip, at);
CREATE TABLE IF NOT EXISTS logs (name TEXT NOT NULL, at INTEGER NOT NULL, line TEXT NOT NULL, level TEXT NOT NULL DEFAULT 'info', trace_id TEXT NOT NULL DEFAULT '');
-- (added for CONSOLE, cloud/migrations/0004-logs.sql) ALTER TABLE logs ADD COLUMN level / trace_id
CREATE INDEX IF NOT EXISTS logs_name ON logs (name, at);
-- Names whose custom domain already exists (cloud/pool.mjs), handed out while there is no *.tin.ad DNS record.
CREATE TABLE IF NOT EXISTS name_pool (name TEXT PRIMARY KEY, added_at INTEGER NOT NULL, taken_at INTEGER, reserved INTEGER NOT NULL DEFAULT 0);
-- (added for LOGIN) ALTER TABLE name_pool ADD COLUMN reserved INTEGER NOT NULL DEFAULT 0;  -- 1 = a custom name kept for `tin deploy --name`
-- Daily request counters (key = deployment name, or '*' for all tenants), the money cap.
CREATE TABLE IF NOT EXISTS usage (key TEXT NOT NULL, day TEXT NOT NULL, n INTEGER NOT NULL, PRIMARY KEY (key, day));
CREATE TABLE IF NOT EXISTS abuse_reports (url TEXT NOT NULL, reason TEXT NOT NULL, ip TEXT NOT NULL, at INTEGER NOT NULL);
-- (added) on-chain EIP-8004 registrations by agent; applied to the live DB with ALTER TABLE.
-- ALTER TABLE deployments ADD COLUMN registrations TEXT;
-- tin.ad sessions (cloud/auth.ts): only the SHA-256 of a tin_st_ token; owner = gh:<GitHub user id>.
CREATE TABLE IF NOT EXISTS sessions (hash TEXT PRIMARY KEY, owner TEXT NOT NULL, login TEXT NOT NULL, created_at INTEGER NOT NULL, expires_at INTEGER NOT NULL,
  kind TEXT NOT NULL DEFAULT 'cli', label TEXT NOT NULL DEFAULT '', scope TEXT NOT NULL DEFAULT '', names TEXT NOT NULL DEFAULT '', last_seen INTEGER NOT NULL DEFAULT 0);
-- (cloud/migrations/0007-sessions.sql added kind/label/scope/names/last_seen to the live table)
CREATE INDEX IF NOT EXISTS sessions_owner ON sessions (owner);
CREATE INDEX IF NOT EXISTS deployments_owner ON deployments (owner);

-- CONSOLE (cloud/obs.ts): per-request records (7 d) and minute/hour rollups. Same as cloud/migrations/0002-console.sql.
CREATE TABLE IF NOT EXISTS tin_requests (name TEXT NOT NULL, at INTEGER NOT NULL, rid TEXT NOT NULL, method TEXT NOT NULL, path TEXT NOT NULL,
  route TEXT NOT NULL, agent TEXT NOT NULL, status INTEGER NOT NULL, dur_ms INTEGER NOT NULL, trace_id TEXT NOT NULL, err TEXT NOT NULL,
  cold INTEGER NOT NULL, bytes_out INTEGER NOT NULL);
CREATE INDEX IF NOT EXISTS tin_requests_name_at ON tin_requests (name, at);
CREATE INDEX IF NOT EXISTS tin_requests_name_trace ON tin_requests (name, trace_id);
CREATE INDEX IF NOT EXISTS tin_requests_err ON tin_requests (name, status, at);
CREATE TABLE IF NOT EXISTS tin_rollup (name TEXT NOT NULL, res TEXT NOT NULL, bucket INTEGER NOT NULL, n INTEGER NOT NULL, err INTEGER NOT NULL,
  dur_sum INTEGER NOT NULL, hist TEXT NOT NULL, tok_in INTEGER NOT NULL, tok_out INTEGER NOT NULL, cold INTEGER NOT NULL, PRIMARY KEY (name, res, bucket));

-- CONSOLE (cloud/spans.ts): OpenTelemetry spans from tenant runtimes, 7 d. Same as cloud/migrations/0003-spans.sql.
CREATE TABLE IF NOT EXISTS tin_spans (name TEXT NOT NULL, trace_id TEXT NOT NULL, span_id TEXT NOT NULL, parent_id TEXT NOT NULL, sname TEXT NOT NULL,
  kind INTEGER NOT NULL, start_us INTEGER NOT NULL, dur_us INTEGER NOT NULL, status INTEGER NOT NULL, err TEXT NOT NULL, op TEXT NOT NULL,
  agent TEXT NOT NULL, model TEXT NOT NULL, tok_in INTEGER NOT NULL, tok_out INTEGER NOT NULL, tok_cr INTEGER NOT NULL, tok_cw INTEGER NOT NULL,
  tok_rs INTEGER NOT NULL, attrs TEXT NOT NULL, events TEXT NOT NULL, cost_nusd INTEGER, UNIQUE (name, trace_id, span_id));
-- (cloud/migrations/0005-cost.sql added cost_nusd to the live table)
CREATE INDEX IF NOT EXISTS tin_spans_name_op ON tin_spans (name, op, start_us);
CREATE INDEX IF NOT EXISTS tin_spans_name_start ON tin_spans (name, start_us);
CREATE INDEX IF NOT EXISTS tin_spans_start ON tin_spans (start_us);
-- robot runs by source (cloud/robots.ts): sname is a range ('robot.run ' ≤ sname < 'robot.run!'), so the index applies
CREATE INDEX IF NOT EXISTS tin_spans_name_sname ON tin_spans (name, sname, start_us);
