import { beforeEach, describe, expect, it, vi } from 'vitest';
import { createDeliveryIntentRedis } from '../../helpers/delivery-intent-redis.js';
const intentRedis = createDeliveryIntentRedis();
beforeEach(() => intentRedis.reset());

// 2026-09-19 production: one task answered 「眼熟」with THREE sendText calls and
// #1 and #3 both carried replyTo=265827. The existing rule ("segmented send:
// only the first bubble carries reply_to") only applied WITHIN one sendText call
// — separate calls each resolved their own anchor.
//
// The legitimate multi-anchor case is burst replies to DIFFERENT people, where
// each id is genuinely different. So the invariant is per-message-id, not per-call.

const sendMessage = vi.fn(async (_chatId: number, _text: string, replyTo?: number) => {
  void replyTo;
  return 4242;
});

// This ordinary-task fixture has no owner assignment; durable grant behavior
// is exercised separately with the real assignment store and its migrations.
vi.mock('../../../src/platform/onebot-assignment-store.js', async importOriginal => ({
  ...await importOriginal<typeof import('../../../src/platform/onebot-assignment-store.js')>(),
  assertOneBotAssignmentTask: () => null,
}));
vi.mock('../../../src/bot/sender/telegram.js', () => ({
  sendMessage: (...a: unknown[]) => sendMessage(...(a as [number, string, number?])),
  sendSticker: vi.fn(async () => 1),
  reactToMessage: vi.fn(async () => true),
  sendChatAction: vi.fn(async () => undefined),
}));
vi.mock('../../../src/env.js', () => ({ env: () => ({ CODEACT_BANNED_WORDS: [] }) }));
vi.mock('../../../src/memory/chroma.js', () => ({
  searchMemory: vi.fn(async () => []),
  searchMemoryByUser: vi.fn(async () => []),
  memorizeMessage: vi.fn(async () => undefined),
}));
vi.mock('../../../src/pipeline/context/manager.js', () => ({
  addAssistant: vi.fn(async () => undefined),
  getRecent: vi.fn(async () => []),
}));
vi.mock('../../../src/db/redis.js', () => ({ getRedis: () => ({ ...intentRedis, set: vi.fn(async () => 'OK') }) }));
vi.mock('../../../src/meta/timing-adapter.js', () => ({ noteMetaBotReply: vi.fn(async () => undefined) }));
vi.mock('../../../src/meta/answered.js', () => ({ markMessageAnswered: vi.fn(async () => undefined),
  answeredTimestamps: vi.fn(async () => [] as number[]) }));

const { createHostApi } = await import('../../../src/subagent/host-api.js');

describe('duplicate reply anchors within one task', () => {
  it('keeps the repeat gate on a retry after the first attempt was vetoed', async () => {
    const { answeredTimestamps } = await import('../../../src/meta/answered.js');
    const now = Math.floor(Date.now() / 1000);
    vi.mocked(answeredTimestamps).mockResolvedValueOnce([now - 12, now - 1]).mockResolvedValueOnce([now - 12, now - 1]);
    sendMessage.mockClear();
    const host = createHostApi(-100, { onEnd: () => {}, defaultReplyTo: 111, taskId: 'retry' });
    await expect(host.telegram.sendText('first attempt')).rejects.toThrow('连着回同一条');
    await expect(host.telegram.sendText('next attempt')).rejects.toThrow('连着回同一条');
    expect(sendMessage).not.toHaveBeenCalled();
    await host.telegram.sendText('after the window');
    expect(sendMessage.mock.calls.map(call => call[2])).toEqual([111]);
  });

  it('does not let a concurrent request pass an undecided anchor gate unquoted', async () => {
    const { answeredTimestamps } = await import('../../../src/meta/answered.js');
    const pending = Promise.withResolvers<number[]>();
    vi.mocked(answeredTimestamps).mockReset().mockResolvedValue([]).mockReturnValueOnce(pending.promise);
    sendMessage.mockClear();
    const host = createHostApi(-100, { onEnd: () => {}, defaultReplyTo: 111, taskId: 'race' });
    const first = host.telegram.sendText('original');
    try {
      await vi.waitFor(() => expect(answeredTimestamps).toHaveBeenCalled());
      await expect(host.telegram.sendText('concurrent')).rejects.toThrow('reply_anchor_pending');
      expect(sendMessage).not.toHaveBeenCalled();
    } finally {
      pending.resolve([]);
      await first;
    }
    expect(sendMessage.mock.calls.map(call => call[2])).toEqual([111]);
  });

  it('quotes the message once, then drops the repeated anchor', async () => {
    sendMessage.mockClear();
    const host = createHostApi(-1001000000002, {
      onEnd: () => {},
      defaultReplyTo: 265827,
      quoteIds: [265827],
      taskId: 't1',
    });
    // maxTextSends defaults to 2 — the production case used 3, so raise it to
    // reproduce the actual shape rather than tripping the cap first.
    const host3 = createHostApi(-1001000000002, {
      onEnd: () => {},
      defaultReplyTo: 265827,
      quoteIds: [265827],
      taskId: 't1',
      maxTextSends: 6,
    });
    await host3.telegram.sendText('你搬的？', 265827);
    await host3.telegram.sendText('搬的哪块石？', 265827);
    await host3.telegram.sendText('灵车也搬石？', 265827);

    const anchored = sendMessage.mock.calls.filter((c) => c[2] === 265827);
    expect(anchored).toHaveLength(1); // exactly one message carries the anchor
    expect(sendMessage).toHaveBeenCalledTimes(3); // all three still go out
  });

  it('still honours distinct anchors for a real burst (different people)', async () => {
    sendMessage.mockClear();
    const host = createHostApi(-1001000000002, {
      onEnd: () => {},
      quoteIds: [111, 222],
      taskId: 't2',
      maxTextSends: 6,
    });
    await host.telegram.sendText('回甲', 111);
    await host.telegram.sendText('回乙', 222);
    expect(sendMessage.mock.calls.map((c) => c[2])).toEqual([111, 222]);
  });
});
