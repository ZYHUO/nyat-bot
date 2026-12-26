import { beforeEach, describe, expect, it, vi } from 'vitest';

const CHANNEL_ID = -1001234567890;

const { config, recent, groups, goals, call, send, persona, slot, store, systemPrompt, activation, getChat } = vi.hoisted(() => ({
  config: {
    PROACTIVE_ACTIVATED_AT_SEC: 0, MASTER_UID: 42, UNIFIED_TICK_USAGE: 'judge',
    SELF_PLAY_COOLDOWN_SEC: 14400, META_SUBAGENT_ENABLED: false,
    MEMORY_SENSITIVE_CHAT_IDS: [] as number[], RSS_MONITOR_ENABLED: false,
    UNIFIED_TICK_ABSENT_USERS_ENABLED: false, GROUP_NORMS_ENABLED: false,
    TRENCH_ENVELOPE_MODE: 'off',
    CHANNEL_CHAT_ENABLED: true, DREAM_JOURNAL_CHAT_ID: 1234567890,
    CHANNEL_CHAT_DAILY_MAX: 3, CHANNEL_CHAT_MIN_INTERVAL_SEC: 4 * 3600,
  },
  recent: vi.fn(), groups: vi.fn(), goals: vi.fn(), call: vi.fn(),
  send: vi.fn(), persona: vi.fn(), slot: vi.fn(),
  store: new Map<string, string>(), systemPrompt: vi.fn(), activation: vi.fn(), getChat: vi.fn(),
}));
vi.mock('../../../src/env.js', () => ({ env: () => config }));
vi.mock('../../../src/db/redis.js', () => ({
  getRedis: () => ({
    zrevrange: groups,
    get: async (key: string) => store.get(key) ?? null,
    set: async (key: string, value: string, ...args: Array<string | number>) => {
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
        return 1;
      }
      if (store.get(keys[0]!) === values[0]) {
        store.delete(keys[0]!);
        return 1;
      }
      return 0;
    },
    keys: async () => [] as string[],
    llen: async () => 0,
    lrange: async () => [] as string[],
  }),
}));
vi.mock('../../../src/db/sqlite.js', () => ({ getDb: () => ({ prepare: () => ({ all: () => [] }) }) }));
vi.mock('../../../src/shared/logger.js', () => ({ logger: { info: vi.fn(), debug: vi.fn(), warn: vi.fn(), error: vi.fn() } }));
vi.mock('../../../src/cron/activation-policy.js', () => ({ checkProactiveActivation: activation }));
vi.mock('../../../src/pipeline/context/manager.js', () => ({ getRecent: recent, getGroupMembers: vi.fn(async () => []), addAssistant: vi.fn() }));
vi.mock('../../../src/ai/fallback.js', () => ({ callWithFallback: call }));
vi.mock('../../../src/tracking/sleep.js', () => ({ isAsleep: vi.fn(async () => false) }));
vi.mock('../../../src/cron/active-hours.js', () => ({ isWithinActiveHours: () => true }));
vi.mock('../../../src/agent/cognitive-events.js', () => ({ getLatestTelegramMessageEventId: () => null, appendCognitiveEvent: vi.fn() }));
vi.mock('../../../src/agent/goals.js', () => ({ listDueGoals: goals }));
vi.mock('../../../src/agent/cognitive-debts.js', () => ({ listDueDebtsScoped: () => [] }));
vi.mock('../../../src/shared/weather.js', () => ({ getWeatherHint: vi.fn(async () => null) }));
vi.mock('../../../src/tracking/school-state.js', () => ({ getLifeTransition: () => null }));
vi.mock('../../../src/meta/missed.js', () => ({ peekMissed: vi.fn(async () => []), clearMissed: vi.fn() }));
vi.mock('../../../src/tracking/topic-registry.js', () => ({ getActiveTopics: () => [] }));
vi.mock('../../../src/tracking/topic-bandit.js', () => ({ getTopicScores: () => [], pickTopic: (_chatId: number, labels: string[]) => labels[0], recordPull: vi.fn() }));
vi.mock('../../../src/core/drives/score.js', () => ({ suppress: () => null, deriveDriveValues: () => ({ connection: 0, curiosity: 0, competence: 0, autonomy: 0 }), scoreAction: () => 0 }));
vi.mock('../../../src/core/drives/store.js', () => ({ getDrives: () => [], setDriveValue: vi.fn(), satiate: vi.fn() }));
vi.mock('../../../src/core/agenda/proposals.js', () => ({ proposeActions: () => [], formatProposals: () => '' }));
vi.mock('../../../src/bot/sender/telegram.js', () => ({ sendMessage: send }));
vi.mock('../../../src/pipeline/turn/proactive-turn.js', () => ({ generatePersonaProactiveText: persona }));
vi.mock('../../../src/cron/proactive-coordinator.js', () => ({ tryAcquireProactiveSlot: slot, markProactiveSent: vi.fn() }));
vi.mock('../../../src/bot/bot.js', () => ({ getBot: () => ({ api: { getChat } }), getBotUid: () => 999 }));
vi.mock('../../../src/pipeline/reward/reward-model.js', () => ({ runRewardGate: async () => ({ accept: true }) }));
vi.mock('../../../src/tracking/self-history.js', () => ({ recordSelfReply: vi.fn() }));
vi.mock('../../../src/tracking/outcome.js', () => ({ recordReply: vi.fn() }));
vi.mock('../../../src/nyatos/trench.js', () => ({ releasePressure: vi.fn() }));
vi.mock('../../../src/pipeline/context/slim.js', () => ({ slimContextForAI: (messages: unknown[], current: unknown) => JSON.stringify([...messages, current]) }));
vi.mock('../../../src/pipeline/reply/prompt-builder.js', () => ({ buildSystemPrompt: systemPrompt }));

import { buildWorldState, decideTick, runUnifiedTick } from '../../../src/cron/unified-tick.js';
import { CHANNEL_ACCOUNTING_HOLD_KEY, CHANNEL_DAY_COUNT_PREFIX, CHANNEL_LAST_POST_KEY, CHANNEL_RESERVATION_KEY, shanghaiDayStamp } from '../../../src/cron/channel-chat.js';

const nowSec = () => Math.floor(Date.now() / 1000);

beforeEach(() => {
  vi.clearAllMocks();
  store.clear();
  config.CHANNEL_CHAT_ENABLED = true;
  config.CHANNEL_CHAT_DAILY_MAX = 3;
  config.CHANNEL_CHAT_MIN_INTERVAL_SEC = 4 * 3600;
  groups.mockResolvedValue([]);
  goals.mockReturnValue([]);
  recent.mockResolvedValue([]);
  slot.mockResolvedValue(true);
  persona.mockResolvedValue('今天把两台服务器都收拾干净了，舒服。');
  send.mockResolvedValue(777);
  systemPrompt.mockReturnValue('persona');
  activation.mockResolvedValue({ allowed: true, reason: 'test' });
  getChat.mockResolvedValue({ type: 'channel' });
  call.mockResolvedValue({ content: `{"action":"group_speak","chatId":${CHANNEL_ID},"reason":"想分享近事"}` });
});

describe('channel-as-chat in unified tick', () => {
  it('excludes text-denied groups before reading context and keeps other candidates', async () => {
    const { noteTelegramTextRejection, clearTelegramTextDenial } = await import('../../../src/bot/sender/text-rights.js');
    groups.mockResolvedValue(['-401', '-402']);
    recent.mockResolvedValue([{ role: 'user', uid: 1, textContent: 'active', timestamp: nowSec() }]);
    await noteTelegramTextRejection(-401, new Error('400 Bad Request: not enough rights to send text messages to the chat'));
    try {
      const state = await buildWorldState();
      expect(state.groups.map(group => group.chatId)).toContain(-402);
      expect(state.groups.map(group => group.chatId)).not.toContain(-401);
      expect(recent).not.toHaveBeenCalledWith(-401, 6);
    } finally { await clearTelegramTextDenial(-401); }
  });

  it('does not classify an ordinary configured group as a channel', async () => {
    getChat.mockResolvedValue({ type: 'group' });
    const state = await buildWorldState();
    expect(state.groups.some(group => group.chatId === CHANNEL_ID && group.kind === 'channel')).toBe(false);
  });

  it('开关开启时频道进入世界状态，kind=channel 且不靠任何成员消息', async () => {
    const state = await buildWorldState();
    const channel = state.groups.find((g) => g.chatId === CHANNEL_ID);
    expect(channel).toBeDefined();
    expect(channel?.kind).toBe('channel');
    expect(channel?.lastTexts).toBe('');
  });

  it('开关关闭时频道永不成为目标：不在世界状态里，模型点名也被拒', async () => {
    config.CHANNEL_CHAT_ENABLED = false;
    groups.mockResolvedValue([String(CHANNEL_ID)]);
    recent.mockResolvedValue([{ role: 'assistant', uid: 999, textContent: 'old channel post', timestamp: nowSec() - 3600 }]);
    activation.mockResolvedValue({ allowed: true, reason: 'test' });
    const state = await buildWorldState();
    expect(state.groups.some((g) => g.chatId === CHANNEL_ID)).toBe(false);
    await runUnifiedTick();
    expect(persona).not.toHaveBeenCalled();
    expect(send).not.toHaveBeenCalled();
  });

  it('频道验证失败时也不会退回普通群路径', async () => {
    getChat.mockRejectedValue(new Error('telegram unavailable'));
    groups.mockResolvedValue([String(CHANNEL_ID)]);
    recent.mockResolvedValue([{ role: 'assistant', uid: 999, textContent: 'old channel post', timestamp: nowSec() - 3600 }]);
    activation.mockResolvedValue({ allowed: true, reason: 'test' });
    const state = await buildWorldState();
    expect(state.groups.some((g) => g.chatId === CHANNEL_ID)).toBe(false);
    await runUnifiedTick();
    expect(persona).not.toHaveBeenCalled();
    expect(send).not.toHaveBeenCalled();
  });

  it('决策 prompt 里频道被标注为广播频道，不是群聊', async () => {
    const state = await buildWorldState();
    await decideTick(state);
    const request = call.mock.calls[0]![0] as { messages: Array<{ content: string }> };
    const userContent = request.messages[1]!.content;
    expect(userContent).toContain(`频道 ${CHANNEL_ID}（你的广播频道，不是群聊）`);
    expect(request.messages[0]!.content).toContain('频道例外');
  });

  it('放行时：写手拿到广播频道指令与 channel 选项，发送后记账', async () => {
    await runUnifiedTick();
    expect(persona).toHaveBeenCalledTimes(1);
    const [chatId, botUid, direction, opts] = persona.mock.calls[0]!;
    expect(chatId).toBe(CHANNEL_ID);
    expect(botUid).toBe(999);
    expect(direction).toContain('广播频道');
    expect(direction).toContain('不要 @ 任何人');
    expect(opts).toEqual({ channel: true });
    expect(send).toHaveBeenCalledWith(CHANNEL_ID, '今天把两台服务器都收拾干净了，舒服。');
    expect(store.get(CHANNEL_LAST_POST_KEY)).toBeTruthy();
    const dayKey = CHANNEL_DAY_COUNT_PREFIX + shanghaiDayStamp();
    expect(store.get(dayKey)).toBe('1');
  });

  it('ambiguous delivery failure holds the channel gate closed', async () => {
    const { DeliveryError } = await import('../../../src/shared/delivery-result.js');
    send.mockRejectedValueOnce(new DeliveryError({
      intentId: 'tick-test', revision: 1, status: 'unknown', chatId: CHANNEL_ID,
      parts: [], plannedPartCount: 1, reason: 'timeout',
    }));
    await runUnifiedTick();
    expect(store.get(CHANNEL_ACCOUNTING_HOLD_KEY)).toBe('ambiguous_delivery');
    expect(store.get(CHANNEL_LAST_POST_KEY)).toBeUndefined();
    send.mockClear();
    await runUnifiedTick();
    expect(send).not.toHaveBeenCalled();
  });

  it('releases the reservation without an accounting hold when dedup suppresses a send', async () => {
    const { DeliveryError } = await import('../../../src/shared/delivery-result.js');
    send.mockRejectedValueOnce(new DeliveryError({
      intentId: 'tick-suppressed', revision: 1, status: 'suppressed', chatId: CHANNEL_ID,
      parts: [], plannedPartCount: 1, reason: 'duplicate',
    }));
    await runUnifiedTick();
    expect(store.get(CHANNEL_ACCOUNTING_HOLD_KEY)).toBeUndefined();
    expect(store.get(CHANNEL_RESERVATION_KEY)).toBeUndefined();
    send.mockClear();
    await runUnifiedTick();
    expect(send).toHaveBeenCalledTimes(1);
  });

  it('另一个发布路径持有频道预订时不再发送', async () => {
    store.set(CHANNEL_RESERVATION_KEY, 'other-publisher');
    await runUnifiedTick();
    expect(send).not.toHaveBeenCalled();
    expect(store.get(CHANNEL_RESERVATION_KEY)).toBe('other-publisher');
  });

  it('active group with the same id remains an ordinary group when Telegram verifies a group', async () => {
    getChat.mockResolvedValue({ type: 'group' });
    groups.mockResolvedValue([String(CHANNEL_ID)]);
    recent.mockImplementation(async (chatId: number) => chatId === 42 ? [] : [{ role: 'user', uid: 1, textContent: 'active group message', timestamp: nowSec() }]);
    activation.mockResolvedValueOnce({ allowed: true, reason: 'build' });
    activation.mockResolvedValue({ allowed: false, reason: 'needs new activity' });
    const state = await buildWorldState();
    const group = state.groups.find(entry => entry.chatId === CHANNEL_ID);
    expect(group).toBeDefined();
    expect(group?.kind).not.toBe('channel');
    await runUnifiedTick();
    expect(persona).not.toHaveBeenCalled();
    expect(send).not.toHaveBeenCalled();
  });

  it('disabled channel mode preserves a configured ordinary group', async () => {
    config.CHANNEL_CHAT_ENABLED = false;
    getChat.mockResolvedValue({ type: 'group' });
    groups.mockResolvedValue([String(CHANNEL_ID)]);
    recent.mockResolvedValue([{ role: 'user', uid: 1, textContent: 'active group message', timestamp: nowSec() }]);
    activation.mockResolvedValue({ allowed: true, reason: 'test' });
    const state = await buildWorldState();
    const group = state.groups.find(entry => entry.chatId === CHANNEL_ID);
    expect(group).toBeDefined();
    expect(group?.kind).not.toBe('channel');
  });

  it('keeps a verified channel classified and gated after it enters active_groups', async () => {
    groups.mockResolvedValue([String(CHANNEL_ID)]);
    recent.mockResolvedValue([{ role: 'assistant', uid: 999, textContent: 'previous channel post', timestamp: nowSec() - 3600 }]);
    activation.mockResolvedValue({ allowed: true, reason: 'test' });
    const firstState = await buildWorldState();
    expect(firstState.groups.filter(group => group.chatId === CHANNEL_ID)).toHaveLength(1);
    expect(firstState.groups.find(group => group.chatId === CHANNEL_ID)?.kind).toBe('channel');

    await runUnifiedTick();
    expect(send).toHaveBeenCalledOnce();
    expect(store.get(CHANNEL_DAY_COUNT_PREFIX + shanghaiDayStamp())).toBe('1');
    send.mockClear();
    store.set(CHANNEL_LAST_POST_KEY, String(nowSec() - 3600));
    await runUnifiedTick();
    expect(send).not.toHaveBeenCalled();
  });

  it('最小间隔门禁：1 小时前刚发过 → 不发', async () => {
    store.set(CHANNEL_LAST_POST_KEY, String(nowSec() - 3600));
    await runUnifiedTick();
    expect(persona).not.toHaveBeenCalled();
    expect(send).not.toHaveBeenCalled();
  });

  it('每日上限门禁：今日已发满 3 条 → 不发（哪怕间隔够）', async () => {
    store.set(CHANNEL_LAST_POST_KEY, String(nowSec() - 86400));
    store.set(CHANNEL_DAY_COUNT_PREFIX + shanghaiDayStamp(), '3');
    await runUnifiedTick();
    expect(persona).not.toHaveBeenCalled();
    expect(send).not.toHaveBeenCalled();
  });

  it('间隔与上限都满足时放行（5 小时前发过、今日 1 条）', async () => {
    store.set(CHANNEL_LAST_POST_KEY, String(nowSec() - 5 * 3600));
    store.set(CHANNEL_DAY_COUNT_PREFIX + shanghaiDayStamp(), '1');
    await runUnifiedTick();
    expect(send).toHaveBeenCalledWith(CHANNEL_ID, expect.any(String));
    expect(store.get(CHANNEL_DAY_COUNT_PREFIX + shanghaiDayStamp())).toBe('2');
  });
});

describe('generatePersonaProactiveText 频道模式', () => {
  it('频道里一条旧帖都没有时也能生成，且 prompt 标注广播频道与独立成帖', async () => {
    const actual = await vi.importActual<typeof import('../../../src/pipeline/turn/proactive-turn.js')>(
      '../../../src/pipeline/turn/proactive-turn.js',
    );
    recent.mockResolvedValue([]);
    call.mockResolvedValue({ content: '{"replyContent":"第一条帖子，测试一下","targetMessageId":0}' });
    const text = await actual.generatePersonaProactiveText(CHANNEL_ID, 999, '[主动发帖·广播频道] 测试', { channel: true });
    expect(text).toBe('第一条帖子，测试一下');
    const request = call.mock.calls[0]![0] as { messages: Array<{ content: string }> };
    expect(request.messages[1]!.content).toContain('广播频道·你之前发过的帖子');
    expect(request.messages[1]!.content).toContain('独立成帖');
    expect(request.messages[1]!.content).toContain('这是第一条');
  });

  it('非频道模式下空上下文仍旧直接放弃（旧行为不变）', async () => {
    const actual = await vi.importActual<typeof import('../../../src/pipeline/turn/proactive-turn.js')>(
      '../../../src/pipeline/turn/proactive-turn.js',
    );
    recent.mockResolvedValue([]);
    const text = await actual.generatePersonaProactiveText(-100, 999, '意图');
    expect(text).toBeNull();
    expect(call).not.toHaveBeenCalled();
  });
});
