import { createHash } from 'node:crypto';
import { incrCounter } from '../metrics/registry.js';
import { logger } from '../shared/logger.js';
import {
  recordMetaDispatchObservation,
  type RecordMetaDispatchObservationInput,
} from './agency-meta-observation.js';

export const AGENCY_SHADOW_SAMPLE_RATE = 16;
export const AGENCY_SHADOW_QUEUE_LIMIT = 64;
export const AGENCY_SHADOW_BATCH_SIZE = 8;

const queue: RecordMetaDispatchObservationInput[] = [];
const queuedKeys = new Set<string>();
let scheduled = false;

function observationKey(input: RecordMetaDispatchObservationInput): string {
  const anchor = input.quoteMessageIds[0] ?? input.taskId ?? input.cognitiveAnchorEventId ?? 'attention';
  return `${input.chatId}:${input.layer}:${input.decision ?? 'proposed'}:${anchor}`;
}

export function isAgencyShadowSample(input: RecordMetaDispatchObservationInput): boolean {
  const digest = createHash('sha256').update(observationKey(input)).digest().readUInt32BE(0);
  return digest % AGENCY_SHADOW_SAMPLE_RATE === 0;
}

function schedule(): void {
  if (scheduled) return;
  scheduled = true;
  setImmediate(() => {
    void drainAgencyShadowOutbox();
  });
}

export function enqueueAgencyShadowObservation(input: RecordMetaDispatchObservationInput): boolean {
  if (!isAgencyShadowSample(input)) {
    incrCounter('agency_shadow_outbox_total', { event: 'sampled_out' }, 1);
    return false;
  }
  const key = observationKey(input);
  if (queuedKeys.has(key)) {
    incrCounter('agency_shadow_outbox_total', { event: 'duplicate' }, 1);
    return false;
  }
  if (queue.length >= AGENCY_SHADOW_QUEUE_LIMIT) {
    incrCounter('agency_shadow_outbox_total', { event: 'dropped' }, 1);
    logger.debug({ chatId: input.chatId, layer: input.layer }, 'Agency shadow queue full; observation dropped');
    return false;
  }
  queue.push(input);
  queuedKeys.add(key);
  incrCounter('agency_shadow_outbox_total', { event: 'queued' }, 1);
  schedule();
  return true;
}

export async function drainAgencyShadowOutbox(): Promise<{ processed: number; failed: number }> {
  scheduled = false;
  let processed = 0;
  let failed = 0;
  while (processed < AGENCY_SHADOW_BATCH_SIZE && queue.length > 0) {
    const input = queue.shift()!;
    queuedKeys.delete(observationKey(input));
    processed += 1;
    try {
      const result = await recordMetaDispatchObservation(input);
      incrCounter('agency_shadow_outbox_total', { event: result.ok ? 'persisted' : 'rejected' }, 1);
    } catch (err) {
      failed += 1;
      incrCounter('agency_shadow_outbox_total', { event: 'failed' }, 1);
      logger.debug({ err, chatId: input.chatId, layer: input.layer }, 'Agency shadow observation failed (non-critical)');
    }
  }
  incrCounter('agency_shadow_outbox_batch_total', {}, 1);
  if (queue.length > 0) schedule();
  return { processed, failed };
}
