// Evidence-gated behavior rollout (AGI capability 2).
//
// Pipeline: proposal -> held-out replay -> host evaluation -> canary -> publish.
// A model proposal is never promoted on its own. Every rejection path leaves
// the circuit unpublished, and a canary regression retires a published circuit
// instead of silently rewriting history.

import { scopeKey, type CognitiveScope } from '../shared/cognitive-scope.js';
import {
  getActionCircuitProposal,
  listPublishedActionCircuits,
  publishActionCircuit,
  recordActionCircuitEvaluation,
  rollbackActionCircuit,
} from './action-circuits.js';
import { behaviorEvolutionEnabledFor } from './behavior-proposal-collector.js';
import { getCognitiveEvent } from './cognitive-events.js';
import { actionReceiptSchema, deliveryReceiptSchema } from './cognitive-receipts.js';
import { runHeldOutReplay, type HeldOutReplayFixture, type HeldOutReplayResult } from './held-out-replay-runner.js';
import {
  evaluateBehaviorCanary,
  type BehaviorCanaryMetrics,
  type BehaviorCanaryResult,
  type BehaviorCanaryThresholds,
} from './behavior-canary.js';

type ChatScope = CognitiveScope & { visibility: 'chat'; chatId: number };

export interface BehaviorRolloutInput {
  circuitId: string;
  scope: ChatScope;
  /** Host-owned receipt ids proving a real delivery/acceptance happened. */
  hostReceiptIds: readonly string[];
  /**
   * Independent behavioral held-out fixtures. Omitting them runs only the
   * built-in structural self-checks, so the rollout is rejected.
   */
  fixtures?: readonly HeldOutReplayFixture[];
  /** Required: a healthy canary window is part of the publish gate. */
  canary: {
    baseline: BehaviorCanaryMetrics;
    canary: BehaviorCanaryMetrics;
    thresholds?: BehaviorCanaryThresholds;
  };
  now?: number;
}

export type BehaviorRolloutResult =
  | {
      status: 'published';
      circuitId: string;
      evaluationEventId: string;
      publishedEventId: string;
      replay: HeldOutReplayResult;
      canary: BehaviorCanaryResult;
    }
  | {
      status: 'rolled_back';
      circuitId: string;
      reason: string;
      rollbackEventId: string;
      canary: BehaviorCanaryResult;
    }
  | {
      status: 'rejected';
      reason: string;
      replay?: HeldOutReplayResult;
      canary?: BehaviorCanaryResult;
    };

export interface BehaviorCanaryMonitorInput {
  circuitId: string;
  scope: ChatScope;
  baseline: BehaviorCanaryMetrics;
  canary: BehaviorCanaryMetrics;
  thresholds?: BehaviorCanaryThresholds;
  now?: number;
}

export type BehaviorCanaryMonitorResult =
  | { status: 'healthy'; circuitId: string; canary: BehaviorCanaryResult }
  | { status: 'observe'; circuitId: string; canary: BehaviorCanaryResult }
  | { status: 'rolled_back'; circuitId: string; reason: string; rollbackEventId: string; canary: BehaviorCanaryResult }
  | { status: 'rejected'; reason: string };

function validScope(scope: ChatScope): boolean {
  return scope.visibility === 'chat' && Number.isSafeInteger(scope.chatId) && scope.chatId !== 0;
}

function nowSec(): number {
  return Math.floor(Date.now() / 1000);
}

function cleanIds(values: readonly string[]): string[] {
  return [...new Set(values
    .filter((value): value is string => typeof value === 'string')
    .map((value) => value.trim().slice(0, 240))
    .filter(Boolean))].slice(0, 32);
}

function isPublished(circuitId: string, scope: ChatScope, now: number): boolean {
  return listPublishedActionCircuits(scope, 100, now).some((entry) => entry.circuitId === circuitId);
}

/**
 * A host receipt must be a real host-sourced ledger event in this chat scope.
 * Action receipts count only after the host acknowledged the action; delivery
 * receipts count only when the host observed delivery (never `unknown`).
 */
function verifiedHostReceipt(id: string, scope: ChatScope, expectedScopeKey: string): boolean {
  let event;
  try {
    event = getCognitiveEvent(id);
  } catch {
    return false;
  }
  if (!event || event.source !== 'host' || event.scopeKey !== expectedScopeKey) return false;
  if (event.type === 'action_receipt') {
    if (event.fact['schema'] !== 'action_receipt.v1') return false;
    const parsed = actionReceiptSchema.safeParse(event.fact['value']);
    if (!parsed.success) return false;
    const receipt = parsed.data;
    return receipt.terminal === true
      && receipt.stage === 'acked'
      && receipt.rootKey === event.correlationId;
  }
  if (event.type === 'delivery_receipt') {
    if (event.fact['schema'] !== 'delivery_receipt.v1') return false;
    const parsed = deliveryReceiptSchema.safeParse(event.fact['value']);
    if (!parsed.success) return false;
    const receipt = parsed.data;
    return receipt.chatId === scope.chatId
      && (receipt.status === 'delivered' || receipt.status === 'partial');
  }
  return false;
}

/** Roll a published circuit back after a degraded canary. */
export function monitorPublishedBehaviorCircuit(input: BehaviorCanaryMonitorInput): BehaviorCanaryMonitorResult {
  if (!validScope(input.scope)) return { status: 'rejected', reason: 'invalid_scope' };
  if (!behaviorEvolutionEnabledFor(input.scope.chatId)) return { status: 'rejected', reason: 'disabled' };
  const now = Number.isSafeInteger(input.now) && (input.now ?? 0) > 0 ? input.now! : nowSec();
  if (!isPublished(input.circuitId, input.scope, now)) return { status: 'rejected', reason: 'not_published' };

  const canary = evaluateBehaviorCanary({
    baseline: input.baseline,
    canary: input.canary,
    ...(input.thresholds ? { thresholds: input.thresholds } : {}),
  });
  if (canary.decision === 'observe') {
    return { status: 'observe', circuitId: input.circuitId, canary };
  }
  if (canary.decision === 'pass') {
    return { status: 'healthy', circuitId: input.circuitId, canary };
  }

  const reason = `canary:${canary.reason}`.slice(0, 240);
  const rolledBack = rollbackActionCircuit({
    circuitId: input.circuitId,
    scope: input.scope,
    reason,
    rolledBackAt: now,
  });
  if (!rolledBack) return { status: 'rejected', reason: 'rollback_write_failed' };
  return {
    status: 'rolled_back',
    circuitId: input.circuitId,
    reason,
    rollbackEventId: rolledBack.eventId,
    canary,
  };
}

/**
 * Evaluate one proposed circuit and publish it only when every host gate
 * passes: valid scope, host receipt, sufficient clean held-out replay, healthy
 * canary and a verified host evaluation.
 */
export function rolloutBehaviorCircuit(input: BehaviorRolloutInput): BehaviorRolloutResult {
  if (!validScope(input.scope)) return { status: 'rejected', reason: 'invalid_scope' };
  if (!behaviorEvolutionEnabledFor(input.scope.chatId)) return { status: 'rejected', reason: 'disabled' };
  const now = Number.isSafeInteger(input.now) && (input.now ?? 0) > 0 ? input.now! : nowSec();

  const circuit = getActionCircuitProposal(input.circuitId, input.scope);
  if (!circuit) return { status: 'rejected', reason: 'proposal_not_found_or_cross_scope' };
  if (circuit.expiresAt !== undefined && circuit.expiresAt <= now) {
    return { status: 'rejected', reason: 'expired' };
  }

  const hostReceiptIds = cleanIds(input.hostReceiptIds);
  if (hostReceiptIds.length < 1) {
    return { status: 'rejected', reason: 'missing_host_receipt' };
  }
  let expectedScopeKey: string;
  try {
    expectedScopeKey = scopeKey(input.scope);
  } catch {
    return { status: 'rejected', reason: 'invalid_scope' };
  }
  if (!hostReceiptIds.every((id) => verifiedHostReceipt(id, input.scope, expectedScopeKey))) {
    return { status: 'rejected', reason: 'unverified_host_receipt' };
  }

  const canaryInput = (input as { canary?: BehaviorRolloutInput['canary'] }).canary;
  if (!canaryInput || !canaryInput.baseline || !canaryInput.canary) {
    return { status: 'rejected', reason: 'missing_canary' };
  }

  const replay = runHeldOutReplay({
    circuit,
    ...(input.fixtures !== undefined ? { fixtures: input.fixtures } : {}),
    now,
  });
  if (replay.expired) return { status: 'rejected', reason: 'expired', replay };
  if (!replay.behavioralEvidence) {
    return { status: 'rejected', reason: 'structural_replay_only', replay };
  }
  if (replay.replaySamples < 3) {
    return { status: 'rejected', reason: 'insufficient_replay_samples', replay };
  }
  if (replay.falseSuccesses > 0) {
    return { status: 'rejected', reason: 'false_success', replay };
  }
  if (replay.replaySuccesses !== replay.replaySamples) {
    return { status: 'rejected', reason: 'replay_failed', replay };
  }

  const canary = evaluateBehaviorCanary({
    baseline: canaryInput.baseline,
    canary: canaryInput.canary,
    ...(canaryInput.thresholds ? { thresholds: canaryInput.thresholds } : {}),
  });
  if (canary.decision === 'observe') {
    return { status: 'rejected', reason: 'canary_insufficient_samples', replay, canary };
  }
  if (canary.decision === 'rollback') {
    const reason = `canary:${canary.reason}`.slice(0, 240);
    if (isPublished(input.circuitId, input.scope, now)) {
      const rolledBack = rollbackActionCircuit({
        circuitId: input.circuitId,
        scope: input.scope,
        reason,
        rolledBackAt: now,
      });
      if (rolledBack) {
        return {
          status: 'rolled_back',
          circuitId: input.circuitId,
          reason,
          rollbackEventId: rolledBack.eventId,
          canary,
        };
      }
    }
    return { status: 'rejected', reason, replay, canary };
  }

  const evaluation = recordActionCircuitEvaluation({
    circuitId: input.circuitId,
    scope: input.scope,
    requestedStatus: 'verified',
    evaluatedAt: now,
    hostReceiptIds,
    replaySamples: replay.replaySamples,
    replaySuccesses: replay.replaySuccesses,
    falseSuccesses: replay.falseSuccesses,
    failureModes: replay.failureModes,
    summary: `behavioral held-out replay ${replay.replaySuccesses}/${replay.replaySamples}`,
  });
  if (!evaluation) return { status: 'rejected', reason: 'evaluation_write_failed', replay, canary };
  if (evaluation.status !== 'verified') {
    return { status: 'rejected', reason: `evaluation_${evaluation.status}`, replay, canary };
  }

  const published = publishActionCircuit({ circuitId: input.circuitId, scope: input.scope, publishedAt: now });
  if (!published) return { status: 'rejected', reason: 'publish_failed', replay, canary };

  return {
    status: 'published',
    circuitId: input.circuitId,
    evaluationEventId: evaluation.eventId,
    publishedEventId: published.eventId,
    replay,
    canary,
  };
}
