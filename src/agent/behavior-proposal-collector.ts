// Evidence-gated behavior evolution — proposal collection (AGI capability 2).
//
// Host-observed task outcomes and user corrections may become candidates, but
// this module only writes `action_circuit_proposed`. A model proposal or a
// single successful task can never verify or publish a circuit; that requires
// host receipts, held-out replay and a healthy canary in behavior-rollout.ts.

import { env } from '../env.js';
import type { CognitiveScope } from '../shared/cognitive-scope.js';
import { recordActionCircuitProposal } from './action-circuits.js';
import type { ActionCircuit } from './action-circuits.js';

export type BehaviorAssessment = 'verified' | 'failed' | 'unverified';

export interface TaskBehaviorEvidence {
  taskId: string;
  chatId: number;
  assessment: BehaviorAssessment;
  /** Host-generated reason codes only (never user text or tool output). */
  reasons: string[];
  totalCalls?: number;
  failedCalls?: number;
  retryCount?: number;
  /** Host detected a user correction tied to this task. */
  correction?: boolean;
  /** Extra host event ids (for example a delivery receipt event id). */
  sourceEventIds?: string[];
  expiresAt?: number;
  now?: number;
}

export type CollectBehaviorResult =
  | { status: 'proposed'; circuitId: string; inserted: boolean }
  | { status: 'skipped'; reason: string };

/** Default OFF; empty chat list means all chats once explicitly enabled. */
export function behaviorEvolutionEnabledFor(chatId: number): boolean {
  try {
    if (!env().BEHAVIOR_EVOLUTION_ENABLED) return false;
    const allowed = Array.isArray(env().BEHAVIOR_EVOLUTION_CHAT_IDS) ? env().BEHAVIOR_EVOLUTION_CHAT_IDS : [];
    return allowed.length === 0 || allowed.includes(chatId);
  } catch {
    return false;
  }
}

function nowSec(): number {
  return Math.floor(Date.now() / 1000);
}

function safeCode(value: string, max = 80): string {
  return value.trim().replace(/[^A-Za-z0-9._:-]+/g, '_').replace(/^_+|_+$/g, '').slice(0, max);
}

/** Accept only host-generated reason codes; arbitrary prose is dropped, not stored. */
function reasonCode(value: string): string | null {
  const trimmed = typeof value === 'string' ? value.trim() : '';
  if (!trimmed || trimmed.length > 80) return null;
  return /^[A-Za-z0-9._:-]+$/.test(trimmed) ? trimmed : null;
}

function boundedCount(value: number | undefined): number {
  return typeof value === 'number' && Number.isSafeInteger(value) && value >= 0 ? Math.min(10000, value) : 0;
}

function validChatId(chatId: number): boolean {
  return Number.isSafeInteger(chatId) && chatId !== 0;
}

/**
 * Collect one proposed circuit from a finished CodeAct task. The candidate is
 * deliberately compact and host-derived: it carries reason codes, counters and
 * task ids, never the user's message or the model's reasoning.
 */
export function collectBehaviorProposalFromTask(input: TaskBehaviorEvidence): CollectBehaviorResult {
  if (!validChatId(input.chatId)) return { status: 'skipped', reason: 'invalid_scope' };
  if (!behaviorEvolutionEnabledFor(input.chatId)) return { status: 'skipped', reason: 'disabled' };
  const taskId = typeof input.taskId === 'string' ? input.taskId.trim() : '';
  if (!taskId) return { status: 'skipped', reason: 'missing_task_id' };
  if (input.assessment === 'unverified') return { status: 'skipped', reason: 'unverified_evidence' };
  if (input.assessment === 'failed' && input.correction !== true) {
    return { status: 'skipped', reason: 'negative_outcome' };
  }
  if (input.correction === true && input.assessment === 'verified') {
    return { status: 'skipped', reason: 'conflicting_evidence' };
  }

  const now = Number.isSafeInteger(input.now) && (input.now ?? 0) > 0 ? input.now! : nowSec();
  const expiresAt = Number.isSafeInteger(input.expiresAt) && (input.expiresAt ?? 0) > now
    ? input.expiresAt!
    : now + 7 * 24 * 3600;
  const reasons = [...new Set((input.reasons ?? [])
    .map((reason) => reasonCode(reason))
    .filter((reason): reason is string => reason !== null))].slice(0, 8);
  const failedCalls = boundedCount(input.failedCalls);
  const totalCalls = Math.max(failedCalls, boundedCount(input.totalCalls));
  const retryCount = boundedCount(input.retryCount);
  const sourceEventIds = [...new Set([
    `task:${taskId}`,
    `evidence:${input.assessment}`,
    `counts:calls:${totalCalls}`,
    `counts:failed:${failedCalls}`,
    `counts:retries:${retryCount}`,
    ...(input.correction ? [`correction:${taskId}`] : []),
    ...reasons.map((reason) => `reason:${reason}`),
    ...(input.sourceEventIds ?? []).map((id) => safeCode(id, 160)).filter(Boolean),
  ])].slice(0, 32);

  const scope: CognitiveScope & { visibility: 'chat'; chatId: number } = {
    visibility: 'chat',
    chatId: input.chatId,
  };
  const shortTask = safeCode(taskId, 24);
  const candidate: ActionCircuit = input.correction
    ? {
        schema: 'action_circuit.v1',
        name: `avoid-correction-${shortTask}`.slice(0, 120),
        scope,
        trigger: 'a host-observed user correction is attached to a finished task',
        preconditions: ['the correction belongs to the same chat scope'],
        steps: [
          {
            action: 'avoid_corrected_pattern',
            purpose: 'do not repeat the host-observed corrected behavior',
            preconditions: ['correction evidence is current'],
          },
        ],
        acceptanceChecks: ['correction evidence resolved', 'host receipt exists', 'no duplicate delivery'],
        sourceEventIds,
        expiresAt,
      }
    : {
        schema: 'action_circuit.v1',
        name: `verified-task-${shortTask}`.slice(0, 120),
        scope,
        trigger: 'a task finishes with host-verified evidence and no failed calls',
        preconditions: ['task scope matches the current chat', 'no failed tool calls'],
        steps: [
          {
            action: 'execute_verified_task',
            purpose: 'complete a host-verified task and confirm delivery',
            preconditions: ['host receipt exists', 'no duplicate delivery'],
          },
        ],
        acceptanceChecks: ['host receipt exists', 'no duplicate delivery'],
        sourceEventIds,
        expiresAt,
      };

  const recorded = recordActionCircuitProposal(candidate, {
    correlationId: `behavior:${safeCode(taskId, 160)}`,
    causationId: `task:${taskId}`,
  });
  if (!recorded) return { status: 'skipped', reason: 'proposal_write_failed' };
  return { status: 'proposed', circuitId: recorded.eventId, inserted: recorded.inserted };
}

export interface BehaviorTaskSummary {
  taskId: string;
  chatId: number;
  assessment: BehaviorAssessment;
  reasons: string[];
  totalCalls: number;
  failedCalls: number;
  retryCount: number;
}

/** Small adapter used by the CodeAct executor at terminal settlement. */
export function collectBehaviorProposalFromTaskSummary(summary: BehaviorTaskSummary): CollectBehaviorResult {
  const correction = summary.assessment === 'failed'
    && summary.reasons.some((reason) => /correction|corrected|host_echo:corrected/i.test(reason));
  return collectBehaviorProposalFromTask({
    taskId: summary.taskId,
    chatId: summary.chatId,
    assessment: summary.assessment,
    reasons: summary.reasons,
    totalCalls: summary.totalCalls,
    failedCalls: summary.failedCalls,
    retryCount: summary.retryCount,
    correction,
  });
}
