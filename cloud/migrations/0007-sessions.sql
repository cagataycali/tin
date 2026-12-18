-- CONSOLE slice 6: session kinds, CI tokens (kind 'ci' with label, scope, names), last seen. Applied once with:
--   wrangler d1 execute tin-cloud --remote --file cloud/migrations/0007-sessions.sql
ALTER TABLE sessions ADD COLUMN kind TEXT NOT NULL DEFAULT 'cli';
ALTER TABLE sessions ADD COLUMN label TEXT NOT NULL DEFAULT '';
ALTER TABLE sessions ADD COLUMN scope TEXT NOT NULL DEFAULT '';
ALTER TABLE sessions ADD COLUMN names TEXT NOT NULL DEFAULT '';
ALTER TABLE sessions ADD COLUMN last_seen INTEGER NOT NULL DEFAULT 0;
