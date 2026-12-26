-- memory-dream retractions look up a source by either its legacy id or a
-- projection id. The legacy side was indexed, but projection_id was not, so
-- SQLite scanned memory_sources for every forgotten memory and blocked Node's
-- only thread. Keep the two lookups separate in source-store.ts; this index
-- makes the projection side a point lookup as well.
CREATE INDEX IF NOT EXISTS idx_memory_projection_jobs_projection_id
    ON memory_projection_jobs(projection_id, source_id);
