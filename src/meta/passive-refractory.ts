// Shared passive-message pile-on guard.
// - Admission: busy | arm | recent reply
// - Dispatch (autoDispatch / taskToGroup): busy | recent reply
//   Arm is set on passive admission so parallel messages stay silent, but must
//   not block the first CodeAct that the arm was set for.

import { env } from '../env.js';
import { getRedis } from '../db/redis.js';
import { logger } from '../shared/logger.js';
import { findConversationRef, isPlatformInternalId } from '../platform/identity-store.js';

function armKey(chatId: number): string {
  return `xxb:meta:passive_arm:${chatId}`;
}

/** Zero keeps the existing policy; only a verified QQ group gets an override. */
function refractoryPolicy(chatId: number): { ms: number; qqOverride: boolean } {
  const e = env();
  if (e.META_QQ_PASSIVE_REFRACTORY_MS > 0 && chatId < 0 && isPlatformInternalId(chatId)) {
    try {
      const ref = findConversationRef(chatId);
      if (ref?.platform === 'qq' && ref.conversationKind === 'group') {
        return { ms: e.META_QQ_PASSIVE_REFRACTORY_MS, qqOverride: true };
      }
    } catch {
      // Missing identity storage must never relax the existing cooldown.
    }
  }
  return { ms: e.META_PASSIVE_REFRACTORY_MS, qqOverride: false };
}

/**
 * Stamp as soon as a passive message is admitted (before CodeAct speaks).
 * Parallel passive messages see this and stay silent.
 * @returns false if another passive message already armed this chat.
 */
export async function armMetaPassiveRefractory(chatId: number): Promise<boolean> {
  const { ms, qqOverride } = refractoryPolicy(chatId);
  if (ms <= 0 || chatId >= 0) return true;
  try {
    // Keep Telegram's historical padding. QQ's explicit shorter policy uses
    // its actual millisecond window; busy + the latest confirmed text still
    // protect an active task and the time after it speaks.
    const ok = qqOverride
      ? await getRedis().set(armKey(chatId), String(Date.now()), 'PX', Math.max(5000, ms), 'NX')
      : await getRedis().set(armKey(chatId), String(Date.now()), 'EX', Math.max(5, Math.ceil(ms / 1000) + 5), 'NX');
    return ok === 'OK';
  } catch (err) {
    logger.debug({ err, chatId }, 'armMetaPassiveRefractory failed');
    return true; // fail-open: still allow this elevate
  }
}

export async function isMetaPassiveArmed(chatId: number): Promise<boolean> {
  try {
    return !!(await getRedis().get(armKey(chatId)));
  } catch {
    return false;
  }
}

async function isCodeActBusySafe(chatId: number): Promise<boolean> {
  try {
    const { isCodeActBusy } = await import('../subagent/task-store.js');
    return await isCodeActBusy(chatId);
  } catch {
    return false;
  }
}

async function isRecentBotReply(chatId: number): Promise<boolean> {
  const refractoryMs = refractoryPolicy(chatId).ms;
  if (refractoryMs <= 0) return false;
  try {
    const { getChatState } = await import('../pipeline/timing/chat-runtime.js');
    const tstate = await getChatState(chatId);
    const at = tstate?.lastBotReplyAt;
    return !!(at && at > 0 && Date.now() - at < refractoryMs);
  } catch {
    return false;
  }
}

/** Block another passive admission (parallel message / pile-on). */
export async function shouldSuppressMetaPassiveElevate(chatId: number): Promise<boolean> {
  if (await isCodeActBusySafe(chatId)) return true;
  if (await isMetaPassiveArmed(chatId)) return true;
  return isRecentBotReply(chatId);
}

/**
 * Block another CodeAct for passive/L1. Does NOT check arm — otherwise the
 * first dispatch after admission would never run.
 */
export async function shouldSuppressMetaPassiveDispatch(chatId: number): Promise<boolean> {
  if (await isCodeActBusySafe(chatId)) return true;
  return isRecentBotReply(chatId);
}

/** @deprecated alias — prefer elevate vs dispatch helpers */
export async function shouldSuppressMetaPassiveSpeak(chatId: number): Promise<boolean> {
  return shouldSuppressMetaPassiveDispatch(chatId);
}
