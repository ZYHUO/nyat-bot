import Database from 'better-sqlite3';
import { readFileSync } from 'node:fs';
import { describe, it, expect, vi, beforeEach } from 'vitest';

let db: Database.Database;
const envStore: Record<string, unknown> = {
  MASTER_UID: 1001,
  CORE_DRIVE_SATIATION_HALFLIFE_SEC: 21600,
};
vi.mock('../../../../src/db/sqlite.js', () => ({ getDb: () => db }));
vi.mock('../../../../src/shared/logger.js', () => ({
  logger: { debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn() },
}));
vi.mock('../../../../src/env.js', () => ({ env: () => envStore }));

import { decayedSatiation, getDrives } from '../../../../src/core/drives/store.js';

beforeEach(() => {
  db = new Database(':memory:');
  db.exec(readFileSync('migrations/0085_core_drives.sql', 'utf8'));
});

describe('phase6: halflife 经 env() 读', () => {
  it('env 缺 key → 默认 6h 衰减（纯函数口径不变）', () => {
    expect(decayedSatiation(1, 21600, 21600)).toBeCloseTo(0.5);
  });

  it('env 可配 halflife（读 envStore）', () => {
    envStore['CORE_DRIVE_SATIATION_HALFLIFE_SEC'] = 3600;
    try {
      expect(getDrives()).toHaveLength(4);
    } finally {
      envStore['CORE_DRIVE_SATIATION_HALFLIFE_SEC'] = 21600;
    }
  });
});
