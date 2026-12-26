import { describe, expect, it, vi } from 'vitest';
import { CooldownTracker } from '../../../src/ai/cooldown.js';
import type Redis from 'ioredis';

function tracker() {
  const redis = { incr: vi.fn(), expire: vi.fn(), set: vi.fn(), del: vi.fn() };
  return { redis, cooldown: new CooldownTracker(redis as unknown as Redis) };
}

describe('local concurrency busy is not a model failure', () => {
  it('does not increment, expire, or trip breaker state', async () => {
    const { redis, cooldown } = tracker();
    expect(await cooldown.recordFailure('model', 'AI_CONCURRENCY_BUSY')).toBe(false);
    expect(redis.incr).not.toHaveBeenCalled();
    expect(redis.expire).not.toHaveBeenCalled();
    expect(redis.set).not.toHaveBeenCalled();
  });

  it('still counts remote failures', async () => {
    const { redis, cooldown } = tracker();
    redis.incr.mockResolvedValue(1);
    expect(await cooldown.recordFailure('model', 'AI_ERROR')).toBe(false);
    expect(redis.incr).toHaveBeenCalledWith('xxb:circuit:fail:model');
    expect(redis.expire).toHaveBeenCalledWith('xxb:circuit:fail:model', 86400);
  });
});
