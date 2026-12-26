import Database from 'better-sqlite3';
import { readFileSync } from 'node:fs';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { DispatchTask } from '../../../src/meta/types.js';

let db: Database.Database;

const envOverrides = vi.hoisted(() => ({
  SOCIAL_DUAL_CORE_ENABLED: true,
  SOCIAL_DUAL_CORE_CHAT_IDS: [] as number[],
  SOCIAL_ACT_SHADOW_ENABLED: false,
  SOCIAL_ACT_SHADOW_CHAT_IDS: [] as number[],
  META_PENDING_INTENT_ENABLED: false,
  COGNITIVE_EVENTS_ENABLED: true,
  COGNITIVE_OUTBOX_ENABLED: false,
  COGNITIVE_RECEIPTS_ENABLED: false,
  COGNITIVE_RECEIPTS_CHAT_IDS: [] as number[],
}));

vi.mock('../../../src/env.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../../src/env.js')>();
  return { ...actual, env: () => ({ ...actual.env(), ...envOverrides }) };
});
vi.mock('../../../src/db/sqlite.js', () => ({ getDb: () => db }));
vi.mock('../../../src/bot/sender/text-rights.js', () => ({
  isTelegramTextDenied: async () => false,
}));

const waitState = vi.hoisted(() => vi.fn());
vi.mock('../../../src/pipeline/timing/chat-runtime.js', () => ({ getChatState: waitState }));
vi.mock('../../../src/shared/privacy-scope.js', () => ({ resolveConversationScope: () => ({
  chatId: -100, platform: 'telegram', accountId: '123', conversationKind: 'group',
}) }));

const assignment = vi.hoisted(() => ({ bind: vi.fn<(task: DispatchTask, trigger?: number, id?: string) => Promise<void>>() }));
vi.mock('../../../src/meta/qq-assignment-binding.js', () => ({ bindQQParticipationTask: assignment.bind }));

const { state, enqueueAgencyShadowObservation, dispatchCodeActTaskViaAgency, enqueueCodeActJob, isCodeActBusy, tryClaimQuote, tryMarkCodeActActive, allQuotesAnswered } = vi.hoisted(() => ({
  state: {
    listTasks: vi.fn(),
    putTask: vi.fn(),
    getTask: vi.fn(),
  },
  enqueueAgencyShadowObservation: vi.fn(),
  dispatchCodeActTaskViaAgency: vi.fn(),
  enqueueCodeActJob: vi.fn(),
  isCodeActBusy: vi.fn(),
  tryClaimQuote: vi.fn(),
  tryMarkCodeActActive: vi.fn(),
  allQuotesAnswered: vi.fn(),
}));

vi.mock('../../../src/meta/global-state.js', () => ({ getGlobalState: () => state }));
vi.mock('../../../src/meta/flags.js', () => ({ isMetaSubagentChat: () => true }));
vi.mock('../../../src/shared/logger.js', () => ({
  logger: { debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn() },
}));
vi.mock('../../../src/agent/agency-shadow-outbox.js', () => ({ enqueueAgencyShadowObservation }));
vi.mock('../../../src/agent/agency-codeact-dispatch.js', () => ({ dispatchCodeActTaskViaAgency }));
vi.mock('../../../src/subagent/task-store.js', () => ({
  isCodeActBusy,
  tryClaimQuote,
  tryMarkCodeActActive,
  clearQuoteClaim: vi.fn(async () => undefined),
  clearCodeActActive: vi.fn(async () => undefined),
  persistCodeActTask: vi.fn(async () => undefined),
}));
vi.mock('../../../src/meta/answered.js', () => ({ allQuotesAnswered }));
vi.mock('../../../src/meta/passive-refractory.js', () => ({ shouldSuppressMetaPassiveDispatch: vi.fn(async () => false) }));
vi.mock('../../../src/agent/nyatos-state.js', () => ({ recordMissionProposal: vi.fn(), recordAffectEpisode: vi.fn() }));
vi.mock('../../../src/agent/action-circuits.js', () => ({ recordActionCircuitProposal: vi.fn() }));
vi.mock('../../../src/shared/message-text.js', () => ({
  sanitizeContentDirection: (text: string) => text,
}));
vi.mock('../../../src/subagent/queue.js', () => ({ enqueueCodeActJob }));

import { buildMetaApiContext } from '../../../src/meta/meta-api.js';
import { listSocialActOutcomes, listSocialActProposals } from '../../../src/agent/social-act.js';

beforeEach(() => {
  db = new Database(':memory:');
  db.exec(readFileSync('migrations/0089_cognitive_events.sql', 'utf8'));
  envOverrides.SOCIAL_DUAL_CORE_ENABLED = true;
  envOverrides.SOCIAL_DUAL_CORE_CHAT_IDS = [];
  envOverrides.SOCIAL_ACT_SHADOW_ENABLED = false;
  envOverrides.COGNITIVE_RECEIPTS_ENABLED = false;
  waitState.mockReset().mockResolvedValue({ state: 'RUNNING', waitGeneration: 'current' });
  assignment.bind.mockReset().mockResolvedValue(undefined);
  state.listTasks.mockReset().mockReturnValue([]);
  state.putTask.mockReset();
  state.getTask.mockReset();
  enqueueAgencyShadowObservation.mockReset().mockResolvedValue({ ok: true });
  dispatchCodeActTaskViaAgency.mockReset().mockResolvedValue({ attempted: false, accepted: false, reason: 'disabled' });
  enqueueCodeActJob.mockReset().mockResolvedValue(undefined);
  isCodeActBusy.mockReset().mockResolvedValue(false);
  tryClaimQuote.mockReset().mockResolvedValue(true);
  tryMarkCodeActActive.mockReset().mockResolvedValue(true);
  allQuotesAnswered.mockReset().mockResolvedValue(false);
});

afterEach(() => db.close());

describe('Meta dispatch → real Deep Core router', () => {
  it('arbitrates a proposed decision into one metadata-only deep proposal', async () => {
    const context = buildMetaApiContext({
      chatLayer: new Map([[-100, 'L0']]),
      defaultCognitiveAnchorEventIds: new Map([[-100, 'cognitive-event-1']]),
    });
    const dispatch = (context.dispatch as {
      taskToGroup: (chatId: number, args: Record<string, unknown>) => Promise<{ taskId: string }>;
    }).taskToGroup;

    const result = await dispatch(-100, {
      contentDirection: '处理这个任务',
      quotes: [101],
      targetUserId: 42,
      interrupt: true,
    });
    expect(result.taskId).not.toMatch(/^skipped|^blocked/);
    await vi.waitFor(() => expect(listSocialActProposals({ chatId: -100 })).toHaveLength(1));

    const proposals = listSocialActProposals({ chatId: -100 });
    expect(proposals).toHaveLength(1);
    expect(proposals[0]).toMatchObject({
      messageId: 101,
      intent: 'answer',
      routingCore: 'deep',
      routingReason: 'meta_proposed',
      bubbleCount: 1,
      source: 'model',
      userId: 42,
    });
    expect(listSocialActOutcomes({ chatId: -100 })).toHaveLength(0);

    const event = db.prepare(
      'SELECT causation_id, fact_json FROM cognitive_events WHERE type = ?',
    ).get('social_act_proposed') as { causation_id: string | null; fact_json: string };
    expect(event.causation_id).toBe('cognitive-event-1');
    const fact = JSON.parse(event.fact_json) as Record<string, unknown>;
    expect(fact['metaDispatch']).toMatchObject({
      layer: 'L0',
      decision: 'proposed',
      interrupt: true,
    });
    expect(event.fact_json).not.toContain('处理这个任务');
  });

  it('records a blocked decision and a terminal blocked outcome for L2', async () => {
    const context = buildMetaApiContext({
      chatLayer: new Map([[-100, 'L2']]),
      defaultQuotes: new Map([[-100, 202]]),
    });
    const dispatch = (context.dispatch as {
      taskToGroup: (chatId: number, args: Record<string, unknown>) => Promise<{ taskId: string }>;
    }).taskToGroup;

    await expect(dispatch(-100, { contentDirection: '背景观察' })).resolves.toEqual({ taskId: 'blocked_l2' });
    await vi.waitFor(() => expect(listSocialActOutcomes({ chatId: -100 })).toHaveLength(1));

    const proposals = listSocialActProposals({ chatId: -100 });
    expect(proposals).toHaveLength(1);
    expect(proposals[0]).toMatchObject({
      messageId: 202,
      intent: 'observe',
      routingCore: 'deep',
      routingReason: 'l2_interrupt_required',
      bubbleCount: 0,
    });
    const outcomes = listSocialActOutcomes({ chatId: -100 });
    expect(outcomes).toHaveLength(1);
    expect(outcomes[0]).toMatchObject({
      messageId: 202,
      status: 'blocked',
      reason: 'l2_interrupt_required',
    });
    const event = db.prepare(
      'SELECT fact_json FROM cognitive_events WHERE type = ?',
    ).get('social_act_proposed') as { fact_json: string };
    const fact = JSON.parse(event.fact_json) as Record<string, unknown>;
    expect(fact['metaDispatch']).toMatchObject({
      layer: 'L2',
      decision: 'blocked',
      decisionReason: 'l2_interrupt_required',
    });
  });

  it('records a skipped decision and a silent outcome when the chat is busy', async () => {
    isCodeActBusy.mockResolvedValue(true);
    const context = buildMetaApiContext({
      chatLayer: new Map([[-100, 'L0']]),
      defaultQuotes: new Map([[-100, 303]]),
    });
    const dispatch = (context.dispatch as {
      taskToGroup: (chatId: number, args: Record<string, unknown>) => Promise<{ taskId: string }>;
    }).taskToGroup;

    await expect(dispatch(-100, { contentDirection: '在吗' })).resolves.toEqual({ taskId: 'skipped_busy' });
    await vi.waitFor(() => expect(listSocialActOutcomes({ chatId: -100 })).toHaveLength(1));

    const proposals = listSocialActProposals({ chatId: -100 });
    expect(proposals).toHaveLength(1);
    expect(proposals[0]).toMatchObject({
      messageId: 303,
      intent: 'pause',
      routingCore: 'deep',
      routingReason: 'codeact_busy',
      bubbleCount: 0,
    });
    const outcomes = listSocialActOutcomes({ chatId: -100 });
    expect(outcomes).toHaveLength(1);
    expect(outcomes[0]).toMatchObject({
      messageId: 303,
      status: 'silent',
      reason: 'codeact_busy',
    });
  });

  it('keeps the legacy shadow-only path when dual-core is OFF', async () => {
    envOverrides.SOCIAL_DUAL_CORE_ENABLED = false;
    envOverrides.SOCIAL_ACT_SHADOW_ENABLED = true;
    const context = buildMetaApiContext({
      chatLayer: new Map([[-100, 'L0']]),
      defaultQuotes: new Map([[-100, 404]]),
    });
    const dispatch = (context.dispatch as {
      taskToGroup: (chatId: number, args: Record<string, unknown>) => Promise<{ taskId: string }>;
    }).taskToGroup;

    await dispatch(-100, { contentDirection: '处理这个任务' });
    await vi.waitFor(() => expect(listSocialActProposals({ chatId: -100 })).toHaveLength(1));

    const proposals = listSocialActProposals({ chatId: -100 });
    expect(proposals).toHaveLength(1);
    expect(proposals[0]).toMatchObject({
      messageId: 404,
      routingCore: null,
      bubbleCount: 0,
    });
  });
});
