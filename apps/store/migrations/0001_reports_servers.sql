-- Hosted results store: the reports table and the servers table.
-- scenarios_json holds the validated report body (tools, per-scenario results, profile used).
-- It never holds raw arguments, raw responses or secrets; ingest rejects those.

CREATE TABLE reports (
  id TEXT PRIMARY KEY,
  server_slug TEXT NOT NULL,
  server_version TEXT NOT NULL,
  result TEXT NOT NULL CHECK (result IN ('SAFE', 'DUPLICATES', 'UNTESTABLE')),
  scenarios_json TEXT NOT NULL,
  created_at TEXT NOT NULL
);

CREATE INDEX reports_by_server ON reports (server_slug, created_at);

CREATE TABLE servers (
  slug TEXT PRIMARY KEY,
  display_name TEXT NOT NULL,
  repo_url TEXT,
  latest_report_id TEXT
);
