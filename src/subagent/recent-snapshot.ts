// ────────────────────────────────────────
// S04：request-scoped recent 快照
// ────────────────────────────────────────
//
// 同一个 CodeAct 任务里，recent 聊天被读了很多次：prompt 组装（getRecent 80，
// 父消息找不到时再读 120）、发送前守卫（80）、发送后的实时学习 / ASI（80）。
// 每次 getRecent 都可能 LRANGE + JSON.parse，而且**同一任务内不同步的读取
// 还会让 prompt 与守卫看到不同版本的上下文**——守卫拿到的 recent 比 prompt 新，
// 判定依据就不再是模型当时看到的那份。
//
// 这里把一次任务/请求内的读取收口成快照：
//   · 每个 (chatId, threadId) 只真正读一次；更大的 count 会重新读并替换缓存
//   · 较小的 count 直接从更宽的缓存 slice(-count)，语义与 getRecent 一致
//   · 并发请求同一 key 时复用同一个 in-flight promise，不重复打 Redis/NyatDB
//   · loader 失败不缓存（下次调用会重试），异常照常抛给调用方走原有 fail-soft

import type { FormattedMessage } from '../shared/types.js';
import { incrCounter } from '../metrics/registry.js';

export type RecentLoader = (
  chatId: number,
  count: number,
  threadId?: number,
) => Promise<FormattedMessage[]>;

export interface RecentSnapshot {
  /** 与 getRecent(chatId, count, threadId) 同义，但同一请求内复用已读结果。 */
  getRecent(chatId: number, count: number, threadId?: number): Promise<FormattedMessage[]>;
  /** 已缓存且覆盖 count 时同步返回，否则 null。 */
  peek(chatId: number, count: number, threadId?: number): FormattedMessage[] | null;
  stats(): { reads: number; hits: number };
}

interface SnapshotEntry {
  limit: number;
  messages: FormattedMessage[];
}

export function createRecentSnapshot(loader: RecentLoader, scope: string): RecentSnapshot {
  const cache = new Map<string, SnapshotEntry>();
  const inflight = new Map<string, { limit: number; promise: Promise<SnapshotEntry> }>();
  let reads = 0;
  let hits = 0;

  const keyOf = (chatId: number, threadId?: number): string => `${chatId}:${threadId ?? ''}`;
  const recordHit = (): void => {
    hits += 1;
    incrCounter('recent_snapshot_hits_total', { scope });
  };
  const read = async (chatId: number, count: number, threadId: number | undefined): Promise<SnapshotEntry> => {
    reads += 1;
    incrCounter('recent_snapshot_reads_total', { scope });
    const messages = await loader(chatId, count, threadId);
    return { limit: count, messages };
  };

  return {
    async getRecent(chatId, count, threadId) {
      if (!Number.isSafeInteger(count) || count <= 0) return [];
      const key = keyOf(chatId, threadId);
      const cached = cache.get(key);
      if (cached && cached.limit >= count) {
        recordHit();
        return cached.messages.slice(-count);
      }
      const pending = inflight.get(key);
      if (pending && pending.limit >= count) {
        const entry = await pending.promise;
        recordHit();
        return entry.messages.slice(-count);
      }
      const promise = read(chatId, count, threadId).then(
        (entry) => {
          cache.set(key, entry);
          inflight.delete(key);
          return entry;
        },
        (err: unknown) => {
          inflight.delete(key);
          throw err;
        },
      );
      inflight.set(key, { limit: count, promise });
      const entry = await promise;
      return entry.messages.slice(-count);
    },
    peek(chatId, count, threadId) {
      if (!Number.isSafeInteger(count) || count <= 0) return [];
      const cached = cache.get(keyOf(chatId, threadId));
      return cached && cached.limit >= count ? cached.messages.slice(-count) : null;
    },
    stats: () => ({ reads, hits }),
  };
}
