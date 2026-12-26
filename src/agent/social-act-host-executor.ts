// Host executor for compiled SocialAct plans.
//
// The executor is the only place a compiled plan becomes a platform side
// effect, and it talks only to an injected transport. It never imports the
// Telegram sender, never retries an unknown delivery, and never persists
// message text. Repeated calls for the same chat/message return the first
// result so a retried task cannot double-send.

import { logger } from '../shared/logger.js';
import { isUnknownDelivery } from '../shared/delivery-result.js';
import type { DeferredSocialActMedia, SocialActExecutionPlan } from './social-act-compiler.js';
import { recordLegacySocialActOutcome, type SocialActOutcomeStatus } from './social-act.js';

export interface SocialActHostTransport {
  sendText(
    chatId: number,
    text: string,
    opts?: { replyToMessageId?: number },
  ): Promise<{ messageId: number }>;
  sendSticker?(chatId: number, fileId: string): Promise<{ messageId: number }>;
  sendVoice?(
    chatId: number,
    text: string,
  ): Promise<{ messageId: number } | { skipped: true; reason: string }>;
  sendPhoto?(chatId: number, path: string, caption?: string): Promise<{ messageId: number }>;
  sendDocument?(chatId: number, path: string, caption?: string): Promise<{ messageId: number }>;
  sendPoll?(
    chatId: number,
    question: string,
    options: string[],
  ): Promise<{ messageId: number }>;
  react?(chatId: number, messageId: number, emoji: string): Promise<boolean>;
  sendTyping?(chatId: number): Promise<void>;
  nowSec?: () => number;
  sleep?: (ms: number) => Promise<void>;
}

export interface ExecuteSocialActOptions {
  /** Message id that triggered the proposal; also the outcome correlation key. */
  messageId?: number;
  /** Bot uid/author used only for outcome scope, never for text. */
  userId?: number;
  /** Default reply target when the plan/bubble does not carry one. */
  replyToMessageId?: number;
  taskId?: string;
  /** Default true. Pass false for dry-run/preview callers. */
  recordOutcome?: boolean;
  /** Test hook: skip the in-process resend guard. */
  bypassIdempotency?: boolean;
  nowSec?: () => number;
  sleep?: (ms: number) => Promise<void>;
}

export interface ExecuteSocialActResult {
  status: SocialActOutcomeStatus;
  reason?: string;
  plannedBubbleCount: number;
  deliveredBubbleCount: number;
  messageIds: number[];
  blockedReasons: string[];
  deferredMedia: DeferredSocialActMedia[];
  media: { stickers: number; voices: number; polls: number; reactions: number };
  followUp?: SocialActExecutionPlan['followUp'];
  inserted?: boolean;
  outcomeEventId?: string;
}

const executions = new Map<string, Promise<ExecuteSocialActResult>>();

/** Clear the in-process resend guard. Tests only. */
export function _resetSocialActHostExecutorForTests(): void {
  executions.clear();
}

function validChatId(chatId: number | undefined): chatId is number {
  return typeof chatId === 'number' && Number.isSafeInteger(chatId) && chatId !== 0;
}

function validMessageId(messageId: number | undefined): messageId is number {
  return typeof messageId === 'number' && Number.isSafeInteger(messageId) && messageId > 0;
}

function emptyMedia(): ExecuteSocialActResult['media'] {
  return { stickers: 0, voices: 0, polls: 0, reactions: 0 };
}

function parsePollSource(source: string): { question: string; options: string[] } | null {
  const parts = source.split('|').map((part) => part.trim()).filter(Boolean);
  if (parts.length < 3) return null;
  const [question, ...options] = parts;
  if (!question || question.length > 300) return null;
  if (options.length < 2 || options.length > 10) return null;
  if (options.some((option) => option.length > 100)) return null;
  return { question, options };
}

function isUnknownTransportError(error: unknown): boolean {
  if (isUnknownDelivery(error)) return true;
  if (!error || typeof error !== 'object') return false;
  const value = error as { delivery?: unknown; status?: unknown; unknownDelivery?: unknown; code?: unknown };
  return value.delivery === 'unknown'
    || value.status === 'unknown'
    || value.unknownDelivery === true
    || value.code === 'unknown_delivery';
}

function fingerprintPlan(plan: SocialActExecutionPlan): string {
  // FNV-1a over the executable shape. Used only as a transient in-process key;
  // the text itself is never retained in the map.
  let hash = 0x811c9dc5;
  const feed = (value: string): void => {
    for (let i = 0; i < value.length; i += 1) {
      hash ^= value.charCodeAt(i);
      hash = Math.imul(hash, 0x01000193);
    }
  };
  feed(plan.intent);
  for (const bubble of plan.bubbles) {
    feed(`b:${bubble.text}`);
    feed(`p:${bubble.pauseAfterMs ?? ''}`);
  }
  for (const item of plan.media) {
    feed(`m:${item.kind}:${item.source}`);
  }
  return (hash >>> 0).toString(16);
}

async function runPlan(
  plan: SocialActExecutionPlan,
  transport: SocialActHostTransport,
  opts: ExecuteSocialActOptions,
  outcomeMessageId: number,
  chatId: number,
): Promise<ExecuteSocialActResult> {
  const plannedBubbleCount = Math.max(0, Math.min(32, plan.bubbles.length));
  const deferredMedia: DeferredSocialActMedia[] = [...plan.deferredMedia];
  const media = emptyMedia();
  const deliveredMessageIds: number[] = [];
  let deliveredBubbleCount = 0;

  const replyTarget = validMessageId(plan.replyToMessageId)
    ? plan.replyToMessageId
    : validMessageId(opts.replyToMessageId)
      ? opts.replyToMessageId
      : undefined;
  const targetMessageIds = [...new Set([
    ...(replyTarget === undefined ? [] : [replyTarget]),
    ...(outcomeMessageId > 0 ? [outcomeMessageId] : []),
  ])].slice(0, 32);

  const nowSec = opts.nowSec ?? transport.nowSec ?? (() => Math.floor(Date.now() / 1000));
  const sleep = opts.sleep
    ?? transport.sleep
    ?? ((ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms)));

  const finish = (
    status: SocialActOutcomeStatus,
    reason?: string,
  ): ExecuteSocialActResult => {
    const result: ExecuteSocialActResult = {
      status,
      ...(reason ? { reason } : {}),
      plannedBubbleCount,
      deliveredBubbleCount,
      messageIds: [...deliveredMessageIds],
      blockedReasons: [...plan.blockedReasons],
      deferredMedia,
      media: { ...media },
      ...(plan.followUp ? { followUp: plan.followUp } : {}),
    };
    if (opts.recordOutcome !== false && outcomeMessageId > 0) {
      try {
        const recorded = recordLegacySocialActOutcome({
          chatId,
          messageId: outcomeMessageId,
          status: status === 'delivered' ? 'sent' : status,
          ...(reason ? { reason } : {}),
          completedAt: nowSec(),
          plannedBubbleCount,
          deliveredBubbleCount,
          targetMessageIds,
          deliveredMessageIds: [...deliveredMessageIds],
          media: { ...media },
        });
        if (recorded) {
          result.inserted = recorded.inserted;
          result.outcomeEventId = recorded.eventId;
        }
      } catch (err) {
        logger.debug({ err, chatId, messageId: outcomeMessageId }, 'SocialAct outcome write failed (non-critical)');
      }
    }
    return result;
  };

  // pause/observe are explicit silence decisions. They never touch a transport.
  if (plan.intent === 'pause' || plan.intent === 'observe') {
    return finish('silent', `intent_${plan.intent}`);
  }
  if (!plan.executable || plan.blockedReasons.length > 0) {
    return finish('blocked', plan.blockedReasons[0] ?? 'not_executable');
  }
  if (plan.bubbles.length === 0 && plan.media.length === 0 && plan.reaction === undefined) {
    return finish('blocked', 'no_executable_action');
  }

  for (let index = 0; index < plan.bubbles.length; index += 1) {
    const bubble = plan.bubbles[index]!;
    if (index === 0) {
      if (plan.typing?.beforeMs && plan.typing.beforeMs > 0) {
        if (transport.sendTyping) {
          try {
            await transport.sendTyping(chatId);
          } catch (err) {
            logger.debug({ err, chatId }, 'SocialAct typing before bubble failed (non-critical)');
          }
        }
        await sleep(plan.typing.beforeMs);
      }
    } else if (plan.typing?.betweenMs && plan.typing.betweenMs > 0) {
      if (transport.sendTyping) {
        try {
          await transport.sendTyping(chatId);
        } catch (err) {
          logger.debug({ err, chatId }, 'SocialAct typing between bubbles failed (non-critical)');
        }
      }
      await sleep(plan.typing.betweenMs);
    }

    const bubbleReplyTo = validMessageId(bubble.replyToMessageId)
      ? bubble.replyToMessageId
      : index === 0 && replyTarget !== undefined
        ? replyTarget
        : undefined;
    let ack: { messageId: number } | undefined;
    try {
      ack = await transport.sendText(
        chatId,
        bubble.text,
        bubbleReplyTo === undefined ? undefined : { replyToMessageId: bubbleReplyTo },
      );
    } catch (error) {
      const partial = deliveredBubbleCount > 0 || deliveredMessageIds.length > 0;
      if (partial) return finish('interrupted', 'partial_delivery');
      if (isUnknownTransportError(error)) return finish('interrupted', 'unknown_delivery');
      return finish('failed', 'send_failed');
    }
    if (!ack || !validMessageId(ack.messageId)) {
      // A zero/non-integer id is not an ACK. Never count it as delivered.
      return finish(
        deliveredBubbleCount > 0 ? 'interrupted' : 'failed',
        deliveredBubbleCount > 0 ? 'partial_delivery' : 'missing_ack',
      );
    }
    deliveredBubbleCount += 1;
    deliveredMessageIds.push(ack.messageId);
    if (bubble.pauseAfterMs && bubble.pauseAfterMs > 0) await sleep(bubble.pauseAfterMs);
  }

  for (const item of plan.media) {
    const defer = (reason: DeferredSocialActMedia['reason']): void => {
      deferredMedia.push({ kind: item.kind, purpose: item.purpose, reason });
    };
    let messageId = 0;
    try {
      switch (item.kind) {
        case 'sticker': {
          if (!transport.sendSticker) { defer('transport_unavailable'); continue; }
          const ack = await transport.sendSticker(chatId, item.source);
          messageId = ack?.messageId ?? 0;
          if (validMessageId(messageId)) media.stickers += 1;
          break;
        }
        case 'voice': {
          if (!transport.sendVoice) { defer('transport_unavailable'); continue; }
          const ack = await transport.sendVoice(chatId, item.source);
          if ('skipped' in ack && ack.skipped) { defer('capability_unavailable'); continue; }
          messageId = 'messageId' in ack ? ack.messageId : 0;
          if (validMessageId(messageId)) media.voices += 1;
          break;
        }
        case 'photo': {
          if (!transport.sendPhoto) { defer('transport_unavailable'); continue; }
          const ack = await transport.sendPhoto(chatId, item.source);
          messageId = ack?.messageId ?? 0;
          break;
        }
        case 'document':
        case 'link': {
          if (!transport.sendDocument) { defer('transport_unavailable'); continue; }
          const ack = await transport.sendDocument(chatId, item.source);
          messageId = ack?.messageId ?? 0;
          break;
        }
        case 'poll': {
          const poll = parsePollSource(item.source);
          if (!poll) { defer('invalid_source'); continue; }
          if (!transport.sendPoll) { defer('transport_unavailable'); continue; }
          const ack = await transport.sendPoll(chatId, poll.question, poll.options);
          messageId = ack?.messageId ?? 0;
          if (validMessageId(messageId)) media.polls += 1;
          break;
        }
      }
    } catch (error) {
      const partial = deliveredBubbleCount > 0 || deliveredMessageIds.length > 0;
      if (partial) return finish('interrupted', 'partial_delivery');
      if (isUnknownTransportError(error)) return finish('interrupted', 'unknown_delivery');
      return finish('failed', 'media_send_failed');
    }
    if (!validMessageId(messageId)) {
      const partial = deliveredBubbleCount > 0 || deliveredMessageIds.length > 0;
      return finish(partial ? 'interrupted' : 'failed', partial ? 'partial_delivery' : 'missing_ack');
    }
    deliveredMessageIds.push(messageId);
  }

  if (plan.reaction) {
    const target = replyTarget ?? (validMessageId(opts.messageId) ? opts.messageId : undefined);
    if (target !== undefined && transport.react) {
      try {
        const ok = await transport.react(chatId, target, plan.reaction);
        if (ok) media.reactions += 1;
      } catch (err) {
        // Reactions are auxiliary; a failure never invalidates an ACKed text.
        logger.debug({ err, chatId }, 'SocialAct reaction failed (non-critical)');
      }
    }
  }

  const deliveredAnything = deliveredBubbleCount > 0 || deliveredMessageIds.length > 0 || media.reactions > 0;
  if (!deliveredAnything) {
    return finish('blocked', deferredMedia.length > 0 ? 'media_deferred' : 'no_deliverable_action');
  }
  return finish('delivered');
}

/**
 * Execute one compiled plan. Transport errors resolve to a terminal status
 * (failed/interrupted) instead of throwing, so callers can persist and inspect
 * the outcome. Unknown deliveries are never retried.
 */
export function executeSocialActPlan(
  plan: SocialActExecutionPlan,
  transport: SocialActHostTransport,
  opts: ExecuteSocialActOptions = {},
): Promise<ExecuteSocialActResult> {
  const chatId = plan?.scope?.chatId;
  if (!validChatId(chatId)) {
    return Promise.resolve({
      status: 'blocked',
      reason: 'invalid_chat',
      plannedBubbleCount: 0,
      deliveredBubbleCount: 0,
      messageIds: [],
      blockedReasons: ['invalid_chat'],
      deferredMedia: [],
      media: emptyMedia(),
    });
  }
  const outcomeMessageId = validMessageId(opts.messageId)
    ? opts.messageId
    : validMessageId(plan.replyToMessageId)
      ? plan.replyToMessageId
      : 0;
  const key = outcomeMessageId > 0
    ? `m:${chatId}:${outcomeMessageId}`
    : `h:${chatId}:${fingerprintPlan(plan)}`;
  if (!opts.bypassIdempotency) {
    const existing = executions.get(key);
    if (existing) return existing;
  }
  const promise = runPlan(plan, transport, opts, outcomeMessageId, chatId).catch((error): ExecuteSocialActResult => {
    logger.debug({ err: error, chatId, messageId: outcomeMessageId }, 'SocialAct execution failed (non-critical)');
    return {
      status: 'failed',
      reason: 'executor_error',
      plannedBubbleCount: Math.max(0, Math.min(32, plan.bubbles.length)),
      deliveredBubbleCount: 0,
      messageIds: [],
      blockedReasons: [...plan.blockedReasons],
      deferredMedia: [...plan.deferredMedia],
      media: emptyMedia(),
      ...(plan.followUp ? { followUp: plan.followUp } : {}),
    };
  });
  if (!opts.bypassIdempotency) executions.set(key, promise);
  return promise;
}
