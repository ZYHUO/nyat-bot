import Database from 'better-sqlite3';
import { readFileSync } from 'node:fs';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { DispatchTask } from '../../../src/meta/types.js';

let db: Database.Database;

const envOverrides = vi.hoisted(() => ({
  COGNITIVE_RECEIPTS_ENABLED: true,
  COGNITIVE_RECEIPTS_CHAT_IDS: [] as number[],
  COGNITIVE_EVENTS_ENABLED: true,
  COGNITIVE_OUTBOX_ENABLED: false,
  META_PENDING_INTENT_ENABLED: false,
  SOCIAL_ACT_SHADOW_ENABLED: false,
  SOCIAL_ACT_SHADOW_CHAT_IDS: [] as number[],
}));

vi.mock('../../../src/env.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../../src/env.js')>();
  return { ...actual, env: () => ({ ...actual.env(), ...envOverrides }) };
});
vi.mock('../../../src/db/sqlite.js', () => ({ getDb: () => db }));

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
import {
  listActionReceipts,
  listDeliveryReceipts,
  listSilenceReceipts,
} from '../../../src/agent/cognitive-receipts.js';
import { buildRootCorrelationKey } from '../../../src/agent/cognitive-correlation.js';

async function flush(): Promise<void> {
  for (let i = 0; i < 6; i++) await new Promise((resolve) => setTimeout(resolve, 0));
}

beforeEach(() => {
  db = new Database(':memory:');
  db.exec(readFileSync('migrations/0089_cognitive_events.sql', 'utf8'));
  envOverrides.COGNITIVE_RECEIPTS_ENABLED = true;
  envOverrides.COGNITIVE_RECEIPTS_CHAT_IDS = [];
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

describe('Meta dispatch cognitive receipts (capability 1)', () => {
  it('ties a proposed + dispatched Meta decision to one root correlation', async () => {
    const context = buildMetaApiContext({
      chatLayer: new Map([[-100, 'L0']]),
      defaultQuotes: new Map([[-100, 101]]),
      defaultCognitiveAnchorEventIds: new Map([[-100, 'cognitive-event-1']]),
    });
    const dispatch = (context.dispatch as {
      taskToGroup: (chatId: number, args: Record<string, unknown>) => Promise<{ taskId: string }>;
    }).taskToGroup;

    const result = await dispatch(-100, { contentDirection: '回答这个问题', quotes: [101] });
    expect(result.taskId).not.toMatch(/^skipped|^blocked/);
    await flush();

    const rootKey = buildRootCorrelationKey({ anchorEventId: 'cognitive-event-1' })!;
    expect(rootKey).toBe('root:event:cognitive-event-1');
    const receipts = listActionReceipts(rootKey);
    expect(receipts.map((item) => item.receipt.stage)).toEqual(['proposed', 'dispatched']);
    expect(receipts.every((item) => item.receipt.actionId === `meta_dispatch:${result.taskId}`)).toBe(true);
    expect(receipts.every((item) => item.receipt.kind === 'meta_dispatch')).toBe(true);
    expect(listSilenceReceipts(rootKey)).toHaveLength(0);
    expect(listDeliveryReceipts(rootKey)).toHaveLength(0);
  });

  it('records a blocked L2 decision with a silence reason and no task', async () => {
    const context = buildMetaApiContext({
      chatLayer: new Map([[-100, 'L2']]),
      defaultQuotes: new Map([[-100, 202]]),
    });
    const dispatch = (context.dispatch as {
      taskToGroup: (chatId: number, args: Record<string, unknown>) => Promise<{ taskId: string }>;
    }).taskToGroup;

    await expect(dispatch(-100, { contentDirection: '背景观察' })).resolves.toEqual({ taskId: 'blocked_l2' });
    expect(enqueueCodeActJob).not.toHaveBeenCalled();
    await flush();

    const rootKey = buildRootCorrelationKey({ chatId: -100, messageId: 202 })!;
    const actions = listActionReceipts(rootKey);
    expect(actions).toHaveLength(1);
    expect(actions[0]!.receipt).toMatchObject({
      kind: 'meta_dispatch',
      stage: 'blocked',
      terminal: true,
      reason: 'l2_interrupt_required',
    });
    const silences = listSilenceReceipts(rootKey);
    expect(silences).toHaveLength(1);
    expect(silences[0]!.receipt).toMatchObject({
      stage: 'meta_decision',
      reason: 'l2_interrupt_required',
      messageId: 202,
    });
  });

  it('records a skipped session-duplicate decision with a silence receipt', async () => {
    const context = buildMetaApiContext({
      chatLayer: new Map([[-100, 'L0']]),
      defaultQuotes: new Map([[-100, 303]]),
      dispatchedChatIds: new Set([-100]),
    });
    const dispatch = (context.dispatch as {
      taskToGroup: (chatId: number, args: Record<string, unknown>) => Promise<{ taskId: string }>;
    }).taskToGroup;

    await expect(dispatch(-100, { contentDirection: '重复派发' })).resolves.toEqual({ taskId: 'skipped_dup' });
    await flush();

    const rootKey = buildRootCorrelationKey({ chatId: -100, messageId: 303 })!;
    expect(listActionReceipts(rootKey)[0]?.receipt).toMatchObject({
      kind: 'meta_dispatch',
      stage: 'skipped',
      terminal: true,
      reason: 'session_duplicate',
    });
    expect(listSilenceReceipts(rootKey)[0]?.receipt.reason).toBe('session_duplicate');
  });

  it('writes nothing when the cognitive receipts flag is OFF', async () => {
    envOverrides.COGNITIVE_RECEIPTS_ENABLED = false;
    const context = buildMetaApiContext({
      chatLayer: new Map([[-100, 'L0']]),
      defaultQuotes: new Map([[-100, 404]]),
      defaultCognitiveAnchorEventIds: new Map([[-100, 'cognitive-event-off']]),
    });
    const dispatch = (context.dispatch as {
      taskToGroup: (chatId: number, args: Record<string, unknown>) => Promise<{ taskId: string }>;
    }).taskToGroup;

    const result = await dispatch(-100, { contentDirection: '普通回复', quotes: [404] });
    expect(result.taskId).not.toMatch(/^skipped|^blocked/);
    await flush();

    const rows = db.prepare('SELECT COUNT(*) AS n FROM cognitive_events').get() as { n: number };
    expect(rows.n).toBe(0);
  });
});
