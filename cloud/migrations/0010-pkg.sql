-- TINPM: the package registry (api.tin.ad/pkg/v1, pages at tin.ad/pkg). Additive only. Applied once with:
--   wrangler d1 execute tin-cloud --remote --file cloud/migrations/0010-pkg.sql
-- Tarballs live in R2 (bucket tin-pkgs, key sha256/<hex>.tar), never in these rows.

-- A package name and the account that owns it: "@scope/name" (scope = a GitHub login or a row of pkg_scopes) or "name"
-- (claimed by its first publish).
CREATE TABLE IF NOT EXISTS pkg_names (
  name TEXT PRIMARY KEY,
  owner TEXT NOT NULL,
  created_at INTEGER NOT NULL
);

-- Scopes that are not a login (e.g. @tin), and who may publish in them.
CREATE TABLE IF NOT EXISTS pkg_scopes (
  scope TEXT NOT NULL,
  owner TEXT NOT NULL,
  PRIMARY KEY (scope, owner)
);

-- @tin is the project's own scope: its owner's account (github.com/cagataycali, id 9213230).
INSERT OR IGNORE INTO pkg_scopes (scope, owner) VALUES ('tin', 'gh:9213230');

-- One published version. Immutable: the only columns ever updated are yanked_at / yank_reason.
CREATE TABLE IF NOT EXISTS pkg_versions (
  name TEXT NOT NULL,
  version TEXT NOT NULL,
  major INTEGER NOT NULL,
  minor INTEGER NOT NULL,
  patch INTEGER NOT NULL,
  pre TEXT NOT NULL DEFAULT '',
  sha256 TEXT NOT NULL,
  size INTEGER NOT NULL,
  publisher TEXT NOT NULL,
  publisher_login TEXT NOT NULL,
  published_at INTEGER NOT NULL,
  yanked_at INTEGER,
  yank_reason TEXT,
  description TEXT NOT NULL DEFAULT '',
  manifest TEXT NOT NULL,      -- JSON {description, license, repository, deps: {name: range}}
  caps TEXT NOT NULL,          -- JSON string[]: what the package's public items can reach
  api TEXT NOT NULL,           -- JSON: public signatures (the semver diff runs on this)
  targets TEXT NOT NULL,       -- JSON {run, wasi, native}: true or the first error
  readme TEXT NOT NULL DEFAULT '',
  docs TEXT NOT NULL DEFAULT '',
  provenance TEXT NOT NULL DEFAULT '{}',
  signature TEXT NOT NULL,
  PRIMARY KEY (name, version)
);
CREATE INDEX IF NOT EXISTS pkg_versions_sha ON pkg_versions (sha256);
CREATE INDEX IF NOT EXISTS pkg_versions_publisher ON pkg_versions (publisher, published_at);

CREATE TABLE IF NOT EXISTS pkg_downloads (
  name TEXT NOT NULL,
  day TEXT NOT NULL,
  n INTEGER NOT NULL,
  PRIMARY KEY (name, day)
);
