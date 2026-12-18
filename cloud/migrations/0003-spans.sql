-- CONSOLE slice 2: OpenTelemetry spans from tenant runtimes (cloud/spans.ts). Applied with:
--   wrangler d1 execute tin-cloud --remote --file cloud/migrations/0003-spans.sql
CREATE TABLE IF NOT EXISTS tin_spans (name TEXT NOT NULL, trace_id TEXT NOT NULL, span_id TEXT NOT NULL, parent_id TEXT NOT NULL, sname TEXT NOT NULL,
  kind INTEGER NOT NULL, start_us INTEGER NOT NULL, dur_us INTEGER NOT NULL, status INTEGER NOT NULL, err TEXT NOT NULL, op TEXT NOT NULL,
  agent TEXT NOT NULL, model TEXT NOT NULL, tok_in INTEGER NOT NULL, tok_out INTEGER NOT NULL, tok_cr INTEGER NOT NULL, tok_cw INTEGER NOT NULL,
  tok_rs INTEGER NOT NULL, attrs TEXT NOT NULL, events TEXT NOT NULL, UNIQUE (name, trace_id, span_id));
CREATE INDEX IF NOT EXISTS tin_spans_name_start ON tin_spans (name, start_us);
CREATE INDEX IF NOT EXISTS tin_spans_start ON tin_spans (start_us);
