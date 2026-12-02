import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const mocks = vi.hoisted(() => ({
  callWithFallback: vi.fn(),
  listJournalGroupTopics: vi.fn(),
  sendMessage: vi.fn(),
  recordChannelPost: vi.fn(),
  reserveChannelPost: vi.fn(),
  commitChannelPost: vi.fn(),
  holdChannelAccounting: vi.fn(),
  releaseChannelPost: vi.fn(),
  getRecent: vi.fn(),
  env: {
    MASTER_UID: 123,
    DREAM_JOURNAL_ENABLED: true,
    DREAM_JOURNAL_GROUP_TOPICS: true,
    DREAM_JOURNAL_PUBLISH_CHANNEL: true,
    DREAM_JOURNAL_CHAT_ID: 999,
    DREAM_JOURNAL_DIR: '',
    DREAM_JOURNAL_USAGE: 'reply',
  },
}));

vi.mock('../../../src/ai/fallback.js', () => ({ callWithFallback: mocks.callWithFallback }));
vi.mock('../../../src/env.js', () => ({ env: () => mocks.env }));
vi.mock('../../../src/shared/logger.js', () => ({ logger: { info: vi.fn(), warn: vi.fn(), debug: vi.fn(), error: vi.fn() } }));
vi.mock('../../../src/meta/global-state.js', () => ({ getGlobalState: () => ({ recentDigests: () => [] }) }));
vi.mock('../../../src/meta/digest-scope.js', () => ({
  digestBelongsToChat: (a: unknown, b: unknown) => a === b,
  isDigestSourceChatId: (value: unknown) => typeof value === 'number' && value > 0,
}));
vi.mock('../../../src/admin/business-config.js', () => ({
  effectiveJournalConfig: () => ({ settings: { enabled: true, publishToSource: false }, revision: 1 }),
}));
vi.mock('../../../src/bot/sender/telegram.js', () => ({ sendMessage: mocks.sendMessage }));
vi.mock('../../../src/bot/bot.js', () => ({ getBot: vi.fn() }));
vi.mock('../../../src/cron/channel-chat.js', () => ({
  reserveChannelPost: mocks.reserveChannelPost,
  commitChannelPost: mocks.commitChannelPost,
  holdChannelAccounting: mocks.holdChannelAccounting,
  releaseChannelPost: mocks.releaseChannelPost,
}));
vi.mock('../../../src/cron/journal-group-topics.js', () => ({ listJournalGroupTopics: mocks.listJournalGroupTopics }));
vi.mock('../../../src/pipeline/context/manager.js', () => ({ getRecent: mocks.getRecent }));
vi.mock('../../../src/db/redis.js', () => ({
  getRedis: () => ({ lrange: async () => [], set: async () => 'OK' }),
}));

import { dreamJournalPath, tryWriteDreamJournal } from '../../../src/cron/dream-journal.js';

let root: string;
beforeEach(async () => {
  root = await mkdtemp(join(tmpdir(), 'nyat-dream-journal-'));
  mocks.env.DREAM_JOURNAL_DIR = root;
  mocks.callWithFallback.mockReset().mockImplementation(async ({ messages }: { messages: { content: string }[] }) => {
    const prompt = messages[1]?.content ?? '';
    return {
      content: prompt.includes('今日群聊话题类别')
        ? 'WRITE\n\n今天想到群聊里那些匿名话题，觉得轻松又真实。'
        : 'WRITE\n\n今天私聊里提到的事实让本喵记得很清楚。',
      label: 'test', model: 'test', latencyMs: 1,
    };
  });
  mocks.listJournalGroupTopics.mockReset().mockResolvedValue(['编程和数码']);
  mocks.sendMessage.mockReset().mockResolvedValue(undefined);
  mocks.recordChannelPost.mockReset().mockResolvedValue(undefined);
  mocks.reserveChannelPost.mockReset().mockResolvedValue({ allowed: true, reservation: { token: 'test-token', nowSec: 1_700_000_000 } });
  mocks.commitChannelPost.mockReset().mockResolvedValue(true);
  mocks.holdChannelAccounting.mockReset().mockResolvedValue(undefined);
  mocks.releaseChannelPost.mockReset().mockResolvedValue(undefined);
  mocks.getRecent.mockReset().mockResolvedValue([{
    role: 'user', uid: 1, fullName: 'Owner', textContent: 'private evidence marker', timestamp: Date.now(),
  }]);
});
afterEach(async () => { await rm(root, { recursive: true, force: true }); });

describe('dream journal group topics', () => {
  it('writes the anonymous group-topic journal without suppressing the private journal', async () => {
    const result = await tryWriteDreamJournal({ slot: 'free', sourceChatId: 123, includeGroupTopics: true, force: true });
    expect(result.wrote).toBe(true);
    expect(mocks.callWithFallback).toHaveBeenCalledTimes(2);

    const privatePath = dreamJournalPath(undefined, { sourceChatId: 123 });
    const privatePrompt = mocks.callWithFallback.mock.calls
      .map(call => (call[0] as { messages: { content: string }[] }).messages[1]?.content ?? '')
      .find(prompt => prompt.includes('private evidence marker'));
    expect(privatePrompt).toBeDefined();
    const privateDocument = await readFile(privatePath, 'utf8');
    expect(privateDocument).toContain('今天私聊里提到的事实让本喵记得很清楚。');

    const groupPath = join(root, 'group-topics', `${privatePath.split('/').at(-1)}`);
    const groupDocument = await readFile(groupPath, 'utf8');
    expect(groupDocument).toContain('今天想到群聊里那些匿名话题');
    expect(groupDocument).not.toContain('private evidence marker');

    // Only the anonymous group-topic entry is published to the configured channel.
    expect(mocks.sendMessage).toHaveBeenCalledTimes(1);
    expect(mocks.sendMessage).toHaveBeenCalledWith(-100999, expect.stringContaining('今天想到群聊里那些匿名话题'));
    expect(mocks.sendMessage).not.toHaveBeenCalledWith(-100999, expect.stringContaining('今天私聊里提到的事实'));
  });

  it('never publishes the private journal to the configured channel when group-topic mode has no topics', async () => {
    mocks.listJournalGroupTopics.mockResolvedValue([]);
    const result = await tryWriteDreamJournal({ slot: 'free', sourceChatId: 123, includeGroupTopics: true, force: true });
    expect(result.wrote).toBe(true);
    expect(mocks.sendMessage).not.toHaveBeenCalled();
  });

  it('never publishes a non-master private journal to the configured channel in group-topic mode', async () => {
    const result = await tryWriteDreamJournal({ slot: 'free', sourceChatId: 456, includeGroupTopics: true, force: true });
    expect(result.wrote).toBe(true);
    expect(mocks.listJournalGroupTopics).not.toHaveBeenCalled();
    expect(mocks.sendMessage).not.toHaveBeenCalled();
  });

  it('reports private-journal failure even when the group companion succeeds', async () => {
    mocks.sendMessage.mockResolvedValue(123);
    mocks.callWithFallback.mockImplementation(async ({ messages }: { messages: { content: string }[] }) => {
      const prompt = messages[1]?.content ?? '';
      if (prompt.includes('今日群聊话题类别')) {
        return { content: 'WRITE\n\n今天想到群聊里那些匿名话题，觉得轻松又真实。', label: 'test', model: 'test', latencyMs: 1 };
      }
      throw new Error('private llm failed');
    });
    const result = await tryWriteDreamJournal({ slot: 'free', sourceChatId: 123, includeGroupTopics: true, force: true });
    expect(result).toMatchObject({ wrote: false, path: null, reason: 'llm_failed' });
    const privatePath = dreamJournalPath(undefined, { sourceChatId: 123 });
    const groupPath = join(root, 'group-topics', privatePath.split('/').at(-1)!);
    expect(await readFile(groupPath, 'utf8')).toContain('今天想到群聊里那些匿名话题');
  });

  it('still writes the private journal when the optional group companion fails', async () => {
    await writeFile(join(root, 'group-topics'), 'blocked companion directory');
    const result = await tryWriteDreamJournal({ slot: 'free', sourceChatId: 123, includeGroupTopics: true, force: true });
    expect(result.wrote).toBe(true);
    const privatePath = dreamJournalPath(undefined, { sourceChatId: 123 });
    expect(await readFile(privatePath, 'utf8')).toContain('今天私聊里提到的事实让本喵记得很清楚。');
  });

  it('runs the private journal but surfaces companion accounting-hold failures', async () => {
    const { DeliveryError } = await import('../../../src/shared/delivery-result.js');
    mocks.sendMessage.mockRejectedValueOnce(new DeliveryError({
      intentId: 'journal-ambiguous', revision: 1, status: 'unknown', chatId: -100999,
      parts: [], plannedPartCount: 1, reason: 'timeout',
    }));
    mocks.holdChannelAccounting.mockRejectedValueOnce(new Error('accounting hold failed'));
    await expect(tryWriteDreamJournal({ slot: 'free', sourceChatId: 123, includeGroupTopics: true, force: true }))
      .rejects.toThrow('accounting hold failed');
    expect(mocks.callWithFallback).toHaveBeenCalledTimes(2);
    const privatePath = dreamJournalPath(undefined, { sourceChatId: 123 });
    expect(await readFile(privatePath, 'utf8')).toContain('今天私聊里提到的事实让本喵记得很清楚。');
  });
});
