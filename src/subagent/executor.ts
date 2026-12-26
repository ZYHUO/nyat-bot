import { assertPendingIntentCurrent, pendingIntentEnabled, settlePendingIntent } from '../meta/pending-intent.js';
import { callWithFallback } from '../ai/fallback.js';
import { getContextEngine } from '../context-engine/index.js';
import { env } from '../env.js';
import { cognitiveReceiptsEnabledFor, recordActionReceipt } from '../agent/cognitive-receipts.js';
import { buildRootCorrelationKey } from '../agent/cognitive-correlation.js';
import { behaviorEvolutionEnabledFor, collectBehaviorProposalFromTaskSummary } from '../agent/behavior-proposal-collector.js';
import { logger } from '../shared/logger.js';
import { getGlobalState } from '../meta/global-state.js';
import type { DispatchTask } from '../meta/types.js';
import { isTaskWaitRecoveryCurrent } from '../meta/wait-recovery-fence.js';
import { createHostApi, type HostApi } from './host-api.js';
import { collectPromptInputs } from './prompt-inputs.js';
import { createRecentSnapshot } from './recent-snapshot.js';
import { sendChatAction } from '../bot/sender/telegram.js';
import { randomUUID } from 'node:crypto';
import { persistCodeActTask } from './task-store.js';
import { loadCheckpoint, saveCheckpoint, registerAgentChat, unregisterAgentChat, clearCheckpoint, retireHeldCheckpointTask } from '../agent/checkpoint.js';
import type { CheckpointRejectionReason } from '../agent/checkpoint.js';
import { drainInterrupts, isHardStop } from '../agent/interrupts.js';
import { clipHeadTail, compactHistory, restoreMessagesFromCompacted } from '../agent/compaction.js';
import { persistDigest } from '../meta/session-digest.js';
import { emitTaskRuntimeEvent } from '../agent/task-runtime-events.js';
import { createDebt, resolveOpenDebtsByTaskWithEvidence } from '../agent/cognitive-debts.js';
import { executeIsolatedCode } from '../sandbox/codeact/runner.js';
import { CODEACT_CAPABILITY_METHODS, selectCodeActCapabilities } from '../sandbox/codeact/capabilities.js';
import { assembleCodeActPromptParts, codeActMethodsForChat } from './capability-prompt.js';
import { buildSubagentPromptProviders } from './prompt-assembly.js';
import { checkCodeActTaskActivation, holdCodeActTask } from './activation-policy.js';
import { findMessageRef, isPlatformInternalId } from '../platform/identity-store.js';
import { assertOneBotAssignmentTask, OneBotAssignmentError, type OneBotAssignment } from '../platform/onebot-assignment-store.js';
import { DELIVERY_UNKNOWN_SUMMARY, holdUnknownCodeActDelivery, isCodeActDeliveryHeld, isUnknownPlatformDelivery } from './delivery-hold.js';
import { beginBackgroundTask, finishBackgroundTask, isBackgroundTask, assertBackgroundTaskCurrent, type BackgroundRun } from '../agent/background-publication.js';
import { LocalCodeActQueue } from './local-queue.js';
import { _resetCodeActLifecycleForTest, isCodeActDraining, registerLocalCodeActLifecycle, trackCodeActAdmission } from './work-lifecycle.js';
import { incrCounter, observeHistogram } from '../metrics/registry.js';
import { TaskDeadline } from './task-deadline.js';
import { BEIJING_TZ } from '../shared/beijing-time.js';
import { buildFailsafeSystemPrompt, buildFailsafeUserPrompt, classifyFailsafe } from './failsafe-policy.js';
import { EXECUTOR_SYSTEM } from './executor-system.js';

/** Telegram typing 约 5s 过期；CodeAct 多轮期间持续刷新。 */
function startTypingHeartbeat(chatId: number): () => void {
  let stopped = false;
  const pulse = () => {
    if (stopped) return;
    void sendChatAction(chatId, 'typing');
  };
  pulse();
  const timer = setInterval(pulse, 4000);
  return () => {
    stopped = true;
    clearInterval(timer);
  };
}


export { EXECUTOR_SYSTEM };


function extractJs(text: string): string | null {
  const m = text.match(/```(?:js|javascript)?\s*([\s\S]*?)```/i);
  return m?.[1]?.trim() || null;
}

/**
 * 工具返回值 → 喂给模型的字符串。
 *
 * host 的发送类工具用 `makeSendAck` 返回**带自定义字符串化**的对象，人话回执全挂在
 * `toString`/`Symbol.toPrimitive` 上（"text_sent#123"、"file_sent:x.png#45"、
 * "file_send_failed:原因…"）。`JSON.stringify` 会跳过函数和符号键，压成
 * `{"messageId":123}`——模型收到的等于空话。2026-09-19 实测：sendText 连发 6 条
 * 同义问候，模型却看不到「你 5 秒前刚发过一条」的回执注记，正是这一行把注记吃掉。
 * 所以：有自定义字符串化的对象优先 String()；普通数据（数组/普通对象）才 JSON。
 */
export function stringifyToolResult(out: unknown): string {
  if (out === undefined) return 'ok';
  if (typeof out === 'string') return out;
  if (out === null) return 'null';
  if (typeof out === 'object' && !Array.isArray(out)) {
    const o = out as Record<string | symbol, unknown>;
    if (typeof o[Symbol.toPrimitive] === 'function') return String(out);
    // 自有/原型上的自定义 toString（普通对象的 toString 来自 Object.prototype）
    const proto = Object.getPrototypeOf(out) as object | null;
    const custom =
      Object.prototype.hasOwnProperty.call(out, 'toString') ||
      (proto !== null &&
        proto !== Object.prototype &&
        typeof (proto as { toString?: unknown }).toString === 'function');
    if (custom) return String(out);
  }
  if (typeof out === 'number' || typeof out === 'boolean') return String(out);
  return JSON.stringify(out);
}

async function runHostCode(
  code: string,
  host: HostApi,
  opts: { isClosed: () => boolean; onTimeout: () => void; timeoutMs?: number; methods?: readonly string[] },
): Promise<{ ok: boolean; output: string }> {
  const timeoutMs = opts.timeoutMs ?? env().CODEACT_TIMEOUT_MS;
  try {
    const { value: out, logs } = await executeIsolatedCode(
      code, selectCodeActCapabilities(host, opts.methods ?? CODEACT_CAPABILITY_METHODS),
      { timeoutMs, isClosed: opts.isClosed, onTimeout: opts.onTimeout },
    );
    // Model often skips await on sendText before endTask — drain those first.
    await host.runtime.flushBookkeeping();
    if (opts.isClosed()) {
      return { ok: false, output: 'codeact_timeout' };
    }
    let output = stringifyToolResult(out);
    // 「只回 ok」机制修复：查询类工具结果被调了但没 return → host 留了摘要，捡回来
    // 给它看（2026-08-21 goal_2：搜到 1247 字却报「工具只回 ok，办不到」）。
    if (out === undefined) {
      const unviewed = host.runtime.drainUnviewedResults?.() ?? [];
      if (unviewed.length) {
        output =
          'ok\n\n（注意：你刚才调用了查询工具但没 return 结果——不 return 等于白调。' +
          '这次帮你捡回来了，下次一律 return：\n- ' +
          unviewed.join('\n- ') +
          '）';
      }
    }
    if (logs.length) output += '\n\n' + logs.join('\n');
    return { ok: true, output };
  } catch (err) {
    await host.runtime.flushBookkeeping().catch(() => undefined);
    return { ok: false, output: err instanceof Error ? err.message : String(err) };
  }
}

/** Test helper — 沙盒全局注入回归测试用（2026-08-19 chats/goals 漏注入事故）。 */
export const runHostCodeForTest = runHostCode;

/** In-process fallback queue (BullMQ down / tests). Per-chat serial + global cap. */
const localQueue = new LocalCodeActQueue({
  concurrency: () => env().CODEACT_CONCURRENCY,
  claim: async task => {
    const { tryMarkCodeActActive } = await import('./task-store.js');
    return tryMarkCodeActActive(task.chatId, task.id);
  },
  run: runCodeActTask,
  release: async task => {
    const { clearCodeActActive } = await import('./task-store.js');
    await clearCodeActActive(task.chatId, task.id, { throwOnError: true });
  },
  failed: (task, err) => logger.warn({ err, taskId: task.id }, 'local CodeAct failed'),
});
registerLocalCodeActLifecycle(localQueue);

export function enqueueSubagentTaskLocal(task: DispatchTask): void {
  if (isCodeActDraining()) throw new Error('codeact_draining');
  localQueue.enqueue(task);
}

/** Public enqueue — prefers durable BullMQ. */
export function enqueueSubagentTask(task: DispatchTask): void {
  void trackCodeActAdmission(async () => {
    try {
      const { enqueueCodeActJob } = await import('./queue.js');
      await enqueueCodeActJob(task);
    } catch (err) {
      if (isCodeActDraining()) throw err;
      logger.warn({ err, taskId: task.id }, 'CodeAct enqueue path failed — local');
      enqueueSubagentTaskLocal(task);
    }
  }).catch(err => logger.warn({ err, taskId: task.id }, 'CodeAct enqueue rejected'));
}

import { getExecutionAudit } from '../agent/execution-audit.js';
import { saveTaskEvidence } from '../agent/task-evidence-store.js';

function recordTaskTerminalReceipt(task: DispatchTask, endSummary: string): void {
  if (!cognitiveReceiptsEnabledFor(task.chatId)) return;
  const quoteId = task.quoteMessageIds?.[0];
  const rootKey = buildRootCorrelationKey({
    ...(task.cognitiveAnchorEventId ? { anchorEventId: task.cognitiveAnchorEventId } : {}),
    chatId: task.chatId,
    ...(quoteId !== undefined && quoteId > 0 ? { messageId: quoteId } : {}),
    taskId: task.id,
  });
  const stage = task.status === 'done' ? 'acked' : task.status === 'failed' ? 'failed' : 'unknown';
  recordActionReceipt({
    ...(rootKey ? { rootKey } : {}),
    scope: { visibility: 'chat', chatId: task.chatId },
    actionId: `codeact_task:${task.id}`,
    kind: 'codeact_task',
    stage,
    reason: (endSummary || task.status).slice(0, 240),
    taskId: task.id,
    ...(quoteId !== undefined && quoteId > 0 ? { messageId: quoteId } : {}),
  });
}

export async function runCodeActTask(task: DispatchTask): Promise<void> {
  const activation = checkCodeActTaskActivation(task);
  if (!activation.allowed) {
    await holdCodeActTask(task, activation.reason);
    return;
  }
  let qqAssignment: OneBotAssignment | null = null;
  try {
    qqAssignment = assertOneBotAssignmentTask(task, { executionStart: true });
    if (qqAssignment) {
      // An assignment starts in the destination's context. A copied controller
      // quote, pending input, checkpoint or private intent is never its authority.
      if ((task.pendingIntent && (task.pendingIntent.chatId !== task.chatId
        || task.pendingIntent.senderId !== task.targetUserId || task.pendingIntent.threadId !== 0))
        || task.pendingUserInput?.length || task.messageThreadId !== undefined
        || [...(task.quoteMessageIds ?? []), ...(task.relatedQuoteIds ?? [])].some(id => !findMessageRef(task.chatId, id))) {
        throw new OneBotAssignmentError('foreign_context');
      }
    }
  } catch (error) {
    const code = error instanceof OneBotAssignmentError ? error.code : 'store_unavailable';
    if (code === 'store_unavailable' || code === 'task_binding_mismatch') {
      // A queued copy whose binding cannot be verified has no authority over
      // the durable task with the same ID, even if it claims a Telegram chat.
      try { await holdCodeActTask(task, code === 'store_unavailable' ? 'task_scope_unavailable' : 'task_scope_invalid'); }
      catch { logger.warn({ taskId: task.id, chatId: task.chatId, code }, 'Assignment scope hold deferred; no task executed'); }
      return;
    }
    task.status = 'failed'; task.waitingForUser = false;
    task.resultSummary = code === 'held' || code === 'pending_reservation'
      ? DELIVERY_UNKNOWN_SUMMARY : `failed_qq_assignment_${code}`;
    if (task.resultSummary === DELIVERY_UNKNOWN_SUMMARY) await holdUnknownCodeActDelivery(task.id, task.chatId, code);
    await persistCodeActTask(task);
    return;
  }
  if (!await isTaskWaitRecoveryCurrent(task)) {
    task.status = 'failed'; task.resultSummary = 'failed_input_superseded'; task.waitingForUser = false;
    getGlobalState().putTask(task); await persistCodeActTask(task);
    return;
  }
  let checkpointReason: CheckpointRejectionReason = 'checkpoint_invalid';
  const checkpoint = task.checkpointKey
    ? await loadCheckpoint(task.checkpointKey, task, reason => { checkpointReason = reason; }) : null;
  if (task.checkpointKey && !checkpoint) {
    try {
      await holdCodeActTask(task, checkpointReason);
      const retired = await retireHeldCheckpointTask(task, checkpointReason);
      if (retired) {
        const state = getGlobalState();
        const cached = state.getTask(task.id);
        // A same-ID task for another conversation or a newer segment has no
        // relationship to this rejected checkpoint. Leave that cache untouched.
        if (!cached || (cached.chatId === retired.chatId && cached.createdAt === retired.createdAt
          && cached.checkpointKey === retired.checkpointKey
          && (cached.messageThreadId ?? 0) === (retired.messageThreadId ?? 0))) state.putTask(retired);
        Object.assign(task, retired);
      }
    } catch {
      // Failed archival must not execute or fall through generic queue failure
      // cleanup, which cannot establish ownership of a same-ID durable task.
      logger.warn({ taskId: task.id, chatId: task.chatId }, 'Checkpoint hold deferred; no task executed');
    }
    return;
  }
  if (isPlatformInternalId(task.chatId)) {
    const { isOneBotMessageRecalled } = await import('../platform/onebot-notices.js');
    const ids = [...(task.quoteMessageIds ?? []), ...(task.relatedQuoteIds ?? []),
      ...(task.pendingUserInput ?? []).flatMap(input => input.messageId === undefined ? [] : [input.messageId])];
    if (ids.some(id => isOneBotMessageRecalled(task.chatId, id))) {
      task.status = 'failed';
      task.resultSummary = 'failed_qq_message_recalled';
      task.waitingForUser = false;
      await persistCodeActTask(task);
      return;
    }
  }
  if (await isCodeActDeliveryHeld(task.id)) {
    task.status = 'failed';
    task.resultSummary = DELIVERY_UNKNOWN_SUMMARY;
    task.waitingForUser = false;
    await persistCodeActTask(task);
    logger.warn({ taskId: task.id }, 'CodeAct replay held after unknown delivery');
    return;
  }
  const background = isBackgroundTask(task);
  if ((task.segment ?? 0) === 0 && Number.isFinite(task.createdAt)) {
    observeHistogram('codeact_queue_ms', {
      surface: task.chatId > 0 ? 'dm' : 'group',
      lane: background ? 'background' : 'foreground',
    }, Math.max(0, Date.now() - task.createdAt));
  }
  let backgroundRun: BackgroundRun | undefined;
  if (background || (env().BACKGROUND_PUBLICATION_ENABLED && /^(?:goal_\d+_|selfplay_|dreaming_)\d+_\d+$/.test(task.id))) {
    try { backgroundRun = beginBackgroundTask(task); }
    catch {
      task.status = 'failed'; task.resultSummary = 'failed_background_admission_held';
      task.publicationOutcome = {state:'suppressed',reason:'background_admission_held'};
      await persistCodeActTask(task); return;
    }
  }
  // S03：任务级 deadline（默认 OFF）。放在 host 之前，prompt 准备时间也算进总预算。
  const deadlineSurface = task.chatId > 0 ? 'dm' : 'group';
  const deadlineLane = background ? 'background' : 'foreground';
  const deadline = new TaskDeadline({
    enabled: !!env().CODEACT_DEADLINE_ENABLED,
    firstAckMs: env().CODEACT_FIRST_ACK_DEADLINE_MS ?? 15_000,
    turnMs: env().CODEACT_TURN_DEADLINE_MS ?? 30_000,
    totalMs: env().CODEACT_TASK_DEADLINE_MS ?? 180_000,
  });
  let taskDeadlineRecorded = false;
  const recordTaskDeadlineExceeded = (message: string): void => {
    if (taskDeadlineRecorded) return;
    taskDeadlineRecorded = true;
    incrCounter('codeact_deadline_exceeded_total', {
      kind: 'task',
      surface: deadlineSurface,
      lane: deadlineLane,
    });
    logger.warn(
      { taskId: task.id, chatId: task.chatId, elapsedMs: deadline.elapsedMs(), turns: task.totalTurns },
      message,
    );
  };
  if (checkpoint) {
    // Restore budgets before constructing the host, which snapshots maxTextSends.
    task.totalTurns = Math.max(task.totalTurns ?? 0, checkpoint.totalTurns);
    task.sendsUsed = Math.max(task.sendsUsed ?? 0, checkpoint.sendsUsed ?? 0);
  }
  const state = getGlobalState();
  task.status = 'running';
  task.waitingForUser = false;
  state.putTask(task);
  await persistCodeActTask(task);
  emitTaskRuntimeEvent({
    kind: 'task_started',
    taskId: task.id,
    chatId: task.chatId,
    segment: task.segment,
    cognitiveAnchorEventId: task.cognitiveAnchorEventId,
  });

  // CGM 叙事流:dispatch 事件本身也是一条 digest("派 X 去 chat Y")。
  // 埋点放在 executor 任务起点而不是 meta-api.ts —— meta-api 归另一 workstream,
  // 且 BullMQ/本地两条 enqueue 路径最终都汇入 runCodeActTask,单点全覆盖。
  // 续跑段(segment>0)不重复写;flag 关 / 失败时 persistDigest 内部静默。
  if ((task.segment ?? 0) === 0) {
    persistDigest({
      kind: 'dispatch',
      sourceChatId: task.chatId,
      taskId: task.id,
      text: `dispatched task ${task.id} to chat ${task.chatId}: ${task.contentDirection.slice(0, 120)}`,
    });
  }

  let endSummary = '';
  let ended = false;
  let closed = false;
  let deliveryUnknown = false;
  const checkInputRevision = (): boolean => {
    if (deliveryUnknown) return false; // Unknown receipts retain their stricter hold.
    if (qqAssignment) try { assertOneBotAssignmentTask(task); }
    catch (error) {
      const code = error instanceof OneBotAssignmentError ? error.code : 'store_unavailable';
      ended = true;
      endSummary = code === 'exhausted' && host.runtime.didSendText() && !endSummary.startsWith('failed_qq_assignment_')
        ? 'qq_assignment_delivered' : `failed_qq_assignment_${code}`;
      task.waitingForUser = false; task.waitingReason = undefined;
      return false;
    }
    try {
      assertPendingIntentCurrent(task.pendingIntent);
      if (backgroundRun) assertBackgroundTaskCurrent(backgroundRun);
      return true;
    }
    catch {
      ended = true; endSummary = background ? 'failed_background_cancelled' : 'failed_input_superseded';
      task.waitingForUser = false; task.waitingReason = undefined;
      return false;
    }
  };

  const closeUnknownDelivery = async (code: string): Promise<void> => {
    deliveryUnknown = true;
    closed = true;
    ended = true;
    endSummary = DELIVERY_UNKNOWN_SUMMARY;
    task.status = 'failed';
    task.resultSummary = DELIVERY_UNKNOWN_SUMMARY;
    task.waitingForUser = false;
    try { await holdUnknownCodeActDelivery(task.id, task.chatId, code); }
    finally { await persistCodeActTask(task); }
  };

  // Self-play: sandbox-only (0 delivery). Goal-check: at most one report bubble.
  const isSelfPlay = task.contentDirection.includes('[selfplay]');
  const isGoalCheck = /\[goal:\d+\]/.test(task.contentDirection);
  const segment = task.segment ?? 0;

  // Ensure we always have a reply anchor in groups: quotes → parse from direction → none.
  let replyAnchor = task.quoteMessageIds?.[0];
  if ((!replyAnchor || replyAnchor <= 0) && !qqAssignment) {
    const m = task.contentDirection.match(/#(\d{1,12})/);
    if (m?.[1]) replyAnchor = Number(m[1]);
  }
  // 2026-08-22: 不再改写 task.quoteMessageIds——多元素 quotes(burst 分人各回各的)
  // 必须原样传给 host 白名单, 否则模型引用第 2 个 id 会撞 reply_to_mismatch。
  // replyAnchor 只作为 defaultReplyTo(首气泡兜底锚点)。
  if (!replyAnchor && task.chatId < 0) {
    // goal/self-play 等自主任务没有消息触发源，天然没锚点——不是异常，别刷 warn。
    if (isSelfPlay || isGoalCheck) {
      logger.debug({ taskId: task.id, chatId: task.chatId }, 'CodeAct: no reply anchor for group task');
    } else {
      logger.warn({ taskId: task.id, chatId: task.chatId }, 'CodeAct: no reply anchor for group task');
    }
  }

  // 长任务实时干预(P1):任务**一开始**就注册 chat→task 索引 —— 原来只在续跑时
  // 注册,首段 30 轮/120s 内用户消息会重复 dispatch 新任务,喊停/问进度永远到不了。
  // self-play/goal-check 不注册:后台任务不该劫持该 chat 的正常消息流。
  const interruptible = !background && !qqAssignment && !isSelfPlay && !isGoalCheck;
  if (interruptible) {
    await registerAgentChat(task.chatId, task.id);
  }

  // 普通 CodeAct 也承载闲聊回复。运行时不替模型播报任务阶段；模型
  // 自己判断何时有值得告诉用户的发现、阻塞、澄清或部分结果。

  // ── 发送预算：每任务，不是每段 ────────────────────────────────────────
  // 2026-09-21 实测：self_replies 里 1555 个任务共 2965 次投递，其中 5% 的任务
  // （≥6 条）占了 20% 的量；最差的一个 46 秒发了 12 条。分布恰好在 6 条处跳变
  // （31 → 51），而 6 正是 maxTextSends —— 说明它在拦，只是**每段归零**。
  // AGENT_MAX_SEGMENTS 默认 10，所以真实上限是 60 条/任务。
  //
  // 修法：sendsUsed 记在 task 上跨段累计，每段只发"剩余的额度"。
  const sendBudget = background ? 0 : isSelfPlay || isGoalCheck ? 1
    : Math.min(env().AGENT_TASK_SEND_BUDGET, qqAssignment?.mode === 'once' ? 1 : isPlatformInternalId(task.chatId) ? 3 : Number.POSITIVE_INFINITY);
  const sendLeft = (): number => Math.max(0, sendBudget - (task.sendsUsed ?? 0));

  // S04：一次任务只建一个 recent 快照 —— prompt 组装（80 / 回退 120）、发送前守卫
  // 与发送后实时学习共用同一份上下文，既少读几次 Redis/NyatDB，也保证守卫看到
  // 的正是模型当时看到的那一版。
  const recentSnapshot = createRecentSnapshot(async (cid, count, tid) => {
    const { getRecent } = await import('../pipeline/context/manager.js');
    return getRecent(cid, count, tid);
  }, 'codeact');

  const host = createHostApi(task.chatId, {
    recentSnapshot,
    backgroundRun,
    pendingIntent: task.pendingIntent,
    waitRecovery: task.waitRecovery,
    taskId: task.id,
    qqAssignmentId: task.qqAssignmentId,
    targetUserId: task.targetUserId,
    acceptance: task.acceptance,
    priorAudit: task.audit,
    defaultReplyTo: replyAnchor && replyAnchor > 0 ? replyAnchor : undefined,
    quoteIds: task.quoteMessageIds,
    relatedQuoteIds: task.relatedQuoteIds,
    isClosed: () => closed,
    onDeliveryUnknown: closeUnknownDelivery,
    onAssignmentDenied: (code) => { ended = true; endSummary = `failed_qq_assignment_${code}`; },
    onEnd: (summary) => {
      if (deliveryUnknown || endSummary.startsWith('failed_qq_assignment_')) return;
      ended = true;
      endSummary = summary;
    },
    maxTextSends: sendLeft(),
    onSend: () => {
      task.sendsUsed = (task.sendsUsed ?? 0) + 1;
      if (deadline.markAck()) {
        observeHistogram('codeact_first_ack_ms', {
          surface: deadlineSurface,
          lane: deadlineLane,
        }, deadline.elapsedMs());
      }
    },
    // 2026-08-19 自主性修复：self-play 不再禁言——做完有意思可以分享一句(+一个产物文件)，
    // 没意思仍安静 endTask（原 maxText/File=0「私下练习」让自玩完全不可见）。
    maxFileSends: isSelfPlay ? 1 : undefined,
    messageThreadId: task.messageThreadId,
    cognitiveAnchorEventId: task.cognitiveAnchorEventId,
    ingressAt: task.ingressAt,
  });

  const audit = getExecutionAudit(host)!;
  const engine = getContextEngine(`subagent:${task.chatId}`);
  // ── prompt 准备（并行化，依赖图见 subagent/prompt-inputs.ts） ──────────
  // 2026-09-22 段⑤整治：原先是 ~20 个串行 await（recentContext / getRecent /
  // memory block / relationship / workspace / grounding 轮询…），p50 793ms。
  // 现在按依赖图并发：互不依赖的一段全部 Promise.all，只有 getRecent →
  // targetBlock → {memoryBlock, workspace} 保持先后。每段 fail-soft 语义不变
  // （任一环节抛异常只把自己降级为空串，executor 照常拿到 prompt）。
  // grounding 只做单次 take 不轮询（撤销理由见 meta/grounding.ts 头注记）。
  const promptPrepareStartedAt = Date.now();
  const inputs = await collectPromptInputs({
    task,
    host,
    isSelfPlay,
    replyAnchor,
    executorSystem: EXECUTOR_SYSTEM,
    recentSnapshot,
  });
  const {
    stableSystemPrompt: baseSystemPrompt,
    dynamicSystemPrompt,
    injectedExperienceIds,
    injectedSkillIds,
    injectedPolicyIds,
  } = inputs;

  // 证据延迟到达（outcome 最长 10 分钟后结算），到时内存里的 injectedSkillIds 早没了——
  // 把「这个任务 prompt 里有哪些 skill」落盘，才能在 host 证据升级时给它们记功。
  if (injectedSkillIds.length > 0) {
    void import('../agent/skills.js')
      .then(({ recordSkillInjections }) => recordSkillInjections(task.id, injectedSkillIds))
      .catch(() => { /* non-critical */ });
  }

  // Unified CodeAct: 30 turns, 120s timeout, 4000 maxTokens — model decides chat vs work
  const maxTurns = 30;
  const timeoutMs = 120_000;

  // 长时间 Agent 循环：段号 + checkpoint 恢复 + 用户 interrupt 注入。
  const loopEnabled = env().AGENT_LOOP_ENABLED;

  const codeActMethods = codeActMethodsForChat(task.chatId, background, !!qqAssignment);
  const promptParts = assembleCodeActPromptParts({
    base: baseSystemPrompt,
    dynamic: dynamicSystemPrompt,
    identity: inputs.identity,
    methods: codeActMethods,
    chatId: task.chatId,
  });
  const { prompt, cachePrefix, manifest } = await engine.assemble(buildSubagentPromptProviders({
    inputs: { ...inputs, identity: promptParts.identity },
    task,
    stableSystemPrompt: promptParts.stable,
    dynamicSystemPrompt: promptParts.dynamic,
    methods: codeActMethods,
    qqAssigned: !!qqAssignment,
    loopEnabled,
    segment,
    maxTurns,
    maxSegments: env().AGENT_MAX_SEGMENTS,
    bannedWords: env().CODEACT_BANNED_WORDS,
    replyAnchor,
  }));
  observeHistogram('codeact_prompt_prepare_ms', {
    surface: task.chatId > 0 ? 'dm' : 'group',
    lane: background ? 'background' : 'foreground',
  }, Math.max(0, Date.now() - promptPrepareStartedAt));

  logger.info(
    {
      taskId: task.id,
      chatId: task.chatId,
      unchangedContextRatio: Number(manifest.unchangedContextRatio.toFixed(3)),
    },
    'CodeAct task start',
  );

  // 长时间 Agent 循环：checkpoint 恢复 + 用户 interrupt 注入（loopEnabled/segment 见上方）。
  let resumeSummary = '';
  let restoredHistory: Array<{ role: 'user' | 'assistant' | 'system'; content: string }> | null = null;
  if (checkpoint) {
    restoredHistory = restoreMessagesFromCompacted(checkpoint, prompt);
    resumeSummary = checkpoint.progressSummary;
  }

  let history: Array<{ role: 'user' | 'assistant' | 'system'; content: string }>;
  if (restoredHistory && restoredHistory.length > 0) {
    history = restoredHistory;
  } else {
    history = [
      { role: 'system', content: prompt },
      {
        role: 'user',
        content:
          '执行任务。上下文已注入，根据 contentDirection 和工作区快照自行理解：是聊天就自然回复，是干活就逐步执行。只有实际发现、路线变化、阻塞、需要用户决定或部分结果值得告诉用户时才发送中间消息；最终完成后用 telegram.sendFinal，再 runtime.endTask。',
      },
    ];
  }

  // 房间感知：把"这个圈子现在什么状况"塞进任务上下文。真人不是只回上一条的——
  // 他们知道谁在跟谁聊、自己多久没说话、有没有人在跟自己说话。这些信号 frame.ts
  // 早算好了，但以前只喂 NyatOS shadow（生产只开 3 个群），主回复路径看不到。
  // fail-soft：读不到就不注入。flag：ROOM_AWARENESS_ENABLED（默认关）。
  if (!isSelfPlay) {
    try {
      const [{ renderRoomAwareness }, { getBotUid }, { getRecentBotTextsInChat }] = await Promise.all([
        import('./room-awareness.js'),
        import('../bot/bot.js'),
        import('../tracking/self-history.js'),
      ]);
      const room = await renderRoomAwareness({
        chatId: task.chatId,
        botUid: getBotUid(task.chatId),
        quoteMessageId: task.quoteMessageIds?.[0],
        messageThreadId: task.messageThreadId,
        recentBotTexts: getRecentBotTextsInChat(task.chatId).slice(-12),
      });
      if (room.text) {
        history.push({ role: 'user', content: room.text });
        logger.info({ taskId: task.id, chatId: task.chatId, signals: room.signals.join(','), chars: room.text.length }, 'room awareness injected');
      }
    } catch (err) {
      logger.debug({ err, taskId: task.id }, 'room awareness injection failed (non-critical)');
    }
  }

  if (task.pendingUserInput?.length) {
    const pending = pendingIntentEnabled() ? task.pendingUserInput.filter(input => input.userId === task.targetUserId
      && (input.messageThreadId ?? 0) === (task.messageThreadId ?? 0)) : task.pendingUserInput;
    task.pendingUserInput = undefined;
    const block = pending
      .map((input) => `- ${input.from ?? '用户'} [mid=${input.messageId ?? '未知'}]: ${input.text}`)
      .join('\n');
    const pendingHardStop = pending.some((input) => isHardStop(input.text));
    const pendingResolution = pendingHardStop ? '用户已停止该任务，债务关闭' : undefined;
    const pendingEventId = emitTaskRuntimeEvent({
      kind: pendingHardStop ? 'user_interrupt_received' : 'user_clarification_received',
      taskId: task.id,
      chatId: task.chatId,
      cognitiveAnchorEventId: task.cognitiveAnchorEventId,
      ...(pendingResolution ? { resolution: pendingResolution } : {}),
      resultSummary: pendingHardStop ? 'failed_user_stopped' : 'clarification_received',
    });
    if (pendingHardStop) {
      host.runtime.endTask('failed_user_stopped');
      endSummary = 'failed_user_stopped';
      task.waitingForUser = false;
      task.waitingReason = undefined;
      if (task.checkpointKey) await clearCheckpoint(task.checkpointKey);
      if (pendingEventId && pendingResolution) {
        resolveOpenDebtsByTaskWithEvidence({ taskId: task.id, chatId: task.chatId, resolution: pendingResolution, resolutionEventId: pendingEventId });
      }
      task.status = 'failed';
      await persistCodeActTask(task);
    } else {
      history.push({ role: 'user', content: `[用户对澄清问题的回答]\n${block}` });
      task.waitingForUser = false;
      task.waitingReason = undefined;
      task.status = 'running';
      if (pendingEventId) {
        resolveOpenDebtsByTaskWithEvidence({ taskId: task.id, chatId: task.chatId, resolution: '用户已回答澄清，任务恢复执行', resolutionEventId: pendingEventId });
      }
      await persistCodeActTask(task);
    }
  }

  const stopTyping = background ? () => {} : startTypingHeartbeat(task.chatId);
  try {
    task.totalTurns ??= 0;
    /** Turns observed after the first successful send* — used to auto endTask. */
    let postSendTurns = 0;
    const postSendGrace = isGoalCheck || isSelfPlay ? 0 : 5;
    for (let turn = 0; turn < maxTurns && !ended && !closed; turn++) {
      if (!await isTaskWaitRecoveryCurrent(task)) {
        ended = true; endSummary = 'failed_input_superseded'; task.waitingForUser = false; break;
      }
      if (!checkInputRevision()) break;
      task.totalTurns++;

      // S03：任务总 deadline 到点 → 可观测降级，不再继续开新一轮 LLM。
      if (deadline.totalExpired()) {
        recordTaskDeadlineExceeded('CodeAct task deadline exceeded');
        closed = true;
        break;
      }
      // S03：首条 ACK 超时只提醒一次（不强制中断聊天），并打点便于观测。
      if (deadline.observeFirstAckDeadline()) {
        incrCounter('codeact_deadline_exceeded_total', {
          kind: 'first_ack',
          surface: deadlineSurface,
          lane: deadlineLane,
        });
        logger.warn(
          { taskId: task.id, chatId: task.chatId, elapsedMs: deadline.elapsedMs() },
          'CodeAct first ACK deadline exceeded — nudging',
        );
        history.push({
          role: 'user',
          content: '[系统] 首条回复已超过预期时间。如果用户在等，请立即用 telegram.sendText 简短说明进展或直接给出结果；不要继续沉默。',
        });
      }

      // 发送预算用完 → 收尾，别让模型在剩余轮里反复撞 sendText_limit。
      // 不拦的代价是双份的：群里继续被刷屏 + 每一轮都在白烧一次 LLM 调用
      // （2026-09-21 日志里同一个任务 60 秒内 5 次 "post-task follow-up batch
      //  failed — Empty response"，就是这么来的）。
      if (sendLeft() <= 0 && host.runtime.didProduce() && !isSelfPlay) {
        logger.info(
          { taskId: task.id, chatId: task.chatId, sendsUsed: task.sendsUsed, sendBudget, segment },
          'agent task send budget exhausted — ending',
        );
        host.runtime.endTask('send_budget_exhausted');
        break;
      }

      // 实时干预(P1):每轮开头排一次用户 interrupt —— 原来只在续跑段开头排一次,
      // 段内 30 轮/120s 里用户喊停/问进度/补充需求全都到不了。硬停词立即终止。
      let injectedInterrupts = false;
      if (interruptible) {
        try {
          const receivedInterrupts = await drainInterrupts(task.id);
          const interrupts = pendingIntentEnabled() ? receivedInterrupts.filter(input => input.userId === task.targetUserId
            && (input.messageThreadId ?? 0) === (task.messageThreadId ?? 0)) : receivedInterrupts;
            if (interrupts.length > 0) {
              const hardStop = interrupts.some((i) => isHardStop(i.text));
              const interruptResolution = hardStop ? '用户已停止该任务，债务关闭' : undefined;
              const interruptEventId = emitTaskRuntimeEvent({
                kind: 'user_interrupt_received',
                taskId: task.id,
                chatId: task.chatId,
                cognitiveAnchorEventId: task.cognitiveAnchorEventId,
                turn,
                segment,
                ...(interruptResolution ? { resolution: interruptResolution } : {}),
              });
              logger.info({ taskId: task.id, chatId: task.chatId, count: interrupts.length }, 'task user interrupt received');

            if (hardStop) {
              logger.info({ taskId: task.id, chatId: task.chatId, turn }, 'agent task hard-stopped by user');
              const { incrCounter } = await import('../metrics/registry.js');
              incrCounter('codeact_hardstop_total', { chat: task.chatId });
              try {
                const { sendMessage } = await import('../bot/sender/telegram.js');
                await sendMessage(task.chatId, '好，停下了喵～（任务已取消）', task.quoteMessageIds?.[0], task.messageThreadId);
              } catch { /* ack best-effort */ }
              host.runtime.endTask('user_stopped');
              if (task.checkpointKey) await clearCheckpoint(task.checkpointKey);
              task.waitingForUser = false;
              task.pendingUserInput = undefined;
              if (interruptEventId && interruptResolution) {
                resolveOpenDebtsByTaskWithEvidence({ taskId: task.id, chatId: task.chatId, resolution: interruptResolution, resolutionEventId: interruptEventId });
              }
              task.status = 'failed';
              await persistCodeActTask(task);
              break;
            }
            const block = interrupts
              .map((i) => `- (${new Date(i.at).toLocaleString('zh-CN', { hour12: false, timeZone: BEIJING_TZ })}) ${i.from} [mid=${i.messageId ?? '未知'}]: ${i.text}`)
              .join('\n');
            history.push({
              role: 'user',
              content: `[任务进行中，有人发来新消息]\n${block}\n先理解这些消息是在补充事实、改变目标、询问状态、要求停止，还是普通聊天；据此调整计划或回复，然后决定是否继续当前任务。`,
            });
            injectedInterrupts = true;
            // 用户又说话了 → 任务重新有了"该回应的人",重置 sendText 后的自动收尾计数,
            // 否则模型刚 sendText 汇报过、用户追问一句,任务在回应前就被 auto_end 掐掉。
            postSendTurns = 0;
            // Cognitive Debt：任务中途的用户补充/纠正值得记住（尤其跨段续跑时）。
            createDebt({
              chatId: task.chatId,
              ownerUid: task.targetUserId,
              taskId: task.id,
              kind: 'correction',
              statement: interrupts.map((i) => `${i.from}: ${i.text}`.slice(0, 200)).join('；').slice(0, 380),
              sourceEventIds: interrupts.map((i) => `msg:${i.messageId ?? ''}`).filter((s) => s !== 'msg:'),
              priority: 6,
              confidence: 1,
              ttlSec: 7 * 24 * 3600,
            });
          }
        } catch { /* non-critical */ }
      }

      // auto+plan：模型 setPlan 后，下一轮把最新计划注入上下文（照它推进）。
      if (!injectedInterrupts) {
        try {
          const plan = host.runtime.getPlan?.();
          if (plan?.dirty) {
            history.push({
              role: 'user',
              content: `[当前计划（你刚列的，照着推进，做完一步可以 setPlan 更新剩余）]\n${plan.steps.map((s, i) => `${i + 1}. ${s}`).join('\n')}`,
            });
            host.runtime.markPlanRead?.();
            logger.debug({ taskId: task.id, turn, steps: plan.steps.length }, 'CodeAct plan injected');
          }
        } catch { /* non-critical */ }
      }

      // Intermediate messages are not task completion. Only an explicit final
      // delivery/endTask may trigger the auto-close safety net.
      if (!audit.hasContract() && !injectedInterrupts && host.runtime.didProduceFinal() && postSendTurns > postSendGrace) {
        host.runtime.endTask(isGoalCheck ? 'no_update' : 'auto_end_after_send');
        break;
      }
      let llmText = '';
      emitTaskRuntimeEvent({
        kind: 'model_turn_started',
        taskId: task.id,
        chatId: task.chatId,
        cognitiveAnchorEventId: task.cognitiveAnchorEventId,
        turn,
        segment,
      });
      const turnBudgetMs = deadline.beginTurn();
      if (deadline.totalExpired()) {
        recordTaskDeadlineExceeded('CodeAct task deadline exceeded before LLM');
        closed = true;
        break;
      }
      try {
        const result = await callWithFallback({
          usage: env().CODEACT_USAGE,
          systemCachePrefix: cachePrefix || undefined,
          messages: history,
          maxTokens: 4000,
          temperature: 0.7,
          ...(turnBudgetMs !== undefined ? { totalTimeoutMs: Math.max(1, turnBudgetMs) } : {}),
        });
        llmText = result.content ?? '';
        emitTaskRuntimeEvent({
          kind: 'model_turn_finished',
          taskId: task.id,
          chatId: task.chatId,
          cognitiveAnchorEventId: task.cognitiveAnchorEventId,
          turn,
          segment,
          resultSummary: 'llm_response_received',
        });
      } catch (err) {
        const isDeadline = err instanceof Error && (err as { code?: string }).code === 'AI_CALL_DEADLINE';
        emitTaskRuntimeEvent({
          kind: 'model_turn_finished',
          taskId: task.id,
          chatId: task.chatId,
          cognitiveAnchorEventId: task.cognitiveAnchorEventId,
          turn,
          segment,
          errorCode: isDeadline ? 'deadline_exceeded' : 'llm_failed',
          resultSummary: isDeadline ? 'llm_call_deadline' : 'llm_call_failed',
        });
        logger.warn(
          { err, taskId: task.id, turn },
          isDeadline ? 'CodeAct turn deadline exceeded' : 'CodeAct LLM failed',
        );
        if (isDeadline) {
          if (deadline.totalExpired()) {
            recordTaskDeadlineExceeded('CodeAct task deadline exceeded during model turn');
            closed = true;
          } else {
            incrCounter('codeact_deadline_exceeded_total', {
              kind: 'turn',
              surface: deadlineSurface,
              lane: deadlineLane,
            });
            if (!audit.hasContract() && host.runtime.didProduceFinal()) {
              host.runtime.endTask(isGoalCheck ? 'no_update' : 'auto_end_after_final');
            } else {
              ended = true;
              endSummary = 'failed_turn_deadline';
            }
          }
        }
        break;
      }

      if (closed || !checkInputRevision()) break;

      history.push({ role: 'assistant', content: llmText });
      const code = extractJs(llmText);
      if (!code) {
        if (!audit.hasContract() && host.runtime.didProduceFinal()) {
          host.runtime.endTask(isGoalCheck ? 'no_update' : 'auto_end_after_final');
          break;
        }
        history.push({
          role: 'user',
          content: isSelfPlay
            ? '请用 ```js 代码块调用 API；做完后 runtime.endTask("摘要")。禁止 sendText/sendFile。'
            : '请用 ```js 代码块调用 API；完成后 runtime.endTask。',
        });
        continue;
      }

      const exec = await runHostCode(code, host, {
        methods: codeActMethodsForChat(task.chatId,background,!!qqAssignment),
        isClosed: () => closed,
        onTimeout: () => {
          // Soft mark - do not flip closed yet so in-flight sendText can finish.
          logger.warn({ taskId: task.id }, 'CodeAct host code timed out (will flush then close)');
        },
        timeoutMs: Math.max(1, Math.min(timeoutMs, deadline.totalRemainingMs())),
      });
      if (!checkInputRevision()) break;
      if (exec.output === 'codeact_timeout') {
        closed = true;
        if (deadline.totalExpired()) {
          recordTaskDeadlineExceeded('CodeAct host code hit task deadline');
        }
      }
      if (deliveryUnknown || host.runtime.hasUnknownDelivery?.()) break;
      // Tool results remain internal observations. The model decides whether
      // any discovery/progress is worth telling the user via sendText.
      if (host.runtime.isWaitingForUser()) {
        history.push({ role: 'user', content: '[系统] 任务已进入等待用户状态，停止继续调用工具，等待下一条用户消息。' });
        break;
      }
      const mismatchHint = !exec.ok && /reply_to_mismatch/.test(exec.output)
        ? `\n提示：群聊 replyTo 只能是 quotes 里的 #${replyAnchor ?? '?'}（或省略让 host 填）。不要换旧 #id，也不要复用错人的气泡正文。`
        : '';
      const sentHint =
        !ended && host.runtime.didProduceFinal()
          ? '\n[系统] 你已经发送最终交付。下一动作必须是 runtime.endTask("一句话摘要")。'
          : '';
      history.push({
        role: 'user',
        content: exec.ok
          ? `[observation]\n${exec.output}\n${ended ? '(task ended)' : `已完成步骤 ${turn + 1}/${maxTurns}。继续下一步，或完成后 runtime.endTask("结果摘要")。`}${sentHint}`
          : `[observation:error]\n${exec.output}${mismatchHint}\n操作失败了，分析错误原因调整策略重试，或换一种方法。${turn + 1 >= maxTurns ? (isSelfPlay ? '这是最后一轮，runtime.endTask 收尾。' : '这是最后一轮，sendFinal 说明进展然后 endTask。') : ''}`,
      });
      if (!audit.hasContract() && !ended && host.runtime.didProduceFinal()) {
        if (postSendTurns >= postSendGrace) {
          host.runtime.endTask(isGoalCheck ? 'no_update' : 'auto_end_after_final');
          break;
        }
        postSendTurns += 1;
      }
    }

    checkInputRevision();
    // 若最后一轮在 guest 执行中耗尽总预算，循环会因轮数上限自然退出；
    // 这里统一收口为 timeout，避免落入 failsafe 被当成普通聊天失败。
    if (!ended && !closed && deadline.totalExpired()) {
      recordTaskDeadlineExceeded('CodeAct task deadline exceeded after final turn');
      closed = true;
    }
    if (!ended && !closed) {
      // 长时间 Agent 循环：段末未完成 + 已有产出 → checkpoint + 重入队续跑。
      // 30 轮不是天花板，任务可以跨段跑几十分钟/几小时（像 Hermes 的持久 agent）。
      // goal/self-play 不续跑；已经 sendText 汇报过的也不续跑（防 ended_without_endTask 拖段）。
      const maxSegments = env().AGENT_MAX_SEGMENTS;
      const canResume =
        loopEnabled &&
        !task.waitRecovery &&
        !background &&
        !qqAssignment &&
        !isGoalCheck &&
        !isSelfPlay &&
        segment + 1 < maxSegments &&
        !host.runtime.isWaitingForUser() &&
        (audit.hasContract() || host.runtime.didProduce()) &&
        (audit.hasContract() || !host.runtime.didProduceFinal());

      if (canResume) checkpointResume: {
        let progressSummary = resumeSummary;
        try {
          const total = task.totalTurns ?? 0;
          if (total >= env().AGENT_COMPACT_AFTER_TURNS) {
            const c = await compactHistory({
              history,
              progressSummary: resumeSummary,
              contentDirection: task.contentDirection,
            });
            progressSummary = c.summary;
            history = [{ role: 'system', content: prompt }, ...c.recent];
          } else {
            // 轮数不多：用模型本段最后一句当进度摘要，不调 LLM。
            const lastAssistant = [...history].reverse().find((m) => m.role === 'assistant');
            if (lastAssistant) {
              progressSummary =
                `[段 ${segment + 1}] ${clipHeadTail(lastAssistant.content, 700)}`
                + (resumeSummary ? `\n[此前进度]\n${clipHeadTail(resumeSummary, 1200)}` : '');
            }
          }
        } catch (err) {
          logger.warn({ err, taskId: task.id }, 'agent segment summary failed');
        }
        if (!checkInputRevision()) break checkpointResume;

        emitTaskRuntimeEvent({
          kind: 'checkpoint_saved',
          taskId: task.id,
          chatId: task.chatId,
          segment: segment + 1,
          turn: task.totalTurns,
          cognitiveAnchorEventId: task.cognitiveAnchorEventId,
        });
        const key = await saveCheckpoint(task, {
          history,
          progressSummary,
          artifacts: [],
          segment: segment + 1,
          totalTurns: task.totalTurns ?? 0,
          sendsUsed: task.sendsUsed ?? 0,
        });
        if (!checkInputRevision()) { await clearCheckpoint(key); break checkpointResume; }

        task.segment = segment + 1;
        task.checkpointKey = key;
        task.audit = audit.snapshot();
        task.status = 'queued';
        state.putTask(task);
        await persistCodeActTask(task);
        if (!checkInputRevision()) break checkpointResume;
        // 注册 chat → task 索引：任务等待下一段期间用户消息走 interrupt 而不是 dispatch。
        await registerAgentChat(task.chatId, task.id);

        const { enqueueResumeCodeActJob } = await import('./queue.js');
        if (!checkInputRevision()) break checkpointResume;
        await enqueueResumeCodeActJob(task);
        if (!checkInputRevision()) break checkpointResume;
        endSummary = `resumed_seg${segment + 1}`;
        logger.info(
          {
            taskId: task.id,
            chatId: task.chatId,
            segment: segment + 1,
            totalTurns: task.totalTurns,
            maxSegments,
          },
          'agent task checkpointed & re-enqueued for next segment',
        );
        // 注意：不 enqueueCallback —— 任务未完成，Meta 不应收到完成回调。
      } else if (audit.hasContract()) {
        host.runtime.endTask('failed_acceptance_budget_exhausted');
      } else if (host.runtime.didProduceFinal()) {
        // Model delivered a final message but forgot endTask — synthesize a clean callback.
        host.runtime.endTask(isGoalCheck ? 'no_update' : 'auto_end_after_final');
      } else if (host.runtime.isWaitingForUser()) checkpointWaiting: {
        endSummary = 'waiting_user';
        task.waitingForUser = true;
        task.waitingReason = host.runtime.waitingReason() ?? 'user_clarification';
        const waitingCheckpoint = await saveCheckpoint(task, {
          history,
          progressSummary: resumeSummary || 'waiting for user clarification',
          artifacts: [],
          segment,
          totalTurns: task.totalTurns ?? 0,
          sendsUsed: task.sendsUsed ?? 0,
        });
        if (!checkInputRevision()) { await clearCheckpoint(waitingCheckpoint); break checkpointWaiting; }
        task.checkpointKey = waitingCheckpoint;
        task.status = 'waiting_user';
        // Cognitive Debt：任务挂起等待用户 = 一笔未完成认知，回答/停止时偿还。
        createDebt({
          chatId: task.chatId,
          ownerUid: task.targetUserId,
          taskId: task.id,
          kind: 'unfinished_task',
          statement: `任务等待用户补充信息: ${task.waitingReason}`,
          sourceEventIds: [`task:${task.id}`],
          priority: 7,
          confidence: 1,
          ttlSec: 24 * 3600,
        });
        state.putTask(task);
        await persistCodeActTask(task);
        if (!checkInputRevision()) break checkpointWaiting;
        await registerAgentChat(task.chatId, task.id);
        checkInputRevision();
      } else if (qqAssignment) {
        host.runtime.endTask(qqAssignment.mode === 'once' ? 'failed_qq_assignment_no_delivery' : 'qq_assignment_no_delivery');
      } else if (isSelfPlay || background) {
        // Self-play is private practice — never bypass maxTextSends with a failsafe DM.
        host.runtime.endTask(background ? 'no_update' : 'selfplay_silent');
        logger.info({ taskId: task.id }, 'CodeAct self-play ended without send (ok)');
      } else {
        // S03：failsafe 分型——聊天没回上可以自然短接；任务失败只能诚实报告。
        const failsafeMode = classifyFailsafe({
          hasContract: audit.hasContract(),
          produced: host.runtime.didProduce(),
          producedFinal: host.runtime.didProduceFinal(),
          timedOut: deadline.totalExpired(),
          deliveryUnknown,
          closed,
          isSelfPlay,
          isGoalCheck,
          background,
          qqAssignment: !!qqAssignment,
        });
        if (failsafeMode === 'silent') {
          endSummary = isGoalCheck ? 'goal_check_silent' : 'failed_silent';
          logger.info({ taskId: task.id, chatId: task.chatId, isGoalCheck }, 'CodeAct failsafe suppressed for silent task');
        } else {
          try {
            const ctx = await host.memory.recentContext(8);
            const identity =
              (await import('../pipeline/reply/prompt-builder.js')).buildCodeActIdentityPrompt(undefined, task.chatId);
            const fallbackSystem = buildFailsafeSystemPrompt(identity, failsafeMode);
            const budget = deadline.beginTurn();
            if (deadline.totalExpired()) throw new Error('failsafe_deadline');
            const fallback = await callWithFallback({
              ...(budget !== undefined ? { totalTimeoutMs: Math.max(1, budget) } : {}),
              // Keep the plain-text failsafe off the saturated reply chain.
              usage: 'judge',
              systemCachePrefix: fallbackSystem || undefined,
              messages: [
                {
                  role: 'system',
                  content: fallbackSystem,
                },
                {
                  role: 'user',
                  content: buildFailsafeUserPrompt({
                    direction: task.contentDirection,
                    context: ctx.slice(0, 1500),
                    mode: failsafeMode,
                  }),
                },
              ],
              maxTokens: 300,
              temperature: 0.5,
            });
            let text = (fallback.content ?? '').trim().slice(0, 300);
            // Stripping a tool placeholder can leave no deliverable text.
            const { findToolPlaceholder } = await import('./host-api.js');
            const leak = findToolPlaceholder(text);
            if (leak) {
              text = text.split(leak).join('').trim();
              logger.warn({ taskId: task.id, leak }, 'failsafe reply: stripped tool-result placeholder');
            }
            if (deadline.totalExpired()) throw new Error('failsafe_deadline');
            if (!text || closed) {
              endSummary = 'failed_silent';
            } else if (checkInputRevision()) {
              try {
                // A failsafe is still a task delivery: same durable claim,
                // actual-ACK bookkeeping and budget on either platform.
                await host.telegram.sendText(text);
                endSummary = failsafeMode === 'task_failsafe'
                  ? 'failed_task_failsafe_reported'
                  : 'failsafe_plain_reply';
              } catch (error) {
                if (isUnknownPlatformDelivery(task.chatId, error)) {
                  if (!deliveryUnknown) await closeUnknownDelivery('failsafe_delivery_unknown');
                }
                else throw error;
              }
            }
          } catch (err) {
            logger.warn({ err, taskId: task.id, mode: failsafeMode }, 'CodeAct failsafe reply failed');
            if (deadline.totalExpired()) {
              recordTaskDeadlineExceeded('CodeAct task deadline exceeded during failsafe');
              closed = true;
              endSummary = 'failed_timeout';
            } else endSummary = 'failed_silent';
          }
        }
      }
    } else if (closed && !endSummary) {
      // S03：总 deadline 到点 → 有界 checkpoint 续跑（默认 OFF），否则可观测失败。
      let recovered = false;
      if (
        deadline.totalExpired() &&
        env().CODEACT_TIMEOUT_RECOVERY_ENABLED &&
        !background && !qqAssignment && !isGoalCheck && !isSelfPlay &&
        !host.runtime.isWaitingForUser() &&
        segment + 1 < env().AGENT_MAX_SEGMENTS &&
        (task.timeoutRecoveries ?? 0) < (env().CODEACT_TIMEOUT_RECOVERY_MAX ?? 1) &&
        (audit.hasContract() || host.runtime.didProduce())
      ) {
        try {
          const key = await saveCheckpoint(task, {
            history,
            progressSummary: resumeSummary || 'task deadline exceeded; resume from checkpoint',
            artifacts: [],
            segment: segment + 1,
            totalTurns: task.totalTurns ?? 0,
            sendsUsed: task.sendsUsed ?? 0,
          });
          task.segment = segment + 1;
          task.checkpointKey = key;
          task.timeoutRecoveries = (task.timeoutRecoveries ?? 0) + 1;
          task.audit = audit.snapshot();
          task.status = 'queued';
          state.putTask(task);
          await persistCodeActTask(task);
          await registerAgentChat(task.chatId, task.id);
          const { enqueueResumeCodeActJob } = await import('./queue.js');
          await enqueueResumeCodeActJob(task);
          endSummary = `resumed_seg${segment + 1}_timeout`;
          incrCounter('codeact_timeout_recovery_total', { outcome: 'resumed', surface: deadlineSurface });
          logger.info(
            {
              taskId: task.id,
              chatId: task.chatId,
              segment: segment + 1,
              timeoutRecoveries: task.timeoutRecoveries,
              elapsedMs: deadline.elapsedMs(),
            },
            'CodeAct task timed out; checkpointed and re-enqueued',
          );
          recovered = true;
        } catch (err) {
          logger.warn({ err, taskId: task.id }, 'CodeAct timeout checkpoint recovery failed');
          incrCounter('codeact_timeout_recovery_total', { outcome: 'failed', surface: deadlineSurface });
        }
      }
      if (!recovered) {
        endSummary = host.runtime.didProduceFinal() ? 'timeout_after_final' : 'failed_timeout';
        if (deadline.totalExpired()) {
          incrCounter('codeact_timeout_recovery_total', { outcome: 'exhausted', surface: deadlineSurface });
        }
      }
    }

    // Ensure ctx write + any fire-and-forget sends finished before Meta sees callback.
    await host.runtime.flushBookkeeping();
    checkInputRevision();
    if (deliveryUnknown) endSummary = DELIVERY_UNKNOWN_SUMMARY;
    if (qqAssignment?.mode === 'once' && !host.runtime.didSendText() && !deliveryUnknown && !endSummary.startsWith('failed')) {
      endSummary = 'failed_qq_assignment_no_delivery';
    }

    // 续跑任务不进入终态：保持 queued，等下一段完成/超限后再收尾。
    const resumed = endSummary.startsWith('resumed_seg') || endSummary === 'waiting_user';
    if (!resumed) {
      task.audit = audit.snapshot();
      task.assessment = await audit.verify();
      checkInputRevision();
      if (closed || endSummary.startsWith('failed') || endSummary === 'user_stopped') {
        task.assessment = { status: 'unverified', reasons: [deliveryUnknown ? 'delivery_unknown' : 'execution_incomplete'], checks: task.assessment.checks };
      }
      task.status = endSummary.startsWith('failed') || endSummary === 'user_stopped' ? 'failed' : 'done';
      task.resultSummary = endSummary || 'done';
      const terminalResolution = task.status === 'done'
        ? `任务完成: ${String(endSummary).slice(0, 200)}`
        : undefined;
      const terminalEventId = emitTaskRuntimeEvent({
        kind: task.status === 'done' ? 'task_completed' : 'task_failed',
        taskId: task.id,
        chatId: task.chatId,
        cognitiveAnchorEventId: task.cognitiveAnchorEventId,
        segment,
        turn: task.totalTurns,
        resultSummary: task.resultSummary,
        ...(terminalResolution ? { resolution: terminalResolution } : {}),
        assessmentStatus: task.assessment.status,
      });
      if (task.status === 'done') {
        // 任务完成只能用这次 host 终态事件作为 resolution evidence；事件不可写时
        // 宁可保留债务，也不回退到没有 provenance 的直接清债。
        if (terminalEventId && terminalResolution) {
          resolveOpenDebtsByTaskWithEvidence({
            taskId: task.id,
            chatId: task.chatId,
            resolution: terminalResolution,
            resolutionEventId: terminalEventId,
          });
        }
      } else if (!background && !qqAssignment && endSummary !== 'failed_user_stopped' && endSummary !== 'failed_input_superseded' && !deliveryUnknown
        && await isTaskWaitRecoveryCurrent(task)) {
        // 任务失败 = 一笔未完成认知，后续可主动修复或向用户说明。
        createDebt({
          chatId: task.chatId,
          ownerUid: task.targetUserId,
          taskId: task.id,
          kind: 'unfinished_task',
          statement: `任务未完成: ${String(endSummary).slice(0, 300)}`,
          sourceEventIds: terminalEventId ? [terminalEventId] : [`task:${task.id}`],
          priority: 6,
          confidence: 1,
          ttlSec: 7 * 24 * 3600,
          nextCheckInSec: 6 * 3600,
          ...(terminalEventId ? { dedupeKey: `event-debt:${terminalEventId}:unfinished_task` } : {}),
        });
      }
      saveTaskEvidence({ taskId: task.id, chatId: task.chatId, lifecycle: task.status,
        assessment: task.assessment.status, turns: task.totalTurns ?? 0,
        totalCalls: task.audit.totalCalls, failedCalls: task.audit.failedCalls, retryCount: task.audit.retryCount,
        reasons: task.assessment.reasons });
      if (behaviorEvolutionEnabledFor(task.chatId)) {
        try {
          collectBehaviorProposalFromTaskSummary({
            taskId: task.id,
            chatId: task.chatId,
            assessment: task.assessment.status,
            reasons: task.assessment.reasons,
            totalCalls: task.audit.totalCalls,
            failedCalls: task.audit.failedCalls,
            retryCount: task.audit.retryCount,
          });
        } catch (err) {
          logger.warn({ err, taskId: task.id }, 'behavior proposal collection failed');
        }
      }
      if (task.status === "done") settlePendingIntent(task.pendingIntent);
      if (backgroundRun) {
        try {
          const publication = await finishBackgroundTask(backgroundRun,{status:task.status,summary:task.resultSummary},() => {
            if (closed) throw new Error('host_closed');
          });
          task.publicationOutcome = {state:publication.state,reason:publication.reason,proposalId:publication.proposalId};
          task.sendsUsed = (task.sendsUsed ?? 0) + (publication.delivery?.parts.length ?? 0);
        } catch {
          task.publicationOutcome = {state:'unknown',reason:'publication_reconciliation_required'};
        }
        logger.info({taskId:task.id,chatId:task.chatId,...task.publicationOutcome},'Background publication outcome');
      }
      state.putTask(task);
      await persistCodeActTask(task);
      // CGM 叙事流:Subagent 终态摘要落 session_digests,成为可检索记忆。
      // flag 关 / endSummary 空白时 persistDigest 内部跳过,失败永不抛出。
      persistDigest({
        kind: 'subagent',
        sourceChatId: task.chatId,
        taskId: task.id,
        text: endSummary,
      });
      // 任务终态：解除 chat → task 索引，恢复该 chat 的正常 dispatch。
      await unregisterAgentChat(task.chatId, task.id);
      if (endSummary === 'failed_input_superseded' && task.checkpointKey) await clearCheckpoint(task.checkpointKey);

      // AGI Level 5 Phase 1: 路径质量统计 + 经验验证打分(①+D)。
      // 结果好但路径脏(done + path_quality < 0.7)不算经验被证实。
      // 真实 host 调用统计 + 独立验收,不能把结束当成功。
      if (injectedExperienceIds.length > 0 && env().EXPERIENCE_VERIFY_ENABLED) {
        void import('../agent/path-quality.js')
          .then(async ({ computePathQuality }) => {
            const quality = computePathQuality({ totalCalls: task.audit!.totalCalls, invalidCalls: task.audit!.failedCalls, retryCount: task.audit!.retryCount, turns: task.totalTurns ?? 0 });
            const { recordInjectOutcome } = await import('../agent/experience-verify.js');
            const { recordSkillVerifiedUse } = await import('../agent/skills.js');
            let skillGated = false;
            try {
              skillGated = env().SKILL_VERIFIED_USE_ENABLED === true;
            } catch {
              skillGated = false;
            }
            if (skillGated) recordSkillVerifiedUse(injectedSkillIds, task.assessment?.status ?? 'unverified');
            recordInjectOutcome({
              experienceIds: injectedExperienceIds,
              taskOutcome: task.status === 'done' ? 'done' : 'failed',
              pathQualityScore: quality.score,
              evidenceStatus: task.assessment?.status ?? 'unverified',
            });
          })
          .catch((err) => logger.warn({ err, taskId: task.id }, 'experience verify failed'));
      }

      // AGI Level 5 Phase 4: loop 策略计数进化。
      if (injectedPolicyIds.length > 0 && env().LOOP_POLICY_ENABLED && task.assessment.status === 'verified') {
        void import('../agent/loop-policy.js')
          .then(({ recordPolicyOutcome }) => {
            recordPolicyOutcome(injectedPolicyIds, task.status === 'done');
          })
          .catch((err) => logger.warn({ err, taskId: task.id }, 'loop policy outcome failed'));
      }

      // AGI Level 5 Phase 6: 任务终态把 topic 实体写入世界状态。
      //
      // 2026-09-18: `contentDirection` is a reply *instruction*, not a topic name.
      // Passing it here polluted world_entities with 2,711 instruction rows that
      // were then rendered into the live prompt as "[相关世界实体]". The shape
      // guard now lives in upsertEntity itself, so any caller is covered; this
      // call site additionally skips the write when the text is clearly a
      // directive rather than a name.
      if (env().WORLD_STATE_ENABLED) {
        void import('../agent/world-state.js')
          .then(({ upsertEntity }) => {
            const topic = task.contentDirection.replace(/\[goal:\d+\]/g, '').trim();
            // upsertEntity rejects non-entity shapes; nothing else to do here.
            upsertEntity(topic, 'topic', { last_outcome: task.assessment?.status ?? 'unverified' }, task.chatId);
          })
          .catch((err) => logger.warn({ err, taskId: task.id }, 'world state upsert failed'));
      }

      // AGI Level 4 P4-A: 终态复盘蒸馏 —— 只留下过痕迹的任务才复盘（常驻）
      // （纯闲聊 sendText 一句就结束的也蒸，成本极低；失败任务重点挖 pitfall）。
      // fire-and-forget：复盘失败静默 warn，不阻塞 callback、不烧重试。
      if (!background && !qqAssignment && !deliveryUnknown && endSummary !== 'failed_input_superseded' && host.runtime.didProduce()) {
        const tailText = history
          .slice(-12)
          .map((m) => `${m.role}: ${m.content.slice(0, 250)}`)
          .join('\n');
        void import('../agent/distiller.js')
          .then(({ distillEpisode }) =>
            distillEpisode({
              task,
              outcome: task.status === 'done' ? 'done' : 'failed',
              progressSummary: `[host assessment: ${task.assessment?.status ?? 'unverified'}; lifecycle done is not verified success] ${resumeSummary ?? endSummary}`,
              tailText,
            }),
          )
          .then((r) => {
            if (r?.followUpGoal) {
              // P4-B 钩子：复盘发现值得持续关注的事 → 立 goal（常驻）。
              void import('../agent/goals.js').then(async ({ createGoal }) => {
                if (await isTaskWaitRecoveryCurrent(task)) {
                  createGoal({ topic: r.followUpGoal!, origin: `episode:${task.id}`, chatId: task.chatId }, env().GOAL_MAX_ACTIVE);
                }
              });
            }
          })
          .catch((err) => logger.warn({ err, taskId: task.id }, 'episode distill failed'));
      }

      // P4-B: goal 任务的检查结果回写 —— endTask 摘要解析 finding（常驻）。
      // 模型按 contentDirection 要求输出 "found: …" / "no_update" / "无法完成: …"。
      {
        const goalMatch = task.contentDirection.match(/\[goal:(\d+)\]/);
        if (goalMatch && !qqAssignment && !deliveryUnknown) {
          const goalId = Number(goalMatch[1]);
          const found = endSummary.match(/^found:\s*(.+)$/im)?.[1]?.trim();
          const achieved = endSummary.match(/^已完成[:：]\s*(.+)$/im)?.[1]?.trim();
          const cannot = endSummary.match(/^无法完成[:：]\s*(.+)$/im)?.[1]?.trim();
          void import('../agent/goals.js')
            .then(async ({ recordCheck, markSilentChange, setGoalStatus, listGoals, markGoalAchieved, settleUnverifiedCompletion }) => {
              if (achieved) {
                // Phase 2 证据门(默认 OFF 时保持 legacy 行为:直接 achieved)。
                // 开启后:模型自称已完成 ≠ 独立验证,只有 host assessment=verified 才晋级。
                // 未显式开启时一律 legacy,避免 mock/异常 env 下行为漂移。
                let gated = false;
                try {
                  gated = env().GOAL_EVIDENCE_GATE_ENABLED === true;
                } catch {
                  gated = false;
                }
                if (!gated) {
                  recordCheck(goalId, `已完成: ${achieved.slice(0, 480)}`);
                  setGoalStatus(goalId, 'achieved');
                  logger.info({ goalId, result: achieved.slice(0, 80) }, 'goal achieved (legacy, gate off)');
                  return;
                }
                // 证据门：模型自称已完成 ≠ 独立验证。只有 host assessment=verified 才晋级 achieved；
                // 否则保持 active 并计数，避免自我认证占坑或虚假关闭。
                const evidence = task.assessment?.status ?? 'unverified';
                if (evidence === 'verified') {
                  recordCheck(goalId, `已完成: ${achieved.slice(0, 480)}`);
                  markGoalAchieved(goalId, 'verified', task.assessment?.checks.map((c) => `#${c.index}:${c.reason}`).join(','));
                  logger.info({ goalId, result: achieved.slice(0, 80) }, 'goal achieved (verified)');
                } else {
                  // 观察期（默认关）：声称完成但无独立证据 → pending_close，不占活跃名额，
                  // 观察期满由 goal-close-sweep 看「有没有人再提」决定真关还是回 active。
                  // 关着时与原行为逐字节一致（settleUnverifiedCompletion 内部就是原来的两行）。
                  let observe = false;
                  try { observe = env().GOAL_CLOSE_OBSERVE_ENABLED === true; } catch { observe = false; }
                  const settled = settleUnverifiedCompletion(
                    goalId,
                    `model completion claim without verification: ${achieved.slice(0, 200)}`,
                    observe,
                  );
                  logger.info(
                    { goalId },
                    settled === 'pending_close'
                      ? 'goal completion unverified, moved to pending_close for observation'
                      : 'goal completion unverified, stays active',
                  );
                }
                return;
              }
              if (cannot) {
                // 承诺闭环：办不到就老实收场——记录原因 + 关闭 goal（防无限重试），
                // 主人交代的(goal 不在主人 DM)还要专门去主人 DM 说一声失信了。
                recordCheck(goalId, `无法完成: ${cannot.slice(0, 480)}`);
                setGoalStatus(goalId, 'dropped');
                try {
                  const goal = listGoals().find((g) => g.id === goalId);
                  const masterUid = env().MASTER_UID;
                  if (!background && goal && masterUid > 0 && goal.chat_id !== masterUid) {
                    const { sendMessage } = await import('../bot/sender/telegram.js');
                    // `cannot` is model output and reaches a user directly here.
                    const { findToolPlaceholder } = await import('./host-api.js');
                    let reason = cannot.slice(0, 200);
                    const leak = findToolPlaceholder(reason);
                    if (leak) reason = reason.split(leak).join('').trim() || '遇到了一些问题';
                    await sendMessage(
                      masterUid,
                      `主人，之前交代的那件事「${goal.topic.slice(0, 60)}」本喵办不到……${reason}`,
                    );
                  }
                } catch (err) {
                  logger.debug({ err, goalId }, 'goal cannot-complete master notify failed');
                }
                logger.info({ goalId, reason: cannot.slice(0, 80) }, 'goal dropped (无法完成, honest report)');
                return;
              }
              recordCheck(goalId, found ? found.slice(0, 500) : null);
              // AGI Level 5 Phase 3: 有发现 = 世界悄悄变了,标记 silent change。
              if (found) markSilentChange(goalId);
            })
            .catch((err) => logger.warn({ err, goalId }, 'goal recordCheck failed'));
        }
      }

      // Unknown delivery needs human reconciliation, not a Meta callback that
      // automatically dispatches the same intended message in a fresh task.
      if (!background && !qqAssignment && !deliveryUnknown && endSummary !== 'failed_input_superseded') await state.enqueueCallbackAsync({
        id: randomUUID(),
        taskId: task.id,
        chatId: task.chatId,
        summary: task.resultSummary,
        ok: task.status === 'done' && (!task.acceptance || task.assessment.status === 'verified'),
        createdAt: Date.now(),
      });
    }
  } finally {
    // Flush before closing so late sendText (no await) still delivers.
    await host.runtime.flushBookkeeping().catch(() => undefined);
    closed = true;
    stopTyping();
    // P1:异常逃逸路径兜底解注册(正常终态已在上面解过;续跑段不能解 ——
    // 任务还在等下一段,索引没了用户消息就退回重复 dispatch)。
    if (interruptible && !endSummary.startsWith('resumed_seg') && endSummary !== 'waiting_user') {
      await unregisterAgentChat(task.chatId, task.id).catch(() => {});
    }
    try {
      const { clearSpeakerBurst } = await import('../meta/speaker-burst.js');
      await clearSpeakerBurst(task.chatId, task.targetUserId);
    } catch {
      /* non-critical */
    }
    // Unified cognitive receipts (AGI capability 1, default OFF): one terminal
    // action receipt per finished segment. Resumed segments keep running and
    // waiting_user is not terminal, so neither is closed here.
    if (!endSummary.startsWith('resumed_seg') && endSummary !== 'waiting_user' && task.status !== 'waiting_user') {
      try {
        recordTaskTerminalReceipt(task, endSummary);
      } catch (err) {
        logger.debug({ err, taskId: task.id }, 'CodeAct terminal receipt failed (non-critical)');
      }
    }
  }
  logger.info({ taskId: task.id, status: task.status, summary: task.resultSummary }, 'CodeAct task done');
}

/** Test helper */
export function _resetSubagentQueue(): void {
  localQueue.resetForTest();
  _resetCodeActLifecycleForTest();
}
