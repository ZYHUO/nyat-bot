import { describe, expect, it } from 'vitest';
import type { FormattedMessage } from '../../../src/shared/types.js';
import {
  CONVERSATION_TOPIC_LABELS,
  extractConversationTopics,
} from '../../../src/agent/conversation-field-topics.js';

function msg(overrides: Partial<FormattedMessage> = {}): FormattedMessage {
  return {
    role: 'user',
    uid: 42,
    username: 'user',
    fullName: 'User',
    timestamp: 1_700_000_000,
    messageId: 1,
    textContent: 'hello',
    isForwarded: false,
    ...overrides,
  } as FormattedMessage;
}

describe('conversation topic labels', () => {
  it('returns an empty list for missing or empty input', () => {
    expect(extractConversationTopics([])).toEqual([]);
    expect(extractConversationTopics(undefined as unknown as FormattedMessage[])).toEqual([]);
    expect(extractConversationTopics([msg({ timestamp: 0 })])).toEqual([]);
  });

  it('returns only coarse labels in fixed order and never leaks message text', () => {
    const secret = '私密正文不要出现在话题标签里 https://example.com';
    const topics = extractConversationTopics([
      msg({ messageId: 1, timestamp: 1_700_000_001, textContent: secret }),
      msg({ messageId: 2, timestamp: 1_700_000_002, textContent: '看这个？', imageFileId: 'photo-1' }),
      msg({ messageId: 3, timestamp: 1_700_000_003, textContent: '嗯', sticker: {
        emoji: '😺', fileId: 'sticker-1', fileUniqueId: 'uniq-1',
      } }),
    ]);
    expect(topics.length).toBeGreaterThan(0);
    expect(topics).toEqual(CONVERSATION_TOPIC_LABELS.filter((label) => topics.includes(label)));
    expect(JSON.stringify(topics)).not.toContain('私密');
    expect(JSON.stringify(topics)).not.toContain('example.com');
    expect(topics).toContain('link');
    expect(topics).toContain('photo');
    expect(topics).toContain('sticker');
    expect(topics).toContain('question');
  });

  it('marks a question unresolved only when it follows the last bot message', () => {
    const unresolved = extractConversationTopics([
      msg({ messageId: 1, timestamp: 1_700_000_001, role: 'assistant', isBot: true, textContent: '先看看' }),
      msg({ messageId: 2, timestamp: 1_700_000_002, textContent: '为什么？' }),
    ]);
    expect(unresolved).toContain('unresolved_question');

    const resolved = extractConversationTopics([
      msg({ messageId: 1, timestamp: 1_700_000_001, textContent: '为什么？' }),
      msg({ messageId: 2, timestamp: 1_700_000_002, role: 'assistant', isBot: true, textContent: '因为' }),
    ]);
    expect(resolved).toContain('question');
    expect(resolved).not.toContain('unresolved_question');
  });

  it('labels multi-party, high pace, media and reply edges', () => {
    const recent = [1, 2, 3, 4, 5].map((i) => msg({
      messageId: i,
      uid: i <= 3 ? i : 1,
      timestamp: 1_700_000_000 + i,
      textContent: `消息 ${i}`,
      ...(i === 1 ? { voiceFileId: 'voice-1' } : {}),
      ...(i === 2 ? { documentFileId: 'doc-1' } : {}),
      ...(i === 3 ? { replyTo: { messageId: 99, uid: 77, fullName: 'Bot', textSnippet: 'hi' } } : {}),
      ...(i === 4 ? { textContent: '找 @someone 看' } : {}),
    }));
    const topics = extractConversationTopics(recent, { botUid: 77, botAddressed: true, maxTopics: 12 });
    expect(topics).toEqual(expect.arrayContaining([
      'multi_party', 'high_pace', 'voice', 'document', 'reply_edge', 'mention', 'bot_addressed',
    ]));
  });

  it('enforces maxTopics and window budgets deterministically', () => {
    const recent = [
      msg({ messageId: 1, timestamp: 1_700_000_001, textContent: '旧消息？', imageFileId: 'p1' }),
      msg({ messageId: 2, timestamp: 1_700_000_002, textContent: '新消息？', sticker: {
        emoji: '😺', fileId: 's1', fileUniqueId: 'u1',
      }, replyTo: { messageId: 1, uid: 99, fullName: 'Bot', textSnippet: 'x' } }),
    ];
    // Fixed label order wins over input order: the single windowed message is an
    // unanswered question, and maxTopics slices after the canonical ordering.
    expect(extractConversationTopics(recent, { maxTopics: 2, window: 1 })).toEqual([
      'unresolved_question',
      'question',
    ]);
    expect(extractConversationTopics(recent, { maxTopics: 2, window: 1 }).length).toBeLessThanOrEqual(2);
  });

  it('fails closed on malformed entries instead of throwing', () => {
    const topics = extractConversationTopics([
      null as unknown as FormattedMessage,
      msg({ timestamp: Number.NaN }),
      msg({ timestamp: 1_700_000_005, textContent: '正常问题？' }),
    ]);
    expect(topics).toEqual(['unresolved_question', 'question']);
  });
});
