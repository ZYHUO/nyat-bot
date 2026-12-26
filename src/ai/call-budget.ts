// ────────────────────────────────────────
// 逻辑调用预算（S06）：总 deadline + attempt 上限
// ────────────────────────────────────────
//
// 一条 callWithFallback 可能包含 primary、hedge、多个 backup、在飞排队与
// 冷却等待。每个 per-attempt timeout 单独看都合理，叠加起来尾延迟不可控
// （3 跳 × 20s + 等待）。这里给整条逻辑调用一个墙钟 deadline 与真实
// provider 请求上限；两者为 0 表示关闭，保持既有行为。
//
// 与 request-budget.ts（strict 路径的 45s / 2 请求合同）独立：strict 路径
// 自己已有硬预算，不再叠加这一层。

export interface CallBudgetOptions {
  /** 整条逻辑调用的墙钟上限（ms）；0 = 不限制。 */
  deadlineMs: number;
  /** 最多真实发起的 provider 请求数（含 hedge 那一跳）；0 = 不限制。 */
  maxAttempts: number;
  /** 测试注入时钟。 */
  now?: () => number;
}

export class CallBudget {
  readonly maxAttempts: number;
  readonly deadlineAt: number | undefined;
  private readonly deadlineMs: number;
  private readonly now: () => number;
  private readonly controller = new AbortController();
  private timer: ReturnType<typeof setTimeout> | undefined;
  private attempts = 0;
  private expired = false;

  constructor(options: CallBudgetOptions) {
    this.deadlineMs = options.deadlineMs;
    this.maxAttempts = options.maxAttempts;
    this.now = options.now ?? Date.now;
    if (options.deadlineMs > 0) {
      this.deadlineAt = this.now() + options.deadlineMs;
      this.timer = setTimeout(() => {
        this.expired = true;
        this.controller.abort(new DOMException('AI call deadline exceeded', 'TimeoutError'));
      }, options.deadlineMs);
      this.timer.unref?.();
    }
  }

  /** 传给 provider 的总 deadline signal；未启用 deadline 时为 undefined。 */
  get signal(): AbortSignal | undefined {
    return this.deadlineMs > 0 ? this.controller.signal : undefined;
  }

  get attemptsUsed(): number {
    return this.attempts;
  }

  get deadlineExceeded(): boolean {
    if (this.deadlineMs <= 0) return false;
    return this.expired
      || this.controller.signal.aborted
      || (this.deadlineAt !== undefined && this.now() >= this.deadlineAt);
  }

  get attemptsExhausted(): boolean {
    return this.maxAttempts > 0 && this.attempts >= this.maxAttempts;
  }

  /** 还能不能发起新的真实请求。 */
  canAttempt(): boolean {
    return !this.deadlineExceeded && !this.attemptsExhausted;
  }

  /** 预占一次 attempt；预算不足返回 false（不消耗）。 */
  consumeAttempt(): boolean {
    if (!this.canAttempt()) return false;
    this.attempts += 1;
    return true;
  }

  /** 距离 deadline 还剩多少毫秒；未启用 deadline 时 Infinity，已过期 0。 */
  remainingMs(): number {
    if (this.deadlineMs <= 0) return Number.POSITIVE_INFINITY;
    if (this.deadlineExceeded) return 0;
    return Math.max(0, (this.deadlineAt ?? 0) - this.now());
  }

  dispose(): void {
    if (this.timer) clearTimeout(this.timer);
    this.timer = undefined;
  }
}
