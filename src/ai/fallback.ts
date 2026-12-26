// ────────────────────────────────────────
// Fallback chain + hedged request
// ────────────────────────────────────────

import { createHash } from 'node:crypto';
import type { AICallOptions, AICallResult, AIProviderOptions } from './types.js';
import { assertBudgetAlive, requestBudgetError, strictBudgetError, strictMaxTokens,
  STRICT_AI_DEADLINE_MS, STRICT_AI_MAX_REQUESTS, withinBudgetSignal } from './request-budget.js';
import { callModel } from './provider.js';
import { getUsage, getLabel } from './labels.js';
import { emitLlmResult, emitLlmError } from './events.js';
import { CooldownTracker } from './cooldown.js';
import { AIError } from '../shared/errors.js';
import { isCallerAbort, sleepWithAbort } from '../shared/abort.js';
import { logger } from '../shared/logger.js';
import { getRedis } from '../db/redis.js';
import { incrCounter } from '../metrics/registry.js';
import { env } from '../env.js';
import { smartGroupReorder, recordSmartGroupResult, smartGroupAutoAssign, isAutoAssignEnabled } from './smart-group.js';
import { acquireAiLease, getAiWorkload } from './workload.js';
import type { AiInFlightLease } from './workload.js';
import { AI_MAX_CONCURRENCY_PER_ACCOUNT, concurrencyAccountKey } from './concurrency.js';
import { CallBudget } from './call-budget.js';

function throwIfCallerAborted(signal: AbortSignal | undefined, labelName: string, model: string, error?: unknown): void {
  if (!isCallerAbort(signal)) return;
  throw error instanceof AIError && error.code === 'AI_ABORTED'
    ? error
    : new AIError('Aborted by caller', labelName, model, 'AI_ABORTED');
}

/**
 * round 83：403 / 账号级限流的冷却时长。
 *
 * 默认 60s / 熔断 120s 对「concurrent request limit」不够——那种限流
 * REST 解除取决于在飞的请求跑完，不是墙上时钟。实测 dshkimi 一天 570 次
 * 失败里 491 次是这个形状（86%），平均每 2.4 分钟一次循环。
 *
 * 5 分钟是折中：够长到让在飞请求跑完，又不至于一个账号被罚站半小时。
 */
const RATE_LIMIT_COOLDOWN_SEC = 300;

// round 198：**每个 model 的在飞上限**（原子的那一半）。
//
// 已验证的根因（不是假说）：1275 次 concurrent-limit 报错里，
// **178 次是"同一秒内同一个 label 被打多次"**，553 次是"同 label 间隔 <=5 秒"。
// 一条串行链不可能在同一秒内打同一个 label 两次——那只能是多个并发的
// callWithFallback（不同 chat/任务/usage）在同一刻都通过了冷却检查，然后一起发车。
//
// round 83 的冷却天生拦不住：check-then-launch 不是原子的。它只阻止
// "新的尝试"，阻止不了"已经并行发出去的那批"，而账号级并发上限是被那一批撞开的。
//
// INCR 是原子的，所以多个并发调用里只有一个能拿到最后一个坑。
// Redis 出错时放行——这是限流优化不是正确性前提（同 dedup 的 catch 放行）。
const INFLIGHT_KEY = (model: string): string => `xxb:ai:inflight:${model}`;
const INFLIGHT_TTL_SEC = 120;   // 泄漏保护：忘了 DECR 也会自己消掉
// reply 链排队顺延的轮询间隔：占坑的请求通常几秒内跑完，1 秒一轮足够快，
// 又不至于在等满上限（默认 20 秒）时把 Redis 打爆。
const INFLIGHT_QUEUE_POLL_MS = 1000;
const BREAKER_RECORDED = Symbol.for('nyatbot.ai.breakerRecorded');
const METRICS_RECORDED = Symbol.for('nyatbot.ai.metricsRecorded');

async function acquireInFlight(
  label: ReturnType<typeof getLabel>,
  timeoutMs: number | undefined,
): Promise<AiInFlightLease | null> {
  const config = env();
  const accountKey = createHash('sha256')
    .update(`${label.endpoint}|${label.apiKeys[0] ?? ''}`)
    .digest('hex');
  let accountLease: AiInFlightLease | null = null;
  try {
    if (config.AI_WORKLOAD_BUDGET_ENABLED) {
      accountLease = await acquireAiLease(getRedis(), {
        model: `account:${accountKey}`,
        workload: getAiWorkload(),
        totalLimit: AI_MAX_CONCURRENCY_PER_ACCOUNT,
        backgroundLimit: Math.max(0, AI_MAX_CONCURRENCY_PER_ACCOUNT - 1),
        timeoutMs: timeoutMs ?? 0,
      });
    } else {
      const redis = getRedis();
      if (typeof redis.incr !== 'function') {
        accountLease = { release: async () => {} };
      } else {
      const key = `xxb:ai:inflight-account:${accountKey}`;
      const n = await redis.incr(key);
      if (n <= AI_MAX_CONCURRENCY_PER_ACCOUNT) {
        if (n === 1) await redis.expire(key, INFLIGHT_TTL_SEC);
        let released = false;
        accountLease = {
          async release(): Promise<void> {
            if (released) return;
            released = true;
            try { await redis.decr(key); } catch { /* TTL fallback. */ }
          },
        };
      } else {
        await redis.decr(key);
      }
      }
    }
  } catch (err) {
    logger.warn({ label: label.name, workload: getAiWorkload(), err }, 'AI account admission unavailable');
    incrCounter('llm_account_admission_error_total', { label: label.name });
    return null;
  }
  if (!accountLease) {
    incrCounter('llm_account_cap_skipped_total', { label: label.name });
    return null;
  }

  let modelLease: AiInFlightLease | null = null;
  if (config.AI_WORKLOAD_BUDGET_ENABLED) {
    try {
      modelLease = await acquireAiLease(getRedis(), {
        model: label.model,
        workload: getAiWorkload(),
        totalLimit: config.AI_MAX_INFLIGHT_PER_MODEL,
        backgroundLimit: config.AI_MAX_BACKGROUND_INFLIGHT_PER_MODEL,
        timeoutMs: timeoutMs ?? 0,
      });
    } catch (err) {
      logger.warn({ label: label.name, workload: getAiWorkload(), err }, 'AI workload admission unavailable');
      incrCounter('llm_workload_admission_error_total', { label: label.name });
    }
  } else {
    try {
      const redis = getRedis();
      if (typeof redis.incr !== 'function') {
        modelLease = { release: async () => {} };
      } else {
        const cap = config.AI_MAX_INFLIGHT_PER_MODEL;
        const key = INFLIGHT_KEY(label.model);
        const n = await redis.incr(key);
        if (n > cap) {
          await redis.decr(key);
        } else {
          if (n === 1) await redis.expire(key, INFLIGHT_TTL_SEC);
          let released = false;
          modelLease = {
            async release(): Promise<void> {
              if (released) return;
              released = true;
              try { await redis.decr(key); } catch { /* Legacy TTL fallback. */ }
            },
          };
        }
      }
    } catch (err) {
      logger.warn({ label: label.name, err }, 'AI model admission unavailable');
      incrCounter('llm_model_admission_error_total', { label: label.name });
    }
  }

  if (!modelLease) {
    await accountLease.release().catch((err) => logger.warn({ err, label: label.name }, 'AI account lease release failed'));
    incrCounter('llm_inflight_cap_skipped_total', { label: label.name, model: label.model });
    return null;
  }

  let released = false;
  return {
    async release(): Promise<void> {
      if (released) return;
      released = true;
      // Either Redis command can stall or reject. Start both before waiting;
      // callers intentionally detach cleanup after provider settlement.
      await Promise.all([
        modelLease!.release().catch(err => logger.warn({ err, label: label.name }, 'AI model lease release failed')),
        accountLease!.release().catch(err => logger.warn({ err, label: label.name }, 'AI account lease release failed')),
      ]);
    },
  };
}

// A failed breaker reset must not discard an already paid-for response.
async function recordProviderSuccess(cooldown: CooldownTracker, model: string): Promise<void> {
  try { await cooldown.recordSuccess(model); }
  catch (err) { logger.warn({ err, model }, 'AI breaker reset failed'); }
}

/** Include provider account-queue wait in the lease's finite attempt budget. */
async function callModelWithinLeaseTimeout(
  label: ReturnType<typeof getLabel>,
  messages: AICallOptions['messages'],
  opts: NonNullable<Parameters<typeof callModel>[2]>,
): Promise<AICallResult> {
  if (!env().AI_WORKLOAD_BUDGET_ENABLED) return callModel(label, messages, opts);
  const deadline = new AbortController();
  const timer = setTimeout(() => {
    deadline.abort(new DOMException('AI attempt timed out', 'TimeoutError'));
  }, opts.timeout);
  timer.unref();
  const signal = opts.signal ? AbortSignal.any([opts.signal, deadline.signal]) : deadline.signal;
  try {
    return await callModel(label, messages, { ...opts, signal });
  } finally {
    clearTimeout(timer);
  }
}

export async function callWithFallback(options: AICallOptions): Promise<AICallResult> {
  if (!options.beforeProviderRequest) return callWithFallbackInner(options);
  const deadline = new AbortController();
  const timer = setTimeout(() => deadline.abort(), STRICT_AI_DEADLINE_MS);
  timer.unref();
  const signal = options.signal ? AbortSignal.any([options.signal, deadline.signal]) : deadline.signal;
  let consumed = 0;
  const beforeProviderRequest = async () => {
    assertBudgetAlive(signal);
    if (consumed >= STRICT_AI_MAX_REQUESTS) throw requestBudgetError('EXHAUSTED');
    consumed++; // Synchronous reservation also bounds concurrent admission.
    await options.beforeProviderRequest!(); // Durable driver CAS; no refund, including unknown outcomes.
    assertBudgetAlive(signal);
  };
  try {
    assertBudgetAlive(signal);
    return await withinBudgetSignal(callWithFallbackInner({ ...options, signal, beforeProviderRequest,
      maxTokens: strictMaxTokens(options.maxTokens), allowHedge: false, waitIfCooling: false }), signal);
  } finally { clearTimeout(timer); }
}

async function callWithFallbackInner(options: AICallOptions): Promise<AICallResult> {
  // strict 路径自带 45s / 2 请求合同（request-budget.ts），不再叠加逻辑调用预算。
  const envCfg = env();
  const strictPath = Boolean(options.beforeProviderRequest);
  const deadlineMs = strictPath ? 0 : (options.totalTimeoutMs ?? envCfg.AI_CALL_DEADLINE_MS ?? 0);
  const maxAttempts = strictPath ? 0 : (options.maxAttempts ?? envCfg.AI_MAX_ATTEMPTS_PER_CALL ?? 0);
  const budget = deadlineMs > 0 || maxAttempts > 0 ? new CallBudget({ deadlineMs, maxAttempts }) : null;
  try {
    return await callWithFallbackCore(options, budget);
  } finally {
    budget?.dispose();
  }
}

async function callWithFallbackCore(options: AICallOptions, budget: CallBudget | null): Promise<AICallResult> {
  const usage = getUsage(options.usage);
  const manualNames = [usage.label, ...usage.backups];

  // Smart Group auto-assign: 开了就忽略 .env 手动链,从全量 provider 池按
  // usage profile(tier/vision)自动选 top-N。选不出来(池空/全不符)回退手动链。
  let candidateNames = manualNames;
  if (isAutoAssignEnabled()) {
    const auto = await smartGroupAutoAssign(options.usage);
    if (auto.length > 0) candidateNames = auto;
  }

  // Smart Group: reorder candidates by health/latency/cost if enabled.
  // getLabels 由 smart-group 内部惰性 import —— 默认关闭时零开销,也不碰测试 mock。
  // 第二个参数传 usage 名：声明 respectManualOrder 的 usage（画摊子）不参与重排,
  // 否则手动链的顺序会被延迟排序翻回"最快但不会干这活"的模型。
  const smartOrderedNames = [...new Set(await smartGroupReorder(candidateNames, options.usage))];

  const cooldown = new CooldownTracker(getRedis());
  // 后台批任务(allowHedge:false)不 hedge —— 2s 后双发对延迟无感,纯翻倍账单。
  const hedgeDelayMs = options.allowHedge === false ? 0 : env().HEDGE_DELAY_MS;

  const callOpts = {
    maxTokens: options.maxTokens ?? usage.maxTokens,
    temperature: options.temperature ?? usage.temperature,
    // Per-attempt budget: callModel turns this into a FRESH AbortSignal.timeout
    // for each attempt. maxTimeoutMs lets latency-bounded callers (heart/gate)
    // cap every attempt without baking a shared timeout signal into
    // options.signal (which would poison all backups once it fires).
    timeout: options.maxTimeoutMs !== undefined
      ? Math.min(usage.timeout, options.maxTimeoutMs)
      : usage.timeout,
    signal: options.signal,
    // H4.2: usage 级 jsonMode 默认（judge/summarize 已开）——调用方显式值优先，
    // 未传时跟 usage 走。根治 stepfun 系脏 JSON（gate 529/norms 6-9/tick 同因）。
    jsonMode: options.jsonMode ?? usage.jsonMode,
    systemCachePrefix: options.systemCachePrefix,
    ...(options.beforeProviderRequest ? { beforeProviderRequest: options.beforeProviderRequest } : {}),
  };
  // 逻辑调用的总 deadline 合并进每次尝试的 signal；caller signal 仍单独用于
  // 「外部打断不 fallback」判定（deadline 的 TimeoutError 不是 caller abort）。
  if (budget?.signal) {
    callOpts.signal = options.signal ? AbortSignal.any([options.signal, budget.signal]) : budget.signal;
  }

  let budgetStopRecorded = false;
  const recordBudgetStop = (outcome: 'deadline' | 'attempts'): void => {
    if (budgetStopRecorded) return;
    budgetStopRecorded = true;
    incrCounter('llm_call_budget_total', { usage: options.usage, outcome });
  };
  const deadlineError = (): AIError => {
    recordBudgetStop('deadline');
    return new AIError('AI call deadline exceeded', 'unknown', 'unknown', 'AI_CALL_DEADLINE');
  };

  const errors: Error[] = [];
  let hedgeTriedLabel: string | undefined;
  /** 全链被冷却跳过时，最短的那个剩余冷却（秒）；0 表示没有候选被冷却跳过。 */
  let shortestCooldownSec = 0;
  /** 是否真的等过一次（等完仍全冷却时用来分开记账）。 */
  let waitedOnce = false;
  /**
   * 有候选是被**在飞上限**挡下的（不是冷却）。在飞上限没有"剩余秒数"——占坑的请求跑完就放，
   * 所以 shortestCooldownSec 对它恒为 0，下面"等一等再试"的分支永远进不去。
   * 实测：unified-tick（judge 链，十几个后台调用共用）每次到点撞上别人占满的坑，
   * 797 次里 794 次 llm_failed，日志里 skipped 的 coolingForSec 全是 0。
   */
  let blockedByInFlight = false;

  // Keep queued attempts on exactly the same failure-accounting path as the
  // initial chain: cooldowns, breaker, metrics and Smart Group must not depend
  // on whether a request was admitted immediately or after waiting for a slot.
  const recordAttemptFailure = async (
    err: unknown,
    labelName: string,
    label: ReturnType<typeof getLabel>,
  ): Promise<void> => {
    // 总 deadline 触发的 abort 不是 provider 故障：不记冷却/熔断/指标。
    if (budget?.deadlineExceeded) {
      logger.debug({ label: labelName, usage: options.usage }, 'AI call deadline exceeded — skipping failure accounting');
      return;
    }
    const error = err instanceof Error ? err : new Error(String(err));
    const marked = error as Error & { [BREAKER_RECORDED]?: boolean; [METRICS_RECORDED]?: boolean };
    const isContentRejected = error instanceof AIError && error.code === 'AI_CONTENT_REJECTED';
    if (!marked[BREAKER_RECORDED]) {
      marked[BREAKER_RECORDED] = true;
      if (isContentRejected) {
        logger.warn({ label: labelName, chatId: options.chatId, usage: options.usage, err: error.message }, 'Content rejected by safety filter, trying next provider (not counted against breaker)');
        incrCounter('llm_content_rejected_total', { label: labelName, usage: options.usage ?? 'unknown' });
      }
      if (error instanceof AIError && error.code === 'AI_RATE_LIMIT') {
        await cooldown.setCooldown(label.model);
      }
      // round 71: round 70 实测 dshkimi 的 403 已变成 access_terminated_error，
      // 但消息体仍带 concurrent request limit；保留文案判据才能命中长冷却。
      // round 182: 分级不能反过来改宽。round 83 的 403 长冷却实测把死循环从
      // 570 次/天压到可控；round 148 也量到宽正则会把普通 RPM 限流一并罚成 300s。
      // round 197: 相邻 concurrent-limit 失败有 87% 落在 300s 内，原因是
      // check-then-launch 非原子；所以冷却上架必须保留可读日志。
      // 历史普通 RPM 形状 rate.?limit / too many requests 只走短期冷却。
      const msg0 = err instanceof AIError ? err.message : '';
      if (/concurrent request limit|in-flight|concurrent requests/i.test(msg0)
        || /access_terminated_error|overloaded/i.test(msg0)) {
        await cooldown.setCooldown(label.model, RATE_LIMIT_COOLDOWN_SEC);
        logger.info({ label: labelName, model: label.model, cooldownSec: RATE_LIMIT_COOLDOWN_SEC },
          'llm: concurrent-limit cooldown armed');
      } else if (err instanceof AIError && err.code === 'AI_RATE_LIMIT') {
        incrCounter('llm_short_cooldown_total', { label: labelName });
      }
      const errCode = err instanceof AIError ? err.code : 'AI_UNKNOWN';
      const tripped = isContentRejected ? false : await cooldown.recordFailure(label.model, errCode);
      if (tripped) {
        const remaining = await cooldown.getRemainingSeconds(label.model);
        logger.warn({ label: labelName, model: label.model, errCode, breakerSec: remaining }, 'Circuit breaker tripped');
      }
    }
    if (!marked[METRICS_RECORDED]) {
      marked[METRICS_RECORDED] = true;
      if (!options.suppressMetrics) emitLlmError(options.usage, labelName, label.model, options.chatId, error);
    }
    void recordSmartGroupResult(labelName, 0, false);
    logger.warn({ label: labelName, err: error.message }, 'Label failed, trying next');
  };

  const accountedResults = new WeakSet<AICallResult>();
  const accountResult = (result: AICallResult, outcome: 'ok' | 'discarded'): void => {
    if (accountedResults.has(result)) return;
    accountedResults.add(result);
    if (!options.suppressMetrics) emitLlmResult(options.usage, result, options.chatId, outcome);
  };

  // P2 多模态:带图调用跳过明确声明 VISION=false 的 label(纯文本模型收到
  // image_url 必 400,白烧一跳还刷熔断)。undefined(未声明)照发,保持现状。
  const hasImageParts = options.messages.some(
    (m) => Array.isArray(m.content) && m.content.some((p) => p.type === 'image'),
  );

  const busyAccountBuckets = new Set<string>();

  for (let i = 0; i < smartOrderedNames.length; i++) {
    if (options.beforeProviderRequest) assertBudgetAlive(options.signal);
    if (budget?.deadlineExceeded) throw deadlineError();
    const labelName = smartOrderedNames[i]!;

    // Skip label already tried as a hedge
    if (labelName === hedgeTriedLabel) continue;

    const label = getLabel(labelName);
    const bucketKey = concurrencyAccountKey(label.endpoint, label.apiKeys[0]);
    if (busyAccountBuckets.has(bucketKey)) {
      logger.debug({ label: labelName, usage: options.usage }, 'Skipping label sharing saturated account concurrency bucket');
      continue;
    }

    if (hasImageParts && label.capabilities?.vision === false) {
      logger.debug({ label: labelName, model: label.model }, 'Skipping text-only label for image call');
      incrCounter('llm_vision_label_skipped_total', { label: labelName });
      continue;
    }

    // Skip if cooling down
    if (await cooldown.isCoolingDown(label.model)) {
      logger.debug({ label: labelName, model: label.model }, 'Skipping cooled-down model');
      // 记下最短的剩余冷却——全被跳过时用它决定要不要等一下（见函数尾部）。
      const rem = await cooldown.getRemainingSeconds(label.model).catch(() => 0);
      if (rem > 0 && (shortestCooldownSec === 0 || rem < shortestCooldownSec)) shortestCooldownSec = rem;
      continue;
    }

    if (budget && !budget.canAttempt()) {
      recordBudgetStop(budget.deadlineExceeded ? 'deadline' : 'attempts');
      if (budget.deadlineExceeded) throw deadlineError();
      break;
    }

    // Use the actual label timeout for lease expiry, including caller caps.
    const attemptOpts = attemptOptsFor(label, callOpts, options.maxTimeoutMs);
    const lease = await acquireInFlight(label, attemptOpts.timeout);
    if (!lease) {
      logger.debug({ label: labelName, model: label.model, cap: env().AI_MAX_INFLIGHT_PER_MODEL },
        'Skipping model at in-flight cap');
      incrCounter('llm_inflight_cap_skipped_total', { label: labelName, model: label.model });
      blockedByInFlight = true;
      const rem = await cooldown.getRemainingSeconds(label.model).catch(() => 0);
      if (rem > 0 && (shortestCooldownSec === 0 || rem < shortestCooldownSec)) shortestCooldownSec = rem;
      continue;
    }
    let leaseOwnedByHedge = false;

    try {
      // Hedged request: if this is the primary and there's a backup,
      // race with a delayed backup call.
      // Only skip a backup in the next iteration if it actually started.
      const hedgeAllowed = !budget || budget.maxAttempts === 0
        || (budget.maxAttempts - budget.attemptsUsed) >= 2;
      if (i === 0 && smartOrderedNames.length > 1 && hedgeDelayMs > 0 && hedgeAllowed) {
        if (budget && !budget.consumeAttempt()) {
          recordBudgetStop(budget.deadlineExceeded ? 'deadline' : 'attempts');
          if (budget.deadlineExceeded) throw deadlineError();
          break;
        }
        const hedgeLabel = getLabel(smartOrderedNames[1]!);
        leaseOwnedByHedge = true;
        const result = await hedgedCall(
          label, hedgeLabel, options.messages, callOpts, hedgeDelayMs, cooldown,
          options.rejectEmpty ?? false, options.maxTimeoutMs,
          options.usage, options.suppressMetrics ?? false, options.chatId,
          lease, () => {
            hedgeTriedLabel = hedgeLabel.name;
            if (budget) budget.consumeAttempt();
          }, recordAttemptFailure,
        );
        throwIfCallerAborted(options.signal, labelName, label.model);
        // rejectEmpty 已在 hedgedCall 内对两跳都施加;这里再兜一层,空则落到下个 backup。
        if (options.rejectEmpty && !result.content.trim()) {
          throw new AIError('Empty response', labelName, label.model, 'AI_EMPTY');
        }
        return result;
      }

      if (budget && !budget.consumeAttempt()) {
        recordBudgetStop(budget.deadlineExceeded ? 'deadline' : 'attempts');
        if (budget.deadlineExceeded) throw deadlineError();
        break;
      }
      const result = await callModelWithinLeaseTimeout(label, options.messages, attemptOpts);
      if (isCallerAbort(options.signal)) accountResult(result, 'discarded');
      throwIfCallerAborted(options.signal, labelName, label.model);
      if (options.rejectEmpty && !result.content.trim()) {
        throw new AIError('Empty response', labelName, label.model, 'AI_EMPTY');
      }
      // 成功 → 重置熔断失败计数
      await recordProviderSuccess(cooldown, label.model);
      if (isCallerAbort(options.signal)) accountResult(result, 'discarded');
      throwIfCallerAborted(options.signal, labelName, label.model);
      // 观测:落到 backup(主模型失败/被拒后换的第 i 跳)成功时记 label+usage+耗时,
      // 便于盯 fallback 命中(尤其回复链里 mundo)与其真实耗时。只在 fallback 时打。
      if (i > 0) {
        incrCounter('llm_fallback_winner_total', { usage: options.usage, attempt: i });
        logger.info(
          { usage: options.usage, label: labelName, model: label.model, attempt: i, latencyMs: result.latencyMs },
          'Fallback label used',
        );
      }
      accountResult(result, 'ok');
      // Smart Group: always record (decoupled from suppressMetrics — routing data ≠ metrics)
      void recordSmartGroupResult(labelName, result.latencyMs, true);
      return result;
    } catch (err) {
      const denied = strictBudgetError(err);
      if (denied) throw denied;
      if (options.beforeProviderRequest) assertBudgetAlive(options.signal);

      // External abort (turn interrupt) — don't fallback, surface immediately.
      // 按 reason 区分:超时引发的 abort(TimeoutError)继续走 fallback 链。
      if (isCallerAbort(options.signal)) {
        throw err instanceof AIError && err.code === 'AI_ABORTED'
          ? err
          : new AIError('Aborted by caller', labelName, label.model, 'AI_ABORTED');
      }
      // 总 deadline 到点：整条逻辑调用结束，不把超时算作 provider 失败。
      if (budget?.deadlineExceeded) throw deadlineError();
      if (err instanceof AIError && err.code === 'AI_CONCURRENCY_BUSY') {
        busyAccountBuckets.add(bucketKey);
      }
      errors.push(err instanceof Error ? err : new Error(String(err)));
      await recordAttemptFailure(err, labelName, label);
    } finally {
      // Hedge attempts own their leases until EACH provider promise settles,
      // including a loser that ignores abort after the winner has returned.
      // Cleanup is best effort: a reconnecting Redis must not hold a completed
      // model result hostage. Exact-token expiry still bounds a lost release.
      if (!leaseOwnedByHedge) void lease.release();
    }
  }

  // ── reply 链排队顺延（机主 2026-11-17 要求）──
  //
  // 第一轮一条都没真正尝试、且全部候选都是被**在飞上限**挡下（不是冷却、
  // 不是真失败）时，旧行为是直接抛 AI_ALL_FAILED——用户面向的 reply 链
  // 不传 waitIfCooling，于是回复被静默丢弃（生产实测：usage=reply 多次
  // all candidates skipped、coolingForSec 全 0）。
  //
  // 在飞挡下 ≠ provider 故障：占坑的请求跑完就放，坑位几秒内就会空出来。
  // 所以 reply / reply_tools 链在这里排队顺延：轮询等坑，拿到就真发车，
  // 宁可晚几秒也不能丢。heart/gate 等延迟敏感链不在此列，保持原快速失败。
  // 总等待由 AI_INFLIGHT_WAIT_MAX_SEC 封顶（0 = 关闭顺延）；调用方给了
  // maxTimeoutMs 时再被它封顶，取两者较小。排队中只要有候选真的发起了
  // 调用，就按正常失败路径记账并继续看同轮 backup，不再每秒重复放大。
  if (budget?.deadlineExceeded) throw deadlineError();
  if (budget?.attemptsExhausted) recordBudgetStop('attempts');

  const inflightWaitMaxSec = env().AI_INFLIGHT_WAIT_MAX_SEC ?? 20;
  if (
    errors.length === 0 && blockedByInFlight && shortestCooldownSec === 0
    && (options.usage === 'reply' || options.usage === 'reply_tools')
    && !options.beforeProviderRequest && inflightWaitMaxSec > 0
    && (!budget || (budget.canAttempt() && budget.remainingMs() > 0))
  ) {
    const queueBudgetMs = Math.min(
      inflightWaitMaxSec * 1000,
      options.maxTimeoutMs ?? Number.POSITIVE_INFINITY,
      budget?.remainingMs() ?? Number.POSITIVE_INFINITY,
    );
    const queueDeadlineMs = Date.now() + queueBudgetMs;
    logger.debug(
      { usage: options.usage, queueBudgetMs, candidates: smartOrderedNames },
      'reply chain blocked by in-flight cap only — queueing until a slot frees up',
    );
    let queueAttempted = false;
    while (Date.now() < queueDeadlineMs) {
      if (options.signal?.aborted) break;
      if (budget?.deadlineExceeded) break;
      const remainingMs = queueDeadlineMs - Date.now();
      if (remainingMs <= 0) break;
      await sleepWithAbort(Math.min(INFLIGHT_QUEUE_POLL_MS, remainingMs), budget?.signal);
      if (options.signal?.aborted || Date.now() >= queueDeadlineMs) break;
      if (budget?.deadlineExceeded) break;
      for (const labelName of smartOrderedNames) {
        if (Date.now() >= queueDeadlineMs) break;
        if (budget?.deadlineExceeded) break;
        const label = getLabel(labelName);
        if (hasImageParts && label.capabilities?.vision === false) continue;
        if (busyAccountBuckets.has(concurrencyAccountKey(label.endpoint, label.apiKeys[0]))) continue;
        if (await cooldown.isCoolingDown(label.model)) continue;
        throwIfCallerAborted(options.signal, labelName, label.model);
        if (Date.now() >= queueDeadlineMs) break;
        // 排队重试也必须占坑，不能绕过在飞上限（同下面冷却等待块的规矩）。
        const attemptOpts = attemptOptsFor(label, callOpts, options.maxTimeoutMs);
        const lease = await acquireInFlight(label, attemptOpts.timeout);
        if (!lease) {
          incrCounter('llm_inflight_cap_skipped_total', { label: labelName, model: label.model });
          continue;
        }
        if (isCallerAbort(options.signal)) {
          void lease.release();
          throwIfCallerAborted(options.signal, labelName, label.model);
        }
        if (Date.now() >= queueDeadlineMs) {
          void lease.release();
          break;
        }
        if (budget && !budget.consumeAttempt()) {
          void lease.release();
          recordBudgetStop(budget.deadlineExceeded ? 'deadline' : 'attempts');
          if (budget.deadlineExceeded) throw deadlineError();
          break;
        }
        try {
          const result = await callModelWithinLeaseTimeout(label, options.messages, attemptOpts);
          if (isCallerAbort(options.signal)) accountResult(result, 'discarded');
          throwIfCallerAborted(options.signal, labelName, label.model);
          // 空响应是真实尝试的失败，必须进入统一失败路径；不能每秒重试到
          // 排队截止，否则空回复provider会被反复放大调用。
          if (options.rejectEmpty && !result.content.trim()) {
            const empty = new AIError('Empty response', labelName, label.model, 'AI_EMPTY');
            errors.push(empty);
            queueAttempted = true;
            await recordAttemptFailure(empty, labelName, label);
            continue;
          }
          await recordProviderSuccess(cooldown, label.model);
          if (isCallerAbort(options.signal)) accountResult(result, 'discarded');
          throwIfCallerAborted(options.signal, labelName, label.model);
          accountResult(result, 'ok');
          void recordSmartGroupResult(labelName, result.latencyMs, true);
          incrCounter('llm_inflight_wait_total', { usage: options.usage, outcome: 'ok' });
          return result;
        } catch (err) {
          if (isCallerAbort(options.signal)) {
            throw err instanceof AIError && err.code === 'AI_ABORTED'
              ? err
              : new AIError('Aborted by caller', labelName, label.model, 'AI_ABORTED');
          }
          errors.push(err instanceof Error ? err : new Error(String(err)));
          queueAttempted = true;
          await recordAttemptFailure(err, labelName, label);
        } finally {
          void lease.release();
        }
      }
      // 本轮已经有真实尝试（成功/空响应/错误）就不再轮询放大；健康 backup
      // 已在同一轮继续试过，剩余失败交回最终错误路径。
      if (queueAttempted) break;
    }
    if (budget?.deadlineExceeded) throw deadlineError();
    // 等满上限仍全被挡下：记一笔，然后 fall through 到原有逻辑（冷却等待块
    // 与最终抛错保持不变）。被 signal 中断的不算 still_blocked。
    if (!queueAttempted && errors.length === 0 && !isCallerAbort(options.signal)) {
      incrCounter('llm_inflight_wait_total', { usage: options.usage, outcome: 'still_blocked' });
    }
  }

  throwIfCallerAborted(options.signal, 'unknown', 'unknown');

  // 等过但仍全冷却：结局和不抛一样是错，只是晚了十几秒。分开记才看得出值不值。
  if (waitedOnce) incrCounter('llm_wait_retry_total', { usage: options.usage, outcome: 'still_cooling' });

  const lastErr = errors.at(-1);
  if (lastErr) throw lastErr;

  // 一条都没试成，且原因全是"在冷却"→ 等最短的那个醒来再试一次。
  //
  // 2026-09-21 加。实测 awake 窗口里 `all candidates skipped by cooldown/breaker`
  // 出现 31 次（reflection 15 / vision 7 / judge 6 / summarize 3 / asi 1），
  // 被跳过的剩余冷却是 2-46 秒——**等十几秒就有一条能用了**，而旧行为是立刻失败。
  //
  // 只等一次、只等最短剩余冷却（上界 15s，别把调用方熬死）；调用方带了
  // maxTimeoutMs 的延迟敏感路径（heart/gate）不等——它们本来就该快速失败。
  // `waitIfCooling` 让后台批任务覆盖"有 maxTimeoutMs/signal 就不等"的默认——
  // 它们不怕等，却因为设了那两条而被排除在这个重试之外。
  const mayWait = !options.beforeProviderRequest
    && (options.waitIfCooling || (!options.maxTimeoutMs && !options.signal))
    && (!budget || (budget.canAttempt() && budget.remainingMs() >= 1000));
  // 被在飞上限挡下时没有剩余冷却可参照：占坑的请求通常几秒内跑完，等一小会再试一次。
  // 只对**明确声明不怕等**的调用方（waitIfCooling）开放——默认路径（没有 maxTimeoutMs/signal
  // 的调用也算 mayWait）保持原行为，不因为这条改动多等；延迟敏感路径照旧立刻失败。
  const inFlightWaitSec = blockedByInFlight && shortestCooldownSec === 0 && options.waitIfCooling ? 3 : 0;
  if ((shortestCooldownSec > 0 || inFlightWaitSec > 0) && mayWait) {
    waitedOnce = true;
    const baseWaitSec = shortestCooldownSec > 0 ? Math.min(shortestCooldownSec + 1, 15) : inFlightWaitSec;
    const waitSec = Math.min(baseWaitSec, budget ? Math.floor(budget.remainingMs() / 1000) : Number.POSITIVE_INFINITY);
    if (waitSec > 0) {
      logger.debug(
        { usage: options.usage, waitSec, candidates: smartOrderedNames },
        'all candidates cooling — waiting for the shortest to recover, then retrying once',
      );
      await sleepWithAbort(waitSec * 1000, budget?.signal);
    }
    throwIfCallerAborted(options.signal, 'unknown', 'unknown');
    if (budget?.deadlineExceeded) throw deadlineError();
    for (const labelName of smartOrderedNames) {
      if (budget?.deadlineExceeded) throw deadlineError();
      const label = getLabel(labelName);
      if (await cooldown.isCoolingDown(label.model)) continue;
      throwIfCallerAborted(options.signal, labelName, label.model);
      // 重试也要占坑：否则等完之后直接发车，会绕过在飞上限（被挡下的那批正是为了不撞账号并发上限）。
      // 占不到就跳过这个候选，由下一个候选或最终的全灭路径兜。
      const attemptOpts = attemptOptsFor(label, callOpts, options.maxTimeoutMs);
      const lease = await acquireInFlight(label, attemptOpts.timeout);
      if (!lease) {
        incrCounter('llm_inflight_cap_skipped_total', { label: labelName, model: label.model });
        continue;
      }
      if (isCallerAbort(options.signal)) {
        void lease.release();
        throwIfCallerAborted(options.signal, labelName, label.model);
      }
      if (budget && !budget.consumeAttempt()) {
        void lease.release();
        recordBudgetStop(budget.deadlineExceeded ? 'deadline' : 'attempts');
        if (budget.deadlineExceeded) throw deadlineError();
        break;
      }
      try {
        const result = await callModelWithinLeaseTimeout(label, options.messages, attemptOpts);
        if (isCallerAbort(options.signal)) accountResult(result, 'discarded');
        throwIfCallerAborted(options.signal, labelName, label.model);
        if (options.rejectEmpty && !result.content.trim()) {
          throw new AIError('Empty response', labelName, label.model, 'AI_EMPTY');
        }
        await recordProviderSuccess(cooldown, label.model);
        if (isCallerAbort(options.signal)) accountResult(result, 'discarded');
        throwIfCallerAborted(options.signal, labelName, label.model);
        accountResult(result, 'ok');
        // 记账：这个重试到底救没救回来。2026-09-21 实测它在生产里已触发 46 次
        // （MainPID 1979127），但触发次数不等于有用——等完仍全冷却的话，
        // 结局和不等一样是抛错，只是晚了十几秒。没这个计数器，"我加了个重试"
        // 和"这个重试有用"看起来一模一样。
        incrCounter('llm_wait_retry_total', { usage: options.usage, outcome: 'ok' });
        return result;
      } catch (err) {
        throwIfCallerAborted(options.signal, labelName, label.model, err);
        errors.push(err instanceof Error ? err : new Error(String(err)));
        await recordAttemptFailure(err, labelName, label).catch(error => {
          logger.warn({ err: error, label: labelName }, 'AI retry failure accounting failed');
        });
      } finally {
        void lease.release();
      }
    }
  }

  if (budget?.deadlineExceeded) throw deadlineError();

  // The cooldown retry may have actually reached a provider. Preserve its
  // error instead of reporting that every candidate was skipped.
  const retryError = errors.at(-1);
  if (retryError) throw retryError;

  // 一次都没尝试过就"全灭"——所有候选都被熔断/429 冷却跳过。
  //
  // 2026-09-21 加。这个分支此前抛的错和"每个 label 都真失败了"完全一样
  // （都是 `All labels exhausted`，label/model 都是 'unknown'），但两者的病因
  // 和处置相反：
  //   · 真失败 → 该看 provider 的 key/endpoint/额度
  //   · 全跳过 → 该等冷却过去，或者链里全是同一个模型（stepfun/stepfunjudge/
  //     stepfunvision/stepfunthink/stepfunasi 五个 label 共用 step-3.7-flash，
  //     一个熔断全死）
  // 不区分的时候，后者看起来像前者，于是一次"等 45 秒就好"的故障会被当成
  // "provider 全挂了"去查。实测触发路径：连跑几个探针把 step-3.7-flash 的
  // 熔断打满，之后 dreaming 的 4 个候选（stepfun/dsv4flash/grok43vision/grok45）
  // 全部在冷却中 → 25ms 内失败，零条 per-label 日志。
  const skipped = await Promise.all(
    smartOrderedNames.map(async (n) => {
      const l = getLabel(n);
      const remaining = await cooldown.getRemainingSeconds(l.model);
      return { label: n, model: l.model, coolingForSec: remaining };
    }),
  );
  logger.warn(
    { usage: options.usage, candidates: smartOrderedNames, skipped },
    'all candidates skipped by cooldown/breaker — nothing was attempted',
  );
  throw new AIError('All labels exhausted (all candidates cooling down)', 'unknown', 'unknown', 'AI_ALL_FAILED');
}

/** 单跳尝试参数:给有 per-label timeout/maxTokens 覆盖的 label 套上(顺序 fallback 与
 *  hedge 共用同一逻辑,修 codex #1:原来 hedge 直接用 callOpts、丢了 per-label 覆盖)。 */
function attemptOptsFor(
  label: ReturnType<typeof getLabel>,
  callOpts: AIProviderOptions,
  maxTimeoutMs: number | undefined,
): AIProviderOptions {
  if (label.timeout === undefined && label.maxTokens === undefined) return callOpts;
  return {
    ...callOpts,
    timeout: label.timeout === undefined
      ? callOpts.timeout
      : (maxTimeoutMs !== undefined ? Math.min(label.timeout, maxTimeoutMs) : label.timeout),
    maxTokens: callOpts.beforeProviderRequest ? strictMaxTokens(callOpts.maxTokens) : label.maxTokens ?? callOpts.maxTokens,
  };
}

async function hedgedCall(
  primaryLabel: ReturnType<typeof getLabel>,
  hedgeLabel: ReturnType<typeof getLabel>,
  messages: AICallOptions['messages'],
  callOpts: AIProviderOptions,
  hedgeDelayMs: number,
  cooldown: CooldownTracker,
  rejectEmpty: boolean,
  maxTimeoutMs: number | undefined,
  usage: string,
  suppressMetrics: boolean,
  chatId: number | undefined,
  primaryLease: AiInFlightLease,
  onHedgeStarted: () => void,
  onAttemptFailure: (err: unknown, labelName: string, label: ReturnType<typeof getLabel>) => Promise<void>,
): Promise<AICallResult> {
  const toError = (err: unknown) => (err instanceof Error ? err : new Error(String(err)));

  // 每一跳一个自己的 AbortController,并把调用方的 signal 合进去。
  //
  // 原实现只用 clearTimeout 取消 hedge —— 那只在"主标签 2s 内先完成"时有效。定时器一旦
  // 触发、hedge 的 fetch 已经发出,主标签随后胜出时 Promise.any 直接返回,**没有任何东西
  // 去掐掉 hedge 的请求**:它会跑到底并被 provider 完整计费。而 HEDGE_DELAY_MS 默认 2000,
  // 回复链主模型(grok-4.5, REASONING=low)的延迟远高于 2s,heart 判定也在 2-6s ——
  // 这不是边缘情况,是几乎每次都命中,等于整条链的 token 账单翻倍。
  type AttemptId = 'primary' | 'hedge';
  const controllers = new Map<AttemptId, AbortController>();
  let settledWinner: AttemptId | null = null;
  let hedgeStarted = false;
  const fulfilledResults = new Map<AttemptId, AICallResult>();
  const accountedAttempts = new Set<AttemptId>();
  const accountFulfilled = (winner: AttemptId | null): void => {
    for (const [attemptId, result] of fulfilledResults) {
      if (accountedAttempts.has(attemptId)) continue;
      accountedAttempts.add(attemptId);
      const outcome = winner === attemptId ? 'ok' : 'discarded';
      if (!suppressMetrics) emitLlmResult(usage, result, chatId, outcome);
      if (outcome === 'discarded') {
        if (hedgeStarted) incrCounter('llm_hedge_loser_discarded_total', { usage });
        logger.info(
          { usage, label: result.label, tokens: result.tokenUsage?.total },
          'Hedge loser completed anyway — tokens billed, counted as discarded',
        );
      }
    }
  };
  const abortLosers = (winner: AttemptId | null) => {
    for (const [attemptId, ac] of controllers) {
      if (attemptId !== winner) ac.abort(new Error('hedge lost the race'));
    }
  };

  // 单跳:用该 label 自己的 attemptOpts(修 #1:per-label timeout/maxTokens 覆盖);
  // rejectEmpty 时空内容视为失败**在这里 reject**(修 #1:否则 Promise.any 把空当成功,
  // heart/gate 解析失败 → fail-open pass → 吞回复)。
  const attempt = async (label: ReturnType<typeof getLabel>, lease: AiInFlightLease, attemptId: AttemptId): Promise<AICallResult> => {
    try {
      const ac = new AbortController();
      controllers.set(attemptId, ac);
      const opts = attemptOptsFor(label, callOpts, maxTimeoutMs);
      const signal = callOpts.signal
        ? AbortSignal.any([callOpts.signal, ac.signal])
        : ac.signal;
      return await callModelWithinLeaseTimeout(label, messages, { ...opts, signal }).then((r) => {
        fulfilledResults.set(attemptId, r);
        if (isCallerAbort(callOpts.signal)) {
          accountFulfilled(null);
          throwIfCallerAborted(callOpts.signal, label.name, label.model);
        }
        if (settledWinner !== null) accountFulfilled(settledWinner);
        if (rejectEmpty && !r.content.trim()) {
          accountFulfilled(null);
          throw new AIError('Empty response', label.name, label.model, 'AI_EMPTY');
        }
        return r;
      });
    } finally {
      void lease.release();
    }
  };

  // Wrap each call to handle rate-limit cooldown side-effects and normalize errors
  const primaryPromise = attempt(primaryLabel, primaryLease, 'primary').catch((err: unknown) => {
    if (isCallerAbort(callOpts.signal)) {
      return Promise.reject(err instanceof AIError && err.code === 'AI_ABORTED'
        ? err
        : new AIError('Aborted by caller', primaryLabel.name, primaryLabel.model, 'AI_ABORTED'));
    }
    // A winning hedge cancels the primary via its private controller, not
    // callOpts.signal. Transports can wrap the reason, so use race state.
    if (settledWinner === 'hedge') throw toError(err);
    return onAttemptFailure(err, primaryLabel.name, primaryLabel).then(() => Promise.reject(toError(err)));
  });

  // After hedgeDelayMs, start hedge if primary hasn't resolved yet and hedge isn't cooling down
  let cancelHedgeWait = (): void => {};
  const hedgePromise = new Promise<AICallResult>((resolve, reject) => {
    const timer = setTimeout(async () => {
      try {
        // caller 已 abort(turn 打断/关机)时不再发射 hedge——否则白烧一跳还会给 hedge label 刷熔断(P1 fix 2026-08-22)
        if (isCallerAbort(callOpts.signal)) {
          reject(new AIError('Hedge skipped (caller aborted)', 'unknown', 'unknown', 'AI_ABORTED'));
          return;
        }
        if (await cooldown.isCoolingDown(hedgeLabel.model)) {
          reject(new AIError('Hedge skipped (cooldown)', 'unknown', 'unknown', 'AI_HEDGE_FAILED'));
          return;
        }
        if (settledWinner !== null) return;
        // Acquire when the hedge actually starts, not during its delay. Denial
        // rejects only this branch; Promise.any still waits for the primary.
        const opts = attemptOptsFor(hedgeLabel, callOpts, maxTimeoutMs);
        const lease = await acquireInFlight(hedgeLabel, opts.timeout);
        if (!lease) {
          incrCounter('llm_inflight_cap_skipped_total', { label: hedgeLabel.name, model: hedgeLabel.model });
          reject(new AIError('Hedge skipped (in-flight cap)', hedgeLabel.name, hedgeLabel.model, 'AI_HEDGE_FAILED'));
          return;
        }
        if (settledWinner !== null || isCallerAbort(callOpts.signal)) {
          await lease.release();
          reject(new AIError('Hedge cancelled before start', hedgeLabel.name, hedgeLabel.model, 'AI_HEDGE_FAILED'));
          return;
        }
        hedgeStarted = true;
        incrCounter('llm_hedge_started_total', { usage });
        onHedgeStarted();
        attempt(hedgeLabel, lease, 'hedge').then((r) => {
          if (isCallerAbort(callOpts.signal)) accountFulfilled(null);
          throwIfCallerAborted(callOpts.signal, hedgeLabel.name, hedgeLabel.model);
          return r;
        }).then(resolve, (err: unknown) => {
          if (isCallerAbort(callOpts.signal)) {
            reject(err instanceof AIError && err.code === 'AI_ABORTED'
              ? err
              : new AIError('Aborted by caller', hedgeLabel.name, hedgeLabel.model, 'AI_ABORTED'));
            return;
          }
          // 2026-08-07 事故修复:hedge 输掉 race 被 abort 不是真实故障,不计熔断。
          // 原实现把输家的 abort 也 recordFailure —— k27code "Empty response"(真故障)
          // + hedge 输家 timeout(无辜)双杀,把熔断退避刷到 405s+,冻死 summarize 链,
          // deep-reflection 12 群全灭。settledWinner 非空说明已有赢家,hedge 是被掐掉的。
          if (settledWinner === null || settledWinner === 'hedge') {
            void onAttemptFailure(err, hedgeLabel.name, hedgeLabel)
              .catch(() => {})
              .finally(() => reject(toError(err)));
          } else {
            reject(toError(err));
          }
        });
      } catch (err) {
        reject(toError(err));
      }
    }, hedgeDelayMs);
    cancelHedgeWait = () => clearTimeout(timer);

    // If primary resolves before the timer fires, cancel the hedge
    primaryPromise.then(() => clearTimeout(timer), () => { /* let timer fire */ });
  });

  // Caller cancellation must settle the race immediately even when a provider
  // ignores its signal or the hedge timer has not fired yet.
  let removeAbortListener = (): void => {};
  const callerAbort = new Promise<never>((_resolve, reject) => {
    const onAbort = (): void => {
      reject(new AIError('Aborted by caller', primaryLabel.name, primaryLabel.model, 'AI_ABORTED'));
    };
    if (isCallerAbort(callOpts.signal)) onAbort();
    else callOpts.signal?.addEventListener('abort', onAbort, { once: true });
    removeAbortListener = () => callOpts.signal?.removeEventListener('abort', onAbort);
  });

  // Return whichever succeeds first; only reject if both fail
  return Promise.race([Promise.any([primaryPromise, hedgePromise]), callerAbort])
    .then((r) => {
      throwIfCallerAborted(callOpts.signal, r.label, r.model);
      // 赢家返回前先掐掉输家在飞的请求 —— 否则它跑到底并被计费。
      const winner: AttemptId = r.label === primaryLabel.name ? 'primary' : 'hedge';
      settledWinner = winner;
      abortLosers(winner);
      // 赢家成功 → 只重置赢家自己的熔断失败计数
      // (primary 失败但 hedge 赢时，primary 的计数不应被重置 —— 否则永远不熔断)
      void recordProviderSuccess(cooldown, winner === 'primary' ? primaryLabel.model : hedgeLabel.model);
      throwIfCallerAborted(callOpts.signal, r.label, r.model);
      accountFulfilled(winner);
      if (hedgeStarted) {
        incrCounter('llm_hedge_winner_total', {
          usage,
          winner: r.label === primaryLabel.name ? 'primary' : 'hedge',
        });
        logger.info(
          { winner: r.label, primary: primaryLabel.name, hedge: hedgeLabel.name },
          'Hedge raced; loser aborted',
        );
      }
      return r;
    })
    .catch((err: unknown) => {
      abortLosers(null);
      accountFulfilled(null);
      if (err instanceof AggregateError && err.errors.length > 0) {
        throw err.errors[0];
      }
      throw err;
    })
    .finally(() => {
      cancelHedgeWait();
      removeAbortListener();
    });
}
