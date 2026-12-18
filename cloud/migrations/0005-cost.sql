-- CONSOLE slice 4: estimated cost per model call (cloud/prices.ts, nano-USD; NULL = no known price). Applied once with:
--   wrangler d1 execute tin-cloud --remote --file cloud/migrations/0005-cost.sql
ALTER TABLE tin_spans ADD COLUMN cost_nusd INTEGER;
CREATE INDEX IF NOT EXISTS tin_spans_name_op ON tin_spans (name, op, start_us);
