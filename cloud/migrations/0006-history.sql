-- CONSOLE slice 5: version history per deployment (rollback targets). Applied once with:
--   wrangler d1 execute tin-cloud --remote --file cloud/migrations/0006-history.sql
ALTER TABLE deployments ADD COLUMN history TEXT;
