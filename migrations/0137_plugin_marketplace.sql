-- Public plugin marketplace submissions and review state.
-- Packages remain data-only JSON; approval is a two-step process:
-- deterministic + AI review, then an explicit owner decision.
CREATE TABLE IF NOT EXISTS plugin_market_submissions (
  submission_id TEXT PRIMARY KEY,
  plugin_id TEXT NOT NULL,
  version TEXT NOT NULL,
  name TEXT NOT NULL,
  description TEXT NOT NULL,
  author TEXT,
  kinds_json TEXT NOT NULL,
  package_json TEXT NOT NULL,
  package_sha256 TEXT NOT NULL,
  package_size INTEGER NOT NULL,
  tool_count INTEGER NOT NULL DEFAULT 0,
  required_env_json TEXT NOT NULL DEFAULT '[]',
  status TEXT NOT NULL CHECK (status IN ('reviewing','pending_owner','approved','rejected','review_failed')),
  source TEXT NOT NULL DEFAULT 'community' CHECK (source IN ('community','builtin')),
  submitter TEXT,
  submitter_ip_hash TEXT,
  deterministic_issues_json TEXT NOT NULL DEFAULT '[]',
  ai_review_json TEXT,
  owner_note TEXT,
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL,
  reviewed_at INTEGER,
  approved_at INTEGER
);

CREATE INDEX IF NOT EXISTS idx_plugin_market_status_created
  ON plugin_market_submissions(status,created_at DESC);
CREATE INDEX IF NOT EXISTS idx_plugin_market_plugin_version
  ON plugin_market_submissions(plugin_id,version,created_at DESC);
CREATE INDEX IF NOT EXISTS idx_plugin_market_approved
  ON plugin_market_submissions(plugin_id,approved_at DESC)
  WHERE status='approved';
CREATE UNIQUE INDEX IF NOT EXISTS idx_plugin_market_builtin_identity
  ON plugin_market_submissions(plugin_id,version,package_sha256)
  WHERE source='builtin';
