import { beforeEach, describe, expect, it, vi } from 'vitest';
import { createDeliveryIntentRedis } from '../../helpers/delivery-intent-redis.js';

const intentRedis = createDeliveryIntentRedis();

const MASTER = 1000000001;
const OTHER_DM = 77777777;
const GROUP = -1001000000011;
const CHANNEL_RAW = 1234567890;
const CHANNEL_ID = -1001234567890;
const QQ_INTERNAL = 2 ** 52 + 1;

const sendMessage = vi.fn();
const getChat = vi.fn();
const getChatMember = vi.fn();
const addAssistant = vi.fn(async () => undefined);
const getRecent = vi.fn(async () => [] as Array<{ role: string; messageId: number; timestamp: number; textContent: string }>);
const persistDigest = vi.fn(() => 1);
const store = new Map<string, string>();

const envBase: Record<string, unknown> = {
  BOT_TOKEN: '123:synthetic-test-token',
  MASTER_UID: MASTER,
  CHANNEL_CHAT_ENABLED: true,
  DREAM_JOURNAL_CHAT_ID: CHANNEL_RAW,
  CHANNEL_CHAT_DAILY_MAX: 3,
  CHANNEL_CHAT_MIN_INTERVAL_SEC: 4 * 3600,
  CODEACT_BANNED_WORDS: [],
  SANDBOX_ENABLED: false,
  POST_TASK_WINDOW_ENABLED: false,
  MEMORY_CROSS_CONTEXT_ENABLED: false,
  MEMORY_VISIBILITY_ENABLED: false,
  MEMORY_SENSITIVE_CHAT_IDS: [],
  DIGEST_PERSIST_ENABLED: true,
  PROMISE_LOOP_ENABLED: true,
  GOAL_MAX_ACTIVE: 20,
};

vi.mock('../../../src/platform/onebot-assignment-store.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../../src/platform/onebot-assignment-store.js')>()),
  assertOneBotAssignmentTask: () => null,
}));
vi.mock('../../../src/env.js', () => ({ env: () => envBase }));
vi.mock('../../../src/bot/sender/telegram.js', () => ({
  sendMessage: (...args: unknown[]) => sendMessage(...args),
  sendSticker: vi.fn(async () => 1),
  reactToMessage: vi.fn(async () => true),
  sendChatAction: vi.fn(async () => undefined),
  sendFile: vi.fn(async () => ({ messageId: 1 })),
}));
vi.mock('../../../src/bot/bot.js', () => ({
  getBot: () => ({
    api: {
      getChat: (...args: unknown[]) => getChat(...args),
      getChatMember: (...args: unknown[]) => getChatMember(...args),
    },
  }),
  getBotUid: () => 8392759490,
  getBotDisplayName: () => '啾咪囝',
}));
vi.mock('../../../src/pipeline/context/manager.js', () => ({
  addAssistant: (...args: unknown[]) => addAssistant(...args),
  getRecent: (...args: unknown[]) => getRecent(...args),
}));
vi.mock('../../../src/meta/session-digest.js', () => ({
  persistDigest: (...args: unknown[]) => persistDigest(...args),
}));
vi.mock('../../../src/db/redis.js', () => ({
  getRedis: () => ({
    get: async (key: string) => store.get(key) ?? null,
    set: async (key: string, value: string, ...args: Array<string | number>) => {
      if (key.startsWith('xxb:channel_chat:')) {
        if (args.includes('NX') && store.has(key)) return null;
        store.set(key, String(value));
        return 'OK';
      }
      return intentRedis.set(key, value, ...args);
    },
    incr: async (key: string) => {
      const next = (parseInt(store.get(key) ?? '0', 10) || 0) + 1;
      store.set(key, String(next));
      return next;
    },
    expire: async () => 1,
    del: async (key: string) => (store.delete(key) ? 1 : 0),
    eval: async (script: string, keyCount: number, ...args: string[]) => {
      if (keyCount >= 1 && args[0]?.startsWith('xxb:channel_chat:')) {
        const keys = args.slice(0, keyCount);
        const values = args.slice(keyCount);
        if (script.includes('incr')) {
          if (store.get(keys[0]!) !== values[0]) return 0;
          store.set(keys[1]!, values[1]!);
          const count = (parseInt(store.get(keys[2]!) ?? '0', 10) || 0) + 1;
          store.set(keys[2]!, String(count));
          store.set(keys[3]!, values[1]!);
          store.delete(keys[0]!);
          return 1;
        }
        if (store.get(keys[0]!) === values[0]) {
          if (script.includes('expire')) return 1;
          store.delete(keys[0]!);
          return 1;
        }
        return 0;
      }
      return intentRedis.eval(script, keyCount, ...args);
    },
  }),
}));

import { codeActMethodsForChat } from '../../../src/subagent/capability-prompt.js';
import { createHostApi } from '../../../src/subagent/host-api.js';
import { clearSpeakableChannelCache } from '../../../src/cron/channel-chat.js';
import { DeliveryError } from '../../../src/shared/delivery-result.js';

describe('broadcast channel capability gating and host API', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    store.clear();
    clearSpeakableChannelCache();
    envBase['MASTER_UID'] = MASTER;
    envBase['CHANNEL_CHAT_ENABLED'] = true;
    envBase['DREAM_JOURNAL_CHAT_ID'] = CHANNEL_RAW;
    envBase['CHANNEL_CHAT_DAILY_MAX'] = 3;
    envBase['CHANNEL_CHAT_MIN_INTERVAL_SEC'] = 4 * 3600;
    getChat.mockResolvedValue({ id: CHANNEL_ID, type: 'channel', title: '啾咪囝の碎碎念', username: 'jiumijuan' });
    getChatMember.mockResolvedValue({ user: { id: 8392759490 }, status: 'administrator', can_post_messages: true });
    getRecent.mockResolvedValue([
      { role: 'assistant', messageId: 12, timestamp: Math.floor(Date.now() / 1000) - 300, textContent: '早安随笔' },
    ]);
    sendMessage.mockResolvedValue(888);
  });

  it('exposes channelStatus/postChannel only in Master DM', () => {
    const masterMethods = codeActMethodsForChat(MASTER, false, false);
    expect(masterMethods).toContain('telegram.channelStatus');
    expect(masterMethods).toContain('telegram.postChannel');

    for (const methods of [
      codeActMethodsForChat(GROUP, false, false),
      codeActMethodsForChat(OTHER_DM, false, false),
      codeActMethodsForChat(QQ_INTERNAL, false, false),
      codeActMethodsForChat(MASTER, true, false),
      codeActMethodsForChat(QQ_INTERNAL, false, true),
    ]) {
      expect(methods).not.toContain('telegram.channelStatus');
      expect(methods).not.toContain('telegram.postChannel');
    }
  });

  it('channelStatus returns verified metadata in Master DM and rejects other chats', async () => {
    const masterApi = createHostApi(MASTER, { onEnd: vi.fn(), taskId: 't-status' });
    const status = await masterApi.telegram.channelStatus();
    expect(status).toMatchObject({
      configured: true,
      enabled: true,
      verified: true,
      channelId: CHANNEL_ID,
      title: '啾咪囝の碎碎念',
      link: 'https://t.me/jiumijuan',
      memberStatus: 'administrator',
      canPost: true,
      postsToday: 0,
      autonomousDailyMax: 3,
      autonomousGate: { allowed: true },
    });
    expect(status.recentPosts).toHaveLength(1);
    expect(status.recentPosts[0]?.messageId).toBe(12);

    const groupApi = createHostApi(GROUP, { onEnd: vi.fn(), taskId: 't-status-group' });
    await expect(groupApi.telegram.channelStatus()).rejects.toThrow('channel_master_dm_only');
  });

  it('postChannel posts once, commits accounting, records context, and blocks second post', async () => {
    const api = createHostApi(MASTER, { onEnd: vi.fn(), taskId: 't-post' });
    const receipt = await api.telegram.postChannel('今天把频道路径打通啦。');
    expect(receipt).toMatchObject({
      ok: true,
      channelId: CHANNEL_ID,
      title: '啾咪囝の碎碎念',
      link: 'https://t.me/jiumijuan',
      messageId: 888,
      postsToday: 1,
    });
    expect(String(receipt)).toContain('channel_posted#888');
    expect(sendMessage).toHaveBeenCalledWith(CHANNEL_ID, '今天把频道路径打通啦。', undefined, undefined, expect.any(Object));
    expect(addAssistant).toHaveBeenCalledWith(CHANNEL_ID, { textContent: '今天把频道路径打通啦。', messageId: 888 });
    expect(store.get('xxb:channel_chat:reservation')).toBeUndefined();
    expect(store.get('xxb:channel_chat:last_post')).toBeTruthy();

    await expect(api.telegram.postChannel('第二条')).rejects.toThrow('channel_post_limit:1');
  });

  it('postChannel enforces master-only, enabled flag, and live can_post_messages permission', async () => {
    const groupApi = createHostApi(GROUP, { onEnd: vi.fn(), taskId: 't-g' });
    await expect(groupApi.telegram.postChannel('hi')).rejects.toThrow('channel_master_dm_only');

    envBase['CHANNEL_CHAT_ENABLED'] = false;
    const api = createHostApi(MASTER, { onEnd: vi.fn(), taskId: 't-off' });
    await expect(api.telegram.postChannel('hi')).rejects.toThrow('channel_chat_disabled');

    envBase['CHANNEL_CHAT_ENABLED'] = true;
    getChatMember.mockResolvedValueOnce({ user: { id: 8392759490 }, status: 'administrator', can_post_messages: false });
    await expect(api.telegram.postChannel('hi')).rejects.toThrow('channel_no_post_permission');
  });

  it('postChannel holds accounting on ambiguous unknown delivery failure', async () => {
    sendMessage.mockRejectedValueOnce(new DeliveryError({
      intentId: 'chan-ambig',
      revision: 1,
      status: 'unknown',
      chatId: CHANNEL_ID,
      parts: [],
      plannedPartCount: 1,
      reason: 'timeout',
    }));
    const api = createHostApi(MASTER, { onEnd: vi.fn(), taskId: 't-ambig' });
    await expect(api.telegram.postChannel('不确定送达')).rejects.toThrow();
    expect(store.get('xxb:channel_chat:accounting_hold')).toBe('ambiguous_delivery');
  });
});
