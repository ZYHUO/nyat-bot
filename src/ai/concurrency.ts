import { createHash } from 'node:crypto';
import { incrCounter } from '../metrics/registry.js';
import { logger } from '../shared/logger.js';
import { AIError } from '../shared/errors.js';

// ─────────────────────────────────────────────────────────────────────
// 客户端并发闸——别把 provider 的并发限额撞爆
// ─────────────────────────────────────────────────────────────────────
//
// 2026-09-21 实测：StepFun 的限额是 **8**，我们一度打到 9-12；
// 另一家限额 **10**，我们打到 11-12。日志里
// `Rate limited: concurrency reached, current: 9, limit: 8` **529 次**、
// `current: 11, limit: 10` **146 次**——加起来 675 次白扔的调用。
//
// 而 `src/ai/` 此前**没有任何客户端侧并发控制**：heart、shadow、
// topic-scan、deep-reflection、distiller、post-task 同时开火就超。
// provider 侧返回 429 → 我们的熔断器记一次失败 → 冷却 60s → 下一批又超。
// **撞限额本身在制造它想避免的拥塞。**
//
// 做法：一个极简信号量，按 (endpoint, apiKey) 分组——同一账号共享额度，
// 不同账号各算各的（这正是 smart-group 的 diversifyByUpstream 那条规则）。
// 拿不到就排队等，不报错：等待好过被 429 后冷却一分钟。

/**
 * 每个账号同时在飞的调用上限。
 *
 * StepFun 的限额是 8、另一家 10。取 **7**：比 StepFun 的 8 少 1，
 * 给 provider 自己的内部并发留一点余量，但不再像原来的 6 那样自缚。
 *
 * 2026-09-21 round 117 从 6 调到 7。理由（round 115 实测）：
 * 上限 6 时排队 328 次、**均等 4385ms**，而调用方的 maxTimeoutMs 只有 10-20s
 * ——为了不撞 8 的限额，我们自愿只跑 75% 的容量，然后每次多等 4.4 秒。
 * 等完再跑大概率超时，**省下的限额全赔在超时里**。
 *
 * 配合 round 115 的排队上限（1500ms）一起看：那个改动已经把"等太久"换成
 * "可观测的一次 429"，那么这个上限就该贴着 provider 的真实限额走，
 * 而不是留一个我们付不起的余量。超发的代价（一次 429 + 60s 冷却）
 * 现在明确小于等待的代价（半个超时预算 + 拖慢整批 tick）。
 *
 * 导出是因为 `reply-with-tools.ts` 直接走 AI SDK 的 generateText、绕过了
 * callModel，得自己在那边 acquire。
 */
export const AI_MAX_CONCURRENCY_PER_ACCOUNT = 7;
/**
 * Queue long enough to absorb normal account contention without turning local
 * pressure into a model failure. The previous 1500ms cap expired before most
 * queued calls could be admitted and amplified saturation through the breaker.
 */
export const CONCURRENCY_MAX_WAIT_MS = 8000;

interface Bucket { active: number; waiters: Array<() => boolean>; }

const buckets = new Map<string, Bucket>();

function bucketOf(key: string): Bucket {
  let b = buckets.get(key);
  if (!b) { b = { active: 0, waiters: [] }; buckets.set(key, b); }
  return b;
}

/** 测试用：清空所有计数。 */
export function __resetConcurrencyForTest(): void {
  buckets.clear();
}

/** Normalize the per-account concurrency bucket key shared across labels. */
export function concurrencyAccountKey(endpoint: string, apiKey?: string): string {
  return `${endpoint}|${apiKey ?? ''}`;
}

function bucketLabel(key: string): string {
  return createHash('sha256').update(key).digest('hex').slice(0, 16);
}

/** 当前活跃数（测试/诊断用）。 */
export function activeConcurrency(key: string): number {
  return bucketOf(key).active;
}

function makeRelease(b: Bucket): () => void {
  let released = false;
  return () => {
    if (released) return;
    released = true;
    release(b);
  };
}

/**
 * 取一个并发位。`limit <= 0` 表示不限制。
 * 返回的 release 必须调用（放 try/finally 里）；重复调用幂等。
 */
export async function acquireConcurrency(
  key: string,
  limit: number,
): Promise<() => void> {
  if (!(limit > 0)) return () => {};
  const b = bucketOf(key);
  if (b.active < limit) {
    b.active++;
    return makeRelease(b);
  }
  // **排队时长要记账。** Use a single synchronous settlement flag so a waiter
  // can never be granted a slot after its timeout fired (preventing slot leaks).
  const queuedAt = Date.now();
  return new Promise<() => void>((resolve, reject) => {
    let settled = false;
    const waiter = (): boolean => {
      if (settled) return false;
      settled = true;
      clearTimeout(timer);
      const waitedMs = Date.now() - queuedAt;
      incrCounter('llm_concurrency_wait_ms_total', { bucket: bucketLabel(key) }, waitedMs);
      incrCounter('llm_concurrency_waits_total', { bucket: bucketLabel(key) });
      if (waitedMs > 2000) {
        incrCounter('llm_concurrency_slow_waits_total', { bucket: bucketLabel(key) });
      }
      // 被唤醒时位置已经留给本调用者了（release 里直接转交，不再检查 limit）
      resolve(makeRelease(b));
      return true;
    };
    const timer = setTimeout(() => {
      if (settled) return;
      settled = true;
      const i = b.waiters.indexOf(waiter);
      if (i >= 0) b.waiters.splice(i, 1);
      incrCounter('llm_concurrency_wait_timeout_total', { bucket: bucketLabel(key) });
      logger.warn(
        { bucket: bucketLabel(key), waitedMs: Date.now() - queuedAt, cap: CONCURRENCY_MAX_WAIT_MS },
        'concurrency gate: wait exceeded cap, refusing unbounded admission',
      );
      reject(new AIError('AI account concurrency queue timed out', 'concurrency', 'unknown', 'AI_CONCURRENCY_BUSY'));
    }, CONCURRENCY_MAX_WAIT_MS);
    timer.unref?.();
    b.waiters.push(waiter);
  });
}

function release(b: Bucket): void {
  while (b.waiters.length > 0) {
    const next = b.waiters.shift()!;
    // Skip any waiter that already timed out; only transfer slot if accepted.
    if (next()) return;
  }
  b.active = Math.max(0, b.active - 1);
}
