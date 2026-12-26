import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { RecordMetaDispatchObservationInput } from '../../../src/agent/agency-meta-observation.js';

const record = vi.hoisted(() => vi.fn());
vi.mock('../../../src/agent/agency-meta-observation.js', () => ({
  recordMetaDispatchObservation: record,
}));
vi.mock('../../../src/shared/logger.js', () => ({
  logger: { debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn() },
}));

import {
  AGENCY_SHADOW_BATCH_SIZE,
  AGENCY_SHADOW_QUEUE_LIMIT,
  drainAgencyShadowOutbox,
  enqueueAgencyShadowObservation,
  isAgencyShadowSample,
} from '../../../src/agent/agency-shadow-outbox.js';

function sampledInput(index: number): RecordMetaDispatchObservationInput {
  for (let id = index; ; id += 1) {
    const input = { chatId: -100, layer: 'L1' as const, quoteMessageIds: [id] };
    if (isAgencyShadowSample(input)) return input;
  }
}

beforeEach(() => {
  vi.useFakeTimers({ toFake: ['setImmediate'] });
  record.mockReset().mockResolvedValue({ ok: true });
});

afterEach(async () => {
  for (let batch = 0; batch < AGENCY_SHADOW_QUEUE_LIMIT / AGENCY_SHADOW_BATCH_SIZE; batch += 1) {
    await drainAgencyShadowOutbox();
  }
  vi.clearAllTimers();
  vi.useRealTimers();
});

describe('Agency shadow outbox', () => {
  it('samples deterministically at one sixteenth of unique observations', () => {
    const sampled = Array.from({ length: 320 }, (_, index) =>
      isAgencyShadowSample({ chatId: -100, layer: 'L1', quoteMessageIds: [index + 1] }));
    const count = sampled.filter(Boolean).length;
    expect(count).toBeGreaterThanOrEqual(8);
    expect(count).toBeLessThanOrEqual(32);
    expect(isAgencyShadowSample({ chatId: -100, layer: 'L1', quoteMessageIds: [1] }))
      .toBe(isAgencyShadowSample({ chatId: -100, layer: 'L1', quoteMessageIds: [1] }));
  });

  it('does no persistence before the deferred worker runs, then drains the sample', async () => {
    const input = sampledInput(1);
    expect(enqueueAgencyShadowObservation(input)).toBe(true);
    expect(record).not.toHaveBeenCalled();

    await vi.runAllTimersAsync();

    expect(record).toHaveBeenCalledExactlyOnceWith(input);
  });

  it('deduplicates queued observations for the same trigger', async () => {
    const input = sampledInput(1);
    expect(enqueueAgencyShadowObservation(input)).toBe(true);
    expect(enqueueAgencyShadowObservation({ ...input })).toBe(false);
    await drainAgencyShadowOutbox();
    expect(record).toHaveBeenCalledTimes(1);
  });

  it('bounds the queue and drains only one batch per turn', async () => {
    const inputs = Array.from({ length: AGENCY_SHADOW_QUEUE_LIMIT + 1 }, (_, index) => sampledInput(index * 100));
    const accepted = inputs.map(input => enqueueAgencyShadowObservation(input));
    expect(accepted.filter(Boolean)).toHaveLength(AGENCY_SHADOW_QUEUE_LIMIT);

    expect(await drainAgencyShadowOutbox()).toEqual({ processed: AGENCY_SHADOW_BATCH_SIZE, failed: 0 });
    expect(record).toHaveBeenCalledTimes(AGENCY_SHADOW_BATCH_SIZE);
    for (;;) {
      const result = await drainAgencyShadowOutbox();
      if (result.processed === 0) break;
    }
    expect(record).toHaveBeenCalledTimes(AGENCY_SHADOW_QUEUE_LIMIT);
  });

  it('isolates a failed observation from the rest of the batch', async () => {
    const first = sampledInput(1);
    const second = sampledInput(101);
    enqueueAgencyShadowObservation(first);
    enqueueAgencyShadowObservation(second);
    record.mockRejectedValueOnce(new Error('sqlite unavailable'));

    expect(await drainAgencyShadowOutbox()).toEqual({ processed: 2, failed: 1 });
    expect(record).toHaveBeenCalledTimes(2);
  });
});
