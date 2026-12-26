-- Terminal ingress payloads are archived before retention pruning. Unresolved
-- and never-started rows remain in ingress_inbox and are never archived here.
CREATE TABLE IF NOT EXISTS ingress_inbox_archive (
  sequence INTEGER PRIMARY KEY,
  event_id TEXT NOT NULL UNIQUE,
  state TEXT NOT NULL CHECK(state IN ('handler_returned', 'settled')),
  archived_at_ms INTEGER NOT NULL,
  entry_json TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_ingress_archive_retention ON ingress_inbox_archive(archived_at_ms, sequence);
