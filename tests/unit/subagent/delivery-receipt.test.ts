import Database from 'better-sqlite3';
import { readFileSync } from 'node:fs';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

let db: Database.Database;

const envState = vi.hoisted(() => ({
  BOT_TOKEN: 'x',
  BOT_USERNAME: 'bot',
  REDIS_URL: 'redis://127.0.0.1:6379/0',
  SQLITE_PATH: ':memory:',
  SANDBOX_ENABLED: false,
  CODEACT_BANNED_WORDS: [] as string[],
  PROMISE_LOOP_ENABLED: false,
  MASTER_UID: 1,
  SEMANTIC_DUP_ENABLED: false,
  GROUNDING_CHECK_ENABLED: false,
  SEND_GUARD_LAYERED_ENABLED: false,
  SEND_GUARD_LAYERED_CHAT_IDS: [] as number[],
  SEND_GUARD_LLM_TIMEOUT_MS: 1200,
  SEND_GUARD_LLM_SHADOW: false,
  COGNITIVE_RECEIPTS_ENABLED: true,
  COGNITIVE_RECEIPTS_CHAT_IDS: [] as number[],
  COGNITIVE_EVENTS_ENABLED: true,
  COGNITIVE_OUTBOX_ENABLED: false,
  SOCIAL_ACT_SHADOW_ENABLED: false,
  SOCIAL_ACT_SHADOW_CHAT_IDS: [] as number[],
  SOCIAL_DUAL_CORE_ENABLED: false,
  SOCIAL_DUAL_CORE_CHAT_IDS: [] as number[],
}));

const sendMessage = vi.fn(async (..._args: unknown[]) => 101);
const sendChatAction = vi.fn(async () => undefined);
const intents = new Map<string, string>();
const recent = vi.hoisted(() => ({
  getRecent: vi.fn(async () => [] as Array<Record<string, unknown>>),
}));

vi.mock('../../../src/db/sqlite.js', () => ({ getDb: () => db }));
vi.mock('../../../src/env.js', () => ({ env: () => envState }));
vi.mock('../../../src/shared/logger.js', () => ({
  logger: { debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn() },
}));
vi.mock('../../../src/bot/sender/telegram.js', () => ({
  sendMessage: (...args: unknown[]) => sendMessage(...args),
  sendSticker: vi.fn(async () => 1),
  reactToMessage: vi.fn(async () => true),
  sendChatAction: (...args: unknown[]) => sendChatAction(...args),
}));
vi.mock('../../../src/db/redis.js', () => ({
  getRedis: () => ({
    get: vi.fn(async () => null),
    set: vi.fn(async () => 'OK'),
    del: vi.fn(async () => 1),
    hget: vi.fn(async (_key: string, id: string) => intents.get(id) ?? null),
    hsetnx: vi.fn(async (_key: string, id: string, value: string) => {
      if (intents.has(id)) return 0;
      intents.set(id, value);
      return 1;
    }),
    eval: vi.fn(async (_lua: string, _keys: number, _key: string, id: string, expected: string) => {
      if (intents.get(id) !== expected) return 0;
      intents.delete(id);
      return 1;
    }),
  }),
}));
vi.mock('../../../src/pipeline/context/manager.js', () => ({
  getRecent: (...args: unknown[]) => recent.getRecent(...(args as [])),
  addAssistant: vi.fn(async () => undefined),
}));
vi.mock('../../../src/memory/chroma.js', () => ({
  searchMemory: vi.fn(async () => []),
  searchMemoryByUser: vi.fn(async () => []),
  searchOwnerMemory: vi.fn(async () => []),
  memorizeMessage: vi.fn(async () => undefined),
  memorizeAcknowledgedDelivery: vi.fn(async () => undefined),
}));
vi.mock('../../../src/meta/answered.js', () => ({
  markMessageAnswered: vi.fn(async () => undefined),
  answeredTimestamps: vi.fn(async () => [] as number[]),
}));
vi.mock('../../../src/meta/timing-adapter.js', () => ({ noteMetaBotReply: vi.fn(async () => undefined) }));
vi.mock('../../../src/pipeline/reply/anti-repeat.js', () => ({
  checkNearDuplicate: vi.fn(async () => ({ isNearDuplicate: false, ratio: 0 })),
}));
vi.mock('../../../src/knowledge/sticker/store.js', () => ({ getReadyStickersByIntent: () => [] }));
vi.mock('../../../src/tracking/person-identity.js', () => ({
  getPersonIdentity: () => null,
  buildCrossGroupInjection: () => '',
}));
vi.mock('../../../src/metrics/social-ledger.js', () => ({ recordReplySent: vi.fn() }));
vi.mock('../../../src/subagent/post-task-window.js', () => ({ noteBotSpoke: vi.fn() }));

import {
  _resetHostApiRecentBotTextsForTests,
  createHostApi,
} from '../../../src/subagent/host-api.js';
import {
  listActionReceipts,
  listDeliveryReceipts,
  listSilenceReceipts,
} from '../../../src/agent/cognitive-receipts.js';
import { buildRootCorrelationKey } from '../../../src/agent/cognitive-correlation.js';
import { DeliveryError } from '../../../src/shared/delivery-result.js';
import { listSocialActOutcomes, recordMetaSocialActShadow } from '../../../src/agent/social-act.js';

const CHAT = -100123;
const ROOT = buildRootCorrelationKey({ anchorEventId: 'evt-host-1' })!;

beforeEach(() => {
  db = new Database(':memory:');
  db.exec(readFileSync('migrations/0089_cognitive_events.sql', 'utf8'));
  db.exec(readFileSync('migrations/0136_onebot_assignments.sql', 'utf8'));
  intents.clear();
  sendMessage.mockReset();
  sendMessage.mockImplementation(async () => 100 + sendMessage.mock.calls.length);
  sendChatAction.mockReset().mockResolvedValue(undefined);
  recent.getRecent.mockReset().mockResolvedValue([]);
  envState.COGNITIVE_RECEIPTS_ENABLED = true;
  envState.COGNITIVE_RECEIPTS_CHAT_IDS = [];
  envState.SOCIAL_ACT_SHADOW_ENABLED = false;
  envState.SOCIAL_ACT_SHADOW_CHAT_IDS = [];
  envState.SOCIAL_DUAL_CORE_ENABLED = false;
  envState.SOCIAL_DUAL_CORE_CHAT_IDS = [];
  _resetHostApiRecentBotTextsForTests();
});

afterEach(() => db.close());

function makeHost() {
  return createHostApi(CHAT, {
    onEnd: () => {},
    taskId: 'task-receipt-1',
    cognitiveAnchorEventId: 'evt-host-1',
    defaultReplyTo: 77,
    quoteIds: [77],
    maxTextSends: 5,
  });
}

describe('host sendText delivery receipts (capability 1)', () => {
  it('writes a delivery + terminal acked action receipt after the transport ACK', async () => {
    const host = makeHost();
    await host.telegram.sendText('这条消息已成功送达啦', 77, 'final');

    const deliveries = listDeliveryReceipts(ROOT);
    expect(deliveries).toHaveLength(1);
    expect(deliveries[0]!.receipt).toMatchObject({
      actionId: 'send_text:task-receipt-1:1',
      status: 'delivered',
      plannedParts: 1,
      deliveredParts: 1,
      messageIds: [101],
      surface: 'group',
      taskId: 'task-receipt-1',
    });
    const actions = listActionReceipts(ROOT, 'send_text:task-receipt-1:1');
    expect(actions).toHaveLength(1);
    expect(actions[0]!.receipt).toMatchObject({ kind: 'reply', stage: 'acked', terminal: true });
    expect(listSilenceReceipts(ROOT)).toHaveLength(0);
  });

  it('records planned/delivered part counts across segmented bubbles', async () => {
    const host = makeHost();
    await host.telegram.sendText('先看看温度是不是瓶颈吧。别真把小机子给烤熟了喵。别瞎超频！', 77, 'final');

    const deliveries = listDeliveryReceipts(ROOT);
    expect(deliveries).toHaveLength(1);
    const receipt = deliveries[0]!.receipt;
    expect(receipt.status).toBe('delivered');
    expect(receipt.plannedParts).toBeGreaterThan(1);
    expect(receipt.deliveredParts).toBe(receipt.plannedParts);
    expect(receipt.messageIds).toHaveLength(receipt.deliveredParts);
  });

  it('records a blocked guard rejection as silence + blocked action receipt', async () => {
    recent.getRecent.mockResolvedValueOnce([
      { role: 'user', uid: 1, username: 'u', fullName: 'u', textContent: '嫌贵别买', messageId: 10, timestamp: 1, isForwarded: false },
    ]);
    const host = createHostApi(CHAT, {
      onEnd: () => {},
      taskId: 'task-receipt-blocked',
      cognitiveAnchorEventId: 'evt-host-1',
      defaultReplyTo: 10,
    });
    await expect(host.telegram.sendText('嫌贵别买')).rejects.toThrow('echo_user_text');
    expect(sendMessage).not.toHaveBeenCalled();

    const silences = listSilenceReceipts(ROOT);
    expect(silences).toHaveLength(1);
    expect(silences[0]!.receipt).toMatchObject({ stage: 'send_guard', reason: 'near_dup' });
    const actions = listActionReceipts(ROOT);
    expect(actions).toHaveLength(1);
    expect(actions[0]!.receipt).toMatchObject({
      kind: 'reply',
      stage: 'blocked',
      terminal: true,
      reason: 'near_dup',
    });
    expect(listDeliveryReceipts(ROOT)).toHaveLength(0);
  });

  it('records a partial delivery when a later bubble fails', async () => {
    const host = makeHost();
    sendMessage.mockImplementation(async () => {
      if (sendMessage.mock.calls.length >= 2) {
        throw new DeliveryError({
          intentId: 'intent-2',
          revision: 1,
          status: 'unknown',
          chatId: CHAT,
          parts: [],
          plannedPartCount: 1,
          reason: 'timeout',
          error: new Error('transport exploded'),
        });
      }
      return 555;
    });
    await expect(
      host.telegram.sendText('先检查磁盘空间吧。别把日志目录写满了喵。记得清理！', 77, 'final'),
    ).rejects.toThrow('transport exploded');

    const deliveries = listDeliveryReceipts(ROOT);
    expect(deliveries).toHaveLength(1);
    expect(deliveries[0]!.receipt).toMatchObject({
      status: 'partial',
      deliveredParts: 1,
      messageIds: [555],
    });
    expect(deliveries[0]!.receipt.plannedParts).toBeGreaterThan(1);
    const actions = listActionReceipts(ROOT);
    expect(actions[0]!.receipt).toMatchObject({ kind: 'reply', stage: 'unknown', terminal: true });
  });

  it('records an unknown delivery without claiming silence', async () => {
    const host = makeHost();
    sendMessage.mockRejectedValueOnce(new DeliveryError({
      intentId: 'intent-1',
      revision: 1,
      status: 'unknown',
      chatId: CHAT,
      parts: [],
      plannedPartCount: 1,
      reason: 'timeout',
    }));
    await expect(host.telegram.sendText('结果在这里喵', 77, 'final')).rejects.toThrow();

    const deliveries = listDeliveryReceipts(ROOT);
    expect(deliveries).toHaveLength(1);
    expect(deliveries[0]!.receipt).toMatchObject({
      status: 'unknown',
      deliveredParts: 0,
      messageIds: [],
    });
    expect(listSilenceReceipts(ROOT)).toHaveLength(0);
    const actions = listActionReceipts(ROOT);
    expect(actions[0]!.receipt).toMatchObject({ kind: 'reply', stage: 'unknown', terminal: true });
  });

  it('records a blocked receipt when the host is already closed', async () => {
    const host = createHostApi(CHAT, {
      onEnd: () => {},
      taskId: 'task-receipt-closed',
      cognitiveAnchorEventId: 'evt-host-1',
      defaultReplyTo: 77,
      isClosed: () => true,
    });
    await expect(host.telegram.sendText('关掉以后不该发', 77, 'final')).rejects.toThrow('host_closed');

    const silences = listSilenceReceipts(ROOT);
    expect(silences).toHaveLength(1);
    expect(silences[0]!.receipt).toMatchObject({ stage: 'send_guard', reason: 'host_closed' });
    const actions = listActionReceipts(ROOT);
    expect(actions[0]!.receipt).toMatchObject({ stage: 'blocked', terminal: true, reason: 'host_closed' });
    expect(listDeliveryReceipts(ROOT)).toHaveLength(0);
  });

  it('writes nothing when the cognitive receipts flag is OFF', async () => {
    envState.COGNITIVE_RECEIPTS_ENABLED = false;
    const host = makeHost();
    await host.telegram.sendText('关掉回执就不写喵', 77, 'final');
    const rows = db.prepare(
      "SELECT COUNT(*) AS n FROM cognitive_events WHERE type IN ('action_receipt', 'delivery_receipt', 'silence_receipt')",
    ).get() as { n: number };
    expect(rows.n).toBe(0);
  });
});

describe('host sendText SocialAct outcomes (capability 3)', () => {
  function seedProposal(messageId: number) {
    expect(recordMetaSocialActShadow({
      chatId: CHAT,
      messageId,
      layer: 'L1',
      decision: 'proposed',
      routing: { core: 'deep', reason: 'deep_multi_party' },
    })?.inserted).toBe(true);
  }

  it('records a delivered outcome keyed to the host anchor when dual-core is on', async () => {
    envState.SOCIAL_DUAL_CORE_ENABLED = true;
    seedProposal(77);
    const host = makeHost();
    await host.telegram.sendText('这条消息已成功送达啦', 77, 'final');

    const outcomes = listSocialActOutcomes({ chatId: CHAT });
    expect(outcomes).toHaveLength(1);
    expect(outcomes[0]).toMatchObject({
      messageId: 77,
      status: 'delivered',
      plannedBubbleCount: 1,
      deliveredBubbleCount: 1,
      targetMessageIds: [77],
    });
    expect(outcomes[0]!.deliveredMessageIds).toEqual([101]);
  });

  it('records a blocked outcome when a guard rejects before send', async () => {
    envState.SOCIAL_DUAL_CORE_ENABLED = true;
    envState.SOCIAL_DUAL_CORE_CHAT_IDS = [CHAT];
    recent.getRecent.mockResolvedValueOnce([
      { role: 'user', uid: 1, username: 'u', fullName: 'u', textContent: '嫌贵别买', messageId: 10, timestamp: 1, isForwarded: false },
    ]);
    seedProposal(10);
    const host = createHostApi(CHAT, {
      onEnd: () => {},
      taskId: 'task-social-blocked',
      cognitiveAnchorEventId: 'evt-host-1',
      defaultReplyTo: 10,
    });
    await expect(host.telegram.sendText('嫌贵别买')).rejects.toThrow('echo_user_text');

    const outcomes = listSocialActOutcomes({ chatId: CHAT });
    expect(outcomes).toHaveLength(1);
    expect(outcomes[0]).toMatchObject({ messageId: 10, status: 'blocked', reason: 'near_dup' });
  });

  it('records interrupted unknown_delivery when the transport result is unknown', async () => {
    envState.SOCIAL_DUAL_CORE_ENABLED = true;
    seedProposal(77);
    const host = makeHost();
    sendMessage.mockRejectedValueOnce(new DeliveryError({
      intentId: 'intent-1',
      revision: 1,
      status: 'unknown',
      chatId: CHAT,
      parts: [],
      plannedPartCount: 1,
      reason: 'timeout',
    }));
    await expect(host.telegram.sendText('结果在这里喵', 77, 'final')).rejects.toThrow();

    const outcomes = listSocialActOutcomes({ chatId: CHAT });
    expect(outcomes).toHaveLength(1);
    expect(outcomes[0]).toMatchObject({
      messageId: 77,
      status: 'interrupted',
      reason: 'unknown_delivery',
    });
  });

  it('records an outcome through the shadow flag alone, respecting its graylist', async () => {
    envState.SOCIAL_ACT_SHADOW_ENABLED = true;
    envState.SOCIAL_ACT_SHADOW_CHAT_IDS = [CHAT];
    seedProposal(77);
    const host = makeHost();
    await host.telegram.sendText('影子模式下也记结果', 77, 'final');
    expect(listSocialActOutcomes({ chatId: CHAT })).toHaveLength(1);

    envState.SOCIAL_ACT_SHADOW_CHAT_IDS = [-999];
    const host2 = createHostApi(CHAT, {
      onEnd: () => {},
      taskId: 'task-social-shadow-off',
      cognitiveAnchorEventId: 'evt-host-1',
      defaultReplyTo: 77,
      quoteIds: [77],
    });
    await host2.telegram.sendText('不在灰度里不记', 77, 'final');
    expect(listSocialActOutcomes({ chatId: CHAT })).toHaveLength(1);
  });

  it('writes no SocialAct outcome when both flags are OFF', async () => {
    seedProposal(77);
    const host = makeHost();
    await host.telegram.sendText('关掉双核就不记结果喵', 77, 'final');
    expect(listSocialActOutcomes({ chatId: CHAT })).toEqual([]);
  });
});
