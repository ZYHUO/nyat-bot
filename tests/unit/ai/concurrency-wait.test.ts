import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  __resetConcurrencyForTest,
  acquireConcurrency,
  activeConcurrency,
  CONCURRENCY_MAX_WAIT_MS,
} from '../../../src/ai/concurrency.js';
import { renderMetrics, resetMetrics } from '../../../src/metrics/registry.js';
import { logger } from '../../../src/shared/logger.js';

vi.mock('../../../src/shared/logger.js', () => ({
  logger: { warn: vi.fn(), info: vi.fn(), debug: vi.fn(), error: vi.fn() },
}));

beforeEach(() => {
  __resetConcurrencyForTest();
  resetMetrics();
  vi.mocked(logger.warn).mockClear();
});

afterEach(() => {
  vi.useRealTimers();
  __resetConcurrencyForTest();
  resetMetrics();
});

describe('account concurrency queue timeout', () => {
  it('hashes account bucket labels in metrics and timeout logs', async () => {
    vi.useFakeTimers();
    const secret = 'sk-live-super-secret-account-credential';
    const key = `https://provider.example/v1|${secret}`;
    const release = await acquireConcurrency(key, 1);
    const waiting = acquireConcurrency(key, 1).catch(() => undefined);
    await vi.advanceTimersByTimeAsync(CONCURRENCY_MAX_WAIT_MS);
    await waiting;

    const metrics = renderMetrics();
    const logged = JSON.stringify(vi.mocked(logger.warn).mock.calls);
    expect(metrics).not.toContain(secret);
    expect(logged).not.toContain(secret);
    expect(metrics).toMatch(/bucket="[a-f0-9]{16}"/);
    expect(logged).toMatch(/[a-f0-9]{16}/);
    release();
  });

  it('waits 8000ms and reports local busy without releasing another call’s slot', async () => {
    vi.useFakeTimers();
    const release = await acquireConcurrency('test-account', 1);
    const waiting = acquireConcurrency('test-account', 1).then(() => 'admitted', (error: unknown) => error);
    await vi.advanceTimersByTimeAsync(CONCURRENCY_MAX_WAIT_MS - 1);
    expect(CONCURRENCY_MAX_WAIT_MS).toBe(8000);
    expect(await Promise.race([waiting, Promise.resolve('pending')])).toBe('pending');
    await vi.advanceTimersByTimeAsync(1);
    expect(await waiting).toMatchObject({ code: 'AI_CONCURRENCY_BUSY' });
    release();
    expect(activeConcurrency('test-account')).toBe(0);
    const next = await acquireConcurrency('test-account', 1);
    next();
    expect(activeConcurrency('test-account')).toBe(0);
  });

  it('does not leak a slot when timeout fires at the same tick as release()', async () => {
    vi.useFakeTimers();
    const release1 = await acquireConcurrency('race-account', 1);
    const waiting = acquireConcurrency('race-account', 1).then(() => 'admitted', (error: unknown) => error);
    setTimeout(() => release1(), CONCURRENCY_MAX_WAIT_MS);
    await vi.advanceTimersByTimeAsync(CONCURRENCY_MAX_WAIT_MS);
    await waiting;
    // After holder releases, no ghost active count may remain.
    expect(activeConcurrency('race-account')).toBe(0);
    const release2 = await acquireConcurrency('race-account', 1);
    expect(activeConcurrency('race-account')).toBe(1);
    release2();
    expect(activeConcurrency('race-account')).toBe(0);
  });

  it('makes release() idempotent so double release cannot corrupt active count', async () => {
    const release1 = await acquireConcurrency('idem-account', 2);
    const release2 = await acquireConcurrency('idem-account', 2);
    expect(activeConcurrency('idem-account')).toBe(2);
    release1();
    release1();
    expect(activeConcurrency('idem-account')).toBe(1);
    release2();
    release2();
    expect(activeConcurrency('idem-account')).toBe(0);
  });

  it('skips timed-out waiter and passes the slot cleanly to the next live waiter', async () => {
    vi.useFakeTimers();
    const release1 = await acquireConcurrency('handoff-account', 1);
    const waiter1 = acquireConcurrency('handoff-account', 1).then(() => 'w1', (error: unknown) => error);
    await vi.advanceTimersByTimeAsync(4000);
    const waiter2 = acquireConcurrency('handoff-account', 1);
    await vi.advanceTimersByTimeAsync(4000);
    expect(await waiter1).toMatchObject({ code: 'AI_CONCURRENCY_BUSY' });
    release1();
    const release2 = await waiter2;
    expect(activeConcurrency('handoff-account')).toBe(1);
    release2();
    expect(activeConcurrency('handoff-account')).toBe(0);
  });
});
