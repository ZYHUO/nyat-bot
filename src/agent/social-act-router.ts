// Conversation Field + SocialAct dual-core router (AGI capability 3).
//
// Fast Core and Deep Core are decision depths inside one production path, not
// two runtimes. Both emit the same SocialAct proposal contract and share the
// existing host sender. This module is metadata-only: it never stores message
// text, model reasoning, or grants execution authority.

import { env } from '../env.js';
import { buildHostCapabilitySnapshot, type CapabilitySnapshot } from './nyatos-contracts.js';
import { compileSocialActProposal, type SocialActExecutionPlan } from './social-act-compiler.js';
import {
  parseSocialActProposal,
  recordSocialActProposal,
  type SocialActIntent,
  type SocialActMedia,
  type SocialActProposal,
} from './social-act.js';

export type SocialCore = 'fast' | 'deep';
export type SocialCoreLayer = 'L0' | 'L1' | 'L1_CALLBACK' | 'L2';

export interface SocialCoreRoutingInput {
  chatId: number;
  layer?: SocialCoreLayer;
  messageId?: number;
  /** Host already observed that the latest human message addresses the bot. */
  botAddressed?: boolean;
  /** Host observed a reply edge to one of the bot's own messages. */
  replyToBot?: boolean;
  isDM?: boolean;
  multiParty?: boolean;
  unresolvedQuestion?: boolean;
  hasMission?: boolean;
  needsTool?: boolean;
  complexity?: 'low' | 'medium' | 'high';
  /** Number of recent messages in the bounded host window, not text. */
  recentCount?: number;
}

export interface SocialCoreDecision {
  core: SocialCore;
  reason: string;
}

export interface RejectedSocialActCandidate {
  proposal: SocialActProposal;
  reason: string;
}

export interface SocialActArbitration {
  selected: SocialActProposal | null;
  plan: SocialActExecutionPlan | null;
  rejected: RejectedSocialActCandidate[];
}

export interface FastCoreSocialActInput extends SocialCoreRoutingInput {
  messageId: number;
  userId?: number;
  intent?: SocialActIntent;
  bubbles?: SocialActProposal['bubbles'];
  media?: SocialActMedia[];
  reaction?: string;
  typing?: SocialActProposal['typing'];
  followUp?: SocialActProposal['followUp'];
  triggerEventId?: string;
  targetUserId?: number;
  replyToMessageId?: number;
  metaDispatch?: SocialActProposal['metaDispatch'];
  observedEffects?: Partial<CapabilitySnapshot['observed']>;
  observedAt?: number;
  occurredAt?: number;
  routingReason?: string;
  expectedEffect?: string;
  uncertainty?: number;
}

export interface DeepCoreSocialActInput extends SocialCoreRoutingInput {
  candidates: readonly SocialActProposal[];
  messageId: number;
  userId?: number;
  occurredAt?: number;
  routingReason?: string;
}

export interface DeepCoreSocialActResult {
  proposal: SocialActProposal;
  plan: SocialActExecutionPlan;
  rejected: RejectedSocialActCandidate[];
}

const INTENT_PRIORITY: Record<SocialActIntent, number> = {
  repair: 8,
  answer: 7,
  ask: 6,
  join: 5,
  share: 4,
  challenge: 3,
  witness: 2,
  observe: 1,
  pause: 0,
};

function validChatId(chatId: number): boolean {
  return Number.isSafeInteger(chatId) && chatId !== 0;
}

function validUserId(uid: number | undefined): uid is number {
  return typeof uid === 'number' && Number.isSafeInteger(uid) && uid > 0;
}

function validMessageId(messageId: number): boolean {
  return Number.isSafeInteger(messageId) && messageId > 0;
}

function boundedReason(value: string | undefined, fallback: string): string {
  const trimmed = typeof value === 'string' ? value.trim().replace(/\s+/g, '_') : '';
  return (trimmed || fallback).slice(0, 120);
}

function boundedText(value: string | undefined, max: number): string | undefined {
  if (typeof value !== 'string') return undefined;
  const trimmed = value.trim();
  return trimmed ? trimmed.slice(0, max) : undefined;
}

/**
 * Explicit host flag + chat graylist. Default OFF; empty list means all chats
 * once the flag is explicitly enabled. Invalid ids and env failures fail closed.
 */
export function socialDualCoreEnabledFor(chatId: number): boolean {
  try {
    if (!validChatId(chatId)) return false;
    if (!env().SOCIAL_DUAL_CORE_ENABLED) return false;
    const allowed = Array.isArray(env().SOCIAL_DUAL_CORE_CHAT_IDS) ? env().SOCIAL_DUAL_CORE_CHAT_IDS : [];
    return allowed.length === 0 || allowed.includes(chatId);
  } catch {
    return false;
  }
}

/**
 * Conservative Fast/Deep selection from metadata only. Fast is limited to
 * simple direct interactions; any conflict, unresolved question, mission,
 * tool need or high complexity goes to Deep Core.
 */
export function chooseSocialCore(input: SocialCoreRoutingInput): SocialCoreDecision {
  if (!validChatId(input.chatId)) return { core: 'deep', reason: 'deep_invalid_chat' };
  if (input.complexity === 'high') return { core: 'deep', reason: 'deep_complexity' };
  if (input.hasMission === true) return { core: 'deep', reason: 'deep_mission' };
  if (input.needsTool === true) return { core: 'deep', reason: 'deep_tool' };
  if (input.multiParty === true) return { core: 'deep', reason: 'deep_multi_party' };
  if (input.unresolvedQuestion === true) return { core: 'deep', reason: 'deep_unresolved_question' };
  if ((input.recentCount ?? 0) >= 24) return { core: 'deep', reason: 'deep_high_pace' };
  if (input.isDM === true) return { core: 'fast', reason: 'fast_dm' };
  if (input.replyToBot === true) return { core: 'fast', reason: 'fast_reply_to_bot' };
  if (input.botAddressed === true) return { core: 'fast', reason: 'fast_bot_addressed' };
  if (input.layer === 'L0') return { core: 'fast', reason: 'fast_l0_direct' };
  if (input.layer === 'L1' && input.complexity === 'low') return { core: 'fast', reason: 'fast_l1_simple' };
  return { core: 'deep', reason: 'deep_default' };
}

/**
 * Compile candidates and select exactly one executable plan. Silent candidates
 * lose to any executable speaking candidate; equal candidates keep input order.
 */
export function arbitrateSocialActCandidates(
  candidates: readonly SocialActProposal[],
  input: { chatId: number; messageId?: number },
): SocialActArbitration {
  if (!validChatId(input.chatId)) {
    return {
      selected: null,
      plan: null,
      rejected: candidates.map((proposal) => ({ proposal, reason: 'invalid_chat' })),
    };
  }
  const rejected: RejectedSocialActCandidate[] = [];
  const valid: Array<{
    proposal: SocialActProposal;
    plan: SocialActExecutionPlan;
    index: number;
    speaking: boolean;
  }> = [];

  for (const [index, candidate] of candidates.entries()) {
    const parsed = parseSocialActProposal(candidate);
    if (!parsed) {
      rejected.push({ proposal: candidate, reason: 'invalid_proposal' });
      continue;
    }
    if (parsed.scope.chatId !== input.chatId) {
      rejected.push({ proposal: parsed, reason: 'scope_mismatch' });
      continue;
    }
    const plan = compileSocialActProposal(parsed);
    if (!plan) {
      rejected.push({ proposal: parsed, reason: 'compile_failed' });
      continue;
    }
    if (!plan.executable) {
      const reason = plan.blockedReasons[0]
        ? `not_executable:${plan.blockedReasons[0]}`
        : 'not_executable';
      rejected.push({ proposal: parsed, reason: reason.slice(0, 80) });
      continue;
    }
    const speaking = plan.bubbles.length > 0 || plan.media.length > 0 || plan.reaction !== undefined;
    valid.push({ proposal: parsed, plan, index, speaking });
  }

  if (valid.length === 0) return { selected: null, plan: null, rejected };

  const hasSpeaking = valid.some((entry) => entry.speaking);
  const filtered = valid.filter((entry) => {
    if (hasSpeaking && !entry.speaking) {
      rejected.push({ proposal: entry.proposal, reason: 'intent_conflict_silent' });
      return false;
    }
    return true;
  });
  if (filtered.length === 0) return { selected: null, plan: null, rejected };

  const score = (entry: (typeof filtered)[number]): number => {
    const proposal = entry.proposal;
    const intent = INTENT_PRIORITY[proposal.intent] ?? 0;
    const replyBonus = input.messageId !== undefined && proposal.replyToMessageId === input.messageId ? 10 : 0;
    const bubbleBonus = entry.plan.bubbles.length > 0 ? 5 : 0;
    const mediaBonus = entry.plan.media.length > 0 ? 1 : 0;
    const followUpBonus = proposal.followUp ? 0.5 : 0;
    const uncertaintyPenalty = proposal.uncertainty ?? 0;
    return intent + replyBonus + bubbleBonus + mediaBonus + followUpBonus - uncertaintyPenalty;
  };
  filtered.sort((left, right) => score(right) - score(left) || left.index - right.index);
  const [selected, ...rest] = filtered;
  for (const entry of rest) rejected.push({ proposal: entry.proposal, reason: 'outranked' });
  return { selected: selected!.proposal, plan: selected!.plan, rejected };
}

/**
 * Build a Fast Core proposal from host metadata. No LLM is called and the
 * capability snapshot keeps unobserved fields null.
 */
export function buildFastCoreSocialAct(input: FastCoreSocialActInput): SocialActProposal | null {
  if (!validChatId(input.chatId) || !validMessageId(input.messageId)) return null;
  const decision = chooseSocialCore(input);
  const reason = boundedReason(
    input.routingReason,
    decision.core === 'fast' ? decision.reason : 'fast_core_selected',
  );
  const scope = { visibility: 'chat' as const, chatId: input.chatId };
  const intent = input.intent ?? 'answer';
  const targetUserId = validUserId(input.targetUserId) ? input.targetUserId : undefined;
  const replyToMessageId = validMessageId(input.replyToMessageId ?? 0) ? input.replyToMessageId : undefined;
  const triggerEventId = boundedText(input.triggerEventId, 240);
  const reaction = boundedText(input.reaction, 32);
  const expectedEffect = boundedText(input.expectedEffect, 240)
    ?? (intent === 'pause' || intent === 'observe'
      ? 'preserve the current conversational floor'
      : 'deliver a context-appropriate reply');
  const capability = buildHostCapabilitySnapshot({
    scope,
    ...(input.observedAt !== undefined && Number.isSafeInteger(input.observedAt) && input.observedAt > 0
      ? { observedAt: input.observedAt }
      : {}),
    chatKind: input.chatId > 0 ? 'private' : 'group',
    ...(input.observedEffects ? { observedEffects: input.observedEffects } : {}),
  });
  const proposal: SocialActProposal = {
    schema: 'social_act.v1',
    scope,
    ...(triggerEventId ? { triggerEventId } : {}),
    correlationId: `social-act:${input.chatId}:${input.messageId}`.slice(0, 240),
    source: 'model',
    intent,
    ...(targetUserId ? { targetUserId } : {}),
    ...(replyToMessageId ? { replyToMessageId } : {}),
    thoughtUnits: [],
    bubbles: input.bubbles ?? [],
    media: input.media ?? [],
    ...(reaction ? { reaction } : {}),
    ...(input.typing ? { typing: input.typing } : {}),
    ...(input.followUp ? { followUp: input.followUp } : {}),
    expectedEffect,
    uncertainty: input.uncertainty ?? (input.metaDispatch?.decision === 'proposed' ? 0.35 : 0.8),
    ...(input.metaDispatch ? { metaDispatch: input.metaDispatch } : {}),
    routing: { core: 'fast', reason },
    capability,
  };
  return parseSocialActProposal(proposal);
}

/** Persist one Fast Core proposal. It never sends or calls a model. */
export function recordFastCoreSocialAct(
  input: FastCoreSocialActInput,
): { inserted: boolean; eventId: string; proposal: SocialActProposal } | null {
  const proposal = buildFastCoreSocialAct(input);
  if (!proposal) return null;
  const recorded = recordSocialActProposal(proposal, {
    messageId: input.messageId,
    ...(validUserId(input.userId) ? { userId: input.userId } : {}),
    ...(input.occurredAt !== undefined && Number.isSafeInteger(input.occurredAt) && input.occurredAt > 0
      ? { occurredAt: input.occurredAt }
      : {}),
  });
  return recorded ? { ...recorded, proposal } : null;
}

/**
 * Deep Core may receive several model candidates. Exactly one executable plan
 * is selected; every candidate carries the host-owned deep routing label.
 */
export function buildDeepCoreSocialAct(input: DeepCoreSocialActInput): DeepCoreSocialActResult | null {
  if (!validChatId(input.chatId) || !validMessageId(input.messageId)) return null;
  const decision = chooseSocialCore(input);
  const reason = boundedReason(
    input.routingReason,
    decision.core === 'deep' ? decision.reason : 'deep_core_selected',
  );
  const routed = input.candidates.map((candidate) => ({
    ...candidate,
    routing: { core: 'deep' as const, reason },
  }));
  const arbitration = arbitrateSocialActCandidates(routed, {
    chatId: input.chatId,
    messageId: input.messageId,
  });
  if (!arbitration.selected || !arbitration.plan) return null;
  return {
    proposal: arbitration.selected,
    plan: arbitration.plan,
    rejected: arbitration.rejected,
  };
}

/** Persist the arbitrated Deep Core proposal. */
export function recordDeepCoreSocialAct(
  input: DeepCoreSocialActInput,
): (DeepCoreSocialActResult & { inserted: boolean; eventId: string }) | null {
  const built = buildDeepCoreSocialAct(input);
  if (!built) return null;
  const recorded = recordSocialActProposal(built.proposal, {
    messageId: input.messageId,
    ...(validUserId(input.userId) ? { userId: input.userId } : {}),
    ...(input.occurredAt !== undefined && Number.isSafeInteger(input.occurredAt) && input.occurredAt > 0
      ? { occurredAt: input.occurredAt }
      : {}),
  });
  if (!recorded) return null;
  return { ...built, ...recorded };
}

export interface MetaDeepCoreSocialActInput {
  chatId: number;
  messageId: number;
  layer: SocialCoreLayer;
  decision: 'proposed' | 'blocked' | 'skipped';
  decisionReason?: string;
  contentDirection: string;
  targetUserId?: number;
  interrupt?: boolean;
  cognitiveAnchorEventId?: string;
  taskId?: string;
  threadId?: number;
  occurredAt?: number;
  routingReason?: string;
  userId?: number;
}

export type MetaDeepCoreSocialActResult = DeepCoreSocialActResult & {
  inserted: boolean;
  eventId: string;
};

/**
 * Adapt one Meta dispatch decision into the Deep Core candidate contract.
 * A proposed decision yields a speaking candidate plus a silent alternative;
 * arbitration selects exactly one executable plan (the speaking one) and
 * rejects the silent candidate. Blocked/skipped decisions yield one silent
 * candidate. No adapter is called here.
 */
export function recordMetaDeepCoreSocialAct(
  input: MetaDeepCoreSocialActInput,
): MetaDeepCoreSocialActResult | null {
  if (!validChatId(input.chatId) || !validMessageId(input.messageId)) return null;
  const scope = { visibility: 'chat' as const, chatId: input.chatId };
  const targetUserId = validUserId(input.targetUserId) ? input.targetUserId : undefined;
  const triggerEventId = boundedText(input.cognitiveAnchorEventId, 240);
  const decisionReason = boundedText(input.decisionReason, 120);
  const taskId = boundedText(input.taskId, 160);
  const metaDispatch: NonNullable<SocialActProposal['metaDispatch']> = {
    layer: input.layer,
    decision: input.decision,
    ...(decisionReason ? { decisionReason } : {}),
    interrupt: input.interrupt === true,
    ...(taskId ? { taskId } : {}),
  };
  const capability = buildHostCapabilitySnapshot({
    scope,
    chatKind: input.chatId > 0 ? 'private' : 'group',
    ...(input.threadId !== undefined && Number.isSafeInteger(input.threadId) && input.threadId > 0
      ? { threadId: input.threadId }
      : {}),
    ...(input.occurredAt !== undefined && Number.isSafeInteger(input.occurredAt) && input.occurredAt > 0
      ? { observedAt: input.occurredAt }
      : {}),
  });
  const base = {
    schema: 'social_act.v1' as const,
    scope,
    ...(triggerEventId ? { triggerEventId } : {}),
    correlationId: `social-act:${input.chatId}:${input.messageId}`.slice(0, 240),
    source: 'model' as const,
    thoughtUnits: [],
    media: [],
    metaDispatch,
    capability,
  };
  let candidates: SocialActProposal[];
  if (input.decision === 'proposed') {
    const bubbleText = boundedText(input.contentDirection, 4096);
    if (!bubbleText) return null;
    const speaking: SocialActProposal = {
      ...base,
      intent: 'answer',
      ...(targetUserId ? { targetUserId } : {}),
      replyToMessageId: input.messageId,
      bubbles: [{ text: bubbleText }],
      expectedEffect: 'dispatch a context-appropriate CodeAct response',
      uncertainty: 0.35,
    };
    const silent: SocialActProposal = {
      ...base,
      intent: 'observe',
      bubbles: [],
      expectedEffect: 'preserve the current conversational floor',
      uncertainty: 0.8,
    };
    candidates = [speaking, silent];
  } else if (input.decision === 'blocked') {
    candidates = [{
      ...base,
      intent: 'observe',
      bubbles: [],
      expectedEffect: 'preserve the current conversational floor',
      uncertainty: 0.8,
    }];
  } else {
    candidates = [{
      ...base,
      intent: 'pause',
      bubbles: [],
      expectedEffect: 'preserve the current conversational floor',
      uncertainty: 0.8,
    }];
  }
  const userId = validUserId(input.userId) ? input.userId : targetUserId;
  return recordDeepCoreSocialAct({
    chatId: input.chatId,
    messageId: input.messageId,
    layer: input.layer,
    candidates,
    ...(userId ? { userId } : {}),
    ...(input.occurredAt !== undefined && Number.isSafeInteger(input.occurredAt) && input.occurredAt > 0
      ? { occurredAt: input.occurredAt }
      : {}),
    routingReason: boundedReason(input.routingReason, `meta_${input.decision}`),
  });
}
