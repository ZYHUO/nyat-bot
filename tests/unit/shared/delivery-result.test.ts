import { describe, expect, it } from 'vitest';
import { DeliveryError, deliveryErrorRouteStatus, deliveryFailureStatus, isUnknownDelivery } from '../../../src/shared/delivery-result.js';

const base = {
  intentId: 'intent-1', revision: 1, chatId: -100123, plannedPartCount: 2,
};

describe('delivery failure classification', () => {
  it('keeps a failed delivery without acknowledged parts definitively unsent', () => {
    const error = new DeliveryError({ ...base, status: 'failed', parts: [], reason: 'rejected' });
    expect(deliveryFailureStatus(error, true)).toBe('failed');
    expect(isUnknownDelivery(error)).toBe(false);
  });

  it('treats acknowledged partial delivery as uncertain', () => {
    const error = new DeliveryError({
      ...base, status: 'failed', reason: 'later_shard_failed',
      parts: [{ messageId: 42, text: 'confirmed', partIndex: 0 }],
    });
    expect(deliveryFailureStatus(error, true)).toBe('unknown');
    expect(isUnknownDelivery(error)).toBe(true);
    expect(error.delivery).toBe('unknown');
  });

  it('routes partial explicit failures as unknown so later sends stop', () => {
    const error = new DeliveryError({
      ...base, status: 'failed', reason: 'later_shard_failed',
      parts: [{ messageId: 42, text: 'confirmed', partIndex: 0 }],
    });
    expect(deliveryErrorRouteStatus(error)).toBe('unknown');
  });

  it('preserves suppressed and definitive failure route statuses', () => {
    expect(deliveryErrorRouteStatus(new DeliveryError({ ...base, status: 'suppressed', parts: [] }))).toBe('suppressed');
    expect(deliveryErrorRouteStatus(new DeliveryError({ ...base, status: 'failed', parts: [] }))).toBe('failed');
    expect(deliveryErrorRouteStatus(new DeliveryError({ ...base, status: 'sent', parts: [] }))).toBe('failed');
  });
});
