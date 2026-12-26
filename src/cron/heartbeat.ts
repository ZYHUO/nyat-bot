// ────────────────────────────────────────
// Tick 心跳调度器 — 取代 node-cron 的统一任务驱动
//
// 设计:一个 30s 哑心跳(setInterval,无时区/无 cron 解析),每跳扫任务
// 注册表,到期的派发。所有原 cron 任务迁到注册表,unified-tick 只是
// 注册表里的普通一员(每 5min 的 LLM 决策任务),不再有独立调度层。
//
// 触发模式:
//   everySec(n)   — 固定间隔(分钟级以上;秒级心跳粒度内误差 ≤30s)
//   dailyAt(h,m)  — 每天北京时间 h:m(错过窗口补跑一次,重启不漏)
//   weeklyAt(d,h,m) — 每周北京时间周 d h:m
//
// Durable 模式以 SQLite 为准;Redis lastRun 仅记录派发遥测。
//   - 间隔任务:从上次成功/跳过的实际完成时间续算,过期合并为当前一次
//   - 定点任务:当天/当周窗口已过且未跑 → 立即补跑一次
// 旧模式仍以 Redis(xxb:tick:lastrun:<name>) 的派发时间续算。
//
// 防重叠沿用 safeRun(同名任务在跑就跳过,锁握到真正 settle;
// 超时/关停发送 AbortSignal,不合作任务保持锁并标记 unknown)。
// ────────────────────────────────────────

import { env } from '../env.js';
import { logger } from '../shared/logger.js';
import { getRedis } from '../db/redis.js';
import { runWithAiWorkload } from '../ai/workload.js';
import { abandonScheduledRun, claimScheduledRun, finishScheduledRun, getScheduledCompletion, getScheduledFinishedAt, getScheduledRun, renewScheduledRun, startScheduledRun } from './scheduled-runs.js';
import type { ScheduledClaim } from './scheduled-runs.js';

export type TickTaskOutcome = { status: 'completed' | 'skipped'; reason?: string };

export type TickTask = {
  name: string;
  /** 固定间隔(秒)。与 dailyAt/weeklyAt 三选一。 */
  everySec?: number;
  /** 每天北京时间几点。 */
  dailyAt?: { hour: number; minute: number };
  /** 每周北京时间(0=周日..6=周六)。 */
  weeklyAt?: { day: number; hour: number; minute: number };
  /** 任务体；超时或关停时通过 signal 请求协作取消。 */
  run: (signal: AbortSignal) => Promise<void | TickTaskOutcome>;
  /** Only audited idempotent tasks may replay after a failed/lost attempt. */
  retrySafe?: boolean;
};

const HEARTBEAT_MS = 30_000;
const LASTRUN_KEY = (name: string) => `xxb:tick:lastrun:${name}`;

const registry: TickTask[] = [];
let _heartbeat: NodeJS.Timeout | undefined;
let _initialScan: NodeJS.Timeout | undefined;
let _scanning = false;
let _dispatchGeneration = 0;

/** Return the UTC epoch seconds for a Beijing wall-clock time on today's date. */
function bjTodayAt(hour: number, minute: number, nowSec: number): number {
  const dayStart = Math.floor((nowSec + 8 * 3600) / 86400) * 86400 - 8 * 3600;
  return dayStart + hour * 3600 + minute * 60;
}

/** Shared by dispatch and monitoring; overdue daily jobs retain their due time. */
export function nextTickDueAt(task: TickTask, nowSec: number, lastRunSec: number, activationEpochSec = 0): number | null {
  if (task.everySec !== undefined) {
    if (lastRunSec > 0) return lastRunSec + task.everySec;
    if (activationEpochSec > 0) {
      // First activation spreads background work without inventing last-run evidence.
      const hash = [...task.name].reduce((n, c) => (n * 31 + c.charCodeAt(0)) >>> 0, 0);
      return activationEpochSec + Math.min(task.everySec, 30 + hash % 900);
    }
    return nowSec;
  }
  if (task.dailyAt) {
    const due = bjTodayAt(task.dailyAt.hour, task.dailyAt.minute, nowSec);
    return Math.max(lastRunSec, activationEpochSec) < due ? due : due + 86400;
  }
  if (task.weeklyAt) {
    const day = new Date((nowSec + 8 * 3600) * 1000).getUTCDay();
    const due = bjTodayAt(task.weeklyAt.hour, task.weeklyAt.minute, nowSec);
    // With no registration/completion epoch, do not invent pre-existence work.
    if (lastRunSec === 0 && activationEpochSec === 0) return due + ((task.weeklyAt.day - day + 7) % 7) * 86400;
    let latest = due - ((day - task.weeklyAt.day + 7) % 7) * 86400;
    if (latest > nowSec) latest -= 7 * 86400;
    return Math.max(lastRunSec, activationEpochSec) < latest ? latest : latest + 7 * 86400;
  }
  return null;
}

function durableCadenceBase(task: TickTask): number {
  return task.everySec !== undefined ? getScheduledFinishedAt(task.name) : getScheduledCompletion(task.name);
}

type LastRunRead = { known: true; value: number } | { known: false };

/**
 * 非 durable 模式下读 Redis 的 lastRun。读失败 / 值损坏返回 `known: false`，
 * 不能等同于 `0`（never_run）——否则非幂等任务会被当成"从没跑过"重复派发。
 */
async function readLastRun(task: TickTask): Promise<LastRunRead> {
  try {
    const v = await getRedis().get(LASTRUN_KEY(task.name));
    if (!v) return { known: true, value: 0 };
    const parsed = Number(v);
    if (!Number.isFinite(parsed) || parsed < 0) return { known: false };
    return { known: true, value: parsed };
  } catch {
    return { known: false };
  }
}

/** 写 lastRun；返回是否可靠落账。 */
async function setLastRun(name: string, ts: number): Promise<boolean> {
  try {
    // TTL 40 天:间隔任务最长 6h,定点任务最长 7 天,40 天足够覆盖且能自清洁
    await getRedis().set(LASTRUN_KEY(name), String(ts), 'EX', 40 * 86400);
    return true;
  } catch {
    return false;
  }
}

async function scan(): Promise<void> {
  if (_scanning) return;
  _scanning = true;
  const generation = _dispatchGeneration;
  try {
    const nowSec = Math.floor(Date.now() / 1000);
    for (const task of registry) {
      try {
        if (generation !== _dispatchGeneration) return;
        if (env().DURABLE_CRON_ENABLED) {
          if (_running.has(task.name)) continue;
          const due = nextTickDueAt(task, nowSec, durableCadenceBase(task) / 1000, env().PROACTIVE_ACTIVATED_AT_SEC ?? 0);
          if (generation !== _dispatchGeneration) return;
          const claim = claimScheduledRun(task.name, due === null ? null : due * 1000, task.retrySafe === true,
            Date.now(), task.everySec === undefined ? undefined : task.everySec * 1000);
          if (claim) {
            // Dispatch telemetry must not hold a SQLite claim behind Redis's
            // offline queue; Redis is not this run's completion authority.
            try {
              if (getRedis().status === 'ready') {
                void setLastRun(task.name, nowSec).then((ok) => {
                  if (!ok) logger.warn({ name: task.name }, 'tick: lastRun telemetry write failed');
                });
              }
            } catch { /* telemetry cannot prevent a durable claim from starting */ }
            void safeRunTick(task.name, task.run, claim).catch((err: unknown) => logger.error({ err, name: task.name }, 'Scheduled task start failed'));
          }
          continue;
        }
        if (_running.has(task.name)) continue;
        const lastRun = await readLastRun(task);
        if (generation !== _dispatchGeneration) return;
        if (!lastRun.known) {
          if (task.retrySafe !== true) {
            logger.warn({ name: task.name }, 'tick: lastRun unreadable; skipping non-idempotent task');
            continue;
          }
          logger.warn({ name: task.name }, 'tick: lastRun unreadable; retry-safe task proceeding');
        }
        const next = nextTickDueAt(task, nowSec, lastRun.known ? lastRun.value : 0, env().PROACTIVE_ACTIVATED_AT_SEC ?? 0);
        if (next === null || next > nowSec) continue;
        if (generation !== _dispatchGeneration) return;
        // 先记 lastRun 再跑:防止任务跑很久期间心跳重入导致双发
        const recorded = await setLastRun(task.name, nowSec);
        if (generation !== _dispatchGeneration) return;
        if (!recorded) {
          if (task.retrySafe !== true) {
            logger.warn({ name: task.name }, 'tick: lastRun write failed; skipping non-idempotent task');
            continue;
          }
          logger.warn({ name: task.name }, 'tick: lastRun write failed; retry-safe task proceeding');
        }
        void safeRunTick(task.name, task.run);
      } catch (err) {
        logger.warn({ err, name: task.name }, 'tick: due-check failed');
      }
    }
  } finally {
    _scanning = false;
  }
}

// ── safeRun:锁握到真正 settle；超时先取消，不合作则保持锁并标记 unknown ──

const CRON_TIMEOUT_MS: Record<string, number> = {
  'model-check': 60_000,
  'daily-report': 5 * 60_000,
  'cleanup': 5 * 60_000,
  'knowledge-sync': 15 * 60_000,
  'user-profile-sync': 10 * 60_000,
  'sleep-cycle': 3 * 60_000,
  'channel-sync': 10 * 60_000,
  'memory-dream': 90_000,
  // 命令学习可路由到 mundo(深推理,单次可达 480s);放宽到 12min 免慢调用撞死 tick。
  'bot-command-learn': 12 * 60_000,
};
const DEFAULT_CRON_TIMEOUT_MS = 5 * 60_000;
const CANCELLATION_GRACE_MS = 1_000;
const DRAIN_TIMEOUT_MS = 10_000;

const _running = new Set<string>();

interface ActiveTickTask {
  name: string;
  claim?: ScheduledClaim;
  controller: AbortController;
  body: Promise<void>;
  current: TickRuntimeSnapshot;
  startedAt: number;
  renewal?: NodeJS.Timeout;
  timedOut: boolean;
  settled: boolean;
  finalized: boolean;
}

const activeRuns = new Map<string, ActiveTickTask>();
let _draining: Promise<TickDrainResult> | undefined;

export interface TickRuntimeSnapshot {
  lastStartedAt: number | null;
  lastFinishedAt: number | null;
  durationMs: number | null;
  result: 'completed' | 'skipped' | 'failed' | 'unknown' | null;
  reason: string | null;
  timedOut: boolean;
}

const snapshots = new Map<string, TickRuntimeSnapshot>();
const STATUS_KEY = (name: string) => `xxb:tick:status:${name}`;
const SAFE_REASONS = new Set(['disabled', 'no_evidence', 'cooldown', 'model_skip', 'empty_output', 'unparsed', 'llm_failed', 'not_due', 'timeout', 'shutdown']);

function saveSnapshot(name: string, value: TickRuntimeSnapshot): void {
  snapshots.set(name, value);
  try {
    const redis = getRedis();
    if (redis.status === 'ready') void redis.set(STATUS_KEY(name), JSON.stringify(value), 'EX', 40 * 86400).catch(() => {});
  }
  catch { /* Runtime metadata is best effort; a telemetry failure must not suppress the job. */ }
}

/** Explicit field projection: persisted metadata and errors never escape verbatim. */
function decodeSnapshot(raw: string | null): TickRuntimeSnapshot | null {
  if (!raw) return null;
  try {
    const d = JSON.parse(raw) as Record<string, unknown>;
    const num = (k: string) => typeof d[k] === 'number' && Number.isFinite(d[k]) && Number(d[k]) >= 0 ? Number(d[k]) : null;
    return {
      lastStartedAt: num('lastStartedAt'), lastFinishedAt: num('lastFinishedAt'), durationMs: num('durationMs'),
      result: d.result === 'completed' || d.result === 'skipped' || d.result === 'failed' || d.result === 'unknown' ? d.result : null,
      reason: typeof d.reason === 'string' && SAFE_REASONS.has(d.reason) ? d.reason : null,
      timedOut: d.timedOut === true,
    };
  } catch { return null; }
}

function clearRenewal(active: ActiveTickTask): void {
  if (active.renewal) clearInterval(active.renewal);
  active.renewal = undefined;
}

function waitForCancellation(ms: number): Promise<void> {
  return new Promise((resolve) => { setTimeout(resolve, ms); });
}

function markAbandoned(active: ActiveTickTask, reason: 'timeout' | 'shutdown'): void {
  if (active.finalized) return;
  active.finalized = true;
  clearRenewal(active);
  active.current = { ...active.current, result: 'unknown', reason, timedOut: active.timedOut };
  saveSnapshot(active.name, active.current);
  if (active.claim) abandonScheduledRun(active.claim);
  logger.error({ name: active.name, reason }, 'Tick task did not settle after cancellation; overlap lock retained');
}

async function cancelForTimeout(active: ActiveTickTask, timeoutMs: number): Promise<void> {
  if (active.settled || active.timedOut) return;
  active.timedOut = true;
  active.current = { ...active.current, lastFinishedAt: Date.now(), durationMs: Math.round(performance.now() - active.startedAt),
    result: 'failed', reason: 'timeout', timedOut: true };
  saveSnapshot(active.name, active.current);
  logger.warn({ name: active.name, timeoutMs }, 'Tick task exceeded timeout; cancellation requested');
  active.controller.abort(new Error('cron_timeout'));
  clearRenewal(active);
  await Promise.race([active.body, waitForCancellation(CANCELLATION_GRACE_MS)]);
  markAbandoned(active, 'timeout');
}

async function safeRunTick(name: string, fn: TickTask['run'], claim?: ScheduledClaim): Promise<void> {
  if (_running.has(name)) return;
  if (claim && !startScheduledRun(claim)) return;
  _running.add(name);
  const renewal = claim ? setInterval(() => {
    try {
      if (!renewScheduledRun(claim)) logger.error({ name }, 'Scheduled task lease lost; result cannot advance completion');
    } catch { logger.error({ name }, 'Scheduled task lease renewal failed'); }
  }, 20_000) : undefined;
  renewal?.unref();
  const startedAt = performance.now();
  let current: TickRuntimeSnapshot = { lastStartedAt: Date.now(), lastFinishedAt: null, durationMs: null, result: null, reason: null, timedOut: false };
  const active: ActiveTickTask = { name, claim, controller: new AbortController(), body: Promise.resolve(), current,
    startedAt, renewal, timedOut: false, settled: false, finalized: false };
  const body: Promise<void> = Promise.resolve().then(() => runWithAiWorkload('background', () => fn(active.controller.signal))).then(
    (outcome) => {
      if (active.finalized) return;
      active.finalized = true;
      clearRenewal(active);
      current = { ...active.current, lastFinishedAt: Date.now(), durationMs: Math.round(performance.now() - startedAt),
        result: active.timedOut ? 'failed' : outcome?.status === 'skipped' ? 'skipped' : 'completed',
        reason: active.timedOut ? 'timeout' : outcome?.reason && SAFE_REASONS.has(outcome.reason) ? outcome.reason : null };
      active.current = current;
      saveSnapshot(name, current);
      if (claim) {
        const transientSkip = outcome?.status === 'skipped' && ['llm_failed', 'empty_output', 'unparsed'].includes(outcome.reason ?? '');
        finishScheduledRun(claim, active.timedOut || transientSkip ? 'failed' : outcome?.status === 'skipped' ? 'skipped' : 'succeeded');
      }
      logger.debug({ name, durationMs: current.durationMs, result: current.result },
        active.timedOut ? 'Tick task settled after timeout' : 'Tick task completed');
    },
    (err: unknown) => {
      if (active.finalized) {
        logger.debug({ err, name }, 'Tick task rejected after cancellation');
        return;
      }
      active.finalized = true;
      clearRenewal(active);
      current = { ...active.current, lastFinishedAt: Date.now(), durationMs: Math.round(performance.now() - startedAt),
        result: 'failed', reason: active.timedOut ? 'timeout' : active.current.reason };
      active.current = current;
      saveSnapshot(name, current);
      if (claim) finishScheduledRun(claim, 'failed');
      logger.error({ err, name, durationMs: current.durationMs }, 'Tick task failed');
    },
  ).catch((err: unknown) => {
    // A settlement storage failure leaves the durable run recoverable/unknown.
    logger.error({ err, name }, 'Scheduled task settlement failed');
  }).finally(() => {
    active.settled = true;
    clearRenewal(active);
    _running.delete(name);
    activeRuns.delete(name);
  });
  active.body = body;
  activeRuns.set(name, active);
  saveSnapshot(name, current);
  const timeoutMs = CRON_TIMEOUT_MS[name] ?? DEFAULT_CRON_TIMEOUT_MS;
  let timer: NodeJS.Timeout | undefined;
  try {
    await Promise.race([body, new Promise<void>((resolve) => {
      timer = setTimeout(() => {
        void cancelForTimeout(active, timeoutMs).catch((err: unknown) => {
          logger.error({ err, name }, 'Tick task cancellation failed');
        }).finally(resolve);
      }, timeoutMs);
    })]);
  } finally { if (timer) clearTimeout(timer); }
}

export interface TickTaskObservation extends TickRuntimeSnapshot {
  name: string;
  registered: true;
  running: boolean;
  schedule: { everySec?: number; dailyAt?: { hour: number; minute: number }; weeklyAt?: { day: number; hour: number; minute: number } };
  lastDispatchedAt: number | null;
  nextRunAt: number | null;
  due: boolean;
  historyAvailable: boolean;
  durableState?: string;
  lastCompletedAt?: number | null;
}

export async function getTickObservations(nowMs = Date.now()): Promise<TickTaskObservation[]> {
  const tasks = [...registry];
  if (!tasks.length) return [];
  let rows: (string | null)[] = [];
  let historyAvailable = false;
  let timer: NodeJS.Timeout | undefined;
  try {
    const redis = getRedis();
    if (redis.status === 'ready') {
      rows = await Promise.race([
        redis.mget(...tasks.flatMap((task) => [LASTRUN_KEY(task.name), STATUS_KEY(task.name)])),
        new Promise<never>((_, reject) => { timer = setTimeout(() => reject(new Error('history unavailable')), 1000); }),
      ]);
      historyAvailable = true;
    }
  } catch { /* Show unknown history rather than block the monitor on Redis retries. */ }
  finally { if (timer) clearTimeout(timer); }
  return tasks.map((task, index) => {
    const rawLast = rows[index * 2];
    const last = rawLast && Number.isFinite(Number(rawLast)) ? Math.max(0, Number(rawLast)) : 0;
    const saved = decodeSnapshot(rows[index * 2 + 1] ?? null);
    const state = snapshots.get(task.name) ?? saved ?? { lastStartedAt: null, lastFinishedAt: null, durationMs: null, result: null, reason: null, timedOut: false };
    const durable = env().DURABLE_CRON_ENABLED ? getScheduledRun(task.name) : null;
    const completedAt = env().DURABLE_CRON_ENABLED ? getScheduledFinishedAt(task.name) : null;
    const cadenceBase = env().DURABLE_CRON_ENABLED ? durableCadenceBase(task) / 1000 : last;
    const knownHistory = env().DURABLE_CRON_ENABLED || historyAvailable;
    let dueAt = knownHistory ? nextTickDueAt(task, nowMs / 1000, cadenceBase, env().PROACTIVE_ACTIVATED_AT_SEC ?? 0) : null;
    if (env().DURABLE_CRON_ENABLED && task.everySec !== undefined && dueAt !== null) dueAt = Math.max(dueAt, nowMs / 1000);
    if (durable?.state === 'failed' || durable?.state === 'scheduled') dueAt = durable.available_at / 1000;
    if (durable && ['claimed', 'started', 'unknown'].includes(durable.state)) dueAt = null;
    return { ...state, name: task.name, registered: true, running: _running.has(task.name),
      schedule: { everySec: task.everySec, dailyAt: task.dailyAt, weeklyAt: task.weeklyAt },
      lastDispatchedAt: last > 0 ? last * 1000 : null,
      nextRunAt: _heartbeat && dueAt !== null ? dueAt * 1000 : null,
      due: !!_heartbeat && dueAt !== null && dueAt * 1000 <= nowMs,
      historyAvailable: knownHistory,
      ...(env().DURABLE_CRON_ENABLED ? { durableState: durable?.state ?? 'not_scheduled', lastCompletedAt: completedAt || null } : {}),
    };
  });
}

// ── 对外 API ────────────────────────────────────────────────────────────────

/** 注册任务(启动时一次性注册完)。 */
export function registerTickTask(task: TickTask): void {
  if (registry.some((t) => t.name === task.name)) {
    logger.warn({ name: task.name }, 'tick task duplicate registration, ignored');
    return;
  }
  registry.push(task);
}

/** 启动心跳。 */
export function startHeartbeat(): void {
  if (_heartbeat) return;
  _dispatchGeneration++;
  // 首扫延迟 5s:等服务初始化(Redis/bot)就绪
  _initialScan = setTimeout(() => { _initialScan = undefined; void scan(); }, 5_000);
  _heartbeat = setInterval(() => { void scan(); }, HEARTBEAT_MS);
  logger.info({ heartbeatMs: HEARTBEAT_MS, tasks: registry.length }, 'Tick heartbeat started');
}

/** 停止派发并请求取消在飞任务；未 settle 的任务仍保留防重叠锁。 */
export function stopHeartbeat(): void {
  _dispatchGeneration++;
  if (_initialScan) { clearTimeout(_initialScan); _initialScan = undefined; }
  if (_heartbeat) {
    clearInterval(_heartbeat);
    _heartbeat = undefined;
  }
  for (const active of activeRuns.values()) {
    if (!active.controller.signal.aborted) active.controller.abort(new Error('cron_shutdown'));
  }
  registry.length = 0;
  snapshots.clear();
  logger.info('Tick heartbeat stopped');
}

export interface TickDrainResult {
  drained: boolean;
  pending: string[];
  tasks: Array<Pick<TickRuntimeSnapshot, 'result' | 'reason' | 'timedOut'> & { name: string }>;
}

/** Stop dispatch, abort in-flight work, and wait no longer than the shutdown budget. */
export async function drainHeartbeat(): Promise<TickDrainResult> {
  if (_draining) return _draining;
  _draining = (async () => {
    const running = [...activeRuns.values()];
    stopHeartbeat();
    let timer: NodeJS.Timeout | undefined;
    await Promise.race([
      Promise.allSettled(running.map((active) => active.body)),
      new Promise<void>((resolve) => { timer = setTimeout(resolve, DRAIN_TIMEOUT_MS); }),
    ]);
    if (timer) clearTimeout(timer);
    for (const active of running) {
      if (!active.settled) {
        try { markAbandoned(active, active.timedOut ? 'timeout' : 'shutdown'); }
        catch (err) { logger.error({ err, name: active.name }, 'Tick task abandonment failed'); }
      }
    }
    const pending = running.filter((active) => !active.settled).map((active) => active.name);
    return { drained: pending.length === 0, pending,
      tasks: running.map((active) => ({ name: active.name, result: active.current.result,
        reason: active.current.reason, timedOut: active.timedOut })) };
  })().finally(() => { _draining = undefined; });
  return _draining;
}

/** 测试/诊断:当前注册表。 */
export function getTickRegistry(): readonly TickTask[] {
  return registry;
}

/** 测试/诊断:手动触发一次扫描。 */
export async function scanOnceForTest(): Promise<void> {
  await scan();
}

/** 兼容层:旧代码查「cron 是否已启动」。 */
export function isStarted(): boolean {
  return _heartbeat !== undefined;
}

/** env 便捷读取(注册表构建用)。 */
export function tickEnv() {
  return env();
}
