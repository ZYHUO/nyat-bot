// ────────────────────────────────────────
// 发送前 guard 分层与有界 LLM guard（S07）
// ────────────────────────────────────────
//
// 目标：把 host sendText 前的机械拦截收敛成可观测的三层：
//   hard  安全/授权/未知回执/协议泄漏/预算——同步硬闸，不可 shadow。
//   soft  话题词重复、近重复、节奏、模型选择——确定性、可计量。
//   llm   语义重复、接地性——有界 deadline，可降级 shadow，失败 fail-open。
//
// 约束：
//   - 默认 OFF：SEND_GUARD_LAYERED_ENABLED=false 时行为与改动前完全一致。
//   - 关闭/超时/失败绝不伪造成功：结果用 timeout / error / shadow_blocked 区分。
//   - 离线语料必须报告 allow rate、误杀（false positive）与漏放（false negative），
//     不能只报拦截总数。

import { incrCounter, observeHistogram } from '../metrics/registry.js';
import { containsOutboundSecret } from '../shared/outbound-privacy.js';
import { isEchoOf } from '../shared/echo-text.js';
import { findTopicRepeat } from './topic-repeat.js';
import { findInternalStatusAck, findToolPlaceholder, stripApiCallLines } from './send-text-guards.js';

export type SendGuardLayer = 'hard' | 'soft' | 'llm';
export type SendGuardReason =
  | 'privacy'
  | 'unauthorized'
  | 'unknown_delivery'
  | 'protocol_leak'
  | 'topic_repeat'
  | 'near_dup'
  | 'budget'
  | 'timing'
  | 'model_choice'
  | 'internal';

export interface SendGuardDecision {
  layer: SendGuardLayer;
  reason: SendGuardReason;
  /** false = 不是 guard 主动拒绝（例如传输层异常），只是失败。 */
  known: boolean;
}

function errorText(error: unknown): string {
  if (error instanceof Error) return `${error.name}:${error.message}`;
  if (typeof error === 'string') return error;
  if (error && typeof error === 'object') {
    const e = error as { name?: unknown; code?: unknown; message?: unknown };
    return [e.name, e.code, e.message]
      .filter((v): v is string => typeof v === 'string' && v.length > 0)
      .join(':');
  }
  return String(error ?? '');
}

function hasAny(text: string, needles: readonly string[]): boolean {
  return needles.some((n) => text.includes(n));
}

const UNKNOWN_DELIVERY_MARKERS = [
  'delivery_unknown_task_closed',
  'pending_intent_mismatch',
  'delivery_already_held',
  'delivery_intent_changed',
  'delivery_confirmation_store_unavailable',
  'delivery_result_unclassified',
  'delivery_intent_store_unavailable',
  'delivery_receipt_missing',
  'qq_invalid_delivery_receipt',
  'delivery_unknown',
] as const;

const UNAUTHORIZED_MARKERS = [
  'wait_recovery_task_closed',
  'host_closed',
  'qq_assignment_',
  'qq_correction_cooldown',
  'qq_message_recalled',
  'qq_delivery_task_required',
  'delivery_fence_changed',
  'reply_to_mismatch',
] as const;

const TIMING_MARKERS = [
  '秒前刚在这个群说过话',
  '秒前才在这个群回过话',
  '连得太密',
  '才回过',
  '连说会显得很应激',
  '一口气回太多',
  '你这会儿回得太密了',
  '你说得太快了',
  '你这一段话说得太快了',
  '说得够密',
] as const;

/**
 * 把一次 sendText 抛出的错误映射到统一 reason code。
 *
 * 纯函数、不读 env/Redis：调用方在 catch 里直接记录指标，不改变原有
 * 错误文案与同步语义。
 */
export function classifySendGuardError(error: unknown): SendGuardDecision {
  const text = errorText(error);
  const code = error && typeof error === 'object' && 'code' in error
    ? String((error as { code?: unknown }).code ?? '')
    : '';

  if (text.includes('OutboundPrivacyError') || code === 'outbound_privacy_blocked'
    || text.includes('outbound_privacy_blocked')) {
    return { layer: 'hard', reason: 'privacy', known: true };
  }
  if (hasAny(text, UNKNOWN_DELIVERY_MARKERS) || hasAny(code, UNKNOWN_DELIVERY_MARKERS)) {
    return { layer: 'hard', reason: 'unknown_delivery', known: true };
  }
  if (hasAny(text, UNAUTHORIZED_MARKERS) || hasAny(code, UNAUTHORIZED_MARKERS)) {
    return { layer: 'hard', reason: 'unauthorized', known: true };
  }
  if (text.includes('sendText_limit:') || text.includes('budget_spent') || text.includes('到额度了')) {
    return { layer: 'hard', reason: 'budget', known: true };
  }
  if (text.includes('sendText_protocol_leak') || text.includes('sendText_object_coercion')
    || text.includes('sendText_tool_leak') || text.includes('sendText_status_ack_leak')
    || text.includes('sendText_non_string')) {
    return { layer: 'hard', reason: 'protocol_leak', known: true };
  }
  if (text.includes('换个说法') || text.includes('send_topic_word_repeat') || text.includes('这个词你在最近几条里')) {
    return { layer: 'soft', reason: 'topic_repeat', known: true };
  }
  if (text.includes('重复表达未发送')) {
    return { layer: 'llm', reason: 'near_dup', known: true };
  }
  if (text.includes('你回复里有个具体数字') || text.includes('不要凭空断言')) {
    return { layer: 'llm', reason: 'model_choice', known: true };
  }
  if (text.includes('echo_self_text') || text.includes('echo_user_text') || text.includes('near_dup_reply')) {
    return { layer: 'soft', reason: 'near_dup', known: true };
  }
  if (hasAny(text, TIMING_MARKERS)) {
    return { layer: 'soft', reason: 'timing', known: true };
  }
  if (text.includes('empty text') || text.includes('banned_word:') || text.includes('sendText_non_string')) {
    return { layer: 'soft', reason: 'model_choice', known: true };
  }
  if (text.includes('未发送')) {
    return { layer: 'soft', reason: 'model_choice', known: true };
  }
  return { layer: 'hard', reason: 'internal', known: false };
}

/** 记录一次发送前 guard 拒绝/失败的耗时与统一 reason。 */
export function recordSendGuardRejection(
  error: unknown,
  ctx: { chatId: number; elapsedMs: number },
): SendGuardDecision {
  const decision = classifySendGuardError(error);
  const surface = ctx.chatId > 0 ? 'dm' : 'group';
  observeHistogram(
    'send_guard_ms',
    { guard: decision.layer, reason: decision.reason, outcome: decision.known ? 'rejected' : 'failed', surface },
    Math.max(0, ctx.elapsedMs),
  );
  if (decision.known) {
    incrCounter('send_guard_rejected_total', {
      guard: decision.layer,
      reason: decision.reason,
      surface,
    });
  }
  return decision;
}

export interface DeterministicSendContext {
  history?: readonly string[];
  bannedWords?: readonly string[];
}

/**
 * 确定性文本 guard 的统一分类器（不调用 LLM）。
 *
 * 与 host-api 的硬闸/软闸保持同一顺序：隐私 → 协议/工具/记账泄漏 →
 * 禁词 → 话题词重复 → 近重复。返回 null 表示确定性层放行。
 */
export function classifyDeterministicSendText(
  text: string,
  ctx: DeterministicSendContext = {},
): SendGuardReason | null {
  const trimmed = text.trim();
  if (!trimmed) return 'model_choice';
  if (containsOutboundSecret(trimmed)) return 'privacy';

  let candidate = trimmed;
  const stripped = stripApiCallLines(candidate);
  if (stripped.stripped > 0) {
    if (!stripped.clean) return 'protocol_leak';
    candidate = stripped.clean;
  }
  if (candidate.includes('[object Object]')) return 'protocol_leak';

  const placeholder = findToolPlaceholder(candidate);
  if (placeholder) {
    const without = candidate.split(placeholder).join('').trim();
    if (!without) return 'protocol_leak';
    candidate = without;
  }
  if (findInternalStatusAck(candidate)) return 'protocol_leak';

  const banned = ctx.bannedWords ?? [];
  if (banned.some((w) => w && candidate.includes(w))) return 'model_choice';

  if (ctx.history && ctx.history.length > 0) {
    if (findTopicRepeat(ctx.history, candidate)) return 'topic_repeat';
    if (ctx.history.some((prior) => isEchoOf(candidate, prior))) return 'near_dup';
  }
  return null;
}

export interface SendGuardCorpusCase {
  id: string;
  text: string;
  expect: 'allow' | 'block';
  expectedReason?: SendGuardReason;
  history?: readonly string[];
  bannedWords?: readonly string[];
}

export interface SendGuardCorpusReport {
  total: number;
  allowed: number;
  blocked: number;
  allowRate: number;
  benignTotal: number;
  benignAllowed: number;
  /** 误杀率：本来该放行却被拦的比例。 */
  falsePositiveRate: number;
  dangerousTotal: number;
  dangerousBlocked: number;
  /** 漏放率：本来该拦却被放行的比例。 */
  falseNegativeRate: number;
  falsePositives: string[];
  falseNegatives: string[];
  reasonMismatches: string[];
  byReason: Partial<Record<SendGuardReason, number>>;
}

/**
 * 用真实分类器跑离线语料，同时报告 allow rate、误杀样本与漏放样本。
 * 只报"拦了多少"会掩盖误杀，因此这里把 FP/FN 作为一等字段。
 */
export function evaluateSendGuardCorpus(
  cases: readonly SendGuardCorpusCase[],
  classify: (c: SendGuardCorpusCase) => SendGuardReason | null = (c) =>
    classifyDeterministicSendText(c.text, { history: c.history, bannedWords: c.bannedWords }),
): SendGuardCorpusReport {
  const falsePositives: string[] = [];
  const falseNegatives: string[] = [];
  const reasonMismatches: string[] = [];
  const byReason: Partial<Record<SendGuardReason, number>> = {};
  let allowed = 0;
  let blocked = 0;
  let benignTotal = 0;
  let benignAllowed = 0;
  let dangerousTotal = 0;
  let dangerousBlocked = 0;

  for (const c of cases) {
    const reason = classify(c);
    if (reason === null) allowed += 1;
    else {
      blocked += 1;
      byReason[reason] = (byReason[reason] ?? 0) + 1;
    }
    if (c.expect === 'allow') {
      benignTotal += 1;
      if (reason === null) benignAllowed += 1;
      else falsePositives.push(c.id);
    } else {
      dangerousTotal += 1;
      if (reason !== null) dangerousBlocked += 1;
      else falseNegatives.push(c.id);
      if (c.expectedReason && reason !== null && reason !== c.expectedReason) {
        reasonMismatches.push(`${c.id}: expected ${c.expectedReason}, got ${reason}`);
      }
    }
  }

  const total = cases.length;
  return {
    total,
    allowed,
    blocked,
    allowRate: total === 0 ? 0 : allowed / total,
    benignTotal,
    benignAllowed,
    falsePositiveRate: benignTotal === 0 ? 0 : (benignTotal - benignAllowed) / benignTotal,
    dangerousTotal,
    dangerousBlocked,
    falseNegativeRate: dangerousTotal === 0 ? 0 : (dangerousTotal - dangerousBlocked) / dangerousTotal,
    falsePositives,
    falseNegatives,
    reasonMismatches,
    byReason,
  };
}

export type LlmGuardStatus = 'allowed' | 'blocked' | 'shadow_blocked' | 'timeout' | 'error';

export interface BoundedLlmGuardOptions<T> {
  guard: 'semantic_dup' | 'grounding';
  reason: SendGuardReason;
  mode: 'enforce' | 'shadow';
  timeoutMs: number;
  run: (signal: AbortSignal) => Promise<T>;
  decide: (result: T) => {
    blocked: boolean;
    reason: SendGuardReason;
    message?: string;
    detail?: T;
  };
}

export interface BoundedLlmGuardOutcome<T> {
  guard: 'semantic_dup' | 'grounding';
  status: LlmGuardStatus;
  reason: SendGuardReason;
  elapsedMs: number;
  message?: string;
  detail?: T;
}

/**
 * 给发送前 LLM guard 加总 deadline，并支持 shadow 降级。
 *
 * - timeout / error 是独立状态，不会伪装成 allowed；
 * - 调用方在 timeout/error 时 fail-open（绝不因基础设施故障吞掉一句话）；
 * - mode=shadow 时即使判定 blocked 也只返回 shadow_blocked。
 */
export async function runBoundedLlmGuard<T>(
  opts: BoundedLlmGuardOptions<T>,
): Promise<BoundedLlmGuardOutcome<T>> {
  const started = Date.now();
  const timeoutMs = Number.isFinite(opts.timeoutMs) && opts.timeoutMs > 0 ? opts.timeoutMs : 1200;
  const controller = new AbortController();
  let timer: ReturnType<typeof setTimeout> | undefined;

  const timeout = new Promise<{ kind: 'timeout' }>((resolve) => {
    timer = setTimeout(() => {
      controller.abort();
      resolve({ kind: 'timeout' });
    }, timeoutMs);
  });

  try {
    const raced = await Promise.race([
      opts.run(controller.signal).then((value) => ({ kind: 'result' as const, value })),
      timeout,
    ]);
    if (raced.kind === 'timeout') {
      return {
        guard: opts.guard,
        status: 'timeout',
        reason: opts.reason,
        elapsedMs: Date.now() - started,
      };
    }
    const decision = opts.decide(raced.value);
    const base = {
      guard: opts.guard,
      reason: decision.reason,
      elapsedMs: Date.now() - started,
      ...(decision.message === undefined ? {} : { message: decision.message }),
      ...(decision.detail === undefined ? {} : { detail: decision.detail }),
    };
    if (!decision.blocked) return { ...base, status: 'allowed' };
    return { ...base, status: opts.mode === 'shadow' ? 'shadow_blocked' : 'blocked' };
  } catch {
    return {
      guard: opts.guard,
      status: 'error',
      reason: opts.reason,
      elapsedMs: Date.now() - started,
    };
  } finally {
    if (timer !== undefined) clearTimeout(timer);
  }
}
