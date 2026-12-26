/**
 * L0 must autoDispatch before Meta LLM — regression for Meta scripting
 * 「简单说没事或本喵在看着」 on 「千雪怎么了」.
 */
import { beforeEach, describe, expect, it, vi } from 'vitest';

const callWithFallback = vi.fn();
const enqueueCodeActJob = vi.fn(async () => undefined);
const isCodeActBusy = vi.fn(async () => false);
const tryClaimQuote = vi.fn(async () => true);
const tryMarkCodeActActive = vi.fn(async () => true);
const allQuotesAnswered = vi.fn(async () => false);
const isMessageAnswered = vi.fn(async () => false);
const batchMessagesAnswered = vi.fn(async () => new Set<string>());
const requeue = vi.fn(async () => undefined);
const config = {
  MASTER_UID: 1000000001, META_USAGE: 'judge', CODEACT_TIMEOUT_MS: 5000,
  CODEACT_BANNED_WORDS: [], META_SUBAGENT_ENABLED: true, CODEACT_ISOLATION_ENABLED: true,
  META_SUBAGENT_CHAT_IDS: [], META_ACTIVATED_AT_SEC: 1, META_BUSY_REQUEUE_BATCH_ENABLED: false,
  SOCIAL_DUAL_CORE_ENABLED: false, SOCIAL_DUAL_CORE_CHAT_IDS: [] as number[],
};
const isMetaSubagentChat = vi.fn(() => true);
const suppressHeartDispatch = vi.fn(async (_chatId: number) => false);
const markMessageAnswered = vi.fn(async (_chatId: number, _messageId: number) => undefined);
// Deliberately synthetic identity constants test scheduling, not SQLite routing.
// Real mapping rejection and acceptance are exercised by input-scope.test.
vi.mock('../../../src/meta/input-scope.js', () => ({ inspectMetaAttention: (value: unknown) => ({ status: 'valid', value }),
  inspectMetaChatScope: (value: number) => ({ status: 'valid', value }), holdMetaScopeInput: async () => true,
  inspectMetaTaskScope: (value: unknown) => ({ status: 'valid', value }) }));

vi.mock('../../../src/ai/fallback.js', () => ({
  callWithFallback: (...args: unknown[]) => callWithFallback(...args),
}));
vi.mock('../../../src/subagent/queue.js', () => ({
  enqueueCodeActJob: (...args: unknown[]) => enqueueCodeActJob(...args),
}));
vi.mock('../../../src/subagent/task-store.js', () => ({
  isCodeActBusy: (...args: unknown[]) => isCodeActBusy(...args),
  tryClaimQuote: (...args: unknown[]) => tryClaimQuote(...args),
  tryMarkCodeActActive: (...args: unknown[]) => tryMarkCodeActActive(...args),
  clearCodeActActive: vi.fn(async () => undefined),
  persistCodeActTask: vi.fn(async () => undefined),
}));
vi.mock('../../../src/meta/answered.js', () => ({
  allQuotesAnswered: (...args: unknown[]) => allQuotesAnswered(...args),
  isMessageAnswered: (...args: unknown[]) => isMessageAnswered(...args),
  batchMessagesAnswered: (...args: unknown[]) => batchMessagesAnswered(...args),
  markMessageAnswered: (chatId: number, messageId: number) => markMessageAnswered(chatId, messageId),
}));
vi.mock('../../../src/meta/flags.js', () => ({
  isMetaSubagentChat: (...args: unknown[]) => isMetaSubagentChat(...args),
}));
vi.mock('../../../src/meta/passive-refractory.js', () => ({
  shouldSuppressMetaPassiveDispatch: (chatId: number) => suppressHeartDispatch(chatId),
}));
vi.mock('../../../src/bot/bot.js', () => ({
  getBotUid: (chatId?: number) => chatId === -(2 ** 52 + 10) ? 2 ** 52 + 11 : 999001,
}));
vi.mock('../../../src/platform/owner-context.js', () => ({
  isConversationOwner: (chatId: number, uid: number) => chatId === -(2 ** 52 + 10)
    ? uid === 2 ** 52 + 12 : uid === 1000000001,
}));
vi.mock('../../../src/shared/master-identity.js', () => ({
  buildMasterIdentityBlock: () => 'synthetic owner identity', masterShortHint: () => 'synthetic owner',
}));
vi.mock('../../../src/context-engine/index.js', () => ({
  getContextEngine: () => ({ assemble: async () => ({ prompt: 'synthetic scoped context', cachePrefix: '', manifest: { unchangedContextRatio: 0 } }) }),
  staticText: vi.fn(), ephemeralText: vi.fn(), volatileText: vi.fn(), deltaText: vi.fn(),
}));
vi.mock('../../../src/env.js', () => ({ env: () => config }));
const socialDualCoreEnabledFor = vi.fn((_chatId: number) => true);
const chooseSocialCore = vi.fn((_input: unknown) => ({ core: 'fast' as 'fast' | 'deep', reason: 'fast_l0_direct' }));
const recordFastCoreSocialAct = vi.fn((_input: unknown) => ({ inserted: true }));
vi.mock('../../../src/agent/social-act-router.js', () => ({
  socialDualCoreEnabledFor: (chatId: number) => socialDualCoreEnabledFor(chatId),
  chooseSocialCore: (input: unknown) => chooseSocialCore(input),
  recordFastCoreSocialAct: (input: unknown) => recordFastCoreSocialAct(input),
}));
vi.mock('../../../src/meta/attention.js', () => ({
  getAttentionAccumulator: () => ({ requeue: (...args: unknown[]) => requeue(...args) }),
}));
vi.mock('../../../src/db/redis.js', () => ({
  getRedis: () => ({
    lpush: vi.fn(async () => 1),
    ltrim: vi.fn(async () => 'OK'),
  }),
}));

import { _resetGlobalState } from '../../../src/meta/global-state.js';
import { runMetaSession } from '../../../src/meta/session.js';
import type { AttentionItem } from '../../../src/meta/types.js';

describe('L0 autoDispatch before Meta LLM', () => {
  beforeEach(() => {
    _resetGlobalState();
    callWithFallback.mockReset();
    // classifyWorkIntent calls callWithFallback during autoDispatchL0;
    // default: return 'chat' so L0 takes the normal short-reply path.
    callWithFallback.mockResolvedValue({ content: 'chat' });
    enqueueCodeActJob.mockClear();
    isCodeActBusy.mockReset();
    isCodeActBusy.mockResolvedValue(false);
    tryClaimQuote.mockClear();
    tryClaimQuote.mockResolvedValue(true);
    tryMarkCodeActActive.mockClear();
    tryMarkCodeActActive.mockResolvedValue(true);
    suppressHeartDispatch.mockReset().mockResolvedValue(false);
    markMessageAnswered.mockClear();
    isMessageAnswered.mockClear().mockResolvedValue(false);
    batchMessagesAnswered.mockClear().mockResolvedValue(new Set());
    requeue.mockClear();
    config.META_BUSY_REQUEUE_BATCH_ENABLED = false;
    config.SOCIAL_DUAL_CORE_ENABLED = false;
    config.SOCIAL_DUAL_CORE_CHAT_IDS = [];
    socialDualCoreEnabledFor.mockReset().mockReturnValue(true);
    chooseSocialCore.mockReset().mockReturnValue({ core: 'fast', reason: 'fast_l0_direct' });
    recordFastCoreSocialAct.mockReset().mockReturnValue({ inserted: true });
  });

  it.each(['L0', 'L1'] as const)('recent-reply suppression applies only to passive Heart, not addressed %s', async layer => {
    suppressHeartDispatch.mockResolvedValue(true);
    const chatId = -(2 ** 52 + 10), messageId = 2 ** 52 + 13;
    await runMetaSession([{
      id: 'qq-heart-priority', chatId, layer, pressure: layer === 'L0' ? 100 : 70,
      reason: 'heart:reply', dispatchDecision: { source: 'heart', autoDispatch: true },
      messageId, userId: 2 ** 52 + 12,
      textPreview: '这是新补充的问题', createdAt: Date.now(),
    }], []);
    if (layer === 'L0') {
      expect(callWithFallback).not.toHaveBeenCalled();
      expect(enqueueCodeActJob).toHaveBeenCalledOnce();
      expect(markMessageAnswered).not.toHaveBeenCalled();
    } else {
      expect(enqueueCodeActJob).not.toHaveBeenCalled();
      expect(markMessageAnswered).toHaveBeenCalledWith(chatId, messageId);
    }
  });

  it.each([true, false])('QQ L0 reply ownership uses scoped self instead of Telegram self (%s)', async ownReply => {
    const result = await runMetaSession([{
      id: 'qq-a1', chatId: -(2 ** 52 + 10), layer: 'L0', pressure: 100,
      reason: 'direct:mention', messageId: 2 ** 52 + 13, userId: 2 ** 52 + 12,
      textPreview: '帮我看看', createdAt: Date.now(), payload: { replyTo: {
        messageId: 2 ** 52 + 14, uid: ownReply ? 2 ** 52 + 11 : 999001,
        fullName: 'speaker', textSnippet: 'previous message',
      } },
    }], []);
    expect(result.digest).toBe('l0_auto_only');
    expect(enqueueCodeActJob).toHaveBeenCalledOnce();
    const task = enqueueCodeActJob.mock.calls[0]![0] as { contentDirection: string; chatId: number };
    expect(task.chatId).toBe(-(2 ** 52 + 10));
    expect(task.contentDirection).toContain('本会话已核验的主人');
    expect(task.contentDirection).not.toContain('Zh_Taiwan');
    if (ownReply) expect(task.contentDirection).toContain(`回复你的 #${2 ** 52 + 14}`);
    else expect(task.contentDirection).not.toContain(`回复你的 #${2 ** 52 + 14}`);
  });

  it('dispatches L0 with replyTo-self direction and skips Meta LLM', async () => {
    const attention: AttentionItem[] = [
      {
        id: 'a1',
        chatId: -1001234567890,
        layer: 'L0',
        pressure: 100,
        reason: 'mention',
        messageId: 393495,
        userId: 1000000001,
        textPreview: '千雪怎么了',
        createdAt: Date.now(),
        payload: {
          username: 'Zh_Taiwan',
          replyTo: {
            messageId: 393494,
            uid: 999001,
            textSnippet: '哼 本喵刚醒 才没跟他玩',
          },
        },
      },
    ];

    const result = await runMetaSession(attention, []);

    expect(result.digest).toBe('l0_auto_only');
    // Unified CodeAct: autoDispatchL0 is pure rules — NO LLM classifier, NO Meta LLM.
    expect(callWithFallback).not.toHaveBeenCalled();
    expect(enqueueCodeActJob).toHaveBeenCalledOnce();
    const task = enqueueCodeActJob.mock.calls[0]![0] as {
      contentDirection: string;
      quoteMessageIds?: number[];
      targetUserId?: number;
    };
    expect(task.quoteMessageIds).toEqual([393495]);
    expect(task.targetUserId).toBe(1000000001);
    expect(task.contentDirection).toMatch(/回复你的 #393494/);
    expect(task.contentDirection).toMatch(/千雪怎么了/);
    expect(task.contentDirection).toMatch(/禁止臆造/);
    expect(task.contentDirection).not.toMatch(/简单说没事|本喵在看着/);
  });

  it('does not promote passive input merely because its reason contains heart:', async () => {
    await runMetaSession([{
      id: 'spoofed-heart', chatId: -(2 ** 52 + 10), layer: 'L1', pressure: 70,
      reason: 'heart:reply', messageId: 2 ** 52 + 20, userId: 2 ** 52 + 12,
      textPreview: '普通旁观消息', createdAt: Date.now(),
    }], []);
    expect(enqueueCodeActJob).not.toHaveBeenCalled();
    expect(markMessageAnswered).not.toHaveBeenCalled();
    expect(callWithFallback).toHaveBeenCalledOnce();
  });

  it('checks busy requeue candidates with one MGET and preserves only unanswered work', async () => {
    config.META_BUSY_REQUEUE_BATCH_ENABLED = true;
    isCodeActBusy.mockResolvedValue(true);
    batchMessagesAnswered.mockResolvedValue(new Set([`${-(2 ** 52 + 10)}:${2 ** 52 + 31}`]));
    const chatId = -(2 ** 52 + 10);
    await runMetaSession([2 ** 52 + 31, 2 ** 52 + 32].map(messageId => ({
      id: `busy-${messageId}`, chatId, layer: 'L0' as const, pressure: 100,
      reason: 'direct:mention', messageId, userId: 2 ** 52 + 12,
      textPreview: '在吗', createdAt: Date.now(),
    })), []);
    expect(batchMessagesAnswered).toHaveBeenCalledOnce();
    expect(batchMessagesAnswered).toHaveBeenCalledWith([
      { chatId, messageId: 2 ** 52 + 31 }, { chatId, messageId: 2 ** 52 + 32 },
    ], true);
    expect(isMessageAnswered).not.toHaveBeenCalled();
    expect(requeue).toHaveBeenCalledOnce();
    const requeued = requeue.mock.calls[0] as unknown as [AttentionItem[]];
    expect(requeued[0]).toEqual([expect.objectContaining({ messageId: 2 ** 52 + 32 })]);
  });

  it('busy L0 is requeued and still skips Meta LLM (no scripting)', async () => {
    isCodeActBusy.mockResolvedValueOnce(true);
    const attention: AttentionItem[] = [
      {
        id: 'a2',
        chatId: -1001,
        layer: 'L0',
        pressure: 100,
        reason: 'dm',
        messageId: 42,
        userId: 1,
        textPreview: '在吗',
        createdAt: Date.now(),
        payload: { username: 'u' },
      },
    ];

    const result = await runMetaSession(attention, []);
    expect(result.digest).toBe('l0_auto_only');
    // Unified CodeAct: autoDispatchL0 is pure rules — no LLM classifier involved.
    expect(callWithFallback).not.toHaveBeenCalled();
    expect(enqueueCodeActJob).not.toHaveBeenCalled();
  });

  it('records one Fast Core SocialAct proposal for an L0 direct message without calling a model', async () => {
    config.SOCIAL_DUAL_CORE_ENABLED = true;
    const attention: AttentionItem[] = [{
      id: 'a-fast-core', chatId: -1001234567890, layer: 'L0', pressure: 100,
      reason: 'mention', messageId: 393495, userId: 1000000001,
      textPreview: '千雪怎么了', createdAt: Date.now(),
    }];

    const result = await runMetaSession(attention, []);

    expect(result.digest).toBe('l0_auto_only');
    expect(socialDualCoreEnabledFor).toHaveBeenCalledWith(-1001234567890);
    expect(chooseSocialCore).toHaveBeenCalledWith(expect.objectContaining({
      chatId: -1001234567890,
      layer: 'L0',
      messageId: 393495,
      botAddressed: true,
      isDM: false,
      complexity: 'low',
    }));
    expect(recordFastCoreSocialAct).toHaveBeenCalledOnce();
    expect(recordFastCoreSocialAct).toHaveBeenCalledWith(expect.objectContaining({
      chatId: -1001234567890,
      messageId: 393495,
      userId: 1000000001,
      intent: 'answer',
      replyToMessageId: 393495,
      routingReason: 'fast_l0_direct',
      metaDispatch: { layer: 'L0', decision: 'proposed', interrupt: false },
    }));
    // Fast Core is metadata only: the existing dispatch still runs and no LLM is added.
    expect(callWithFallback).not.toHaveBeenCalled();
    expect(enqueueCodeActJob).toHaveBeenCalledOnce();
  });

  it('does not record Fast Core when dual-core is OFF', async () => {
    const attention: AttentionItem[] = [{
      id: 'a-fast-off', chatId: -1001234567890, layer: 'L0', pressure: 100,
      reason: 'mention', messageId: 393496, userId: 1000000001,
      textPreview: '在吗', createdAt: Date.now(),
    }];

    await runMetaSession(attention, []);

    expect(socialDualCoreEnabledFor).not.toHaveBeenCalled();
    expect(recordFastCoreSocialAct).not.toHaveBeenCalled();
    expect(enqueueCodeActJob).toHaveBeenCalledOnce();
  });

  it('does not record Fast Core when the chat is outside the dual-core graylist', async () => {
    config.SOCIAL_DUAL_CORE_ENABLED = true;
    socialDualCoreEnabledFor.mockReturnValue(false);
    const attention: AttentionItem[] = [{
      id: 'a-fast-gray', chatId: -1001234567890, layer: 'L0', pressure: 100,
      reason: 'mention', messageId: 393497, userId: 1000000001,
      textPreview: '在吗', createdAt: Date.now(),
    }];

    await runMetaSession(attention, []);

    expect(socialDualCoreEnabledFor).toHaveBeenCalledWith(-1001234567890);
    expect(chooseSocialCore).not.toHaveBeenCalled();
    expect(recordFastCoreSocialAct).not.toHaveBeenCalled();
    expect(enqueueCodeActJob).toHaveBeenCalledOnce();
  });

  it('leaves Deep Core decisions to the Meta dispatch path', async () => {
    config.SOCIAL_DUAL_CORE_ENABLED = true;
    chooseSocialCore.mockReturnValue({ core: 'deep', reason: 'deep_complexity' });
    const attention: AttentionItem[] = [{
      id: 'a-deep-core', chatId: -1001234567890, layer: 'L0', pressure: 100,
      reason: 'mention', messageId: 393498, userId: 1000000001,
      textPreview: '帮我分析整个仓库', createdAt: Date.now(),
    }];

    await runMetaSession(attention, []);

    expect(chooseSocialCore).toHaveBeenCalledOnce();
    expect(recordFastCoreSocialAct).not.toHaveBeenCalled();
    expect(enqueueCodeActJob).toHaveBeenCalledOnce();
  });
});
