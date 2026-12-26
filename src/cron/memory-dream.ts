// ────────────────────────────────────────
// Memory "dream" cron — nightly forgetting / consolidation.
//
// Keeps the vector memory lean: forgets old memories that were never recalled
// into a reply (they're noise), while preserving anything recent or ever-used.
// Ported from LeoYeAI/openclaw-auto-dream's forgetting curve.
// ────────────────────────────────────────

import { deleteMemories } from '../memory/chroma.js';
import { chatsWithMemory, getForgettableIds } from '../memory/importance.js';
import { logger } from '../shared/logger.js';

const FORGET_MIN_AGE_DAYS = 30;
const FORGET_MAX_PER_CHAT = 500;
const FORGET_CHUNK_SIZE = 50;
const CHAT_BUDGET_MS = 5_000;
const RUN_BUDGET_MS = 60_000;
const DELETE_TIMEOUT_MS = 3_000;

const log = logger.child({ mod: 'memory-dream' });

export interface MemoryDreamOptions {
  signal?: AbortSignal;
  runBudgetMs?: number;
  chatBudgetMs?: number;
  deleteTimeoutMs?: number;
  chunkSize?: number;
  maxPerChat?: number;
  now?: () => number;
  yieldToEventLoop?: () => Promise<void>;
}

function yieldToEventLoop(): Promise<void> {
  return new Promise(resolve => setImmediate(resolve));
}

/** Run a bounded forgetting pass over all chats. Returns total memories forgotten. */
export async function runMemoryDream(options: MemoryDreamOptions = {}): Promise<number> {
  const now = options.now ?? Date.now;
  const yieldLoop = options.yieldToEventLoop ?? yieldToEventLoop;
  const chunkSize = Math.max(1, Math.min(100, Math.floor(options.chunkSize ?? FORGET_CHUNK_SIZE)));
  const maxPerChat = Math.max(1, Math.min(500, Math.floor(options.maxPerChat ?? FORGET_MAX_PER_CHAT)));
  const runBudgetMs = Math.max(1, options.runBudgetMs ?? RUN_BUDGET_MS);
  const chatBudgetMs = Math.max(1, options.chatBudgetMs ?? CHAT_BUDGET_MS);
  const deleteTimeoutMs = Math.max(1, options.deleteTimeoutMs ?? DELETE_TIMEOUT_MS);
  const startedAt = now();
  const runDeadline = startedAt + runBudgetMs;
  let total = 0;
  let chatsProcessed = 0;
  let chatsFailed = 0;
  let chatsCapped = 0;
  let chunksProcessed = 0;
  let chunksFailed = 0;
  let runReason: 'completed' | 'deadline' | 'aborted' = 'completed';

  const chats = chatsWithMemory();
  log.info({
    chats: chats.length,
    minAgeDays: FORGET_MIN_AGE_DAYS,
    maxPerChat,
    chunkSize,
    chatBudgetMs,
    runBudgetMs,
  }, 'Memory dream: started');

  for (let chatIndex = 0; chatIndex < chats.length; chatIndex++) {
    if (options.signal?.aborted) { runReason = 'aborted'; break; }
    if (now() >= runDeadline) { runReason = 'deadline'; break; }
    const chatId = chats[chatIndex]!;
    const chatStartedAt = now();
    const chatDeadline = Math.min(runDeadline, chatStartedAt + chatBudgetMs);
    let chatForgotten = 0;
    let chatChunksFailed = 0;
    let chatCapped = false;
    let processed = 0;

    try {
      const ids = getForgettableIds(chatId, FORGET_MIN_AGE_DAYS, maxPerChat);
      if (ids.length === 0) {
        await yieldLoop();
        continue;
      }
      if (ids.length >= maxPerChat) {
        chatCapped = true;
        log.info({ chatId, maxPerChat }, 'Memory dream: per-chat cap reached');
      }

      for (let offset = 0; offset < ids.length; offset += chunkSize) {
        if (options.signal?.aborted) { runReason = 'aborted'; break; }
        if (now() >= chatDeadline) {
          chatCapped = true;
          if (chatDeadline === runDeadline) runReason = 'deadline';
          log.warn({ chatId, processed, candidates: ids.length, chatBudgetMs }, 'Memory dream: chat deadline cap reached');
          break;
        }

        const chunk = ids.slice(offset, offset + chunkSize);
        const remainingMs = Math.max(1, chatDeadline - now());
        const deleted = await deleteMemories(chunk, {
          signal: options.signal,
          timeoutMs: Math.min(deleteTimeoutMs, remainingMs),
        });
        processed += chunk.length;
        chunksProcessed++;
        if (deleted === chunk.length) {
          chatForgotten += deleted;
          log.info({ chatId, chunk: chunksProcessed, deleted }, 'Memory dream: chunk complete');
        } else {
          chatChunksFailed++;
          chunksFailed++;
          log.warn({ chatId, requested: chunk.length, deleted }, 'Memory dream: chunk delete failed');
          break;
        }
        await yieldLoop();
      }

      if (processed < ids.length && now() >= chatDeadline) {
        chatCapped = true;
        if (chatDeadline === runDeadline) runReason = 'deadline';
      }
      total += chatForgotten;
      chatsProcessed++;
      if (chatChunksFailed > 0) chatsFailed++;
      if (chatCapped) chatsCapped++;
      log.info({
        chatId,
        chatIndex: chatIndex + 1,
        chats: chats.length,
        candidates: ids.length,
        processed,
        forgotten: chatForgotten,
        failedChunks: chatChunksFailed,
        capped: chatCapped,
        durationMs: now() - chatStartedAt,
      }, 'Memory dream: chat complete');
    } catch (err) {
      chatsFailed++;
      log.warn({ err, chatId, durationMs: now() - chatStartedAt }, 'Memory dream: chat failed');
    }

    if (runReason !== 'completed') break;
    await yieldLoop();
  }

  log.info({
    forgotten: total,
    chats: chats.length,
    chatsProcessed,
    chatsFailed,
    chatsCapped,
    chunksProcessed,
    chunksFailed,
    durationMs: now() - startedAt,
    reason: runReason,
  }, 'Memory dream: ended');
  return total;
}
