// Behavior canary evaluation (AGI capability 2).
//
// Pure metric comparison. A candidate behavior is only allowed to stay
// published while its canary does not regress against the recorded baseline.
// Counters only: no message text, no tool output.

export interface BehaviorCanaryMetrics {
  attempts: number;
  successes: number;
  failures: number;
  falseSuccesses: number;
  deliveryUnknowns: number;
  blocked?: number;
}

export interface BehaviorCanaryThresholds {
  /** Below this many canary attempts the decision is `observe`, never `pass`. */
  minSamples?: number;
  /** Allowed increase in failure rate over baseline. */
  maxFailureRateDelta?: number;
  /** Allowed drop in success rate under baseline. */
  maxSuccessRateDrop?: number;
  /** Absolute false-success ceiling; 0 means any false success rolls back. */
  maxFalseSuccesses?: number;
  /** Absolute delivery-unknown rate ceiling. */
  maxDeliveryUnknownRate?: number;
}

export interface NormalizedCanaryMetrics {
  attempts: number;
  successes: number;
  failures: number;
  falseSuccesses: number;
  deliveryUnknowns: number;
  blocked: number;
  successRate: number;
  failureRate: number;
  deliveryUnknownRate: number;
}

export type BehaviorCanaryDecision = 'pass' | 'observe' | 'rollback';

export interface BehaviorCanaryResult {
  decision: BehaviorCanaryDecision;
  reason: string;
  baseline: NormalizedCanaryMetrics;
  canary: NormalizedCanaryMetrics;
  deltas: {
    successRate: number;
    failureRate: number;
    deliveryUnknownRate: number;
  };
}

const DEFAULT_THRESHOLDS: Required<BehaviorCanaryThresholds> = {
  minSamples: 5,
  maxFailureRateDelta: 0.05,
  maxSuccessRateDrop: 0.1,
  maxFalseSuccesses: 0,
  maxDeliveryUnknownRate: 0.25,
};

function count(value: number | undefined): number {
  return typeof value === 'number' && Number.isFinite(value) && value > 0 ? Math.min(1_000_000, Math.trunc(value)) : 0;
}

function rate(numerator: number, denominator: number): number {
  return denominator > 0 ? Number((numerator / denominator).toFixed(4)) : 0;
}

function normalize(metrics: BehaviorCanaryMetrics): NormalizedCanaryMetrics {
  const attempts = count(metrics.attempts);
  const successes = Math.min(attempts, count(metrics.successes));
  const failures = Math.min(attempts, count(metrics.failures));
  const falseSuccesses = count(metrics.falseSuccesses);
  const deliveryUnknowns = count(metrics.deliveryUnknowns);
  const blocked = count(metrics.blocked);
  return {
    attempts,
    successes,
    failures,
    falseSuccesses,
    deliveryUnknowns,
    blocked,
    successRate: rate(successes, attempts),
    failureRate: rate(failures, attempts),
    deliveryUnknownRate: rate(deliveryUnknowns, attempts),
  };
}

function threshold(value: number | undefined, fallback: number): number {
  return typeof value === 'number' && Number.isFinite(value) && value >= 0 ? value : fallback;
}

function exceeds(value: number, limit: number): boolean {
  return value > limit + 1e-9;
}

/** Compare a canary window against its baseline. Pure and deterministic. */
export function evaluateBehaviorCanary(input: {
  baseline: BehaviorCanaryMetrics;
  canary: BehaviorCanaryMetrics;
  thresholds?: BehaviorCanaryThresholds;
}): BehaviorCanaryResult {
  const baseline = normalize(input.baseline);
  const canary = normalize(input.canary);
  const limits = {
    minSamples: Math.trunc(threshold(input.thresholds?.minSamples, DEFAULT_THRESHOLDS.minSamples)),
    maxFailureRateDelta: threshold(input.thresholds?.maxFailureRateDelta, DEFAULT_THRESHOLDS.maxFailureRateDelta),
    maxSuccessRateDrop: threshold(input.thresholds?.maxSuccessRateDrop, DEFAULT_THRESHOLDS.maxSuccessRateDrop),
    maxFalseSuccesses: Math.trunc(threshold(input.thresholds?.maxFalseSuccesses, DEFAULT_THRESHOLDS.maxFalseSuccesses)),
    maxDeliveryUnknownRate: threshold(input.thresholds?.maxDeliveryUnknownRate, DEFAULT_THRESHOLDS.maxDeliveryUnknownRate),
  };
  const deltas = {
    successRate: Number((canary.successRate - baseline.successRate).toFixed(4)),
    failureRate: Number((canary.failureRate - baseline.failureRate).toFixed(4)),
    deliveryUnknownRate: Number((canary.deliveryUnknownRate - baseline.deliveryUnknownRate).toFixed(4)),
  };

  if (canary.attempts < limits.minSamples) {
    return { decision: 'observe', reason: 'insufficient_canary_samples', baseline, canary, deltas };
  }
  if (canary.falseSuccesses > limits.maxFalseSuccesses) {
    return { decision: 'rollback', reason: 'false_success_regression', baseline, canary, deltas };
  }
  if (exceeds(canary.deliveryUnknownRate, limits.maxDeliveryUnknownRate)) {
    return { decision: 'rollback', reason: 'delivery_unknown_regression', baseline, canary, deltas };
  }
  if (exceeds(deltas.failureRate, limits.maxFailureRateDelta)) {
    return { decision: 'rollback', reason: 'failure_rate_regression', baseline, canary, deltas };
  }
  if (exceeds(-deltas.successRate, limits.maxSuccessRateDrop)) {
    return { decision: 'rollback', reason: 'success_rate_regression', baseline, canary, deltas };
  }
  return { decision: 'pass', reason: 'canary_healthy', baseline, canary, deltas };
}
