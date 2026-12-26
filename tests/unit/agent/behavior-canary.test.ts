import { describe, expect, it } from 'vitest';
import { evaluateBehaviorCanary, type BehaviorCanaryMetrics } from '../../../src/agent/behavior-canary.js';

function metrics(overrides: Partial<BehaviorCanaryMetrics> = {}): BehaviorCanaryMetrics {
  return {
    attempts: 20,
    successes: 18,
    failures: 2,
    falseSuccesses: 0,
    deliveryUnknowns: 0,
    ...overrides,
  };
}

describe('behavior canary', () => {
  it('observes instead of passing when the canary window has too few samples', () => {
    const result = evaluateBehaviorCanary({
      baseline: metrics({ attempts: 0, successes: 0, failures: 0 }),
      canary: metrics({ attempts: 2, successes: 2, failures: 0 }),
    });
    expect(result.decision).toBe('observe');
    expect(result.reason).toBe('insufficient_canary_samples');
  });

  it('passes when the canary is at least as healthy as the baseline', () => {
    const result = evaluateBehaviorCanary({ baseline: metrics(), canary: metrics() });
    expect(result.decision).toBe('pass');
    expect(result.reason).toBe('canary_healthy');
    expect(result.deltas).toEqual({ successRate: 0, failureRate: 0, deliveryUnknownRate: 0 });
  });

  it('rolls back on any false success', () => {
    const result = evaluateBehaviorCanary({
      baseline: metrics(),
      canary: metrics({ falseSuccesses: 1 }),
    });
    expect(result.decision).toBe('rollback');
    expect(result.reason).toBe('false_success_regression');
  });

  it('rolls back when the failure rate regresses beyond the allowed delta', () => {
    const result = evaluateBehaviorCanary({
      baseline: metrics({ attempts: 20, successes: 18, failures: 2 }),
      canary: metrics({ attempts: 20, successes: 15, failures: 5 }),
    });
    expect(result.decision).toBe('rollback');
    expect(result.reason).toBe('failure_rate_regression');
  });

  it('rolls back when delivery unknown rate exceeds its ceiling', () => {
    const result = evaluateBehaviorCanary({
      baseline: metrics(),
      canary: metrics({ attempts: 20, successes: 18, failures: 2, deliveryUnknowns: 6 }),
    });
    expect(result.decision).toBe('rollback');
    expect(result.reason).toBe('delivery_unknown_regression');
  });

  it('rolls back when the success rate drops beyond the allowed drop', () => {
    const result = evaluateBehaviorCanary({
      baseline: metrics({ attempts: 20, successes: 20, failures: 0 }),
      canary: metrics({ attempts: 20, successes: 17, failures: 2 }),
      thresholds: { maxFailureRateDelta: 1, maxDeliveryUnknownRate: 1 },
    });
    expect(result.decision).toBe('rollback');
    expect(result.reason).toBe('success_rate_regression');
  });

  it('normalizes invalid counters instead of trusting them', () => {
    const result = evaluateBehaviorCanary({
      baseline: metrics({ attempts: -5, successes: -1, failures: 99 }),
      canary: metrics({ attempts: 10, successes: 99, failures: 0, deliveryUnknowns: -4 }),
    });
    expect(result.baseline.attempts).toBe(0);
    expect(result.baseline.failures).toBe(0);
    expect(result.canary.successes).toBe(10);
    expect(result.canary.successRate).toBe(1);
    expect(result.decision).toBe('pass');
  });
});
