import { isGroup } from '../../shared/chat.js';
import { getRedis } from '../../db/redis.js';

const deniedUntil = new Map<number, number>();
const BACKOFF_MS = 15 * 60_000;
const KEY_PREFIX = 'xxb:telegram:text-denied:';

function remember(chatId: number, until: number): void {
  if (deniedUntil.size >= 1024 && !deniedUntil.has(chatId)) deniedUntil.delete(deniedUntil.keys().next().value!);
  deniedUntil.set(chatId, until);
}
function locallyDenied(chatId: number): boolean {
  const until = deniedUntil.get(chatId);
  if (until === undefined) return false;
  if (Date.now() < until) return true;
  deniedUntil.delete(chatId);
  return false;
}

export function noteTelegramTextRejection(chatId: number, error: unknown): Promise<void> | undefined {
  if (!isGroup(chatId) || !error || typeof error !== 'object') return;
  const { error_code: code, description, message } = error as {
    error_code?: unknown; description?: unknown; message?: unknown;
  };
  if (code !== undefined && code !== 400 && code !== 403) return;
  const reason = description ?? message;
  if (typeof reason !== 'string' || !/(?:Bad Request|Forbidden): not enough rights to send text messages(?: to the chat)?[.)]*$/i.test(reason)) return;
  const until = Date.now() + BACKOFF_MS;
  remember(chatId, until);
  try {
    return getRedis().set(`${KEY_PREFIX}${chatId}`, '1', 'PX', BACKOFF_MS).then(() => undefined).catch(() => undefined);
  } catch { /* L1 remains available. */ }
}

export async function clearTelegramTextDenial(chatId: number): Promise<void> {
  deniedUntil.delete(chatId);
  try { await getRedis().del(`${KEY_PREFIX}${chatId}`); } catch { /* L1 is cleared even during Redis outages. */ }
}

/** Synchronous L1 probe for legacy callers; use the async probe across workers. */
export function telegramTextDenied(chatId: number): boolean {
  return locallyDenied(chatId);
}

export async function isTelegramTextDenied(chatId: number): Promise<boolean> {
  if (locallyDenied(chatId)) return true;
  try {
    const value = await getRedis().get(`${KEY_PREFIX}${chatId}`);
    if (value !== null) {
      remember(chatId, Date.now() + BACKOFF_MS);
      return true;
    }
  } catch { /* Redis outage falls back to the local cache. */ }
  return false;
}
