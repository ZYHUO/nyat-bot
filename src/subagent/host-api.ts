import { assertPendingIntentCurrent, confirmPendingIntent } from '../meta/pending-intent.js';
import { readBackgroundEvidence, proposeBackgroundPublication, type BackgroundRun } from '../agent/background-publication.js';
import { BACKGROUND_CAPABILITY_METHODS, QQ_ASSIGNMENT_CAPABILITY_METHODS } from './capability-prompt.js';
import type { PendingIntentRef } from '../meta/pending-intent.js';
import { assertOutboundText, assertPublicSearchQuery } from '../shared/outbound-privacy.js';
import { incrCounter, observeHistogram } from '../metrics/registry.js';
import { samePlatformAccount } from '../shared/privacy-scope.js';
import { resolveOwnerDmReadContext } from '../shared/owner-memory-scope.js';
import type { ChatDirectoryResult } from './chat-directory.js';
import { env } from '../env.js';
import { logger } from '../shared/logger.js';
import { logTextMeta, logPriorMeta } from '../shared/log-text.js';
import { sendMessage, sendSticker, reactToMessage, sendChatAction } from '../bot/sender/telegram.js';
import { searchMemory, searchMemoryByUser, searchOwnerMemory } from '../memory/chroma.js';
import type { OwnerMemoryHit, ScoredMessage } from '../memory/chroma.js';
import { getReadyStickersByIntent } from '../knowledge/sticker/store.js';
import { getPersonIdentity, buildCrossGroupInjection } from '../tracking/person-identity.js';
import { isCrossContextPrivate } from '../memory/visibility.js';
import { isDM } from '../shared/chat.js';
import { isEchoOf } from '../shared/echo-text.js';
import { findTopicRepeat } from './topic-repeat.js';
import { markMessageAnswered, answeredTimestamps } from '../meta/answered.js';
import { isUnknownPlatformDelivery, withCodeActDeliveryIntent } from './delivery-hold.js';
import type { WaitRecoveryFence } from '../meta/types.js';
import { isTaskWaitRecoveryCurrent, requireTaskWaitRecovery } from '../meta/wait-recovery-fence.js';
import { DeliveryError, type DeliveryResult } from '../shared/delivery-result.js';
import { createQQAttachmentApi } from './qq-attachments.js';
import { isOneBotMessageRecalled } from '../platform/onebot-notices.js';
import { assertOneBotAssignmentTask, assertOneBotAssignmentReservation, reserveOneBotAssignmentSend,
  acknowledgeOneBotAssignmentSend, failOneBotAssignmentSend } from '../platform/onebot-assignment-store.js';
import { isCorrectionCooling, isLocallyCorrectionCooling } from '../pipeline/correction-cooldown.js';
import { getMuteState } from '../tracking/user-profile.js';
import { isPlatformInternalId } from '../platform/identity-store.js';
import { createQQBubbleBudget, planQQTextBubbles, resolveQQReplyAnchor } from './qq-delivery-policy.js';
import type { RecentSnapshot } from './recent-snapshot.js';
import { recordSendGuardRejection, runBoundedLlmGuard } from './send-guard.js';

/**
 * round 89：**同一锚点短时间内重复回复要拦。**
 *
 * 2026-09-23 抓到现行（用户："前言不搭后语 + 重复回复"）：
 * mid=13862 在 7 分钟内被回了 4 次——
 *   10:53:13 '不然呢，不然本喵怎么看得懂那些缩写喵'
 *   10:56:51 '不然本喵怎么知道 CN 是中国喵'
 *   10:59:52 '本喵是啾咪，不跟莹抢DeepSeekV4F的名号'
 *   11:00:18 '本喵不是DeepSeekV4F，本喵是啾咪喵'
 *
 * Redis 里 `xxb:meta:answered:<chat>:13862` 存着 **5 个时间戳**——
 * `markMessageAnswered` 一直在记，但读者只有 Heart decision 的 prompt 注入
 * （"这条你已经回过 N 次"）。那是**提示，不是闸**；而那 5 次发送里只有 1 次
 * 经过心流，其余走 subagent / CodeAct，压根不读账本。
 *
 * 三轮去重修的是三个形状：同任务内（round 1 repliedAnchors）、
 * 同文本 30s（round 65 前缀去重）、只记不拦（round 52）。
 * 这个形状——**跨任务、跨分钟、同一锚点、文本不同**——一次都没被挡。
 *
 * 近 6 小时量化：207 条带锚发送里 12 组是这种（5.8%）。
 *
 * 判据（保守）：同一锚点在 REPEAT_ANCHOR_WINDOW_SEC 内已被标过
 * REPEAT_ANCHOR_MAX 次 → 拦住第 N+1 次。窗口故意短（3 分钟）：
 * 隔了很久再回同一条是合理的（有人追问），密集重复才是问题。
 */
const REPEAT_ANCHOR_WINDOW_SEC = 180;
const REPEAT_ANCHOR_MAX = 2;
const BOOKKEEPING_FLUSH_TIMEOUT_MS = 30_000;

// round 171（计划 3c 提前）：**同一任务两次开口之间的最小间隔（秒）。**
//
// 现场（2026-09-23 15:05）：一个 CodeAct 任务在 51 秒内 4 次 sendText 调用，
// 每次 1-3 个气泡，共 11 个气泡。用户抱怨"说话太应激"。
//
// 为什么是 task 级而不是别的（k3 2026-09-24 裁决）：
//   · 不能用 `NYATOS_BUDGET_MIN_GAP_ADDRESSED_SEC`（chat 级全局阀门）——
//     那是"群里隔多久开一次口"，管不了"一个任务自己连开几次"；
//     而且 30s 是 round 68 按用户"33% 被咽回去"的抱怨否决不用的值。
//   · 不能用 `AGENT_TASK_SEND_BUDGET`（任务终身总额）——它数的是**调用**，
//     而 incident 是 4 次远未触 6 的顶；且调小会走 failsafe → raw sendMessage
//     → 绕过全部闸，用户收到的是"没搞定"的假失败（比连发更难解释）。
//   · task 级 burst 闸与上面两个都正交，**不可能回归 round 68**。
//
// 闸只管"调用"，不管分片——分片是同一句话的多个气泡（round 71 的理由）。
const TASK_BURST_GAP_SEC = 12;

// task 级"上次开口时间"的 Redis 键。只在一次 sendText 调用**完成**后写，
// 不在分片上写——否则同一调用的第 2 片会把第 1 片当上一次。
const taskLastSendKey = (taskId: string): string => `xxb:agent:lastsend:${taskId}`;
import type { ApplyOutcome, MasterActionOutcome } from '../allowlist/bot-flow.js';
import { appendCognitiveEvent } from '../agent/cognitive-events.js';
import {
  cognitiveReceiptsEnabledFor,
  recordActionReceipt,
  recordDeliveryReceipt,
  recordSilenceReceipt,
} from '../agent/cognitive-receipts.js';
import { buildRootCorrelationKey } from '../agent/cognitive-correlation.js';
import { recordPrediction } from '../agent/predictions.js';
import { recordSocialDeliveryPrediction } from '../agent/social-predictions.js';
import { isSocialActRecordingChat, recordLegacySocialActOutcome } from '../agent/social-act.js';

/** Cross-task memory of recent bot lines in this process (beats Redis/NyatDB lag). */
const recentBotTextsByChat = new Map<number, string[]>();

function rememberBotText(chatId: number, text: string): void {
  const arr = recentBotTextsByChat.get(chatId) ?? [];
  arr.push(text);
  while (arr.length > 6) arr.shift();
  recentBotTextsByChat.set(chatId, arr);
}

function isRecentBotEcho(chatId: number, text: string): string | undefined {
  for (const prior of recentBotTextsByChat.get(chatId) ?? []) {
    if (isEchoOf(text, prior)) return prior;
  }
  return undefined;
}

/** Same wording just sent in another chat (group→DM 串台复读). */
function isCrossChatBotEcho(
  chatId: number,
  text: string,
): { otherChatId: number; prior: string } | undefined {
  for (const [cid, arr] of recentBotTextsByChat) {
    if (cid === chatId) continue;
    for (const prior of arr) {
      if (isEchoOf(text, prior)) return { otherChatId: cid, prior };
    }
  }
  return undefined;
}

/** Test-only: clear the in-process recent-bot-text echo memory between cases. */
export function _resetHostApiRecentBotTextsForTests(): void {
  recentBotTextsByChat.clear();
}

/**
 * Telegram ack that stringifies safely in template literals.
 * Without this, `${await sendFile(...)}` becomes the literal "[object Object]".
 */
function makeSendAck(
  label: string,
  messageId: number,
): { messageId: number; toString(): string; [Symbol.toPrimitive](): string } {
  return {
    messageId,
    toString: () => label,
    [Symbol.toPrimitive]: () => label,
  };
}

/**
 * 连发事实注记：同一任务里距上一条发出仅 gapSec 秒时，sendText 回执里附一句
 * 人话事实，让模型自己意识到在刷屏/同义改写。不拦截——只报事实，说不说由它决定。
 * gapSec 为 null（本任务第一条）时不加注记。导出走纯函数是为了可单测。
 */
export function buildPacingAckSuffix(gapSec: number | null): string {
  if (gapSec === null || gapSec >= 90) return '';
  return `（距你上一条仅 ${gapSec} 秒——同一个意思别换个说法再发；真有新东西再说）`;
}

/** Record a delivery without copying user-visible text into the event log. */
function persistBotDeliveryEvent(input: {
  chatId: number;
  messageId: number;
  taskId?: string;
  kind: string;
  replyToMessageId?: number;
  cognitiveAnchorEventId?: string;
}): string | undefined {
  try {
    const result = appendCognitiveEvent({
      type: 'bot_delivery',
      source: isPlatformInternalId(input.chatId) ? 'host' : 'telegram',
      scope: input.taskId
        ? { visibility: 'task', taskId: input.taskId, chatId: input.chatId }
        : { visibility: 'chat', chatId: input.chatId },
      correlationId: input.taskId ? `task:${input.taskId}` : `telegram:${input.chatId}:delivery`,
      dedupeKey: `delivery:${input.taskId ?? input.chatId}:${input.messageId}`,
      ...(input.cognitiveAnchorEventId ? { causationId: input.cognitiveAnchorEventId } : {}),
      fact: {
        platform: isPlatformInternalId(input.chatId) ? 'qq' : 'telegram',
        chatId: input.chatId,
        messageId: input.messageId,
        taskId: input.taskId ?? null,
        kind: input.kind,
        replyToMessageId: input.replyToMessageId ?? null,
      },
    });
    return result?.event.id;
  } catch {
    /* delivery telemetry never blocks a successful send */
    return undefined;
  }
}

import { stripApiCallLines, findToolPlaceholder, findInternalStatusAck } from './send-text-guards.js';
export { stripApiCallLines, findToolPlaceholder, findInternalStatusAck } from './send-text-guards.js';

import { createExecutionAudit, attachExecutionAudit, type AuditSnapshot } from '../agent/execution-audit.js';
import { markTaskVisible } from '../agent/task-progress.js';
import { emitTaskRuntimeEvent } from '../agent/task-runtime-events.js';
import { recordSelfReply } from '../tracking/self-history.js';
import type { AcceptanceContract, AcceptanceCheck, AcceptanceResult } from '../agent/task-evidence.js';
import * as sandboxPaths from '../sandbox/paths.js';

export type DeliveryKind = 'conversation' | 'progress' | 'discovery' | 'clarification' | 'partial_result' | 'final';

export interface HostApi {
  telegram: {
    sendText: (text: string, replyToMessageId?: number, kind?: DeliveryKind) => Promise<{ messageId: number }>;
    sendFinal: (text: string, replyToMessageId?: number) => Promise<{ messageId: number }>;
    sendSticker: (fileId: string) => Promise<{ messageId: number }>;
    /** Deliver a sandbox file to the user (sendDocument). Path is sandbox-relative. */
    sendFile: (path: string, caption?: string) => Promise<{ messageId: number }>;
    /** 把沙盒里的图片当**照片**发（内联显示，发图首选；文档/代码文件才用 sendFile）。 */
    sendPhoto: (path: string, caption?: string) => Promise<{ messageId: number }>;
    readFile?: (handle: string) => Promise<{ fileName: string; mimeType: string; text: string; truncated: boolean }>;
    sendTextFile?: (name: string, text: string) => Promise<{ messageId: number }>;
    /** Synthesize + send a voice message (TTS). Falls back to {skipped} when TTS disabled. */
    sendVoice: (text: string) => Promise<{ messageId: number } | { skipped: true; reason: string }>;
    /**
     * 跨群送达（承诺闭环①）：把一条文字发到另一个群；可带沙盒相对路径文件
     * （券/图/报告当附件，text 变 caption）。仅主人 DM 任务可用，
     * 每任务限 2 次；目标必须是 bot 在的群。PROMISE_LOOP_ENABLED 门控。
     */
    sendToChat: (targetChatId: number, text: string, filePath?: string) => Promise<{ messageId: number }>;
    /** 仅主人私聊：查看已配置广播频道的实时状态、权限、配额与最近发帖。 */
    channelStatus: () => Promise<{
      configured: boolean;
      enabled: boolean;
      verified: boolean;
      channelId: number | null;
      title: string | null;
      link: string | null;
      memberStatus: string | null;
      canPost: boolean;
      postsToday: number;
      autonomousDailyMax: number;
      autonomousMinIntervalSec: number;
      lastPostAt: string | null;
      autonomousGate: { allowed: boolean; reason?: string; retryAfterSec?: number };
      recentPosts: Array<{ messageId: number; at: string; text: string }>;
    }>;
    /** 仅主人私聊：向主人配置并核验的广播频道发一条独立成帖广播（每任务限 1 条）。 */
    postChannel: (text: string) => Promise<{
      ok: true;
      channelId: number;
      title: string | null;
      link: string | null;
      messageId: number;
      postsToday: number;
    }>;
    react: (messageId: number, emoji: string) => Promise<boolean>;
    /**
     * 发起群投票（匿名单选，Telegram 原生 poll）。仅群聊；每任务限 1 次、
     * 每群每天限 2 次（真人也不会一天到晚发起投票）。question ≤200 字，
     * options 2-10 个各 ≤60 字。返回 {messageId}（0=被闸/失败）。
     */
    sendPoll: (question: string, options: string[]) => Promise<{ messageId: number }>;
    /**
     * 转发消息（forwardMessage）。底线硬闸只有 DM 禁转（私聊内容不外流）；
     * 群对群转不转、转什么由模型自己按隐私准则判断（别转私人信息/别把人吐槽的话
     * 转到当事人群里/别转敏感内容）。targetChatId 省略=当前群。
     * 每任务限 2 次、目标群每天限 3 次。返回 {messageId}（0=被闸/失败）。
     */
    forward: (fromChatId: number, messageId: number, targetChatId?: number) => Promise<{ messageId: number }>;
  };
  /**
   * 群管理动作（真人感：bot 是群管理就该能干活）。调用前自动权限自检——
   * bot 在该群没有对应管理权限时报错并指路（让群主开权限）。仅群聊；
   * 每群每小时合计限 10 次。mute 不许对主人/bot 自己下手。
   */
  admin: {
    /** 删消息（默认当前群；不许跨群删）。 */
    deleteMessage: (messageId: number) => Promise<{ ok: boolean }>;
    /** 临时禁言（minutes 1-1440）。 */
    mute: (uid: number, minutes: number) => Promise<{ ok: boolean }>;
    /** 解除禁言。 */
    unmute: (uid: number) => Promise<{ ok: boolean }>;
    /** 置顶/取消置顶。pin 返回 pinnedPreview（实际被 pin 消息的前 80 字）——立刻核对，错了 unpin 重 pin。 */
    pin: (messageId: number) => Promise<{ ok: boolean; pinnedPreview: string }>;
    unpin: (messageId: number) => Promise<{ ok: boolean }>;
    /**
     * 踢人（ban + 立即 unban = Telegram 真正的"请出群"）。**默认不可用**：
     * 要 ANTIAD_KICK_ENABLED，或该群已授权反广告（群主在群里说"开反广告"即可）。
     * 与 bots.command 共用同一把钥匙。不可逆——对方要自己加回来，所以是最后手段。
     */
    kick: (uid: number, opts?: { deleteMessages?: boolean }) => Promise<{ ok: boolean }>;
    /**
     * 群主**自助**开关本群反广告。requesterUid 必须是本群管理员/群主，
     * 否则抛 admin_not_group_admin。开了之后 Frame 才出现 [噪声] 行和 [授权] 行。
     */
    setAntiAd: (
      on: boolean,
      opts?: { minutes?: number; requesterUid?: number },
    ) => Promise<{ ok: boolean; chatId: number; on: boolean; minutes?: number }>;
  };
  /**
   * 借力别的 bot（bots.command）—— 尤其是**回复式代发**。
   *
   * 为什么需要它：别的 bot 回执上的 inline 按钮（nmbot 的「通过 / 拒绝 /
   * 拒绝并举报骚扰」）我们点不了——Telegram 的 callback_query 只能由真人点击
   * 产生，没有 API 能合成一次点击。但那些 bot 同时认命令，其中几条"必须回复
   * 某条消息才生效"。回复那条消息把命令发出去，效果就等于有人按了那个按钮。
   *
   * 不传 replyToMessageId = 普通代发（查股价/IP/歌那类，闸在 tryDelegateCommand）；
   * 传了 = 回复式代罚（闸更严：与 admin.kick 同一把群主授权 + 每群每小时上限）。
   */
  bots: {
    command: (opts: {
      bot: string;
      command: string;
      args?: string;
      /** 必填才会走回复式代罚；必须是最近 60 条里真实存在的 messageId。 */
      replyToMessageId?: number;
    }) => Promise<{ ok: boolean; text: string }>;
  };
  /** 群目录元数据与正文读取分别授权；查找结果包含范围、来源和不确定性。 */
  chats: {
    find: (query: string) => Promise<ChatDirectoryResult>;
    previewAssignment: (input: unknown) => ReturnType<typeof import('../platform/onebot-assignments.js').previewOneBotAssignment>;
    assignmentStatus: (id: string) => Promise<ReturnType<typeof import('../platform/onebot-assignments.js').getOneBotAssignmentStatus>>;
    /** 读另一个群的最近消息（本 bot 自己的上下文库，只读）。查「ta 回话了吗」用。 */
    recentMessages: (chatId: number, limit?: number) => Promise<string>;
  };
  /** 成员目录（2026-08-19）：按**人名/@username** 查这个人在 bot 在的哪些群、能不能私聊。 */
  members: {
    find: (
      name: string,
    ) => Promise<
      | Array<{
          uid: number;
          username: string;
          name: string;
          groups: Array<{ chatId: number; title: string }>;
          dmAvailable: boolean;
        }>
      | string
    >;
  };
  /**
   * 画摊子（2026-08-23）：画图交给专职画摊子子代理——教学 prompt 喂 SVG 手艺，
   * 产出 SVG 光栅化成 PNG。
   * 默认**异步自动送达**（autoSend 省略=true）：立即返回 {started}，画好由系统直接把
   * 照片发到当前会话（带 caption）——LLM 出 SVG 实测 20-70s，任何固定单轮预算都可能
   * 输（2026-08-24 画树事故：轮超时杀死了已生成的图的送达），所以不让模型等结果；
   * 模型 sendText 一句「在画了」再 endTask 即可。autoSend=false = 同步拿
   * {pngPath,svgPath} 自己投递（跨群 sendToChat 附件等场景），会占满本轮预算。
   * 每任务限 2 次；失败自动发一条翻车说明。
   */
  art: {
    draw: (
      description: string,
      opts?: { width?: number; height?: number; caption?: string; autoSend?: boolean },
    ) => Promise<
      | { started: true; note: string }
      | { pngPath: string; svgPath: string; width: number; height: number }
      | { error: string }
    >;
  };
  /** 关注目标（承诺闭环②）：把「等下/回头要做的事」立成 goal，unified-tick 到点执行。 */
  goals: {
    add: (
      topic: string,
      targetChatId?: number,
      checkInMinutes?: number,
    ) => Promise<{ goalId: number | null; reason: string }>;
  };
  /**
   * 群白名单（2026-08-20 bot 对话流，替代 miniapp 申请入口）。
   * apply 任何人私聊可用；approve/reject/list 仅主人 DM。ALLOWLIST_BOT_FLOW_ENABLED 门控。
   */
  allowlist: {
    /** 给群申请开通：target = 群ID(全形或去 -100 短形)/@username/t.me 链接。AI 自动审核。 */
    apply: (target: string, note?: string) => Promise<ApplyOutcome>;
    /** 主人放行待评判申请（requestId/chatId/@username/群名片段都行）。 */
    approve: (target: string) => Promise<MasterActionOutcome>;
    /** 主人拒掉待评判申请。 */
    reject: (target: string, reason?: string) => Promise<MasterActionOutcome>;
    /** 主人翻白名单记录：待评判/已通过/已拒绝 + AI 理由。 */
    list: () => Promise<string>;
  };
  memory: {
    search: (query: string) => Promise<string>;
    recallPerson: (uid: number, query: string) => Promise<string>;
    recentContext: (limit?: number) => Promise<string>;
    /** 搜 bot 自己做过的事/说过的话（session digest FTS）。查「我之前办到哪了」用。 */
    searchDigests: (query: string) => Promise<string>;
  };
  stickers: {
    pick: (mood?: string) => Promise<string | null>;
  };
  web: {
    /** Live web search (Gemini / xAI / Searx / DDG). */
    search: (query: string) => Promise<string>;
    /** 本地 RSS 谈资库的最新条目（源/标题/链接）——找「我之前分享过的新闻出处」先翻这里。 */
    feed: () => Promise<string>;
    /**
     * 宿主侧抓取一个 http(s) 文本资源（RSS/JSON/CSV/HTML…，≤512KB）并写进沙盒路径。
     * 沙盒本身没有网络——要处理外部数据：先 web.fetchToFile，再 computer.run 里的脚本读那个文件。
     * 返回 { ok, path, bytes, truncated } 或 { ok:false, reason }。
     */
    fetchToFile: (url: string, path: string) => Promise<{ ok: boolean; path?: string; bytes?: number; contentType?: string; truncated?: boolean; reason?: string }>;
  };
  /** Pixiv 公开全年龄搜图（只读；图片下载到沙盒路径，发送走 telegram.sendPhoto）。 */
  pixiv: {
    search: (query: string, limit?: number) => Promise<string>;
    download: (target: string) => Promise<{ path: string; id: string; bytes: number }>;
  };
  /** linux.sb 公开论坛只读浏览（最新/精华/板块列表、指定帖子、公开列表关键词匹配）。 */
  linuxsb: {
    latest: (sort?: string, limit?: number) => Promise<string>;
    topic: (target: string, limit?: number) => Promise<string>;
    search: (query: string, limit?: number) => Promise<string>;
  };
  meta: {
    /**
     * Ask Meta to do something Subagent cannot (journal.*, orchestration).
     * Queues Attention for the next Meta tick; does not block for a result.
     */
    request: (args: { action: string; detail?: string }) => Promise<{ queued: boolean; action: string }>;
  };
  runtime: {
    readPublicationEvidence: (request: { kind: 'message'; messageId: number }) => ReturnType<typeof readBackgroundEvidence>;
    proposePublication: (text: string, handles: string[]) => ReturnType<typeof proposeBackgroundPublication>;
    endTask: (summary: string) => void;
    setAcceptance: (checks: AcceptanceCheck[]) => void;
    verifyAcceptance: () => Promise<AcceptanceResult>;
    /** Any user-visible delivery happened, including intermediate messages. */
    didSendText: () => boolean;
    /** A final delivery was explicitly sent or the task was ended. */
    didProduceFinal: () => boolean;
    /** Unacknowledged QQ delivery closes this host; never treat it as a final receipt. */
    hasUnknownDelivery?: () => boolean;
    /** An intermediate delivery happened without ending the task. */
    didSendIntermediate: () => boolean;
    /** The last delivery kind, if any. */
    lastDeliveryKind: () => DeliveryKind | undefined;
    /** Mark that the task is waiting for a user answer, not finished. */
    waitForUser: (reason?: string) => void;
    isWaitingForUser: () => boolean;
    waitingReason: () => string | undefined;
    /**
     * CSR Phase D：发送前自报对用户反应的预测（可选）。
     * 下一条成功 send* 会带上这条预测（source=model），用于后续 prediction error 学习。
     */
    predict: (text: string, predictedSentiment?: number) => void;
    /** 有产出（文字或文件都算）——长任务续跑判断用。 */
    didProduce: () => boolean;
    /** Await ctx/timing writes so Meta callback sees the reply. */
    flushBookkeeping: () => Promise<void>;
    /** 模型没 return 时兜底：取走本任务被忽略的查询类工具结果摘要（executor 用）。 */
    drainUnviewedResults?: () => string[];
    /** 工作记忆：记下「在等什么/答应了什么」，30 分钟自动过期。 */
    setScratch: (text: string) => Promise<void>;
    /**
     * 跨天的未了事：明确答应过、或明确在等的（"明天告诉你"）。
     * 与 setScratch 的区别：那是本次对话的工作记忆（30 分钟），这是能记到明天的。
     * 只记**明确承诺**——随口说的话不该变成明天的开场白。
     */
    rememberThread: (note: string, kind?: 'promised' | 'waiting') => Promise<void>;
    /**
     * 自己约自己："这事我过几分钟再想想" / "我打算晚点回去看一眼"。
     * 这是 bot 唯一能主动发起未来的动作——不像 cron（host 定时）或 tick（周期
     * 轮询），这是**它自己决定什么时候再想一件事**。到点后由宿主在下次心跳时
     * 把这条唤醒呈现在它眼前（不是宿主替它做，是把"你当时约的事"还给它）。
     * delaySec 有上下限（MIN/MAX_WAKE_DELAY_SEC），约得太近/太远会被夹住。
     */
    scheduleSelfWake: (about: string, delaySec?: number) => void;
    /** 事办完了清掉（prefix 匹配，省略 = 全清）。 */
    clearScratch: (prefix?: string) => Promise<void>;
    /**
     * auto+plan 模式（借鉴 code harness 的 plan mode）：多步任务开头列计划，
     * 之后每轮 prompt 里能看到自己的计划照它推进。任务内状态，不落库。
     */
    setPlan: (steps: string[]) => void;
    /** executor 每轮读；dirty=自上轮注入后有更新。 */
    getPlan: () => { steps: string[]; dirty: boolean } | null;
    markPlanRead: () => void;
  };
  /** Computer-use sandbox (terminal/browser/files). Throws sandbox_disabled when off. */
  computer: Record<string, (...args: never[]) => Promise<unknown>>;
  /** 自我改良：改自己的 prompt 文件（git 快照 + 动机说明 + 热重载）。 */
  self: {
    editPrompt: (relativePath: string, newContent: string, motive: string) => Promise<{ ok: boolean; reason?: string; backup?: string | null }>;
    readPrompt: (relativePath: string) => Promise<{ ok: boolean; content?: string; reason?: string }>;
    listPrompts: () => Promise<string[]>;
  };
}

/** Computer-use namespace — terminal, browser, files. Disabled proxy when SANDBOX_ENABLED=false. */
function buildComputerApi(
  noteUnviewed?: (label: string, v: unknown) => void,
): Record<string, (...args: never[]) => Promise<unknown>> {
  if (!env().SANDBOX_ENABLED) {
    // Return a proxy that throws on any property access — model gets a clear error.
    // Guard against `then` to avoid thenable trap if model writes `await computer`.
    return new Proxy({}, {
      get(_t, key) {
        if (key === 'then') return undefined;
        return () => Promise.reject(new Error('sandbox_disabled'));
      },
    }) as Record<string, (...args: never[]) => Promise<unknown>>;
  }
  return {
    async env() {
      const { getSandboxEnvInfo } = await import('../sandbox/terminal.js');
      return getSandboxEnvInfo();
    },
    async run(command: never) {
      const { executeCommand } = await import('../sandbox/terminal.js');
      const v = await executeCommand(String(command));
      noteUnviewed?.(`computer.run(${String(command).slice(0, 40)})`, v);
      countTool('computer.run');
      return v;
    },
    async writeFile(path: never, content: never) {
      const { sandboxWriteFile } = await import('../sandbox/files.js');
      return sandboxWriteFile(String(path), String(content));
    },
    async readFile(path: never) {
      const { sandboxReadFile } = await import('../sandbox/files.js');
      return sandboxReadFile(String(path));
    },
    async listFiles(dir?: never) {
      const { sandboxListFiles } = await import('../sandbox/files.js');
      return sandboxListFiles(dir ? String(dir) : undefined);
    },
    async browse(url: never) {
      const { browserOpen } = await import('../sandbox/browser.js');
      return browserOpen(String(url));
    },
    async screenshot() {
      const { browserScreenshot } = await import('../sandbox/browser.js');
      return browserScreenshot();
    },
    async click(selector: never) {
      const { browserClick } = await import('../sandbox/browser.js');
      return browserClick(String(selector));
    },
    async type(selector: never, text: never) {
      const { browserType } = await import('../sandbox/browser.js');
      return browserType(String(selector), String(text));
    },
    async getText(selector?: never) {
      const { browserGetText } = await import('../sandbox/browser.js');
      const v = await browserGetText(selector ? String(selector) : undefined);
      noteUnviewed?.('computer.getText', v);
      countTool('computer.getText');
      return v;
    },
    async eval(js: never) {
      const { browserEval } = await import('../sandbox/browser.js');
      return browserEval(String(js));
    },
    async scroll(direction: never, amount?: never) {
      const { browserScroll } = await import('../sandbox/browser.js');
      return browserScroll(String(direction) as 'up' | 'down', amount ? Number(amount) : undefined);
    },
    async closeBrowser() {
      const { browserClose } = await import('../sandbox/browser.js');
      return browserClose();
    },
  };
}

export function createHostApi(
  chatId: number,
  opts: {
    onEnd: (summary: string) => void;
    acceptance?: AcceptanceContract;
    priorAudit?: AuditSnapshot;
    defaultReplyTo?: number;
    /** 本任务全部可引用的 messageId（burst 分人回复要 quote 不同的 id）；显式 replyTo 必须落在此集合。 */
    quoteIds?: number[];
    /** Burst siblings - mark answered only after successful sendText. */
    relatedQuoteIds?: number[];
    isClosed?: () => boolean;
    taskId?: string;
    /** Host-bound only; checked against the durable task/target binding. */
    qqAssignmentId?: string;
    backgroundRun?: BackgroundRun;
    pendingIntent?: PendingIntentRef;
    waitRecovery?: WaitRecoveryFence;
    /** User target used for prediction calibration dimensions. */
    targetUserId?: number;
    /** Max sendText calls (default 2; work mode may pass 5). */
    maxTextSends?: number;
    /**
     * 每发成功一条就调一次 —— executor 用它把发送数累计到 task.sendsUsed，
     * 让预算**跨段**生效（原来每段重建 host，textSent 归零，6 条/段的限额
     * 乘上 10 段就是 60 条，等于没拦）。
     */
    onSend?: () => void;
    /** Called before returning an unknown delivery error to the guest. */
    onDeliveryUnknown?: (code: string) => void | Promise<void>;
    onAssignmentDenied?: (code: string) => void;
    /** Max sendFile calls (default unlimited; self-play passes 1). */
    maxFileSends?: number;
    /** Telegram forum topic (supergroup thread) id; routes replies into the correct topic. */
    messageThreadId?: number;
    /** Durable cognitive event that caused this task/runtime activity. */
    cognitiveAnchorEventId?: string;
    /** Earliest attention ingest timestamp for this chat (ms), for ingress→ACK latency. */
    ingressAt?: number;
    /**
     * S04：与 prompt 组装共享的 request-scoped recent 快照。传了就不重复读
     * Redis/NyatDB，守卫看到的就是模型当时看到的那份上下文。
     */
    recentSnapshot?: RecentSnapshot;
  },
): HostApi {
  const sandboxRoot = (() => {
    try {
      const fn = (sandboxPaths as unknown as { resolveSandboxRoot?: () => string }).resolveSandboxRoot;
      if (typeof fn === 'function') return fn();
    } catch {
      void 0;
    }
    return '/tmp';
  })();
  const audit = createExecutionAudit(sandboxRoot, opts.acceptance, opts.priorAudit, {
    taskId: opts.taskId,
    chatId,
    cognitiveAnchorEventId: opts.cognitiveAnchorEventId,
  });
  const banned = env().CODEACT_BANNED_WORDS;
  let ended = false;
  let textSent = 0;
  let sendActionSeq = 0;
  let finalSent = false;
  let deliveryUnknown = false;
  let waitRecoveryClosed = false;
  let deliveryTail: Promise<void> = Promise.resolve();
  let intermediateSent = false;
  let lastDeliveryKind: DeliveryKind | undefined;
  let waitingForUser = false;
  let waitingReason = '';
  let pendingPrediction: { text: string; sentiment: number } | null = null;
  let fileSent = 0;
  let pollSent = false;
  let forwardsSent = 0;
  let artDraws = 0;
  // auto+plan：任务内计划（setPlan 写入，executor 每轮读 dirty 注入 prompt）
  let currentPlan: string[] | null = null;
  let planDirty = false;
  let lastSentNorm = '';
  let lastTextSentAt = 0;
  let metaRequested = false;
  // 承诺闭环：本任务发出过的文字（backstop 扫承诺措辞用）、跨群送达次数、是否已立 goal。
  const sentTexts: string[] = [];
  let crossSends = 0;
  let channelPosts = 0;
  let goalAdded = false;
  const maxTextSends = opts.maxTextSends ?? 2;
  const qqTextBudget = isPlatformInternalId(chatId) ? createQQBubbleBudget(maxTextSends) : undefined;
  const maxFileSends = opts.maxFileSends ?? Number.POSITIVE_INFINITY;
  const pendingBookkeeping: Promise<unknown>[] = [];
  /** In-flight telegram/web ops — models often forget `await` before endTask. */
  const inflightOps = new Set<Promise<unknown>>();

  /**
   * 承诺闭环③ 兜底（LLM 判定，非规则引擎）：endTask 时把本任务发出的文字交给
   * 便宜 LLM 判「bot 是不是承诺了没兑现/没登记的事」——是且模型既没 goals.add
   * 也没 sendToChat → 自动补立 goal（origin promise-backstop）。fail-soft，
   * LLM 失败就当没承诺（宁可漏，不误立）。
   */
  const promiseBackstop = async (): Promise<void> => {
    try {
      if (!env().PROMISE_LOOP_ENABLED || opts.backgroundRun || opts.qqAssignmentId) return;
      if (goalAdded || crossSends > 0) return;
      if (sentTexts.length === 0) return;
      if (opts.waitRecovery) await requireTaskWaitRecovery({ chatId, ...opts });
      assertPendingIntentCurrent(opts.pendingIntent);
      const said = sentTexts.map((t) => t.slice(0, 200)).join('\n');
      const { callWithFallback } = await import('../ai/fallback.js');
      const res = await callWithFallback({
        usage: env().PROMISE_CHECK_USAGE,
        messages: [
          {
            role: 'system',
            content:
              'bot 刚刚对用户说了下面这些话。判断：bot 是否承诺了将来的动作（送去/转发/提醒/等下做/回头给…），而且这次对话里并没有完成它？普通闲聊、已经完成了的事、没承诺 → false。只输出 JSON：{"promise": true|false, "topic": "一句话事项(≤30字, promise=false 时空串)"}。topic 必须具体——谁+做什么（给某人送什么/查什么/提醒什么），「帮忙做某事」「处理事情」这类空泛写法等于没提取出来，直接判 false',
          },
          { role: 'user', content: said },
        ],
        maxTokens: 120,
        temperature: 0,
        maxTimeoutMs: 8_000,
        allowHedge: false,
      });
      assertPendingIntentCurrent(opts.pendingIntent);
      const m = (res.content || '').match(/\{[\s\S]*\}/);
      if (!m) return;
      let verdict: { promise?: boolean; topic?: string };
      try {
        verdict = JSON.parse(m[0]) as { promise?: boolean; topic?: string };
      } catch {
        return;
      }
      const topic = String(verdict.topic ?? '').trim().slice(0, 60);
      if (!verdict.promise || !topic) return;
      const [{ createGoal }, { createDebt }] = await Promise.all([
        import('../agent/goals.js'), import('../agent/cognitive-debts.js'),
      ]);
      // A cancelled or superseded promise must not come back as autonomous work.
      // Both imports finish before this final synchronous source fence/write.
      if (opts.waitRecovery) await requireTaskWaitRecovery({ chatId, ...opts });
      assertPendingIntentCurrent(opts.pendingIntent);
      if (goalAdded || crossSends > 0) return;
      const id = createGoal({
        topic: `兑现承诺: ${topic}`,
        origin: `promise-backstop:${opts.taskId ?? ''}`.slice(0, 64),
        chatId,
        checkIntervalSec: 900,
      }, env().GOAL_MAX_ACTIVE);
      if (id) {
        logger.info({ chatId, goalId: id, topic }, 'promise backstop(llm): goal created from bot own text');
      }
      // Cognitive Debt：承诺同时是一笔未完成认知，goal 兑现/超时前始终可见。
      createDebt({
        chatId,
        taskId: opts.taskId,
        kind: 'promise',
        statement: `对用户承诺了: ${topic}`,
        sourceEventIds: opts.taskId ? [`task:${opts.taskId}`] : [],
        priority: 8,
        confidence: 0.9,
        ttlSec: 3 * 24 * 3600,
        nextCheckInSec: 900,
      });
    } catch (err) {
      logger.debug({ err, chatId }, 'promise backstop failed (non-critical)');
    }
  };

  /**
   * 本任务已经引用过的消息 id。
   *
   * 2026-09-19 实测：一个任务对「眼熟」连发 3 条，其中第 1、3 条都带
   * replyTo=265827 —— 用户看到的就是"两条回复指向同一个人"，观感是复读+抢话。
   * 既有规则"分句仅首条带 reply_to"只在**单次** sendText 内部生效，
   * 挡不住模型发起多次独立 sendText。
   *
   * burst 分人要回复不同 id 的合法场景不受影响：那些 id 本来就是不同的。
   */
  const repliedAnchors = new Set<number>();
  const pendingAnchors = new Set<number>();
  /** Nyat Trench L1：本任务被壳拦下的原因（空 = 没被拦）。供 endTask 时回灌给模型。 */
  const blockedByGate: string[] = [];

  const assertOpen = () => {
    if (waitRecoveryClosed) throw new Error('wait_recovery_task_closed');
    if (opts.pendingIntent && (opts.pendingIntent.chatId !== chatId || opts.pendingIntent.senderId !== opts.targetUserId
      || opts.pendingIntent.threadId !== (opts.messageThreadId ?? 0))) throw new Error('pending_intent_mismatch');
    assertPendingIntentCurrent(opts.pendingIntent);
    if (deliveryUnknown) throw new Error('delivery_unknown_task_closed');
    if (opts.isClosed?.()) throw new Error('host_closed');
    if (opts.taskId || opts.qqAssignmentId) try {
      assertOneBotAssignmentTask({ id: opts.taskId ?? '', chatId, qqAssignmentId: opts.qqAssignmentId });
    } catch (error) {
      const code = error && typeof error === 'object' && 'code' in error ? String(error.code) : 'store_unavailable';
      opts.onAssignmentDenied?.(code);
      throw error;
    }
    if (isPlatformInternalId(chatId) && isLocallyCorrectionCooling(chatId)) throw new Error('qq_correction_cooldown');
    if (isPlatformInternalId(chatId) && [opts.defaultReplyTo, ...(opts.quoteIds ?? []), ...(opts.relatedQuoteIds ?? [])]
      .some(id => id !== undefined && isOneBotMessageRecalled(chatId, id))) throw new Error('qq_message_recalled');
  };

  const assertAssignmentSendPreferences = (reservationId: string): void => {
    const grant = assertOneBotAssignmentReservation(reservationId);
    for (const uid of new Set([grant.controllerChatId, opts.targetUserId].filter((value): value is number => value !== undefined))) {
      if (getMuteState(chatId, uid).level !== 0) throw new Error('qq_assignment_muted');
    }
  };

  const sendWithDeliveryGuard = <T>(operation: () => Promise<T>, assignmentReservationId?: string): Promise<T> => {
    // Already-entered parallel guest calls wait here, then observe the closure
    // from the first uncertain receipt before another external send can begin.
    const pending = deliveryTail.then(async () => {
      assertOpen();
      try {
        return await withCodeActDeliveryIntent(opts.taskId, chatId, async () => {
          // The durable claim awaits Redis. Input may change while it is being
          // persisted, including for reactions without a sender callback.
          try {
            if (opts.qqAssignmentId) {
              const { isAsleepStrict } = await import('../tracking/sleep.js');
              if (await isAsleepStrict()) throw new Error('qq_assignment_sleeping');
            }
            if (isPlatformInternalId(chatId) && await isCorrectionCooling(chatId)) throw new Error('qq_correction_cooldown');
            assertOpen();
            if (opts.qqAssignmentId) {
              if (!assignmentReservationId) throw new Error('qq_assignment_text_only');
              assertAssignmentSendPreferences(assignmentReservationId);
            }
          }
          catch (cause) {
            throw Object.assign(new Error('delivery_fence_changed', { cause }), {
              code: 'delivery_fence_changed', delivery: 'not_sent' as const,
            });
          }
          return operation();
        }, { waitRecovery: opts.waitRecovery, messageThreadId: opts.messageThreadId });
      } catch (error) {
        if (error && typeof error === 'object' && 'code' in error && error.code === 'wait_recovery_stale') {
          waitRecoveryClosed = true; waitingForUser = false; ended = true;
          opts.onEnd('failed_input_superseded');
        }
        if (isUnknownPlatformDelivery(chatId, error)) {
          deliveryUnknown = true;
          waitingForUser = false;
          const code = 'code' in (error as object) && typeof (error as { code?: unknown }).code === 'string'
            ? (error as { code: string }).code : 'delivery_unknown';
          try { await opts.onDeliveryUnknown?.(code); }
          catch { logger.error({ taskId: opts.taskId }, 'Unknown delivery hold persistence failed; host remains closed'); }
        }
        throw error;
      }
    });
    deliveryTail = pending.then(() => undefined, () => undefined);
    return pending;
  };
  // Keep ordinary legacy transports unchanged; recovered WAIT tasks use the
  // same final logical-send fence for every delivery form.
  const guardWaitDelivery = <T>(operation: () => Promise<T>): Promise<T> =>
    opts.waitRecovery ? sendWithDeliveryGuard(operation) : operation();

  const trackInflight = <T>(p: Promise<T>): Promise<T> => {
    inflightOps.add(p);
    // Attach handler so reject-before-await (tests / fire-and-forget) isn't "unhandled"
    void p.finally(() => inflightOps.delete(p)).catch(() => undefined);
    return p;
  };

  const assertNotBanned = (text: string) => {
    const hit = banned.find((w) => w && text.includes(w));
    if (hit) throw new Error(`banned_word:${hit}`);
  };

  const parseMsgId = (raw?: number): number | undefined => {
    if (raw === undefined || raw === null) return undefined;
    const n = typeof raw === 'string' ? Number(raw) : Number(raw);
    if (Number.isFinite(n) && n > 0) return Math.floor(n);
    return undefined;
  };

  const resolveReplyTo = (replyToMessageId?: number): number | undefined => {
    const explicit = parseMsgId(replyToMessageId);
    const fallback = parseMsgId(opts.defaultReplyTo);
    // 本任务可引用的消息集合（burst 分人回复要 quote quotes 里不同的 id）
    const allowed = new Set(
      (opts.quoteIds ?? []).map((n) => Math.floor(Number(n))).filter((n) => n > 0),
    );
    if (fallback) allowed.add(fallback);

    // 显式传了不在本任务 quotes 里的 id → 串台风险（DM 曾把群 messageId 贴进来），拦。
    //
    // round 1（新 goal）：**显式 > 兜底 > 不引用**。原注释写的"省略 = 不引用"是
    // 2026-08-22 的选择，那个选择在 20+ 秒延迟下让 56% 的群聊回复不带引用——
    // 读者只能靠时间戳猜在回谁。见 1083 行 sendText 里的长注释。
    // 兜底契约放这里做：显式给的才过白名单；兜底是宿主自己算的触发消息，必然合法。
    if (explicit !== undefined && allowed.size > 0 && !allowed.has(explicit)) {
      logger.warn(
        { chatId, fromModel: explicit, allowed: [...allowed], dm: isDM(chatId) },
        'host sendText: reject model replyTo ∉ task quotes',
      );
      throw new Error(
        `reply_to_mismatch: model used #${explicit}, not in this task's quotes (${[...allowed].join('/')}). ` +
          `Omit replyTo (no quote) or pass one of the task quotes, then retry sendText.`,
      );
    }
    return explicit;
  };

  const track = (p: Promise<unknown>) => {
    pendingBookkeeping.push(p);
    return p;
  };

  /**
   * 「只回 ok」事故的机制修复（2026-08-21 goal_2：web.search 明明返回 1247 字，
   * 模型没 return → 以为工具坏了 → 向主人报「办不到」）。查询类工具的结果在这里
   * 留一份摘要；模型本步没 return 时由 executor 捡回附进 output。
   */
  const unviewedResults: string[] = [];
  const noteUnviewed = (label: string, v: unknown): void => {
    try {
      if (unviewedResults.length >= 5) return;
      const s = (typeof v === 'string' ? v : JSON.stringify(v)) || '';
      if (!s) return;
      unviewedResults.push(`${label} → ${s.slice(0, 300)}${s.length > 300 ? '…' : ''}`);
    } catch {
      /* best-effort */
    }
  };

  /** allowlist 命名空间的公共 deps 组装（apply/approve/reject/list 共用）。 */
  const buildAllowlistDeps = async () => {
    const { getBot, getBotUid } = await import('../bot/bot.js');
    const { getRedis } = await import('../db/redis.js');
    const botFlow = await import('../allowlist/bot-flow.js');
    const { callAllowlistReviewModel } = await import('../allowlist/ai-call.js');
    return {
      botFlow,
      deps: {
        redis: getRedis(),
        bot: getBot(),
        config: botFlow.configFromEnv(env()),
        aiCall: callAllowlistReviewModel,
        getRecentContext: botFlow.defaultGetRecentContext,
        masterUid: env().MASTER_UID,
        botUid: getBotUid(chatId),
      },
    };
  };

  // S07：默认 OFF。开启后只对灰度 chat 生效，旧路径逐字不变。
  const sendGuardLayered = (() => {
    try {
      const e = env();
      if (e.SEND_GUARD_LAYERED_ENABLED !== true) return { enabled: false, timeoutMs: 1200, shadow: false };
      const ids = Array.isArray(e.SEND_GUARD_LAYERED_CHAT_IDS) ? e.SEND_GUARD_LAYERED_CHAT_IDS : [];
      if (ids.length > 0 && !ids.includes(chatId)) return { enabled: false, timeoutMs: 1200, shadow: false };
      const raw = Number(e.SEND_GUARD_LLM_TIMEOUT_MS ?? 1200);
      return {
        enabled: true,
        timeoutMs: Number.isFinite(raw) && raw > 0 ? raw : 1200,
        shadow: e.SEND_GUARD_LLM_SHADOW === true,
      };
    } catch {
      return { enabled: false, timeoutMs: 1200, shadow: false };
    }
  })();

  const api: HostApi = {
    telegram: {
      sendText(text: string, replyToMessageId?: number, kind: DeliveryKind = 'conversation') {
        const actionId = `send_text:${opts.taskId ?? chatId}:${++sendActionSeq}`;
        let plannedParts = 1;
        let ackedParts = 0;
        const ackedIds: number[] = [];
        const receiptRootKey = (anchorMessageId: number | undefined): string | null => buildRootCorrelationKey({
          ...(opts.cognitiveAnchorEventId ? { anchorEventId: opts.cognitiveAnchorEventId } : {}),
          chatId,
          ...(anchorMessageId !== undefined ? { messageId: anchorMessageId } : {}),
          ...(opts.taskId ? { taskId: opts.taskId } : {}),
        });
        const emitSocialActOutcome = (
          status: 'sent' | 'blocked' | 'failed' | 'interrupted',
          reason?: string,
        ): void => {
          try {
            const current = env();
            const recording = isSocialActRecordingChat(chatId, {
              dualCoreEnabled: current.SOCIAL_DUAL_CORE_ENABLED === true,
              dualCoreChatIds: current.SOCIAL_DUAL_CORE_CHAT_IDS,
              shadowEnabled: current.SOCIAL_ACT_SHADOW_ENABLED === true,
              shadowChatIds: current.SOCIAL_ACT_SHADOW_CHAT_IDS,
            });
            if (!recording) return;
            const anchorMessageId = replyToMessageId !== undefined && replyToMessageId > 0
              ? replyToMessageId
              : opts.defaultReplyTo !== undefined && opts.defaultReplyTo > 0
                ? opts.defaultReplyTo
                : undefined;
            if (anchorMessageId === undefined) return;
            recordLegacySocialActOutcome({
              chatId,
              messageId: anchorMessageId,
              status,
              ...(reason ? { reason } : {}),
              completedAt: Math.floor(Date.now() / 1000),
              plannedBubbleCount: plannedParts,
              deliveredBubbleCount: ackedParts,
              targetMessageIds: [anchorMessageId],
              deliveredMessageIds: ackedIds,
            });
          } catch (err) {
            logger.debug({ err, chatId }, 'host sendText SocialAct outcome failed (non-critical)');
          }
        };
        const emitFailureReceipts = (reason: string, decisionKnown: boolean, unknownDelivery: boolean): void => {
          if (unknownDelivery || ackedParts > 0) {
            emitSocialActOutcome('interrupted', unknownDelivery ? 'unknown_delivery' : 'partial_delivery');
          } else if (decisionKnown) {
            emitSocialActOutcome('blocked', reason);
          } else {
            emitSocialActOutcome('failed', reason);
          }
          if (!cognitiveReceiptsEnabledFor(chatId)) return;
          const anchorMessageId = replyToMessageId !== undefined && replyToMessageId > 0
            ? replyToMessageId
            : opts.defaultReplyTo !== undefined && opts.defaultReplyTo > 0
              ? opts.defaultReplyTo
              : undefined;
          const stage = unknownDelivery || ackedParts > 0
            ? 'unknown'
            : decisionKnown ? 'blocked' : 'failed';
          try {
            const rootKey = receiptRootKey(anchorMessageId);
            if (unknownDelivery || ackedParts > 0) {
              recordDeliveryReceipt({
                ...(rootKey ? { rootKey } : {}),
                chatId,
                actionId,
                status: ackedParts === 0 ? 'unknown' : ackedParts >= plannedParts ? 'delivered' : 'partial',
                plannedParts,
                deliveredParts: ackedParts,
                messageIds: ackedIds,
                surface: chatId > 0 ? 'dm' : 'group',
                ...(opts.taskId ? { taskId: opts.taskId } : {}),
                ...(anchorMessageId !== undefined ? { messageId: anchorMessageId } : {}),
              });
            } else {
              recordSilenceReceipt({
                ...(rootKey ? { rootKey } : {}),
                chatId,
                stage: 'send_guard',
                reason,
                ...(anchorMessageId !== undefined ? { messageId: anchorMessageId } : {}),
                ...(opts.taskId ? { taskId: opts.taskId } : {}),
              });
            }
            recordActionReceipt({
              ...(rootKey ? { rootKey } : {}),
              scope: { visibility: 'chat', chatId },
              actionId,
              kind: 'reply',
              stage,
              reason,
              ...(opts.taskId ? { taskId: opts.taskId } : {}),
              ...(anchorMessageId !== undefined ? { messageId: anchorMessageId } : {}),
            });
          } catch (err) {
            logger.debug({ err, chatId }, 'host sendText failure receipt failed (non-critical)');
          }
        };
        try {
          assertOpen();
        } catch (error) {
          recordSendGuardRejection(error, { chatId, elapsedMs: 0 });
          const reason = error instanceof Error && error.message.trim() ? error.message.trim().slice(0, 240) : 'host_not_open';
          emitFailureReceipts(reason, true, false);
          throw error;
        }
        return trackInflight(
          (async () => {
            const guardStartedAt = Date.now();
            try {
            if (textSent >= maxTextSends) {
              throw new Error(`sendText_limit:${maxTextSends}`);
            }
            // Models often do `sendText(\`...\${await sendFile(...)}\`)` — sendFile returns
            // `{messageId}`, and String/template coercion becomes the literal "[object Object]".
            if (text !== null && text !== undefined && typeof text !== 'string' && typeof text !== 'number') {
              throw new Error('sendText_non_string: pass plain text only; do not interpolate API return objects');
            }
            const rawText = String(text ?? '').trim();
            if (!rawText) throw new Error('empty text');
            assertOutboundText(rawText); // Before candidate previews or guard-model calls.
            // 模型双转义事故（2026-08-24 做梦字条：整段话带着字面 \n 原样发给了主人）。
            // 模型在 JS 字符串里写了 \\n，eval 出来就是字面 backslash-n。签名：
            // 有字面 \n 序列且不含代码围栏（含围栏的可能是真代码片段，别动）。
            let clean = rawText;
            if (rawText.includes('\\n') && !rawText.includes('```')) {
              clean = rawText.replace(/\\n/g, '\n');
              logger.info({ chatId, chars: rawText.length }, 'host sendText: unescaped literal \\n from model');
            }
            // 协议泄漏兜底：剥掉把 API 调用当正文的行（如 runtime.endTask("no_update")）。
            {
              const s = stripApiCallLines(clean);
              if (s.stripped > 0) {
                if (!s.clean) {
                  logger.warn({ chatId, stripped: s.stripped }, 'host sendText rejected: entire payload was API-call syntax');
                  throw new Error('sendText_protocol_leak: text is only API-call syntax (e.g. runtime.endTask(...)); put calls in a ```js code block');
                }
                logger.warn({ chatId, stripped: s.stripped, kept: s.clean.length }, 'host sendText: stripped API-call lines from model text');
                clean = s.clean;
              }
            }
            if (clean.includes('[object Object]')) {
              throw new Error(
                'sendText_object_coercion: text contains "[object Object]" — sendFile/sendText return {messageId}; send the file, then describe it in a separate plain-text sendText without interpolating the return value',
              );
            }
            // Tool-result leakage: host tools return bracketed placeholders like
            // "(invalid chatId)" / "(那个群最近没有记录)" on failure. When a model
            // passes one straight through to sendText, the user receives internal
            // scaffolding as a message — observed 2026-09-18: the bot sent
            // "(invalid chatId)" verbatim into the master's DM because it had
            // called chats.recentMessages with a bad id and echoed the result.
            // Treat a payload that IS such a placeholder as a leak; strip it from
            // a longer sentence (the model may have wrapped it in real words).
            {
              const leak = findToolPlaceholder(clean);
              if (leak) {
                const withoutPlaceholder = clean.split(leak).join('').trim();
                if (!withoutPlaceholder) {
                  // **必须打文本尾部**：sendText 的 preview 只截 60 字符，而工具调用标签
                  // 通常出现在模型输出的后半段。2026-09-20 那次事故里「守卫没这条模式
                  // + preview 截断」两者叠加，成一个完全静默的泄漏类。
                  logger.warn(
                    { chatId, leak, ...logTextMeta(clean, 60) },
                    'host sendText rejected: payload was a tool-result placeholder',
                  );
                  throw new Error('sendText_tool_leak: the text is a tool result placeholder, not something to say; call the tool with a valid argument, or say something in your own words');
                }
                logger.warn({ chatId, leak, kept: withoutPlaceholder.length }, 'host sendText: stripped tool-result placeholder from model text');
                clean = withoutPlaceholder;
              }
              // 内部记账泄漏：整条只是「（已回复 #3193）」这种 endTask 摘要格式。
              {
                const ack = findInternalStatusAck(clean);
                if (ack) {
                  logger.warn({ chatId, ack }, 'host sendText rejected: internal status-ack leaked as message');
                  throw new Error('sendText_status_ack_leak: 「已回复 #id」是写给自己看的记账摘要（runtime.endTask 的参数），不是发给用户的话；想记账就 endTask 收尾，真想跟用户说就用自己的话讲。');
                }
              }
            }
            assertNotBanned(clean);

            // Reject parroting the user's latest line(s) — common when direction embeds user text.
            // Also reject copying the bot's own recent lines (跨任务复读「小鱼干」回怼到「病好了」).
            // round 162：**话题词复用闸**（用户 2026-09-23 21:51 现场报的 bug）。
            //
            // 上面四个去重（isRecentBotEcho / 4 字前缀 / 语义相似度 / 同锚点）
            // 全是"整句相同"族，抓不到"同一个词换着句子说"。现场是 30 秒 7 个气泡里
            // "固定资产"出现 3 次，人眼一看就是重复，而那四个闸一次都没响。
            //
            // 判据：一个非停用中文二字组，连这条候选一起，在本群最近 6 条里
            // 出现 >= 3 次。阈值取 3 是因为正常聊一个话题也会带同一个词——
            // 只有密集到第 3 次才是机器形状。
            const topicHit = findTopicRepeat(recentBotTextsByChat.get(chatId) ?? [], clean);
            if (topicHit) {
              logger.info(
                { chatId, ...logTextMeta(clean, 60), bigram: topicHit.bigram, hits: topicHit.hits, window: topicHit.window },
                'host sendText rejected topic-word repeat',
              );
              incrCounter('send_topic_word_repeat_total', { chat: chatId });
              throw new Error(
                `未发送：「${topicHit.bigram}」这个词你在最近几条里已经说了 ${topicHit.hits} 次了，` +
                '换个说法——同样的词翻来覆去说，读起来就是重复（宿主软闸，不是建议）。',
              );
            }
            const localHit = isRecentBotEcho(chatId, clean);
            if (localHit) {
              logger.info(
                { chatId, ...logTextMeta(clean, 60), ...logPriorMeta(localHit, 60) },
                'host sendText rejected self-echo (local)',
              );
              throw new Error('echo_self_text');
            }
            const crossHit = isCrossChatBotEcho(chatId, clean);
            if (crossHit) {
              logger.info(
                {
                  chatId,
                  otherChatId: crossHit.otherChatId,
                  ...logTextMeta(clean, 60),
                  ...logPriorMeta(crossHit.prior, 60),
                },
                'host sendText rejected self-echo (cross-chat)',
              );
              throw new Error('echo_self_text');
            }
            // 语义守卫/接地性守卫要用到的群内上下文（下面的 try 里填，context 读失败就留空）
            let recentChatMixed: string[] = [];
            let recentUserLines: string[] = [];
            let recentBotTexts: string[] = [];
            let recentBotAtSec: number | null = null;
            try {
              // Wide window: dual-write holes + busy groups push prior bot lines out of 16.
              // 有快照时复用 prompt 那一份（S04），否则照旧现读。
              const recent = opts.recentSnapshot
                ? await opts.recentSnapshot.getRecent(chatId, 80, opts.messageThreadId)
                : await (await import('../pipeline/context/manager.js')).getRecent(chatId, 80, opts.messageThreadId);
              const userLines = recent
                .filter((m) => m.role !== 'assistant')
                .slice(-4)
                .map((m) => String(m.textContent ?? '').trim())
                .filter(Boolean);
              if (userLines.some((u) => isEchoOf(clean, u))) {
                logger.info({ chatId, ...logTextMeta(clean, 60) }, 'host sendText rejected echo');
                throw new Error('echo_user_text');
              }
              const botLines = recent
                .filter((m) => m.role === 'assistant')
                .slice(-12)
                .map((m) => String(m.textContent ?? '').trim())
                .filter((t) => t.replace(/\s+/g, '').length >= 6);
              // 供语义守卫（跨任务复读）与接地性守卫（幻觉断言）复用同一份上下文
              recentChatMixed = recent
                .slice(-15)
                .map((m) => `${m.role === 'assistant' ? 'bot' : '用户'}: ${String(m.textContent ?? '').trim()}`)
                .filter((l) => l.length > 6);
              recentUserLines = userLines;
              const recentBots = recent
                .filter((m) => m.role === 'assistant')
                .map((m) => ({ t: String(m.textContent ?? '').trim(), ts: Number(m.timestamp ?? 0) }))
                .filter((m) => m.t.replace(/\s+/g, '').length >= 6);
              recentBotTexts = recentBots.map((m) => m.t);
              recentBotAtSec = recentBots.length > 0 ? (recentBots[recentBots.length - 1]?.ts ?? null) : null;
              const hitSelf = botLines.find((b) => isEchoOf(clean, b));
              if (hitSelf) {
                logger.info(
                  { chatId, ...logTextMeta(clean, 60), ...logPriorMeta(hitSelf, 60) },
                  'host sendText rejected self-echo',
                );
                throw new Error('echo_self_text');
              }
              try {
                const { checkNearDuplicate } = await import('../pipeline/reply/anti-repeat.js');
                const dup = await checkNearDuplicate(chatId, clean);
                if (dup.isNearDuplicate) {
                  logger.info(
                    {
                      chatId,
                      ...logTextMeta(clean, 60),
                      ratio: dup.ratio,
                      ...logPriorMeta(dup.collidedWith, 60),
                    },
                    'host sendText rejected near-dup self',
                  );
                  throw new Error('echo_self_text');
                }
              } catch (err) {
                if (err instanceof Error && err.message === 'echo_self_text') throw err;
              }
            } catch (err) {
              if (
                err instanceof Error &&
                (err.message === 'echo_user_text' || err.message === 'echo_self_text')
              ) {
                throw err;
              }
              /* context optional */
            }

            // 同一任务里连发两条几乎一样的（「催什么催」+「催什么催嘛喵」）——拒第二条
            if (lastSentNorm && isEchoOf(clean, lastSentNorm)) {
              logger.info({ chatId, ...logTextMeta(clean, 60) }, 'host sendText rejected near-dup');
              throw new Error('near_dup_reply');
            }

            // 语义重复守卫：同义改写刷屏（「困到流口水了」→「困到打哈欠了」）字面相似度
            // 只有 0.13~0.27，上面的字面守卫结构上抓不到，只能问语义。
            // 触发条件二选一：① 本任务第 2+ 次发送；② 本任务首次发送，但**本群 bot 刚刚
            // 说过话**（<=300s）——后者补的是跨任务复读：2026-09-19 事故里 bot 被用户
            // 「什么——」触发的新任务复读了上一任务的幻觉结论，而原守卫只看本任务的 sentTexts。
            // JeV 不可达一律 fail-open，绝不因检查失败吞消息。
            const crossTaskEcho =
              textSent === 0 &&
              recentBotAtSec !== null &&
              Math.floor(Date.now() / 1000) - recentBotAtSec <= 300;
            if (env().SEMANTIC_DUP_ENABLED && (textSent > 0 || crossTaskEcho)) {
              try {
                const { checkSemanticRepeat, semanticRepeatError } = await import('./semantic-dup.js');
                const priors = textSent > 0 ? sentTexts : recentBotTexts.slice(-1);
                if (priors.length > 0) {
                  if (sendGuardLayered.enabled) {
                    const outcome = await runBoundedLlmGuard({
                      guard: 'semantic_dup',
                      reason: 'near_dup',
                      mode: sendGuardLayered.shadow ? 'shadow' : 'enforce',
                      timeoutMs: sendGuardLayered.timeoutMs,
                      run: () => checkSemanticRepeat(priors, clean, { chatId, timeoutMs: sendGuardLayered.timeoutMs }),
                      decide: (dup) => dup.isRepeat
                        ? { blocked: true, reason: 'near_dup', message: semanticRepeatError(dup), detail: dup }
                        : { blocked: false, reason: 'near_dup', detail: dup },
                    });
                    incrCounter('send_guard_llm_total', { guard: 'semantic_dup', outcome: outcome.status });
                    if (outcome.status === 'blocked') {
                      const dup = outcome.detail;
                      logger.info(
                        { chatId, ...logTextMeta(clean, 60), probability: dup?.probability ?? null, ...logPriorMeta(dup?.collidedWith, 60), crossTask: textSent === 0 },
                        'host sendText rejected semantic repeat',
                      );
                      throw new Error(outcome.message ?? semanticRepeatError({ isRepeat: true, probability: null }));
                    }
                    if (outcome.status === 'shadow_blocked') {
                      logger.info(
                        { chatId, ...logTextMeta(clean, 60), probability: outcome.detail?.probability ?? null, crossTask: textSent === 0 },
                        'host sendText shadow-blocked semantic repeat (not enforced)',
                      );
                    } else if (outcome.status === 'timeout' || outcome.status === 'error') {
                      logger.debug(
                        { chatId, guard: 'semantic_dup', status: outcome.status, elapsedMs: outcome.elapsedMs },
                        'semantic-dup guard degraded — fail-open',
                      );
                    }
                  } else {
                    const dup = await checkSemanticRepeat(priors, clean, { chatId });
                    if (dup.isRepeat) {
                      logger.info(
                        { chatId, ...logTextMeta(clean, 60), probability: dup.probability, ...logPriorMeta(dup.collidedWith, 60), crossTask: textSent === 0 },
                        'host sendText rejected semantic repeat',
                      );
                      throw new Error(semanticRepeatError(dup));
                    }
                  }
                }
              } catch (err) {
                const msg = err instanceof Error ? err.message : String(err);
                if (msg.startsWith('重复表达未发送')) throw err;
                logger.debug({ err, chatId }, 'semantic-dup check failed — fail-open');
              }
            }

            // 接地性守卫：断言一个聊天里没人提过、用户也没问的具体数字/事实 = 模型幻觉。
            // 2026-09-19 事故：无锚点消息「（想到瞭不好的東西）」→「2698 换块屏，苹果这刀法确实狠喵」，
            // 该话题在本群 441 条历史/Qdrant 全库/belief/图片里全部零命中。
            // 确定性闸门（含具体数字才问）+ 一次 JeV 调用；不可达一律 fail-open。
            if (env().GROUNDING_CHECK_ENABLED && recentChatMixed.length > 0) {
              try {
                const { checkUngroundedClaim, ungroundedClaimError } = await import('./grounding-check.js');
                const direction = recentUserLines[recentUserLines.length - 1] ?? '';
                if (sendGuardLayered.enabled) {
                  const outcome = await runBoundedLlmGuard({
                    guard: 'grounding',
                    reason: 'model_choice',
                    mode: sendGuardLayered.shadow ? 'shadow' : 'enforce',
                    timeoutMs: sendGuardLayered.timeoutMs,
                    run: () => checkUngroundedClaim(clean, recentChatMixed, direction, { chatId, timeoutMs: sendGuardLayered.timeoutMs }),
                    decide: (g) => g.ungrounded
                      ? { blocked: true, reason: 'model_choice', message: ungroundedClaimError(), detail: g }
                      : { blocked: false, reason: 'model_choice', detail: g },
                  });
                  incrCounter('send_guard_llm_total', { guard: 'grounding', outcome: outcome.status });
                  if (outcome.status === 'blocked') {
                    logger.warn(
                      { chatId, ...logTextMeta(clean, 60), topicPresent: outcome.detail?.topicPresent ?? null, userAsked: outcome.detail?.userAsked ?? null },
                      'host sendText rejected ungrounded claim',
                    );
                    throw new Error(outcome.message ?? ungroundedClaimError());
                  }
                  if (outcome.status === 'shadow_blocked') {
                    logger.warn(
                      { chatId, ...logTextMeta(clean, 60), topicPresent: outcome.detail?.topicPresent ?? null, userAsked: outcome.detail?.userAsked ?? null },
                      'host sendText shadow-blocked ungrounded claim (not enforced)',
                    );
                  } else if (outcome.status === 'timeout' || outcome.status === 'error') {
                    logger.debug(
                      { chatId, guard: 'grounding', status: outcome.status, elapsedMs: outcome.elapsedMs },
                      'grounding guard degraded — fail-open',
                    );
                  }
                } else {
                  const g = await checkUngroundedClaim(
                    clean,
                    recentChatMixed,
                    direction,
                    { chatId },
                  );
                  if (g.ungrounded) {
                    logger.warn(
                      { chatId, ...logTextMeta(clean, 60), topicPresent: g.topicPresent, userAsked: g.userAsked },
                      'host sendText rejected ungrounded claim',
                    );
                    throw new Error(ungroundedClaimError());
                  }
                }
              } catch (err) {
                const msg = err instanceof Error ? err.message : String(err);
                if (msg.startsWith('未发送：')) throw err;
                logger.debug({ err, chatId }, 'grounding check failed — fail-open');
              }
            }

            // MaiBot-style split (same segmenter as legacy reply). One sendText may
            // become multiple bubbles; only the first carries reply-to.
            const maxLen = chatId > 0 ? 280 : 160;
            let parts: string[] = [clean];
            if (qqTextBudget) {
              parts = planQQTextBubbles(clean);
            } else try {
              const { segmentReply, REPLY_SPLIT_CHAR_THRESHOLD } = await import(
                '../pipeline/reply/segmenter.js'
              );
              if (clean.length > REPLY_SPLIT_CHAR_THRESHOLD) {
                const { segments } = segmentReply(clean);
                if (segments.length > 1) {
                  parts = segments.map((s) => s.trim()).filter(Boolean);
                  logger.info({ chatId, n: parts.length, chars: clean.length }, 'host sendText segmented');
                }
              }
            } catch (err) {
              logger.debug({ err, chatId }, 'host segmentReply failed — single bubble');
            }
            if (parts.length === 1 && clean.length > maxLen) {
              // Keep the full text and let the Telegram sender shard it. A silent
              // hard truncate here loses the tail of long task results.
              logger.info({ chatId, chars: clean.length, maxLen }, 'host sendText delegating long text to sender sharding');
            } else if (parts.length > 1) {
              logger.debug({ chatId, parts: parts.length, chars: clean.length }, 'host sendText preserving segmented text for sender sharding');
            }

            plannedParts = parts.length;
            const qqReplyTo = qqTextBudget
              ? resolveQQReplyAnchor(replyToMessageId, [opts.defaultReplyTo, ...(opts.quoteIds ?? [])].filter((id): id is number => id !== undefined))
              : undefined;
            // Reserve all planned bubbles before any transport call. Concurrent
            // guest calls cannot each spend the same remaining task allowance.
            const qqReservation = qqTextBudget?.reserve(parts.length);
            let firstReplyTo: number | undefined;
            let assignmentReservation: { id: string } | undefined;
            try {
            if (opts.qqAssignmentId) {
              assertOpen();
              assignmentReservation = reserveOneBotAssignmentSend(opts.taskId!, chatId, parts.length);
            }

            // Past gate: finish even if task closes (model often skips await before endTask).
            let lastMessageId = 0;
            // round 71：同一次 sendText 的分片共享一次过闸结果。
            // 见下面 trench gate 那段的长注释。
            let gatePassed = false;
            let telegramSendCounted = false;
            let firstAckObserved = false;
            // round 173：burst 闸一次调用只判一次（分片豁免），和 gatePassed 同款。
            // 没这个标志时，第 2 片会读到第 1 片 1 秒前写的键 → 自己吞掉自己
            // 的后半句（k3 round 173 实测复现，行为测试 ⑦ 钉住）。
            let burstChecked = false;
            observeHistogram('send_guard_ms', { surface: chatId > 0 ? 'dm' : 'group', outcome: 'ok' }, Math.max(0, Date.now() - guardStartedAt));
            for (let i = 0; i < parts.length; i++) {
              const part = parts[i]!;
              if (i > 0) {
                try {
                  const { calculateTypingDelay } = await import('../pipeline/reply/segmenter.js');
                  const sec = Math.min(1.2, calculateTypingDelay(part));
                  if (sec >= 0.05) {
                    await new Promise((r) => setTimeout(r, Math.round(sec * 1000)));
                  }
                } catch {
                  await new Promise((r) => setTimeout(r, 300));
                }
              }
              // 多段发送只在**首条**前播"正在输入"：后续段之间已有
              // calculateTypingDelay 的用户级节奏，再各发一次 sendChatAction
              // 只是多一次 Telegram API 往返（2026-09-22 段⑤整治，每次多段
              // 发送省 1–2 次往返）。
              if (i === 0) await sendChatAction(chatId, 'typing', opts.messageThreadId);
              // 分句：仅首条带 reply_to；后续默认不带。另一次 sendText 若显式传 messageId 才 quote（特别许愿）。
              // 同一任务里，同一条消息只允许被引用一次。第二次起再传同一个 id
              // （显式或 fallback）一律不引用——不然就是两条回复戳同一个人。
              const wanted = qqTextBudget ? qqReplyTo : (parseMsgId(replyToMessageId) ?? parseMsgId(opts.defaultReplyTo));
              const alreadyAnchored = wanted !== undefined && repliedAnchors.has(wanted);
              if (i === 0 && alreadyAnchored) {
                logger.info(
                  { chatId, anchor: wanted, ...logTextMeta(part, 60) },
                  'host sendText: dropped duplicate reply anchor (already replied to this message in this task)',
                );
              }
              // round 1（新 goal）：**首气泡没显式 anchor 时，用任务的触发消息兜底。**
              //
              // 2026-09-22 用户报："bot反应10-16秒…中间可能隔了好几个人的话，
              // 显得bot说话迟钝、前言不搭后语，原本没带replyto的可能又要带上"。
              //
              // subagent 七天全量实测（n=2194，消息级精确配对）：
              //   总 t0→sendText p50 27.8s / p90 54.4s，近 24h 差到 p50 38s
              //   回复期间同群穿插消息 p50=2 条、p90=11 条、≥5 条占 30.1%
              //   4,008 次 sendText 中 **56.2%（群内 56.5%）replyTo=null**，
              //   而 **99.8% 有 defaultReplyTo 锚点**（executor.ts:426 的 replyAnchor）
              //
              // 也就是说：**锚点一直算得出来，只是从没被喂进实际发送。**
              // `opts.defaultReplyTo` 只进了 allowed 集合和 gate/debt 判断
              // （host-api.ts:730 的 fallback 变量），没变成 reply_parameters。
              // 2026-08-22 起群聊改成"默认不引用"——那是当时的选择，
              // 但 20+ 秒延迟配上不引用，读者只能靠时间戳猜 bot 在回谁。
              //
              // 管道本身完好：telegram.ts:315-338 已支持 reply_parameters，
              // 且锚点消息不存在时会自动降级成无引用重发。缺的就是这一行。
              //
              // 兜底只在**首气泡**生效（分句后续条仍不带，避免连环引用）；
              // 模型显式传的仍然优先；本任务已回过的锚点仍去重。
              const replyTo = i === 0 && !alreadyAnchored
                ? (qqTextBudget ? qqReplyTo : (resolveReplyTo(replyToMessageId) ?? parseMsgId(opts.defaultReplyTo)))
                : undefined;
              // An in-flight veto or send is not an ACK. Don't let a parallel
              // call drop the anchor and bypass its repeat check.
              if (i === 0 && replyTo) {
                if (pendingAnchors.has(replyTo)) throw new Error('reply_anchor_pending');
                pendingAnchors.add(replyTo);
              }
              if (i === 0) firstReplyTo = replyTo;
              if (i === 0 && chatId < 0 && !replyTo && !opts.defaultReplyTo) {
                logger.warn({ chatId }, 'host sendText: group send without reply_to anchor');
              } else if (i === 0) {
                logger.info(
                  {
                    chatId,
                    replyTo: replyTo ?? null,
                    fromModel: replyToMessageId ?? null,
                    fallback: opts.defaultReplyTo ?? null,
                    // round 1：兜底命中要可测。否则"56% 无引用归零"这个结论
                    // 只能从 replyTo 总数反推，分不清是模型变乖了还是兜底在工作。
                    usedFallback: replyTo !== undefined && replyToMessageId === undefined,
                    dmNoDefault: isDM(chatId),
                    parts: parts.length,
                    // round 170（计划第 3a）：**taskId 必须出现在发送日志里。**
                    //
                    // 之前这条日志没有 taskId。
                    // 于是"一个任务发了几个气泡"
                    // 这个对"说话太应激"最直接的指标，
                    // 从日志里**算不出来**
                    // ——只能按时间窗近似（round 106
                    // 那么干过，那个"36% 的任务在 30-60s"
                    // 其实混了不同任务）。
                    //
                    // session-report 的 per-task 分布能算，是因为它读
                    // task-runtime-events；而那条路只有 opts.taskId 非空才写。
                    // legacy / failsafe / 回执直答的发送两边都不记。加了这一行，
                    // 从日志就能按 taskId 聚合，不需要另找一条路。
                    taskId: opts.taskId ?? null,
                    ...logTextMeta(part, 80),
                    // round 206: 全文。round 204/205 量过：只给带 taskId 的发送加，
                    // 每条约 360 字节、全日志 189 条 = 0.06 MB（现有 app.log 的 0.07%）。
                    // 没有它，"前言不搭后语"只能拿 40 字 preview 做单边判断
                    // （能证伪"完全无关"，不能证明"连贯"）。
                    ...(env().SEND_LOG_FULL_TEXT ? { diagFullText: part } : {}),
                  },
                  'host sendText',
                );
                countTool('telegram.sendText');
              } else {
                logger.info(
                  { chatId, part: i + 1, of: parts.length, replyTo: null,
                    taskId: opts.taskId ?? null,   // round 170：同上
                    ...logTextMeta(part, 60) },
                  'host sendText continuation',
                );
                countTool('telegram.sendText');
              }
              // Nyat Trench · L1 沟壁：发送前硬闸。
              //
              // 论文 §1.2 的实测：`canSpeakActively()` 在全仓库只有一个引用——它自己的
              // 定义。此前"每小时 6 条 + 90 秒"靠 spendParticipation() 在**发送之后**
              // fire-and-forget 计数 + Frame 里一句劝告执行，发送前没有任何东西能拦。
              // 这里把它变成唯一发送出口的前置条件。
              //
              // 只拦**主动发言**（没有引用锚点 = 没人在叫我）。被 @/被回复/DM 一律放行：
              // 无视直接提问是另一种失败（论文 §4 表 5 的既有豁免语义）。
              //
              // 拦下时不静默丢弃（那是旧 gate 的形态）：把"你撞到了什么"作为事实
              // 回灌给模型，同一转可以改主意；同时记一条壳否决，成为 Echo 的负样本。
              const isAddressed = replyTo !== undefined || opts.defaultReplyTo !== undefined;
              // Nyat Trench L1 包络：对**所有**发言生效（含被叫到的）。
              // 原 budget 只拦主动发言，而生产流量全在"被叫到"那条路上（全带锚点），
              // 所以那 6 条/小时从来没拦到过任何东西。shadow 模式下只记录不拦。
              const env0 = await import('../nyatos/envelope.js').then((m) => m.checkEnvelope(chatId, isAddressed)).catch(() => ({ ok: true, mode: 'off' }) as const);
              if (!env0.ok) {
                const { observeEnvelopeShadow, renderEnvelopeBlock } = await import('../nyatos/envelope.js');
                observeEnvelopeShadow(chatId, isAddressed, env0 as never);
                if (env0.mode === 'enforce') {
                  logger.warn({ chatId, addressed: isAddressed, why: (env0 as { why?: string }).why }, 'host sendText: BLOCKED by envelope');
                  throw new Error(renderEnvelopeBlock(env0 as never, isAddressed));
                }
              }
              // round 71：**同一次 sendText 的分片不再重复过闸**。
              //
              // 8s 的修复（round 68）解决的是"整条被吞"（49%），但漏了"分片被吞"
              // （35%）：第 1 片发出 → markActiveSpeech 写 lastact → 第 2 片带着
              // 打字延迟到达 → 已超 8s → 被咽。群里看到的就是半句话。
              //
              // 而分片是**同一句话的多个气泡**，不是两次发言。闸的本意是分隔
              // "两次开口"（"5 秒内连回三个人"那种机器形状），拿它切自己的一句话
              // 是误用。实测 07:14-07:15（round 70 部署后）仍有 part=2/3、part=2/2
              // 被咽，就是这条。
              //
              // round 171：**task 级 burst 闸**，放在 trench gate 之前，因为它和
              // chat 级的被叫间隔是两个轴（见 TASK_BURST_GAP_SEC 的注释）。
              //
              // 判据：这个任务上一次 sendText 调用距现在 < TASK_BURST_GAP_SEC
              //       → 抛回模型，让它把想说的合成一条或者先收尾。
              // 键只在调用完成后写，所以同一次调用的分片不会互相触发。
              //
              // 形状：判定放 try 里、throw 放 try 外——否则自己的 catch 会把该抛的错
              // 吞掉，闸就永远不生效（round 171 第一版就是这么写错的，测试没抓到，
              // 因为测试查的是文本不是行为；靠读代码才发现）。
              let burstGap: number | null = null;
              if (opts.taskId && !burstChecked) {
                burstChecked = true;   // 同一次调用的后续分片不再判（round 71 的形状）
                try {
                  const { getRedis } = await import('../db/redis.js');
                  const br = getRedis();
                  const last = await br.get(taskLastSendKey(opts.taskId)).catch(() => null);
                  if (last) {
                    const gap = Math.floor(Date.now() / 1000) - Number(last);
                    if (Number.isFinite(gap) && gap >= 0 && gap < TASK_BURST_GAP_SEC) burstGap = gap;
                  }
                } catch (err) {
                  // 防变胖的闸绝不能因为它自己出错挡住发送（round 75 家族的反面）。
                  logger.debug({ err, chatId, taskId: opts.taskId }, 'task burst gate check failed — fail-open');
                }
              }
              if (burstGap !== null) {
                // round 84 的形状：挡住要**可数**，否则说不清"挡掉了"还是"没被调用"。
                logger.info(
                  { chatId, taskId: opts.taskId, gapSec: burstGap, limit: TASK_BURST_GAP_SEC, part: i + 1, of: parts.length },
                  'host sendText rejected task burst (same task spoke moments ago)',
                );
                incrCounter('send_task_burst_total', { chat: chatId });
                throw new Error(
                  `未发送：你这个任务 ${burstGap} 秒前才在这个群说过话，一口气连说会显得很应激。` +
                  `要么把想说的并成一条，要么先收尾等下一轮。（间隔阈值 ${TASK_BURST_GAP_SEC} 秒，宿主软闸，不是建议。）`
                );
              }
              // 判据：本任务第 0 片过闸之后，后续片直接放行（gatePassed 已置位）。
              if (chatId < 0 && env().TRENCH_GATE_ENABLED && !gatePassed) {
                const { canSpeakActively, activeSpeechCooldownRemainingSec, addressedSpeechCooldownRemainingSec }
                  = await import('../nyatos/budget.js');
                // 三条尺寸不同的尺子：
                //   计数额度 6/h   —— 只量主动发言（被叫到豁免，无视提问是另一种失败）
                //   主动间隔 90s   —— 只量主动发言
                //   被叫间隔 30s   —— **也量被叫到**。2026-09-21 之前这条路一点间隔都没有，
                //                   实测 5 分钟窗 p90=8 / max=20，最忙群 19.4 条/小时。
                const [allowed, cooldownLeft, addrLeft] = await Promise.all([
                  isAddressed ? Promise.resolve(true) : canSpeakActively(chatId),
                  isAddressed ? Promise.resolve(0) : activeSpeechCooldownRemainingSec(chatId),
                  addressedSpeechCooldownRemainingSec(chatId),
                ]);
                if (!allowed || cooldownLeft > 0 || addrLeft > 0) {
                  const why = !allowed ? 'budget_spent' : (cooldownLeft > 0 ? 'just_spoke' : 'just_answered');
                  logger.warn(
                    { chatId, why, part: i + 1, of: parts.length, ...logTextMeta(part, 50) },
                    'host sendText: BLOCKED by trench gate (active speech)',
                  );
                  blockedByGate.push(why);
                  // 世界回弹：不静默丢弃（那是旧 gate 的形态），把"你撞到了什么"
                  // 作为事实抛回给模型——同 semanticRepeatError 的既有形状，它会
                  // 在 [observation:error] 里看到，然后自己决定重说什么或直接收尾。
                  throw new Error(
                    why === 'budget_spent'
                      ? '未发送：这一个小时你主动说的话到额度了，嗓子有点哑（宿主硬闸，不是建议）。' +
                        '被叫到的消息不受这个限，但这条没人叫你——那就等下个时段，或者直接就这事收尾。'
                      : cooldownLeft > 0
                        ? `未发送：你 ${Math.ceil(cooldownLeft)} 秒前刚在这个群说过话，嗓子还没缓过来。` +
                          '不是不让你说，是这条没人叫你，而你刚开口过。'
                        : `未发送：你 ${Math.ceil(addrLeft)} 秒前才在这个群回过话，连得太密了。` +
                          '被叫到的该回，但不该 5 秒内连回三个人——等一下，或者把这几句合成一条说。',
                  );
                }
              }
              // 闸放过这一片了 → 同任务的后续分片不再问（round 71）
              gatePassed = true;
              // round 89（修 round 89）：短窗口内重复锚点闸，**必须在 sendMessage 之前**。
              //
              // 第一版把它放在了 `textSent += 1` 之后——那时消息已经发出去了，
              // throw 只是让 markMessageAnswered 不执行，反而破坏了记账。
              // 静态复查才发现：`const messageId = await sendMessage(...)` 在上面 200 行处。
              //
              // 只查**首气泡**的锚点——后续分句不带引用，不构成"又回了一次"。
              if (i === 0 && firstReplyTo && firstReplyTo > 0) {
                const stamped = await answeredTimestamps(chatId, firstReplyTo).catch(() => [] as number[]);
                const nowSec = Math.floor(Date.now() / 1000);
                const recent = stamped.filter((t) => nowSec - t <= REPEAT_ANCHOR_WINDOW_SEC).length;
                if (recent >= REPEAT_ANCHOR_MAX) {
                  logger.warn(
                    { chatId, anchor: firstReplyTo, recent, windowSec: REPEAT_ANCHOR_WINDOW_SEC, ...logTextMeta(parts[0] ?? '', 50) },
                    'sendText: 同一锚点短时间内已回过 — 拦下（别刷同一条）',
                  );
                  incrCounter('send_repeat_anchor_total', { chat: chatId });
                  throw new Error(
                    `未发送：这条消息你 ${Math.round((nowSec - stamped[stamped.length - 1]!) / 60)} 分钟内才回过，` +
                    `连着回同一条会显得在刷屏。要么说点新的，要么就让这条过去。`,
                  );
                }
              }

              let receipt: DeliveryResult | undefined;
              let sendError: unknown;
              let returnedId = 0;
              try {
                returnedId = await sendWithDeliveryGuard(async () => {
                  const messageId = await sendMessage(chatId, part, replyTo, opts.messageThreadId,
                    { ...(opts.taskId ? { intentId: `${opts.taskId}:text:${textSent}:${i}`, revision: opts.pendingIntent?.revision ?? 0 } : {}),
                      beforeSend: () => {
                        assertOpen();
                        if (assignmentReservation) assertAssignmentSendPreferences(assignmentReservation.id);
                      },
                      markAnswered: false, onReceipt: result => { receipt = result; } });
                  if (qqTextBudget && (!Number.isSafeInteger(messageId) || messageId <= 0
                    || (receipt && (receipt.status !== 'sent' || receipt.chatId !== chatId || receipt.parts.length !== 1
                      || receipt.parts[0]?.messageId !== messageId)))) {
                    receipt = undefined;
                    throw Object.assign(new Error('qq_invalid_delivery_receipt'), { delivery: 'unknown', code: 'qq_invalid_delivery_receipt' });
                  }
                  if (assignmentReservation) acknowledgeOneBotAssignmentSend(assignmentReservation.id, i, messageId);
                  return messageId;
                }, assignmentReservation?.id);
              } catch (error) {
                if (!(error instanceof DeliveryError) && !receipt) throw error;
                if (error instanceof DeliveryError) receipt = error.result;
                sendError = error;
              }
              const acknowledged = receipt?.parts ?? (returnedId > 0 ? [{ messageId: returnedId, text: part, partIndex: 0 }] : []);
              if (i === 0 && firstReplyTo && acknowledged.length) repliedAnchors.add(firstReplyTo);
              // Bookkeeping follows each real platform ACK, including a prefix
              // acknowledged before a later shard failed. Never store the plan.
              for (const acknowledgedPart of acknowledged) {
              const messageId = acknowledgedPart.messageId;
              confirmPendingIntent(opts.pendingIntent);
              const part = acknowledgedPart.text;
              if (messageId > 0) {
                if (!firstAckObserved) {
                  firstAckObserved = true;
                  if (opts.ingressAt && Number.isFinite(opts.ingressAt)) {
                    observeHistogram('telegram_ingress_to_first_ack_ms', {
                      surface: chatId > 0 ? 'dm' : 'group',
                    }, Math.max(0, Date.now() - opts.ingressAt));
                  }
                }
                if (qqReservation) {
                  qqReservation.acknowledge();
                  textSent++;
                  try { opts.onSend?.(); } catch { /* A bookkeeping failure never resends an acknowledged bubble. */ }
                }
                if (!qqReservation && !telegramSendCounted) {
                  telegramSendCounted = true;
                  textSent += 1;
                  try { opts.onSend?.(); } catch { /* Count the ACK even if a later shard fails. */ }
                }
                void import('../nyatos/envelope.js').then((m) => m.spendEnvelope(chatId)).catch(() => {});
                // Nyat Trench L0：说出口了 → 抽走 85% 气压。
                //
                // **这一行原本不存在。**`releasePressure` 写好了、单测绿着，
                // 而全仓库唯一的引用是注释——于是积分器少了它主要的排水路径：
                // P 只被时间泵每小时减半，从不在发言时被抽走。论文里"抽水速率严格
                // 超过填充速率上界，稳态 P 有界"这句话，那 85% 在生产里从未发生。
                //
                // 这是我这个会话里第四次"写了没调用"（renderEcho / resetTrench /
                // recentImpulses / releasePressure），而这次踩的是核心机制。
                void import('../nyatos/trench.js').then((m) => m.releasePressure(chatId)).catch(() => {});
              }
              // 定向债销账：真的回给了锚点那个人，就还掉欠他的一句。
              // 这是"衰减由闭环驱动而不是由时钟驱动"的兑现点。
              // 用**生效的锚点**判断，不是只认模型显式传的 replyTo。
              // 第一版写 `replyTo !== undefined`，而生产里多数发送的锚点是 host 用
              // defaultReplyTo 兜底填的（模型常常不显式给），于是销账在多数发送上
              // 根本不触发——债只增不减，定向债退化成单相思。
              // 这和 round 11 的锚点修复是同一个教训：要认生效的那个值。
              const anchorForDebt = replyTo ?? opts.defaultReplyTo ?? null;
              if (anchorForDebt !== null && opts.targetUserId && opts.targetUserId > 0) {
                void import('../nyatos/debt.js').then((m) => m.discharge(chatId, opts.targetUserId!, 1)).catch(() => {});
              }
              if (opts.taskId) markTaskVisible(opts.taskId);
              logger.info({ chatId, taskId: opts.taskId, deliveryKind: kind, messageId }, 'task delivery recorded');
              // Self-history: Meta is the production main path, so without this the
              // model would only ever see its legacy-pipeline acts (checkin/cards)
              // and never the conversation replies it actually sent — it could not
              // notice its own repetition. Records the real receipt, not intent.
              try {
                // opts has no trigger message/uid: the task's quoteIds are the
                // closest available provenance, and only the first bubble carries
                // the quote anchor. trigger_msg_id is informational; failure to
                // attribute it does not affect the behaviour feed.
                // 锚点要记**生效的那个**：replyTo 为空时 host 会用 defaultReplyTo 兜底填，
                // 而兜底之后这条其实就是"被叫到的"。只记 replyTo 会让兜底发送被
                // 下游（Echo 判据、包络回测的主动/被叫到分类）误判成主动发言
                // ——2026-09-19 回测因此把 413/425 条错判成"主动插话太密"。
                const effectiveAnchor = replyTo ?? opts.defaultReplyTo ?? null;
                recordSelfReply(chatId, opts.targetUserId ?? 0, effectiveAnchor, part, messageId, opts.taskId);
              } catch (err) {
                logger.debug({ err, chatId }, 'host sendText self-history failed (non-critical)');
              }
              // Nyat Trench · Outcome 管道的写入侧补漏。
              //
              // 98.6% 的 self_replies 永远 outcome='unknown' 的根因就在这一行缺失：
              // `recordReply()` 建的 pending 哈希是 `checkOutcome()` 唯一的匹配源，
              // 而它只在 legacy pipeline（deliver.ts）和 proactive tick 里被调——
              // **生产主路径（98% 的发送）从来不建 pending**。于是它写的 self_replies
              // 行没有对应的 pending 条目，观察器无从闭合，outcome 永远是 unknown。
              //
              // 后果不只是统计难看：Echo 学不到东西、selfState 的 unansweredStreak
              // 永远是 0、决策点因此永远拿不到"我刚说的话有人接没人接"这个身体事实。
              try {
                await import('../tracking/outcome.js').then(({ recordReply }) =>
                  recordReply(
                    chatId,
                    messageId,
                    replyTo ?? 0,
                    opts.targetUserId ?? 0,
                    '',
                    part,
                    'codeact_speak',
                  ),
                );
              } catch (err) {
                logger.debug({ err, chatId }, 'host sendText outcome-pending failed (non-critical)');
              }
              // 实时学习 + 发送时 ASI 自评：**Meta 主路径也必须跑**。
              //
              // 2026-09-21 发现这两个只在 legacy delivery 阶段被调用，
              // 而生产主路径（98% 的发送）走的是这里。日志证据：
              //   realtime-learn: episode saved     0 次
              //   REALTIME_LEARN_ENABLED=true 却一条 episode 都没存过
              // 后果不是统计难看：Echo 学不到东西、selfState 拿不到"我刚说的话
              // 有人接没人接"、ASI 自评的 EMA 永远不更新——而 self-improve 的
              // humanizer 调参正是靠它。
              //
              // triggerText 从上下文里按**生效的锚点**取（模型常常不显式给
              // replyTo，锚点是 host 用 defaultReplyTo 兜底填的——只认 replyTo
              // 会在大部份发送上取不到trigger，这一轮就白跑）。
              void (async () => {
                try {
                  const [{ learnFromReply }, { scoreReplyAtSend, ASI_ENABLED, ASI_SAMPLE_RATE }] =
                    await Promise.all([
                      import('../tracking/realtime-learn.js'),
                      import('../tracking/asi-scoring.js'),
                    ]);
                  const recent = opts.recentSnapshot
                    ? await opts.recentSnapshot.getRecent(chatId, 80, opts.messageThreadId).catch(() => [])
                    : await (await import('../pipeline/context/manager.js')).getRecent(chatId, 80, opts.messageThreadId).catch(() => []);
                  const anchorId = replyTo ?? opts.defaultReplyTo ?? null;
                  const triggerMsg = (anchorId
                    ? recent.find((m) => m.messageId === anchorId)
                    : undefined)
                    ?? recent.filter((m) => !m.isBot && m.role !== 'assistant').at(-1);
                  const triggerText = (triggerMsg?.textContent || triggerMsg?.captionContent || '').trim();
                  if (!triggerText) return;   // 取不到trigger就别跑——learnFromReply 也会因空trigger返回0
                  const uid = opts.targetUserId ?? triggerMsg?.uid ?? 0;
                  if (env().REALTIME_LEARN_ENABLED) {
                    await learnFromReply({ chatId, userId: uid, triggerText, replyText: part }).catch(() => {});
                  }
                  if (ASI_ENABLED && ASI_SAMPLE_RATE > 0 && Math.random() <= ASI_SAMPLE_RATE) {
                    // signal 用 'sent'（与 legacy deliver.ts:1346 一致）——
                    // 下游 computeReplyScores 用它决定 explicitNegative/repairLoop 的初值。
                    await scoreReplyAtSend({ chatId, triggerText, replyText: part, signal: 'sent' }).catch(() => {});
                  }
                } catch (err) {
                  logger.debug({ err, chatId }, 'host sendText realtime-learn failed (non-critical)');
                }
              })();
              // NyatOS participation budget: this is where the Meta path — the
              // production main path — actually sends, so this is where the
              // throttle must be spent. Wiring it only into the retired legacy
              // delivery stage meant the budget never decreased on
              // real traffic (measured 2026-09-18: 96 "speak" shadow verdicts in
              // 23 minutes while Redis held zero budget keys, so every Frame
              // still advertised a full "6/6 remaining").
              if (env().NYATOS_BUDGET_ENABLED) {
                void import('../nyatos/budget.js')
                  .then(({ spendParticipation, markActiveSpeech }) => {
                    spendParticipation(chatId);
                    markActiveSpeech(chatId);
                  })
                  .catch((err) => logger.debug({ err, chatId }, 'budget spend failed (non-critical)'));
              }
              // Task deliveries are already persisted by task-runtime-events;
              // normal legacy replies need the same durable delivery fact.
              const deliveryEventId = !opts.taskId
                ? persistBotDeliveryEvent({
                    chatId,
                    messageId,
                    kind,
                    replyToMessageId: replyTo,
                    cognitiveAnchorEventId: opts.cognitiveAnchorEventId,
                  })
                : undefined;
              if (opts.taskId) {
                emitTaskRuntimeEvent({
                  kind: 'model_message_sent',
                  taskId: opts.taskId,
                  chatId,
                  cognitiveAnchorEventId: opts.cognitiveAnchorEventId,
                  messageId,
                  deliveryKind: kind,
                });
              }
              // Phase D：登记交付预测。模型 predict() 过 → source=model；否则系统先验。
              try {
                const pending = pendingPrediction;
                pendingPrediction = null;
                if (pending) {
                  recordPrediction({
                    chatId, taskId: opts.taskId, messageId,
                    source: 'model', prediction: pending.text, predictedSentiment: pending.sentiment,
                    userId: opts.targetUserId, actionType: 'speak',
                    sourceEventId: deliveryEventId,
                  });
                } else {
                  recordPrediction({
                    chatId,
                    taskId: opts.taskId,
                    messageId,
                    userId: opts.targetUserId,
                    actionType: 'speak',
                    sourceEventId: deliveryEventId,
                  });
                }
              } catch {
                /* telemetry never breaks delivery */
              }
              // Group delivery also creates a bounded social expectation. The
              // interaction graph/reaction bridge settles it from host facts;
              // no reply strategy is changed by this telemetry.
              if (env().SOCIAL_PREDICTION_ENABLED === true) {
                try {
                  recordSocialDeliveryPrediction({
                    chatId,
                    botMessageId: messageId,
                    ...(opts.targetUserId === undefined ? {} : { targetUserId: opts.targetUserId }),
                    ...(replyTo === undefined ? {} : { replyToMessageId: replyTo }),
                    actionType: kind,
                    ...(deliveryEventId ? { sourceEventId: deliveryEventId } : {}),
                  });
                } catch {
                  /* social telemetry never breaks delivery */
                }
              }
              lastMessageId = messageId;
              ackedParts += 1;
              ackedIds.push(messageId);
              // round 171：这次调用说完了，记下时间给 burst 闸用。
              // 只在这里写一次（不在分片上），理由见 TASK_BURST_GAP_SEC 的注释。
              if (opts.taskId && i === 0) {
                // 只记第 0 片的时间：若每片都写，"距上次开口"会被推到末片，
                // 分片越多的调用闸越松（k3 round 173 指出的系统性放松）。
                const burstTaskId = opts.taskId;   // 闭包里收窄，TS 才不会判 undefined
                void import('../db/redis.js')
                  .then(({ getRedis }) => getRedis().set(
                    taskLastSendKey(burstTaskId), String(Math.floor(Date.now() / 1000)), 'EX', 3600,
                  ))
                  .catch(() => undefined);   // 遥测永不挡发送
              }
              lastSentNorm = part;
              sentTexts.push(part);
              rememberBotText(chatId, part);
              // G8 A/B 基线:Meta/CodeAct 是生产的主回复路径,它不经过
              // 退役的 legacy delivery 阶段,所以那边的埋点在这条路上完全记不到(实测
              // decision_reply=16 而 reply_sent=0)。这里不带端到端耗时 ——
              // Meta 的任务边界与"收到消息→发出回复"不是同一个跨度,
              // 硬凑一个口径不一致的延迟比没有更糟。
              void import('../metrics/social-ledger.js')
                .then(({ recordReplySent }) => recordReplySent(chatId))
                .catch(() => { /* telemetry never breaks delivery */ });
              await track(
                import('../pipeline/context/manager.js')
                  .then(({ addAssistant }) => addAssistant(chatId, { textContent: part, messageId }, opts.messageThreadId))
                  .catch((err) => logger.debug({ err, chatId }, 'host addAssistant failed')),
              );
              void import('../memory/chroma.js')
                .then(({ memorizeAcknowledgedDelivery }) => memorizeAcknowledgedDelivery(chatId, acknowledgedPart))
                .catch((err) => logger.debug({ err, chatId }, 'host memorize assistant failed'));
              }
              if (sendError) throw sendError;
              if (acknowledged.length === 0) throw new Error('delivery_receipt_missing');
            }

            // Unified cognitive receipts (AGI capability 1, default OFF).
            // A delivery receipt is written only after the transport ACK, with
            // the exact planned/delivered part counts and no message text.
            if (cognitiveReceiptsEnabledFor(chatId)) {
              try {
                const anchorMessageId = replyToMessageId !== undefined && replyToMessageId > 0
                  ? replyToMessageId
                  : opts.defaultReplyTo !== undefined && opts.defaultReplyTo > 0
                    ? opts.defaultReplyTo
                    : undefined;
                const rootKey = receiptRootKey(anchorMessageId);
                const status = ackedParts >= parts.length ? 'delivered' : ackedParts > 0 ? 'partial' : 'unknown';
                recordDeliveryReceipt({
                  ...(rootKey ? { rootKey } : {}),
                  chatId,
                  actionId,
                  status,
                  plannedParts: parts.length,
                  deliveredParts: ackedParts,
                  messageIds: ackedIds,
                  surface: chatId > 0 ? 'dm' : 'group',
                  ...(opts.taskId ? { taskId: opts.taskId } : {}),
                  ...(anchorMessageId !== undefined ? { messageId: anchorMessageId } : {}),
                });
                recordActionReceipt({
                  ...(rootKey ? { rootKey } : {}),
                  scope: { visibility: 'chat', chatId },
                  actionId,
                  kind: 'reply',
                  stage: status === 'delivered' ? 'acked' : status === 'partial' ? 'unknown' : 'failed',
                  ...(status === 'delivered' ? {} : { reason: status }),
                  ...(opts.taskId ? { taskId: opts.taskId } : {}),
                  ...(anchorMessageId !== undefined ? { messageId: anchorMessageId } : {}),
                });
              } catch (err) {
                logger.debug({ err, chatId }, 'host sendText cognitive receipt failed (non-critical)');
              }
            }

            // SocialAct outcome (AGI capability 3, default OFF): records one
            // host-observed terminal outcome keyed to the proposal's anchor.
            // It runs outside the cognitive-receipts gate and never stores text.
            emitSocialActOutcome('sent');

            lastDeliveryKind = kind;
            if (kind === 'final') finalSent = true;
            else intermediateSent = true;

            const answeredIds = new Set<number>();
            // Only mark after successful send — never a stale fromModel id.
            if (firstReplyTo) answeredIds.add(firstReplyTo);
            if (opts.defaultReplyTo && opts.defaultReplyTo > 0) answeredIds.add(opts.defaultReplyTo);
            for (const mid of opts.relatedQuoteIds ?? []) {
              if (mid > 0) answeredIds.add(mid);
            }
            // 必须 await：否则 endTask → Meta 下一 tick 时 answered 还没写上，会双回
            await Promise.all(
              [...answeredIds].map((mid) => markMessageAnswered(chatId, mid).catch(() => undefined)),
            );

            // Critical path: timing must land before Meta callback.
            await track(
              import('../meta/timing-adapter.js')
                .then(({ noteMetaBotReply }) => noteMetaBotReply(chatId))
                .catch((err) => logger.debug({ err, chatId }, 'host noteMetaBotReply failed')),
            );

            // Post-task 发酵窗口:bot 发言成功 → 开窗/顺延(内部 fail-soft,绝不影响发送)。
            if (!opts.qqAssignmentId) try {
              const { noteBotSpoke } = await import('./post-task-window.js');
              noteBotSpoke(chatId, {
                messageId: lastMessageId,
                textPreview: clean.slice(0, 200),
                taskId: opts.taskId,
                messageThreadId: opts.messageThreadId,
              });
            } catch (err) {
              logger.debug({ err, chatId }, 'host post-task noteBotSpoke failed');
            }

            const gapSec = lastTextSentAt > 0 ? Math.round((Date.now() - lastTextSentAt) / 1000) : null;
            lastTextSentAt = Date.now();
            const pacingSuffix =
              env().SEND_PACING_FACT_ENABLED && gapSec !== null ? buildPacingAckSuffix(gapSec) : '';
            return makeSendAck(`text_sent#${lastMessageId}${pacingSuffix}`, lastMessageId);
            } catch (error) {
              if (opts.qqAssignmentId && !deliveryUnknown) {
                const code = error && typeof error === 'object' && 'code' in error ? String(error.code) : 'send_failed';
                opts.onAssignmentDenied?.(code);
              }
              if (assignmentReservation) {
                try { failOneBotAssignmentSend(assignmentReservation.id, deliveryUnknown || isUnknownPlatformDelivery(chatId, error)); }
                catch {
                  deliveryUnknown = true;
                  try { await opts.onDeliveryUnknown?.('qq_assignment_receipt_store_unavailable'); }
                  catch { /* The durable reservation still prevents a retry. */ }
                }
              }
              throw error;
            } finally {
              if (firstReplyTo) pendingAnchors.delete(firstReplyTo);
              qqReservation?.release();
            }
            } catch (error) {
              const decision = recordSendGuardRejection(error, { chatId, elapsedMs: Date.now() - guardStartedAt });
              emitFailureReceipts(
                decision.known ? decision.reason : 'send_error',
                decision.known,
                isUnknownPlatformDelivery(chatId, error),
              );
              throw error;
            }
          })(),
        );
      },
      sendFinal(text: string, replyToMessageId?: number) {
        return this.sendText(text, replyToMessageId, 'final');
      },
      sendSticker(fileId: string) {
        assertOpen();
        return trackInflight(
          (async () => {
            const id = String(fileId ?? '').trim();
            if (!id || id.length < 8 || /[\s<>"'`]/.test(id)) {
              logger.warn({ chatId, fileId: id.slice(0, 40) }, 'host sendSticker rejected bad fileId');
              return { messageId: 0 };
            }
            await sendChatAction(chatId, 'typing', opts.messageThreadId);
            try {
              const messageId = await guardWaitDelivery(() => sendSticker(chatId, id, { beforeSend: assertOpen }));
              if (messageId > 0) {
                await track(
                  import('../pipeline/context/manager.js')
                    .then(({ addAssistant }) =>
                      addAssistant(chatId, { textContent: '[sticker]', messageId }, opts.messageThreadId),
                    )
                    .catch((err) => logger.debug({ err, chatId }, 'host addAssistant sticker failed')),
                );
                // Sticker-only reply still counts as handling the task quote.
                const answeredIds = new Set<number>();
                if (opts.defaultReplyTo && opts.defaultReplyTo > 0) answeredIds.add(opts.defaultReplyTo);
                for (const mid of opts.relatedQuoteIds ?? []) {
                  if (mid > 0) answeredIds.add(mid);
                }
                await Promise.all(
                  [...answeredIds].map((mid) => markMessageAnswered(chatId, mid).catch(() => undefined)),
                );
                // Post-task 发酵窗口:贴纸也算 bot 发了言(弱锚点, judge 会偏保守)。
                try {
                  const { noteBotSpoke } = await import('./post-task-window.js');
                  noteBotSpoke(chatId, {
                    messageId,
                    textPreview: '[sticker]',
                    taskId: opts.taskId,
                    messageThreadId: opts.messageThreadId,
                  });
                } catch (err) {
                  logger.debug({ err, chatId }, 'host post-task noteBotSpoke(sticker) failed');
                }
              }
              return { messageId };
            } catch (err) {
              logger.warn({ err, chatId }, 'host sendSticker failed (non-fatal)');
              return { messageId: 0 };
            }
          })(),
        );
      },
      sendFile(path: string, caption?: string) {
        assertOpen();
        return trackInflight(
          (async () => {
            if (fileSent >= maxFileSends) {
              throw new Error(`sendFile_limit:${maxFileSends}`);
            }
            const raw = String(path ?? '').trim();
            if (!raw) {
              logger.warn({ chatId }, 'host sendFile rejected empty path');
              return makeSendAck('file_send_failed:empty_path', 0);
            }
            try {
              const { resolveInsideSandbox } = await import('../sandbox/paths.js');
              const { basename } = await import('node:path');
              const target = resolveInsideSandbox(raw); // throws on path escape
              const { sendFile: tgSendFile } = await import('../bot/sender/telegram.js');
              await sendChatAction(chatId, 'upload_photo', opts.messageThreadId);
              const { messageId } = await guardWaitDelivery(() => tgSendFile(chatId, target, { beforeSend: assertOpen,
                // A caption is user-visible text; strip tool scaffolding like any
                // other send path.
                caption: caption
                  ? (() => {
                      let c = String(caption).slice(0, 1000);
                      const leak = findToolPlaceholder(c);
                      if (leak) {
                        c = c.split(leak).join('').trim();
                        logger.warn({ chatId, leak }, 'sendFile: stripped tool-result placeholder from caption');
                      }
                      // 内部记账（「已回复 #3193」）不能借 caption 溜出去：丢 caption，文件照发
                      if (findInternalStatusAck(c)) {
                        logger.warn({ chatId, ...logTextMeta(c, 40) }, 'sendFile: dropped internal status-ack caption');
                        return undefined;
                      }
                      return c || undefined;
                    })()
                  : undefined,
                replyToId: opts.defaultReplyTo,
                messageThreadId: opts.messageThreadId,
              }));
              if (messageId > 0) {
                fileSent++;
                await track(
                  import('../pipeline/context/manager.js')
                    .then(({ addAssistant }) =>
                      addAssistant(
                        chatId,
                        { textContent: `[file] ${basename(target)}${caption ? `: ${String(caption).slice(0, 80)}` : ''}`, messageId },
                        opts.messageThreadId,
                      ),
                    )
                    .catch((err) => logger.debug({ err, chatId }, 'host addAssistant file failed')),
                );
                const answeredIds = new Set<number>();
                if (opts.defaultReplyTo && opts.defaultReplyTo > 0) answeredIds.add(opts.defaultReplyTo);
                for (const mid of opts.relatedQuoteIds ?? []) {
                  if (mid > 0) answeredIds.add(mid);
                }
                await Promise.all(
                  [...answeredIds].map((mid) => markMessageAnswered(chatId, mid).catch(() => undefined)),
                );
              }
              // toString/toPrimitive: template `${await sendFile(...)}` must not become "[object Object]".
              return makeSendAck(messageId > 0 ? `file_sent:${basename(target)}#${messageId}` : 'file_send_failed', messageId);
            } catch (err) {
              const msg = err instanceof Error ? err.message : String(err);
              logger.warn({ err, chatId, path: raw }, 'host sendFile failed (non-fatal)');
              return makeSendAck(`file_send_failed:${msg}`, 0);
            }
          })(),
        );
      },
      sendPhoto(path: string, caption?: string) {
        assertOpen();
        return trackInflight(
          (async () => {
            // 与 sendFile 共用 maxFileSends 闸（都是「发一个沙盒文件出去」）。
            if (fileSent >= maxFileSends) {
              throw new Error(`sendFile_limit:${maxFileSends}`);
            }
            const raw = String(path ?? '').trim();
            if (!raw) {
              logger.warn({ chatId }, 'host sendPhoto rejected empty path');
              return makeSendAck('photo_send_failed:empty_path', 0);
            }
            try {
              const { resolveInsideSandbox } = await import('../sandbox/paths.js');
              const { basename } = await import('node:path');
              const target = resolveInsideSandbox(raw); // throws on path escape
              const { sendPhoto: tgSendPhoto } = await import('../bot/sender/telegram.js');
              await sendChatAction(chatId, 'upload_photo', opts.messageThreadId);
              const { messageId } = await guardWaitDelivery(() => tgSendPhoto(chatId, target, { beforeSend: assertOpen,
                caption: caption ? String(caption).slice(0, 1000) : undefined,
                replyToId: opts.defaultReplyTo,
                messageThreadId: opts.messageThreadId,
              }));
              if (messageId > 0) {
                fileSent++;
                await track(
                  import('../pipeline/context/manager.js')
                    .then(({ addAssistant }) =>
                      addAssistant(
                        chatId,
                        { textContent: `[photo] ${basename(target)}${caption ? `: ${String(caption).slice(0, 80)}` : ''}`, messageId },
                        opts.messageThreadId,
                      ),
                    )
                    .catch((err) => logger.debug({ err, chatId }, 'host addAssistant photo failed')),
                );
                const answeredIds = new Set<number>();
                if (opts.defaultReplyTo && opts.defaultReplyTo > 0) answeredIds.add(opts.defaultReplyTo);
                for (const mid of opts.relatedQuoteIds ?? []) {
                  if (mid > 0) answeredIds.add(mid);
                }
                await Promise.all(
                  [...answeredIds].map((mid) => markMessageAnswered(chatId, mid).catch(() => undefined)),
                );
              }
              return makeSendAck(messageId > 0 ? `photo_sent:${basename(target)}#${messageId}` : 'photo_send_failed', messageId);
            } catch (err) {
              const msg = err instanceof Error ? err.message : String(err);
              logger.warn({ err, chatId, path: raw }, 'host sendPhoto failed (non-fatal)');
              return makeSendAck(`photo_send_failed:${msg}`, 0);
            }
          })(),
        );
      },
      sendVoice(text: string) {
        assertOpen();
        assertOutboundText(String(text ?? ''));
        return trackInflight(
          (async () => {
            let clean = String(text ?? '').trim();
            if (!clean) return { skipped: true as const, reason: 'empty_text' };
            // Speaking a tool placeholder aloud is the same leak as typing it.
            {
              const leak = findToolPlaceholder(clean);
              if (leak) {
                clean = clean.split(leak).join('').trim();
                if (!clean) return { skipped: true as const, reason: 'tool_leak' };
                logger.warn({ chatId, leak }, 'sendVoice: stripped tool-result placeholder');
              }
              // 「已回复 #3193」念出来同样是泄漏
              if (findInternalStatusAck(clean)) {
                logger.warn({ chatId, ...logTextMeta(clean, 40) }, 'sendVoice: rejected internal status-ack');
                return { skipped: true as const, reason: 'status_ack_leak' };
              }
            }
            try {
              const { synthesizeVoice } = await import('../ai/tts.js');
              const { sendVoice: tgSendVoice } = await import('../bot/sender/telegram.js');
              const ogg = await synthesizeVoice(clean.slice(0, 500));
              if (!ogg) return { skipped: true as const, reason: 'tts_disabled' };
              await sendChatAction(chatId, 'record_voice', opts.messageThreadId);
              const { messageId } = await sendWithDeliveryGuard(() => tgSendVoice(chatId, ogg, {
                replyToId: opts.defaultReplyTo,
                messageThreadId: opts.messageThreadId,
                beforeSend: assertOpen,
              }));
              if (messageId > 0) {
                fileSent++;
                persistBotDeliveryEvent({ chatId, messageId, taskId: opts.taskId, kind: 'voice',
                  replyToMessageId: opts.defaultReplyTo, cognitiveAnchorEventId: opts.cognitiveAnchorEventId });
                await track(
                  import('../pipeline/context/manager.js')
                    .then(({ addAssistant }) =>
                      addAssistant(chatId, { textContent: `[voice] ${clean.slice(0, 60)}`, messageId }, opts.messageThreadId),
                    )
                    .catch((err) => logger.debug({ err, chatId }, 'host addAssistant voice failed')),
                );
                for (const id of new Set([opts.defaultReplyTo, ...(opts.relatedQuoteIds ?? [])])) {
                  if (id && id > 0) await markMessageAnswered(chatId, id).catch(() => undefined);
                }
              }
              return { messageId };
            } catch (err) {
              if (isUnknownPlatformDelivery(chatId, err)) throw err;
              logger.warn({ err, chatId }, 'host sendVoice failed — fall back to text');
              return { skipped: true as const, reason: 'tts_error' };
            }
          })(),
        );
      },
      react(messageId: number, emoji: string) {
        assertOpen();
        return trackInflight(sendWithDeliveryGuard(() => reactToMessage(chatId, messageId, emoji)));
      },
      sendPoll(question: string, options: string[]) {
        assertOpen();
        return trackInflight(
          (async () => {
            // 真人感：投票是「事件型」动作——仅群聊、每任务 1 次、每群每天 2 次。
            if (chatId > 0) throw new Error('sendPoll_groups_only: 投票只在群里发起');
            if (pollSent) throw new Error('sendPoll_limit:1_per_task');
            const q = String(question ?? '').trim().slice(0, 200);
            const pollOpts = (Array.isArray(options) ? options : [])
              .map((o) => String(o ?? '').trim().slice(0, 60))
              .filter(Boolean)
              .slice(0, 10);
            if (!q) throw new Error('sendPoll_empty_question');
            if (pollOpts.length < 2) throw new Error('sendPoll_need_2_options');
            assertNotBanned(q + ' ' + pollOpts.join(' '));
            // 每群每天 cap 2（react 的 dayKey 同款；原子 incr 防并发双发）
            const { getRedis } = await import('../db/redis.js');
            const day = new Date().toLocaleDateString('sv-SE', { timeZone: 'Asia/Shanghai' });
            const key = `xxb:poll:${chatId}:${day}`;
            const n = await getRedis().incr(key);
            if (n === 1) await getRedis().expire(key, 30 * 3600);
            if (n > 2) {
              logger.info({ chatId }, 'host sendPoll rejected daily cap');
              return { messageId: 0 };
            }
            const { sendPoll } = await import('../bot/sender/telegram.js');
            assertOpen();
            const messageId = await guardWaitDelivery(() => sendPoll(chatId, q, pollOpts, opts.messageThreadId));
            if (messageId > 0) {
              pollSent = true;
              try {
                const { addAssistant } = await import('../pipeline/context/manager.js');
                await addAssistant(chatId, {
                  textContent: `[投票] ${q}（${pollOpts.join(' / ')}）`,
                  messageId,
                }, opts.messageThreadId);
              } catch { /* non-critical */ }
              logger.info({ chatId, q: q.slice(0, 40), options: pollOpts.length }, 'host sendPoll sent');
            }
            return { messageId };
          })(),
        );
      },
      forward(fromChatId: number, messageId: number, targetChatId?: number) {
        assertOpen();
        return trackInflight(
          (async () => {
            const tid = Number(targetChatId ?? chatId);
            const fid = Number(fromChatId);
            const mid = Math.floor(Number(messageId));
            if (!Number.isFinite(fid) || !Number.isFinite(tid) || !Number.isFinite(mid) || mid <= 0) {
              throw new Error('forward_invalid_args');
            }
            // 隐私闸只钉死一条底线：DM 一律禁（私聊内容不外流）。群对群转不转、
            // 转什么由模型自己按隐私准则判断（2026-08-22 用户拍板：本质是 AI 决策）。
            if (fid > 0 || tid > 0) {
              throw new Error('forward_groups_only: 只允许群对群转发，私聊内容不外流');
            }
            if (forwardsSent >= 2) throw new Error('forward_limit:2_per_task');
            // 目标群每天 cap 3（防刷，不是语义判断）
            const { getRedis } = await import('../db/redis.js');
            const redis = getRedis();
            const day = new Date().toLocaleDateString('sv-SE', { timeZone: 'Asia/Shanghai' });
            const key = `xxb:forward:${tid}:${day}`;
            const n = await redis.incr(key);
            if (n === 1) await redis.expire(key, 30 * 3600);
            if (n > 3) {
              logger.info({ chatId: tid }, 'host forward rejected daily cap');
              return { messageId: 0 };
            }
            const { forwardMessage } = await import('../bot/sender/telegram.js');
            assertOpen();
            const outMessageId = await guardWaitDelivery(() => forwardMessage(tid, fid, mid));
            if (outMessageId > 0) {
              forwardsSent++;
              try {
                const { addAssistant } = await import('../pipeline/context/manager.js');
                await addAssistant(tid, {
                  textContent: `[转发] 从另一个群转来的消息`,
                  messageId: outMessageId,
                });
              } catch { /* non-critical */ }
              logger.info({ from: fid, to: tid, messageId: mid, outMessageId }, 'host forward delivered');
            }
            return { messageId: outMessageId };
          })(),
        );
      },
      sendToChat(targetChatId: number, text: string, filePath?: string) {
        assertOpen();
        return trackInflight(
          (async () => {
            if (!env().PROMISE_LOOP_ENABLED) throw new Error('promise_loop_disabled');
            // v1 安全闸：只有主人 DM 里的任务可以跨群送达（主人指派的递送场景）。
            if (!env().MASTER_UID || chatId !== env().MASTER_UID) throw new Error('sendToChat_master_dm_only');
            const tid = Number(targetChatId);
            if (!Number.isFinite(tid) || tid === 0) {
              throw new Error('sendToChat_invalid_target: group chatId (negative) or user uid (positive) required');
            }
            if (crossSends >= 2) throw new Error('sendToChat_limit:2');
            let clean = String(text ?? '').trim();
            if (!clean) throw new Error('empty text');
            // Same tool-result leak guard as host sendText: sending to another
            // chat must not be a back door for scaffolding.
            {
              const leak = findToolPlaceholder(clean);
              if (leak) {
                const withoutPlaceholder = clean.split(leak).join('').trim();
                if (!withoutPlaceholder) {
                  throw new Error('sendText_tool_leak: the text is a tool result placeholder, not something to say; call the tool with a valid argument, or say something in your own words');
                }
                logger.warn({ chatId: tid, leak }, 'telegram.sendMessage: stripped tool-result placeholder');
                clean = withoutPlaceholder;
              }
              const ack = findInternalStatusAck(clean);
              if (ack) {
                logger.warn({ chatId: tid, ack }, 'telegram.sendMessage: rejected internal status-ack');
                throw new Error('sendText_status_ack_leak: 「已回复 #id」是 endTask 记账摘要，不是发给用户的话；用自己的话讲。');
              }
            }
            assertNotBanned(clean);
            // 确认目标可达：群→bot 必须在；个人→必须已有私聊（getChat 成功）。
            try {
              const { getBot } = await import('../bot/bot.js');
              await getBot().api.getChat(tid);
            } catch {
              throw new Error(
                tid > 0
                  ? 'sendToChat_dm_unavailable: no existing DM with that user'
                  : 'sendToChat_not_member: bot is not in that group',
              );
            }
            // 可带沙盒文件：券/图/报告当附件发（text 变 caption），否则纯文字。
            let messageId = 0;
            let deliveredDesc = clean;
            const rawPath = String(filePath ?? '').trim();
            if (rawPath) {
              const { resolveInsideSandbox } = await import('../sandbox/paths.js');
              const { basename } = await import('node:path');
              const target = resolveInsideSandbox(rawPath); // throws on path escape
              const { sendFile: tgSendFile } = await import('../bot/sender/telegram.js');
              await sendChatAction(tid, 'upload_document', opts.messageThreadId);
              const r = await guardWaitDelivery(() => tgSendFile(tid, target, { beforeSend: assertOpen, caption: clean.slice(0, 1000) }));
              messageId = r.messageId;
              deliveredDesc = `[file] ${basename(target)}: ${clean}`;
            } else {
              messageId = await guardWaitDelivery(() => sendMessage(tid, clean.slice(0, 500), undefined, undefined, { beforeSend: assertOpen }));
            }
            crossSends++;
            // 目标群上下文/记忆/时间线全跟上——说过的话自己得记得。
            try {
              const { addAssistant } = await import('../pipeline/context/manager.js');
              await addAssistant(tid, { textContent: deliveredDesc, messageId });
            } catch (err) {
              logger.debug({ err, chatId: tid }, 'host sendToChat addAssistant failed');
            }
            try {
              const { noteMetaBotReply } = await import('../meta/timing-adapter.js');
              await noteMetaBotReply(tid);
            } catch (err) {
              logger.debug({ err, chatId: tid }, 'host sendToChat noteMetaBotReply failed');
            }
            try {
              const { persistDigest } = await import('../meta/session-digest.js');
              persistDigest({
                kind: 'subagent',
                sourceChatId: tid,
                taskId: opts.taskId,
                text: `跨群送达(${chatId}→${tid}): ${deliveredDesc.slice(0, 80)}`,
              });
            } catch (err) {
              logger.debug({ err, chatId: tid }, 'host sendToChat digest failed');
            }
            logger.info(
              { from: chatId, to: tid, messageId, withFile: !!rawPath, ...logTextMeta(clean, 60) },
              'host sendToChat delivered',
            );
            persistBotDeliveryEvent({
              chatId: tid,
              messageId,
              taskId: opts.taskId,
              kind: 'cross_chat',
              cognitiveAnchorEventId: opts.cognitiveAnchorEventId,
            });
            return makeSendAck(`cross_sent#${messageId}`, messageId);
          })(),
        );
      },
      async channelStatus() {
        assertOpen();
        const e = env();
        if (!e.MASTER_UID || chatId !== e.MASTER_UID) throw new Error('channel_master_dm_only');
        const { resolveSpeakableChannelInfo, readChannelPosture, evaluateChannelGate } = await import('../cron/channel-chat.js');
        const nowSec = Math.floor(Date.now() / 1000);
        const [info, posture] = await Promise.all([
          resolveSpeakableChannelInfo({ bypassCache: true }),
          readChannelPosture(nowSec),
        ]);
        const gate = evaluateChannelGate(posture, nowSec, {
          dailyMax: e.CHANNEL_CHAT_DAILY_MAX,
          minIntervalSec: e.CHANNEL_CHAT_MIN_INTERVAL_SEC,
        });
        const fmt = (sec: number): string => new Intl.DateTimeFormat('zh-CN', {
          timeZone: 'Asia/Shanghai',
          year: 'numeric',
          month: '2-digit',
          day: '2-digit',
          hour: '2-digit',
          minute: '2-digit',
          hour12: false,
        }).format(new Date(sec * 1000));
        let recentPosts: Array<{ messageId: number; at: string; text: string }> = [];
        if (info.channelId) {
          try {
            const { getRecent } = await import('../pipeline/context/manager.js');
            const msgs = await getRecent(info.channelId, 5);
            recentPosts = msgs
              .filter((m) => m.role === 'assistant')
              .map((m) => ({
                messageId: m.messageId,
                at: fmt(m.timestamp || nowSec),
                text: String(m.textContent ?? '').slice(0, 120),
              }));
          } catch { /* fail-soft */ }
        }
        const result = {
          configured: info.configured,
          enabled: info.enabled,
          verified: info.verified,
          channelId: info.channelId,
          title: info.title,
          link: info.link,
          memberStatus: info.memberStatus,
          canPost: info.canPost,
          postsToday: posture.postsToday,
          autonomousDailyMax: e.CHANNEL_CHAT_DAILY_MAX,
          autonomousMinIntervalSec: e.CHANNEL_CHAT_MIN_INTERVAL_SEC,
          lastPostAt: posture.lastPostAtSec ? fmt(posture.lastPostAtSec) : null,
          autonomousGate: gate.allowed
            ? { allowed: true }
            : { allowed: false, reason: gate.reason, retryAfterSec: gate.retryAfterSec },
          recentPosts,
        };
        noteUnviewed('telegram.channelStatus', result);
        countTool('telegram.channelStatus');
        return result;
      },
      postChannel(text: string) {
        assertOpen();
        return trackInflight(
          (async () => {
            const e = env();
            if (!e.MASTER_UID || chatId !== e.MASTER_UID) throw new Error('channel_master_dm_only');
            if (e.CHANNEL_CHAT_ENABLED !== true) throw new Error('channel_chat_disabled');
            if (channelPosts >= 1) throw new Error('channel_post_limit:1');
            let clean = String(text ?? '').trim();
            if (!clean) throw new Error('empty text');
            {
              const leak = findToolPlaceholder(clean);
              if (leak) {
                const withoutPlaceholder = clean.split(leak).join('').trim();
                if (!withoutPlaceholder) {
                  throw new Error('sendText_tool_leak: the text is a tool result placeholder, not something to say');
                }
                clean = withoutPlaceholder;
              }
              const ack = findInternalStatusAck(clean);
              if (ack) {
                throw new Error('sendText_status_ack_leak: 内部记账摘要不是频道正文；用自己的话讲。');
              }
            }
            assertNotBanned(clean);
            const {
              resolveSpeakableChannelInfo,
              reserveChannelPost,
              commitChannelPost,
              releaseChannelPost,
              holdChannelAccounting,
              readChannelPosture,
            } = await import('../cron/channel-chat.js');
            const info = await resolveSpeakableChannelInfo({ bypassCache: true });
            if (!info.verified || !info.channelId) throw new Error('channel_unverified');
            if (!info.canPost) throw new Error('channel_no_post_permission');
            const nowSec = Math.floor(Date.now() / 1000);
            const reserved = await reserveChannelPost(nowSec, {
              dailyMax: Math.max(e.CHANNEL_CHAT_DAILY_MAX, 10),
              minIntervalSec: 60,
            });
            if (!reserved.allowed) {
              throw new Error(`channel_gate_blocked:${reserved.reason}:retry_after_${reserved.retryAfterSec}s`);
            }
            const body = clean.slice(0, 3500);
            let messageId = 0;
            try {
              messageId = await guardWaitDelivery(() => sendMessage(info.channelId!, body, undefined, undefined, { beforeSend: assertOpen }));
            } catch (err) {
              const { deliveryFailureStatus } = await import('../shared/delivery-result.js');
              if (deliveryFailureStatus(err, true) === 'unknown') {
                await holdChannelAccounting(nowSec, e.CHANNEL_CHAT_MIN_INTERVAL_SEC, 'ambiguous_delivery', reserved.reservation.token).catch(() => {});
              } else {
                await releaseChannelPost(reserved.reservation.token).catch(() => {});
              }
              throw err;
            }
            if (!messageId) {
              await holdChannelAccounting(nowSec, e.CHANNEL_CHAT_MIN_INTERVAL_SEC, 'missing_receipt', reserved.reservation.token).catch(() => {});
              throw new Error('channel_missing_receipt');
            }
            try {
              const committed = await commitChannelPost(reserved.reservation, nowSec);
              if (!committed) {
                await holdChannelAccounting(nowSec, e.CHANNEL_CHAT_MIN_INTERVAL_SEC, 'commit_failed', reserved.reservation.token).catch(() => {});
              }
            } catch {
              await holdChannelAccounting(nowSec, e.CHANNEL_CHAT_MIN_INTERVAL_SEC, 'commit_failed', reserved.reservation.token).catch(() => {});
            }
            channelPosts++;
            crossSends++;
            try {
              const ctxMod = await import('../pipeline/context/manager.js');
              if (typeof ctxMod.addAssistant === 'function') {
                await ctxMod.addAssistant(info.channelId, { textContent: body, messageId });
              }
            } catch (err) {
              logger.debug({ err, chatId: info.channelId }, 'host telegram.postChannel addAssistant failed');
            }
            try {
              const { persistDigest } = await import('../meta/session-digest.js');
              persistDigest({
                kind: 'subagent',
                sourceChatId: info.channelId,
                taskId: opts.taskId,
                text: `频道发帖: ${body.slice(0, 80)}`,
              });
            } catch (err) {
              logger.debug({ err, chatId: info.channelId }, 'host telegram.postChannel digest failed');
            }
            persistBotDeliveryEvent({
              chatId: info.channelId,
              messageId,
              taskId: opts.taskId,
              kind: 'channel_post',
              cognitiveAnchorEventId: opts.cognitiveAnchorEventId,
            });
            logger.info(
              { from: chatId, to: info.channelId, messageId, ...logTextMeta(body, 60) },
              'host telegram.postChannel delivered',
            );
            let postsToday = 0;
            try {
              postsToday = (await readChannelPosture(nowSec)).postsToday;
            } catch { /* fail-soft */ }
            const ack = {
              ok: true as const,
              channelId: info.channelId,
              title: info.title,
              link: info.link,
              messageId,
              postsToday,
            };
            Object.defineProperty(ack, Symbol.toPrimitive, {
              value: () => `channel_posted#${messageId}${info.link ? ` (${info.link})` : ''}`,
            });
            return ack;
          })(),
        );
      },
    },
    admin: (() => {
      /** 权限自检：bot 在该群没有对应管理权限时 throw 指路（admin 权限不一定给到）。 */
      const assertAdminPerm = async (
        perm: 'can_delete_messages' | 'can_restrict_members' | 'can_pin_messages',
      ): Promise<void> => {
        const { getBot, getBotUid } = await import('../bot/bot.js');
        const member = (await getBot().api.getChatMember(chatId, getBotUid(chatId))) as unknown as Record<string, unknown>;
        const status = String(member['status'] ?? '');
        if (status !== 'administrator' || member[perm] !== true) {
          const permName = perm.replace(/^can_/i, '').replace(/_/g, ' ');
          throw new Error(
            `admin_no_permission: 我在这个群没有管理权限（需要 ${permName}）——让群主/管理在群设置里给我开一下再喊我`,
          );
        }
      };
      const rateGate = async (): Promise<void> => {
        const { getRedis } = await import('../db/redis.js');
        const hourKey = Math.floor(Date.now() / 3600_000);
        const key = `xxb:admin_act:${chatId}:${hourKey}`;
        const n = await getRedis().incr(key);
        if (n === 1) await getRedis().expire(key, 7200);
        if (n > 10) throw new Error('admin_rate_limit: 本群每小时管理动作上限 10 次');
      };
      const assertGroup = (): void => {
        if (chatId > 0) throw new Error('admin_groups_only: 管理动作只在群里');
      };
      return {
        async deleteMessage(messageId: number) {
          assertOpen();
          assertGroup();
          const mid = Math.floor(Number(messageId));
          if (!Number.isFinite(mid) || mid <= 0) throw new Error('invalid messageId');
          await assertAdminPerm('can_delete_messages');
          await rateGate();
          const { deleteMessage } = await import('../bot/sender/telegram.js');
          await deleteMessage(chatId, mid); // 现有 sender 静默失败版；权限自检已在前面真验证
          logger.info({ chatId, messageId: mid }, 'host admin.deleteMessage');
          countTool('admin.deleteMessage');
          return { ok: true };
        },
        async mute(uid: number, minutes: number) {
          assertOpen();
          assertGroup();
          const target = Math.floor(Number(uid));
          const mins = Math.min(Math.max(Math.floor(Number(minutes)) || 10, 1), 1440);
          if (!Number.isFinite(target) || target <= 0) throw new Error('invalid uid');
          if (target === env().MASTER_UID) throw new Error('admin_no_master: 不许对主人下手');
          const { getBotUid } = await import('../bot/bot.js');
          if (target === getBotUid(chatId)) throw new Error('admin_no_self: 不能禁言我自己');
          await assertAdminPerm('can_restrict_members');
          await rateGate();
          const { muteMember } = await import('../bot/sender/telegram.js');
          const ok = await muteMember(chatId, target, mins);
          logger.info({ chatId, uid: target, minutes: mins, ok }, 'host admin.mute');
          return { ok };
        },
        async unmute(uid: number) {
          assertOpen();
          assertGroup();
          const target = Math.floor(Number(uid));
          if (!Number.isFinite(target) || target <= 0) throw new Error('invalid uid');
          await assertAdminPerm('can_restrict_members');
          await rateGate();
          const { unmuteMember } = await import('../bot/sender/telegram.js');
          const ok = await unmuteMember(chatId, target);
          logger.info({ chatId, uid: target, ok }, 'host admin.unmute');
          return { ok };
        },
        async setAntiAd(on: boolean, opts?: { minutes?: number; requesterUid?: number }) {
          assertOpen();
          assertGroup();
          // **群主自助授权**（objective: "作为 asi 怎么最好启用，根据群主需要"）。
          // 群主在群里直接说"开/关反广告"即可，不必先去找 bot 的主人配 Redis。
          // 但必须校验**发起这条命令的人**真的是本群管理员/群主——否则任何一个群成员
          // 都能打开一个会删消息、会踢人的开关。fail-closed：查失败按非管理员处理。
          const { getBot } = await import('../bot/bot.js');
          const { isGroupAdmin } = await import('../admin/bot-permission.js');
          const asker = Number(opts?.requesterUid ?? 0);
          if (!(asker > 0) || !(await isGroupAdmin(getBot(), chatId, asker))) {
            throw new Error('admin_not_group_admin: 只有本群管理员/群主能开关反广告');
          }
          const { setAntiAd } = await import('../nyatos/ad-pressure.js');
          await setAntiAd(chatId, on, opts?.minutes);
          logger.info(
            { chatId, on, minutes: opts?.minutes, by: asker },
            'host admin.setAntiAd (group-owner self-service)',
          );
          return { ok: true, chatId, on, minutes: opts?.minutes };
        },
        async kick(uid: number, opts?: { deleteMessages?: boolean }) {
          assertOpen();
          assertGroup();
          // 踢人总闸：默认关。这是不可逆动作，群主明确开才可用；
          // 开了也仍由模型按 Frame 的行为事实决定踢不踢，不是自动执行。
          //
          // **授权与反广告测量共用同一把钥匙**：如果这个群已经在 ANTIAD_CHAT_IDS
          // 里（= 群主要了反广告），就认为群主也已授权踢人——否则群主开了反广告，
          // bot 报了"此人在刷屏"却不能处理，是最差的一种半开状态。
          // 反过来，全局 ANTIAD_KICK_ENABLED 仍可单独开（不必先开反广告）。
          const { antiAdEnabled } = await import('../nyatos/ad-pressure.js');
          const ownerGranted = env().ANTIAD_KICK_ENABLED === true || (await antiAdEnabled(chatId));
          if (!ownerGranted) {
            throw new Error('admin_kick_disabled: 群主没开踢人权限（ANTIAD_KICK_ENABLED，或该群未授权反广告）');
          }
          const target = Math.floor(Number(uid));
          if (!Number.isFinite(target) || target <= 0) throw new Error('invalid uid');
          if (target === env().MASTER_UID) throw new Error('admin_no_master: 不许对主人下手');
          const { getBotUid } = await import('../bot/bot.js');
          if (target === getBotUid(chatId)) throw new Error('admin_no_self: 不能踢我自己');
          await assertAdminPerm('can_restrict_members');
          await rateGate();
          const { kickMember } = await import('../bot/sender/telegram.js');
          const ok = await kickMember(chatId, target, opts?.deleteMessages === true);
          logger.info(
            { chatId, uid: target, deleteMessages: opts?.deleteMessages === true, ok },
            'host admin.kick',
          );
          return { ok };
        },
        async pin(messageId: number) {
          assertOpen();
          assertGroup();
          const mid = Math.floor(Number(messageId));
          if (!Number.isFinite(mid) || mid <= 0) throw new Error('invalid messageId');
          await assertAdminPerm('can_pin_messages');
          await rateGate();
          const { pinMessage } = await import('../bot/sender/telegram.js');
          const ok = await pinMessage(chatId, mid, false);
          // pin 完把「实际 pin 的消息内容」带回去——模型立刻看到 pin 的是什么，
          // 错了能自己 unpin 重 pin（2026-08-22：pin 错消息的事故预防）。
          let preview = '';
          try {
            const { getRecent } = await import('../pipeline/context/manager.js');
            const msgs = await getRecent(chatId, 60, opts.messageThreadId);
            const hit = msgs.find((m) => m.messageId === mid);
            preview = (hit?.textContent ?? '').slice(0, 80);
          } catch { /* best-effort */ }
          logger.info({ chatId, messageId: mid, ok, ...logTextMeta(preview, 40) }, 'host admin.pin');
          return { ok, pinnedPreview: preview || '(内容未取到——用 chats.recentMessages 自己核对)' };
        },
        async unpin(messageId: number) {
          assertOpen();
          assertGroup();
          const mid = Math.floor(Number(messageId));
          if (!Number.isFinite(mid) || mid <= 0) throw new Error('invalid messageId');
          await assertAdminPerm('can_pin_messages');
          await rateGate();
          const { pinMessage } = await import('../bot/sender/telegram.js');
          const ok = await pinMessage(chatId, mid, true);
          logger.info({ chatId, messageId: mid, ok }, 'host admin.unpin');
          return { ok };
        },
      };
    })(),
    bots: {
      async command(opts: {
        bot: string;
        command: string;
        args?: string;
        replyToMessageId?: number;
      }): Promise<{ ok: boolean; text: string }> {
        // round 3：`bots.command` 此前**两个出口都没有计数也没有日志**——
        // 成功走 tryDelegateCommand 内部那句 info，失败/拒绝则静默 return。
        // 于是"这个工具用过几次"永远答不上来（subagent 审计原话：
        // "real usage is unmeasurable"），而这个会话已经为"量的东西缺分母"
        // 交过五次学费（round 26/81/96/125/128）。这次不重复。
        countTool('bots.command');
        const bot = String(opts.bot ?? '');
        const cmd = String(opts.command ?? '');
        const args = String(opts.args ?? '');
        const replyTo = Number(opts.replyToMessageId ?? 0);
        try {
          assertOpen();
          // assertGroup 是 admin 那个 IIFE 里的局部量，这里够不到——本地再判一次。
          if (chatId > 0) throw new Error('admin_groups_only: 借别的 bot 办事只在群里');
          const { tryDelegateReplyCommand, tryDelegateCommand } = await import(
            '../pipeline/tools/bot-delegation.js'
          );
          // 回复式代罚（= 替群成员按下别的 bot 键盘上那个我们点不动的按钮）
          if (Number.isFinite(replyTo) && replyTo > 0) {
            const r = await tryDelegateReplyCommand(chatId, bot, cmd, args, replyTo);
            logger.info({ chatId, bot, cmd, replyTo, sent: r.sent }, 'host bots.command (reply form)');
            return { ok: r.sent, text: r.text };
          }
          // 普通代发（查类命令）。闸全在 tryDelegateCommand 里。
          const r = await tryDelegateCommand(chatId, bot, cmd, args);
          logger.info({ chatId, bot, cmd, sent: r.sent }, 'host bots.command');
          return { ok: r.sent, text: r.text };
        } catch (err) {
          // 两个出口都记账。subagent 审计原话："real usage is unmeasurable"——
          // 而这个会话已经为"量的东西缺分母"交过五次学费。
          incrCounter('host_tool_calls_total', { tool: 'bots.command', outcome: 'error' });
          logger.warn({ err, chatId, bot, cmd, replyTo: replyTo || undefined }, 'host bots.command failed');
          throw err;
        }
      },
    },
    chats: {
      async previewAssignment(input: unknown) {
        assertOpen();
        const { previewOneBotAssignment } = await import('../platform/onebot-assignments.js');
        const result = await previewOneBotAssignment(chatId, input);
        noteUnviewed('chats.previewAssignment', result);
        return result;
      },
      async assignmentStatus(id: string) {
        assertOpen();
        const { getOneBotAssignmentStatus } = await import('../platform/onebot-assignments.js');
        const result = await getOneBotAssignmentStatus(chatId, id);
        noteUnviewed('chats.assignmentStatus', result);
        return result;
      },
      async find(query: string) {
        assertOpen();
        const { findBotGroups } = await import('./chat-directory.js');
        const result = await findBotGroups(chatId, opts.targetUserId, query);
        logger.info({ chatId, status: result.status, scope: result.scope, hits: result.groups.length }, 'host chats.find');
        noteUnviewed('chats.find', result);
        countTool('chats.find');
        return result;
      },
      async recentMessages(targetChatId: number, limit = 12) {
        assertOpen();
        const tid = Number(targetChatId);
        if (opts.qqAssignmentId && tid !== chatId) throw new Error('qq_assignment_context_mismatch');
        if (!Number.isSafeInteger(tid) || tid === 0) return '(invalid chatId)';
        if (isCrossContextPrivate({ sourceChatId: tid }, chatId)) return '(private context unavailable)';
        const n = Math.min(Math.max(Number(limit) || 12, 1), 30);
        try {
          const { getRecent } = await import('../pipeline/context/manager.js');
          const { slimSingleMessage } = await import('../pipeline/context/slim.js');
          const { getBotUid } = await import('../bot/bot.js');
          const msgs = await getRecent(tid, n, opts.messageThreadId);
          if (!msgs.length) return '(那个群最近没有记录)';
          const botUid = getBotUid(chatId) || 0;
          const text = msgs.map((m) => slimSingleMessage(m, botUid)).join('\n');
          noteUnviewed(`chats.recentMessages(${tid})`, text);
          return text;
        } catch (err) {
          logger.debug({ err, chatId: tid }, 'host chats.recentMessages failed');
          return '(读取失败)';
        }
      },
    },
    members: {
      async find(name: string) {
        const q = String(name ?? '').trim().replace(/^@/, '').slice(0, 40);
        if (!q) return [];
        // 1) SQLite 画像：bot 在哪些群见过这个人（免费本地查询）
        const { getDb } = await import('../db/sqlite.js');
        const like = `%${q}%`;
        const rows = getDb()
          .prepare(
            `SELECT chat_id, uid, username, full_name, sender_tag FROM user_profiles
             WHERE username LIKE ? OR full_name LIKE ? OR sender_tag LIKE ? LIMIT 30`,
          )
          .all(like, like, like) as Array<{
          chat_id: number; uid: number; username: string | null; full_name: string | null; sender_tag: string | null;
        }>;
        const byUid = new Map<number, { username: string; name: string; chatIds: number[] }>();
        for (const r of rows) {
          if (!(r.uid > 0)) continue;
          if (isCrossContextPrivate({ sourceChatId: r.chat_id }, chatId)) continue;
          const cur = byUid.get(r.uid) ?? { username: r.username ?? '', name: r.full_name ?? '', chatIds: [] };
          if (!cur.username && r.username) cur.username = r.username;
          if (!cur.name && r.full_name) cur.name = r.full_name;
          if (!cur.chatIds.includes(r.chat_id)) cur.chatIds.push(r.chat_id);
          byUid.set(r.uid, cur);
        }
        const { getRedis } = await import('../db/redis.js');
        const redis = getRedis();
        const resolveTitle = async (cid: number): Promise<string> => {
          try {
            const cached = await redis.get(`xxb:chat_title:${cid}`);
            if (cached) return cached;
            const { getBot } = await import('../bot/bot.js');
            const chat = (await getBot().api.getChat(cid)) as { title?: string };
            const t = typeof chat.title === 'string' ? chat.title : '';
            if (t) await redis.set(`xxb:chat_title:${cid}`, t, 'EX', 21600);
            return t;
          } catch {
            return '';
          }
        };
        const out: Array<{
          uid: number; username: string; name: string;
          groups: Array<{ chatId: number; title: string }>; dmAvailable: boolean;
        }> = [];
        for (const [uid, info] of [...byUid.entries()].slice(0, 3)) {
          // 2) 逐群确认当前成员身份（cap 6），顺带解析标题
          const { getBot } = await import('../bot/bot.js');
          const groups: Array<{ chatId: number; title: string }> = [];
          for (const cid of info.chatIds.slice(0, 6)) {
            try {
              const m = (await getBot().api.getChatMember(cid, uid)) as { status?: string };
              if (m.status === 'left' || m.status === 'kicked') continue;
              groups.push({ chatId: cid, title: await resolveTitle(cid) });
            } catch {
              continue; // 退群/不可达
            }
          }
          // 3) DM 可达性（对方和 bot 有过私聊才发得起 DM）
          let dmAvailable = false;
          try {
            await getBot().api.getChat(uid);
            dmAvailable = true;
          } catch {
            /* no DM history */
          }
          out.push({ uid, username: info.username, name: info.name, groups, dmAvailable });
        }
        logger.info({ chatId, query: q, candidates: byUid.size, hits: out.length }, 'host members.find');
        if (out.length === 0) {
          return `本地画像里没找到「${q}」——ta 可能没在本喵见过的群里说过话，或名字写法不一样（试试 ta 的 @username 或群友常用叫法）。实在没有就请主人给 ta 的 uid，或把 ta 拉来跟本喵说句话。`;
        }
        noteUnviewed(`members.find(${q.slice(0, 30)})`, out);
        return out;
      },
    },
    art: {
      draw(description: string, drawOpts?: { width?: number; height?: number; caption?: string; autoSend?: boolean }) {
        assertOpen();
        const autoSend = drawOpts?.autoSend !== false;
        if (!autoSend) {
          // 同步路径：调用方自己拿路径去投递（跨群 sendToChat 附件等）。慢，会占满本轮预算。
          return trackInflight(
            (async () => {
              if (artDraws >= 2) return { error: 'art_limit:2_per_task' };
              artDraws++;
              try {
                const { drawArtwork } = await import('../agent/artist.js');
                const r = await drawArtwork(String(description ?? ''), drawOpts ?? {});
                if ('error' in r) {
                  logger.warn({ chatId, err: r.error }, 'host art.draw failed');
                  return r;
                }
                logger.info({ chatId, png: r.pngPath, w: r.width, h: r.height }, 'host art.draw done (sync)');
                return r;
              } catch (err) {
                return { error: `art_failed:${err instanceof Error ? err.message : String(err)}` };
              }
            })(),
          );
        }
        // 异步自动送达（默认）：画+发不绑单轮超时预算——轮死了画照样能送达
        // （inflight 任务会被 close 前的 flushBookkeeping 等到，typing 心跳覆盖全程）。
        if (artDraws >= 2) return Promise.resolve({ error: 'art_limit:2_per_task' });
        artDraws++;
        const caption = String(drawOpts?.caption ?? '').slice(0, 200);
        const job = (async () => {
          // 「正在发送照片」标识续命到送达（任务级 typing 心跳在 close 后就停了，
          // 而本 job 可能比任务活得久）。
          const keepalive = setInterval(() => {
            void sendChatAction(chatId, 'upload_photo', opts.messageThreadId);
          }, 4000);
          try {
            void sendChatAction(chatId, 'upload_photo', opts.messageThreadId);
            const { drawArtwork } = await import('../agent/artist.js');
            const r = await drawArtwork(String(description ?? ''), {
              width: drawOpts?.width,
              height: drawOpts?.height,
            });
            if ('error' in r) {
              logger.warn({ chatId, err: r.error }, 'host art.draw(async) failed');
              // 办不到要老实收场（翻车说明也走完整发送链，让上下文知道 bot 说过）。
              const { sendMessage: tgSendMessage } = await import('../bot/sender/telegram.js');
              await guardWaitDelivery(() => tgSendMessage(
                chatId,
                '呜……画摊子翻车了，这张图没画成。换个说法再让我试一次？',
                opts.defaultReplyTo,
                opts.messageThreadId,
                { beforeSend: assertOpen },
              )).catch(() => 0);
              return;
            }
            const { resolveInsideSandbox } = await import('../sandbox/paths.js');
            const { sendPhoto: tgSendPhoto } = await import('../bot/sender/telegram.js');
            const target = resolveInsideSandbox(r.pngPath);
            const { messageId } = await guardWaitDelivery(() => tgSendPhoto(chatId, target, { beforeSend: assertOpen,
              caption: caption || undefined,
              replyToId: opts.defaultReplyTo,
              messageThreadId: opts.messageThreadId,
            }));
            if (messageId > 0) {
              fileSent++;
              try {
                const { addAssistant } = await import('../pipeline/context/manager.js');
                await addAssistant(
                  chatId,
                  { textContent: `[photo] ${r.pngPath}${caption ? `: ${caption.slice(0, 80)}` : ''}`, messageId },
                  opts.messageThreadId,
                );
              } catch { /* non-critical */ }
              const answeredIds = new Set<number>();
              if (opts.defaultReplyTo && opts.defaultReplyTo > 0) answeredIds.add(opts.defaultReplyTo);
              for (const mid of opts.relatedQuoteIds ?? []) {
                if (mid > 0) answeredIds.add(mid);
              }
              await Promise.all(
                [...answeredIds].map((mid) => markMessageAnswered(chatId, mid).catch(() => undefined)),
              );
            }
            logger.info({ chatId, png: r.pngPath, messageId }, 'host art.draw(async) delivered');
          } catch (err) {
            logger.warn({ err, chatId }, 'host art.draw(async) job failed');
          } finally {
            clearInterval(keepalive);
          }
        })();
        trackInflight(job);
        return Promise.resolve({
          started: true as const,
          note: '画摊子开工了——画好会自动把照片发到这个会话（带你的 caption）。你先 sendText 一句「在画了」之类的话，别干等结果，也别重复调用。',
        });
      },
    },
    goals: {
      async add(topic: string, targetChatId?: number, checkInMinutes?: number) {
        assertOpen();
        if (opts.waitRecovery) await requireTaskWaitRecovery({ chatId, ...opts });
        if (!env().PROMISE_LOOP_ENABLED) return { goalId: null, reason: 'promise_loop_disabled' };
        const t = String(topic ?? '').trim().slice(0, 100);
        if (!t) return { goalId: null, reason: 'empty_topic' };
        const cid = Number(targetChatId);
        // The guest can schedule follow-up only in its bound conversation; a
        // master-DM task is not authorization to publish its contents elsewhere.
        if (targetChatId !== undefined && (!Number.isSafeInteger(cid) || cid !== chatId)) {
          return { goalId: null, reason: 'goal_target_chat_mismatch' };
        }
        const goalChatId = chatId;
        const minutes = Number(checkInMinutes);
        const intervalSec = Math.min(Math.max(Number.isFinite(minutes) && minutes > 0 ? minutes : 15, 5), 1440) * 60;
        const { createGoal } = await import('../agent/goals.js');
        if (opts.waitRecovery) await requireTaskWaitRecovery({ chatId, ...opts });
        const id = createGoal({
          topic: t,
          origin: `promise:${opts.taskId ?? 'chat'}`.slice(0, 64),
          chatId: goalChatId,
          checkIntervalSec: intervalSec,
        }, env().GOAL_MAX_ACTIVE);
        if (id) {
          goalAdded = true;
          logger.info({ chatId, goalChatId, goalId: id, topic: t }, 'host goals.add (promise)');
        }
        return { goalId: id, reason: id ? 'created' : 'dup_or_full' };
      },
    },
    allowlist: {
      async apply(target: string, note?: string) {
        assertOpen();
        if (!env().ALLOWLIST_BOT_FLOW_ENABLED) throw new Error('allowlist_bot_flow_disabled');
        // 申请只能私聊发起：DM 的 chatId 就是申请人 uid，天然实名可追溯。
        if (!(chatId > 0)) {
          throw new Error('allowlist_apply_dm_only: 请对方私聊我，把群 ID 或 @username 发过来申请');
        }
        const { botFlow, deps } = await buildAllowlistDeps();
        let applicantUsername: string | undefined;
        let applicantFirstName: string | undefined;
        try {
          const u = (await deps.bot.api.getChat(chatId)) as {
            username?: string;
            first_name?: string;
          };
          applicantUsername = u.username;
          applicantFirstName = u.first_name;
        } catch {
          /* best-effort */
        }
        const outcome = await botFlow.applyViaBot(deps, {
          applicantUid: chatId,
          applicantUsername,
          applicantFirstName,
          target: String(target ?? ''),
          note: note === undefined || note === null ? undefined : String(note),
        });
        logger.info({ chatId, target: String(target ?? ''), outcome: outcome.kind }, 'host allowlist.apply');
        return outcome;
      },
      async approve(target: string) {
        assertOpen();
        if (!env().ALLOWLIST_BOT_FLOW_ENABLED) throw new Error('allowlist_bot_flow_disabled');
        if (chatId !== env().MASTER_UID) throw new Error('allowlist_master_only');
        const { botFlow, deps } = await buildAllowlistDeps();
        const outcome = await botFlow.masterApprove(deps, String(target ?? ''));
        logger.info({ chatId, target: String(target ?? ''), outcome: outcome.kind }, 'host allowlist.approve');
        return outcome;
      },
      async reject(target: string, reason?: string) {
        assertOpen();
        if (!env().ALLOWLIST_BOT_FLOW_ENABLED) throw new Error('allowlist_bot_flow_disabled');
        if (chatId !== env().MASTER_UID) throw new Error('allowlist_master_only');
        const { botFlow, deps } = await buildAllowlistDeps();
        const outcome = await botFlow.masterReject(
          deps,
          String(target ?? ''),
          reason === undefined || reason === null ? undefined : String(reason),
        );
        logger.info({ chatId, target: String(target ?? ''), outcome: outcome.kind }, 'host allowlist.reject');
        return outcome;
      },
      async list() {
        assertOpen();
        if (!env().ALLOWLIST_BOT_FLOW_ENABLED) throw new Error('allowlist_bot_flow_disabled');
        if (chatId !== env().MASTER_UID) throw new Error('allowlist_master_only');
        const { botFlow, deps } = await buildAllowlistDeps();
        const out = await botFlow.listForMaster(deps);
        noteUnviewed('allowlist.list', out);
        return out;
      },
    },
    memory: {
      async search(query: string) {
        try {
          // The host-bound private peer grants this read, not opts.targetUserId
          // or a model-provided platform/chat label. Ordinary chats stay local.
          const owner = resolveOwnerDmReadContext(chatId);
          const searchQuery = String(query).slice(0, 200);
          let hits: Array<ScoredMessage | OwnerMemoryHit>;
          if (owner) {
            // Linked recall supplements local history, including legacy local
            // bot replies. Failure of either optional path cannot hide the other.
            const [local, linked] = await Promise.allSettled([
              searchMemory(chatId, searchQuery, 5, 1500),
              searchOwnerMemory(chatId, searchQuery, 5, 1500),
            ]);
            if (local.status === 'rejected' && linked.status === 'rejected') throw local.reason;
            const localHits = local.status === 'fulfilled' ? local.value : [];
            const linkedHits = linked.status === 'fulfilled' ? linked.value : [];
            hits = [];
            const seen = new Set<string>();
            for (let i = 0; i < Math.max(localHits.length, linkedHits.length) && hits.length < 5; i++) {
              for (const hit of [localHits[i], linkedHits[i]]) {
                if (!hit || hits.length >= 5) continue;
                const identity = JSON.stringify([hit.sourcePlatform ?? null, hit.sourceAccountId ?? null, hit.sourceChatId ?? chatId, hit.messageId]);
                if (seen.has(identity)) continue;
                seen.add(identity);
                hits.push(hit);
              }
            }
          } else {
            hits = await searchMemory(chatId, searchQuery, 5, 1500);
          }
          if (!hits.length) return '(no hits)';
          const text = hits
            .map((h, i) => `${i + 1}. ${'ownerRecall' in h ? `[${h.ownerRecall.label}; 会话 ${h.ownerRecall.sourceChatId}] ` : ''}${String(h.textContent ?? '').slice(0, 200)}`)
            .join('\n');
          noteUnviewed(`memory.search(${String(query).slice(0, 30)})`, text);
          return text;
        } catch (err) {
          logger.debug({ err }, 'host memory.search failed');
          return '(memory unavailable)';
        }
      },
      async recallPerson(uid: number, query: string) {
        const id = Number(uid);
        if (!Number.isSafeInteger(id) || id <= 0) return '(invalid or foreign uid)';
        const owner = resolveOwnerDmReadContext(chatId);
        // Only the two configured identities of this same owner can use linked
        // recallPerson. An arbitrary uid does not widen a private read scope.
        if (owner?.principals.some(principal => principal.uid === id)) {
          try {
            const hits = await searchOwnerMemory(chatId, String(query || '最近').slice(0, 200), 5, 2000);
            const text = hits.length ? 'memories:\n' + hits.map((hit, i) =>
              `${i + 1}. [${hit.ownerRecall.label}; 会话 ${hit.ownerRecall.sourceChatId}] ${String(hit.textContent ?? '').slice(0, 180)}`).join('\n') : '(no person recall)';
            noteUnviewed(`memory.recallPerson(${id})`, text);
            return text;
          } catch {
            return '(memory unavailable)';
          }
        }
        if (!samePlatformAccount(id, chatId)) return '(invalid or foreign uid)';
        const bits: string[] = [];
        try {
          const ident = env().PERSON_IDENTITY_ENABLED ? getPersonIdentity(id) : null;
          // Use the same source policy as memory/profile injection. Disabling the
          // visibility flag never grants permission to disclose a private source.
          if (ident?.impression && !isCrossContextPrivate({ sourceChatId: ident.primary_chat_id }, chatId)) {
            bits.push(`impression: ${ident.impression.slice(0, 400)}`);
          }
          const inj = buildCrossGroupInjection(id, chatId);
          if (inj) bits.push(inj);
        } catch { /* optional */ }
        // 跨上下文召回的 fail-closed 守卫已收口进 searchMemoryByUser 本身(双 flag),
        // 这里再显式判一次只为给模型一个明确信号 —— 否则它拿到空结果会反复重试。
        const e = env();
        if (!e.MEMORY_CROSS_CONTEXT_ENABLED || !e.MEMORY_VISIBILITY_ENABLED) {
          return bits.join('\n') || '(cross-context recall disabled)';
        }
        try {
          const hits = await searchMemoryByUser(id, String(query || '最近').slice(0, 200), chatId, 5, 2000);
          if (hits.length) {
            bits.push(
              'memories:\n' +
                hits.map((h, i) => `${i + 1}. ${String(h.textContent ?? '').slice(0, 180)}`).join('\n'),
            );
          }
        } catch (err) {
          logger.debug({ err }, 'host memory.recallPerson failed');
        }
        const joined = bits.join('\n') || '(no person recall)';
        noteUnviewed(`memory.recallPerson(${id})`, joined);
        return joined;
      },
      async recentContext(limit = 20) {
        try {
          const { getRecent } = await import('../pipeline/context/manager.js');
          const { slimSingleMessage } = await import('../pipeline/context/slim.js');
          const { getBotUid } = await import('../bot/bot.js');
          const msgs = await getRecent(chatId, limit, opts.messageThreadId);
          if (!msgs.length) return '(empty)';
          const botUid = getBotUid(chatId) || 0;
          const masterUid = env().MASTER_UID;
          const lines = msgs.map((m) => {
            const base = slimSingleMessage(m, botUid);
            if (m.role !== 'assistant' && m.uid > 0) {
              const tags: string[] = [`uid:${m.uid}`];
              if (masterUid && m.uid === masterUid) tags.push('主人');
              return `${base}  ⟨${tags.join(' ')}⟩`;
            }
            return base;
          });
          const joined = lines.join('\n');
          noteUnviewed('memory.recentContext', joined);
          return joined;
        } catch {
          return '(context unavailable)';
        }
      },
      async searchDigests(query: string) {
        const q = String(query ?? '').trim().slice(0, 80);
        if (!q) return '(empty query)';
        try {
          if (!env().DIGEST_PERSIST_ENABLED) return '(digest persist disabled)';
          const { searchDigests } = await import('../meta/session-digest.js');
          const hits = searchDigests(q, 5, { sourceChatId: chatId });
          if (!hits.length) return '(没有找到相关记录)';
          const text = hits.map((h) => `- ${h.text.slice(0, 160)}`).join('\n');
          noteUnviewed(`memory.searchDigests(${q.slice(0, 30)})`, text);
          return text;
        } catch (err) {
          logger.debug({ err, chatId }, 'host memory.searchDigests failed');
          return '(检索失败)';
        }
      },
    },
    stickers: {
      // round 77：返回**可诊断的失败**，不再是裸 null。
      //
      // 实测 09-22/23：53 次 `host sendSticker rejected bad fileId`，
      // fileId 全是空串。链条是：prompt 说"先 stickers.pick(mood) 拿贴纸
      // 再 telegram.sendSticker"，而 pick 失口返回 null，模型把 null
      // 当 fileId 传下去 → `String(null ?? '') === ''` → 被守卫拦下。
      //
      // 守卫工作正常（没崩），但**贴纸没发出去**——它的情绪出口少了一次，
      // 而日志里只有一条 warn 说"fileId 不对"，没人知道根因是 pick 空了。
      // 这跟 round 75 是同一个病：失败长得不像失败。
      //
      // 现在：返回一句人话原因（模型会在 [observation] 里看到，
      // 然后自己决定换个 mood 或放弃贴纸），并打 warn 计数。
      async pick(mood = 'happy') {
        try {
          const m = String(mood ?? '').trim().slice(0, 40);
          if (!m) {
            logger.warn({ chatId }, 'host stickers.pick: empty mood');
            return '没有贴纸：mood 是空的。换个情绪词再试，或者这条就不发贴纸。';
          }
          const cands = getReadyStickersByIntent(m);
          if (!cands.length) {
            logger.warn({ chatId, mood: m }, 'host stickers.pick: no candidate for mood');
            incrCounter('sticker_pick_empty_total', { chat: chatId });
            return `没有贴纸：${m} 这个情绪的库存是空的。换个 mood（playful/cute/sleepy/teasing/shy 都有），或者这条纯文字。`;
          }
          countTool('stickers.pick');
          return cands[0]!.fileId;
        } catch (err) {
          logger.warn({ err, chatId, mood: String(mood).slice(0, 40) }, 'host stickers.pick failed');
          return '贴纸查找失败（库读不到）。这条就纯文字发，别卡在这里。';
        }
      },
    },
    web: {
      async search(query: string) {
        assertOpen();
        if (!env().CODEACT_WEB_SEARCH_ENABLED) return '(web search disabled)';
        assertPublicSearchQuery(String(query ?? ''));
        const q = String(query ?? '').trim().slice(0, 200);
        if (!q) throw new Error('empty query');
        try {
          const { executeSearch } = await import('../pipeline/tools/search.js');
          const raw = await executeSearch(q);
          const out = String(raw ?? '').trim().slice(0, 3500);
          logger.info({ chatId, queryChars: q.length, chars: out.length }, 'host web.search');
          countTool('web.search');
          noteUnviewed(`web.search(${q.slice(0, 40)})`, out || '(no results)');
          return out || '(no results)';
        } catch (err) {
          logger.warn({ err, chatId, queryChars: q.length }, 'host web.search failed');
          incrCounter('host_tool_calls_total', { tool: 'web.search', outcome: 'error' });
          return `搜索失败: ${err instanceof Error ? err.message : String(err)}`;
        }
      },
      async fetchToFile(url: string, path: string) {
        assertOpen();
        if (!env().CODEACT_WEB_FETCH_TO_FILE_ENABLED) return { ok: false, reason: 'web.fetchToFile disabled' };
        if (!env().SANDBOX_ENABLED) return { ok: false, reason: 'sandbox disabled' };
        const u = String(url ?? '').trim().slice(0, 500);
        const p = String(path ?? '').trim().slice(0, 200);
        try {
          const { fetchToSandboxFile } = await import('../sandbox/fetch-to-file.js');
          const r = await fetchToSandboxFile(u, p);
          logger.info({ chatId, host: (() => { try { return new URL(u).hostname; } catch { return '?'; } })(), ok: r.ok, bytes: r.bytes, reason: r.reason }, 'host web.fetchToFile');
          countTool('web.fetchToFile');
          if (!r.ok) incrCounter('host_tool_calls_total', { tool: 'web.fetchToFile', outcome: 'error' });
          noteUnviewed(`web.fetchToFile(${u.slice(0, 40)})`, r.ok ? `${r.path} ${r.bytes}B` : r.reason ?? 'failed');
          return r;
        } catch (err) {
          logger.warn({ err, chatId }, 'host web.fetchToFile failed');
          incrCounter('host_tool_calls_total', { tool: 'web.fetchToFile', outcome: 'error' });
          return { ok: false, reason: `fetchToFile failed: ${err instanceof Error ? err.message.slice(0, 100) : 'unknown'}` };
        }
      },
      async feed() {
        assertOpen();
        // 本地 RSS 谈资库（xxb:rss:fuel:* 全群聚合）：bot 分享过的新闻的出处就在这。
        try {
          const { getRedis } = await import('../db/redis.js');
          const redis = getRedis();
          const keys = await redis.keys('xxb:rss:fuel:*');
          const items: string[] = [];
          for (const k of keys.slice(0, 5)) {
            const raws = await redis.lrange(k, 0, 9);
            for (const raw of raws) {
              try {
                const it = JSON.parse(raw) as { title?: string; link?: string; source?: string };
                if (it.title) {
                  items.push(`[${it.source ?? '?'}] ${it.title}${it.link ? ` ${it.link}` : ''}`.slice(0, 200));
                }
              } catch { /* skip malformed */ }
            }
          }
          const out = items.slice(0, 12).join('\n');
          const text = out || '(谈资库是空的)';
          noteUnviewed('web.feed', text);
          return text;
        } catch (err) {
          logger.debug({ err, chatId }, 'host web.feed failed');
          return '(谈资库读取失败)';
        }
      },
    },
    pixiv: {
      async search(query: string, limit?: number) {
        assertOpen();
        if (!env().CODEACT_PIXIV_ENABLED) return '(pixiv disabled)';
        assertPublicSearchQuery(String(query ?? ''));
        const q = String(query ?? '').trim().slice(0, 100);
        if (!q) return '(empty query)';
        try {
          const { searchPixiv } = await import('../pipeline/tools/pixiv.js');
          const rows = await searchPixiv(q, { limit });
          const out = rows.length
            ? rows
                .map(
                  (w, i) =>
                    `${i + 1}. ${w.title} — ${w.userName || 'unknown'}\n` +
                    `   ${w.pageUrl}\n` +
                    `   tags: ${w.tags.slice(0, 8).join(', ') || '(none)'}\n` +
                    `   thumb: ${w.thumbUrl}`,
                )
                .join('\n')
            : '(no public all-ages results)';
          noteUnviewed(`pixiv.search(${q.slice(0, 40)})`, out);
          return out;
        } catch (err) {
          logger.warn({ err, chatId, queryChars: q.length }, 'host pixiv.search failed');
          return `Pixiv 搜索失败: ${err instanceof Error ? err.message : String(err)}`;
        }
      },
      async download(target: string) {
        assertOpen();
        if (!env().CODEACT_PIXIV_ENABLED) throw new Error('pixiv_disabled');
        const raw = String(target ?? '').trim().slice(0, 500);
        if (!raw) throw new Error('pixiv_empty_target');
        try {
          const { downloadPixivImage } = await import('../pipeline/tools/pixiv.js');
          const out = await downloadPixivImage(raw);
          logger.info({ chatId, id: out.id, bytes: out.bytes }, 'host pixiv.download');
          noteUnviewed(`pixiv.download(${raw.slice(0, 60)})`, out);
          return out;
        } catch (err) {
          logger.warn({ err, chatId, target: raw.slice(0, 120) }, 'host pixiv.download failed');
          throw err;
        }
      },
    },
    linuxsb: {
      async latest(sort?: string, limit?: number) {
        assertOpen();
        if (!env().CODEACT_LINUXSB_ENABLED) return '(linux.sb disabled)';
        try {
          const { fetchLinuxSbLatest } = await import('../pipeline/tools/linuxsb.js');
          const rows = await fetchLinuxSbLatest({ sort, limit });
          const out = rows.length
            ? rows
                .map(
                  (r, i) =>
                    `${i + 1}. ${r.pinned ? '[置顶] ' : ''}${r.title}\n` +
                    `   ${r.url}\n` +
                    `   ${r.author || '?'} · ${r.forum || '?'} · ${r.time || '?'}`,
                )
                .join('\n')
            : '(no topics)';
          noteUnviewed(`linuxsb.latest(${String(sort ?? 'comment').slice(0, 20)})`, out);
          return out;
        } catch (err) {
          logger.warn({ err, chatId, sort }, 'host linuxsb.latest failed');
          return `linux.sb 最新列表获取失败: ${err instanceof Error ? err.message : String(err)}`;
        }
      },
      async topic(target: string, limit?: number) {
        assertOpen();
        if (!env().CODEACT_LINUXSB_ENABLED) return '(linux.sb disabled)';
        const raw = String(target ?? '').trim().slice(0, 500);
        if (!raw) return '(empty topic)';
        try {
          const { fetchLinuxSbTopic } = await import('../pipeline/tools/linuxsb.js');
          const t = await fetchLinuxSbTopic(raw, { limit });
          const body = t.posts
            .map((p) => `#${p.id} ${p.author || '?'} ${p.time ? `(${p.time})` : ''}\n${p.text}`)
            .join('\n\n');
          const out = `${t.title}\n${t.url}\n板块: ${t.forum || '?'}\n\n${body || '(no posts parsed)'}`;
          noteUnviewed(`linuxsb.topic(${raw.slice(0, 40)})`, out);
          return out.slice(0, 5000);
        } catch (err) {
          logger.warn({ err, chatId, target: raw.slice(0, 120) }, 'host linuxsb.topic failed');
          return `linux.sb 帖子获取失败: ${err instanceof Error ? err.message : String(err)}`;
        }
      },
      async search(query: string, limit?: number) {
        assertOpen();
        if (!env().CODEACT_LINUXSB_ENABLED) return '(linux.sb disabled)';
        const q = String(query ?? '').trim().slice(0, 100);
        if (!q) return '(empty query)';
        try {
          const { searchLinuxSb } = await import('../pipeline/tools/linuxsb.js');
          const rows = await searchLinuxSb(q, { limit });
          const out = rows.length
            ? rows.map((r, i) => `${i + 1}. ${r.title}\n   ${r.url}\n   ${r.author || '?'} · ${r.forum || '?'} · ${r.time || '?'}`).join('\n')
            : '(公开列表里没匹配到；站内搜索需要登录，第一版没接 cookie)';
          noteUnviewed(`linuxsb.search(${q.slice(0, 40)})`, out);
          return out;
        } catch (err) {
          logger.warn({ err, chatId, q: q.slice(0, 80) }, 'host linuxsb.search failed');
          return `linux.sb 搜索失败: ${err instanceof Error ? err.message : String(err)}`;
        }
      },
    },
    meta: {
      async request(args: { action: string; detail?: string }) {
        assertOpen();
        if (opts.waitRecovery) await requireTaskWaitRecovery({ chatId, ...opts });
        if (metaRequested) {
          return { queued: false, action: String(args?.action ?? '').slice(0, 64) || 'dup' };
        }
        const action = String(args?.action ?? '')
          .trim()
          .toLowerCase()
          .replace(/[^a-z0-9._:-]/g, '')
          .slice(0, 64);
        if (!action) throw new Error('meta.request action required');
        // 2026-08-19 事故：模型编造 list_chats action 拿到 {queued:true} 正反馈，
        // 以为"系统会处理"→ 告诉用户"都试了"。未知 action 必须硬报错并指路正确工具，
        // 否则幻觉被正向强化。有效 action 只有 journal.*（系统硬处理）。
        const VALID = new Set(['journal.write', 'journal.trywrite', 'journal.recent']);
        if (!VALID.has(action)) {
          throw new Error(
            `unknown_action:${action} — meta.request 只支持 ${[...VALID].join('/')}。` +
              `找群用 chats.find(群名片段)。QQ 主人跨群指派用 chats.previewAssignment 预览，再由主人亲自发出返回的自然语言确认句；预览不发送。工具未开放不代表目标群禁言，也不表示必须在群里 @。`,
          );
        }
        const detail = String(args?.detail ?? '').trim().slice(0, 500);
        const { getAttentionAccumulator } = await import('../meta/attention.js');
        const accepted = await getAttentionAccumulator().ingestAsync({
          chatId,
          messageThreadId: opts.messageThreadId,
          waitRecovery: opts.waitRecovery,
          layer: 'L0',
          pressure: 95,
          reason: `subagent_request:${action}`,
          messageId: opts.defaultReplyTo,
          textPreview: detail || action,
          payload: {
            action,
            detail,
            source: 'subagent',
            taskId: opts.taskId ?? null,
          },
        }, opts.waitRecovery ? { beforePersist: () => isTaskWaitRecoveryCurrent({ chatId, ...opts }) } : undefined);
        if (opts.waitRecovery && !accepted) return { queued: false, action };
        metaRequested = true;
        logger.info({ chatId, action, taskId: opts.taskId }, 'host meta.request');
        return { queued: true, action };
      },
    },
    runtime: {
      readPublicationEvidence(request) {
        assertOpen(); if (!opts.backgroundRun) throw new Error('background_mode_required');
        return readBackgroundEvidence(opts.backgroundRun,request);
      },
      proposePublication(text, handles) {
        assertOpen(); if (!opts.backgroundRun) throw new Error('background_mode_required');
        return proposeBackgroundPublication(opts.backgroundRun,text,handles);
      },
      setAcceptance(checks) { audit.propose(checks); },
      verifyAcceptance() { return audit.verify(); },
      endTask(summary: string) {
        if (deliveryUnknown) throw new Error('delivery_unknown_task_closed');
        logger.info({ chatId, taskId: opts.taskId, summary: String(summary ?? '').slice(0, 160), deliveryKind: lastDeliveryKind ?? null }, 'task finalization requested');
        if (ended) return;
        if (!String(summary).startsWith('failed')) audit.assertCanEnd();
        ended = true;
        // 承诺闭环③ 兜底：说了「等下/我去…」但没立 goal 也没跨群送达 → 自动补 goal。
        // Join this bounded check before executor terminal settlement. A valid
        // promise may be recorded while its input is still current; stale or
        // cancelled input cannot schedule a fresh goal after the task closes.
        if (!String(summary).startsWith('failed') && summary !== 'user_stopped') {
          pendingBookkeeping.push(promiseBackstop());
        }
        opts.onEnd(String(summary ?? '').slice(0, 1000));
      },
      didSendText() {
        return textSent > 0;
      },
      didProduceFinal() {
        return !deliveryUnknown && (finalSent || ended);
      },
      hasUnknownDelivery() { return deliveryUnknown; },
      didSendIntermediate() {
        return intermediateSent;
      },
      lastDeliveryKind() {
        return lastDeliveryKind;
      },
      waitForUser(reason?: string) {
        if (opts.waitRecovery) throw new Error('wait_recovery_cannot_suspend');
        if (deliveryUnknown) throw new Error('delivery_unknown_task_closed');
        waitingForUser = true;
        waitingReason = String(reason ?? '').slice(0, 240);
        lastDeliveryKind = 'clarification';
        if (opts.taskId) {
          emitTaskRuntimeEvent({
            kind: 'task_waiting_user',
            taskId: opts.taskId,
            chatId,
            cognitiveAnchorEventId: opts.cognitiveAnchorEventId,
          });
        }
      },
      isWaitingForUser() {
        return waitingForUser;
      },
      waitingReason() {
        return waitingReason || undefined;
      },
      predict(text: string, predictedSentiment?: number) {
        const t = String(text ?? '').trim().slice(0, 400);
        if (!t) return;
        const s = predictedSentiment ?? 0.5;
        pendingPrediction = { text: t, sentiment: Math.min(1, Math.max(0, s)) };
      },
      /** 有产出（文字或文件都算）——长任务续跑判断用。 */
      didProduce() {
        return textSent > 0 || fileSent > 0;
      },
      async flushBookkeeping() {
        // Drain until idle — fire-and-forget sends may still be registering.
        // A stuck bookkeeping promise must not hold the only CodeAct worker forever.
        const deadline = Date.now() + BOOKKEEPING_FLUSH_TIMEOUT_MS;
        for (let i = 0; i < 8; i++) {
          const ops = [...inflightOps];
          const books = pendingBookkeeping.splice(0, pendingBookkeeping.length);
          if (!ops.length && !books.length) return;
          const remaining = deadline - Date.now();
          if (remaining <= 0) break;
          let timer: ReturnType<typeof setTimeout> | undefined;
          try {
            await Promise.race([
              Promise.allSettled([...ops, ...books]),
              new Promise<void>(resolve => { timer = setTimeout(resolve, remaining); }),
            ]);
          } finally {
            if (timer) clearTimeout(timer);
          }
        }
        if (inflightOps.size || pendingBookkeeping.length) {
          logger.warn({ chatId, taskId: opts.taskId, pendingOps: inflightOps.size, pendingBooks: pendingBookkeeping.length },
            'Bookkeeping flush timed out; releasing CodeAct worker');
          inflightOps.clear();
          pendingBookkeeping.length = 0;
        }
      },
      async setScratch(text: string) {
        try {
          const { setScratch } = await import('../tracking/scratchpad.js');
          await setScratch(chatId, text);
        } catch (err) {
          logger.debug({ err, chatId }, 'host setScratch failed');
        }
      },
      async rememberThread(note: string, kind?: 'promised' | 'waiting') {
        try {
          const { rememberThread } = await import('../tracking/open-threads.js');
          rememberThread({
            chatId,
            uid: opts.targetUserId ?? 0,
            note,
            kind: kind === 'waiting' ? 'waiting' : 'promised',
          });
        } catch (err) {
          logger.debug({ err, chatId }, 'host rememberThread failed');
        }
      },
      scheduleSelfWake(about: string, delaySec?: number) {
        const note = String(about ?? '').trim();
        if (!note) return;
        try {
          void (async () => {
            const { scheduleSelfWake } = await import('../agent/cognitive-clock.js');
            const r = scheduleSelfWake({
              scope: { visibility: 'chat', chatId },
              about: note,
              ...(Number.isFinite(delaySec) ? { delaySec: Number(delaySec) } : {}),
              // 归因到本任务的消息，便于回溯"我那时候为什么想这事"
              ...(opts.defaultReplyTo ? { causeEventId: undefined } : {}),
            });
            if (r) {
              logger.info(
                { chatId, about: note.slice(0, 40), wakeInSec: r.wakeAt - Math.floor(Date.now() / 1000) },
                'self wake scheduled',
              );
            }
          })();
        } catch (err) {
          logger.debug({ err, chatId }, 'host scheduleSelfWake failed (non-critical)');
        }
      },
      async clearScratch(prefix?: string) {
        try {
          const { clearScratch } = await import('../tracking/scratchpad.js');
          await clearScratch(chatId, prefix);
        } catch (err) {
          logger.debug({ err, chatId }, 'host clearScratch failed');
        }
      },
      drainUnviewedResults() {
        return unviewedResults.splice(0, unviewedResults.length);
      },
      setPlan(steps: string[]) {
        const clean = (Array.isArray(steps) ? steps : [])
          .map((s) => String(s ?? '').trim().slice(0, 80))
          .filter(Boolean)
          .slice(0, 8);
        if (!clean.length) return;
        currentPlan = clean;
        planDirty = true;
        logger.info({ chatId, steps: clean.length }, 'host runtime.setPlan');
      },
      getPlan() {
        return currentPlan ? { steps: currentPlan, dirty: planDirty } : null;
      },
      markPlanRead() {
        planDirty = false;
      },
    },
    computer: buildComputerApi(noteUnviewed),
    self: {
      async editPrompt(relativePath: string, newContent: string, motive: string) {
        const { selfEditPrompt } = await import('../agent/self-improve.js');
        const gated = (() => {
          try {
            return env().SELF_EDIT_GUARDRAILS_ENABLED === true;
          } catch {
            return false;
          }
        })();
        const r = selfEditPrompt(String(relativePath), String(newContent), String(motive ?? ''), {
          skipCooldownForTest: !gated,
        });
        // Self-edits never self-certify: annotate the stored motive with the task
        // assessment (unverified unless host evidence proves otherwise).
        // P3-2: explicit rowid from selfEditPrompt — never last_insert_rowid(),
        // which could hit an unrelated row if the motive INSERT failed.
        if (r.ok && r.motiveRowid != null) {
          try {
            const { getDb } = await import('../db/sqlite.js');
            getDb().prepare(`UPDATE self_model_notes SET note = note || ? WHERE rowid = ?`)
              .run(` [task assessment at edit: ${audit.snapshot().totalCalls} calls observed]`, r.motiveRowid);
          } catch { /* motive annotation is best-effort */ }
        }
        return r;
      },
      async readPrompt(relativePath: string) {
        const { selfReadPrompt } = await import('../agent/self-improve.js');
        return selfReadPrompt(String(relativePath));
      },
      async listPrompts() {
        const { selfListPrompts } = await import('../agent/self-improve.js');
        return selfListPrompts();
      },
    },
  };
  if (isPlatformInternalId(chatId) && env().ONEBOT_MEDIA_ENABLED) {
    const attachments = createQQAttachmentApi({ chatId, replyToId: opts.defaultReplyTo,
      assertOpen, guard: sendWithDeliveryGuard, maxSends: Math.min(maxFileSends, 4),
      delivered: async (messageId, description) => {
        fileSent++;
        persistBotDeliveryEvent({ chatId, messageId, taskId: opts.taskId, kind: 'attachment',
          replyToMessageId: opts.defaultReplyTo, cognitiveAnchorEventId: opts.cognitiveAnchorEventId });
        const { addAssistant } = await import('../pipeline/context/manager.js');
        await addAssistant(chatId, { textContent: description, messageId }, opts.messageThreadId);
        for (const id of new Set([opts.defaultReplyTo, ...(opts.relatedQuoteIds ?? [])])) {
          if (id && id > 0) await markMessageAnswered(chatId, id);
        }
      },
    });
    for (const [name, fn] of Object.entries(attachments)) {
      Object.defineProperty(api.telegram, name, { configurable: true, enumerable: true,
        value: (...args: unknown[]) => trackInflight(Reflect.apply(fn, attachments, args) as Promise<unknown>) });
    }
    api.telegram.sendSticker = (handle: string) => trackInflight(attachments.sendPhoto(handle));
  }
  if (opts.backgroundRun) {
    // Defense in depth for direct host calls and future guest list mistakes.
    // Internal runtime bookkeeping stays usable by the executor; guest-visible
    // mutators and every other namespace are limited to the same read-only list.
    const allowed = new Set<string>(BACKGROUND_CAPABILITY_METHODS);
    const blockedRuntime = new Set(['waitForUser','predict','setScratch','clearScratch','rememberThread','scheduleSelfWake','setAcceptance']);
    for (const [namespace, object] of Object.entries(api)) {
      for (const name of Object.keys(object)) {
        if ((namespace === 'runtime' ? blockedRuntime.has(name) : !allowed.has(`${namespace}.${name}`))
          && typeof (object as Record<string,unknown>)[name] === 'function') {
          Object.defineProperty(object,name,{configurable:true,enumerable:true,value:() => { throw new Error('background_direct_effect_forbidden'); }});
        }
      }
    }
  }
  if (opts.qqAssignmentId) {
    const allowed = new Set<string>(QQ_ASSIGNMENT_CAPABILITY_METHODS);
    const blockedRuntime = new Set(['waitForUser', 'predict', 'setScratch', 'clearScratch', 'rememberThread',
      'scheduleSelfWake', 'setAcceptance', 'proposePublication', 'readPublicationEvidence']);
    for (const [namespace, object] of Object.entries(api)) {
      for (const name of Object.keys(object)) {
        if ((namespace === 'runtime' ? blockedRuntime.has(name) : !allowed.has(`${namespace}.${name}`))
          && typeof (object as Record<string, unknown>)[name] === 'function') {
          Object.defineProperty(object, name, { configurable: true, enumerable: true,
            value: () => { throw new Error('qq_assignment_capability_forbidden'); } });
        }
      }
    }
  }
  // Runtime stays synchronous. All tool receipts originate from host-returned results.
  for (const key of Object.keys(api) as (keyof HostApi)[]) {
    if (key === 'runtime') continue;
    const namespaces = api as unknown as Record<string, object>;
    namespaces[key] = audit.wrap(key, namespaces[key]!);
  }
  attachExecutionAudit(api, audit);
  // ⚠️ **这里必须 return api 本身，不能包任何 Proxy。**
  //
  // round 126/130 的教训：`attachExecutionAudit(api, audit)` 用 **api 这个对象**
  // 当 WeakMap 的键，而 executor.ts:445 `getExecutionAudit(host)!` 用的是**返回值**。
  // round 126 我加了 `return withToolCounters(api)`（一个 Proxy），
  // WeakMap 里存的是原 api、executor 拿到的是 Proxy——**键对不上**，
  // getExecutionAudit 返回 undefined，`audit.hasContract()` 抛
  // `Cannot read properties of undefined (reading 'hasContract')`。
  //
  // round 130 实测：部署后 8 个 CodeAct task **8 个全崩**，崩溃点全在这一行。
  // round 127 我只回退了递归版，没回退这顶层一版，所以故障一直在。
  //
  // 计数器改用点式（countTool，加在各工具实现里），不横跨 API 表面。
  return api;
}

/**
 * 给 host api 包一层**统一成败计数**。
 *
 * 2026-09-21 round 125 的发现：executor 广告了 79 个工具（剔掉 runtime.* 协议
 * 内部件后是 60 个），而生产日志里只出现过 14 个，其中 3 个是坏的
 * （web.search 237 次全灭、pixiv.search 失败、linuxsb.topic 失败）。
 *
 * 要查出这个事实，我得 grep 一整天的日志人肉比对——因为**没有任何计数器
 * 记着"哪个工具被调过、成没成"**。这是 round 26（心流失败率要三个出口都数）
 * 在工具层的同一次补课：量的东西缺了一个分母。
 *
 * 包在这里而不是每个工具里加一行，是因为 createHostApi 是所有子 api
 * （telegram / memory / chats / web / admin / bots / …）唯一的汇合点。
 * Proxy 对每个方法调用计一次数，不改任何业务逻辑。
 */
/**
 * 工具调用计数。**加在每个工具的实现里，不横跨 API 表面。**
 *
 * round 126/127 的教训：我试过用 Proxy 包住 createHostApi 的返回值，
 * 结果 (a) 只包了顶层而工具在第二层，8 个任务跑完 0 条计数；
 * (b) 改递归又炸了 7 个测试——unviewed-results 机制靠沙盒侧识别
 * "模型调过哪个工具"，我横跨一层包装让那个识别失焦。
 *
 * 所以改成点式：和 noteUnviewed / logger.info 那些既有插入点并排。
 * 难看，但它加在机制旁边。
 */
function countTool(tool: string): void {
  incrCounter('host_tool_calls_total', { tool, outcome: 'ok' });
}
