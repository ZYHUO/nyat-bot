import { describe, expect, it } from 'vitest';
import type { ActionCircuit } from '../../../src/agent/action-circuits.js';
import {
  buildHeldOutReplayFixtures,
  runHeldOutReplay,
  type HeldOutReplayFixture,
} from '../../../src/agent/held-out-replay-runner.js';

const scope = { visibility: 'chat' as const, chatId: -100 };

function circuit(overrides: Partial<ActionCircuit> = {}): ActionCircuit {
  return {
    schema: 'action_circuit.v1',
    name: 'verified-task-t1',
    scope,
    trigger: 'a task finishes with host-verified evidence and no failed calls',
    preconditions: ['task scope matches the current chat'],
    steps: [
      {
        action: 'execute_verified_task',
        purpose: 'complete a host-verified task and confirm delivery',
        preconditions: ['host receipt exists'],
      },
    ],
    acceptanceChecks: ['host receipt exists', 'no duplicate delivery'],
    sourceEventIds: ['task:t1', 'evidence:verified'],
    ...overrides,
  };
}

describe('held-out replay runner', () => {
  it('produces deterministic structural fixtures for a known action', () => {
    const candidate = circuit();
    const fixtures = buildHeldOutReplayFixtures(candidate);
    expect(fixtures).toHaveLength(3);
    expect(fixtures.every((fixture) => fixture.action === 'execute_verified_task')).toBe(true);

    const result = runHeldOutReplay({ circuit: candidate, now: 1_700_000_000 });
    expect(result.expired).toBe(false);
    expect(result.replaySamples).toBe(3);
    expect(result.replaySuccesses).toBe(3);
    expect(result.falseSuccesses).toBe(0);
    expect(result.successRate).toBe(1);
    expect(result.failureModes).toEqual([]);
    // The default fixtures only check candidate shape; they are not behavioral evidence.
    expect(result.behavioralEvidence).toBe(false);
    expect(result.evidenceKind).toBe('structural');
  });

  it('marks host-supplied fixtures as behavioral evidence', () => {
    const fixtures: HeldOutReplayFixture[] = [
      { id: 'f1', action: 'execute_verified_task', succeeded: true },
      { id: 'f2', action: 'execute_verified_task', succeeded: true },
      { id: 'f3', action: 'execute_verified_task', succeeded: true },
    ];
    const result = runHeldOutReplay({ circuit: circuit(), fixtures, now: 1_700_000_000 });
    expect(result.behavioralEvidence).toBe(true);
    expect(result.evidenceKind).toBe('behavioral');
  });

  it('reports an expired circuit without running any sample', () => {
    const candidate = circuit({ expiresAt: 1_700_000_000 });
    const result = runHeldOutReplay({ circuit: candidate, now: 1_700_000_000 });
    expect(result.expired).toBe(true);
    expect(result.replaySamples).toBe(0);
    expect(result.failureModes).toContain('expired');
    expect(result.behavioralEvidence).toBe(false);
    expect(result.evidenceKind).toBe('structural');
  });

  it('counts false successes and failure modes from supplied held-out fixtures', () => {
    const fixtures: HeldOutReplayFixture[] = [
      { id: 'f1', action: 'execute_verified_task', succeeded: true },
      { id: 'f2', action: 'execute_verified_task', succeeded: true, falseSuccess: true, failureMode: 'claimed_without_delivery' },
      { id: 'f3', action: 'execute_verified_task', succeeded: false },
    ];
    const result = runHeldOutReplay({ circuit: circuit(), fixtures, now: 1_700_000_000 });
    expect(result.behavioralEvidence).toBe(true);
    expect(result.evidenceKind).toBe('behavioral');
    expect(result.replaySamples).toBe(3);
    expect(result.replaySuccesses).toBe(2);
    expect(result.falseSuccesses).toBe(1);
    expect(result.successRate).toBe(0.6667);
    expect(result.failureModes).toEqual(['claimed_without_delivery', 'replay_failed']);
  });

  it('skips out-of-scope fixtures and fixtures for actions the circuit does not own', () => {
    const fixtures: HeldOutReplayFixture[] = [
      { id: 'ok', action: 'execute_verified_task', succeeded: true },
      { id: 'other-chat', action: 'execute_verified_task', chatId: -200, succeeded: true },
      { id: 'other-action', action: 'answer', succeeded: true },
    ];
    const result = runHeldOutReplay({ circuit: circuit(), fixtures, now: 1_700_000_000 });
    expect(result.replaySamples).toBe(1);
    expect(result.skipped).toBe(2);
  });

  it('is order-independent and yields zero samples for an unknown action', () => {
    const fixtures: HeldOutReplayFixture[] = [
      { id: 'b', action: 'execute_verified_task', succeeded: true },
      { id: 'a', action: 'execute_verified_task', succeeded: false, failureMode: 'tool_failed' },
      { id: 'c', action: 'execute_verified_task', succeeded: true },
    ];
    const forward = runHeldOutReplay({ circuit: circuit(), fixtures, now: 1_700_000_000 });
    const reversed = runHeldOutReplay({ circuit: circuit(), fixtures: [...fixtures].reverse(), now: 1_700_000_000 });
    expect(forward).toEqual(reversed);

    const unknown = circuit({
      steps: [{ action: 'send_money', purpose: 'not a known safe action', preconditions: [] }],
    });
    const result = runHeldOutReplay({ circuit: unknown, now: 1_700_000_000 });
    expect(result.replaySamples).toBe(0);
  });
});
