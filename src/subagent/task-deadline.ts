// S03：CodeAct 任务的 deadline 账本（纯逻辑、可注入时钟）。
//
// 之前 executor 只有两个"看起来像 deadline"的数字：
//   - maxTurns = 30（轮数）
//   - timeoutMs = 120_000，但只传给 runHostCode()（单次 guest 代码执行），
//     不是任务总预算，也不是每轮 LLM 调用预算。
// 结果是单轮 LLM 慢 / 多轮叠加时，任务可以无限占住 worker，且没有可观测降级。
//
// 这个模块只负责"算还剩多少时间、该不该打点"，不碰 IO：
//   - 首条 ACK deadline：超过后注入一次提醒并记指标（不强制中断聊天）。
//   - 单轮 deadline：传给 callWithFallback({ totalTimeoutMs })（S06）。
//   - 任务总 deadline：封顶单轮与 guest 执行，到点可观测降级/有界续跑。
//
// 默认 OFF：由 CODEACT_DEADLINE_ENABLED 控制，关闭时所有方法返回"无预算"。

export interface TaskDeadlineConfig {
  enabled: boolean;
  firstAckMs: number;
  turnMs: number;
  totalMs: number;
  now?: () => number;
}

export interface TaskDeadlineSnapshot {
  enabled: boolean;
  elapsedMs: number;
  totalRemainingMs: number;
  totalExpired: boolean;
  firstAckAt: number | null;
  firstAckExceeded: boolean;
  turnRemainingMs: number | null;
}

export class TaskDeadline {
  private readonly enabled: boolean;
  private readonly firstAckMs: number;
  private readonly turnMs: number;
  private readonly totalMs: number;
  private readonly now: () => number;
  private readonly startedAt: number;
  private firstAckAt: number | null = null;
  private firstAckNudged = false;
  private turnStartedAt: number | null = null;

  constructor(config: TaskDeadlineConfig) {
    this.enabled = config.enabled;
    this.firstAckMs = Math.max(0, config.firstAckMs);
    this.turnMs = Math.max(0, config.turnMs);
    this.totalMs = Math.max(0, config.totalMs);
    this.now = config.now ?? (() => Date.now());
    this.startedAt = this.now();
  }

  get isEnabled(): boolean {
    return this.enabled;
  }

  elapsedMs(): number {
    return Math.max(0, this.now() - this.startedAt);
  }

  totalRemainingMs(): number {
    if (!this.enabled) return Number.POSITIVE_INFINITY;
    return Math.max(0, this.totalMs - this.elapsedMs());
  }

  totalExpired(): boolean {
    return this.enabled && this.elapsedMs() >= this.totalMs;
  }

  /** 首次真实发送（或首个确认）时调用；返回是否首次。 */
  markAck(at = this.now()): boolean {
    if (this.firstAckAt !== null) return false;
    this.firstAckAt = at;
    return true;
  }

  /**
   * 首条 ACK 超时只触发一次：调用方据此注入提醒并打点。
   * 已发过消息或 deadline 关闭时永不触发。
   */
  observeFirstAckDeadline(): boolean {
    if (!this.enabled || this.firstAckAt !== null || this.firstAckNudged) return false;
    if (this.elapsedMs() < this.firstAckMs) return false;
    this.firstAckNudged = true;
    return true;
  }

  /**
   * 开始新一轮：返回本轮可用预算（turnMs 与剩余总预算的较小值）。
   * deadline 关闭时返回 undefined，调用方不传 totalTimeoutMs。
   */
  beginTurn(): number | undefined {
    if (!this.enabled) return undefined;
    this.turnStartedAt = this.now();
    return this.turnRemainingMs() ?? 0;
  }

  turnRemainingMs(): number | undefined {
    if (!this.enabled || this.turnStartedAt === null) return undefined;
    const turnLeft = Math.max(0, this.turnMs - (this.now() - this.turnStartedAt));
    return Math.min(turnLeft, this.totalRemainingMs());
  }

  snapshot(): TaskDeadlineSnapshot {
    const elapsed = this.elapsedMs();
    return {
      enabled: this.enabled,
      elapsedMs: elapsed,
      totalRemainingMs: this.enabled ? Math.max(0, this.totalMs - elapsed) : Number.POSITIVE_INFINITY,
      totalExpired: this.enabled && elapsed >= this.totalMs,
      firstAckAt: this.firstAckAt,
      firstAckExceeded: this.enabled && this.firstAckAt === null && elapsed >= this.firstAckMs,
      turnRemainingMs: this.turnRemainingMs() ?? null,
    };
  }
}
