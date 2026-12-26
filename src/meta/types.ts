// Meta + Subagent shared types (CGM-shaped, nyatbot-hosted)

export type AttentionLayer = 'L0' | 'L1' | 'L1_CALLBACK' | 'L2';
import type { PendingIntentRef } from './pending-intent.js';
import type { MetaDispatchDecision } from './dispatch-decision.js';

/** Host-established WAIT recovery authority; never accepted from guest arguments. */
export type WaitRecoveryFence = {
  generation: string;
  chatId: number;
  threadId: number;
  accountId: string;
  platform: 'telegram' | 'qq';
} & (
  | { authority?: undefined }
  | { authority: 'telegram_source'; expiresAt: number; activationEpoch: number }
);

export interface AttentionItem {
  /** Host-captured participation grant; must survive a later stop/expiry without downgrade. */
  qqAssignmentId?: string;
  id: string;
  chatId: number;
  layer: AttentionLayer;
  /** Higher = more urgent. */
  pressure: number;
  reason: string;
  dispatchDecision?: MetaDispatchDecision;
  messageId?: number;
  userId?: number;
  textPreview?: string;
  createdAt: number;
  payload?: Record<string, unknown>;
  pendingIntent?: PendingIntentRef;
  waitRecovery?: WaitRecoveryFence;
  /** Physical Telegram input bound to this pre-session WAIT handoff. */
  telegramWaitSourceEventId?: string;
  /** Telegram forum topic (supergroup thread) id; absent for non-forum / General topic. */
  messageThreadId?: number;
  /** Durable Telegram event used to anchor workspace/replay reads. */
  cognitiveAnchorEventId?: string;
}

import type { AcceptanceContract, AcceptanceResult } from '../agent/task-evidence.js';
import type { AuditSnapshot } from '../agent/execution-audit.js';

export interface DispatchTask {
  /** Set by a host periodic producer, never inferred from model instructions. */
  executionMode?: 'foreground' | 'background';
  backgroundOrigin?: import('../agent/background-publication.js').BackgroundOrigin;
  publicationOutcome?: { state: string; reason: string; proposalId?: string };
  acceptance?: AcceptanceContract;
  assessment?: AcceptanceResult;
  audit?: AuditSnapshot;
  id: string;
  chatId: number;
  contentDirection: string;
  /** Host-issued QQ target grant; valid only with its durable task binding. */
  qqAssignmentId?: string;
  toneGuidance?: string;
  quoteMessageIds?: number[];
  /**
   * Same-burst sibling messageIds (not the primary quote). Marked answered only
   * after a successful sendText so a failed CodeAct can still re-fire them.
   */
  relatedQuoteIds?: number[];
  /** 要回的那个人（用于分人设 persona/{uid}.md）；来自 Attention.userId */
  targetUserId?: number;
  pendingIntent?: PendingIntentRef;
  waitRecovery?: WaitRecoveryFence;
  trackingKey?: string;
  createdAt: number;
  status: 'queued' | 'running' | 'waiting_user' | 'done' | 'failed';
  /** Task paused after asking the user for clarification; resumes from checkpoint. */
  waitingForUser?: boolean;
  waitingReason?: string;
  /** User messages received while a task is waiting; injected on resume. */
  pendingUserInput?: Array<{ text: string; from?: string; messageId?: number; at?: number; userId?: number; messageThreadId?: number }>;
  /** Long-running Agent loop: current segment (0-based). */
  segment?: number;
  /** checkpoint 在 Redis 里的 key；续跑时据此恢复 history。 */
  checkpointKey?: string;
  /** 该任务累计已消耗的轮数（跨段）。 */
  totalTurns?: number;
  /**
   * 该任务累计已发出的消息数（跨段）。把发送预算做成**每任务**而不是**每段**：
   * 2026-09-21 实测一个任务 46 秒发了 12 条，就是因为每段重建 host api、
   * textSent 归零，6 条/段的限额乘 2 段 = 12，而注释里早就写着
   * "maxTextSends 上限=6 —— 恰好就是 6，等于没拦"。
   */
  sendsUsed?: number;
  /** 因任务总 deadline 触发 checkpoint 续跑的累计次数（有界，见 CODEACT_TIMEOUT_RECOVERY_MAX）。 */
  timeoutRecoveries?: number;
  resultSummary?: string;
  /** Telegram forum topic (supergroup thread) id; absent for non-forum / General topic. */
  messageThreadId?: number;
  /** Durable Telegram event used to anchor task workspace reads. */
  cognitiveAnchorEventId?: string;
  /** Earliest attention ingest timestamp for this chat (ms), for ingress→ACK latency. */
  ingressAt?: number;
}

export interface SubagentCallback {
  id: string;
  taskId: string;
  chatId: number;
  summary: string;
  ok: boolean;
  createdAt: number;
}

export interface MetaSessionDigest {
  at: number;
  text: string;
}
