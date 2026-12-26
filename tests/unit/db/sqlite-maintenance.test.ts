import Database from 'better-sqlite3';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { checkpointSqliteWal } from '../../../src/db/sqlite-maintenance.js';

const roots: string[] = [];
afterEach(() => {
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});

describe('SQLite WAL maintenance', () => {
  it('checkpoints a real WAL database without corrupting committed data', () => {
    const root = mkdtempSync(join(tmpdir(), 'nyat-wal-'));
    roots.push(root);
    const db = new Database(join(root, 'test.db'));
    try {
      db.pragma('journal_mode = WAL');
      db.pragma('synchronous = NORMAL');
      db.exec('CREATE TABLE records (id INTEGER PRIMARY KEY, value TEXT NOT NULL)');
      const insert = db.prepare('INSERT INTO records (value) VALUES (?)');
      insert.run('before-checkpoint');
      const result = checkpointSqliteWal(db);
      expect(result.busy).toBe(false);
      expect(result.logFrames).toBeGreaterThanOrEqual(0);
      expect(result.checkpointedFrames).toBeGreaterThanOrEqual(0);
      expect(db.prepare('SELECT value FROM records WHERE id = 1').get()).toEqual({ value: 'before-checkpoint' });
      expect(db.pragma('integrity_check', { simple: true })).toBe('ok');
    } finally {
      db.close();
    }
  });
});
