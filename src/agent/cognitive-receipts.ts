// Unified cognitive receipts (AGI capability 1).
//
// One root correlation ties an inbound message, Meta/CodeAct dispatch, delivery
// and silence into one idempotent causal stream. Receipts are bounded metadata:
// no user text, model reasoning or raw tool output is persisted. Every write is
// default-off behind COGNITIVE_RECEIPTS_ENABLED and fail-soft when the event
// ledger is unavailable.

import { z } from 'zod';
import { appendCognitiveEvent, listCognitiveEvents } from './cognitive-events.js';
import type { CognitiveEvent } from './cognitive-events.js';
import {
  buildRootCorrelationKey,
  isRootCorrelationKey,
  parseRootCorrelationKey,
} from './cognitive-correlation.js';
import type { CognitiveScope } from '../shared/cognitive-scope.js';
import { env } from '../env.js';

export const actionReceiptStageSchema = z.enum([
  'proposed',
  'dispatched',
  'acked',
  'blocked',
  'failed',
  'unknown',
  'skipped',
]);
export type ActionReceiptStage = z.infer<typeof actionReceiptStageSchema>;

const TERMINAL_ACTION_STAGES: ReadonlySet<ActionReceiptStage> = new Set([
  'acked',
  'blocked',
  'failed',
  'unknown',
  'skipped',
]);

export function isTerminalActionStage(stage: ActionReceiptStage): boolean {
  return TERMINAL_ACTION_STAGES.has(stage);
}

export const actionReceiptKindSchema = z.enum([
  'meta_dispatch',
  'codeact_task',
  'reply',
  'social_act',
  'tool',
]);
export type ActionReceiptKind = z.infer<typeof actionReceiptKindSchema>;

export const actionReceiptSchema = z.object({
  schema: z.literal('action_receipt.v1'),
  rootKey: z.string().trim().min(1).max(240),
  actionId: z.string().trim().min(1).max(160),
  kind: actionReceiptKindSchema,
  stage: actionReceiptStageSchema,
  terminal: z.boolean(),
  reason: z.string().trim().max(240).optional(),
  taskId: z.string().trim().min(1).max(160).optional(),
  messageId: z.number().int().positive().optional(),
  occurredAt: z.number().int().positive(),
}).strict();
export type ActionReceipt = z.infer<typeof actionReceiptSchema>;

export const deliveryReceiptSchema = z.object({
  schema: z.literal('delivery_receipt.v1'),
  rootKey: z.string().trim().min(1).max(240),
  actionId: z.string().trim().min(1).max(160),
  chatId: z.number().int().refine((value) => value !== 0),
  surface: z.enum(['dm', 'group']),
  status: z.enum(['delivered', 'partial', 'unknown']),
  plannedParts: z.number().int().min(0).max(64),
  deliveredParts: z.number().int().min(0).max(64),
  messageIds: z.array(z.number().int().positive()).max(64),
  taskId: z.string().trim().min(1).max(160).optional(),
  occurredAt: z.number().int().positive(),
}).strict();
export type DeliveryReceipt = z.infer<typeof deliveryReceiptSchema>;

export const silenceReceiptSchema = z.object({
  schema: z.literal('silence_receipt.v1'),
  rootKey: z.string().trim().min(1).max(240),
  chatId: z.number().int().refine((value) => value !== 0),
  stage: z.enum(['meta_decision', 'send_guard', 'social_act', 'timing_gate', 'budget']),
  reason: z.string().trim().min(1).max(240),
  messageId: z.number().int().positive().optional(),
  taskId: z.string().trim().min(1).max(160).optional(),
  occurredAt: z.number().int().positive(),
}).strict();
export type SilenceReceipt = z.infer<typeof silenceReceiptSchema>;

export interface ReceiptWriteResult<T> {
  inserted: boolean;
  eventId: string;
  receipt: T;
  /** True when an earlier terminal receipt already owned this action. */
  terminalAlready?: boolean;
}

function nowSec(): number {
  return Math.floor(Date.now() / 1000);
}

function positiveSec(value: number | undefined): number {
  return value !== undefined && Number.isSafeInteger(value) && value > 0 ? value : nowSec();
}

/** Graylist gate. Default OFF; empty chat list means all chats once enabled. */
export function cognitiveReceiptsEnabledFor(chatId: number): boolean {
  try {
    if (!env().COGNITIVE_RECEIPTS_ENABLED) return false;
    const allowed = env().COGNITIVE_RECEIPTS_CHAT_IDS;
    return allowed.length === 0 || allowed.includes(chatId);
  } catch {
    return false;
  }
}

function scopeAllows(scope: CognitiveScope & { visibility: 'chat'; chatId: number }): boolean {
  return cognitiveReceiptsEnabledFor(scope.chatId);
}

function consistentRoot(rootKey: string, chatId: number): boolean {
  const parsed = parseRootCorrelationKey(rootKey);
  if (!parsed) return false;
  return parsed.kind !== 'message' && parsed.kind !== 'chat' ? true : parsed.chatId === chatId;
}

function resolveRootKey(input: { rootKey?: string; scope: CognitiveScope & { visibility: 'chat'; chatId: number }; messageId?: number }): string | null {
  if (input.rootKey !== undefined) {
    const trimmed = input.rootKey.trim();
    return isRootCorrelationKey(trimmed) && consistentRoot(trimmed, input.scope.chatId) ? trimmed : null;
  }
  return buildRootCorrelationKey({
    chatId: input.scope.chatId,
    ...(input.messageId !== undefined ? { messageId: input.messageId } : {}),
    ...(input.scope.taskId ? { taskId: input.scope.taskId } : {}),
  });
}

function parseActionReceipt(event: CognitiveEvent): ActionReceipt | null {
  if (event.type !== 'action_receipt') return null;
  const parsed = actionReceiptSchema.safeParse(event.fact['value']);
  return parsed.success ? parsed.data : null;
}

function parseDeliveryReceipt(event: CognitiveEvent): DeliveryReceipt | null {
  if (event.type !== 'delivery_receipt') return null;
  const parsed = deliveryReceiptSchema.safeParse(event.fact['value']);
  return parsed.success ? parsed.data : null;
}

function parseSilenceReceipt(event: CognitiveEvent): SilenceReceipt | null {
  if (event.type !== 'silence_receipt') return null;
  const parsed = silenceReceiptSchema.safeParse(event.fact['value']);
  return parsed.success ? parsed.data : null;
}

/** Read every action receipt for one root, oldest first. */
export function listActionReceipts(rootKey: string, actionId?: string): Array<{ eventId: string; receipt: ActionReceipt }> {
  if (!isRootCorrelationKey(rootKey)) return [];
  return listCognitiveEvents({
    correlationId: rootKey,
    type: 'action_receipt',
    limit: 200,
  })
    .map((event) => ({ eventId: event.id, receipt: parseActionReceipt(event) }))
    .filter((item): item is { eventId: string; receipt: ActionReceipt } => item.receipt !== null)
    .filter((item) => actionId === undefined || item.receipt.actionId === actionId);
}

export function findTerminalActionReceipt(rootKey: string, actionId: string): { eventId: string; receipt: ActionReceipt } | null {
  return listActionReceipts(rootKey, actionId).find((item) => item.receipt.terminal) ?? null;
}

export function hasTerminalActionReceipt(rootKey: string, actionId: string): boolean {
  return findTerminalActionReceipt(rootKey, actionId) !== null;
}

/**
 * Record one bounded action receipt. Once a terminal receipt exists for
 * (rootKey, actionId), later writes return that terminal receipt instead of
 * overwriting history, so a duplicate dispatch cannot masquerade as a new act.
 */
export function recordActionReceipt(input: {
  rootKey?: string;
  scope: CognitiveScope & { visibility: 'chat'; chatId: number };
  actionId: string;
  kind: ActionReceiptKind;
  stage: ActionReceiptStage;
  reason?: string;
  taskId?: string;
  messageId?: number;
  occurredAt?: number;
  source?: 'host' | 'model' | 'scheduler' | 'tool';
}): ReceiptWriteResult<ActionReceipt> | null {
  if (!scopeAllows(input.scope)) return null;
  const actionId = input.actionId.trim().slice(0, 160);
  if (!actionId) return null;
  const rootKey = resolveRootKey(input);
  if (!rootKey) return null;
  const existingTerminal = findTerminalActionReceipt(rootKey, actionId);
  if (existingTerminal && !(existingTerminal.receipt.stage === input.stage && existingTerminal.receipt.terminal === isTerminalActionStage(input.stage))) {
    return {
      inserted: false,
      eventId: existingTerminal.eventId,
      receipt: existingTerminal.receipt,
      terminalAlready: true,
    };
  }
  const occurredAt = positiveSec(input.occurredAt);
  const receipt: ActionReceipt = actionReceiptSchema.parse({
    schema: 'action_receipt.v1',
    rootKey,
    actionId,
    kind: input.kind,
    stage: input.stage,
    terminal: isTerminalActionStage(input.stage),
    ...(input.reason?.trim() ? { reason: input.reason.trim().slice(0, 240) } : {}),
    ...(input.taskId?.trim() ? { taskId: input.taskId.trim().slice(0, 160) } : {}),
    ...(input.messageId !== undefined && input.messageId > 0 ? { messageId: input.messageId } : {}),
    occurredAt,
  });
  const appended = appendCognitiveEvent({
    type: 'action_receipt',
    source: input.source ?? 'host',
    scope: input.scope,
    occurredAt,
    correlationId: rootKey,
    dedupeKey: `receipt:action:${rootKey}:${actionId}:${input.stage}`.slice(0, 240),
    fact: { schema: receipt.schema, value: receipt },
  });
  if (!appended) return null;
  return { inserted: appended.inserted, eventId: appended.event.id, receipt };
}

/**
 * Best-effort dispatch dedup claim. In the normal single-writer path a
 * duplicate dispatch or crash replay sees the earlier receipt and is refused;
 * a concurrent writer that wins the `dispatched` dedupe key is also refused.
 * This is NOT an exactly-once lock: if the receipt ledger is unavailable the
 * claim fails open (`failOpen: true`) so dispatch still proceeds.
 */
export function claimActionDispatch(input: {
  rootKey?: string;
  scope: CognitiveScope & { visibility: 'chat'; chatId: number };
  actionId: string;
  kind: ActionReceiptKind;
  taskId?: string;
  messageId?: number;
  occurredAt?: number;
}): {
  allowed: boolean;
  reason?: 'terminal' | 'already_dispatched';
  existing?: ActionReceipt;
  failOpen?: boolean;
} {
  if (!scopeAllows(input.scope)) return { allowed: true };
  const rootKey = resolveRootKey(input);
  if (!rootKey) return { allowed: true };
  const actionId = input.actionId.trim().slice(0, 160);
  const existing = listActionReceipts(rootKey, actionId);
  const terminal = existing.find((item) => item.receipt.terminal);
  if (terminal) return { allowed: false, reason: 'terminal', existing: terminal.receipt };
  // A proposal is not a dispatch: observeDecision() writes `proposed` before
  // the dispatcher asks for the dedup claim. Anything past proposal means
  // another dispatcher already owns this action.
  const dispatched = existing.find((item) => item.receipt.stage !== 'proposed');
  if (dispatched) return { allowed: false, reason: 'already_dispatched', existing: dispatched.receipt };
  const write = recordActionReceipt({ ...input, stage: 'dispatched' });
  if (!write) return { allowed: true, failOpen: true };
  if (!write.inserted) {
    if (write.terminalAlready) {
      return { allowed: false, reason: 'terminal', existing: write.receipt };
    }
    // Another writer inserted the same stage between our read and write.
    // Re-read to distinguish a terminal outcome from a concurrent claim.
    const after = listActionReceipts(rootKey, actionId);
    const terminalAfter = after.find((item) => item.receipt.terminal);
    if (terminalAfter) return { allowed: false, reason: 'terminal', existing: terminalAfter.receipt };
    const dispatchedAfter = after.find((item) => item.receipt.stage !== 'proposed');
    return {
      allowed: false,
      reason: 'already_dispatched',
      ...(dispatchedAfter ? { existing: dispatchedAfter.receipt } : {}),
    };
  }
  return { allowed: true, existing: write.receipt };
}

/** Record the host-observed delivery outcome for one sendText/action. */
export function recordDeliveryReceipt(input: {
  rootKey?: string;
  chatId: number;
  actionId: string;
  status: DeliveryReceipt['status'];
  plannedParts: number;
  deliveredParts: number;
  messageIds: number[];
  surface?: 'dm' | 'group';
  taskId?: string;
  messageId?: number;
  occurredAt?: number;
}): ReceiptWriteResult<DeliveryReceipt> | null {
  if (!Number.isSafeInteger(input.chatId) || input.chatId === 0) return null;
  const scope: CognitiveScope & { visibility: 'chat'; chatId: number } = { visibility: 'chat', chatId: input.chatId };
  if (!scopeAllows(scope)) return null;
  const actionId = input.actionId.trim().slice(0, 160);
  if (!actionId) return null;
  const rootKey = resolveRootKey({ ...(input.rootKey ? { rootKey: input.rootKey } : {}), scope, ...(input.messageId ? { messageId: input.messageId } : {}) });
  if (!rootKey) return null;
  const occurredAt = positiveSec(input.occurredAt);
  const plannedParts = Math.max(0, Math.min(64, Math.trunc(input.plannedParts)));
  const deliveredParts = Math.max(0, Math.min(plannedParts, Math.trunc(input.deliveredParts)));
  const receipt: DeliveryReceipt = deliveryReceiptSchema.parse({
    schema: 'delivery_receipt.v1',
    rootKey,
    actionId,
    chatId: input.chatId,
    surface: input.surface ?? (input.chatId > 0 ? 'dm' : 'group'),
    status: input.status,
    plannedParts,
    deliveredParts,
    messageIds: [...new Set(input.messageIds.filter((id) => Number.isSafeInteger(id) && id > 0))].slice(0, 64),
    ...(input.taskId?.trim() ? { taskId: input.taskId.trim().slice(0, 160) } : {}),
    occurredAt,
  });
  const appended = appendCognitiveEvent({
    type: 'delivery_receipt',
    source: 'host',
    scope,
    occurredAt,
    correlationId: rootKey,
    dedupeKey: `receipt:delivery:${rootKey}:${actionId}`.slice(0, 240),
    fact: { schema: receipt.schema, value: receipt },
  });
  if (!appended) return null;
  return { inserted: appended.inserted, eventId: appended.event.id, receipt };
}

export function listDeliveryReceipts(rootKey: string, actionId?: string): Array<{ eventId: string; receipt: DeliveryReceipt }> {
  if (!isRootCorrelationKey(rootKey)) return [];
  return listCognitiveEvents({
    correlationId: rootKey,
    type: 'delivery_receipt',
    limit: 200,
  })
    .map((event) => ({ eventId: event.id, receipt: parseDeliveryReceipt(event) }))
    .filter((item): item is { eventId: string; receipt: DeliveryReceipt } => item.receipt !== null)
    .filter((item) => actionId === undefined || item.receipt.actionId === actionId);
}

/** Record why the bot stayed silent or was blocked from sending. */
export function recordSilenceReceipt(input: {
  rootKey?: string;
  chatId: number;
  stage: SilenceReceipt['stage'];
  reason: string;
  messageId?: number;
  taskId?: string;
  occurredAt?: number;
}): ReceiptWriteResult<SilenceReceipt> | null {
  if (!Number.isSafeInteger(input.chatId) || input.chatId === 0) return null;
  const scope: CognitiveScope & { visibility: 'chat'; chatId: number } = { visibility: 'chat', chatId: input.chatId };
  if (!scopeAllows(scope)) return null;
  const reason = input.reason.trim().slice(0, 240);
  if (!reason) return null;
  const rootKey = resolveRootKey({ ...(input.rootKey ? { rootKey: input.rootKey } : {}), scope, ...(input.messageId ? { messageId: input.messageId } : {}), ...(input.taskId ? { taskId: input.taskId } : {}) });
  if (!rootKey) return null;
  const occurredAt = positiveSec(input.occurredAt);
  const receipt: SilenceReceipt = silenceReceiptSchema.parse({
    schema: 'silence_receipt.v1',
    rootKey,
    chatId: input.chatId,
    stage: input.stage,
    reason,
    ...(input.messageId !== undefined && input.messageId > 0 ? { messageId: input.messageId } : {}),
    ...(input.taskId?.trim() ? { taskId: input.taskId.trim().slice(0, 160) } : {}),
    occurredAt,
  });
  const appended = appendCognitiveEvent({
    type: 'silence_receipt',
    source: 'host',
    scope,
    occurredAt,
    correlationId: rootKey,
    dedupeKey: `receipt:silence:${rootKey}:${input.stage}:${reason}`.slice(0, 240),
    fact: { schema: receipt.schema, value: receipt },
  });
  if (!appended) return null;
  return { inserted: appended.inserted, eventId: appended.event.id, receipt };
}

export function listSilenceReceipts(rootKey: string): Array<{ eventId: string; receipt: SilenceReceipt }> {
  if (!isRootCorrelationKey(rootKey)) return [];
  return listCognitiveEvents({
    correlationId: rootKey,
    type: 'silence_receipt',
    limit: 200,
  })
    .map((event) => ({ eventId: event.id, receipt: parseSilenceReceipt(event) }))
    .filter((item): item is { eventId: string; receipt: SilenceReceipt } => item.receipt !== null);
}
