// Root correlation keys for the unified event-driven cognitive loop.
//
// One root key ties inbound message, Meta/CodeAct dispatch, delivery receipt
// and silence receipt into the same causal stream. Keys are deterministic and
// bounded so duplicate dispatches and crash recovery can look up the same
// action without relying on process-local state.

import { z } from 'zod';

const MAX_ROOT_KEY = 240;
const SAFE_SEGMENT = /^[A-Za-z0-9._:-]+$/;

export const rootCorrelationKeySchema = z
  .string()
  .trim()
  .min(1)
  .max(MAX_ROOT_KEY)
  .regex(/^root:(event|chat|task):[A-Za-z0-9._:-]+$/);

export type RootCorrelationKind = 'event' | 'message' | 'task' | 'chat';

export type ParsedRootCorrelation =
  | { kind: 'event'; eventId: string; key: string }
  | { kind: 'message'; chatId: number; messageId: number; key: string }
  | { kind: 'task'; taskId: string; key: string }
  | { kind: 'chat'; chatId: number; key: string };

export interface RootCorrelationInput {
  /** Anchor cognitive event for the inbound message, when already persisted. */
  anchorEventId?: string;
  chatId?: number;
  messageId?: number;
  taskId?: string;
}

function sanitizeSegment(value: string): string {
  const cleaned = value.trim().replace(/[^A-Za-z0-9._:-]+/g, '_').replace(/^_+|_+$/g, '');
  return cleaned.slice(0, 120);
}

function validChatId(value: number | undefined): value is number {
  return value !== undefined && Number.isSafeInteger(value) && value !== 0;
}

function validMessageId(value: number | undefined): value is number {
  return value !== undefined && Number.isSafeInteger(value) && value > 0;
}

/**
 * Build the single root key for one turn/action. Precedence mirrors evidence
 * strength: persisted inbound event > Telegram message anchor > CodeAct task >
 * bare chat (proactive/background work without a message anchor).
 */
export function buildRootCorrelationKey(input: RootCorrelationInput): string | null {
  const anchor = typeof input.anchorEventId === 'string' ? sanitizeSegment(input.anchorEventId) : '';
  if (anchor) return `root:event:${anchor}`.slice(0, MAX_ROOT_KEY);
  if (validChatId(input.chatId) && validMessageId(input.messageId)) {
    return `root:chat:${input.chatId}:msg:${input.messageId}`.slice(0, MAX_ROOT_KEY);
  }
  const taskId = typeof input.taskId === 'string' ? sanitizeSegment(input.taskId) : '';
  if (taskId) return `root:task:${taskId}`.slice(0, MAX_ROOT_KEY);
  if (validChatId(input.chatId)) return `root:chat:${input.chatId}`;
  return null;
}

export function isRootCorrelationKey(value: unknown): value is string {
  return typeof value === 'string' && rootCorrelationKeySchema.safeParse(value).success;
}

export function parseRootCorrelationKey(value: unknown): ParsedRootCorrelation | null {
  if (!isRootCorrelationKey(value)) return null;
  const key = value.trim();
  if (key.startsWith('root:event:')) {
    return { kind: 'event', eventId: key.slice('root:event:'.length), key };
  }
  if (key.startsWith('root:task:')) {
    return { kind: 'task', taskId: key.slice('root:task:'.length), key };
  }
  const messageMatch = /^root:chat:(-?[0-9]+):msg:([0-9]+)$/.exec(key);
  if (messageMatch) {
    const chatId = Number(messageMatch[1]);
    const messageId = Number(messageMatch[2]);
    if (!validChatId(chatId) || !validMessageId(messageId)) return null;
    return { kind: 'message', chatId, messageId, key };
  }
  const chatMatch = /^root:chat:(-?[0-9]+)$/.exec(key);
  if (chatMatch) {
    const chatId = Number(chatMatch[1]);
    if (!validChatId(chatId)) return null;
    return { kind: 'chat', chatId, key };
  }
  return null;
}

/** True when the key is safe to persist as a correlation id in the event log. */
export function isSafeCorrelationSegment(value: unknown): value is string {
  return typeof value === 'string' && SAFE_SEGMENT.test(value.trim()) && value.trim().length <= 120;
}
