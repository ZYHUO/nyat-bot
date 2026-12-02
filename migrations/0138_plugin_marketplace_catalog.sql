-- Keep one approved catalog row per plugin so public reads never scan version history.
ALTER TABLE plugin_market_submissions
  ADD COLUMN is_latest_approved INTEGER NOT NULL DEFAULT 0 CHECK (is_latest_approved IN (0,1));

UPDATE plugin_market_submissions
SET is_latest_approved = 1
WHERE status = 'approved' AND submission_id IN (
  SELECT submission_id FROM (
    SELECT submission_id,
      ROW_NUMBER() OVER (
        PARTITION BY plugin_id
        ORDER BY approved_at DESC, created_at DESC, submission_id DESC
      ) AS position
    FROM plugin_market_submissions
    WHERE status = 'approved'
  )
  WHERE position = 1
);

CREATE UNIQUE INDEX IF NOT EXISTS idx_plugin_market_latest_approved
  ON plugin_market_submissions(plugin_id)
  WHERE status = 'approved' AND is_latest_approved = 1;
