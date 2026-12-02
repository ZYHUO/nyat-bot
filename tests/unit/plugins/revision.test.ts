import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const redis = vi.hoisted(() => ({ values: new Map<string, string>(), get: vi.fn(), incr: vi.fn() }));
vi.mock('../../../src/db/redis.js', () => ({ getRedis: () => redis }));
vi.mock('../../../src/shared/logger.js', () => ({ logger: { warn: vi.fn(), info: vi.fn(), debug: vi.fn(), error: vi.fn() } }));

import { publishPluginRevision, startPluginReloadListener } from '../../../src/plugins/revision.js';

beforeEach(() => {
  vi.useFakeTimers();
  redis.values.clear();
  redis.get.mockReset().mockImplementation(async (key: string) => redis.values.get(key) ?? null);
  redis.incr.mockReset().mockImplementation(async (key: string) => {
    const next = Number(redis.values.get(key) ?? '0') + 1;
    redis.values.set(key, String(next));
    return next;
  });
});
afterEach(() => { vi.useRealTimers(); });

describe('plugin cross-process revision', () => {
  it('publishes a monotonic revision', async () => {
    await expect(publishPluginRevision()).resolves.toBe(1);
    await expect(publishPluginRevision()).resolves.toBe(2);
    expect(redis.values.get('xxb:plugins:revision')).toBe('2');
  });

  it('reloads on revision changes and stops polling', async () => {
    redis.values.set('xxb:plugins:revision', '1');
    const reload = vi.fn(async () => undefined);
    const stop = startPluginReloadListener(reload);
    await vi.advanceTimersByTimeAsync(0);
    expect(reload).toHaveBeenCalledOnce();
    redis.values.set('xxb:plugins:revision', '2');
    await vi.advanceTimersByTimeAsync(2000);
    expect(reload).toHaveBeenCalledTimes(2);
    stop();
    redis.values.set('xxb:plugins:revision', '3');
    await vi.advanceTimersByTimeAsync(4000);
    expect(reload).toHaveBeenCalledTimes(2);
  });

  it('reloads an initial zero revision and retries it after failure', async () => {
    const reload = vi.fn()
      .mockRejectedValueOnce(new Error('initial preload failure'))
      .mockResolvedValue(undefined);
    const stop = startPluginReloadListener(reload);
    await vi.advanceTimersByTimeAsync(0);
    expect(reload).toHaveBeenCalledOnce();
    await vi.advanceTimersByTimeAsync(2000);
    expect(reload).toHaveBeenCalledTimes(2);
    await vi.advanceTimersByTimeAsync(2000);
    expect(reload).toHaveBeenCalledTimes(2);
    stop();
  });

  it('retries the same revision after a transient reload failure', async () => {
    redis.values.set('xxb:plugins:revision', '1');
    const reload = vi.fn()
      .mockRejectedValueOnce(new Error('transient reload failure'))
      .mockResolvedValue(undefined);
    const stop = startPluginReloadListener(reload);
    await vi.advanceTimersByTimeAsync(0);
    expect(reload).toHaveBeenCalledOnce();
    await vi.advanceTimersByTimeAsync(2000);
    expect(reload).toHaveBeenCalledTimes(2);
    stop();
  });
});
