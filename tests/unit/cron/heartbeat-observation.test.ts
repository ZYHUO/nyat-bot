import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { TickTask } from '../../../src/cron/heartbeat.js';

const { store, redis, workload, logger } = vi.hoisted(() => {
  const store = new Map<string, string>();
  return { store, redis: {
    status: 'ready',
    get: vi.fn(async (key: string) => store.get(key) ?? null),
    set: vi.fn(async (key: string, value: string) => { store.set(key, value); return 'OK'; }),
    mget: vi.fn(async (...keys: string[]) => keys.map((key) => store.get(key) ?? null)),
  }, workload: vi.fn((_kind: string, fn: () => unknown) => fn()),
  logger: { info: vi.fn(), debug: vi.fn(), warn: vi.fn(), error: vi.fn() } };
});
vi.mock('../../../src/db/redis.js', () => ({ getRedis: () => redis }));
vi.mock('../../../src/env.js', () => ({ env: () => ({}) }));
vi.mock('../../../src/shared/logger.js', () => ({ logger }));
vi.mock('../../../src/ai/workload.js', () => ({ runWithAiWorkload: workload }));

import { drainHeartbeat, getTickObservations, nextTickDueAt, registerTickTask, scanOnceForTest, startHeartbeat, stopHeartbeat } from '../../../src/cron/heartbeat.js';

const seconds = (iso: string) => Date.parse(iso) / 1000;
const daily = (hour: number): TickTask => ({ name: 'diary', dailyAt: { hour, minute: 0 }, run: async () => {} });

describe('Beijing scheduler epoch calculation', () => {
  it('spreads never-run interval tasks after activation without inventing execution history', () => {
    const epoch = seconds('2026-11-14T16:00:00Z');
    const task: TickTask = { name: 'learner-scan', everySec: 3600, run: async () => {} };
    const due = nextTickDueAt(task, epoch + 1, 0, epoch)!;
    expect(due).toBeGreaterThanOrEqual(epoch + 30);
    expect(due).toBeLessThan(epoch + 930);
    expect(nextTickDueAt(task, epoch + 20, 0, epoch)).toBe(due);
    expect(nextTickDueAt(task, epoch + 3600, epoch + 1, epoch)).toBe(epoch + 3601);
    expect(nextTickDueAt({ ...task, everySec: 10 }, epoch, 0, epoch)).toBe(epoch + 10);
  });

  it('skips pre-activation daily/weekly slots and retains slots after activation', () => {
    const epoch = seconds('2026-11-15T23:00:01Z'); // Monday Beijing 07:00:01.
    const week: TickTask = { name: 'weekly', weeklyAt: { day: 1, hour: 7, minute: 0 }, run: async () => {} };
    expect(nextTickDueAt(daily(7), epoch + 1, 0, epoch)).toBe(seconds('2026-11-16T23:00:00Z'));
    expect(nextTickDueAt(daily(23), epoch + 1, 0, epoch)).toBe(seconds('2026-11-16T15:00:00Z'));
    expect(nextTickDueAt(week, epoch + 1, 0, epoch)).toBe(seconds('2026-11-22T23:00:00Z'));
  });

  it('maps Beijing 07:00 to previous UTC date 23:00, including both sides of the boundary', () => {
    const due = seconds('2026-11-14T23:00:00Z');
    expect(nextTickDueAt(daily(7), due - 1, 0)).toBe(due);
    expect(nextTickDueAt(daily(7), due, 0)).toBe(due);
    expect(nextTickDueAt(daily(7), due + 60, 0)).toBe(due);
    expect(nextTickDueAt(daily(7), due + 60, due)).toBe(due + 86400);
  });
  it('maps Beijing 23:00 to UTC 15:00 and rolls into a new Beijing date at UTC 16:00', () => {
    const due = seconds('2026-11-14T15:00:00Z');
    expect(nextTickDueAt(daily(23), due - 1, 0)).toBe(due);
    expect(nextTickDueAt(daily(23), due + 1, due)).toBe(due + 86400);
    expect(nextTickDueAt(daily(7), seconds('2026-11-14T16:00:00Z'), due)).toBe(seconds('2026-11-14T23:00:00Z'));
  });
  it('uses the Beijing weekday across Sunday UTC / Monday Beijing and rolls completed weekly jobs', () => {
    const task: TickTask = { name: 'weekly', weeklyAt: { day: 1, hour: 7, minute: 0 }, run: async () => {} };
    const due = seconds('2026-11-15T23:00:00Z');
    expect(nextTickDueAt(task, seconds('2026-11-15T15:59:59Z'), 0)).toBe(due);
    expect(nextTickDueAt(task, seconds('2026-11-15T16:00:00Z'), 0)).toBe(due);
    expect(nextTickDueAt(task, due, due)).toBe(due + 7 * 86400);
  });
});

describe('heartbeat runtime observations', () => {
  beforeEach(() => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date('2026-11-14T22:59:59Z'));
    stopHeartbeat(); store.clear(); redis.status = 'ready'; vi.clearAllMocks();
    redis.get.mockImplementation(async (key: string) => store.get(key) ?? null);
    redis.set.mockImplementation(async (key: string, value: string) => { store.set(key, value); return 'OK'; });
  });
  afterEach(() => { stopHeartbeat(); vi.useRealTimers(); });

  it('records explicit skips and duration; void callbacks mean completed, and background context wraps execution', async () => {
    registerTickTask({ name: 'skipper', everySec: 60, run: async () => ({ status: 'skipped', reason: 'no_evidence' }) });
    registerTickTask({ name: 'void', everySec: 60, run: async () => {} });
    startHeartbeat(); await scanOnceForTest(); await vi.advanceTimersByTimeAsync(0);
    const observations = await getTickObservations();
    expect(observations[0]).toMatchObject({ result: 'skipped', reason: 'no_evidence', running: false, durationMs: 0 });
    expect(observations[1]).toMatchObject({ result: 'completed', reason: null });
    expect(observations[0]?.nextRunAt).toBe(Date.now() + 60_000);
    expect(workload).toHaveBeenCalledWith('background', expect.any(Function));
  });

  it('records failures without exporting exception text and projects persisted data after restart', async () => {
    registerTickTask({ name: 'failure', everySec: 60, run: async () => { throw new Error('secret-token-in-error'); } });
    startHeartbeat(); await scanOnceForTest(); await vi.advanceTimersByTimeAsync(0);
    expect((await getTickObservations())[0]).toMatchObject({ result: 'failed', running: false });
    expect(JSON.stringify(await getTickObservations())).not.toContain('secret-token');
    stopHeartbeat();
    store.set('xxb:tick:status:failure', JSON.stringify({ lastStartedAt: 10, result: 'failed', reason: 'secret-token', apiKey: 'secret-token' }));
    registerTickTask({ name: 'failure', everySec: 60, run: async () => {} });
    const persisted = await getTickObservations();
    expect(persisted[0]).toMatchObject({ lastStartedAt: 10, result: 'failed', reason: null, nextRunAt: null });
    expect(JSON.stringify(persisted)).not.toContain('secret-token');
  });

  it('aborts a cooperative timed-out task, records failure, and releases the overlap lock only after settlement', async () => {
    let firstSignal: AbortSignal | undefined;
    const run = vi.fn((signal: AbortSignal) => {
      if (run.mock.calls.length > 1) return Promise.resolve();
      firstSignal = signal;
      return new Promise<void>((_resolve, reject) => {
        signal.addEventListener('abort', () => reject(signal.reason), { once: true });
      });
    });
    registerTickTask({ name: 'slow', everySec: 1, run }); startHeartbeat();
    await scanOnceForTest(); await vi.advanceTimersByTimeAsync(0);
    const dispatched = store.get('xxb:tick:lastrun:slow');
    expect(firstSignal?.aborted).toBe(false);
    await vi.advanceTimersByTimeAsync(300_001);
    expect(firstSignal?.aborted).toBe(true);
    expect(firstSignal?.reason).toMatchObject({ message: 'cron_timeout' });
    expect((await getTickObservations())[0]).toMatchObject({ running: false, timedOut: true, result: 'failed', reason: 'timeout' });
    await vi.advanceTimersByTimeAsync(1); await scanOnceForTest(); await vi.advanceTimersByTimeAsync(0);
    expect(run).toHaveBeenCalledTimes(2);
    expect(store.get('xxb:tick:lastrun:slow')).not.toBe(dispatched);
    expect((await getTickObservations())[0]).toMatchObject({ running: false, timedOut: false, result: 'completed' });
  });

  it('marks a non-cooperative timeout unknown and retains its overlap lock', async () => {
    let finish!: () => void;
    const run = vi.fn(() => new Promise<void>((resolve) => { finish = resolve; }));
    registerTickTask({ name: 'slow-body', everySec: 1, run }); startHeartbeat();
    await scanOnceForTest(); await vi.advanceTimersByTimeAsync(301_001);
    expect(run).toHaveBeenCalledTimes(1);
    expect((await getTickObservations())[0]).toMatchObject({ running: true, timedOut: true, result: 'unknown', reason: 'timeout' });
    await scanOnceForTest(); await vi.advanceTimersByTimeAsync(0);
    expect(run).toHaveBeenCalledTimes(1);
    finish();
  });

  it('bounds shutdown for a non-cooperative body and reports its unknown state', async () => {
    let finish!: () => void;
    let signal: AbortSignal | undefined;
    registerTickTask({ name: 'hung-shutdown', everySec: 60, run: (incoming) => {
      signal = incoming;
      return new Promise<void>((resolve) => { finish = resolve; });
    } });
    startHeartbeat(); await scanOnceForTest(); await vi.advanceTimersByTimeAsync(0);
    let drained = false;
    const draining = drainHeartbeat().then((result) => { drained = true; return result; });
    await vi.advanceTimersByTimeAsync(0);
    expect(signal?.aborted).toBe(true);
    expect(signal?.reason).toMatchObject({ message: 'cron_shutdown' });
    await vi.advanceTimersByTimeAsync(9_999);
    expect(drained).toBe(false);
    await vi.advanceTimersByTimeAsync(1);
    await expect(draining).resolves.toEqual({ drained: false, pending: ['hung-shutdown'],
      tasks: [{ name: 'hung-shutdown', result: 'unknown', reason: 'shutdown', timedOut: false }] });
    finish(); await vi.advanceTimersByTimeAsync(0);
  });

  it('lets a cooperative shutdown body settle and reports a completed drain', async () => {
    registerTickTask({ name: 'cooperative-shutdown', everySec: 60, run: (signal) => new Promise<void>((resolve) => {
      signal.addEventListener('abort', () => resolve(), { once: true });
    }) });
    startHeartbeat(); await scanOnceForTest(); await vi.advanceTimersByTimeAsync(0);
    await expect(drainHeartbeat()).resolves.toEqual({ drained: true, pending: [],
      tasks: [{ name: 'cooperative-shutdown', result: 'completed', reason: null, timedOut: false }] });
  });

  it('does not enqueue telemetry when Redis is offline and explicitly reports unknown history', async () => {
    registerTickTask(daily(7)); startHeartbeat(); redis.status = 'reconnecting';
    const data = await getTickObservations();
    expect(redis.mget).not.toHaveBeenCalled();
    expect(data[0]).toMatchObject({ historyAvailable: false, nextRunAt: null });
  });

  it('does not dispatch a stale due-check after stop or drain captures active work', async () => {
    let release!: (value: null) => void;
    redis.get.mockImplementationOnce(() => new Promise<null>((resolve) => { release = resolve; }));
    const run = vi.fn(async () => {});
    registerTickTask({ name: 'stale-scan', everySec: 1, run });
    const scanning = scanOnceForTest();
    stopHeartbeat();
    release(null); await scanning;
    expect(run).not.toHaveBeenCalled();
  });

  it('cancels the initial delayed scan on stop', async () => {
    const run = vi.fn(async () => {});
    registerTickTask({ name: 'stopped', everySec: 1, run }); startHeartbeat(); stopHeartbeat();
    registerTickTask({ name: 'new-but-not-started', everySec: 1, run });
    await vi.advanceTimersByTimeAsync(10_000);
    expect(run).not.toHaveBeenCalled();
  });

  it('skips a non-idempotent task and warns when lastRun cannot be read', async () => {
    redis.get.mockRejectedValueOnce(new Error('redis down'));
    const run = vi.fn(async () => {});
    registerTickTask({ name: 'non-idempotent', everySec: 60, run });
    startHeartbeat(); await scanOnceForTest(); await vi.advanceTimersByTimeAsync(0);
    expect(run).not.toHaveBeenCalled();
    expect(logger.warn).toHaveBeenCalledWith({ name: 'non-idempotent' }, expect.stringContaining('lastRun unreadable'));
  });

  it('lets a retry-safe task proceed when lastRun is unreadable, with a warning', async () => {
    redis.get.mockRejectedValueOnce(new Error('redis down'));
    const run = vi.fn(async () => {});
    registerTickTask({ name: 'safe-read', everySec: 60, retrySafe: true, run });
    startHeartbeat(); await scanOnceForTest(); await vi.advanceTimersByTimeAsync(0);
    expect(run).toHaveBeenCalledTimes(1);
    expect(logger.warn).toHaveBeenCalledWith({ name: 'safe-read' }, expect.stringContaining('retry-safe task proceeding'));
  });

  it('skips a non-idempotent task and warns when lastRun cannot be written', async () => {
    redis.set.mockRejectedValueOnce(new Error('redis write down'));
    const run = vi.fn(async () => {});
    registerTickTask({ name: 'non-idempotent-write', everySec: 60, run });
    startHeartbeat(); await scanOnceForTest(); await vi.advanceTimersByTimeAsync(0);
    expect(run).not.toHaveBeenCalled();
    expect(logger.warn).toHaveBeenCalledWith({ name: 'non-idempotent-write' }, expect.stringContaining('lastRun write failed'));
  });

  it('treats a corrupt lastRun value as unknown rather than never_run', async () => {
    store.set('xxb:tick:lastrun:corrupt', 'not-a-number');
    const run = vi.fn(async () => {});
    registerTickTask({ name: 'corrupt', everySec: 60, run });
    startHeartbeat(); await scanOnceForTest(); await vi.advanceTimersByTimeAsync(0);
    expect(run).not.toHaveBeenCalled();
    expect(logger.warn).toHaveBeenCalledWith({ name: 'corrupt' }, expect.stringContaining('lastRun unreadable'));
  });
});
