import { mkdtempSync, mkdirSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';

vi.mock('../../../src/shared/logger.js', () => ({
  logger: { warn: vi.fn(), info: vi.fn(), debug: vi.fn(), error: vi.fn() },
}));

import { acquireAuthorityLock } from '../../../src/db/authority-lock.js';

const roots: string[] = [];
function tempDb(): string {
  const root = mkdtempSync(join(tmpdir(), 'nyat-authority-'));
  roots.push(root);
  return join(root, 'authority.db');
}

afterEach(() => {
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});

describe('SQLite authority lock', () => {
  it('allows one live owner and releases idempotently', () => {
    const db = tempDb();
    const first = acquireAuthorityLock(db)!;
    expect(() => acquireAuthorityLock(db)).toThrow(/already locked by pid/);
    first.release();
    first.release();
    const second = acquireAuthorityLock(db)!;
    second.release();
  });

  it('recovers a stale lock left by a dead process', () => {
    const db = tempDb();
    const lockDir = `${db}.authority.lock`;
    mkdirSync(lockDir, { mode: 0o700 });
    writeFileSync(join(lockDir, 'owner.json'), JSON.stringify({
      pid: 99999999,
      startTime: '0',
      token: 'dead-owner',
      createdAt: new Date().toISOString(),
    }), { mode: 0o600 });
    const lock = acquireAuthorityLock(db)!;
    lock.release();
  });

  it('rejects a symlink at the lock path', () => {
    const db = tempDb();
    const target = `${db}.target`;
    mkdirSync(target);
    symlinkSync(target, `${db}.authority.lock`);
    expect(() => acquireAuthorityLock(db)).toThrow(/not a trusted directory/);
  });

  it('does not lock in-memory test databases', () => {
    expect(acquireAuthorityLock(':memory:')).toBeUndefined();
  });
});
