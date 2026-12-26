import Database from 'better-sqlite3';
import { readFileSync } from 'node:fs';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

let db: Database.Database;

vi.mock('../../../src/db/sqlite.js', () => ({ getDb: () => db }));
vi.mock('../../../src/shared/logger.js', () => ({
  logger: { debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn() },
}));

import { buildHostCapabilitySnapshot } from '../../../src/agent/nyatos-contracts.js';
import { compileSocialActProposal } from '../../../src/agent/social-act-compiler.js';
import {
  _resetSocialActHostExecutorForTests,
  executeSocialActPlan,
  type SocialActHostTransport,
} from '../../../src/agent/social-act-host-executor.js';
import {
  listSocialActOutcomes,
  recordSocialActProposal,
  type SocialActProposal,
} from '../../../src/agent/social-act.js';
import { DeliveryError } from '../../../src/shared/delivery-result.js';

const CHAT = -100;
const MSG = 77;
const scope = { visibility: 'chat' as const, chatId: CHAT };

function proposal(overrides: Partial<SocialActProposal> = {}): SocialActProposal {
  return {
    schema: 'social_act.v1',
    scope,
    correlationId: `social-act:${CHAT}:${MSG}`,
    source: 'model',
    intent: 'answer',
    replyToMessageId: MSG,
    thoughtUnits: [],
    bubbles: [{ text: '第一段' }, { text: '第二段' }],
    media: [],
    capability: buildHostCapabilitySnapshot({
      scope,
      chatKind: 'group',
      observedEffects: { canSendText: true, canSendMedia: true },
    }),
    ...overrides,
  };
}

function planFor(overrides: Partial<SocialActProposal> = {}) {
  const compiled = compileSocialActProposal(proposal(overrides));
  expect(compiled).not.toBeNull();
  return compiled!;
}

function makeTransport(overrides: Partial<SocialActHostTransport> = {}): SocialActHostTransport {
  let next = 500;
  return {
    sendText: vi.fn(async () => ({ messageId: next++ })),
    sendSticker: vi.fn(async () => ({ messageId: next++ })),
    sendVoice: vi.fn(async () => ({ messageId: next++ })),
    sendPhoto: vi.fn(async () => ({ messageId: next++ })),
    sendDocument: vi.fn(async () => ({ messageId: next++ })),
    sendPoll: vi.fn(async () => ({ messageId: next++ })),
    react: vi.fn(async () => true),
    sendTyping: vi.fn(async () => undefined),
    nowSec: () => 1_700_000_100,
    sleep: vi.fn(async () => undefined),
    ...overrides,
  };
}

beforeEach(() => {
  db = new Database(':memory:');
  db.exec(readFileSync('migrations/0089_cognitive_events.sql', 'utf8'));
  _resetSocialActHostExecutorForTests();
});

afterEach(() => {
  _resetSocialActHostExecutorForTests();
  db.close();
});

describe('SocialAct host executor', () => {
  it('delivers bubbles through the injected transport and records the outcome', async () => {
    expect(recordSocialActProposal(proposal(), { messageId: MSG })?.inserted).toBe(true);
    const transport = makeTransport();
    const result = await executeSocialActPlan(planFor(), transport, { messageId: MSG });

    expect(result.status).toBe('delivered');
    expect(result.plannedBubbleCount).toBe(2);
    expect(result.deliveredBubbleCount).toBe(2);
    expect(result.messageIds).toHaveLength(2);
    expect(transport.sendText).toHaveBeenCalledTimes(2);
    expect(transport.sendText).toHaveBeenNthCalledWith(1, CHAT, '第一段', { replyToMessageId: MSG });
    expect(transport.sendText).toHaveBeenNthCalledWith(2, CHAT, '第二段', undefined);

    const outcomes = listSocialActOutcomes({ chatId: CHAT });
    expect(outcomes).toHaveLength(1);
    expect(outcomes[0]).toMatchObject({
      messageId: MSG,
      status: 'delivered',
      plannedBubbleCount: 2,
      deliveredBubbleCount: 2,
      deliveredMessageIds: result.messageIds,
    });
    expect(result.inserted).toBe(true);
  });

  it('does not claim delivery when no proposal exists, but still returns the transport result', async () => {
    const transport = makeTransport();
    const result = await executeSocialActPlan(planFor(), transport, { messageId: MSG });
    expect(result.status).toBe('delivered');
    expect(result.deliveredBubbleCount).toBe(2);
    expect(result.inserted).toBeUndefined();
    expect(listSocialActOutcomes({ chatId: CHAT })).toHaveLength(0);
  });

  it('blocks a non-executable plan with the compiler reason and never touches the transport', async () => {
    const plan = planFor({
      capability: buildHostCapabilitySnapshot({
        scope,
        observedEffects: { canSendText: false },
      }),
    });
    const transport = makeTransport();
    const result = await executeSocialActPlan(plan, transport, { messageId: MSG });
    expect(result.status).toBe('blocked');
    expect(result.reason).toBe('text_capability_unavailable');
    expect(transport.sendText).not.toHaveBeenCalled();
  });

  it.each(['pause', 'observe'] as const)('treats %s as explicit silence with no transport call', async intent => {
    const plan = planFor({ intent, bubbles: [] });
    const transport = makeTransport();
    const result = await executeSocialActPlan(plan, transport, { messageId: MSG });
    expect(result.status).toBe('silent');
    expect(result.reason).toBe(`intent_${intent}`);
    expect(result.deliveredBubbleCount).toBe(0);
    expect(transport.sendText).not.toHaveBeenCalled();
  });

  it('defers media whose capability is unknown instead of sending it', async () => {
    const plan = planFor({
      bubbles: [{ text: '看图' }],
      media: [{ kind: 'photo', source: 'photo-1', purpose: 'explain' }],
      capability: buildHostCapabilitySnapshot({
        scope,
        observedEffects: { canSendText: true, canSendMedia: null },
      }),
    });
    const transport = makeTransport();
    const result = await executeSocialActPlan(plan, transport, { messageId: MSG });
    expect(result.status).toBe('delivered');
    expect(result.deferredMedia).toEqual([
      { kind: 'photo', purpose: 'explain', reason: 'capability_unknown' },
    ]);
    expect(transport.sendPhoto).not.toHaveBeenCalled();
    expect(result.messageIds).toHaveLength(1);
  });

  it('returns the first result for a repeated chat/message without a second send', async () => {
    const transport = makeTransport();
    const plan = planFor();
    const first = await executeSocialActPlan(plan, transport, { messageId: MSG });
    const second = await executeSocialActPlan(plan, transport, { messageId: MSG });
    expect(second).toBe(first);
    expect(transport.sendText).toHaveBeenCalledTimes(2);
  });

  it('keeps the resend guard keyed by message id across different plans', async () => {
    const transport = makeTransport();
    await executeSocialActPlan(planFor({ bubbles: [{ text: '甲' }] }), transport, { messageId: MSG });
    const second = await executeSocialActPlan(planFor({ bubbles: [{ text: '乙' }] }), transport, { messageId: MSG });
    expect(second.deliveredBubbleCount).toBe(1);
    expect(transport.sendText).toHaveBeenCalledTimes(1);
  });

  it('records partial delivery when a later bubble fails', async () => {
    let calls = 0;
    const transport = makeTransport({
      sendText: vi.fn(async () => {
        calls += 1;
        if (calls >= 2) throw new Error('network reset');
        return { messageId: 601 };
      }),
    });
    const result = await executeSocialActPlan(planFor(), transport, { messageId: MSG });
    expect(result.status).toBe('interrupted');
    expect(result.reason).toBe('partial_delivery');
    expect(result.deliveredBubbleCount).toBe(1);
    expect(result.messageIds).toEqual([601]);
  });

  it('marks an unclassified transport error on the first bubble as unknown delivery', async () => {
    const transport = makeTransport({
      sendText: vi.fn(async () => {
        throw new DeliveryError({
          intentId: 'intent-1',
          revision: 1,
          status: 'unknown',
          chatId: CHAT,
          parts: [],
          plannedPartCount: 2,
          reason: 'timeout',
        });
      }),
    });
    const result = await executeSocialActPlan(planFor(), transport, { messageId: MSG });
    expect(result.status).toBe('interrupted');
    expect(result.reason).toBe('unknown_delivery');
    expect(result.deliveredBubbleCount).toBe(0);
  });

  it('never counts a missing ACK as delivered', async () => {
    const transport = makeTransport({
      sendText: vi.fn(async () => ({ messageId: 0 })),
    });
    const result = await executeSocialActPlan(planFor(), transport, { messageId: MSG });
    expect(result.status).toBe('failed');
    expect(result.reason).toBe('missing_ack');
    expect(result.deliveredBubbleCount).toBe(0);
    expect(result.messageIds).toEqual([]);
  });

  it('executes approved media, parses polls and counts reactions', async () => {
    const plan = planFor({
      bubbles: [{ text: '来投票' }],
      media: [
        { kind: 'sticker', source: 'sticker-1', purpose: 'tease' },
        { kind: 'voice', source: 'voice-1', purpose: 'comfort' },
        { kind: 'poll', source: '今晚吃什么？|火锅|烧烤', purpose: 'explain' },
        { kind: 'photo', source: 'photo-1', purpose: 'prove' },
      ],
      reaction: '😺',
      capability: buildHostCapabilitySnapshot({
        scope,
        observedEffects: {
          canSendText: true,
          canSendMedia: true,
          canSendSticker: true,
          canSendVoice: true,
          canPoll: true,
          canReact: true,
        },
      }),
    });
    const transport = makeTransport();
    const result = await executeSocialActPlan(plan, transport, { messageId: MSG });
    expect(result.status).toBe('delivered');
    expect(result.media).toEqual({ stickers: 1, voices: 1, polls: 1, reactions: 1 });
    expect(transport.sendSticker).toHaveBeenCalledWith(CHAT, 'sticker-1');
    expect(transport.sendVoice).toHaveBeenCalledWith(CHAT, 'voice-1');
    expect(transport.sendPoll).toHaveBeenCalledWith(CHAT, '今晚吃什么？', ['火锅', '烧烤']);
    expect(transport.sendPhoto).toHaveBeenCalledWith(CHAT, 'photo-1');
    expect(transport.react).toHaveBeenCalledWith(CHAT, MSG, '😺');
    expect(result.messageIds).toHaveLength(5);
  });

  it('defers an invalid poll source and reports blocked when nothing else was sent', async () => {
    const plan = planFor({
      bubbles: [],
      media: [{ kind: 'poll', source: 'no separators here', purpose: 'explain' }],
      capability: buildHostCapabilitySnapshot({
        scope,
        observedEffects: { canSendText: true, canPoll: true },
      }),
    });
    const transport = makeTransport();
    const result = await executeSocialActPlan(plan, transport, { messageId: MSG });
    expect(result.status).toBe('blocked');
    expect(result.reason).toBe('media_deferred');
    expect(result.deferredMedia).toEqual([
      { kind: 'poll', purpose: 'explain', reason: 'invalid_source' },
    ]);
    expect(transport.sendPoll).not.toHaveBeenCalled();
  });

  it('defers media when the transport cannot perform it and keeps delivered text', async () => {
    const plan = planFor({
      bubbles: [{ text: '文字先到' }],
      media: [{ kind: 'sticker', source: 'sticker-1', purpose: 'tease' }],
      capability: buildHostCapabilitySnapshot({
        scope,
        observedEffects: { canSendText: true, canSendSticker: true },
      }),
    });
    const transport = makeTransport({ sendSticker: undefined });
    const result = await executeSocialActPlan(plan, transport, { messageId: MSG });
    expect(result.status).toBe('delivered');
    expect(result.deferredMedia).toEqual([
      { kind: 'sticker', purpose: 'tease', reason: 'transport_unavailable' },
    ]);
  });

  it('turns an unknown media transport failure into interrupted without retrying', async () => {
    const plan = planFor({
      bubbles: [{ text: '先说话' }],
      media: [{ kind: 'sticker', source: 'sticker-1', purpose: 'tease' }],
      capability: buildHostCapabilitySnapshot({
        scope,
        observedEffects: { canSendText: true, canSendSticker: true },
      }),
    });
    const transport = makeTransport({
      sendSticker: vi.fn(async () => {
        throw new DeliveryError({
          intentId: 'intent-media',
          revision: 1,
          status: 'unknown',
          chatId: CHAT,
          parts: [],
          plannedPartCount: 1,
          reason: 'timeout',
        });
      }),
    });
    const result = await executeSocialActPlan(plan, transport, { messageId: MSG });
    expect(result.status).toBe('interrupted');
    expect(result.reason).toBe('partial_delivery');
    expect(transport.sendSticker).toHaveBeenCalledTimes(1);
    expect(result.deliveredBubbleCount).toBe(1);
  });

  it('runs typing before/between bubbles when requested', async () => {
    const plan = planFor({
      bubbles: [{ text: '一' }, { text: '二' }],
      typing: { beforeMs: 10, betweenMs: 20 },
    });
    const sleep = vi.fn(async () => undefined);
    const transport = makeTransport({ sleep });
    const result = await executeSocialActPlan(plan, transport, { messageId: MSG, sleep });
    expect(result.status).toBe('delivered');
    expect(transport.sendTyping).toHaveBeenCalledTimes(2);
    expect(sleep.mock.calls.map((call) => call[0])).toEqual([10, 20]);
  });

  it('blocks invalid chat ids before touching any transport', async () => {
    const plan = { ...planFor(), scope: { visibility: 'chat' as const, chatId: 0 } };
    const transport = makeTransport();
    const result = await executeSocialActPlan(plan, transport, { messageId: MSG });
    expect(result.status).toBe('blocked');
    expect(result.reason).toBe('invalid_chat');
    expect(transport.sendText).not.toHaveBeenCalled();
  });
});
