import Database from 'better-sqlite3';
import { readFileSync } from 'node:fs';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

let db: Database.Database;

const envState = {
  SOCIAL_DUAL_CORE_ENABLED: false,
  SOCIAL_DUAL_CORE_CHAT_IDS: [] as number[],
  SOCIAL_ACT_SHADOW_ENABLED: false,
  SOCIAL_ACT_SHADOW_CHAT_IDS: [] as number[],
};
const callWithFallback = vi.fn();

vi.mock('../../../src/db/sqlite.js', () => ({ getDb: () => db }));
vi.mock('../../../src/env.js', () => ({ env: () => envState }));
vi.mock('../../../src/ai/fallback.js', () => ({
  callWithFallback: (...args: unknown[]) => callWithFallback(...args),
}));
vi.mock('../../../src/shared/logger.js', () => ({
  logger: { debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn() },
}));

import { buildHostCapabilitySnapshot } from '../../../src/agent/nyatos-contracts.js';
import {
  arbitrateSocialActCandidates,
  buildDeepCoreSocialAct,
  buildFastCoreSocialAct,
  chooseSocialCore,
  recordDeepCoreSocialAct,
  recordFastCoreSocialAct,
  recordMetaDeepCoreSocialAct,
  socialDualCoreEnabledFor,
} from '../../../src/agent/social-act-router.js';
import { listSocialActProposals, type SocialActProposal } from '../../../src/agent/social-act.js';

const scope = { visibility: 'chat' as const, chatId: -100 };

function candidate(overrides: Partial<SocialActProposal> = {}): SocialActProposal {
  return {
    schema: 'social_act.v1',
    scope,
    correlationId: 'social-act:candidate',
    source: 'model',
    intent: 'answer',
    thoughtUnits: [],
    bubbles: [{ text: '候选回复' }],
    media: [],
    capability: buildHostCapabilitySnapshot({
      scope,
      chatKind: 'group',
      observedEffects: { canSendText: true, canSendMedia: true },
    }),
    ...overrides,
  };
}

beforeEach(() => {
  db = new Database(':memory:');
  db.exec(readFileSync('migrations/0089_cognitive_events.sql', 'utf8'));
  envState.SOCIAL_DUAL_CORE_ENABLED = false;
  envState.SOCIAL_DUAL_CORE_CHAT_IDS = [];
  callWithFallback.mockReset();
});

afterEach(() => db.close());

describe('dual-core router', () => {
  it('requires the explicit flag and honors the chat graylist', () => {
    expect(socialDualCoreEnabledFor(-100)).toBe(false);
    envState.SOCIAL_DUAL_CORE_ENABLED = true;
    expect(socialDualCoreEnabledFor(-100)).toBe(true);
    envState.SOCIAL_DUAL_CORE_CHAT_IDS = [-200];
    expect(socialDualCoreEnabledFor(-100)).toBe(false);
    expect(socialDualCoreEnabledFor(-200)).toBe(true);
    expect(socialDualCoreEnabledFor(0)).toBe(false);
  });

  it('routes simple direct interactions to Fast and conflicts/missions to Deep', () => {
    expect(chooseSocialCore({ chatId: -100, isDM: true }).core).toBe('fast');
    expect(chooseSocialCore({ chatId: -100, replyToBot: true }).core).toBe('fast');
    expect(chooseSocialCore({ chatId: -100, layer: 'L0' }).core).toBe('fast');
    expect(chooseSocialCore({ chatId: -100, layer: 'L0', hasMission: true })).toEqual({
      core: 'deep', reason: 'deep_mission',
    });
    expect(chooseSocialCore({ chatId: -100, isDM: true, unresolvedQuestion: true }).core).toBe('deep');
    expect(chooseSocialCore({ chatId: -100, isDM: true, needsTool: true }).core).toBe('deep');
    expect(chooseSocialCore({ chatId: -100, isDM: true, multiParty: true }).core).toBe('deep');
    expect(chooseSocialCore({ chatId: -100, isDM: true, complexity: 'high' }).core).toBe('deep');
    expect(chooseSocialCore({ chatId: 0, isDM: true }).core).toBe('deep');
  });

  it('Fast Core records a host proposal without calling any LLM', () => {
    envState.SOCIAL_DUAL_CORE_ENABLED = true;
    const recorded = recordFastCoreSocialAct({
      chatId: -100,
      messageId: 55,
      userId: 42,
      intent: 'answer',
      replyToMessageId: 55,
      routingReason: 'fast_l0_direct',
      metaDispatch: { layer: 'L0', decision: 'proposed', interrupt: false },
      occurredAt: 1_700_000_010,
    });
    expect(recorded?.inserted).toBe(true);
    expect(recorded?.proposal.routing).toEqual({ core: 'fast', reason: 'fast_l0_direct' });
    expect(callWithFallback).not.toHaveBeenCalled();

    const rows = listSocialActProposals({ chatId: -100 });
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({
      messageId: 55,
      intent: 'answer',
      routingCore: 'fast',
      routingReason: 'fast_l0_direct',
    });
    const raw = db.prepare('SELECT fact_json FROM cognitive_events').get() as { fact_json: string };
    expect(raw.fact_json).not.toContain('private');
  });

  it('arbitrates multiple speaking candidates to exactly one executable plan', () => {
    const low = candidate({ intent: 'join', correlationId: 'social-act:low' });
    const high = candidate({ intent: 'repair', correlationId: 'social-act:high' });
    const silent = candidate({ intent: 'observe', bubbles: [], correlationId: 'social-act:silent' });
    const arbitration = arbitrateSocialActCandidates([low, high, silent], {
      chatId: -100,
      messageId: 55,
    });
    expect(arbitration.selected?.correlationId).toBe('social-act:high');
    expect(arbitration.plan?.executable).toBe(true);
    expect(arbitration.plan?.bubbles).toHaveLength(1);
    const reasons = arbitration.rejected.map((entry) => entry.reason);
    expect(reasons).toContain('intent_conflict_silent');
    expect(reasons).toContain('outranked');
    expect(arbitration.rejected.some((entry) => entry.proposal.correlationId === 'social-act:low')).toBe(true);
  });

  it('rejects out-of-scope and non-executable candidates', () => {
    const wrongScope = candidate({
      scope: { visibility: 'chat', chatId: -200 },
      capability: buildHostCapabilitySnapshot({
        scope: { visibility: 'chat', chatId: -200 },
        chatKind: 'group',
        observedEffects: { canSendText: true, canSendMedia: true },
      }),
      correlationId: 'social-act:wrong',
    });
    const blocked = candidate({
      capability: buildHostCapabilitySnapshot({
        scope,
        observedEffects: { canSendText: false },
      }),
      correlationId: 'social-act:blocked',
    });
    const arbitration = arbitrateSocialActCandidates([wrongScope, blocked], { chatId: -100 });
    expect(arbitration.selected).toBeNull();
    expect(arbitration.rejected).toEqual([
      expect.objectContaining({ reason: 'scope_mismatch' }),
      expect.objectContaining({ reason: 'not_executable:text_capability_unavailable' }),
    ]);
  });

  it('Deep Core labels every candidate deep and persists only the arbitrated one', () => {
    envState.SOCIAL_DUAL_CORE_ENABLED = true;
    const recorded = recordDeepCoreSocialAct({
      chatId: -100,
      messageId: 66,
      userId: 42,
      candidates: [
        candidate({ intent: 'join', correlationId: 'social-act:a' }),
        candidate({ intent: 'repair', correlationId: 'social-act:b' }),
      ],
      routingReason: 'deep_multi_party',
      occurredAt: 1_700_000_020,
    });
    expect(recorded?.inserted).toBe(true);
    expect(recorded?.proposal.intent).toBe('repair');
    expect(recorded?.proposal.routing).toEqual({ core: 'deep', reason: 'deep_multi_party' });
    expect(recorded?.rejected).toHaveLength(1);
    const rows = listSocialActProposals({ chatId: -100 });
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({ routingCore: 'deep', routingReason: 'deep_multi_party' });
    expect(callWithFallback).not.toHaveBeenCalled();
  });

  it('defers unknown media in the compiled plan instead of sending it', () => {
    const built = buildDeepCoreSocialAct({
      chatId: -100,
      messageId: 77,
      candidates: [candidate({
        media: [{ kind: 'photo', source: 'photo-1', purpose: 'explain' }],
        capability: buildHostCapabilitySnapshot({
          scope,
          observedEffects: { canSendText: true, canSendMedia: null },
        }),
      })],
    });
    expect(built?.plan.executable).toBe(true);
    expect(built?.plan.media).toEqual([]);
    expect(built?.plan.deferredMedia).toEqual([
      { kind: 'photo', purpose: 'explain', reason: 'capability_unknown' },
    ]);
  });

  it('keeps pause/observe proposals executable but silent', () => {
    const built = buildDeepCoreSocialAct({
      chatId: -100,
      messageId: 88,
      candidates: [candidate({ intent: 'pause', bubbles: [] })],
    });
    expect(built?.proposal.intent).toBe('pause');
    expect(built?.plan.executable).toBe(true);
    expect(built?.plan.bubbles).toEqual([]);
  });

  it('fails closed for invalid chat or message ids', () => {
    expect(buildFastCoreSocialAct({ chatId: 0, messageId: 1 })).toBeNull();
    expect(buildFastCoreSocialAct({ chatId: -100, messageId: 0 })).toBeNull();
    expect(buildDeepCoreSocialAct({ chatId: -100, messageId: 0, candidates: [candidate()] })).toBeNull();
  });
});

describe('Meta Deep Core adapter', () => {
  it('arbitrates a proposed decision to one speaking candidate and stores metadata only', () => {
    const recorded = recordMetaDeepCoreSocialAct({
      chatId: -100,
      messageId: 101,
      layer: 'L0',
      decision: 'proposed',
      decisionReason: 'direct_mention',
      contentDirection: '处理这个任务',
      targetUserId: 42,
      interrupt: true,
      cognitiveAnchorEventId: 'cognitive-event-1',
      taskId: 'task-1',
      threadId: 7,
      occurredAt: 1_700_000_030,
      routingReason: 'meta_proposed',
      userId: 42,
    });
    expect(recorded?.inserted).toBe(true);
    expect(recorded?.proposal.intent).toBe('answer');
    expect(recorded?.proposal.routing).toEqual({ core: 'deep', reason: 'meta_proposed' });
    expect(recorded?.proposal.bubbles).toHaveLength(1);
    expect(recorded?.plan.executable).toBe(true);
    expect(recorded?.plan.bubbles).toHaveLength(1);
    expect(recorded?.rejected).toEqual([
      expect.objectContaining({ reason: 'intent_conflict_silent' }),
    ]);
    expect(recorded?.rejected[0]?.proposal.intent).toBe('observe');

    const rows = listSocialActProposals({ chatId: -100 });
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({
      messageId: 101,
      intent: 'answer',
      routingCore: 'deep',
      routingReason: 'meta_proposed',
      bubbleCount: 1,
      source: 'model',
    });

    const event = db.prepare(
      'SELECT causation_id, correlation_id, fact_json FROM cognitive_events WHERE type = ?',
    ).get('social_act_proposed') as { causation_id: string | null; correlation_id: string; fact_json: string };
    expect(event.causation_id).toBe('cognitive-event-1');
    expect(event.correlation_id).toBe('social-act:-100:101');
    const fact = JSON.parse(event.fact_json) as Record<string, unknown>;
    expect(fact['metaDispatch']).toEqual({
      layer: 'L0',
      decision: 'proposed',
      decisionReason: 'direct_mention',
      interrupt: true,
      taskId: 'task-1',
    });
    expect(fact['execution']).toMatchObject({
      executable: true,
      compiledBubbleCount: 1,
    });
    expect(event.fact_json).not.toContain('处理这个任务');
    expect(callWithFallback).not.toHaveBeenCalled();
  });

  it('records a blocked decision as a single silent proposal', () => {
    const recorded = recordMetaDeepCoreSocialAct({
      chatId: -100,
      messageId: 202,
      layer: 'L2',
      decision: 'blocked',
      decisionReason: 'l2_interrupt_required',
      contentDirection: '背景观察',
      routingReason: 'l2_interrupt_required',
    });
    expect(recorded?.inserted).toBe(true);
    expect(recorded?.proposal.intent).toBe('observe');
    expect(recorded?.proposal.bubbles).toEqual([]);
    expect(recorded?.plan.executable).toBe(true);
    expect(recorded?.rejected).toEqual([]);
    const rows = listSocialActProposals({ chatId: -100 });
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({
      intent: 'observe',
      bubbleCount: 0,
      routingCore: 'deep',
      routingReason: 'l2_interrupt_required',
    });
    const raw = db.prepare(
      'SELECT fact_json FROM cognitive_events WHERE type = ?',
    ).get('social_act_proposed') as { fact_json: string };
    const fact = JSON.parse(raw.fact_json) as Record<string, unknown>;
    expect(fact['metaDispatch']).toMatchObject({
      layer: 'L2',
      decision: 'blocked',
      decisionReason: 'l2_interrupt_required',
    });
  });

  it('records a skipped decision as a single pause proposal', () => {
    const recorded = recordMetaDeepCoreSocialAct({
      chatId: -100,
      messageId: 303,
      layer: 'L0',
      decision: 'skipped',
      decisionReason: 'codeact_busy',
      contentDirection: '在吗',
      routingReason: 'codeact_busy',
    });
    expect(recorded?.inserted).toBe(true);
    expect(recorded?.proposal.intent).toBe('pause');
    expect(recorded?.plan.executable).toBe(true);
    expect(recorded?.plan.bubbles).toEqual([]);
    const rows = listSocialActProposals({ chatId: -100 });
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({
      intent: 'pause',
      routingCore: 'deep',
      routingReason: 'codeact_busy',
    });
  });

  it('fails closed for invalid chat, message or empty proposed direction', () => {
    expect(recordMetaDeepCoreSocialAct({
      chatId: 0, messageId: 1, layer: 'L0', decision: 'proposed', contentDirection: 'x',
    })).toBeNull();
    expect(recordMetaDeepCoreSocialAct({
      chatId: -100, messageId: 0, layer: 'L0', decision: 'proposed', contentDirection: 'x',
    })).toBeNull();
    expect(recordMetaDeepCoreSocialAct({
      chatId: -100, messageId: 404, layer: 'L0', decision: 'proposed', contentDirection: '   ',
    })).toBeNull();
  });
});
