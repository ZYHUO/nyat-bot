// ────────────────────────────────────────
// Pipeline stage: reply generation + delivery — humanizer effects,
// sticker selection (with per-chat cooldown state), send loop, and
// post-send bookkeeping (extracted from pipeline.ts)
// ────────────────────────────────────────

import type { ChatJob, FormattedMessage, JudgeResult, ReplyPath } from "../../shared/types.js";
import { DeliveryError, deliveryErrorRouteStatus, deliveryFailureStatus, type ConfirmedDeliveryPart } from '../../shared/delivery-result.js';
import { getRecent, addAssistant } from "../context/manager.js";
import { retrieveContext } from "../context/retriever.js";
import { runWriterRoute } from "../multiagent/writer-selector.js";
import { isMultiAgentChat } from "../multiagent/flags.js";
import { calculateTypingDelay, type SegmenterConfig } from "../reply/segmenter.js";
import { isCheckinRequest } from '../nl-commands.js';
import { sampleHumanDelay } from "../reply/latency-model.js";
import {
  calculateReadDelay,
  decideAckPrefix,
  decideDeleteResend,
  decideEmojiReply,
  decideThinkingInterjection,
  decideAfterthoughtEdit,
  injectTypo,
  applyJitter,
  DEFAULT_HUMANIZER_CONFIG,
  type HumanizerConfig,
} from "../reply/humanizer.js";
import { reflectChatPathPolicy } from "../path-policy.js";
import { sender, DIRECT_INTERACTION_RULES, ADDRESSED_RULES } from "../shared.js";
import { sleepWithAbort, mergeAbortSignals } from "../../shared/abort.js";
import { getShutdownSignal } from "../turn/abort-registry.js";
import { scheduleDeferredTypoFix, shouldSuppressStaleReply } from "./stale-reply.js";
import { isWaitRecoveryCurrent } from "../turn/wait-replay.js";
import {
  sendChatAction as rawSendChatAction,
  sendSticker as rawSendSticker,
  deleteMessage,
  editMessage as rawEditMessage,
  reactToMessage as rawReactToMessage,
} from "../../bot/sender/telegram.js";
import { recordReply } from "../../tracking/outcome.js";
import {
  isSocialActShadowChat,
  recordLegacySocialActOutcome,
} from "../../agent/social-act.js";
import {
  getReadyStickersByIntent,
  recordStickerSent,
} from "../../knowledge/sticker/store.js";
import { loadOverrideCached } from "../../admin/runtime-config.js";
import { isMaster } from "../../admin/auth.js";
import { getRedis } from "../../db/redis.js";
import { acquireChatLock } from "../../queue/chat-lock.js";
import { AIError } from "../../shared/errors.js";
import { isCallerAbort } from "../../shared/abort.js";
import { env } from "../../env.js";
import { dispatchReplyViaAgency, isAgencyReplyTransportEnabled } from "../../agent/agency-reply-dispatch.js";
import { logger } from "../../shared/logger.js";
import { recordBotReply } from "../../tracking/stats.js";
import { recordBotReply as recordTimingBotReply } from "../timing/state-store.js";
import { updateObligationState } from '../turn/obligation-store.js';
import { recordSelfReply } from "../../tracking/self-history.js";
import { getChatState, transitionToStop } from "../timing/chat-runtime.js";
import { pickRevisitCandidates } from "../turn/answered-store.js";
import { getChatStyle, styleSegmenterOverlay, styleHumanizerOverlay, type ChatStyle } from "../../tracking/chat-style.js";
import { recordSocialDeliveryPrediction } from "../../agent/social-predictions.js";
import type { CognitiveRoute } from "../../agent/cognitive-routing.js";
import { completeCognitiveRouteObservation } from "../../agent/cognitive-route-observations.js";
import {
  cognitiveTurnRuntime,
  type CognitiveTurn,
} from "../../agent/cognitive-turn-runtime.js";

function isNoSendPermissionError(err: unknown): boolean {
  const msg = err instanceof Error ? err.message : String(err);
  return msg.includes('not enough rights to send text messages to the chat') || msg.includes('SEND_PERMISSION_DENIED');
}

// P2:贴纸冷却/去重 per-chat 化 —— 旧的模块级全局让 A 群发贴纸重置 B 群
// 的冷却(跨群共享状态,行为相互污染)。
const MAX_RECENT_STICKERS = 50;
const STICKER_COOLDOWN_REPLIES = 3;
interface StickerState { ids: Set<string>; queue: string[]; repliesSince: number }
const _stickerStates = new Map<number, StickerState>();
function _stickerState(chatId: number): StickerState {
  let st = _stickerStates.get(chatId);
  if (!st) {
    st = { ids: new Set(), queue: [], repliesSince: STICKER_COOLDOWN_REPLIES };
    _stickerStates.set(chatId, st);
  }
  return st;
}
function _trackRecentSticker(chatId: number, id: string): void {
  const st = _stickerState(chatId);
  st.ids.add(id);
  st.queue.push(id);
  if (st.queue.length > MAX_RECENT_STICKERS) {
    const old = st.queue.shift()!;
    st.ids.delete(old);
  }
  st.repliesSince = 0;
}

// ── Extracted helper 5: Reply generation + send ─────────────────────

export interface ChatLockState {
  release: () => Promise<void>;
  held: boolean;
}

export interface DeliveryTelemetry {
  status: 'sent' | 'silent' | 'failed' | 'blocked' | 'interrupted';
  deliveryStatus?: 'sent' | 'suppressed' | 'failed' | 'unknown';
  toolCalls?: number;
  replyCount?: number;
}

export async function generateAndSendReplies(args: {
  job: ChatJob;
  formatted: FormattedMessage;
  judgeResult: JudgeResult;
  botUid: number;
  effectiveReplyPath: ReplyPath;
  e: ReturnType<typeof env>;
  start: number;
  timings: Record<string, number>;
  lockState: ChatLockState;
  releaseHeldChatLock: () => Promise<void>;
  useCognitiveWorkspace?: boolean;
  cognitiveRoute?: CognitiveRoute;
  cognitiveRouteObservationId?: number;
  kernelTurn?: CognitiveTurn;
  kernelActionEnvelopeId?: string;
}): Promise<DeliveryTelemetry> {
  const {
    job, formatted, judgeResult, botUid,
    effectiveReplyPath,
    e, start, timings, lockState, releaseHeldChatLock, useCognitiveWorkspace, cognitiveRoute,
    kernelTurn, kernelActionEnvelopeId,
  } = args;
  const waitRecovery = job.turnContext?.isWaitReplay === true && !job.turnContext.sleepCatchup;
  const assertWaitRecoveryCurrent = async (): Promise<void> => {
    if (await isWaitRecoveryCurrent(job.chatId, job.turnContext)) return;
    throw new DeliveryError({ status: 'suppressed', intentId: 'legacy-wait-recovery', revision: 0,
      chatId: job.chatId, parts: [], plannedPartCount: 0, reason: 'stale_wait_recovery' });
  };
  // Check after humanizer delays and again for every logical outgoing action.
  // A request already submitted to the transport cannot be revoked here.
  const withWaitFence = <A extends unknown[], R>(send: (...sendArgs: A) => Promise<R>) =>
    async (...sendArgs: A): Promise<R> => {
      await assertWaitRecoveryCurrent();
      return send(...sendArgs);
    };
  const sendDirect = withWaitFence((...sendArgs: Parameters<typeof sender.sendDirect>) => sender.sendDirect(...sendArgs));
  const sendChatAction = (...sendArgs: Parameters<typeof rawSendChatAction>) => rawSendChatAction(...sendArgs);
  const sendSticker = withWaitFence((...sendArgs: Parameters<typeof rawSendSticker>) => rawSendSticker(...sendArgs));
  const editMessage = withWaitFence((...sendArgs: Parameters<typeof rawEditMessage>) => rawEditMessage(...sendArgs));
  const reactToMessage = withWaitFence((...sendArgs: Parameters<typeof rawReactToMessage>) => rawReactToMessage(...sendArgs));
  const finishRouteObservation = (telemetry: DeliveryTelemetry): DeliveryTelemetry => {
    if (args.cognitiveRouteObservationId !== undefined) {
      completeCognitiveRouteObservation({
        id: args.cognitiveRouteObservationId,
        status: telemetry.status,
        latencyMs: Math.round(performance.now() - start),
        ...(telemetry.toolCalls !== undefined ? { toolCalls: telemetry.toolCalls } : {}),
        ...(telemetry.replyCount !== undefined ? { replyCount: telemetry.replyCount } : {}),
      });
    }
    return telemetry;
  };
  let sendPermissionDenied = false;
  let unconfirmedDelivery: 'suppressed' | 'failed' | 'unknown' | undefined;
  let socialTypingStartedAt: number | undefined;
  let socialPlannedBubbleCount = 0;
  let socialPlannedReactions = 0;
  let socialDeliveredStickerCount = 0;
  let socialDeliveredVoiceCount = 0;
  let socialPollCount = 0;

  const recordSocialActDeliveryOutcome = (
    status: 'sent' | 'silent' | 'blocked' | 'failed' | 'interrupted',
    details: {
      reason?: string;
      plannedBubbleCount?: number;
      deliveredBubbleCount?: number;
      targetMessageIds?: number[];
      deliveredMessageIds?: number[];
      typingBeforeMs?: number;
      stickers?: number;
      voices?: number;
      polls?: number;
      reactions?: number;
      observedEffects?: {
        canSendText?: boolean | null;
        canSendMedia?: boolean | null;
        canReact?: boolean | null;
        canPoll?: boolean | null;
        canSendSticker?: boolean | null;
        canSendVoice?: boolean | null;
        canDeleteOwn?: boolean | null;
      };
    } = {},
  ): void => {
    if (kernelTurn) {
      const kernelStatus = status === "sent" || status === "silent"
        ? "completed"
        : status === "interrupted"
          ? "interrupted"
          : status;
      cognitiveTurnRuntime.settle(kernelTurn, {
        ...(kernelActionEnvelopeId ? { envelopeId: kernelActionEnvelopeId } : {}),
        status: kernelStatus,
        ...(details.reason ? { reason: details.reason } : {}),
        receipt: {
          stage: "delivery",
          status,
          plannedBubbleCount: details.plannedBubbleCount ?? socialPlannedBubbleCount,
          deliveredBubbleCount: details.deliveredBubbleCount ?? 0,
          deliveredMessageIds: details.deliveredMessageIds ?? [],
          stickers: details.stickers ?? socialDeliveredStickerCount,
          voices: details.voices ?? socialDeliveredVoiceCount,
          polls: details.polls ?? socialPollCount,
          reactions: details.reactions ?? socialPlannedReactions,
        },
      });
    }
    if (!isSocialActShadowChat(job.chatId, {
      enabled: e.SOCIAL_ACT_SHADOW_ENABLED,
      chatIds: e.SOCIAL_ACT_SHADOW_CHAT_IDS,
    })) return;
    try {
      const recorded = recordLegacySocialActOutcome({
        chatId: job.chatId,
        messageId: formatted.messageId,
        status,
        ...(details.reason ? { reason: details.reason } : {}),
        completedAt: Math.floor(Date.now() / 1000),
        plannedBubbleCount: details.plannedBubbleCount ?? socialPlannedBubbleCount,
        deliveredBubbleCount: details.deliveredBubbleCount ?? 0,
        ...(details.targetMessageIds ? { targetMessageIds: details.targetMessageIds } : {}),
        ...(details.deliveredMessageIds ? { deliveredMessageIds: details.deliveredMessageIds } : {}),
        typingBeforeMs: details.typingBeforeMs ?? (socialTypingStartedAt
          ? Math.max(0, Math.round(performance.now() - socialTypingStartedAt))
          : 0),
        media: {
          stickers: details.stickers ?? socialDeliveredStickerCount,
          voices: details.voices ?? socialDeliveredVoiceCount,
          polls: details.polls ?? socialPollCount,
          reactions: details.reactions ?? socialPlannedReactions,
        },
        ...(details.observedEffects ? { observedEffects: details.observedEffects } : {}),
      });
      if (recorded) {
        logger.debug(
          { chatId: job.chatId, messageId: formatted.messageId, status, eventId: recorded.eventId },
          'SocialAct shadow outcome recorded',
        );
      }
    } catch (err) {
      logger.debug({ err, chatId: job.chatId, messageId: formatted.messageId }, 'SocialAct shadow outcome failed (non-critical)');
    }
  };

  // 指令服从层:点名/回复 bot/私聊语境下的自然语言指令 → prompt 强注入 +
  // 禁止沉默 + 关闭 humanizer 内容篡改(指令产物要保真)。
  let instructionInfo: import("../reply/instruction.js").InstructionInfo | null = null;
  try {
    const { detectInstruction } = await import("../reply/instruction.js");
    const addressed =
      job.chatId > 0 || !!(judgeResult.rule && DIRECT_INTERACTION_RULES.has(judgeResult.rule));
    instructionInfo = detectInstruction(formatted, {
      addressed,
      isMasterUser: isMaster(formatted.uid, e.MASTER_UID),
    });
    if (instructionInfo) {
      logger.info(
        { chatId: job.chatId, messageId: formatted.messageId, strength: instructionInfo.strength },
        "Instruction detected — compliance mode",
      );
    }
  } catch (err) {
    logger.debug({ err, chatId: job.chatId }, "detectInstruction failed (non-critical)");
  }

  // ── 迟到回复(重做版):15-40s 慢尾只在"bot 真的离开过"时发生 ──
  // 条件:群聊、actor 回合、非 replan、非指令、**非点名**(@/回复 bot 永远
  // 不迟到),且本群 ≥10 分钟没回过话(期间被点名会回话 → 时钟自动刷新,
  // 即一次迟到/任何回复后 10 分钟内不会再迟到)。
  // 命中后:生成前注入"刚没看到"语气提示,投递时静默等待(不显示 typing),
  // 只在最后 2-3 秒才显示"正在输入"——像刚拿起手机才看到。
  let latenessSec: number | undefined;
  const isDirectInteraction = !!(judgeResult.rule && DIRECT_INTERACTION_RULES.has(judgeResult.rule));
  if (
    job.chatId < 0 && job.turnContext && !job.turnContext.isReplan &&
    !instructionInfo && !isDirectInteraction
  ) {
    try {
      const tstate = await getChatState(job.chatId);
      const idleMs = tstate.lastBotReplyAt ? Date.now() - tstate.lastBotReplyAt : Number.POSITIVE_INFINITY;
      if (idleMs >= 10 * 60_000 && Math.random() < 0.3) {
        latenessSec = 15 + Math.random() * 25;
        logger.info({ chatId: job.chatId, latenessSec: Math.round(latenessSec), idleMin: Math.round(idleMs / 60000) }, "Late-reply mode: bot was away");
      }
    } catch (err) {
      logger.debug({ err, chatId: job.chatId }, "lateness check failed (non-critical)");
    }
  }

  let maxPlaceholderMsgId: number | undefined;
  const agencyReplyTransport = isAgencyReplyTransportEnabled();
  try {
    // 6.0 控制指令(别理我/别理@某人/可以说话了/记住X/忘掉X):在 typing 之前用 LLM
    // 听懂(取代旧 L0 关键词)。命中 → 静默执行 + emoji ack,不 typing、不回复。
    // 只在群里、点名/回复本喵、短消息时分类,避免给长对话/普通消息加成本。
    if (
      e.CONTROL_DIRECTIVE_ENABLED && !formatted.isAnonymous &&
      ((job.chatId < 0 && isDirectInteraction) || job.chatId > 0) // 群里点名本喵,或私聊
    ) {
      const dtext = (formatted.textContent || formatted.captionContent || "").trim();
      if (dtext.length > 0 && dtext.length <= 40) {
        try {
          const { classifyDirective } = await import("../directive.js");
          const action = await classifyDirective(dtext);
          if (action) {
            const { executeControlActions } = await import("../control-actions.js");
            const ok = await executeControlActions([action], job.chatId, formatted.uid, formatted.messageId);
            if (ok) {
              logger.info({ chatId: job.chatId, action: action.action, target: action.controlTarget ?? "self" }, "Pipeline complete (control directive, silent)");
              recordSocialActDeliveryOutcome('silent', { reason: 'control_directive' });
              return finishRouteObservation({ status: 'silent' });
            }
          }
        } catch (err) {
          logger.debug({ err, chatId: job.chatId }, "directive classify failed (non-critical)");
        }
      }
    }

    // 6b. Send typing indicator
    await sendChatAction(job.chatId, "typing");
    socialTypingStartedAt = performance.now();

    // Pre-load runtime override for segmenter config (needed before generateReply)
    const override = await loadOverrideCached(getRedis()).catch(() => null);

    // #6/#11 群风格 underlay:长度镜像 + 标点/emoji 习惯随群漂移。
    // 运营 override > 群风格 > 全局默认。
    let styleSeg: Partial<SegmenterConfig> | undefined;
    let styleHum: Partial<HumanizerConfig> | undefined;
    let chatStyle: ChatStyle | null = null;
    if (job.chatId < 0) {
      try {
        chatStyle = await getChatStyle(job.chatId);
        if (chatStyle) {
          styleSeg = styleSegmenterOverlay(chatStyle);
          styleHum = styleHumanizerOverlay(chatStyle);
        }
      } catch (err) {
        logger.debug({ err, chatId: job.chatId }, "chat-style fetch failed (non-critical)");
      }
    }

    // P1:部分 override 不得用 undefined 覆盖群风格 underlay(过滤空值)
    const overrideSeg: Partial<SegmenterConfig> | undefined = override?.reply_segmentation
      ? (Object.fromEntries(
          Object.entries({
            enabled: override.reply_segmentation.enabled,
            maxLength: override.reply_segmentation.max_length,
            maxSentenceNum: override.reply_segmentation.max_sentence_num,
            defaultReply: override.reply_segmentation.default_reply,
            typingChineseTime: override.reply_segmentation.typing_chinese_time,
            typingEnglishTime: override.reply_segmentation.typing_english_time,
          }).filter(([, v]) => v !== undefined),
        ) as Partial<SegmenterConfig>)
      : undefined;
    const segmenterConfig: Partial<SegmenterConfig> | undefined =
      styleSeg || overrideSeg ? { ...(styleSeg ?? {}), ...(overrideSeg ?? {}) } : undefined;
    const baseHumanizerConfig: Partial<HumanizerConfig> | undefined = override?.humanizer
      ? Object.fromEntries(
          Object.entries({
            safeMode: e.REPLY_HUMANIZER_SAFE_MODE,
            typoEnabled: override.humanizer.typo_enabled,
            typoRate: override.humanizer.typo_rate,
            typoCorrectionRate: override.humanizer.typo_correction_rate,
            readDelayEnabled: override.humanizer.read_delay_enabled,
            readDelayBase: override.humanizer.read_delay_base,
            ackPrefixEnabled: override.humanizer.ack_prefix_enabled,
            deleteResendEnabled: override.humanizer.delete_resend_enabled,
            deleteResendRate: override.humanizer.delete_resend_rate,
            jitterEnabled: override.humanizer.jitter_enabled,
            jitterFactor: override.humanizer.jitter_factor,
            emojiReplyEnabled: override.humanizer.emoji_reply_enabled,
            emojiReplyRate: override.humanizer.emoji_reply_rate,
            emojiReplyMaxLength: override.humanizer.emoji_reply_max_length,
            thinkingInterjectionEnabled: override.humanizer.thinking_interjection_enabled,
            thinkingInterjectionRate: override.humanizer.thinking_interjection_rate,
            thinkingInterjectionMinTotalLength: override.humanizer.thinking_interjection_min_total_length,
            thinkingInterjectionMinSegments: override.humanizer.thinking_interjection_min_segments,
            afterthoughtEditEnabled: override.humanizer.afterthought_edit_enabled,
            afterthoughtEditRate: override.humanizer.afterthought_edit_rate,
            afterthoughtEditDelay: override.humanizer.afterthought_edit_delay,
          }).filter(([, v]) => v !== undefined)
        ) as Partial<HumanizerConfig>
      : undefined;

    // #4 ASI self-tune: per-chat humanizer override (set by asi-scoring when the
    // rolling uncanny-risk EMA crosses thresholds). Shallow-merge over the
    // computed config so dialed-down rates win. Null-safe: no override → unchanged.
    // 合并顺序:群风格 underlay < mood-tune(情绪) < 运营 override < ASI 自调 per-chat override
    let humanizerConfig: Partial<HumanizerConfig> = {
      safeMode: e.REPLY_HUMANIZER_SAFE_MODE,
      ...(styleHum ?? {}),
      ...(baseHumanizerConfig ?? {}),
    };
    // Opus 评审 #1: 情绪自相关 —— 累/被怼时参数不同。mood-tune 是 underlay,
    // 其输出可被后续 override 覆盖;取不到 mood/energy 时 fail-soft 跳过。
    if (e.MOOD_TUNE_ENABLED) {
      try {
        const { getLifeState } = await import("../../tracking/life-state.js");
        const { getChatMood } = await import("../../tracking/mood.js");
        const { moodTuneHumanizer } = await import("../reply/mood-tune.js");
        const life = getLifeState();
        const mood = getChatMood(job.chatId);
        const tune = moodTuneHumanizer({
          energy: life.energy,
          valence: (mood?.valence ?? 0) / 100, // -100..100 → -1..1
        });
        humanizerConfig = { ...tune, ...(humanizerConfig ?? {}) };
        logger.debug(
          { chatId: job.chatId, energy: life.energy, valence: mood?.valence, tune },
          "Humanizer: mood-tune applied",
        );
      } catch (err) {
        logger.debug({ err, chatId: job.chatId }, "Humanizer mood-tune failed (non-critical)");
      }
    }
    try {
      const chatOverrideRaw = await getRedis().get(`xxb:humanizer:override:${job.chatId}`);
      if (chatOverrideRaw) {
        const chatOverride = JSON.parse(chatOverrideRaw) as Partial<HumanizerConfig>;
        humanizerConfig = { ...(humanizerConfig ?? {}), ...chatOverride };
      }
    } catch (err) {
      logger.debug({ err, chatId: job.chatId }, "Humanizer per-chat override fetch failed (non-critical)");
    }
    // Phase 14.1 反向阀门: DM + flag 开 + 非 low → 特效衰减(最后合并,衰减胜出)。
    // low/currentRisk 内部判空时返回 undefined → humanizerConfig 原样。群聊跳过。
    if (e.REVERSE_VALVE_ENABLED && job.chatId > 0 && !formatted.isBot && !formatted.isAnonymous) {
      try {
        const { currentRiskLevel, valveHumanizerTune } = await import("../../agent/reverse-valve.js");
        const tune = valveHumanizerTune(currentRiskLevel(formatted.uid).level);
        if (tune) humanizerConfig = { ...(humanizerConfig ?? {}), ...tune };
      } catch (err) {
        logger.debug({ err, chatId: job.chatId }, "Reverse-valve humanizer tune failed (non-critical)");
      }
    }

    // 7. 4-way context retrieval
    const t4 = performance.now();
    const retrievalMode = effectiveReplyPath === "planned" ? "planned" : "direct";
    // direct 模式收窄最近窗口(原默认 50)——上下文是不可缓存的体积大头,砍它直接降 token/延迟。
    const retrievalCfg = retrievalMode === "direct"
      ? { mode: "direct" as const, recentWindow: e.REPLY_DIRECT_RECENT_WINDOW }
      : { mode: "planned" as const };
    const retrievedContext = await retrieveContext(job.chatId, formatted, botUid, retrievalCfg);
    timings["retrieval"] = Math.round(performance.now() - t4);

    // 8. Generate reply (interruptible when invoked by the turn actor — G3;
    // burst ids let the model pick the real anchor of the thought — G4;
    // unanswered revisit candidates let it circle back — G7)
    const t5 = performance.now();
    let revisitCandidates;
    if (e.TURN_UNANSWERED_REVISIT_ENABLED && job.turnContext && job.chatId < 0) {
      try {
        const recentForRevisit = await getRecent(job.chatId, 30);
        revisitCandidates = await pickRevisitCandidates(
          job.chatId,
          recentForRevisit,
          [formatted.messageId, ...(job.turnContext.burstMessageIds ?? [])],
          botUid,
        );
        if (revisitCandidates.length === 0) revisitCandidates = undefined;
      } catch (err) {
        logger.debug({ err, chatId: job.chatId }, "pickRevisitCandidates failed (non-critical)");
      }
    }
    // 寻址判定与 intercepts.ts:184 的 NL 命令路由保持同一口径。带副作用的自然语言
    // 命令意图(签到)只在寻址时才生效 —— 见 reply.ts 的 3.5 段注释。
    const isAddressedForCommands =
      job.chatId > 0 || !!(judgeResult.rule && ADDRESSED_RULES.has(judgeResult.rule));
    const baseTurnCallOpts = job.turnContext || instructionInfo || latenessSec !== undefined || useCognitiveWorkspace || job.cognitiveAnchorEventId
      ? {
          signal: job.turnContext?.signal,
          burstIds: e.TURN_BURST_JUDGE_ENABLED ? job.turnContext?.burstMessageIds : undefined,
          isMultiAnchor: job.turnContext?.isMultiAnchorTurn ?? false,
          revisitCandidates,
          actionSpace: job.turnContext ? e.TURN_ACTION_PLANNER_ENABLED : undefined,
          instruction: instructionInfo ?? undefined,
          heartWhy: job.turnContext?.heartWhy,
          selfState: job.turnContext?.selfState,
          sleepCatchup: job.turnContext?.sleepCatchup,
          // P2-F:wait 回访元数据 → 写手 [等待结束] 提示
          waitResume: e.TIMING_WAIT_HINT_ENABLED ? job.turnContext?.waitResume : undefined,
          latenessHint: latenessSec !== undefined
            ? '[迟到回复] 你刚才没在看这个群(在忙别的),过了好一会儿才看到这条消息。回复**开头**自然带一句迟到的语气("刚没看到""才看到喵"之类),轻描淡写就好,不用正式道歉。'
            : undefined,
          useCognitiveWorkspace: useCognitiveWorkspace === true,
          cognitiveAnchorEventId: job.cognitiveAnchorEventId,
        }
      : undefined;
    const turnCallOpts = { ...(baseTurnCallOpts ?? {}), isAddressed: isAddressedForCommands };
    // Keep the model's check-in text, even when the model chooses several short bubbles.
    const checkinReply = isCheckinRequest(formatted.textContent ?? '', isAddressedForCommands);
    const genStartMs = Date.now();
    // Multi-Agent:flag + 灰度群命中时走编排器(Router+专家并行+Writer),否则原写手。
    // 路由接缝抽到 writer-selector.ts(可单测);两者返回同型 ReplyResult,下游不变。
    // flag 关时 isMultiAgentChat 恒 false,零影响。
    const replyResult = await runWriterRoute(
      {
        message: formatted,
        retrievedContext,
        action: judgeResult.action,
        chatId: job.chatId,
        botUid,
        replyPath: effectiveReplyPath,
        segmenterConfig,
        turnCallOpts,
        cognitiveRoute,
      },
      isMultiAgentChat(job.chatId),
    );
    await assertWaitRecoveryCurrent();
    const replies = replyResult.replies;
    socialPlannedBubbleCount = replies.length;
    socialPlannedReactions = replyResult.reactions?.length ?? 0;
    timings["reply"] = Math.round(performance.now() - t5);

    // H3 poll 执行器：与 host-api sendPoll 同约束（群聊/每群每天2次），失败静默不影响文本。
    // 位置：文本路径推迟到打断/陈旧检查之后（防孤儿投票）；poll-only 路径由调用方在 modelSilent 分支调。
    const executePolls = async (
      result: typeof replyResult,
      j: typeof job,
      fmt: typeof formatted,
    ): Promise<void> => {
      if (agencyReplyTransport) return;
      if (!result.polls || result.polls.length === 0) return;
      if (j.chatId > 0) return; // 仅群聊
      try {
        const { getRedis } = await import("../../db/redis.js");
        const day = new Date().toLocaleDateString('sv-SE', { timeZone: 'Asia/Shanghai' });
        const key = `xxb:poll:${j.chatId}:${day}`;
        const n = await getRedis().incr(key);
        if (n === 1) await getRedis().expire(key, 30 * 3600);
        if (n > 2) {
          logger.info({ chatId: j.chatId }, 'deliver poll rejected daily cap');
          return;
        }
        const { sendPoll } = await import("../../bot/sender/telegram.js");
        const { addAssistant } = await import("../context/manager.js");
        for (const p of result.polls.slice(0, 1)) {
          await assertWaitRecoveryCurrent();
          const messageId = await sendPoll(j.chatId, p.question, p.options, fmt.messageThreadId);
          if (messageId > 0) {
            socialPollCount += 1;
            await addAssistant(j.chatId, {
              textContent: `[投票] ${p.question}（${p.options.join(' / ')}）`,
              messageId,
            }, fmt.messageThreadId).catch(() => {});
            logger.info({ chatId: j.chatId, q: p.question.slice(0, 40) }, 'Model-chosen poll sent');
          }
        }
      } catch (err) {
        logger.debug({ err, chatId: j.chatId }, 'deliver poll failed (non-critical)');
      }
    };

    // G2: model-chosen emoji reactions execute as first-class acts (with a
    // small human-ish delay so the react doesn't land robotically instantly)。
    // 调度时机:modelSilent 路径立即排(react-only 是合法回应);文本路径
    // 推迟到打断/陈旧检查之后排 —— 否则被丢弃的回复会留下孤儿 reaction。
    const scheduleReactions = (): void => {
      if (agencyReplyTransport) return;
      if (!replyResult.reactions || replyResult.reactions.length === 0) return;
      for (const r of replyResult.reactions) {
        setTimeout(() => {
          reactToMessage(job.chatId, r.targetMessageId, r.emoji)
            .then((ok) => {
              if (ok) {
                logger.info({ chatId: job.chatId, targetMessageId: r.targetMessageId, emoji: r.emoji }, "Model-chosen reaction sent");
                // react 也算"回应过了"——别让 G7 回访反复推荐这条
                import("../turn/answered-store.js")
                  .then(({ markAnswered }) => markAnswered(job.chatId, [r.targetMessageId]))
                  .catch(() => {});
              }
            })
            .catch(() => {});
        }, 800 + Math.random() * 1500);
      }
    };

    // G2: deliberate silence — the model looked and chose not to speak.
    // H3: poll-only 回应同样合法（点了投票没说话 = 真人行为），与 react-only 同处理。
    const hasPollOnly = !!(replyResult.polls && replyResult.polls.length > 0);
    if (replyResult.modelSilent && replies.length === 0) {
      scheduleReactions(); // react-only 回应照常落地
      if (hasPollOnly) await executePolls(replyResult, job, formatted); // poll-only 照常落地
      if (maxPlaceholderMsgId) {
        await deleteMessage(job.chatId, maxPlaceholderMsgId).catch(() => {});
      }
      if (e.TURN_FOCUS_ENABLED && job.chatId < 0) {
        import("../turn/focus.js").then(({ bumpFocus }) => bumpFocus(job.chatId, 'model_silent')).catch(() => {});
      }
      logger.info(
        { chatId: job.chatId, messageId: formatted.messageId, reacted: !!replyResult.reactions },
        "Pipeline complete (model chose silence)",
      );
      recordSocialActDeliveryOutcome('silent', {
        reason: hasPollOnly ? 'poll_only' : 'model_silent',
        deliveredBubbleCount: 0,
        targetMessageIds: replyResult.reactions?.map((reaction) => reaction.targetMessageId) ?? [],
        reactions: replyResult.reactions?.length ?? 0,
      });
      return finishRouteObservation({ status: 'silent', toolCalls: replyResult.toolsUsed.length, replyCount: 0 });
    }

    // Re-acquire chat lock before sending
    lockState.release = await acquireChatLock(job.chatId);
    lockState.held = true;

    if (await shouldSuppressStaleReply(job.chatId, formatted, judgeResult.rule, botUid, e.JUDGE_WINDOW_SIZE)) {
      if (maxPlaceholderMsgId) {
        await deleteMessage(job.chatId, maxPlaceholderMsgId).catch(() => {});
      }
      logger.info(
        { chatId: job.chatId, messageId: formatted.messageId, rule: judgeResult.rule },
        "Concurrent reply suppressed after newer assistant turn",
      );
      recordSocialActDeliveryOutcome('blocked', { reason: 'stale_reply_suppressed' });
      return finishRouteObservation({ status: 'blocked', toolCalls: replyResult.toolsUsed.length, replyCount: 0 });
    }

    // G3: 投递前最后一道打断检查 — 生成完成与开始发送之间用户又说话了,
    // 整套 humanizer 延迟还没开始,此刻丢弃重规划仍然便宜。
    // (开始发送后不再中止:真人也会把已经在打的那句话发完。)
    if (job.turnContext?.signal?.aborted) {
      if (maxPlaceholderMsgId) {
        await deleteMessage(job.chatId, maxPlaceholderMsgId).catch(() => {});
      }
      throw new AIError("Turn interrupted before send", "send", "send", "AI_ABORTED");
    }

    // #7 typing ghost — "打字打了一半觉得算了",改成**模型主权**。
    //
    // 旧实现:宿主掷 3% 骰子,把模型已经决定要发的回复随机丢掉。那是行为主权
    // 错位——宿主不该替模型决定"这句话算了"。现在只有当模型自己在回复里声明
    // typingGhost 时才走这条路径;宿主只负责呈现"输入中…然后没了"这个动作,
    // 不再自行取消一次真实发表。冷却与安全条件保持不变。
    if (
      replies.some((reply) => reply.typingGhost === true) &&
      job.chatId < 0 &&
      !agencyReplyTransport &&
      !instructionInfo &&
      env().NODE_ENV !== 'test'
    ) {
      try {
        const ghostKey = `xxb:ghost:${job.chatId}`;
        const set = await getRedis().set(ghostKey, '1', 'EX', 300, 'NX');
        if (set !== null) {
          const ghostSec = 4 + Math.random() * 8;
          logger.info({ chatId: job.chatId, ghostSec: Math.round(ghostSec) }, 'Typing ghost — typed then abandoned');
          await sendChatAction(job.chatId, 'typing', formatted.messageThreadId);
          if (ghostSec > 5) {
            setTimeout(() => sendChatAction(job.chatId, 'typing', formatted.messageThreadId).catch(() => {}), 4500);
          }
          // 关机可中止:ghost 本来就什么都不发,提前醒直接走 return
          await sleepWithAbort(ghostSec * 1000, getShutdownSignal());
          if (e.TURN_FOCUS_ENABLED) {
            import("../turn/focus.js").then(({ bumpFocus }) => bumpFocus(job.chatId, 'model_silent')).catch(() => {});
          }
          if (maxPlaceholderMsgId) {
            await deleteMessage(job.chatId, maxPlaceholderMsgId).catch(() => {});
          }
          recordSocialActDeliveryOutcome('silent', { reason: 'typing_ghost' });
          return finishRouteObservation({ status: 'silent', toolCalls: replyResult.toolsUsed.length, replyCount: 0 }); // 打了一半,算了
        }
      } catch (err) {
        logger.debug({ err, chatId: job.chatId }, 'typing ghost failed (non-critical)');
      }
    }

    // 文本回复确定要发了(ghost 没触发)→ 此刻才调度伴随的 reactions
    // (P2:ghost 之后才排,否则"打了一半算了"还留下一个孤儿 emoji)
    scheduleReactions();
    // H3: 文本确定要发 → 伴随的 poll 此刻才发(同孤儿约束)
    await executePolls(replyResult, job, formatted);

    // #3 小群降 quote:回复紧跟目标消息、中间没别人插话时,引用是冗余的
    // ——真人只在需要"消歧"时才 quote。概率随本群真人引用率回归;
    // 指向他人消息的跨目标回复保留引用(那正是需要消歧的场景)。
    // direct(回复 bot/@bot/接力 replan)豁免:别人专门对 bot 说话,回应
    // 必须 quote 回去——turn actor 让回复紧跟触发消息成为常态,"无人插话"
    // 几乎恒真,不豁免的话 reply-to-bot 的回应大概率变成裸消息,在群里
    // 看起来像接话而不是回复(2026-06-12 用户反馈的根因)。
    let suppressLatestQuote = false;
    if (job.chatId < 0 && !instructionInfo && !isDirectInteraction) {
      try {
        const recent8 = await getRecent(job.chatId, 8);
        const idx = recent8.findIndex((m) => m.messageId === formatted.messageId);
        // 触发消息必须在窗口内才评估(找不到 → 保守保留引用)
        if (idx >= 0) {
          const interleaved = recent8
            .slice(idx + 1)
            .some((m) => m.uid !== formatted.uid && m.role !== 'assistant' && !m.isBot);
          if (!interleaved) {
            const quoteRatio = chatStyle?.quoteRatio ?? 0.2;
            const suppressProb = 1 - Math.min(0.85, Math.max(0.08, quoteRatio * 2.5));
            suppressLatestQuote = Math.random() < suppressProb;
            if (suppressLatestQuote) {
              logger.debug(
                { chatId: job.chatId, messageId: formatted.messageId, suppressProb, quoteRatio },
                'quote suppressed by small-group policy',
              );
            }
          }
        }
      } catch (err) {
        logger.debug({ err, chatId: job.chatId }, 'quote-policy check failed (non-critical)');
      }
    }

// 9. Send all replies to Telegram
    const t6 = performance.now();
    const sentMessages: Array<{ messageId: number; text: string; targetMessageId?: number }> = [];
    const completedReplies = new Set<number>();
    const recordParts = (parts: ConfirmedDeliveryPart[], targetMessageId?: number) => {
      for (const part of parts) if (Number.isSafeInteger(part.messageId) && part.messageId > 0) {
        if (!sentMessages.some(item => item.messageId === part.messageId)) {
          sentMessages.push({ messageId: part.messageId, text: part.text, targetMessageId });
        }
      }
    };
    const recordSent = (sent: { messageId: number; parts?: ConfirmedDeliveryPart[] }, text: string, targetMessageId?: number) => {
      if (!Number.isSafeInteger(sent.messageId) || sent.messageId <= 0) {
        throw new DeliveryError({ status: 'suppressed', intentId: 'legacy-invalid-receipt', revision: 0,
          chatId: job.chatId, parts: [], plannedPartCount: 1, reason: 'invalid_receipt' });
      }
      recordParts(sent.parts ?? [{ messageId: sent.messageId, text, partIndex: 0 }], targetMessageId);
    };
    const recordEdit = (messageId: number, text: string) => {
      const prior = sentMessages.find(item => item.messageId === messageId);
      if (prior) prior.text = text;
    };
    // Targets already quote-replied in this burst. A multi-target reply (e.g.
    // [{reply to requester}, {reply to someone else}]) must quote EACH distinct
    // target; only repeat bubbles to an ALREADY-quoted target drop the quote
    // (so segmented replies to the same message don't quote it N times).
    const quotedTargets = new Set<number>();

    // ── Humanizer: read delay ──
    // Note: don't delete placeholder here — let it be edited into the first reply
    // in the send loop. Only delete if no placeholder exists (sentiment was "thinking").
    // Skip for DM — users expect instant response in private chat.

    const incomingLength = formatted.textContent?.length ?? 0;
    const isDmChat = job.chatId > 0;
    // 延迟构成:
    //   - 迟到分支(latenessSec):计划总迟到时长 − 已消耗的生成时间,
    //     剩余部分静默等待 —— "没在看手机的人不会显示正在输入"
    //   - 常规分支:短延迟人类分布采样(慢尾已移到迟到分支,这里不再有 15-40s)
    let readDelay: number;
    if (latenessSec !== undefined) {
      readDelay = Math.max(2.5, latenessSec - (Date.now() - genStartMs) / 1000);
    } else {
      const readDelayBase = isDmChat ? 0 : calculateReadDelay(incomingLength, humanizerConfig);
      if (readDelayBase > 0) {
        // H1.2: per 群节奏拟合 —— 用该群真人回复间隔中位数定 base,而不是
        // 全局固定 readDelayBase。拿不到群节奏(冷群/异常)时回退老路。
        let paceBase: number | null = null;
        if (!isDmChat && e.FLOOR_ENABLED) {
          try {
            const { fitGroupPace } = await import("../rhythm/group-pace.js");
            const recent20 = await getRecent(job.chatId, 20);
            if (recent20.length >= 2) {
              const paceFit = fitGroupPace(
                recent20.map((m) => m.timestamp),
                recent20.filter((m) => m.timestamp >= Math.floor(Date.now() / 1000) - 60).length,
              );
              // 融合:群节奏与内容长度各占一半 —— 长消息多看一会儿,快群整体更快
              paceBase = (paceFit + readDelayBase) / 2;
            }
          } catch { /* fail-soft: 回退老路 */ }
        }
        readDelay = paceBase !== null
          ? sampleHumanDelay(paceBase, { capSec: 8, tailProb: 0 })
          : sampleHumanDelay(readDelayBase, { capSec: 8, tailProb: 0 });
      } else {
        readDelay = 0;
      }
    }
    if (readDelay > 0) {
      // 只在最后 2-3 秒显示"正在输入"(刚拿起手机才开始打字);
      // 之前的整段 typing 会让 40 秒的"正在输入…"看起来像卡死。
      const typingLead = Math.min(readDelay, 2 + Math.random());
      const silentPart = readDelay - typingLead;
      logger.debug({ chatId: job.chatId, readDelay, silentPart, incomingLength }, 'Humanizer: read delay');
      // 关机可中止:迟到分支单次可睡 ~40s,曾独自超过强杀计时器(关机
      // 卡死挂点之一)。turn 打断与 Shutdown 都能叫醒;醒后自查抛
      // AI_ABORTED → actor 走 shutdown requeue(此刻尚未发送,重放安全)。
      const readAbort = mergeAbortSignals(undefined, job.turnContext?.signal, getShutdownSignal());
      if (silentPart > 0) {
        await sleepWithAbort(silentPart * 1000, readAbort);
        // 静默期内被打断 → 还没"看到",直接重规划
        if (job.turnContext?.signal?.aborted || getShutdownSignal().aborted) {
          throw new AIError("Turn interrupted during read delay", "send", "send", "AI_ABORTED");
        }
      }
      await sendChatAction(job.chatId, 'typing', formatted.messageThreadId);
      await sleepWithAbort(typingLead * 1000, readAbort);
      if (job.turnContext?.signal?.aborted || getShutdownSignal().aborted) {
        throw new AIError("Turn interrupted during read delay", "send", "send", "AI_ABORTED");
      }
    }

    // G10: 每回合"人味预算"(actor 模式)— 确认前缀/typo/撤回重发/后补编辑
    // 一回合最多触发一个,效果像偶发的真实行为而不是抽搐生成器。
    // 指令回复预算清零:让它"原样重复/翻译/报数"时不能被错别字篡改。
    let humanizerBudget = agencyReplyTransport
      ? 0
      : instructionInfo ? 0 : job.turnContext ? 1 : Number.POSITIVE_INFINITY;

    // ── Humanizer: ack prefix(纳入人味预算)──
    const totalReplyLength = replies.reduce((sum, r) => sum + (r.replyContent?.length ?? 0), 0);
    const ackPrefix = !agencyReplyTransport && humanizerBudget > 0
      ? decideAckPrefix(totalReplyLength, humanizerConfig)
      : { shouldSend: false as const, prefix: null, delay: 0 };
    if (ackPrefix.shouldSend) humanizerBudget--;

    const stickerPolicy = {
      enabled: !agencyReplyTransport && (override?.sticker_policy?.enabled ?? true),
      mode: override?.sticker_policy?.mode ?? "ai",
      // Model-declared position wins; the override is only a default for bubbles
      // that did not express a preference.
      sendPosition: override?.sticker_policy?.send_position ?? "after",
    };
    const replyQuoteEnabled = override?.reply_quote !== false;

    // ── Humanizer: thinking interjection (insert between 1st and 2nd segments) ──
    // Skip for DM — users expect instant response in private chat
    const thinkingResult = checkinReply || agencyReplyTransport || isDmChat
      ? { shouldInsert: false, text: '' }
      : decideThinkingInterjection(totalReplyLength, replies.length, humanizerConfig);
    if (thinkingResult.shouldInsert && replies.length >= 2) {
      const insertIdx = 1;
      replies.splice(insertIdx, 0, {
        replyContent: thinkingResult.text,
        targetMessageId: replies[0]!.targetMessageId,
        replyQuote: false,
        stickerIntent: [],
        isInterjection: true,
      });
      logger.debug({ chatId: job.chatId, text: thinkingResult.text }, 'Humanizer: thinking interjection inserted');
    }

    for (let replyIdx = 0; replyIdx < replies.length; replyIdx++) {
      const reply = replies[replyIdx]!;

      // 关机广播:首段之前 → 抛 AI_ABORTED(尚未发送,actor requeue 重放
      // 安全);已发出至少一段 → **break 而非 throw**(已发出的段落保留,
      // requeue 重放会双发,真人被打断也是把话咽回去而不是重说一遍)。
      if (getShutdownSignal().aborted) {
        if (replyIdx === 0) {
          if (maxPlaceholderMsgId) {
            await deleteMessage(job.chatId, maxPlaceholderMsgId).catch(() => {});
          }
          throw new AIError("Shutdown before send", "send", "send", "AI_ABORTED");
        }
        logger.info(
          { chatId: job.chatId, sent: sentMessages.length, dropped: replies.length - replyIdx },
          'Shutdown mid-send — remaining segments dropped',
        );
        break;
      }

      // ── Humanizer: ack prefix (send before first reply) ──
      // Skip for DM — users expect instant response in private chat.
      // 前缀**不带引用**:真人"嗯"一声只是占位,quote 由正文自己决定 ——
      // 否则同一条消息被"嗯"和正文各 reply 一次,非常机器人。
      if (!checkinReply && replyIdx === 0 && !isDmChat && ackPrefix.shouldSend && ackPrefix.prefix) {
        await sendChatAction(job.chatId, 'typing', formatted.messageThreadId);
        const ackDelay = humanizerConfig?.jitterEnabled !== false
          ? applyJitter(1.0, humanizerConfig?.jitterFactor ?? 0.2)
          : 1.0;
        await new Promise((resolve) => setTimeout(resolve, ackDelay * 1000));
        try {
          recordSent(await sendDirect(job.chatId, ackPrefix.prefix), ackPrefix.prefix);
        } catch (error) {
          if (error instanceof DeliveryError) recordParts(error.result.parts);
          if (deliveryFailureStatus(error, true) === 'unknown') {
            unconfirmedDelivery = 'unknown';
            break;
          }
        }
        // Pause between prefix and main content
        await sendChatAction(job.chatId, 'typing', formatted.messageThreadId);
        await new Promise((resolve) => setTimeout(resolve, (ackPrefix.delay ?? 1.5) * 1000));
      }

      // ── Humanizer: skip humanizer effects for interjection segments ──
      const isInterjection = reply.isInterjection === true;

      // ── Humanizer: typo injection ──
      // Skip for DM — users expect instant, clean response in private chat
      const humanizedText = reply.replyContent;
      const typoResult = !checkinReply && humanizerBudget > 0 && !isDmChat && !isInterjection && replyIdx === 0 && humanizedText.length >= 4
        ? (() => { const r = injectTypo(humanizedText, humanizerConfig); return r.typoIndex >= 0 ? r : null; })()
        : null;
      if (typoResult) humanizerBudget--;

      // ── Humanizer: delete-and-resend (skip for interjections and DM) ──
      const deleteResend = checkinReply || isDmChat || isInterjection || humanizerBudget <= 0
        ? { shouldDeleteResend: false, deleteDelay: 0, modifiedText: humanizedText }
        : decideDeleteResend(replyIdx, replies.length, humanizedText, humanizerConfig);
      if (deleteResend.shouldDeleteResend) humanizerBudget--;

      // ── MaiBot-style typing delay between segmented messages ──
      // First message uses the placeholder or sends immediately;
      // subsequent messages simulate human typing rhythm.
      //
      // Model-owned timing: when the reply declares delayMs, that IS the pause.
      // The host-drawn human distribution is only the fallback for bubbles that
      // did not express a timing preference — a real person knows how long they
      // want to pause, and an RNG must not overwrite that.
      if (replyIdx > 0) {
        const declaredDelayMs = reply.delayMs;
        if (declaredDelayMs !== undefined) {
          if (declaredDelayMs > 0) {
            await sendChatAction(job.chatId, 'typing', formatted.messageThreadId);
            await sleepWithAbort(declaredDelayMs, getShutdownSignal());
          }
        } else {
          const prevText = replies[replyIdx - 1]!.replyContent;
          // #1 段间打字延迟同样走人类分布(段间偶尔停顿想词,但尾巴收紧)
          const delay = sampleHumanDelay(calculateTypingDelay(prevText, segmenterConfig), {
            tailProb: 0.06,
            capSec: 8,
            floorSec: 0.2,
          });
          await sendChatAction(job.chatId, 'typing', formatted.messageThreadId);
          // 关机可中止(多段 ×8s 会叠加):提前醒后本段照发,下一轮循环顶部
          // 的 shutdown guard 负责收尾 —— 不在这里 break,保持"这句话发完"。
          await sleepWithAbort(delay * 1000, getShutdownSignal());
        }
      }

      // ── G10: model-owned hesitation — the model marked THIS line as one it
      // wants to brew on for a beat before sending (emphasis/turning point)
      if (reply.hesitateBefore && !isDmChat) {
        await sendChatAction(job.chatId, 'typing', formatted.messageThreadId);
        await new Promise((resolve) => setTimeout(resolve, 1200 + Math.random() * 1100));
      }

      try {
        let stickerFileId: string | undefined;
        let stickerFileUniqueId: string | undefined;
        let stickerIntent: string | undefined;
        if (
          stickerPolicy.enabled &&
          stickerPolicy.mode !== "off" &&
          reply.stickerIntent &&
          reply.stickerIntent.length > 0 &&
          // G2: 模型把贴纸当一等动作时跳过冷却(明确意图 > RNG 节流)
          (_stickerState(job.chatId).repliesSince >= STICKER_COOLDOWN_REPLIES || reply.modelStickerAct === true)
        ) {
          const candidates = getReadyStickersByIntent(reply.stickerIntent);
          if (candidates.length > 0) {
            candidates.sort((a, b) => b.score - a.score);
            const fresh = candidates.filter((c) => !_stickerState(job.chatId).ids.has(c.fileUniqueId));
            const pool = (fresh.length > 0 ? fresh : candidates).slice(0, 10);
            // The model chose the intent; resolving it to a concrete asset is a
            // host service. Prefer a sticker this chat has not seen recently, but
            // do not keep re-rolling until some heuristic is satisfied.
            const picked = pool[Math.floor(Math.random() * pool.length)]!;
            _trackRecentSticker(job.chatId, picked.fileUniqueId);
            stickerFileId = picked.fileId;
            stickerFileUniqueId = picked.fileUniqueId;
            stickerIntent = reply.stickerIntent[0];
          }
        }

        // Model-declared media position wins over the override default.
        const effectiveStickerPosition = reply.media?.position ?? stickerPolicy.sendPosition;

        if (stickerFileId && effectiveStickerPosition === "before") {
          const stickerMsgId = await sendSticker(job.chatId, stickerFileId).catch((err) => {
            logger.warn({ err, chatId: job.chatId }, "Sticker send (before) failed, continuing");
            return undefined;
          });
          if (stickerMsgId && stickerFileUniqueId) {
            socialDeliveredStickerCount += 1;
            recordStickerSent(job.chatId, stickerMsgId, stickerFileUniqueId, stickerFileId, stickerIntent);
          }
        }

        // Quote-reply the target UNLESS this exact target was already quoted in this
        // burst. Segments of one reply share a target → only the first quotes it.
        // A multi-target reply keeps a separate quote per distinct target, so a reply
        // aimed at someone other than the requester actually points at THEM.
        const targetAlreadyQuoted =
          reply.targetMessageId > 0 && quotedTargets.has(reply.targetMessageId);
        const quoteDroppedByPolicy =
          suppressLatestQuote && reply.targetMessageId === formatted.messageId;
        const replyToId =
          !replyQuoteEnabled || reply.replyQuote === false || reply.targetMessageId <= 0 || targetAlreadyQuoted || quoteDroppedByPolicy
            ? undefined
            : reply.targetMessageId;
        // quotedTargets is updated at the actual text-send site below, so sticker-only
        // bubbles don't falsely mark a target as already-quoted.

        const isStickerOnly = reply.replyContent.trim() === '[sticker]' && stickerFileId;

        // If AI wanted to send a sticker-only reply but no matching sticker was found,
        // fall back to an emoji based on stickerIntent instead of sending literal "[sticker]"
        if (reply.replyContent.trim() === '[sticker]' && !stickerFileId) {
          const INTENT_EMOJI: Record<string, string> = {
            happy: '😊', laughing: '😂', giggling: '🤭', grinning: '😄', beaming: '😁',
            cheerful: '😊', joyful: '🥳', excited: '🤩', cute: '🥰', content: '😌',
            sad: '😢', crying: '😭', sobbing: '😭', heartbroken: '💔', gloomy: '😔',
            angry: '😤', rage: '🤬', grumpy: '😾', fuming: '😡',
            surprised: '😲', shocked: '😱', astonished: '🤯', speechless: '😶',
            scared: '😨', terrified: '😱', nervous: '😰', anxious: '😟',
            shy: '😳', embarrassed: '😅', confused: '🤔', bored: '🥱',
            proud: '😤', grateful: '🙏', jealous: '😒', guilty: '😣',
            greeting: '👋', farewell: '👋', thanking: '🙏', apologizing: '🙏',
            encouraging: '💪', congratulating: '🎉', comforting: '🫂', cheering_up: '💪',
            agreeing: '👍', disagreeing: '🙅', facepalm: '🤦', eyeroll: '🙄',
            thumbs_up: '👍', thumbs_down: '👎', clapping: '👏', nodding: '😊',
            love: '❤️', wink: '😉', thinking: '🤔',
            sleepy: '😴', cool: '😎', fire: '🔥',
            roasting: '🔥', flirting: '😏', begging: '🥺', persuading: '🙏',
          };
          const intent = reply.stickerIntent?.[0] ?? '';
          const emoji = INTENT_EMOJI[intent] ?? '😊';
          reply.replyContent = emoji;
          logger.debug({ chatId: job.chatId, stickerIntent: intent, emoji }, 'AI wanted sticker but none found, falling back to emoji');
        }

        // ── Humanizer: sticker-only short reply (skip for interjections) ──
        const stickerOnlyResult = !checkinReply && !isInterjection
          ? decideEmojiReply(reply.replyContent.length, humanizerConfig)
          : { shouldReplace: false, intent: '' };
        let stickerOnlyFileId: string | undefined;
        let stickerOnlyFileUniqueId: string | undefined;

        // If sticker-only replacement triggered, try to find a sticker by intent
        if (stickerOnlyResult.shouldReplace && stickerPolicy.enabled && stickerPolicy.mode !== 'off') {
          const stickerCandidates = getReadyStickersByIntent([stickerOnlyResult.intent]);
          if (stickerCandidates.length > 0) {
            stickerCandidates.sort((a, b) => b.score - a.score);
            const fresh = stickerCandidates.filter((c) => !_stickerState(job.chatId).ids.has(c.fileUniqueId));
            const pool = (fresh.length > 0 ? fresh : stickerCandidates).slice(0, 5);
            const picked = pool[Math.floor(Math.random() * pool.length)]!;
            _trackRecentSticker(job.chatId, picked.fileUniqueId);
            stickerOnlyFileId = picked.fileId;
            stickerOnlyFileUniqueId = picked.fileUniqueId;
          }
        }

        // Use typo text if available, otherwise original
        const effectiveText = typoResult ? typoResult.typoedText : reply.replyContent;
        // If sticker-only replacement resolved a sticker, skip text send
        const skipTextSend = stickerOnlyFileId !== undefined && stickerOnlyResult.shouldReplace;

        // Start with actual text; a later edit changes history only after ACK.
        const recordedText = effectiveText;

        if (!isStickerOnly && !skipTextSend) {
          if (agencyReplyTransport && replyIdx === 0 && maxPlaceholderMsgId) {
            await deleteMessage(job.chatId, maxPlaceholderMsgId).catch(() => {});
            maxPlaceholderMsgId = undefined;
          }
          if (replyIdx === 0 && maxPlaceholderMsgId && !agencyReplyTransport) {
            // 审计 #39a:编辑失败时 placeholder 还停留在"思考中…",此时
            // 无条件 push 会把没送达的回复记成已发送(污染上下文/outcome)。
            const edited = await editMessage(job.chatId, maxPlaceholderMsgId, effectiveText)
              .then(() => true)
              .catch(error => {
                throw new DeliveryError({ status: deliveryFailureStatus(error, true),
                  intentId: `placeholder:${maxPlaceholderMsgId}`, revision: 0, chatId: job.chatId,
                  parts: [], plannedPartCount: 1, reason: 'edit_unconfirmed', error });
              });
            if (edited) {
              recordSent({ messageId: maxPlaceholderMsgId }, effectiveText, reply.targetMessageId);
              completedReplies.add(replyIdx);
              // ── Humanizer: typo correction (placeholder path) ──
              if (typoResult && typoResult.correction === 'edit') {
                const correctionDelay = humanizerConfig?.typoCorrectionDelay ?? DEFAULT_HUMANIZER_CONFIG.typoCorrectionDelay;
                await sendChatAction(job.chatId, 'typing', formatted.messageThreadId);
                await new Promise((resolve) => setTimeout(resolve, correctionDelay * 1000));
                await editMessage(job.chatId, maxPlaceholderMsgId, typoResult.originalText)
                  .then(() => recordEdit(maxPlaceholderMsgId!, typoResult.originalText)).catch(() => {});
                logger.debug({ chatId: job.chatId, original: effectiveText, corrected: typoResult.originalText }, 'Humanizer: typo corrected via edit (placeholder)');
              }
              // ── Humanizer: typo append (placeholder path — send correct char as follow-up) ──
              if (typoResult && typoResult.correction === 'append' && typoResult.correctChar) {
                const appendDelay = humanizerConfig?.typoCorrectionDelay ?? DEFAULT_HUMANIZER_CONFIG.typoCorrectionDelay;
                await sendChatAction(job.chatId, 'typing', formatted.messageThreadId);
                await new Promise((resolve) => setTimeout(resolve, appendDelay * 1000));
                const appendSent = await sendDirect(job.chatId, typoResult.correctChar);
                if (appendSent.messageId) {
                  recordSent(appendSent, typoResult.correctChar);
                }
                logger.debug({ chatId: job.chatId, typo: effectiveText, appended: typoResult.correctChar }, 'Humanizer: typo append (placeholder)');
              }
            } else {
              logger.warn({ chatId: job.chatId, maxPlaceholderMsgId }, 'Placeholder edit failed — reply not recorded as sent');
            }
          } else {
            // ── Voice reply (P5): model marked this reply as voice ──
            if (!checkinReply && reply.voice === true && e.TTS_ENABLED && !agencyReplyTransport) {
              let voiceAttempted = false;
              try {
                const { synthesizeVoice } = await import('../../ai/tts.js');
                const { sendVoice } = await import('../../bot/sender/telegram.js');
                const ogg = await synthesizeVoice(effectiveText.slice(0, 500));
                if (ogg) {
                  voiceAttempted = true;
                  await assertWaitRecoveryCurrent();
                  const voice = await sendVoice(job.chatId, ogg, { replyToId });
                  recordSent(voice, `[voice] ${effectiveText.slice(0, 500)}`, reply.targetMessageId);
                  completedReplies.add(replyIdx);
                  socialDeliveredVoiceCount += 1;
                  logger.info({ chatId: job.chatId }, 'Voice reply sent');
                  continue;
                }
              } catch (err) {
                if (voiceAttempted && deliveryFailureStatus(err, true) === 'unknown') throw err;
                logger.warn({ err, chatId: job.chatId }, 'Voice synthesis failed — falling back to text');
              }
            }
            const sent = agencyReplyTransport
              ? await (async () => {
                  await assertWaitRecoveryCurrent();
                  const agency = await dispatchReplyViaAgency({
                    chatId: job.chatId,
                    triggerMessageId: formatted.messageId,
                    segment: replyIdx,
                    text: effectiveText,
                    ...(replyToId !== undefined ? { replyToMessageId: replyToId } : {}),
                    ...(job.cognitiveAnchorEventId ? { cognitiveAnchorEventId: job.cognitiveAnchorEventId } : {}),
                  });
                  if (!agency.attempted || !agency.accepted || agency.messageId === undefined) {
                    throw new Error(`AGENCY_REPLY_REJECTED:${agency.reason ?? 'unknown'}`);
                  }
                  return { messageId: agency.messageId };
                })()
              : await sendDirect(job.chatId, effectiveText, replyToId, {
                  markAnswered: false,
                  ...(checkinReply ? { dedupPart: { anchorMessageId: formatted.messageId, index: replyIdx } } : {}),
                });
            recordSent(sent, effectiveText, reply.targetMessageId);
            completedReplies.add(replyIdx);
            // Mark this target quoted only after a real text reply went out with the quote.
            if (replyToId !== undefined) quotedTargets.add(replyToId);

            // ── Humanizer: delete-and-resend ──
            let currentMessageId: number | undefined = sent.messageId;
            let currentBaseText = recordedText;
            if (!agencyReplyTransport && deleteResend.shouldDeleteResend && sent.messageId) {
              await sendChatAction(job.chatId, 'typing', formatted.messageThreadId);
              await new Promise((resolve) => setTimeout(resolve, deleteResend.deleteDelay * 1000));
              await deleteMessage(job.chatId, sent.messageId).catch(() => {});
              await sendChatAction(job.chatId, 'typing', formatted.messageThreadId);
              const resendDelay = Math.min(calculateTypingDelay(deleteResend.modifiedText, segmenterConfig), 1.5);
              await new Promise((resolve) => setTimeout(resolve, resendDelay * 1000));
              const resent = await sendDirect(job.chatId, deleteResend.modifiedText, replyToId);
              recordSent(resent, deleteResend.modifiedText, reply.targetMessageId);
              logger.debug({ chatId: job.chatId, original: effectiveText, modified: deleteResend.modifiedText }, 'Humanizer: delete-and-resend');
              currentMessageId = resent.messageId;
              currentBaseText = deleteResend.modifiedText;
            }

            // ── Humanizer: typo correction via edit ──
            if (!agencyReplyTransport && typoResult && typoResult.correction === 'edit' && currentMessageId) {
              if (!waitRecovery && Math.random() < 0.4) {
                // #9 四成概率拖到几分钟后才想起来改(被打断就忘了)
                scheduleDeferredTypoFix(job.chatId, currentMessageId, typoResult.originalText, Math.floor(Date.now() / 1000));
              } else {
                const correctionDelay = humanizerConfig?.typoCorrectionDelay ?? DEFAULT_HUMANIZER_CONFIG.typoCorrectionDelay;
                await sendChatAction(job.chatId, 'typing', formatted.messageThreadId);
                await new Promise((resolve) => setTimeout(resolve, correctionDelay * 1000));
                await editMessage(job.chatId, currentMessageId, typoResult.originalText)
                  .then(() => recordEdit(currentMessageId!, typoResult.originalText)).catch(() => {});
                logger.debug({ chatId: job.chatId, original: effectiveText, corrected: typoResult.originalText }, 'Humanizer: typo corrected via edit');
              }
            }

            // ── Humanizer: typo append (send correct char as follow-up) ──
            if (!agencyReplyTransport && typoResult && typoResult.correction === 'append' && typoResult.correctChar) {
              const appendDelay = humanizerConfig?.typoCorrectionDelay ?? DEFAULT_HUMANIZER_CONFIG.typoCorrectionDelay;
              await sendChatAction(job.chatId, 'typing', formatted.messageThreadId);
              await new Promise((resolve) => setTimeout(resolve, appendDelay * 1000));
              const appendSent = await sendDirect(job.chatId, typoResult.correctChar);
              if (appendSent.messageId) {
                recordSent(appendSent, typoResult.correctChar);
              }
              logger.debug({ chatId: job.chatId, typo: effectiveText, appended: typoResult.correctChar }, 'Humanizer: typo append');
            }

            // ── Humanizer: afterthought edit (skip for interjections and DM) ──
            if (!agencyReplyTransport && !isDmChat && !isInterjection && currentMessageId && humanizerBudget > 0) {
              const afterthought = decideAfterthoughtEdit(currentBaseText, humanizerConfig);
              if (afterthought.shouldEdit) {
                humanizerBudget--;
                const afterthoughtDelay = humanizerConfig?.afterthoughtEditDelay ?? DEFAULT_HUMANIZER_CONFIG.afterthoughtEditDelay;
                const afterthoughtDelayJittered = humanizerConfig?.jitterEnabled !== false
                  ? applyJitter(afterthoughtDelay, humanizerConfig?.jitterFactor ?? 0.2)
                  : afterthoughtDelay;
                await sendChatAction(job.chatId, 'typing', formatted.messageThreadId);
                await new Promise((resolve) => setTimeout(resolve, afterthoughtDelayJittered * 1000));
                await editMessage(job.chatId, currentMessageId, afterthought.editedText)
                  .then(() => recordEdit(currentMessageId!, afterthought.editedText)).catch(() => {});
                logger.debug({ chatId: job.chatId, original: effectiveText, edited: afterthought.editedText }, 'Humanizer: afterthought edit');
              }
            }

            if (!agencyReplyTransport && stickerFileId && effectiveStickerPosition === "after") {
              const stickerMsgId = await sendSticker(job.chatId, stickerFileId).catch((err) => {
                logger.warn({ err, chatId: job.chatId }, "Sticker send (after) failed, continuing");
                return undefined;
              });
              if (stickerMsgId && stickerFileUniqueId) {
                socialDeliveredStickerCount += 1;
                recordStickerSent(job.chatId, stickerMsgId, stickerFileUniqueId, stickerFileId, stickerIntent);
              }
            }
          }
        } else if (skipTextSend && stickerOnlyFileId) {
          // ── Humanizer: sticker-only short reply (replaces text with sticker) ──
          // Delete placeholder if this was the first reply
          if (replyIdx === 0 && maxPlaceholderMsgId) {
            await deleteMessage(job.chatId, maxPlaceholderMsgId).catch(() => {});
          }
          const stickerMsgId = await sendSticker(job.chatId, stickerOnlyFileId).catch((err) => {
            logger.warn({ err, chatId: job.chatId }, "Sticker-only reply send failed");
            return undefined;
          });
          if (stickerMsgId && stickerOnlyFileUniqueId) {
            socialDeliveredStickerCount += 1;
            recordStickerSent(job.chatId, stickerMsgId, stickerOnlyFileUniqueId, stickerOnlyFileId, stickerOnlyResult.intent);
          }
          if (stickerMsgId) {
            recordSent({ messageId: stickerMsgId }, '[sticker]', reply.targetMessageId);
            completedReplies.add(replyIdx);
          }
        } else if (stickerFileId) {
          const stickerMsgId = await sendSticker(job.chatId, stickerFileId).catch((err) => {
            logger.warn({ err, chatId: job.chatId }, "Sticker-only send failed");
            return undefined;
          });
          if (stickerMsgId && stickerFileUniqueId) {
            socialDeliveredStickerCount += 1;
            recordStickerSent(job.chatId, stickerMsgId, stickerFileUniqueId, stickerFileId, stickerIntent);
          }
          // 审计 #39c:发送失败时不再 push messageId:0 幻影(messageId 0 会
          // 进 addAssistant 污染上下文;上面 sticker-only 分支早就是这个写法)
          if (stickerMsgId) {
            recordSent({ messageId: stickerMsgId }, '[sticker]', reply.targetMessageId);
            completedReplies.add(replyIdx);
          }
        }

        if (!completedReplies.has(replyIdx)) continue;
        _stickerState(job.chatId).repliesSince++;
        try { recordBotReply(job.chatId); } catch { /* non-critical */ }
        // Persist lastBotReplyAt to timing state (read by proactive-scan); the
        // tracking recordBotReply above does NOT write it, and the timing-gate one
        // is gated off by default.
        void recordTimingBotReply(job.chatId).catch(() => { /* non-critical */ });
      } catch (err) {
        if (err instanceof DeliveryError) {
          recordParts(err.result.parts, reply.targetMessageId);
          unconfirmedDelivery = deliveryErrorRouteStatus(err);
          if (err.result.reason === 'stale_wait_recovery') {
            logger.info({ chatId: job.chatId }, 'Wait recovery cancelled before next send');
            break;
          }
        } else if (deliveryFailureStatus(err, true) === 'unknown') {
          unconfirmedDelivery = 'unknown';
        }
        if (isNoSendPermissionError(err)) {
          sendPermissionDenied = true;
        }
        logger.error(
          { chatId: job.chatId, targetMessageId: reply.targetMessageId, err },
          "Failed to send reply in multi-reply sequence",
        );
        if (unconfirmedDelivery === 'unknown') break;
      }
    }
    timings["send"] = Math.round(performance.now() - t6);

    if (checkinReply) {
      logger.info({ planned: replies.length, confirmed: completedReplies.size,
        status: unconfirmedDelivery ?? (completedReplies.size === replies.length ? 'sent' : 'partial') }, 'Checkin reply delivery');
    }
    if (sentMessages.length === 0) {
      if (unconfirmedDelivery === 'suppressed' || unconfirmedDelivery === 'unknown') {
        await releaseHeldChatLock();
        return finishRouteObservation({ status: unconfirmedDelivery === 'suppressed' ? 'silent' : 'failed', deliveryStatus: unconfirmedDelivery, replyCount: 0 });
      }
      if (maxPlaceholderMsgId) await deleteMessage(job.chatId, maxPlaceholderMsgId).catch(() => {});
      if (sendPermissionDenied) {
        throw new Error("SEND_PERMISSION_DENIED");
      }
      throw new Error("All replies failed to send");
    }

    // 观测(A):每次回复的落点 —— 锚点是谁、发了几段、是否多锚点回合、内容预览。
    // 回复原文本不进日志,排查"该分人回复却揉成一句/只回最后一个人"没法复盘;
    // 这条补上。deliver 每锚点各跑一次 → 多锚点回合会有多条(每人一条)。
    logger.info(
      {
        chatId: job.chatId,
        anchorUid: formatted.uid,
        anchorName: formatted.fullName || formatted.username || String(formatted.uid),
        anchorMsgId: formatted.messageId,
        multiAnchor: job.turnContext?.isMultiAnchorTurn ?? false,
        burstUids: job.turnContext?.burstUids,
        segments: sentMessages.length,
        targets: sentMessages.map(item => item.targetMessageId).filter(Boolean),
        preview: sentMessages.map((s) => s.text).filter(Boolean).join(' ¦ ').slice(0, 200),
      },
      'Reply sent',
    );

    // Optional migration telemetry: link real legacy Telegram deliveries to
    // durable Agency runs without dispatching a second send operation.
    if (e.AGENCY_LEGACY_REPLY_OBSERVATION_ENABLED) {
      void import('../../agent/agency-reply-observation.js')
        .then(({ recordLegacyReplyObservations }) => {
          const observed = recordLegacyReplyObservations(
            sentMessages.map((sent, segment) => ({
              chatId: job.chatId,
              triggerMessageId: formatted.messageId,
              messageId: sent.messageId,
              text: sent.text,
              ...(job.cognitiveAnchorEventId ? { cognitiveAnchorEventId: job.cognitiveAnchorEventId } : {}),
              segment,
              judgeAction: judgeResult.action,
              replyPath: effectiveReplyPath,
            })),
          );
          logger.debug(
            { chatId: job.chatId, triggerMessageId: formatted.messageId, ...observed },
            'Legacy Reply delivery observed by Agency',
          );
        })
        .catch((err) => {
          logger.debug({ err, chatId: job.chatId }, 'Legacy Reply Agency observation failed (non-critical)');
        });
    }

    // 自发代发认领:回复本身就是 `/cmd@bot ...`(模型 direct 路径直接打命令,
    // 没走 USE_BOT_COMMAND 工具)→ 补登记 pending,让对方回执能被接回来。
    if (job.chatId < 0) {
      const first = sentMessages[0]?.text ?? "";
      if (/^\/[a-zA-Z][a-zA-Z0-9_]{0,30}@\w+/.test(first.trim())) {
        import("../tools/bot-delegation.js")
          .then(({ maybeRegisterTypedDelegation }) => maybeRegisterTypedDelegation(job.chatId, first, sentMessages[0]!.messageId))
          .catch(() => {});
      }
    }

    await reflectChatPathPolicy({
      chatId: job.chatId,
      message: formatted,
      botUid,
      effectiveReplyPath,
      replyText: sentMessages[0]?.text ?? "",
      toolsUsed: replyResult.toolsUsed,
      toolExecutionFailed: replyResult.toolExecutionFailed,
    }).catch((err) => {
      logger.debug({ err, chatId: job.chatId }, "Path policy reflection failed (non-critical)");
    });

    // Reset the loneliness clock — the bot just spoke in this chat (social-needs)
    if (job.chatId < 0 && sentMessages.length > 0) {
      import("../../tracking/social-needs.js")
        .then(({ markBotSpoke }) => markBotSpoke(job.chatId))
        .catch(() => {});
      // G9: speaking raises focus — the bot is now "in" the conversation
      if (e.TURN_FOCUS_ENABLED) {
        import("../turn/focus.js").then(({ bumpFocus }) => bumpFocus(job.chatId, 'bot_spoke')).catch(() => {});
      }
      // L2: 落点入持续内心(立场延续,下一回合别自相矛盾)
      import("../heart/mind.js").then(({ noteStance }) => noteStance(job.chatId, sentMessages[0]?.text ?? '')).catch(() => {});
      // L5: 惦记两段式收尾(review #7):回复确认发出后才核销已注入的旧
      // 惦记(prompt 拼装只 peek 不删,被打断/抑制时问题保留下次再追),
      // **再**记录本次回复的新问句 —— 同一个 key,顺序反了会误删新问句。
      if (!formatted.isBot && !formatted.isAnonymous) {
        const lastSent = sentMessages.at(-1)?.text ?? '';
        import("../../tracking/curiosity.js")
          .then(async ({ commitPendingQuestion, noteAskedQuestion }) => {
            await commitPendingQuestion(job.chatId, formatted.uid);
            await noteAskedQuestion(job.chatId, formatted.uid, lastSent);
          })
          .catch(() => {});
      }
    }

    // L1+L3:实时学习 + 发送时全量自评(群聊 + 私聊都跑;fire-and-forget)。
    // 这轮一来一回有没有值得回忆的事 + 刷新关系叙事 + ASI 自评滚 EMA/调人设器。
    if (!formatted.isBot && !formatted.isAnonymous && sentMessages.length > 0) {
      const triggerText = formatted.textContent || formatted.captionContent || '';
      const replyText = sentMessages.map((s) => s.text).filter(Boolean).join('\n');
      import("../../tracking/realtime-learn.js")
        .then(({ learnFromReply }) => learnFromReply({
          chatId: job.chatId,
          userId: formatted.uid,
          triggerText,
          replyText,
        }))
        .catch(() => {});
      // L3:每条回复发出后都自评(替代抽样 ASI)。signal 用当前已知(发送时通常无 followup → 中性)。
      if (e.ASI_SAMPLE_RATE > 0 && Math.random() <= e.ASI_SAMPLE_RATE) {
        import("../../tracking/asi-scoring.js")
          .then(({ scoreReplyAtSend }) => scoreReplyAtSend({
            chatId: job.chatId,
            triggerText,
            replyText,
            signal: 'sent',
          }))
          .catch(() => {});
      }
    }

    // G6: bounded self-continuation — the bot may follow up its own line a
    // beat later ("对了…"/sticker). Fire-and-forget; yields instantly to any
    // new user message via pending check + abort registry.
    // review R3#2:defer 回放也要抑制自我接话 —— 这条回复本身是被节流后
    // 延迟裁决出来的,再叠一条主动"对了…"跟进正好和节流意图相反。拆分
    // isWaitReplay/isDeferReplay 后 defer 回放的 isWaitReplay=false,必须
    // 显式带上 isDeferReplay,否则等于在最该收着的路径上多话。
    if (
      e.TURN_SELF_FOLLOWUP_ENABLED &&
      !unconfirmedDelivery &&
      job.turnContext &&
      !job.turnContext.isWaitReplay &&
      !job.turnContext.isDeferReplay &&
      job.chatId < 0 &&
      sentMessages.length > 0
    ) {
      import("../turn/self-continue.js")
        .then(({ maybeSelfContinue }) => maybeSelfContinue(job.chatId, botUid))
        .catch(() => {});
    }

    // Only fully acknowledged logical targets settle their own obligations.
    const answeredIds = Array.from(new Set(replies.map(reply => reply.targetMessageId))).filter(id =>
      id > 0 && replies.every((reply, index) => reply.targetMessageId !== id || completedReplies.has(index)));
    if (answeredIds.length > 0) {
      await import('../turn/answered-store.js').then(({ markAnswered }) => markAnswered(job.chatId, answeredIds)).catch(() => {});
      await import('../../meta/answered.js')
        .then(({ markMessageAnswered }) => Promise.all(answeredIds.map(id => markMessageAnswered(job.chatId, id))))
        .catch(() => {});
    }
    if (job.turnContext?.obligationId && answeredIds.includes(formatted.messageId)) {
      await updateObligationState(job.chatId, job.turnContext.obligationId, 'fulfilled').catch(() => {});
    }

    // 10. Save ALL sent assistant messages to context (parallel)
    const t7 = performance.now();
    await Promise.all(
      sentMessages.map((sent) =>
        addAssistant(job.chatId, { textContent: sent.text, messageId: sent.messageId }),
      ),
    );
    timings["saveAssistant"] = Math.round(performance.now() - t7);
    await releaseHeldChatLock();

    // Record a metadata-only expectation for group replies. Later Telegram
    // reply/reaction/repair events settle it; expiry handles observed silence.
    // This is telemetry only and deliberately does not alter the reply path.
    if (e.SOCIAL_PREDICTION_ENABLED === true && job.chatId < 0 && !formatted.isBot && formatted.uid > 0 && sentMessages.length > 0) {
      for (let i = 0; i < sentMessages.length; i++) {
        const sent = sentMessages[i]!;
        try {
          recordSocialDeliveryPrediction({
            chatId: job.chatId,
            botMessageId: sent.messageId,
            targetUserId: formatted.uid,
            triggerMessageId: formatted.messageId,
            ...(sent.targetMessageId ? { replyToMessageId: sent.targetMessageId } : {}),
            actionType: judgeResult.action,
          });
        } catch {
          /* social telemetry never blocks an already successful delivery */
        }
      }
    }

    // 11. Record reply outcome for FIRST reply (primary)
    if (e.OUTCOME_TRACKING_ENABLED && sentMessages.length > 0) {
      const first = sentMessages[0]!;
      recordReply(
        job.chatId, first.messageId, formatted.messageId,
        formatted.uid, formatted.textContent, first.text, judgeResult.action,
        args.cognitiveRouteObservationId,
      ).catch((err) => {
        logger.debug({ err, chatId: job.chatId }, "Outcome recording failed (non-critical)");
      });
    }

    // 11.5 Stage F: persist self-reply for self-history retrieval
    // Records every sent reply (not only first) so multi-message replies are captured.
    // The bot message id is stored so the observed outcome can later be attached to
    // this exact message (see tracking/self-history.ts closeSelfActOutcome).
    if (sentMessages.length > 0) {
      for (const sent of sentMessages) {
        try {
          recordSelfReply(job.chatId, formatted.uid, formatted.messageId, sent.text, sent.messageId);
        } catch (err) {
          logger.debug({ err, chatId: job.chatId }, "recordSelfReply failed (non-critical)");
        }
      }
    }

    // 11.6 NyatOS participation budget: spend one unit for ACTIVE speech only.
    //
    // The Phase 2.3 negative result (48 "speak" verdicts in 28 minutes, median
    // gap 7s, unresponsive to being told about its own repetition) is why the
    // host keeps a physical throttle. It is spent here — on a real delivery —
    // so the model's Frame can show a truthful "you have N left".
    //
    // Addressed replies (@ / reply-to-bot / DM) are exempt: failing to answer a
    // direct question is a different failure from over-participating, and the
    // old gates treated direct interaction as exempt too.
    if (e.NYATOS_BUDGET_ENABLED && sentMessages.length > 0 && !isDirectInteraction && job.chatId < 0) {
      void import('../../nyatos/budget.js')
        .then(({ spendParticipation, markActiveSpeech }) => {
          spendParticipation(job.chatId);
          // Also stamp the moment, so the next Frame can say "you just spoke".
          // The count alone cannot stop a burst (6 messages in a minute still
          // passes it) — this is the spacing half of the same throttle.
          markActiveSpeech(job.chatId);
        })
        .catch((err) => logger.debug({ err, chatId: job.chatId }, 'budget spend failed (non-critical)'));
    }

    const totalMs = Math.round(performance.now() - start);
    logger.debug(
      {
        chatId: job.chatId, messageId: formatted.messageId,
        action: judgeResult.action, replyPath: effectiveReplyPath,
        retrievalMode,
        recentCount: retrievedContext.recent.length,
        semanticCount: retrievedContext.semantic.length,
        threadCount: retrievedContext.thread.length,
        entityCount: retrievedContext.entity.length,
        retrievalMs: timings["retrieval"] ?? 0,
        replyMs: timings["reply"] ?? 0,
        replyCount: sentMessages.length,
        replyMsgIds: sentMessages.map((s) => s.messageId),
        totalMs, timings,
      },
      "Pipeline complete",
    );

    // G8 A/B 基线:回复数与端到端耗时。注意 totalMs 量的是**管线**耗时(从 job 开始
    // 到发完),不含消息在 BullMQ 里的排队时间 —— 口径要在两组之间一致,所以不去
    // 追求"真·端到端",只要同一把尺子。每条投递出去的消息各记一次。
    if (sentMessages.length > 0) {
      void import('../../metrics/social-ledger.js')
        .then(({ recordReplySent }) => {
          recordReplySent(job.chatId, totalMs);
          for (let i = 1; i < sentMessages.length; i++) recordReplySent(job.chatId);
        })
        .catch(() => { /* telemetry never breaks delivery */ });
    }
    recordSocialActDeliveryOutcome('sent', {
      deliveredBubbleCount: sentMessages.length,
      targetMessageIds: Array.from(quotedTargets),
      deliveredMessageIds: sentMessages.map((message) => message.messageId).filter((messageId) => messageId > 0),
      reactions: replyResult.reactions?.length ?? 0,
    });
    return finishRouteObservation({ status: 'sent', deliveryStatus: unconfirmedDelivery ?? 'sent', toolCalls: replyResult.toolsUsed.length, replyCount: sentMessages.length });
  } catch (err) {
    if (maxPlaceholderMsgId) {
      await deleteMessage(job.chatId, maxPlaceholderMsgId).catch(() => {});
    }
    if (err instanceof DeliveryError && err.result.reason === 'stale_wait_recovery') {
      recordSocialActDeliveryOutcome('blocked', { reason: 'stale_wait_recovery' });
      return finishRouteObservation({ status: 'blocked', deliveryStatus: 'suppressed', replyCount: 0 });
    }

    // Turn interrupt (G3): not a failure — propagate to the actor, which
    // waits the quiet period and replans with the new messages. No fallback
    // message, no error log.
    // 主判据用 signal.reason(最稳健,不依赖 SDK 是否包裹原始错误);裸 TurnInterrupt
    // (signal.throwIfAborted())与归一后的 AIError/AI_ABORTED 双保险——否则正常打断
    // 会落到下面的 error 日志 + 给用户发『出了点小故障』道歉。
    if (
      isCallerAbort(job.turnContext?.signal) ||
      (err instanceof Error && err.name === "TurnInterrupt") ||
      (err instanceof AIError && err.code === "AI_ABORTED")
    ) {
      logger.debug(
        { chatId: job.chatId, messageId: formatted.messageId },
        "Reply generation interrupted by new message, propagating for replan",
      );
      recordSocialActDeliveryOutcome('interrupted', { reason: 'turn_interrupted' });
      finishRouteObservation({ status: 'interrupted' });
      throw err;
    }

    const totalMs = Math.round(performance.now() - start);
    logger.error(
      { chatId: job.chatId, messageId: formatted.messageId, action: judgeResult.action, totalMs, timings, err },
      "Pipeline reply/send failed",
    );

    if (job.chatId < 0 && isNoSendPermissionError(err)) {
      try {
        // codex #5:权限失败 STOP 用短 TTL(20min),而非 state 默认 24h —— 真权限丢失
        // 仍会在下条消息再次触发 STOP,但**瞬时** 403/误判的白白静默窗口从 24h 砍到 20min
        // (direct 唤醒仍立即恢复)。
        await transitionToStop(job.chatId, formatted.uid, 20 * 60);
      } catch { /* non-critical */ }
      logger.warn(
        { chatId: job.chatId, triggerUid: formatted.uid },
        'Chat put into STOP due to missing send permission; short TTL (recovers on direct wakeup or 20min)',
      );
      recordSocialActDeliveryOutcome('failed', {
        reason: 'no_send_permission',
        observedEffects: { canSendText: false },
      });
      return finishRouteObservation({ status: 'failed' });
    }

    if (agencyReplyTransport) {
      logger.warn(
        { chatId: job.chatId, messageId: formatted.messageId },
        'Agency Reply authority transport failed; no legacy fallback',
      );
      recordSocialActDeliveryOutcome('failed', { reason: 'agency_transport_failed' });
      return finishRouteObservation({ status: 'failed' });
    }

    try {
      await sendDirect(job.chatId, "喵呜...本喵出了点小故障，稍后再试试吧 >_<");
    } catch {
      logger.warn({ chatId: job.chatId }, "Fallback message also failed");
    }
    recordSocialActDeliveryOutcome('failed', { reason: 'reply_or_send_failed' });
    return finishRouteObservation({ status: 'failed' });
  }
}
