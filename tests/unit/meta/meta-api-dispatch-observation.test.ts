import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { DispatchTask } from '../../../src/meta/types.js';
const socialEnv = vi.hoisted(() => ({
  SOCIAL_ACT_SHADOW_ENABLED: false,
  SOCIAL_ACT_SHADOW_CHAT_IDS: [] as number[],
  SOCIAL_DUAL_CORE_ENABLED: false,
  SOCIAL_DUAL_CORE_CHAT_IDS: [] as number[],
}));
vi.mock('../../../src/env.js', async importOriginal => {
  const actual = await importOriginal<typeof import('../../../src/env.js')>();
  return { ...actual, env: () => ({ ...actual.env(), META_PENDING_INTENT_ENABLED: false, ...socialEnv }) };
});
const socialActMocks = vi.hoisted(() => ({
  recordMetaSocialActShadow: vi.fn(),
  recordLegacySocialActOutcome: vi.fn(),
}));
vi.mock('../../../src/agent/social-act.js', () => socialActMocks);
const socialRouterMocks = vi.hoisted(() => ({
  recordMetaDeepCoreSocialAct: vi.fn(),
}));
vi.mock('../../../src/agent/social-act-router.js', () => socialRouterMocks);
const waitState = vi.hoisted(() => vi.fn());
vi.mock('../../../src/pipeline/timing/chat-runtime.js', () => ({ getChatState: waitState }));
vi.mock('../../../src/shared/privacy-scope.js', () => ({ resolveConversationScope: () => ({
  chatId: -100, platform: 'telegram', accountId: '123', conversationKind: 'group',
}) }));

const assignment = vi.hoisted(() => ({ bind: vi.fn<(task: DispatchTask, trigger?: number, id?: string) => Promise<void>>() }));
vi.mock('../../../src/meta/qq-assignment-binding.js', () => ({ bindQQParticipationTask: assignment.bind }));

vi.mock('../../../src/bot/sender/text-rights.js', () => {
  const denied = new Set<number>();
  return {
    noteTelegramTextRejection: async (chatId: number) => { denied.add(chatId); },
    clearTelegramTextDenial: async (chatId: number) => { denied.delete(chatId); },
    telegramTextDenied: (chatId: number) => denied.has(chatId),
    isTelegramTextDenied: async (chatId: number) => denied.has(chatId),
  };
});


const { state, enqueueAgencyShadowObservation, recordMissionProposal, recordAffectEpisode, recordActionCircuitProposal, dispatchCodeActTaskViaAgency, enqueueCodeActJob, isCodeActBusy, tryClaimQuote, tryMarkCodeActActive, allQuotesAnswered } = vi.hoisted(() => ({
  state: {
    listTasks: vi.fn(),
    putTask: vi.fn(),
    getTask: vi.fn(),
  },
  enqueueAgencyShadowObservation: vi.fn(),
  recordMissionProposal: vi.fn(),
  recordAffectEpisode: vi.fn(),
  recordActionCircuitProposal: vi.fn(),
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
vi.mock('../../../src/agent/nyatos-state.js', () => ({ recordMissionProposal, recordAffectEpisode }));
vi.mock('../../../src/agent/action-circuits.js', () => ({ recordActionCircuitProposal }));
vi.mock('../../../src/shared/message-text.js', () => ({
  sanitizeContentDirection: (text: string) => text,
}));
vi.mock('../../../src/subagent/queue.js', () => ({ enqueueCodeActJob }));

import { buildMetaApiContext } from '../../../src/meta/meta-api.js';

beforeEach(() => {
  waitState.mockReset().mockResolvedValue({ state: 'RUNNING', waitGeneration: 'current' });
  assignment.bind.mockReset();
  assignment.bind.mockResolvedValue(undefined);
  state.listTasks.mockReset();
  state.listTasks.mockReturnValue([]);
  state.putTask.mockReset();
  state.getTask.mockReset();
  enqueueAgencyShadowObservation.mockReset();
  enqueueAgencyShadowObservation.mockResolvedValue({ ok: true });
  recordMissionProposal.mockReset();
  recordMissionProposal.mockReturnValue({ inserted: true, eventId: 'mission-event-1' });
  recordAffectEpisode.mockReset();
  recordAffectEpisode.mockReturnValue({ inserted: true, eventId: 'affect-event-1' });
  recordActionCircuitProposal.mockReset();
  recordActionCircuitProposal.mockReturnValue({ inserted: true, eventId: 'circuit-event-1' });
  dispatchCodeActTaskViaAgency.mockReset();
  dispatchCodeActTaskViaAgency.mockResolvedValue({ attempted: false, accepted: false, reason: 'disabled' });
  enqueueCodeActJob.mockReset();
  enqueueCodeActJob.mockResolvedValue(undefined);
  isCodeActBusy.mockReset();
  isCodeActBusy.mockResolvedValue(false);
  tryClaimQuote.mockReset();
  tryClaimQuote.mockResolvedValue(true);
  tryMarkCodeActActive.mockReset();
  tryMarkCodeActActive.mockResolvedValue(true);
  allQuotesAnswered.mockReset();
  allQuotesAnswered.mockResolvedValue(false);
  socialEnv.SOCIAL_ACT_SHADOW_ENABLED = false;
  socialEnv.SOCIAL_ACT_SHADOW_CHAT_IDS = [];
  socialEnv.SOCIAL_DUAL_CORE_ENABLED = false;
  socialEnv.SOCIAL_DUAL_CORE_CHAT_IDS = [];
  socialActMocks.recordMetaSocialActShadow.mockReset().mockReturnValue({ inserted: true });
  socialActMocks.recordLegacySocialActOutcome.mockReset();
  socialRouterMocks.recordMetaDeepCoreSocialAct.mockReset().mockReturnValue({ inserted: true, eventId: 'sa-1' });
});

describe('Meta dispatch observation wiring', () => {
  it('skips known text denial before taking a claim or enqueueing either transport', async () => {
    const { noteTelegramTextRejection, clearTelegramTextDenial } = await import('../../../src/bot/sender/text-rights.js');
    const api = buildMetaApiContext({ scopeChatId: -100, chatLayer: new Map([[-100, 'L0']]), dispatchedChatIds: new Set() });
    const { taskToGroup } = api.dispatch as { taskToGroup: (id: number, args: Record<string, unknown>) => Promise<{ taskId: string }> };
    const input = { contentDirection: 'reply', quotes: [101] };
    await noteTelegramTextRejection(-100, new Error('400 Bad Request: not enough rights to send text messages to the chat'));
    try {
      expect(await taskToGroup(-100, input)).toEqual({ taskId: 'skipped_text_denied' });
      expect(tryClaimQuote).not.toHaveBeenCalled();
      expect(tryMarkCodeActActive).not.toHaveBeenCalled();
      expect(dispatchCodeActTaskViaAgency).not.toHaveBeenCalled();
      expect(enqueueCodeActJob).not.toHaveBeenCalled();
    } finally { await clearTelegramTextDenial(-100); }
    await taskToGroup(-100, input);
    expect(enqueueCodeActJob).toHaveBeenCalledOnce();
  });

  it('copies only the host WAIT fence for the actual selected quote/topic', async () => {
    const waitRecovery = { generation: 'current', chatId: -100, threadId: 7, accountId: '123', platform: 'telegram' as const };
    const api = buildMetaApiContext({ scopeChatId: -100, chatLayer: new Map([[-100, 'L0']]),
      waitRecoverySources: [{ chatId: -100, messageId: 101, messageThreadId: 7, waitRecovery }] });
    const dispatch = (api.dispatch as { taskToGroup: (chatId: number, args: Record<string, unknown>) => Promise<{ taskId: string }> }).taskToGroup;
    await dispatch(-100, { contentDirection: 'bounded reply', quotes: [101], messageThreadId: 7,
      waitRecovery: { ...waitRecovery, generation: 'guest_override' } });
    expect(enqueueCodeActJob).toHaveBeenCalledOnce();
    expect(enqueueCodeActJob.mock.calls[0]![0]).toMatchObject({ waitRecovery, messageThreadId: 7, quoteMessageIds: [101] });
  });
  it.each(['wrong-topic', 'invented-quote', 'stale-before-dispatch', 'cancel-during-claim'])('does not dispatch WAIT input after %s', async scenario => {
    const waitRecovery = { generation: 'current', chatId: -100, threadId: 7, accountId: '123', platform: 'telegram' as const };
    const api = buildMetaApiContext({ scopeChatId: -100, chatLayer: new Map([[-100, 'L0']]),
      waitRecoverySources: [{ chatId: -100, messageId: 101, messageThreadId: 7, waitRecovery }] });
    const dispatch = (api.dispatch as { taskToGroup: (chatId: number, args: Record<string, unknown>) => Promise<{ taskId: string }> }).taskToGroup;
    if (scenario === 'stale-before-dispatch') waitState.mockResolvedValue({ state: 'STOP' });
    if (scenario === 'cancel-during-claim') tryMarkCodeActActive.mockImplementation(async () => { waitState.mockResolvedValue({ state: 'STOP' }); return true; });
    const result = await dispatch(-100, { contentDirection: 'bounded reply', quotes: [scenario === 'invented-quote' ? 999 : 101],
      messageThreadId: scenario === 'wrong-topic' ? 8 : 7 });
    expect(result.taskId).toMatch(/^wait_recovery_/); expect(enqueueCodeActJob).not.toHaveBeenCalled();
  });

  it('carries host-captured assignment provenance through the actual dispatch path', async () => {
    const chatId = -(2 ** 52 + 1), messageId = 2 ** 52 + 20;
    assignment.bind.mockImplementation(async (task, trigger, id) => {
      expect(trigger).toBe(messageId); expect(id).toBe('grant'); task.qqAssignmentId = id;
    });
    const context = buildMetaApiContext({ scopeChatId: chatId, chatLayer: new Map([[chatId, 'L0']]),
      defaultQuotes: new Map([[chatId, messageId]]), defaultQQAssignmentIds: new Map([[messageId, 'grant']]) });
    const dispatch = context.dispatch as { taskToGroup: (id: number, args: { contentDirection: string }) => Promise<unknown> };
    await dispatch.taskToGroup(chatId, { contentDirection: 'Same-group message' });
    expect(enqueueCodeActJob).toHaveBeenCalledWith(expect.objectContaining({ chatId, qqAssignmentId: 'grant' }));
  });

  it('does not enqueue an ordinary task when a captured assignment is stopped before binding', async () => {
    const chatId = -(2 ** 52 + 1), messageId = 2 ** 52 + 20;
    assignment.bind.mockRejectedValue(new Error('stopped'));
    const context = buildMetaApiContext({ scopeChatId: chatId, chatLayer: new Map([[chatId, 'L0']]),
      defaultQuotes: new Map([[chatId, messageId]]), defaultQQAssignmentIds: new Map([[messageId, 'grant']]) });
    const dispatch = context.dispatch as { taskToGroup: (id: number, args: { contentDirection: string }) => Promise<unknown> };
    await expect(dispatch.taskToGroup(chatId, { contentDirection: 'Same-group message' }))
      .resolves.toEqual({ taskId: 'qq_assignment_binding_unavailable' });
    expect(enqueueCodeActJob).not.toHaveBeenCalled();
    expect(state.putTask).not.toHaveBeenCalled();
  });

  it('preserves a grant from an older attention item when a newer ordinary message becomes the default', async () => {
    const chatId = -(2 ** 52 + 1), older = 2 ** 52 + 20, newer = older + 1;
    assignment.bind.mockRejectedValue(new Error('stopped'));
    const context = buildMetaApiContext({ scopeChatId: chatId, chatLayer: new Map([[chatId, 'L0']]),
      defaultQuotes: new Map([[chatId, newer]]), defaultQQAssignmentIds: new Map([[older, 'stopped-grant']]) });
    const dispatch = context.dispatch as { taskToGroup: (id: number, args: { contentDirection: string; quotes: number[] }) => Promise<unknown> };
    await expect(dispatch.taskToGroup(chatId, { contentDirection: 'Mixed attention', quotes: [older, newer] }))
      .resolves.toEqual({ taskId: 'qq_assignment_binding_unavailable' });
    expect(assignment.bind).toHaveBeenCalledWith(expect.any(Object), newer, 'stopped-grant');
    expect(enqueueCodeActJob).not.toHaveBeenCalled();
  });
  it('persists a bounded mission proposal without dispatching it', async () => {
    const context = buildMetaApiContext({ defaultChatId: -100 });
    const cognition = context.cognition as {
      proposeMission: (input: Record<string, unknown>) => Promise<{ proposalId: string | null; inserted: boolean; status: string }>;
    };

    await expect(cognition.proposeMission({
      objective: '观察本群下次讨论是否回到这个主题',
      successChecks: ['宿主观察到新的群消息'],
      watchFor: ['新的人类发言'],
      budget: { maxAttempts: 2, maxWallClockSec: 600 },
    })).resolves.toEqual({ proposalId: 'mission-event-1', inserted: true, status: 'proposed' });
    expect(recordMissionProposal).toHaveBeenCalledWith(expect.objectContaining({
      scope: { visibility: 'chat', chatId: -100 },
      status: 'proposed',
      budget: { maxAttempts: 2, maxWallClockSec: 600 },
    }), expect.objectContaining({ source: 'model' }));
  });

  it('exposes affect and circuit proposals without granting execution authority', async () => {
    const context = buildMetaApiContext({ defaultChatId: -100 });
    const cognition = context.cognition as Record<string, (input: Record<string, unknown>) => Promise<unknown>>;

    await expect(cognition.proposeAffect({
      kind: 'disappointment', secondaryKind: 'hurt', intensity: 0.7, valence: -0.4, arousal: 0.5,
      state: '以为对方会上心，结果被敷衍了，有点委屈但还想靠近',
      expressionState: '语气轻一点，不装没事，也不连环追问',
    })).resolves.toMatchObject({ proposalId: 'affect-event-1', status: 'candidate' });
    expect(recordAffectEpisode).toHaveBeenCalledWith(expect.objectContaining({
      kind: 'disappointment',
      secondaryKind: 'hurt',
      state: '以为对方会上心，结果被敷衍了，有点委屈但还想靠近',
      expressionState: '语气轻一点，不装没事，也不连环追问',
      expiresAt: expect.any(Number),
    }), expect.any(Object));
    await expect(cognition.proposeCircuit({
      name: 'question-follow-up',
      trigger: 'a question remains unresolved',
      preconditions: ['the question is visible'],
      steps: [{ action: 'ask', purpose: 'clarify the missing detail', preconditions: [] }],
      acceptanceChecks: ['host receipt exists'],
    })).resolves.toMatchObject({ proposalId: 'circuit-event-1', status: 'candidate' });
    expect(recordAffectEpisode).toHaveBeenCalledWith(expect.objectContaining({ status: 'active' }), expect.objectContaining({ source: 'model' }));
    expect(recordActionCircuitProposal).toHaveBeenCalledWith(expect.objectContaining({ schema: 'action_circuit.v1' }), expect.anything());
    expect(enqueueCodeActJob).not.toHaveBeenCalled();
  });

  it('keeps legacy queue authoritative while observing a proposed dispatch', async () => {
    const context = buildMetaApiContext({
      chatLayer: new Map([[-100, 'L0']]),
      defaultCognitiveAnchorEventIds: new Map([[-100, 'cognitive-event-1']]),
    });
    const dispatch = (context.dispatch as { taskToGroup: (chatId: number, args: Record<string, unknown>) => Promise<{ taskId: string }> }).taskToGroup;

    const result = await dispatch(-100, {
      contentDirection: '处理这个任务',
      quotes: [101],
      targetUserId: 42,
      interrupt: true,
    });

    expect(result.taskId).not.toMatch(/^skipped|^blocked/);
    expect(enqueueCodeActJob).toHaveBeenCalledOnce();
    const task = enqueueCodeActJob.mock.calls[0]![0] as DispatchTask;
    expect(task).toMatchObject({
      chatId: -100,
      quoteMessageIds: [101],
      targetUserId: 42,
      cognitiveAnchorEventId: 'cognitive-event-1',
    });
    expect(enqueueAgencyShadowObservation).toHaveBeenCalledWith(expect.objectContaining({
      chatId: -100,
      layer: 'L0',
      quoteMessageIds: [101],
      taskId: task.id,
      decision: 'proposed',
      cognitiveAnchorEventId: 'cognitive-event-1',
    }));
  });

  it('records an L2 block without queueing or inventing a task', async () => {
    const context = buildMetaApiContext({
      chatLayer: new Map([[-100, 'L2']]),
      defaultQuotes: new Map([[-100, 202]]),
    });
    const dispatch = (context.dispatch as { taskToGroup: (chatId: number, args: Record<string, unknown>) => Promise<{ taskId: string }> }).taskToGroup;

    await expect(dispatch(-100, { contentDirection: '背景观察' })).resolves.toEqual({ taskId: 'blocked_l2' });
    expect(enqueueCodeActJob).not.toHaveBeenCalled();
    expect(enqueueAgencyShadowObservation).toHaveBeenCalledWith(expect.objectContaining({
      quoteMessageIds: [202],
      decision: 'blocked',
      decisionReason: 'l2_interrupt_required',
    }));
  });
});

describe('Meta Deep Core SocialAct wiring (capability 3)', () => {
  it('records one deep-core proposal with host-owned routing when dual-core is on', async () => {
    socialEnv.SOCIAL_DUAL_CORE_ENABLED = true;
    const context = buildMetaApiContext({
      chatLayer: new Map([[-100, 'L0']]),
      defaultCognitiveAnchorEventIds: new Map([[-100, 'cognitive-event-1']]),
    });
    const dispatch = (context.dispatch as { taskToGroup: (chatId: number, args: Record<string, unknown>) => Promise<{ taskId: string }> }).taskToGroup;

    await dispatch(-100, {
      contentDirection: '处理这个任务',
      quotes: [101],
      targetUserId: 42,
      interrupt: true,
    });

    await vi.waitFor(() => expect(socialRouterMocks.recordMetaDeepCoreSocialAct).toHaveBeenCalledOnce());
    expect(socialRouterMocks.recordMetaDeepCoreSocialAct).toHaveBeenCalledWith(expect.objectContaining({
      chatId: -100,
      messageId: 101,
      layer: 'L0',
      decision: 'proposed',
      contentDirection: '处理这个任务',
      targetUserId: 42,
      interrupt: true,
      cognitiveAnchorEventId: 'cognitive-event-1',
      routingReason: 'meta_proposed',
      userId: 42,
    }));
    expect(socialActMocks.recordMetaSocialActShadow).not.toHaveBeenCalled();
    expect(socialActMocks.recordLegacySocialActOutcome).not.toHaveBeenCalled();
  });

  it('writes a terminal blocked outcome for an L2 refusal', async () => {
    socialEnv.SOCIAL_DUAL_CORE_ENABLED = true;
    const context = buildMetaApiContext({
      chatLayer: new Map([[-100, 'L2']]),
      defaultQuotes: new Map([[-100, 202]]),
    });
    const dispatch = (context.dispatch as { taskToGroup: (chatId: number, args: Record<string, unknown>) => Promise<{ taskId: string }> }).taskToGroup;

    await expect(dispatch(-100, { contentDirection: '背景观察' })).resolves.toEqual({ taskId: 'blocked_l2' });

    await vi.waitFor(() => expect(socialActMocks.recordLegacySocialActOutcome).toHaveBeenCalledOnce());
    expect(socialRouterMocks.recordMetaDeepCoreSocialAct).toHaveBeenCalledWith(expect.objectContaining({
      chatId: -100,
      messageId: 202,
      layer: 'L2',
      decision: 'blocked',
      decisionReason: 'l2_interrupt_required',
      contentDirection: '背景观察',
      routingReason: 'l2_interrupt_required',
    }));
    expect(socialActMocks.recordMetaSocialActShadow).not.toHaveBeenCalled();
    expect(socialActMocks.recordLegacySocialActOutcome).toHaveBeenCalledWith(expect.objectContaining({
      chatId: -100,
      messageId: 202,
      status: 'blocked',
      reason: 'l2_interrupt_required',
      targetMessageIds: [202],
    }));
  });

  it('writes a silent outcome when the chat is busy', async () => {
    socialEnv.SOCIAL_DUAL_CORE_ENABLED = true;
    isCodeActBusy.mockResolvedValue(true);
    const context = buildMetaApiContext({
      chatLayer: new Map([[-100, 'L0']]),
      defaultQuotes: new Map([[-100, 303]]),
    });
    const dispatch = (context.dispatch as { taskToGroup: (chatId: number, args: Record<string, unknown>) => Promise<{ taskId: string }> }).taskToGroup;

    await expect(dispatch(-100, { contentDirection: '在吗' })).resolves.toEqual({ taskId: 'skipped_busy' });

    await vi.waitFor(() => expect(socialActMocks.recordLegacySocialActOutcome).toHaveBeenCalledOnce());
    expect(socialRouterMocks.recordMetaDeepCoreSocialAct).toHaveBeenCalledWith(expect.objectContaining({
      chatId: -100,
      messageId: 303,
      layer: 'L0',
      decision: 'skipped',
      decisionReason: 'codeact_busy',
      contentDirection: '在吗',
      routingReason: 'codeact_busy',
    }));
    expect(socialActMocks.recordLegacySocialActOutcome).toHaveBeenCalledWith(expect.objectContaining({
      chatId: -100,
      messageId: 303,
      status: 'silent',
      reason: 'codeact_busy',
      targetMessageIds: [303],
    }));
  });

  it('does not double-record the legacy shadow branch when dual-core is active', async () => {
    socialEnv.SOCIAL_DUAL_CORE_ENABLED = true;
    socialEnv.SOCIAL_ACT_SHADOW_ENABLED = true;
    const context = buildMetaApiContext({
      chatLayer: new Map([[-100, 'L0']]),
      defaultQuotes: new Map([[-100, 404]]),
    });
    const dispatch = (context.dispatch as { taskToGroup: (chatId: number, args: Record<string, unknown>) => Promise<{ taskId: string }> }).taskToGroup;

    await dispatch(-100, { contentDirection: '处理这个任务' });

    await vi.waitFor(() => expect(socialRouterMocks.recordMetaDeepCoreSocialAct).toHaveBeenCalledOnce());
    expect(socialRouterMocks.recordMetaDeepCoreSocialAct).toHaveBeenCalledWith(expect.objectContaining({
      messageId: 404,
      decision: 'proposed',
      routingReason: 'meta_proposed',
    }));
    expect(socialActMocks.recordMetaSocialActShadow).not.toHaveBeenCalled();
  });

  it('falls back to the shadow-only branch when dual-core is OFF', async () => {
    socialEnv.SOCIAL_DUAL_CORE_ENABLED = false;
    socialEnv.SOCIAL_ACT_SHADOW_ENABLED = true;
    const context = buildMetaApiContext({
      chatLayer: new Map([[-100, 'L0']]),
      defaultQuotes: new Map([[-100, 606]]),
    });
    const dispatch = (context.dispatch as { taskToGroup: (chatId: number, args: Record<string, unknown>) => Promise<{ taskId: string }> }).taskToGroup;

    await dispatch(-100, { contentDirection: '处理这个任务' });

    await vi.waitFor(() => expect(socialActMocks.recordMetaSocialActShadow).toHaveBeenCalledOnce());
    expect(socialActMocks.recordMetaSocialActShadow).toHaveBeenCalledWith(expect.objectContaining({
      chatId: -100,
      messageId: 606,
      decision: 'proposed',
    }));
    expect(socialRouterMocks.recordMetaDeepCoreSocialAct).not.toHaveBeenCalled();
    expect(socialActMocks.recordLegacySocialActOutcome).not.toHaveBeenCalled();
  });

  it('writes no SocialAct rows when both flags are OFF', async () => {
    const context = buildMetaApiContext({
      chatLayer: new Map([[-100, 'L0']]),
      defaultQuotes: new Map([[-100, 505]]),
    });
    const dispatch = (context.dispatch as { taskToGroup: (chatId: number, args: Record<string, unknown>) => Promise<{ taskId: string }> }).taskToGroup;

    await dispatch(-100, { contentDirection: '处理这个任务' });
    await new Promise((resolve) => setTimeout(resolve, 0));

    expect(socialRouterMocks.recordMetaDeepCoreSocialAct).not.toHaveBeenCalled();
    expect(socialActMocks.recordMetaSocialActShadow).not.toHaveBeenCalled();
    expect(socialActMocks.recordLegacySocialActOutcome).not.toHaveBeenCalled();
  });
});
