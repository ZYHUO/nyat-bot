import { beforeEach, describe, expect, it, vi } from 'vitest';

const shared = vi.hoisted(() => ({ values: new Map<string, { value: string; expires: number }>(), fail: false }));
vi.mock('../../../src/db/redis.js', () => ({ getRedis: () => ({
  set: async (key: string, value: string, mode: string, ttl: number) => {
    if (shared.fail) throw new Error('redis unavailable');
    if (mode !== 'PX') throw new Error('unexpected ttl mode');
    shared.values.set(key, { value, expires: Date.now() + ttl }); return 'OK';
  },
  get: async (key: string) => {
    if (shared.fail) throw new Error('redis unavailable');
    const row = shared.values.get(key);
    if (!row || row.expires <= Date.now()) { shared.values.delete(key); return null; }
    return row.value;
  },
  del: async (key: string) => { if (shared.fail) throw new Error('redis unavailable'); return Number(shared.values.delete(key)); },
}) }));

const denial = new Error('400 Bad Request: not enough rights to send text messages to the chat');

describe('Telegram text denial shared cache', () => {
  beforeEach(() => { shared.values.clear(); shared.fail = false; vi.useRealTimers(); vi.resetModules(); });

  it('shares denials across worker-local caches and survives module restart', async () => {
    const workerA = await import('../../../src/bot/sender/text-rights.js');
    await workerA.noteTelegramTextRejection(-100, denial);
    vi.resetModules();
    const workerB = await import('../../../src/bot/sender/text-rights.js');
    expect(workerB.telegramTextDenied(-100)).toBe(false);
    expect(await workerB.isTelegramTextDenied(-100)).toBe(true);
  });

  it('expires after fifteen minutes and clears both shared and local state', async () => {
    vi.useFakeTimers();
    const rights = await import('../../../src/bot/sender/text-rights.js');
    await rights.noteTelegramTextRejection(-100, denial);
    expect(await rights.isTelegramTextDenied(-100)).toBe(true);
    vi.advanceTimersByTime(900_000);
    expect(await rights.isTelegramTextDenied(-100)).toBe(false);
    await rights.noteTelegramTextRejection(-100, denial);
    await rights.clearTelegramTextDenial(-100);
    expect(await rights.isTelegramTextDenied(-100)).toBe(false);
  });

  it('falls back to the in-process denial when Redis reads or writes fail', async () => {
    shared.fail = true;
    const rights = await import('../../../src/bot/sender/text-rights.js');
    await rights.noteTelegramTextRejection(-100, denial);
    expect(rights.telegramTextDenied(-100)).toBe(true);
    expect(await rights.isTelegramTextDenied(-100)).toBe(true);
    await rights.clearTelegramTextDenial(-100);
    expect(rights.telegramTextDenied(-100)).toBe(false);
  });
});
