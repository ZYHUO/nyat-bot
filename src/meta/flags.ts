import { env } from '../env.js';
import { isPlatformInternalId } from '../platform/identity-store.js';

/** Meta is the sole chat runtime; the legacy pipeline has been retired. */
export function isMetaSubagentChat(chatId: number): boolean {
  void chatId;
  return true;
}

/** Pending-intent revisions also fence a released decision in Attention and at the sender. */
export function isTelegramHeartBatchChat(chatId: number): boolean {
  return chatId < 0 && !isPlatformInternalId(chatId) && env().META_PENDING_INTENT_ENABLED;
}
