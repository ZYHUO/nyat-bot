// Held-out replay runner (AGI capability 2).
//
// A published behavior circuit must be replayable against fixtures that are
// independent from the task that proposed it. This module is deliberately pure
// and deterministic: it never sends, never reads user text, and never touches
// the live event log. The host evaluator feeds its summary into
// recordActionCircuitEvaluation().

import { summarizeCircuitReplay } from './action-circuits.js';
import type { ActionCircuit } from './action-circuits.js';

export interface HeldOutReplayFixture {
  /** Stable fixture id. Held-out fixtures never carry user content. */
  id: string;
  /** Circuit step action this fixture exercises. */
  action: string;
  /** Optional chat scope; a mismatching fixture is skipped, not counted. */
  chatId?: number;
  succeeded: boolean;
  /** True when the action reported success but the host observed no effect. */
  falseSuccess?: boolean;
  failureMode?: string;
}

export interface HeldOutReplayInput {
  circuit: ActionCircuit;
  /**
   * Independent behavioral fixtures supplied by the host. Omitting them runs
   * only the built-in structural self-checks, which are NOT behavioral evidence.
   */
  fixtures?: readonly HeldOutReplayFixture[];
  now?: number;
}

export type HeldOutReplayEvidenceKind = 'structural' | 'behavioral';

export interface HeldOutReplayResult {
  replaySamples: number;
  replaySuccesses: number;
  falseSuccesses: number;
  successRate: number;
  failureModes: string[];
  /** True when the circuit itself is expired at `now`. */
  expired: boolean;
  /**
   * True only when the caller supplied independent behavioral fixtures. The
   * built-in structural checks derive from the candidate itself and therefore
   * cannot prove that false successes are zero.
   */
  behavioralEvidence: boolean;
  evidenceKind: HeldOutReplayEvidenceKind;
  /** Fixtures ignored because they were out of scope or not in the circuit. */
  skipped: number;
}

/** Actions that have a known deterministic held-out structural check. */
const KNOWN_ACTIONS: ReadonlySet<string> = new Set([
  'execute_verified_task',
  'avoid_corrected_pattern',
]);

function validScope(circuit: ActionCircuit): boolean {
  return circuit.scope.visibility === 'chat'
    && Number.isSafeInteger(circuit.scope.chatId)
    && circuit.scope.chatId !== 0;
}

function nowSec(): number {
  return Math.floor(Date.now() / 1000);
}

/**
 * Fixed held-out fixtures derived from the circuit shape. They check that the
 * candidate is well-formed (valid scope, has steps, declares acceptance checks)
 * without reusing any of the task's own evidence.
 */
export function buildHeldOutReplayFixtures(circuit: ActionCircuit): HeldOutReplayFixture[] {
  const actions = [...new Set(circuit.steps
    .map((step) => step.action.trim())
    .filter(Boolean))].slice(0, 8);
  const out: HeldOutReplayFixture[] = [];
  const scopeOk = validScope(circuit);
  for (const action of actions) {
    if (!KNOWN_ACTIONS.has(action)) continue;
    out.push({
      id: `heldout:${action}:scope`,
      action,
      chatId: circuit.scope.chatId,
      succeeded: scopeOk,
      ...(scopeOk ? {} : { failureMode: 'invalid_scope' }),
    });
    out.push({
      id: `heldout:${action}:steps`,
      action,
      chatId: circuit.scope.chatId,
      succeeded: circuit.steps.length >= 1,
      ...(circuit.steps.length >= 1 ? {} : { failureMode: 'missing_steps' }),
    });
    out.push({
      id: `heldout:${action}:acceptance`,
      action,
      chatId: circuit.scope.chatId,
      succeeded: circuit.acceptanceChecks.length >= 1,
      ...(circuit.acceptanceChecks.length >= 1 ? {} : { failureMode: 'missing_acceptance' }),
    });
  }
  return out;
}

function cleanFailureMode(value: string): string {
  return value.trim().replace(/[^A-Za-z0-9._:-]+/g, '_').slice(0, 200);
}

/** Run a bounded, deterministic replay. No side effects, no live I/O. */
export function runHeldOutReplay(input: HeldOutReplayInput): HeldOutReplayResult {
  const now = Number.isSafeInteger(input.now) && (input.now ?? 0) > 0 ? input.now! : nowSec();
  if (input.circuit.expiresAt !== undefined && input.circuit.expiresAt <= now) {
    return {
      replaySamples: 0,
      replaySuccesses: 0,
      falseSuccesses: 0,
      successRate: 0,
      failureModes: ['expired'],
      expired: true,
      behavioralEvidence: false,
      evidenceKind: 'structural',
      skipped: 0,
    };
  }

  const hasSuppliedFixtures = input.fixtures !== undefined;
  const fixtures = input.fixtures ?? buildHeldOutReplayFixtures(input.circuit);
  const actions = new Set(input.circuit.steps.map((step) => step.action.trim()).filter(Boolean));
  const eligible = fixtures
    .filter((fixture) => typeof fixture.id === 'string' && fixture.id.trim().length > 0)
    .filter((fixture) => typeof fixture.action === 'string' && actions.has(fixture.action.trim()))
    .filter((fixture) => fixture.chatId === undefined || fixture.chatId === input.circuit.scope.chatId)
    .slice()
    .sort((a, b) => a.id.localeCompare(b.id))
    .slice(0, 1000);

  const summary = summarizeCircuitReplay(eligible.map((fixture) => ({
    succeeded: fixture.succeeded === true,
    ...(fixture.falseSuccess === true ? { falseSuccess: true } : {}),
  })));

  const failureModes = [...new Set(eligible
    .filter((fixture) => fixture.succeeded !== true || fixture.falseSuccess === true)
    .map((fixture) => cleanFailureMode(
      fixture.failureMode ?? (fixture.falseSuccess === true ? 'false_success' : 'replay_failed'),
    ))
    .filter(Boolean))].slice(0, 8);

  return {
    ...summary,
    failureModes,
    expired: false,
    behavioralEvidence: hasSuppliedFixtures,
    evidenceKind: hasSuppliedFixtures ? 'behavioral' : 'structural',
    skipped: Math.max(0, fixtures.length - eligible.length),
  };
}
