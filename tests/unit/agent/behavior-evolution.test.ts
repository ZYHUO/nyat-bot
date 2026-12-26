import Database from 'better-sqlite3';
import { readFileSync } from 'node:fs';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

let db: Database.Database;

const envState = {
  COGNITIVE_EVENTS_ENABLED: true,
  COGNITIVE_OUTBOX_ENABLED: false,
  COGNITIVE_RECEIPTS_ENABLED: true,
  COGNITIVE_RECEIPTS_CHAT_IDS: [] as number[],
  BEHAVIOR_EVOLUTION_ENABLED: false,
  BEHAVIOR_EVOLUTION_CHAT_IDS: [] as number[],
};

vi.mock('../../../src/db/sqlite.js', () => ({ getDb: () => db }));
vi.mock('../../../src/env.js', () => ({ env: () => envState }));
vi.mock('../../../src/shared/logger.js', () => ({
  logger: { debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn() },
}));

import {
  getActionCircuitProposal,
  listPublishedActionCircuits,
  publishActionCircuit,
  recordActionCircuitProposal,
} from '../../../src/agent/action-circuits.js';
import {
  behaviorEvolutionEnabledFor,
  collectBehaviorProposalFromTask,
  collectBehaviorProposalFromTaskSummary,
} from '../../../src/agent/behavior-proposal-collector.js';
import { listCognitiveEvents } from '../../../src/agent/cognitive-events.js';
import { recordActionReceipt, recordDeliveryReceipt } from '../../../src/agent/cognitive-receipts.js';
import { monitorPublishedBehaviorCircuit, rolloutBehaviorCircuit } from '../../../src/agent/behavior-rollout.js';
import type { BehaviorCanaryMetrics } from '../../../src/agent/behavior-canary.js';

const scope = { visibility: 'chat' as const, chatId: -100 };
const NOW = 1_700_000_000;

const healthy: BehaviorCanaryMetrics = {
  attempts: 20,
  successes: 19,
  failures: 1,
  falseSuccesses: 0,
  deliveryUnknowns: 0,
};

const behavioralFixtures = [
  { id: 'heldout-1', action: 'execute_verified_task', succeeded: true },
  { id: 'heldout-2', action: 'execute_verified_task', succeeded: true },
  { id: 'heldout-3', action: 'execute_verified_task', succeeded: true },
];

function seedHostReceipt(actionId: string, chatId = -100): string {
  const recorded = recordActionReceipt({
    scope: { visibility: 'chat', chatId },
    actionId,
    kind: 'meta_dispatch',
    stage: 'acked',
    occurredAt: NOW,
  });
  if (!recorded) throw new Error('failed to seed host receipt');
  return recorded.eventId;
}

function enable() {
  envState.BEHAVIOR_EVOLUTION_ENABLED = true;
  envState.BEHAVIOR_EVOLUTION_CHAT_IDS = [];
}

function proposeVerified(taskId = 't1', now = NOW) {
  const result = collectBehaviorProposalFromTask({
    taskId,
    chatId: -100,
    assessment: 'verified',
    reasons: ['caller_checks_passed'],
    totalCalls: 3,
    failedCalls: 0,
    retryCount: 0,
    now,
  });
  if (result.status !== 'proposed') throw new Error(`expected proposal, got ${result.reason}`);
  return result.circuitId;
}

beforeEach(() => {
  db = new Database(':memory:');
  db.exec(readFileSync('migrations/0089_cognitive_events.sql', 'utf8'));
  envState.COGNITIVE_RECEIPTS_ENABLED = true;
  envState.COGNITIVE_RECEIPTS_CHAT_IDS = [];
  envState.BEHAVIOR_EVOLUTION_ENABLED = false;
  envState.BEHAVIOR_EVOLUTION_CHAT_IDS = [];
});

afterEach(() => db.close());

describe('behavior proposal collector', () => {
  it('is default OFF and writes no event while disabled', () => {
    expect(behaviorEvolutionEnabledFor(-100)).toBe(false);
    const result = collectBehaviorProposalFromTask({
      taskId: 't-off', chatId: -100, assessment: 'verified', reasons: [], now: NOW,
    });
    expect(result).toEqual({ status: 'skipped', reason: 'disabled' });
    expect(listCognitiveEvents({ scope, limit: 50 })).toHaveLength(0);
  });

  it('honours the chat graylist once enabled', () => {
    envState.BEHAVIOR_EVOLUTION_ENABLED = true;
    envState.BEHAVIOR_EVOLUTION_CHAT_IDS = [-100];
    expect(behaviorEvolutionEnabledFor(-100)).toBe(true);
    expect(behaviorEvolutionEnabledFor(-200)).toBe(false);
  });

  it('writes only a proposed event and never publishes on its own', () => {
    enable();
    const circuitId = proposeVerified();
    const events = listCognitiveEvents({ scope, limit: 50 });
    expect(events.map((event) => event.type)).toEqual(['action_circuit_proposed']);
    expect(events[0]?.source).toBe('model');
    expect(listPublishedActionCircuits(scope, 10, NOW)).toHaveLength(0);
    expect(getActionCircuitProposal(circuitId, scope)?.name).toBe('verified-task-t1');
  });

  it('rejects unverified, negative and conflicting evidence', () => {
    enable();
    expect(collectBehaviorProposalFromTask({
      taskId: 't1', chatId: -100, assessment: 'unverified', reasons: [], now: NOW,
    })).toEqual({ status: 'skipped', reason: 'unverified_evidence' });
    expect(collectBehaviorProposalFromTask({
      taskId: 't2', chatId: -100, assessment: 'failed', reasons: ['acceptance_check_failed'], now: NOW,
    })).toEqual({ status: 'skipped', reason: 'negative_outcome' });
    expect(collectBehaviorProposalFromTask({
      taskId: 't3', chatId: -100, assessment: 'verified', correction: true, reasons: [], now: NOW,
    })).toEqual({ status: 'skipped', reason: 'conflicting_evidence' });
    expect(collectBehaviorProposalFromTask({
      taskId: 't4', chatId: 0, assessment: 'verified', reasons: [], now: NOW,
    })).toEqual({ status: 'skipped', reason: 'invalid_scope' });
    expect(collectBehaviorProposalFromTask({
      taskId: '  ', chatId: -100, assessment: 'verified', reasons: [], now: NOW,
    })).toEqual({ status: 'skipped', reason: 'missing_task_id' });
  });

  it('turns a host-observed correction into an avoid-correction candidate', () => {
    enable();
    const result = collectBehaviorProposalFromTaskSummary({
      taskId: 't-corr',
      chatId: -100,
      assessment: 'failed',
      reasons: ['host_echo:corrected'],
      totalCalls: 4,
      failedCalls: 1,
      retryCount: 1,
    });
    expect(result.status).toBe('proposed');
    if (result.status !== 'proposed') return;
    const circuit = getActionCircuitProposal(result.circuitId, scope);
    expect(circuit?.name).toBe('avoid-correction-t-corr');
    expect(circuit?.steps[0]?.action).toBe('avoid_corrected_pattern');
  });

  it('drops arbitrary prose and never persists user text', () => {
    enable();
    const secret = 'my private address is 42 secret lane';
    const result = collectBehaviorProposalFromTask({
      taskId: 't-private',
      chatId: -100,
      assessment: 'verified',
      reasons: ['caller_checks_passed', secret],
      now: NOW,
    });
    expect(result.status).toBe('proposed');
    const raw = JSON.stringify(listCognitiveEvents({ scope, limit: 50 }).map((event) => event.fact));
    expect(raw).not.toContain('secret lane');
    expect(raw).not.toContain('private address');
    expect(raw).toContain('caller_checks_passed');
  });
});

describe('behavior rollout gates', () => {
  it('rejects a proposal when the flag is off', () => {
    enable();
    const circuitId = proposeVerified();
    envState.BEHAVIOR_EVOLUTION_ENABLED = false;
    expect(rolloutBehaviorCircuit({
      circuitId,
      scope,
      hostReceiptIds: ['receipt-1'],
      canary: { baseline: healthy, canary: healthy },
      now: NOW + 1,
    })).toEqual({ status: 'rejected', reason: 'disabled' });
  });

  it('rejects a model proposal without a host receipt', () => {
    enable();
    const circuitId = proposeVerified();
    expect(rolloutBehaviorCircuit({
      circuitId,
      scope,
      hostReceiptIds: [],
      canary: { baseline: healthy, canary: healthy },
      now: NOW + 1,
    })).toEqual({ status: 'rejected', reason: 'missing_host_receipt' });
    expect(listPublishedActionCircuits(scope, 10, NOW + 2)).toHaveLength(0);
  });

  it('rejects a rollout that omits the canary even with verified receipts and behavioral replay', () => {
    enable();
    const circuitId = proposeVerified();
    const receipt = seedHostReceipt('r-missing-canary');
    const input = {
      circuitId,
      scope,
      hostReceiptIds: [receipt],
      fixtures: behavioralFixtures,
      now: NOW + 1,
    } as unknown as Parameters<typeof rolloutBehaviorCircuit>[0];
    expect(rolloutBehaviorCircuit(input)).toEqual({ status: 'rejected', reason: 'missing_canary' });
    expect(listPublishedActionCircuits(scope, 10, NOW + 2)).toHaveLength(0);
  });

  it('rejects built-in structural self-checks as behavioral replay evidence', () => {
    enable();
    const circuitId = proposeVerified();
    const receipt = seedHostReceipt('r-structural-only');
    const result = rolloutBehaviorCircuit({
      circuitId,
      scope,
      hostReceiptIds: [receipt],
      canary: { baseline: healthy, canary: healthy },
      now: NOW + 1,
    });
    expect(result.status).toBe('rejected');
    if (result.status !== 'rejected') return;
    expect(result.reason).toBe('structural_replay_only');
    expect(result.replay?.behavioralEvidence).toBe(false);
    expect(result.replay?.evidenceKind).toBe('structural');
    expect(listPublishedActionCircuits(scope, 10, NOW + 2)).toHaveLength(0);
  });

  it('rejects unknown, cross-chat, model-sourced, non-acked and unknown-delivery receipts', () => {
    enable();
    const circuitId = proposeVerified();

    const unknown = rolloutBehaviorCircuit({
      circuitId,
      scope,
      hostReceiptIds: ['receipt-that-does-not-exist'],
      fixtures: behavioralFixtures,
      canary: { baseline: healthy, canary: healthy },
      now: NOW + 1,
    });
    expect(unknown).toEqual({ status: 'rejected', reason: 'unverified_host_receipt' });

    const otherChat = seedHostReceipt('r-other-chat', -200);
    expect(rolloutBehaviorCircuit({
      circuitId,
      scope,
      hostReceiptIds: [otherChat],
      fixtures: behavioralFixtures,
      canary: { baseline: healthy, canary: healthy },
      now: NOW + 1,
    })).toEqual({ status: 'rejected', reason: 'unverified_host_receipt' });

    const modelReceipt = recordActionReceipt({
      scope,
      actionId: 'r-model-source',
      kind: 'meta_dispatch',
      stage: 'acked',
      source: 'model',
      occurredAt: NOW,
    });
    expect(modelReceipt).not.toBeNull();
    expect(rolloutBehaviorCircuit({
      circuitId,
      scope,
      hostReceiptIds: [modelReceipt!.eventId],
      fixtures: behavioralFixtures,
      canary: { baseline: healthy, canary: healthy },
      now: NOW + 1,
    })).toEqual({ status: 'rejected', reason: 'unverified_host_receipt' });

    const nonAcked = recordActionReceipt({
      scope,
      actionId: 'r-not-acked',
      kind: 'meta_dispatch',
      stage: 'proposed',
      occurredAt: NOW,
    });
    expect(nonAcked).not.toBeNull();
    expect(rolloutBehaviorCircuit({
      circuitId,
      scope,
      hostReceiptIds: [nonAcked!.eventId],
      fixtures: behavioralFixtures,
      canary: { baseline: healthy, canary: healthy },
      now: NOW + 1,
    })).toEqual({ status: 'rejected', reason: 'unverified_host_receipt' });

    const unknownDelivery = recordDeliveryReceipt({
      chatId: -100,
      actionId: 'r-unknown-delivery',
      status: 'unknown',
      plannedParts: 1,
      deliveredParts: 0,
      messageIds: [],
      occurredAt: NOW,
    });
    expect(unknownDelivery).not.toBeNull();
    expect(rolloutBehaviorCircuit({
      circuitId,
      scope,
      hostReceiptIds: [unknownDelivery!.eventId],
      fixtures: behavioralFixtures,
      canary: { baseline: healthy, canary: healthy },
      now: NOW + 1,
    })).toEqual({ status: 'rejected', reason: 'unverified_host_receipt' });

    expect(listPublishedActionCircuits(scope, 10, NOW + 2)).toHaveLength(0);
  });

  it('accepts a delivered host delivery receipt as rollout evidence', () => {
    enable();
    const circuitId = proposeVerified();
    const delivered = recordDeliveryReceipt({
      chatId: -100,
      actionId: 'r-delivered',
      status: 'delivered',
      plannedParts: 1,
      deliveredParts: 1,
      messageIds: [9001],
      occurredAt: NOW,
    });
    expect(delivered).not.toBeNull();
    const result = rolloutBehaviorCircuit({
      circuitId,
      scope,
      hostReceiptIds: [delivered!.eventId],
      fixtures: behavioralFixtures,
      canary: { baseline: healthy, canary: healthy },
      now: NOW + 10,
    });
    expect(result.status).toBe('published');
  });

  it('rejects a proposal with fewer than three held-out replay samples', () => {
    enable();
    const circuitId = proposeVerified();
    const receipt = seedHostReceipt('r-min-samples');
    const result = rolloutBehaviorCircuit({
      circuitId,
      scope,
      hostReceiptIds: [receipt],
      fixtures: [
        { id: 'f1', action: 'execute_verified_task', succeeded: true },
        { id: 'f2', action: 'execute_verified_task', succeeded: true },
      ],
      canary: { baseline: healthy, canary: healthy },
      now: NOW + 1,
    });
    expect(result.status).toBe('rejected');
    if (result.status === 'rejected') expect(result.reason).toBe('insufficient_replay_samples');
    expect(listPublishedActionCircuits(scope, 10, NOW + 2)).toHaveLength(0);
  });

  it('rejects a proposal with any false success in replay', () => {
    enable();
    const circuitId = proposeVerified();
    const receipt = seedHostReceipt('r-false-success');
    const result = rolloutBehaviorCircuit({
      circuitId,
      scope,
      hostReceiptIds: [receipt],
      fixtures: [
        { id: 'f1', action: 'execute_verified_task', succeeded: true },
        { id: 'f2', action: 'execute_verified_task', succeeded: true, falseSuccess: true },
        { id: 'f3', action: 'execute_verified_task', succeeded: true },
      ],
      canary: { baseline: healthy, canary: healthy },
      now: NOW + 1,
    });
    expect(result.status).toBe('rejected');
    if (result.status === 'rejected') expect(result.reason).toBe('false_success');
  });

  it('rejects cross-scope rollout and expired proposals', () => {
    enable();
    const circuitId = proposeVerified();
    expect(rolloutBehaviorCircuit({
      circuitId,
      scope: { visibility: 'chat', chatId: -200 },
      hostReceiptIds: ['receipt-1'],
      canary: { baseline: healthy, canary: healthy },
      now: NOW + 1,
    })).toEqual({ status: 'rejected', reason: 'proposal_not_found_or_cross_scope' });

    const expiring = collectBehaviorProposalFromTask({
      taskId: 't-exp',
      chatId: -100,
      assessment: 'verified',
      reasons: ['caller_checks_passed'],
      expiresAt: NOW + 5,
      now: NOW,
    });
    expect(expiring.status).toBe('proposed');
    if (expiring.status !== 'proposed') return;
    expect(rolloutBehaviorCircuit({
      circuitId: expiring.circuitId,
      scope,
      hostReceiptIds: ['receipt-1'],
      canary: { baseline: healthy, canary: healthy },
      now: NOW + 10,
    })).toEqual({ status: 'rejected', reason: 'expired' });
  });

  it('publishes only after verified host receipt, behavioral replay, canary and evaluation', () => {
    enable();
    const circuitId = proposeVerified();
    const receiptA = seedHostReceipt('r-publish-a');
    const receiptB = seedHostReceipt('r-publish-b');
    const result = rolloutBehaviorCircuit({
      circuitId,
      scope,
      hostReceiptIds: [receiptA, receiptA, receiptB],
      fixtures: behavioralFixtures,
      canary: { baseline: healthy, canary: healthy },
      now: NOW + 10,
    });
    expect(result.status).toBe('published');
    if (result.status !== 'published') return;
    expect(result.replay.replaySamples).toBe(3);
    expect(result.replay.replaySuccesses).toBe(3);
    expect(result.replay.behavioralEvidence).toBe(true);
    expect(result.replay.evidenceKind).toBe('behavioral');
    expect(result.canary.decision).toBe('pass');

    const published = listPublishedActionCircuits(scope, 10, NOW + 20);
    expect(published).toHaveLength(1);
    expect(published[0]?.circuitId).toBe(circuitId);
    expect(published[0]?.evaluation.hostReceiptIds).toEqual([receiptA, receiptB]);
    expect(published[0]?.evaluation.status).toBe('verified');

    const evaluated = listCognitiveEvents({ scope, type: 'action_circuit_evaluated', limit: 10 });
    expect(evaluated).toHaveLength(1);
    expect(evaluated[0]?.source).toBe('host');
  });

  it('rejects a canary that has not collected enough samples', () => {
    enable();
    const circuitId = proposeVerified();
    const receipt = seedHostReceipt('r-canary-samples');
    const result = rolloutBehaviorCircuit({
      circuitId,
      scope,
      hostReceiptIds: [receipt],
      fixtures: behavioralFixtures,
      canary: {
        baseline: healthy,
        canary: { attempts: 2, successes: 2, failures: 0, falseSuccesses: 0, deliveryUnknowns: 0 },
      },
      now: NOW + 10,
    });
    expect(result.status).toBe('rejected');
    if (result.status === 'rejected') expect(result.reason).toBe('canary_insufficient_samples');
    expect(listPublishedActionCircuits(scope, 10, NOW + 20)).toHaveLength(0);
  });

  it('does not publish a candidate whose canary regresses', () => {
    enable();
    const circuitId = proposeVerified();
    const receipt = seedHostReceipt('r-canary-regress');
    const result = rolloutBehaviorCircuit({
      circuitId,
      scope,
      hostReceiptIds: [receipt],
      fixtures: behavioralFixtures,
      canary: {
        baseline: healthy,
        canary: { attempts: 20, successes: 12, failures: 8, falseSuccesses: 0, deliveryUnknowns: 0 },
      },
      now: NOW + 10,
    });
    expect(result.status).toBe('rejected');
    if (result.status === 'rejected') expect(result.reason).toBe('canary:failure_rate_regression');
    expect(listPublishedActionCircuits(scope, 10, NOW + 20)).toHaveLength(0);
  });
});

describe('canary monitoring and rollback', () => {
  it('auto-rolls back a published circuit when its canary degrades, and rollback is terminal', () => {
    enable();
    const circuitId = proposeVerified();
    const receipt = seedHostReceipt('r-monitor-rollback');
    const published = rolloutBehaviorCircuit({
      circuitId,
      scope,
      hostReceiptIds: [receipt],
      fixtures: behavioralFixtures,
      canary: { baseline: healthy, canary: healthy },
      now: NOW + 10,
    });
    expect(published.status).toBe('published');

    const monitored = monitorPublishedBehaviorCircuit({
      circuitId,
      scope,
      baseline: healthy,
      canary: { attempts: 20, successes: 13, failures: 7, falseSuccesses: 0, deliveryUnknowns: 0 },
      now: NOW + 30,
    });
    expect(monitored.status).toBe('rolled_back');
    if (monitored.status !== 'rolled_back') return;
    expect(monitored.reason).toBe('canary:failure_rate_regression');
    expect(monitored.rollbackEventId).toBeTruthy();

    expect(listPublishedActionCircuits(scope, 10, NOW + 40)).toHaveLength(0);
    const rollbackEvents = listCognitiveEvents({ scope, type: 'action_circuit_rolled_back', limit: 10 });
    expect(rollbackEvents).toHaveLength(1);
    expect(publishActionCircuit({ circuitId, scope, publishedAt: NOW + 50 })).toBeNull();
  });

  it('keeps a published circuit while the canary is healthy or still observing', () => {
    enable();
    const circuitId = proposeVerified();
    const receipt = seedHostReceipt('r-monitor-healthy');
    const published = rolloutBehaviorCircuit({
      circuitId,
      scope,
      hostReceiptIds: [receipt],
      fixtures: behavioralFixtures,
      canary: { baseline: healthy, canary: healthy },
      now: NOW + 10,
    });
    expect(published.status).toBe('published');

    expect(monitorPublishedBehaviorCircuit({
      circuitId, scope, baseline: healthy, canary: healthy, now: NOW + 20,
    }).status).toBe('healthy');
    expect(monitorPublishedBehaviorCircuit({
      circuitId,
      scope,
      baseline: healthy,
      canary: { attempts: 1, successes: 1, failures: 0, falseSuccesses: 0, deliveryUnknowns: 0 },
      now: NOW + 30,
    }).status).toBe('observe');
    expect(listPublishedActionCircuits(scope, 10, NOW + 40)).toHaveLength(1);
  });

  it('rejects monitoring a proposal that was never published', () => {
    enable();
    const circuitId = proposeVerified();
    expect(monitorPublishedBehaviorCircuit({
      circuitId, scope, baseline: healthy, canary: healthy, now: NOW + 10,
    })).toEqual({ status: 'rejected', reason: 'not_published' });
  });

  it('rolls back an already-published circuit when rollout re-checks a degraded canary', () => {
    enable();
    const circuitId = proposeVerified();
    const receipt = seedHostReceipt('r-rerun');
    expect(rolloutBehaviorCircuit({
      circuitId,
      scope,
      hostReceiptIds: [receipt],
      fixtures: behavioralFixtures,
      canary: { baseline: healthy, canary: healthy },
      now: NOW + 10,
    }).status).toBe('published');

    const rerun = rolloutBehaviorCircuit({
      circuitId,
      scope,
      hostReceiptIds: [receipt],
      fixtures: behavioralFixtures,
      canary: {
        baseline: healthy,
        canary: { attempts: 20, successes: 19, failures: 1, falseSuccesses: 1, deliveryUnknowns: 0 },
      },
      now: NOW + 20,
    });
    expect(rerun.status).toBe('rolled_back');
    expect(listPublishedActionCircuits(scope, 10, NOW + 30)).toHaveLength(0);
  });
});

describe('model proposals cannot enter the reader', () => {
  it('stays unpublished even when the model supplies its own circuit', () => {
    enable();
    const recorded = recordActionCircuitProposal({
      schema: 'action_circuit.v1',
      name: 'model-invented',
      scope,
      trigger: 'whenever',
      preconditions: [],
      steps: [{ action: 'execute_verified_task', purpose: 'do it', preconditions: [] }],
      acceptanceChecks: ['host receipt exists'],
      sourceEventIds: [],
    });
    expect(recorded?.inserted).toBe(true);
    expect(listPublishedActionCircuits(scope, 10, NOW)).toHaveLength(0);
    expect(rolloutBehaviorCircuit({
      circuitId: recorded!.eventId,
      scope,
      hostReceiptIds: [],
      canary: { baseline: healthy, canary: healthy },
      now: NOW + 1,
    })).toEqual({ status: 'rejected', reason: 'missing_host_receipt' });
  });
});
