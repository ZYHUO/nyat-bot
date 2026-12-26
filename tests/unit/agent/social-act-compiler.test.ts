import { describe, expect, it } from 'vitest';

import { buildHostCapabilitySnapshot } from '../../../src/agent/nyatos-contracts.js';
import { compileSocialActProposal } from '../../../src/agent/social-act-compiler.js';
import type { SocialActProposal } from '../../../src/agent/social-act.js';

const scope = { visibility: 'chat' as const, chatId: -100 };

function proposal(overrides: Partial<SocialActProposal> = {}): SocialActProposal {
  return {
    schema: 'social_act.v1',
    scope,
    correlationId: 'social-act:test',
    source: 'model',
    intent: 'answer',
    thoughtUnits: [],
    bubbles: [{ text: '第一段', pauseAfterMs: 100 }, { text: '第二段' }],
    media: [{ kind: 'photo', source: 'photo-1', purpose: 'explain' }],
    capability: buildHostCapabilitySnapshot({
      scope,
      chatKind: 'group',
      observedEffects: { canSendText: true, canSendMedia: null },
    }),
    ...overrides,
  };
}

describe('SocialAct compiler', () => {
  it('keeps text executable while deferring media with unknown capability', () => {
    const plan = compileSocialActProposal(proposal());
    expect(plan).toMatchObject({ executable: true, bubbles: [{ text: '第一段' }, { text: '第二段' }] });
    expect(plan?.deferredMedia).toEqual([{ kind: 'photo', purpose: 'explain', reason: 'capability_unknown' }]);
  });

  it('blocks text when host reports no send capability and enforces limits', () => {
    const capability = buildHostCapabilitySnapshot({
      scope,
      observedEffects: { canSendText: false },
    });
    const plan = compileSocialActProposal(proposal({ capability, bubbles: [{ text: 'x' }, { text: 'y' }] }));
    expect(plan?.executable).toBe(false);
    expect(plan?.blockedReasons).toContain('text_capability_unavailable');
  });

  it('rejects a proposal whose scope does not match the host capability', () => {
    const capability = buildHostCapabilitySnapshot({ scope: { visibility: 'chat', chatId: -200 } });
    expect(compileSocialActProposal(proposal({ capability }))).toBeNull();
  });
});

describe('SocialAct compiler media, target and typing', () => {
  it('keeps approved media executable and carries reply target + typing', () => {
    const capability = buildHostCapabilitySnapshot({
      scope,
      chatKind: 'group',
      observedEffects: {
        canSendText: true,
        canSendMedia: true,
        canSendSticker: true,
        canSendVoice: true,
        canPoll: true,
      },
    });
    const plan = compileSocialActProposal(proposal({
      replyToMessageId: 77,
      typing: { beforeMs: 300, betweenMs: 150 },
      media: [
        { kind: 'photo', source: 'photo-1', purpose: 'explain' },
        { kind: 'sticker', source: 'sticker-1', purpose: 'tease' },
        { kind: 'voice', source: 'voice-1', purpose: 'comfort' },
        { kind: 'poll', source: 'Q|A|B', purpose: 'explain' },
      ],
      capability,
    }));
    expect(plan?.executable).toBe(true);
    expect(plan?.replyToMessageId).toBe(77);
    expect(plan?.typing).toEqual({ beforeMs: 300, betweenMs: 150 });
    expect(plan?.media.map((item) => item.kind)).toEqual(['photo', 'sticker', 'voice', 'poll']);
    expect(plan?.deferredMedia).toEqual([]);
  });

  it('defers media with unavailable capability and unknown capability separately', () => {
    const unavailable = buildHostCapabilitySnapshot({
      scope,
      observedEffects: { canSendText: true, canSendMedia: false, canSendSticker: null },
    });
    const plan = compileSocialActProposal(proposal({
      media: [
        { kind: 'photo', source: 'photo-1', purpose: 'explain' },
        { kind: 'sticker', source: 'sticker-1', purpose: 'tease' },
      ],
      capability: unavailable,
    }));
    expect(plan?.executable).toBe(true);
    expect(plan?.media).toEqual([]);
    expect(plan?.deferredMedia).toEqual([
      { kind: 'photo', purpose: 'explain', reason: 'capability_unavailable' },
      { kind: 'sticker', purpose: 'tease', reason: 'capability_unknown' },
    ]);
  });

  it('defers media beyond the capability limit and keeps the rest', () => {
    const capability = buildHostCapabilitySnapshot({
      scope,
      observedEffects: { canSendText: true, canSendMedia: true },
    });
    const media = Array.from({ length: 6 }, (_, index) => ({
      kind: 'photo' as const,
      source: `photo-${index}`,
      purpose: 'explain' as const,
    }));
    const plan = compileSocialActProposal(proposal({ media, capability }));
    expect(plan?.media).toHaveLength(4);
    expect(plan?.deferredMedia).toEqual([
      { kind: 'photo', purpose: 'explain', reason: 'limit_exceeded' },
      { kind: 'photo', purpose: 'explain', reason: 'limit_exceeded' },
    ]);
  });

  it('allows a media-only plan to be executable while still rejecting empty ones', () => {
    const capability = buildHostCapabilitySnapshot({
      scope,
      observedEffects: { canSendText: true, canSendMedia: true },
    });
    const mediaOnly = compileSocialActProposal(proposal({
      bubbles: [],
      media: [{ kind: 'photo', source: 'photo-1', purpose: 'prove' }],
      capability,
    }));
    expect(mediaOnly?.executable).toBe(true);
    expect(mediaOnly?.media).toHaveLength(1);

    const empty = compileSocialActProposal(proposal({
      bubbles: [],
      media: [],
      capability,
    }));
    expect(empty?.executable).toBe(false);
    expect(empty?.blockedReasons).toContain('no_text_action');
  });
});
