-- CONSOLE slice 7: operator kill switch (deployments.killed = JSON {at, reason}). Applied once with:
--   wrangler d1 execute tin-cloud --remote --file cloud/migrations/0008-killed.sql
ALTER TABLE deployments ADD COLUMN killed TEXT;
