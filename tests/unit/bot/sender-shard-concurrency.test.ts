import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const f = vi.hoisted(() => ({
  api: { sendMessage: vi.fn() },
  redis: vi.fn(),
  observe: vi.fn(),
  envState: { ONEBOT_MEDIA_ENABLED: true } as Record<string, unknown>,
}));
vi.mock('../../../src/bot/bot.js', () => ({ getBot: () => ({ api: f.api }) }));
vi.mock('../../../src/env.js', () => ({ env: () => f.envState }));
vi.mock('../../../src/db/redis.js', () => ({ getRedis: () => ({ set: f.redis }) }));
vi.mock('../../../src/tracking/speech-meter.js', () => ({ recordSpeech: vi.fn() }));
vi.mock('../../../src/tracking/reply-activity.js', () => ({ recordBotReply: vi.fn() }));
vi.mock('../../../src/agent/reverse-valve.js', () => ({ recordBotMessageForConnectivity: vi.fn(async () => {}) }));
vi.mock('../../../src/meta/answered.js', () => ({ markMessageAnswered: vi.fn() }));
vi.mock('../../../src/shared/logger.js', () => ({ logger: { debug: vi.fn(), info: vi.fn(), warn: vi.fn() } }));
vi.mock('../../../src/metrics/registry.js', () => ({ incrCounter: vi.fn(), observeHistogram: f.observe }));
vi.mock('../../../src/shared/outbound-privacy.js', () => ({ assertOutboundText: vi.fn(), assertOutboundFile: vi.fn() }));
vi.mock('../../../src/platform/telegram-guard.js', () => ({ assertTelegramPayload: vi.fn() }));
vi.mock('../../../src/platform/onebot-notices.js', () => ({ getOneBotGroupNoticeState: () => null, isOneBotMessageRecalled: () => false }));
vi.mock('../../../src/platform/onebot-media.js', () => ({ resolveOneBotMedia: vi.fn() }));
vi.mock('../../../src/platform/identity-store.js', () => ({
  isPlatformInternalId: (id: number | string) => Math.abs(Number(id)) >= 2 ** 52,
  findConversationRef: vi.fn(), findMessageRef: vi.fn(),
  findUserRef: () => null, getOrCreateMessageId: () => 2 ** 52 + 2,
}));

import { sendMessageDetailed } from '../../../src/bot/sender/telegram.js';

type Deferred<T> = { promise: Promise<T>; resolve: (value: T) => void; reject: (reason?: unknown) => void };
function deferred<T>(): Deferred<T> {
  let resolve!: (value: T) => void;
  let reject!: (reason?: unknown) => void;
  const promise = new Promise<T>((res, rej) => { resolve = res; reject = rej; });
  return { promise, resolve, reject };
}
const tick = () => new Promise(resolve => setTimeout(resolve, 0));

let pending: Array<Deferred<{ message_id: number; text: string }>>;

beforeEach(() => {
  vi.clearAllMocks();
  for (const key of Object.keys(f.envState)) delete f.envState[key];
  f.envState.ONEBOT_MEDIA_ENABLED = true;
  pending = [];
  f.redis.mockResolvedValue('OK');
  f.api.sendMessage.mockImplementation(() => {
    const next = deferred<{ message_id: number; text: string }>();
    pending.push(next);
    return next.promise;
  });
});
afterEach(() => { vi.useRealTimers(); });

describe('Telegram shard delivery strategy (S08)', () => {
  it('default OFF sends shards serially after the first-shard ACK', async () => {
    const sending = sendMessageDetailed(-100, 'a'.repeat(9000), 10);
    await tick();
    expect(f.api.sendMessage).toHaveBeenCalledTimes(1);
    pending[0]!.resolve({ message_id: 101, text: 'shard-0' });
    await tick();
    expect(f.observe).toHaveBeenCalledWith('telegram_send_ms', { stage: 'first_ack', surface: 'group' }, expect.any(Number));
    expect(f.api.sendMessage).toHaveBeenCalledTimes(2);
    pending[1]!.resolve({ message_id: 102, text: 'shard-1' });
    await tick();
    expect(f.api.sendMessage).toHaveBeenCalledTimes(3);
    pending[2]!.resolve({ message_id: 103, text: 'shard-2' });
    const result = await sending;
    expect(result).toMatchObject({ status: 'sent', plannedPartCount: 3 });
    expect(result.parts.map(part => part.partIndex)).toEqual([0, 1, 2]);
  });

  it('sends the first shard alone, then bounded concurrent shards, sorted by partIndex', async () => {
    Object.assign(f.envState, { TELEGRAM_SHARD_CONCURRENCY_ENABLED: true, TELEGRAM_SHARD_CONCURRENCY: 2 });
    const sending = sendMessageDetailed(-100, 'a'.repeat(13000), 10);
    await tick();
    expect(f.api.sendMessage).toHaveBeenCalledTimes(1);
    pending[0]!.resolve({ message_id: 201, text: 'shard-0' });
    await tick();
    expect(f.api.sendMessage).toHaveBeenCalledTimes(3);
    expect(f.observe).toHaveBeenCalledWith('telegram_send_ms', { stage: 'first_ack', surface: 'group' }, expect.any(Number));
    // Finish shard 2 before shard 1: the result must still be ordered.
    pending[2]!.resolve({ message_id: 203, text: 'shard-2' });
    await tick();
    expect(f.api.sendMessage).toHaveBeenCalledTimes(4);
    pending[1]!.resolve({ message_id: 202, text: 'shard-1' });
    pending[3]!.resolve({ message_id: 204, text: 'shard-3' });
    const result = await sending;
    expect(result).toMatchObject({ status: 'sent', plannedPartCount: 4 });
    expect(result.parts.map(part => part.partIndex)).toEqual([0, 1, 2, 3]);
    expect(result.parts.map(part => part.messageId)).toEqual([201, 202, 203, 204]);
  });

  it('stops dispatching new shards after a failure while preserving already-ACKed shards', async () => {
    Object.assign(f.envState, { TELEGRAM_SHARD_CONCURRENCY_ENABLED: true, TELEGRAM_SHARD_CONCURRENCY: 2 });
    const sending = sendMessageDetailed(-100, 'a'.repeat(13000), 10);
    await tick();
    pending[0]!.resolve({ message_id: 301, text: 'shard-0' });
    await tick();
    expect(f.api.sendMessage).toHaveBeenCalledTimes(3);
    pending[1]!.reject(new Error('400 Bad Request: chat not found'));
    await tick();
    pending[2]!.resolve({ message_id: 303, text: 'shard-2' });
    const result = await sending;
    expect(result).toMatchObject({ status: 'failed', plannedPartCount: 4 });
    expect(result.parts.map(part => part.partIndex)).toEqual([0, 2]);
    expect(f.api.sendMessage).toHaveBeenCalledTimes(3);
  });

  it('honours the chat graylist and keeps non-listed chats serial', async () => {
    Object.assign(f.envState, {
      TELEGRAM_SHARD_CONCURRENCY_ENABLED: true,
      TELEGRAM_SHARD_CONCURRENCY: 2,
      TELEGRAM_SHARD_CONCURRENCY_CHAT_IDS: [-200],
    });
    const sending = sendMessageDetailed(-100, 'a'.repeat(9000), 10);
    await tick();
    pending[0]!.resolve({ message_id: 401, text: 'shard-0' });
    await tick();
    expect(f.api.sendMessage).toHaveBeenCalledTimes(2);
    pending[1]!.resolve({ message_id: 402, text: 'shard-1' });
    await tick();
    expect(f.api.sendMessage).toHaveBeenCalledTimes(3);
    pending[2]!.resolve({ message_id: 403, text: 'shard-2' });
    expect((await sending).status).toBe('sent');
  });

  it('a 429 backoff on one chat does not delay another chat', async () => {
    vi.useFakeTimers();
    let firstChatAttempt = true;
    f.api.sendMessage.mockImplementation((chatId: number) => {
      if (chatId === -100 && firstChatAttempt) {
        firstChatAttempt = false;
        return Promise.reject(new Error('429 Too Many Requests: retry after 1'));
      }
      return Promise.resolve({ message_id: 501, text: 'ok' });
    });
    let firstSettled = false;
    const firstChat = sendMessageDetailed(-100, 'hi').then(result => { firstSettled = true; return result; });
    const secondChat = sendMessageDetailed(-200, 'hi');
    await vi.advanceTimersByTimeAsync(0);
    expect((await secondChat).status).toBe('sent');
    expect(firstSettled).toBe(false);
    await vi.advanceTimersByTimeAsync(1000);
    expect((await firstChat).status).toBe('sent');
    expect(f.observe).toHaveBeenCalledWith('telegram_429_backoff_ms', { operation: 'sendMessage' }, 1000);
  });
});
