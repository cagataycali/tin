-- CONSOLE slice 3: log levels and trace ids (cloud/worker.ts logEntries). Applied once with:
--   wrangler d1 execute tin-cloud --remote --file cloud/migrations/0004-logs.sql
ALTER TABLE logs ADD COLUMN level TEXT NOT NULL DEFAULT 'info';
ALTER TABLE logs ADD COLUMN trace_id TEXT NOT NULL DEFAULT '';
