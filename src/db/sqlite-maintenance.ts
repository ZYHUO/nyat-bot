import type Database from 'better-sqlite3';
import { getDb } from './sqlite.js';
import { logger } from '../shared/logger.js';

export interface SqliteCheckpointResult {
  busy: boolean;
  logFrames: number;
  checkpointedFrames: number;
}

/** Passive checkpoint keeps WAL bounded without waiting on concurrent readers. */
export function checkpointSqliteWal(db: Database.Database = getDb()): SqliteCheckpointResult {
  const row = db.pragma('wal_checkpoint(PASSIVE)') as Array<{
    busy?: number;
    log?: number;
    checkpointed?: number;
  }>;
  const first = row[0] ?? {};
  const result = {
    busy: Number(first.busy ?? 0) !== 0,
    logFrames: Number(first.log ?? 0),
    checkpointedFrames: Number(first.checkpointed ?? 0),
  };
  if (result.logFrames > 0 || result.busy) {
    logger.debug(result, 'SQLite WAL checkpoint');
  }
  return result;
}
