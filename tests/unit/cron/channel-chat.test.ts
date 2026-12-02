import { beforeEach, describe, expect, it, vi } from 'vitest';

const { config, store, ttls, flags, getChat } = vi.hoisted(() => ({
  config: {
    CHANNEL_CHAT_ENABLED: false,
    DREAM_JOURNAL_CHAT_ID: 0,
    CHANNEL_CHAT_DAILY_MAX: 3,
    CHANNEL_CHAT_MIN_INTERVAL_SEC: 4 * 3600,
  },
  store: new Map<string, string>(),
  ttls: new Map<string, number>(),
  flags: { failHoldWrites: false, loseCommitReplyOnce: false },
  getChat: vi.fn(),
}));
vi.mock('../../../src/env.js', () => ({ env: () => config }));
vi.mock('../../../src/bot/bot.js', () => ({ getBot: () => ({ api: { getChat } }) }));
vi.mock('../../../src/db/redis.js', () => ({
  getRedis: () => ({
    get: async (key: string) => store.get(key) ?? null,
    set: async (key: string, value: string, ...args: Array<string | number>) => {
      if (flags.failHoldWrites && key === 'xxb:channel_chat:accounting_hold') throw new Error('hold write unavailable');
      if (args.includes('NX') && store.has(key)) return null;
      store.set(key, value);
      return 'OK';
    },
    incr: async (key: string) => {
      const next = (parseInt(store.get(key) ?? '0', 10) || 0) + 1;
      store.set(key, String(next));
      return next;
    },
    expire: async () => 1,
    eval: async (script: string, keyCount: number, ...args: string[]) => {
      const keys = args.slice(0, keyCount);
      const values = args.slice(keyCount);
      if (script.includes('incr')) {
        if (store.get(keys[0]!) !== values[0]) return 0;
        store.set(keys[1]!, values[1]!);
        const count = (parseInt(store.get(keys[2]!) ?? '0', 10) || 0) + 1;
        store.set(keys[2]!, String(count));
        store.delete(keys[0]!);
        if (keys[3]) store.set(keys[3]!, values[1]!);
        if (flags.loseCommitReplyOnce) {
          flags.loseCommitReplyOnce = false;
          throw new Error('lost commit reply');
        }
        return 1;
      }
      if (script.includes('expire')) {
        if (store.get(keys[0]!) !== values[0]) return 0;
        ttls.set(keys[0]!, Number(values[1]));
        return 1;
      }
      if (store.get(keys[0]!) === values[0]) {
        store.delete(keys[0]!);
        return 1;
      }
      return 0;
    },
  }),
}));

import {
  CHANNEL_DAY_COUNT_PREFIX,
  CHANNEL_LAST_POST_KEY,
  CHANNEL_RESERVATION_KEY,
  CHANNEL_ACCOUNTING_HOLD_KEY,
  commitChannelPost,
  evaluateChannelGate,
  holdChannelAccounting,
  normalizeChannelChatId,
  readChannelPosture,
  recordChannelPost,
  releaseChannelPost,
  reserveChannelPost,
  resolveChannelChatId,
  resolveConfiguredChannelChatId,
  resolveConfiguredDestination,
  resolveVerifiedChannelChatId,
  shanghaiDayStamp,
} from '../../../src/cron/channel-chat.js';

const LIMITS = { dailyMax: 3, minIntervalSec: 4 * 3600 };
const NOW = 1_700_000_000;

beforeEach(() => {
  store.clear();
  ttls.clear();
  flags.failHoldWrites = false;
  flags.loseCommitReplyOnce = false;
  config.CHANNEL_CHAT_ENABLED = false;
  config.DREAM_JOURNAL_CHAT_ID = 0;
});

describe('resolveChannelChatId —— 频道成为目标的总闸', () => {
  it('configured destination identity remains available while disabled for group-path exclusion', () => {
    config.DREAM_JOURNAL_CHAT_ID = 3954993432;
    config.CHANNEL_CHAT_ENABLED = false;
    expect(resolveConfiguredChannelChatId()).toBe(-1003954993432);
  });

  it('开关关闭时永远为 null（配了频道 id 也不行）', () => {
    config.DREAM_JOURNAL_CHAT_ID = 3954993432;
    config.CHANNEL_CHAT_ENABLED = false;
    expect(resolveChannelChatId()).toBeNull();
  });

  it('开启 + 正数 id 规范化为 -100 频道 id', () => {
    config.CHANNEL_CHAT_ENABLED = true;
    config.DREAM_JOURNAL_CHAT_ID = 3954993432;
    expect(resolveChannelChatId()).toBe(-1003954993432);
  });

  it('开启 + 已是负数 id 原样通过', () => {
    config.CHANNEL_CHAT_ENABLED = true;
    config.DREAM_JOURNAL_CHAT_ID = -1003954993432;
    expect(resolveChannelChatId()).toBe(-1003954993432);
  });

  it('开启但没配日记频道（0）时为 null', () => {
    config.CHANNEL_CHAT_ENABLED = true;
    config.DREAM_JOURNAL_CHAT_ID = 0;
    expect(resolveChannelChatId()).toBeNull();
  });

  it('resolves configured destination type independently of channel enablement', async () => {
    config.DREAM_JOURNAL_CHAT_ID = 3954993432;
    config.CHANNEL_CHAT_ENABLED = false;
    getChat.mockResolvedValueOnce({ type: 'channel' });
    await expect(resolveConfiguredDestination()).resolves.toEqual({ id: -1003954993432, kind: 'channel' });
    getChat.mockResolvedValueOnce({ type: 'supergroup' });
    await expect(resolveConfiguredDestination()).resolves.toEqual({ id: -1003954993432, kind: 'group' });
    getChat.mockRejectedValueOnce(new Error('chat unavailable'));
    await expect(resolveConfiguredDestination()).resolves.toEqual({ id: -1003954993432, kind: 'unknown' });
  });

  it('verifies that the configured destination is actually a Telegram channel', async () => {
    config.CHANNEL_CHAT_ENABLED = true;
    config.DREAM_JOURNAL_CHAT_ID = 3954993432;
    getChat.mockResolvedValueOnce({ type: 'channel' });
    await expect(resolveVerifiedChannelChatId()).resolves.toBe(-1003954993432);
    getChat.mockResolvedValueOnce({ type: 'group' });
    await expect(resolveVerifiedChannelChatId()).resolves.toBeNull();
    getChat.mockRejectedValueOnce(new Error('chat unavailable'));
    await expect(resolveVerifiedChannelChatId()).resolves.toBeNull();
  });

  it('normalize 与日记发布同口径', () => {
    expect(normalizeChannelChatId(3954993432)).toBe(-1003954993432);
    expect(normalizeChannelChatId(-1003954993432)).toBe(-1003954993432);
    expect(normalizeChannelChatId(0)).toBe(0);
  });
});

describe('evaluateChannelGate —— 每日上限与最小间隔', () => {
  it('从未发过、今日 0 条 → 放行', () => {
    expect(evaluateChannelGate({ lastPostAtSec: null, postsToday: 0 }, NOW, LIMITS)).toEqual({ allowed: true });
  });

  it('今日达到上限 → daily_cap 否决（哪怕间隔早够了）', () => {
    const result = evaluateChannelGate({ lastPostAtSec: NOW - 86400, postsToday: 3 }, NOW, LIMITS);
    expect(result).toMatchObject({ allowed: false, reason: 'daily_cap' });
  });

  it('距上次发帖不足最小间隔 → min_interval 否决并给出 retryAfter', () => {
    const result = evaluateChannelGate({ lastPostAtSec: NOW - 3600, postsToday: 1 }, NOW, LIMITS);
    expect(result).toMatchObject({ allowed: false, reason: 'min_interval', retryAfterSec: 3 * 3600 });
  });

  it('间隔刚好达到最小值 → 放行', () => {
    expect(evaluateChannelGate({ lastPostAtSec: NOW - 4 * 3600, postsToday: 1 }, NOW, LIMITS)).toEqual({ allowed: true });
  });

  it('上限减一且间隔够 → 放行', () => {
    expect(evaluateChannelGate({ lastPostAtSec: NOW - 5 * 3600, postsToday: 2 }, NOW, LIMITS)).toEqual({ allowed: true });
  });
});

describe('atomic channel reservation', () => {
  it('allows only one in-flight channel post', async () => {
    const first = await reserveChannelPost(NOW, LIMITS);
    expect(first.allowed).toBe(true);
    expect(await reserveChannelPost(NOW, LIMITS)).toMatchObject({ allowed: false, reason: 'min_interval' });
  });

  it('commits posture and clears the reservation after a successful send', async () => {
    const reserved = await reserveChannelPost(NOW, LIMITS);
    if (!reserved.allowed) throw new Error('expected reservation');
    expect(await commitChannelPost(reserved.reservation)).toBe(true);
    expect(store.get(CHANNEL_RESERVATION_KEY)).toBeUndefined();
    expect(await readChannelPosture(NOW)).toEqual({ lastPostAtSec: NOW, postsToday: 1 });
    expect(await reserveChannelPost(NOW + 60, LIMITS)).toMatchObject({ allowed: false, reason: 'min_interval' });
  });

  it('treats a lost successful commit reply as committed on retry', async () => {
    const reserved = await reserveChannelPost(NOW, LIMITS);
    if (!reserved.allowed) throw new Error('expected reservation');
    flags.loseCommitReplyOnce = true;
    expect(await commitChannelPost(reserved.reservation)).toBe(true);
    expect(store.get(CHANNEL_RESERVATION_KEY)).toBeUndefined();
    expect(await readChannelPosture(NOW)).toEqual({ lastPostAtSec: NOW, postsToday: 1 });
  });

  it('denies new reservations while an accounting hold is active', async () => {
    await holdChannelAccounting(NOW, LIMITS.minIntervalSec, 'ambiguous_delivery');
    expect(store.get(CHANNEL_ACCOUNTING_HOLD_KEY)).toBe('ambiguous_delivery');
    expect(await reserveChannelPost(NOW, LIMITS)).toMatchObject({ allowed: false, reason: 'accounting_hold' });
  });

  it('extends the reservation when the accounting hold cannot be written', async () => {
    const reserved = await reserveChannelPost(NOW, LIMITS);
    if (!reserved.allowed) throw new Error('expected reservation');
    flags.failHoldWrites = true;
    await holdChannelAccounting(NOW, LIMITS.minIntervalSec, 'ambiguous_delivery', reserved.reservation.token);
    expect(store.get(CHANNEL_ACCOUNTING_HOLD_KEY)).toBeUndefined();
    expect(ttls.get(CHANNEL_RESERVATION_KEY)).toBeGreaterThanOrEqual(3600);
    expect(await reserveChannelPost(NOW, LIMITS)).toMatchObject({ allowed: false, reason: 'min_interval' });
  });

  it('charges the successful send time across Shanghai midnight', async () => {
    const reservedAt = Math.floor(Date.parse('2026-12-01T15:59:59Z') / 1000);
    const sentAt = reservedAt + 2;
    const reserved = await reserveChannelPost(reservedAt, LIMITS);
    if (!reserved.allowed) throw new Error('expected reservation');
    expect(await commitChannelPost(reserved.reservation, sentAt)).toBe(true);
    expect(await readChannelPosture(sentAt)).toEqual({ lastPostAtSec: sentAt, postsToday: 1 });
    expect(store.get(CHANNEL_DAY_COUNT_PREFIX + shanghaiDayStamp(new Date(reservedAt * 1000)))).toBeUndefined();
    expect(store.get(CHANNEL_DAY_COUNT_PREFIX + shanghaiDayStamp(new Date(sentAt * 1000)))).toBe('1');
  });

  it('does not charge posture when the reservation token no longer matches', async () => {
    const reserved = await reserveChannelPost(NOW, LIMITS);
    if (!reserved.allowed) throw new Error('expected reservation');
    store.set(CHANNEL_RESERVATION_KEY, 'newer-owner');
    expect(await commitChannelPost(reserved.reservation, NOW)).toBe(false);
    expect(await readChannelPosture(NOW)).toEqual({ lastPostAtSec: null, postsToday: 0 });
    expect(store.get(CHANNEL_RESERVATION_KEY)).toBe('newer-owner');
  });

  it('fails closed on malformed posture values while reserving', async () => {
    store.set(CHANNEL_LAST_POST_KEY, 'not-a-number');
    await expect(reserveChannelPost(NOW, LIMITS)).rejects.toThrow('channel_posture_invalid');
    expect(store.get(CHANNEL_RESERVATION_KEY)).toBeUndefined();
  });

  it('releases an unsent reservation without consuming posture', async () => {
    const reserved = await reserveChannelPost(NOW, LIMITS);
    if (!reserved.allowed) throw new Error('expected reservation');
    await releaseChannelPost(reserved.reservation.token);
    expect(store.get(CHANNEL_RESERVATION_KEY)).toBeUndefined();
    expect(await readChannelPosture(NOW)).toEqual({ lastPostAtSec: null, postsToday: 0 });
    expect((await reserveChannelPost(NOW, LIMITS)).allowed).toBe(true);
  });

  it('denies at the daily cap and leaves no reservation behind', async () => {
    store.set(CHANNEL_LAST_POST_KEY, String(NOW - 86400));
    store.set(CHANNEL_DAY_COUNT_PREFIX + shanghaiDayStamp(new Date(NOW * 1000)), '3');
    expect(await reserveChannelPost(NOW, LIMITS)).toMatchObject({ allowed: false, reason: 'daily_cap' });
    expect(store.get(CHANNEL_RESERVATION_KEY)).toBeUndefined();
  });
});

describe('posture 记账往返', () => {
  it('recordChannelPost 后 readChannelPosture 读得到上次时刻与当日计数', async () => {
    await recordChannelPost(NOW);
    await recordChannelPost(NOW + 60);
    const posture = await readChannelPosture(NOW + 60);
    expect(posture.lastPostAtSec).toBe(NOW + 60);
    expect(posture.postsToday).toBe(2);
    expect(store.get(CHANNEL_LAST_POST_KEY)).toBe(String(NOW + 60));
    expect(store.get(CHANNEL_DAY_COUNT_PREFIX + shanghaiDayStamp(new Date(NOW * 1000)))).toBe('2');
  });

  it('空存储读出初始姿态', async () => {
    expect(await readChannelPosture(NOW)).toEqual({ lastPostAtSec: null, postsToday: 0 });
  });
});
