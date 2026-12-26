import { randomUUID } from 'node:crypto';
import { lstatSync, mkdirSync, readFileSync, renameSync, rmdirSync, unlinkSync, writeFileSync } from 'node:fs';
import { rmSync } from 'node:fs';
import { logger } from '../shared/logger.js';

interface LockOwner {
  pid: number;
  startTime: string;
  token: string;
  createdAt: string;
}

export interface AuthorityLock {
  release: () => void;
}

function procStartTime(pid: number): string | null {
  try {
    const stat = readFileSync(`/proc/${pid}/stat`, 'utf8');
    const end = stat.lastIndexOf(')');
    if (end < 0) return null;
    const fields = stat.slice(end + 2).trim().split(/\s+/);
    return fields[19] ?? null;
  } catch {
    return null;
  }
}

function readOwner(lockDir: string): LockOwner | null {
  try {
    const ownerPath = `${lockDir}/owner.json`;
    const info = lstatSync(ownerPath);
    if (!info.isFile() || info.isSymbolicLink() || info.size > 4096) return null;
    const value = JSON.parse(readFileSync(ownerPath, 'utf8')) as Partial<LockOwner>;
    if (!Number.isSafeInteger(value.pid) || (value.pid ?? 0) <= 0) return null;
    if (typeof value.startTime !== 'string' || !/^\d+$/.test(value.startTime)) return null;
    if (typeof value.token !== 'string' || !value.token) return null;
    return value as LockOwner;
  } catch {
    return null;
  }
}

function ownerAlive(owner: LockOwner): boolean {
  try {
    process.kill(owner.pid, 0);
    return procStartTime(owner.pid) === owner.startTime;
  } catch {
    return false;
  }
}

function removeStaleLock(lockDir: string): void {
  const stalePath = `${lockDir}.stale-${Date.now()}-${process.pid}`;
  renameSync(lockDir, stalePath);
  logger.warn({ lockDir, stalePath }, 'Removed stale authority lock');
  rmSync(stalePath, { recursive: true, force: true });
}

/** Atomic mkdir lock for the single SQLite/NyatDB authority writer. */
export function acquireAuthorityLock(dbPath: string): AuthorityLock | undefined {
  if (dbPath === ':memory:') return undefined;
  const lockDir = `${dbPath}.authority.lock`;
  for (let attempt = 0; attempt < 3; attempt++) {
    try {
      mkdirSync(lockDir, { mode: 0o700 });
      const owner: LockOwner = {
        pid: process.pid,
        startTime: procStartTime(process.pid) ?? '0',
        token: randomUUID(),
        createdAt: new Date().toISOString(),
      };
      try {
        writeFileSync(`${lockDir}/owner.json`, JSON.stringify(owner), { flag: 'wx', mode: 0o600 });
      } catch (error) {
        rmdirSync(lockDir);
        throw error;
      }
      let released = false;
      return {
        release(): void {
          if (released) return;
          released = true;
          try {
            const current = readOwner(lockDir);
            if (current?.token !== owner.token) return;
            unlinkSync(`${lockDir}/owner.json`);
            rmdirSync(lockDir);
          } catch (error) {
            logger.warn({ err: error, lockDir }, 'Authority lock release failed; next boot will recover it');
          }
        },
      };
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error;
      const info = lstatSync(lockDir);
      if (info.isSymbolicLink() || !info.isDirectory()) {
        throw new Error(`Authority lock path is not a trusted directory: ${lockDir}`);
      }
      const owner = readOwner(lockDir);
      if (owner && ownerAlive(owner)) {
        throw new Error(`Authority database is already locked by pid ${owner.pid}`);
      }
      logger.warn({ lockDir, owner }, 'Authority lock has no live owner');
      removeStaleLock(lockDir);
    }
  }
  throw new Error(`Could not acquire authority lock: ${lockDir}`);
}
